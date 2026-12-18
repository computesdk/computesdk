/**
 * @computesdk/runtime — Runtime provider for ComputeSDK.
 *
 * Runtime runs each sandbox as a Firecracker microVM with its own kernel.
 * This provider drives it through Runtime's TypeScript SDK, `withruntime`.
 *
 * @see https://withruntime.com
 */

import { defineProvider, extendFromNowMs, lifetimeSeconds } from '@computesdk/provider'

import type {
  CommandResult,
  DeclaredCommandLimit,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  ListSnapshotsOptions,
  RunCommandOptions,
  SandboxInfo,
} from '@computesdk/provider'
import type {
  Runtime,
  Sandbox as RuntimeSandbox,
  SandboxCreate,
  SandboxInfo as RuntimeSandboxInfo,
  Stored as RuntimeSnapshotRecord,
} from 'withruntime'

export type { RuntimeSandbox }

/**
 * Runtime's create fields, plus the names SDK 0.x used for some of them, still
 * read: `memoryMiB` and `diskMiB` (as `memoryGB` and `diskGB`) and
 * `timeoutSeconds` (as `deleteAfterSeconds`). `region` and `funding` are no
 * longer fields and are dropped.
 */
export type RuntimeCreateFields = SandboxCreate & {
  /** @deprecated Use `memoryGB`. */
  memoryMiB?: number
  /** @deprecated Use `diskGB`. */
  diskMiB?: number
  /** @deprecated Use `deleteAfterSeconds`. */
  timeoutSeconds?: number
  /** @deprecated Runtime no longer takes a region. */
  region?: string
  /** @deprecated Runtime no longer takes a funding source. */
  funding?: string
}

export interface RuntimeConfig {
  /** Runtime API key. Falls back to RUNTIME_API_KEY, then the key `npx withruntime login` saved. */
  apiKey?: string
  /** API origin. Falls back to RUNTIME_API_URL, then https://api.withruntime.com. */
  baseUrl?: string
  /**
   * Defaults for every sandbox this provider creates: `image`, `vcpu`,
   * `memoryGB`, `diskGB`, `network`, `deleteAfterSeconds` and any other field
   * Runtime's create accepts. Per-call options override them.
   */
  create?: RuntimeCreateFields
  /** `private` (default): the URL from getUrl carries a signed token. `public`: anyone with the address. */
  previewVisibility?: 'private' | 'public'
  /** How long a private preview's token lasts, in seconds (60 to 604800; Runtime's default is one day). */
  previewTtlSeconds?: number
}

/** A Runtime snapshot as ComputeSDK's snapshot manager returns it. */
export interface RuntimeSnapshot {
  id: string
  provider: 'runtime'
  createdAt: Date
  metadata: {
    name: string | null
    state: RuntimeSnapshotRecord['state']
    sourceSandboxId: string
    readyAt: string | null
    expiresAt: string
  }
}

type RuntimeModule = typeof import('withruntime')

/** Timed-out commands report this exit code, as `timeout(1)` does. */
const TIMEOUT_EXIT_CODE = 124
/**
 * A sandbox created with no `timeout` is deleted after 30 minutes, so one a
 * crashed process never destroys does not stay behind, paused and billed.
 */
const DEFAULT_LIFETIME_MS = 1_800_000
/**
 * The most one `deleteAfterSeconds` may be, in seconds (ten years): "At most
 * 315360000" (withruntime 1.22.5, dist/generated/sandboxes.d.ts). A create
 * timeout or an extension past it is sent as 0, "kept until deleted".
 */
const MAX_DELETE_AFTER_SECONDS = 315_360_000
/** The longest a command may run through Runtime's exec: 24 hours. */
const MAX_COMMAND_TIMEOUT_MS = 86_400_000
const MIB_PER_GB = 1024

/**
 * The exit code a shell would report. Runtime's API gives a command killed by
 * a signal as the negative signal number (a timed-out command is killed with
 * SIGKILL and reads -9), where a shell says 128 plus the signal: -15 is 143.
 * A timed-out command reports 124 whatever killed it, as `timeout(1)` does.
 */
