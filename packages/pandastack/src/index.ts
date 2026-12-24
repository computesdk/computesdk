/**
 * @computesdk/pandastack - PandaStack provider for ComputeSDK.
 *
 * PandaStack (https://www.pandastack.ai) runs each sandbox in its own
 * Firecracker microVM. The adapter wraps the vendor SDK, `@pandastack/sdk`.
 */

import { Client, NotFoundError, Sandbox, SandboxTimeout } from '@pandastack/sdk'
import type { SandboxInfo, SnapshotInfo } from '@pandastack/sdk'
import { defineProvider, lifetimeSeconds, TIMEOUT_EXIT_CODE } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider'
import type { Snapshot } from 'computesdk'

import {
  PANDASTACK_DEFAULT_LIFETIME_MS,
  pandastackCommandLimit,
  pandastackLifetime,
  pandastackPauseCapabilities,
  pandastackSizes,
  type PandaStackConfig,
} from './metadata'

export { pandastackMetadata, type PandaStackConfig } from './metadata'

const DEFAULT_TEMPLATE = 'code-interpreter'
/** Where a create's `envs` live in the sandbox, so a handle from `getById` or a restored snapshot has them too. */
const ENV_FILE = '/etc/computesdk.env'
/** The first restore of a snapshot on a host has to fetch it, about a minute; the SDK's own limit is 30 s. */
const CREATE_TIMEOUT_MS = 180_000
/** The metadata key that keeps a create's lifetime, for `getInfo`. */
const TIMEOUT_KEY = 'computesdk.timeout_ms'

const clients = new WeakMap<PandaStackConfig, Client>()

function clientFor(config: PandaStackConfig): Client {
  let client = clients.get(config)
  if (!client) {
    const apiKey = config.apiKey || process.env.PANDASTACK_API_KEY
    if (!apiKey) {
      throw new Error(
        'Missing PandaStack API key.\n\n' +
          'Create one at https://app.pandastack.ai\n' +
          'Then pass it: pandastack({ apiKey: "..." })\n' +
          'Or set PANDASTACK_API_KEY in your environment.',
      )
    }
    client = new Client({ apiKey, apiUrl: config.apiUrl })
    clients.set(config, client)
  }
  return client
}

/** The SDK keeps a sandbox's client to itself; `getInfo` needs it. */
const clientOf = new WeakMap<Sandbox, Client>()

/** A handle on a sandbox by its id alone; makes no request. */
function connect(client: Client, id: string): Sandbox {
  const sandbox = Sandbox.fromInfo({ id } as SandboxInfo, client)
  clientOf.set(sandbox, client)
  return sandbox
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

function exportLines(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([name, value]) => {
      if (!ENV_NAME.test(name)) throw new Error(`Invalid environment variable name: ${JSON.stringify(name)}`)
      return `export ${name}=${quote(String(value))}\n`
    })
    .join('')
}