function shellExitCode(result: { exitCode?: number; state: string }): number {
  if (result.state === 'timed_out') return TIMEOUT_EXIT_CODE
  if (result.exitCode === undefined || result.exitCode === null) return 1
  return result.exitCode < 0 ? 128 - result.exitCode : result.exitCode
}

let sdk: Promise<RuntimeModule> | undefined

/**
 * `withruntime` is published as ES modules only. Loading it with a dynamic
 * import, on first use, lets this package's CommonJS build load it as well:
 * `import()` works from CommonJS on every supported Node version, where
 * `require()` of an ES-module-only package does not.
 */
function loadSdk(): Promise<RuntimeModule> {
  sdk ??= import('withruntime').catch((error: unknown) => {
    sdk = undefined
    throw error
  })
  return sdk
}

const clients = new WeakMap<RuntimeConfig, Promise<Runtime>>()

function getClient(config: RuntimeConfig): Promise<Runtime> {
  let client = clients.get(config)
  if (!client) {
    client = loadSdk().then(({ Runtime }) => {
      return new Runtime({
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      })
    })
    clients.set(config, client)
  }
  return client
}

interface SandboxState {
  /** Environment variables given at create, applied to every command. */
  env: Record<string, string>
  /** The lifetime set at create, in milliseconds. */
  timeoutMs?: number
  config: RuntimeConfig
}

const sandboxState = new WeakMap<RuntimeSandbox, SandboxState>()

/**
 * When Runtime deletes the sandbox, `deleteAt` ("none: kept until deleted", withruntime
 * dist/generated/sandboxes.d.ts), read fresh, as epoch ms; null when it is kept until deleted.
 */
async function deleteAtOf(sandbox: RuntimeSandbox): Promise<number | null> {
  await sandbox.refresh()
  const { deleteAt } = sandbox.info
  if (!deleteAt) return null
  const at = Date.parse(deleteAt)
  if (!Number.isFinite(at)) throw new Error(`Runtime answered an unreadable deleteAt for sandbox ${sandbox.id}: ${deleteAt}`)
  return at
}

function track(
  sandbox: RuntimeSandbox,
  config: RuntimeConfig,
  extra: Partial<SandboxState> = {},
): RuntimeSandbox {
  sandboxState.set(sandbox, { env: {}, ...sandboxState.get(sandbox), ...extra, config })
  return sandbox
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  )
}

function validateEnvironment(
  environment: Record<string, string> | undefined,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(name)}`)
    }
    result[name] = String(value)
  }
  return result
}

function positiveMs(value: number, what: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Runtime ${what} must be a positive finite number of milliseconds`)
  }
  return value
}

function toLabels(
  metadata: Record<string, unknown> | undefined,
): Record<string, string> | undefined {
  if (!metadata) return undefined
  const labels: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) continue
    labels[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  return labels
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) if (typeof value === 'number') return value
  return undefined
}

/** Runtime's create fields from the configured ones, SDK 0.x names read as today's. */
function configuredCreate(create: RuntimeCreateFields = {}): SandboxCreate {
  const {
    memoryMiB,
    diskMiB,
    timeoutSeconds,
    region: _region,
    funding: _funding,
    ...body
  } = create
  if (memoryMiB !== undefined) body.memoryGB ??= memoryMiB / MIB_PER_GB
  if (diskMiB !== undefined) body.diskGB ??= diskMiB / MIB_PER_GB
  if (timeoutSeconds !== undefined) body.deleteAfterSeconds ??= timeoutSeconds
  return body
}

/** Maps ComputeSDK's create options onto Runtime's create body. */
function createBody(config: RuntimeConfig, options: CreateInstanceOptions = {}): SandboxCreate {
  const image = options.templateId ?? options.image
  if (image && options.snapshotId) {
    throw new Error('Runtime starts a sandbox from an image or a snapshot, not both')
  }
  const body = configuredCreate(config.create)
  if (image) {
    body.image = image
    delete body.from
    delete body.snapshot
  }
  if (options.snapshotId) {
    body.from = options.snapshotId
    delete body.snapshot
    delete body.image
  }
  if (options.name) body.name = options.name
  const labels = toLabels(options.metadata)
  if (labels) body.labels = { ...body.labels, ...labels }
  if (options.timeout !== undefined) {
    const seconds = lifetimeSeconds(positiveMs(options.timeout, 'sandbox timeout'))
    // Past the most Runtime takes, no lifetime at all: kept until deleted.
    body.deleteAfterSeconds = seconds > MAX_DELETE_AFTER_SECONDS ? 0 : seconds
  }
  body.deleteAfterSeconds ??= DEFAULT_LIFETIME_MS / 1000
  const vcpu = firstNumber(options.vcpus, options.vcpu)
  if (vcpu !== undefined) body.vcpu = vcpu
  const memoryMiB = firstNumber(options.memoryMiB, options.memMiB)
  if (memoryMiB !== undefined) body.memoryGB = memoryMiB / MIB_PER_GB
  if (options.diskMiB !== undefined) body.diskGB = options.diskMiB / MIB_PER_GB
  return body
}

function status(state: RuntimeSandboxInfo['state']): SandboxInfo['status'] {
  if (state === 'running' || state === 'starting') return 'running'
  if (state === 'error') return 'error'
  return 'stopped'
}

function toSnapshot(snapshot: RuntimeSnapshotRecord): RuntimeSnapshot {
  return {
    id: snapshot.id,
    provider: 'runtime',
    createdAt: new Date(snapshot.createdAt ?? Date.now()),
    metadata: {
      name: snapshot.name ?? null,
      state: snapshot.state,
      sourceSandboxId: snapshot.parentId ?? '',
      readyAt: snapshot.state === 'ready' ? (snapshot.createdAt ?? null) : null,
      expiresAt: snapshot.deleteAt ?? '',
    },
  }
}

async function runCommand(
  sandbox: RuntimeSandbox,
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const startedAt = Date.now()
  const state = sandboxState.get(sandbox)
  const timeoutMs =
    options.timeout === undefined ? undefined : positiveMs(options.timeout, 'command timeout')
  if (timeoutMs !== undefined && timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
    throw new Error('Runtime command timeout cannot exceed 86400000 milliseconds (24 hours)')
  }
  const env = { ...state?.env, ...validateEnvironment(options.env) }
  const shared = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutSeconds: timeoutMs / 1000 }),
  }

  if (options.background) {
    // Runtime keeps a background process running after this call returns;
    // its output stays readable through getInstance().processes.
    await sandbox.spawn(command, shared)
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt }
  }

  const durationMs = (seconds: number | undefined) =>
    typeof seconds === 'number' ? Math.round(seconds * 1000) : Date.now() - startedAt

  // A string command runs under bash. With callbacks, Runtime streams the
  // output from its API as the command writes it.
  if (options.onStdout || options.onStderr) {
    const stream = sandbox.execStream(command, shared)
    let stdout = ''
    let stderr = ''
    for await (const chunk of stream) {
      if (chunk.stream === 'stderr') {
        stderr += chunk.text
        options.onStderr?.(chunk.text)
      } else {
        stdout += chunk.text
        options.onStdout?.(chunk.text)
      }
    }
    const ended = await stream.wait()
    return { stdout, stderr, exitCode: shellExitCode(ended), durationMs: durationMs(ended.durationSeconds) }
  }

  const result = await sandbox.exec(command, shared)
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: shellExitCode(result),
    durationMs: durationMs(result.durationSeconds),
  }
}

/**
 * One foreground command: `Sandbox.exec` / `execStream` (withruntime 1.22.5). A command with no
 * `timeoutSeconds` "runs to its end when omitted or 0" (dist/generated/sandboxes.d.ts `ExecRequest`), and
 * the SDK's request then has no limit of its own (dist/generated/runtime.js `request`: "Undefined:
 * no limit, the call waits for the run to end"); the answer begins at once and sends a space every
 * few seconds, so no fetch timeout fires. MAX_COMMAND_TIMEOUT_MS only refuses a longer explicit
 * `timeout`. A command ends with its sandbox, whose lifetime is declared below.
 */
const RUNTIME_COMMAND_LIMIT: DeclaredCommandLimit = { unbounded: true }