/** PandaStack metadata is text. */
function textMetadata(options: CreateInstanceOptions | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(options?.metadata ?? {})) {
    if (value !== undefined) out[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  if (options?.name) out.name = options.name
  return out
}

/** Hosted apps and managed databases run in sandboxes of the same workspace. They are not ours to list, or destroy. */
function isManaged(info: SandboxInfo): boolean {
  const meta = info.metadata ?? {}
  return meta.kind === 'app' || !!meta['app.id'] || /^(app-|postgres-16)/.test(info.template ?? '')
}

async function runCommand(sandbox: Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const started = Date.now()
  let line = `if [ -r ${ENV_FILE} ]; then . ${ENV_FILE}; fi\n${exportLines(options?.env ?? {})}`
  if (options?.cwd) line += `cd -- ${quote(options.cwd)} || exit $?\n`
  line += command
  if (options?.background) {
    // Its own session with no output attached, so it outlives the command that starts it.
    line = `setsid sh -c ${quote(line)} >/dev/null 2>&1 </dev/null &`
  }

  let stdout = ''
  let stderr = ''
  // Over a WebSocket: PandaStack's plain exec request ends after about 100 seconds.
  const proc = await sandbox.spawn(line, {
    // PandaStack stops the command and what it started, so nothing runs on after the deadline.
    timeoutSeconds: options?.timeout === undefined ? undefined : options.timeout / 1000,
    onStdout: (chunk) => {
      stdout += chunk
      options?.onStdout?.(chunk)
    },
    onStderr: (chunk) => {
      stderr += chunk
      options?.onStderr?.(chunk)
    },
  })
  try {
    // Nobody writes to the command: let it read end of file instead of waiting for input.
    proc.closeStdin().catch(() => undefined)
    const exitCode = await proc.wait()
    return { stdout, stderr, exitCode, durationMs: Date.now() - started }
  } catch (error) {
    if (!(error instanceof SandboxTimeout)) throw error
    const newline = stderr && !stderr.endsWith('\n') ? '\n' : ''
    return {
      stdout,
      stderr: `${stderr}${newline}Command timed out after ${options?.timeout}ms`,
      exitCode: TIMEOUT_EXIT_CODE,
      durationMs: Date.now() - started,
    }
  } finally {
    proc.close()
  }
}

function toStatus(status: string): InstanceInfo['status'] {
  if (status === 'running' || status === 'creating') return 'running'
  return status === 'failed' ? 'error' : 'stopped'
}

function toSnapshot(info: SnapshotInfo): Snapshot {
  return {
    id: info.id,
    provider: 'pandastack',
    createdAt: info.created_at ? new Date(info.created_at) : new Date(),
    metadata: { sandboxId: info.sandbox_id, template: info.template, sizeBytes: info.size_bytes },
  }
}

/** The declared lifetime depends on the plan, so the provider is defined per config. */
export const pandastack = (config: PandaStackConfig = {}) =>
  defineProvider<Sandbox, PandaStackConfig, never, Snapshot>({
    name: 'pandastack',
    sizes: pandastackSizes,
    methods: {
      instances: {
        create: async (config: PandaStackConfig, options?: CreateInstanceOptions) => {
          if (options?.volumes?.length) throw new Error('The PandaStack provider does not support volumes.')
          const client = clientFor(config)
          const envLines = exportLines(options?.envs ?? {})
          const timeout = options?.timeout ?? config.timeout ?? PANDASTACK_DEFAULT_LIFETIME_MS
          const seconds = lifetimeSeconds(timeout)
          const info = await client.request<SandboxInfo>('POST', '/sandboxes', {
            json: {
              template: options?.templateId || options?.image || config.template || DEFAULT_TEMPLATE,
              ...(options?.snapshotId && { from_snapshot: options.snapshotId }),
              // The deadline, counted from the create. `ttl_seconds` is PandaStack's idle limit (5 minutes unless
              // set); at the same length it never ends a sandbox before its deadline.
              max_lifetime_seconds: seconds,
              ttl_seconds: seconds,
              metadata: { ...textMetadata(options), [TIMEOUT_KEY]: String(timeout) },
            },
            // Waits out a full platform (503) for up to a minute; no sandbox exists yet when that is the answer.
            retryOnCapacity: true,
            timeoutMs: CREATE_TIMEOUT_MS,
            ...(options?.signal && { signal: options.signal }),
          })
          const instance = connect(client, info.id)
          if (envLines) {
            try {
              await instance.filesystem.write(ENV_FILE, envLines)
            } catch (error) {
              await instance.kill().catch(() => undefined)
              throw error
            }
          }
          return { instance, instanceId: info.id }
        },

        getById: async (config: PandaStackConfig, instanceId: string) => {
          const client = clientFor(config)
          try {
            const { status } = await client.sandboxes.get(instanceId)
            if (status === 'deleted') return null
            return { instance: connect(client, instanceId), instanceId }
          } catch (error) {
            if (error instanceof NotFoundError) return null
            throw error
          }
        },

        list: async (config: PandaStackConfig) => {
          const client = clientFor(config)
          const all = await client.sandboxes.list()
          return all
            .filter(({ info }) => info.status !== 'deleted' && !isManaged(info))
            .map(({ id }) => ({ instance: connect(client, id), instanceId: id }))
        },

        destroy: async (config: PandaStackConfig, instanceId: string) => {
          try {
            await clientFor(config).sandboxes.delete(instanceId)
          } catch (error) {
            // Already gone.
            if (!(error instanceof NotFoundError)) throw error
          }
        },

        runCommand,
        streamCommand: runCommand,

        getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
          const { info } = await Sandbox.get(sandbox.id, clientOf.get(sandbox))
          const { [TIMEOUT_KEY]: timeout, ...metadata } = info.metadata ?? {}
          return {
            id: info.id,
            provider: 'pandastack',
            status: toStatus(info.status),
            createdAt: info.created_at ? new Date(info.created_at) : new Date(),
            timeout: Number(timeout) || 0,
            metadata: { ...metadata, template: info.template, vcpus: info.cpu, memoryMb: info.memory_mb, state: info.status },
          }
        },

        // Public for the sandbox's whole life, with no token: the sandbox id in it is the secret.
        getUrl: async (sandbox: Sandbox, options: { port: number; protocol?: string }): Promise<string> => {
          const url = sandbox.previewUrl(options.port)
          return options.protocol ? url.replace(/^https/, options.protocol) : url
        },

        getInstance: (sandbox: Sandbox) => sandbox,

        pause: (sandbox: Sandbox) => sandbox.pause(),
        resume: (sandbox: Sandbox) => sandbox.resume(),
        pauseCapabilities: pandastackPauseCapabilities,

        lifetime: pandastackLifetime(config),
        commandLimit: pandastackCommandLimit,
        // No extendLifetime: PandaStack does not move a sandbox's deadline.

        filesystem: {
          readFile: (sandbox: Sandbox, path: string) => sandbox.filesystem.read(path),
          // Makes missing directories. One file is at most 32 MiB.
          writeFile: async (sandbox: Sandbox, path: string, content: string): Promise<void> => {
            await sandbox.filesystem.write(path, content)
          },
          mkdir: (sandbox: Sandbox, path: string) => sandbox.filesystem.mkdir(path),
          readdir: async (sandbox: Sandbox, path: string): Promise<FileEntry[]> => {
            // The slash lists the directory behind a link, and makes a plain file an error.
            const entries = await sandbox.filesystem.list(`${path.replace(/\/+$/, '')}/`)
            return entries.map((entry) => ({
              name: entry.name,
              type: entry.is_dir ? 'directory' : 'file',
              size: entry.size,
              modified: new Date(entry.mtime * 1000),
            }))
          },
          exists: (sandbox: Sandbox, path: string) => sandbox.filesystem.exists(path),
          remove: (sandbox: Sandbox, path: string) => sandbox.filesystem.remove(path),
        },
      },

      snapshot: {
        // Memory and disk at one instant: programs run on in every sandbox made from it.
        capabilities: { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true, readiness: 'immediate' },

        create: async (config: PandaStackConfig, instanceId: string): Promise<Snapshot> =>
          toSnapshot(await connect(clientFor(config), instanceId).snapshot()),

        list: async (config: PandaStackConfig, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
          const source = options?.instanceId ?? options?.sandboxId
          const all = await clientFor(config).snapshots.list(source ? { sandbox_id: source } : undefined)
          return all.slice(0, options?.limit ?? all.length).map(toSnapshot)
        },

        delete: async (config: PandaStackConfig, snapshotId: string): Promise<void> => {
          await clientFor(config).snapshots.delete(snapshotId)
        },
      },
    },
  })(config)

export default pandastack