export const runtime = defineProvider<RuntimeSandbox, RuntimeConfig, never, RuntimeSnapshot>({
  name: 'runtime',
  methods: {
    instances: {
      create: async (config: RuntimeConfig, options?: CreateInstanceOptions) => {
        const env = validateEnvironment(options?.envs)
        const body = createBody(config, options)
        const client = await getClient(config)
        const sandbox = await client.sandboxes.create(
          body,
          options?.signal ? { signal: options.signal } : {},
        )
        track(sandbox, config, {
          env,
          // The lifetime Runtime was given: whole seconds, rounded up.
          ...(body.deleteAfterSeconds ? { timeoutMs: body.deleteAfterSeconds * 1000 } : {}),
        })
        return { instance: sandbox, instanceId: sandbox.id }
      },

      getById: async (config: RuntimeConfig, sandboxId: string) => {
        const client = await getClient(config)
        try {
          const sandbox = await client.sandboxes.get(sandboxId)
          if (sandbox.state === 'deleted') return null
          return { instance: track(sandbox, config), instanceId: sandbox.id }
        } catch (error) {
          if (isNotFound(error)) return null
          throw error
        }
      },

      list: async (config: RuntimeConfig) => {
        const client = await getClient(config)
        const { Sandbox } = await loadSdk()
        const sandboxes: Array<{ instance: RuntimeSandbox; instanceId: string }> = []
        for await (const info of client.sandboxes.list()) {
          if (info.state === 'deleted') continue
          const sandbox = new Sandbox(client.sandboxes, info)
          sandboxes.push({ instance: track(sandbox, config), instanceId: sandbox.id })
        }
        return sandboxes
      },

      // Destroy deletes the sandbox, its memory and its disk. A stopped
      // sandbox on Runtime is paused, and a paused one keeps its disk, billed,
      // until it is deleted.
      destroy: async (config: RuntimeConfig, sandboxId: string) => {
        const client = await getClient(config)
        try {
          await client.sandboxes.delete(sandboxId)
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      },

      runCommand,

      // Runtime streams a command's output over its own API, so ComputeSDK
      // needs neither its in-sandbox bridge nor a routable port for it.
      streamCommand: runCommand,

      getInfo: async (sandbox: RuntimeSandbox): Promise<SandboxInfo> => {
        await sandbox.refresh()
        const info = sandbox.info
        const lifetimeMs =
          info.deleteAt && info.createdAt
            ? Date.parse(info.deleteAt) - Date.parse(info.createdAt)
            : undefined
        return {
          id: sandbox.id,
          provider: 'runtime',
          status: status(info.state),
          createdAt: new Date(info.createdAt ?? Date.now()),
          // 0 for one kept until deleted (no deleteAt).
          timeout: sandboxState.get(sandbox)?.timeoutMs ?? lifetimeMs ?? 0,
          metadata: {
            name: info.name,
            labels: info.labels,
            state: info.state,
            vcpu: info.vcpu,
            memoryMiB: info.memoryGB === undefined ? undefined : info.memoryGB * MIB_PER_GB,
            diskMiB: info.diskGB === undefined ? undefined : info.diskGB * MIB_PER_GB,
            expiresAt: info.deleteAt,
          },
        }
      },

      // Unbounded: `deleteAfterSeconds` "0 or omitted: kept until deleted"
      // (withruntime 1.22.5, dist/generated/sandboxes.d.ts `SandboxCreate`), and
      // on update "0 takes its end off". With no timeout this adapter gives a
      // sandbox 30 minutes.
      lifetime: { unbounded: true, defaultMs: DEFAULT_LIFETIME_MS },
      commandLimit: RUNTIME_COMMAND_LIMIT,
      // `deleteAfterSeconds` on update is "Seconds from now" (withruntime dist/generated/sandboxes.d.ts), so it
      // gets the time left until the current `deleteAt`, read fresh, plus `ms`.
      getExpiresAt: async (sandbox: RuntimeSandbox): Promise<Date | null> => {
        const deleteAt = await deleteAtOf(sandbox)
        return deleteAt === null ? null : new Date(deleteAt)
      },
      extendLifetime: async (sandbox: RuntimeSandbox, ms: number) => {
        positiveMs(ms, 'lifetime extension')
        // No deleteAt: kept until deleted, so there is no end to move.
        const deleteAt = await deleteAtOf(sandbox)
        if (deleteAt === null) return
        const wanted = lifetimeSeconds(extendFromNowMs(deleteAt, ms))
        // Past the most one update takes, take the end off: kept until deleted.
        const seconds = wanted > MAX_DELETE_AFTER_SECONDS ? 0 : wanted
        await sandbox.update({ deleteAfterSeconds: seconds })
        // getInfo now reads the lifetime from the new deleteAt.
        const state = sandboxState.get(sandbox)
        if (state) state.timeoutMs = undefined
      },

      // "Pauses a sandbox with its memory and disk kept"; resume brings it back
      // "where it was, its memory and processes as they were" (withruntime
      // 1.22.5, dist/generated/sandboxes.d.ts `Sandbox.pause` / `resume`).
      pause: async (sandbox: RuntimeSandbox) => {
        await sandbox.pause()
      },
      resume: async (sandbox: RuntimeSandbox) => {
        await sandbox.resume()
        return sandbox
      },
      pauseCapabilities: { memory: true },

      getUrl: async (sandbox: RuntimeSandbox, options: { port: number; protocol?: string }) => {
        const { port } = options
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port: ${port}`)
        }
        const config = sandboxState.get(sandbox)?.config
        const visibility = config?.previewVisibility ?? 'private'
        const preview = await sandbox.previews.create(port, {
          visibility,
          ...(visibility === 'private' && config?.previewTtlSeconds
            ? { ttlSeconds: config.previewTtlSeconds }
            : {}),
        })
        // A private preview's link carries its token; a browser opening it
        // keeps the token as a cookie for that one site.
        const url = new URL(preview.url)
        if (preview.token) url.searchParams.set('runtime_preview_token', preview.token)
        if (options.protocol) url.protocol = `${options.protocol.replace(/:$/, '')}:`
        return url.toString()
      },

      getInstance: (sandbox: RuntimeSandbox) => sandbox,

      filesystem: {
        readFile: async (sandbox: RuntimeSandbox, path: string): Promise<string> => {
          return new TextDecoder().decode(await sandbox.files.read(path))
        },

        writeFile: async (
          sandbox: RuntimeSandbox,
          path: string,
          content: string,
        ): Promise<void> => {
          await sandbox.files.write(path, content)
        },

        mkdir: async (sandbox: RuntimeSandbox, path: string): Promise<void> => {
          await sandbox.files.mkdir(path, { parents: true })
        },

        readdir: async (sandbox: RuntimeSandbox, path: string): Promise<FileEntry[]> => {
          const { items } = await sandbox.files.list({ path, depth: 1 })
          return items.map((entry) => ({
            name: entry.name ?? entry.path.split('/').pop() ?? entry.path,
            type: entry.type === 'directory' ? 'directory' : 'file',
            size: entry.size ?? 0,
            modified: new Date(entry.modifiedAt ?? 0),
          }))
        },

        exists: async (sandbox: RuntimeSandbox, path: string): Promise<boolean> => {
          return (await sandbox.files.stat(path)).exists
        },

        remove: async (sandbox: RuntimeSandbox, path: string): Promise<void> => {
          await sandbox.files.remove(path, { recursive: true })
        },
      },
    },

    snapshot: {
      create: async (config: RuntimeConfig, sandboxId: string, options?: CreateSnapshotOptions) => {
        const client = await getClient(config)
        const sandbox = await client.sandboxes.get(sandboxId)
        const labels = toLabels(options?.metadata)
        const snapshot = await sandbox.snapshot({
          ...(options?.name ? { name: options.name } : {}),
          ...(labels ? { labels } : {}),
        })
        return toSnapshot(snapshot)
      },

      list: async (config: RuntimeConfig, options?: ListSnapshotsOptions) => {
        const client = await getClient(config)
        const page = client.snapshots.list({
          ...(options?.sandboxId ? { sandbox: options.sandboxId } : {}),
          ...(options?.limit ? { limit: Math.min(options.limit, 100) } : {}),
        })
        // With no limit, every snapshot: the pages are read to the end.
        const snapshots = []
        for await (const snapshot of page) {
          snapshots.push(toSnapshot(snapshot))
          if (options?.limit && snapshots.length >= options.limit) break
        }
        return snapshots
      },

      delete: async (config: RuntimeConfig, snapshotId: string) => {
        const client = await getClient(config)
        try {
          await client.snapshots.delete(snapshotId)
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      },
    },
  },
})
