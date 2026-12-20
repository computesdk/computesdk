/**
 * @computesdk/offbox - Offbox provider for ComputeSDK.
 *
 * Offbox (https://offbox.sh) runs sandboxes in the cloud. An
 * idle machine sleeps with its memory and wakes on its next command. The
 * adapter calls Offbox's public HTTP API with `fetch`; there is no vendor SDK.
 */

import { randomUUID } from 'node:crypto'

import { defineProvider, escapeShellArg, TIMEOUT_EXIT_CODE } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider'
import type { Snapshot } from 'computesdk'

import { createApi, OffboxError, resolveConfig } from './api'
import type { CreateBody, ExecEvent, OffboxApi, Resources, SnapshotInfo, Workspace } from './api'
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  EXEC_MAX_TIMEOUT_MS,
  OFFBOX_SIZES,
  offboxCommandLimit,
  offboxLifetime,
  offboxPauseCapabilities,
  offboxSizes,
  OFFBOX_MAX_TTL_SECONDS,
  type OffboxConfig,
} from './metadata'

export { OffboxError } from './api'
export { OFFBOX_SIZES, offboxMetadata, type OffboxConfig, type OffboxSize } from './metadata'

/** What `instance.getInstance()` returns: the workspace's id and name. */
export interface OffboxSandbox {
  /** The workspace's id (`ws_...`), which is the instance id. */
  readonly id: string
  /** The workspace's name, a DNS label: previews are served at `<port>--<name>.<preview domain>`. */
  readonly name: string
  readonly createdAt: Date
}

type ConfigWithApi = OffboxConfig & { __api?: OffboxApi }

function getApi(config: ConfigWithApi): OffboxApi {
  config.__api ??= createApi(resolveConfig(config))
  return config.__api
}

/** The API client and share links of each handle, kept off the object callers see. */
const apis = new WeakMap<OffboxSandbox, OffboxApi>()
const shares = new WeakMap<OffboxSandbox, Map<number, string>>()

function handle(api: OffboxApi, ws: Workspace): OffboxSandbox {
  const sandbox: OffboxSandbox = { id: ws.id, name: ws.name, createdAt: new Date(ws.created_at) }
  apis.set(sandbox, api)
  return sandbox
}

function apiOf(sandbox: OffboxSandbox): OffboxApi {
  const api = apis.get(sandbox)
  if (!api) throw new Error('Not an Offbox sandbox made by this provider')
  return api
}

/** How long past a command's own timeout the adapter still waits for Offbox to say it ended. */
const EXEC_GRACE_MS = 30_000
/** A share link lives this long: Offbox's maximum, 30 days. */
const SHARE_TTL_SECONDS = 2_592_000
const SNAPSHOT_READY_TIMEOUT_MS = 600_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const isAwake = (ws: Workspace) => (ws.status === 'running' || ws.status === 'idle') && ws.guest_connected === true
const isAsleep = (ws: Workspace) => ws.status === 'asleep' || ws.status === 'stopped'
const isGone = (ws: Workspace) =>
  ws.status === 'destroyed' || ws.status === 'destroying' || ws.desired_state === 'destroyed'

/**
 * Reads the workspace until `ready` holds. A machine that failed, or is gone,
 * ends the wait at once. Polls fast at first, since a machine boots in a few
 * seconds, then every half second.
 */
async function waitFor(
  api: OffboxApi,
  id: string,
  ready: (ws: Workspace) => boolean,
  what: string,
  signal?: AbortSignal,
): Promise<Workspace> {
  const started = Date.now()
  const deadline = started + api.config.readyTimeoutMs
  let last: Workspace | null = null
  for (;;) {
    signal?.throwIfAborted()
    try {
      last = await api.get(id, signal)
    } catch (error) {
      // A gateway error on one poll says nothing about the machine: ask again.
      if (!(error instanceof OffboxError) || error.status === undefined || error.status < 500) throw error
    }
    if (last) {
      if (ready(last)) return last
      if (last.status === 'failed') {
        throw new Error(`Offbox workspace ${last.name} failed: ${last.status_message || 'no reason given'}`)
      }
      if (isGone(last)) throw new Error(`Offbox workspace ${last.name} was destroyed`)
    }
    if (Date.now() >= deadline) {
      throw new Error(`Offbox workspace ${id} was not ${what} after ${api.config.readyTimeoutMs} ms (${last?.status ?? 'unknown'})`)
    }
    await sleep(Date.now() - started < 10_000 ? 100 : 500)
  }
}

function randomName(): string {
  return `csdk-${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

/** The shape a create asks for: a named size, or CPUs, memory and disk. */
function shape(options: CreateInstanceOptions | undefined): Pick<CreateBody['spec'], 'size' | 'resources'> {
  const { size, cpus, memoryMb, diskGb } = options ?? {}
  if (size !== undefined) {
    if (cpus !== undefined || memoryMb !== undefined) {
      throw new Error('Offbox takes a named size or cpus/memoryMb, not both')
    }
    if (!Object.prototype.hasOwnProperty.call(OFFBOX_SIZES, size)) {
      throw new Error(`Unknown Offbox size "${size}": use ${Object.keys(OFFBOX_SIZES).join(', ')}, or cpus and memoryMb`)
    }
    return diskGb === undefined ? { size } : { resources: { ...toResources(OFFBOX_SIZES[size as keyof typeof OFFBOX_SIZES]), disk_gb: diskGb } }
  }
  if (cpus === undefined && memoryMb === undefined && diskGb === undefined) return {}
  if ((cpus === undefined) !== (memoryMb === undefined)) {
    throw new Error('Offbox needs both cpus and memoryMb for a custom shape')
  }
  const resources: Resources = {}
  if (cpus !== undefined) resources.cpus = cpus
  if (memoryMb !== undefined) resources.memory_mb = memoryMb
  if (diskGb !== undefined) resources.disk_gb = diskGb
  return { resources }
}

const toResources = (size: { cpus: number; memoryMb: number }): Resources => ({ cpus: size.cpus, memory_mb: size.memoryMb })

/**
 * `timeout` as Offbox's `ttl_seconds`: whole seconds, rounded up so the
 * machine never ends before the time asked. Offbox takes up to 30 days; a
 * longer timeout, or none, asks for no limit, so the machine still lives at
 * least as long as asked.
 */
function ttlSeconds(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined
  const seconds = Math.ceil(timeoutMs / 1000)
  return seconds <= OFFBOX_MAX_TTL_SECONDS ? seconds : undefined
}

function createBody(api: OffboxApi, options: CreateInstanceOptions | undefined): CreateBody {
  const spec: CreateBody['spec'] = { agent: { kind: 'claude' }, ...shape(options) }
  // A machine made from a snapshot takes the snapshot's image.
  if (!options?.snapshotId) spec.image = options?.image || options?.templateId || api.config.image
  if (options?.envs && Object.keys(options.envs).length > 0) spec.env = options.envs
  if (api.config.idleTimeoutMs !== undefined) spec.idle_timeout_seconds = Math.max(1, Math.ceil(api.config.idleTimeoutMs / 1000))
  const ttl = ttlSeconds(options?.timeout)
  if (ttl !== undefined) spec.ttl_seconds = ttl
  const body: CreateBody = { name: options?.name || randomName(), project: api.config.project, spec }
  if (api.config.pool) body.pool = api.config.pool
  if (options?.snapshotId) body.snapshot = options.snapshotId
  return body
}

/**
 * Creates the workspace. Offbox's create has no idempotency key, so when the
 * answer is lost the workspace is looked up by name rather than created a
 * second time. Only a name the adapter generated is looked up: a caller's
 * name may already belong to a workspace this call did not make, which the
 * adapter must neither adopt nor destroy.
 */
async function createWorkspace(api: OffboxApi, body: CreateBody, generatedName: boolean, signal?: AbortSignal): Promise<Workspace> {
  try {
    return await api.create(body, signal)
  } catch (error) {
    if (error instanceof OffboxError && error.status !== undefined && error.status < 500) throw error
    if (signal?.aborted || !generatedName) throw error
    const made = await api.get(body.name).catch(() => null)
    if (made && made.project === body.project && !isGone(made)) return made
    throw error
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

async function runCommand(sandbox: OffboxSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const api = apiOf(sandbox)
  const started = Date.now()
  for (const name of Object.keys(options?.env ?? {})) {
    if (!ENV_NAME.test(name)) throw new Error(`Invalid environment variable name: ${JSON.stringify(name)}`)
  }
  // Offbox reads `cwd` relative to the checkout; ComputeSDK's may be absolute, so the shell changes directory.
  let line = options?.cwd ? `cd "${escapeShellArg(options.cwd)}" || exit $?\n${command}` : command
  if (options?.background) {
    // Its own session, so it outlives the request that started it; its output stays in the machine.
    line = `setsid nohup sh -c "${escapeShellArg(line)}" >/dev/null 2>&1 </dev/null &`
  }
  const timeoutMs = Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.ceil(options?.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS)))
  const body = { command: line, timeout_ms: timeoutMs, ...(options?.env && Object.keys(options.env).length > 0 ? { env: options.env } : {}) }

  // Offbox stops the command at `timeout_ms`; the local timer only covers an answer that never comes.
  const response = await api.exec(sandbox.id, body, AbortSignal.timeout(timeoutMs + EXEC_GRACE_MS))
  if (!response.body) throw new OffboxError('Offbox answered the command without a stream')

  let stdout = ''
  let stderr = ''
  let exit: Extract<ExecEvent, { type: 'exit' }> | undefined
  const take = (text: string) => {
    if (!text.trim()) return
    const event = JSON.parse(text) as ExecEvent
    if (event.type === 'stdout') {
      stdout += event.data
      options?.onStdout?.(event.data)
    } else if (event.type === 'stderr') {
      stderr += event.data
      options?.onStderr?.(event.data)
    } else if (event.type === 'exit') {
      exit = event
    } else if (event.type === 'error') {
      throw new OffboxError(`Offbox lost the command: ${event.detail ?? event.title ?? 'no reason given'}`, event.status)
    }
  }

  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true })
    let newline: number
    while ((newline = pending.indexOf('\n')) >= 0) {
      take(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
    }
  }
  take(pending + decoder.decode())

  if (!exit) throw new OffboxError('The command\'s answer ended before its exit; it may or may not have finished')
  const durationMs = Date.now() - started
  if (exit.timed_out) {
    return { stdout, stderr: `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}Command timed out after ${timeoutMs}ms`, exitCode: TIMEOUT_EXIT_CODE, durationMs }
  }
  if (exit.note) stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}${exit.note}\n`
  return { stdout, stderr, exitCode: exit.exit_code, durationMs }
}

function toSnapshot(info: SnapshotInfo): Snapshot {
  return {
    id: info.id,
    provider: 'offbox',
    createdAt: new Date(info.created_at),
    metadata: { name: info.name, state: info.state, workspaceId: info.workspace_id, image: info.image, resources: info.resources },
  }
}

type FsRunCommand = (sandbox: OffboxSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>

export const offbox = defineProvider<OffboxSandbox, ConfigWithApi, never, Snapshot>({
  name: 'offbox',
  sizes: offboxSizes,
  methods: {
    instances: {
      // `timeout` is sent as `ttl_seconds`: Offbox removes the machine that long after it is created, asleep or not.
      // Native options: `size` (small, standard, large, xlarge) or `cpus` with `memoryMb`, and `diskGb`.
      create: async (config: ConfigWithApi, options?: CreateInstanceOptions) => {
        const api = getApi(config)
        const signal = options?.signal
        const ws = await createWorkspace(api, createBody(api, options), !options?.name, signal)
        try {
          const ready = await waitFor(api, ws.id, isAwake, 'ready', signal)
          return { instance: handle(api, ready), instanceId: ready.id }
        } catch (error) {
          // A machine that never became ready is of no use to the caller: do not leave it running.
          await api.destroy(ws.id).catch(() => undefined)
          throw error
        }
      },

      // Reads the workspace without waking it when it sleeps.
      getById: async (config: ConfigWithApi, instanceId: string) => {
        const api = getApi(config)
        const ws = await api.get(instanceId)
        if (!ws || isGone(ws)) return null
        return { instance: handle(api, ws), instanceId: ws.id }
      },

      // Only the configured project's workspaces, and never a worktree's workbench or a runner that
      // Offbox's own tools made there: cleanup that destroys what list() returns must not reach them.
      list: async (config: ConfigWithApi) => {
        const api = getApi(config)
        const all = await api.list()
        return all.filter((ws) => !isGone(ws) && !ws.kind).map((ws) => ({ instance: handle(api, ws), instanceId: ws.id }))
      },

      destroy: async (config: ConfigWithApi, instanceId: string) => {
        await getApi(config).destroy(instanceId)
      },

      // One streamed exec request; a sleeping machine is woken by Offbox first.
      runCommand,
      streamCommand: runCommand,

      getInfo: async (sandbox: OffboxSandbox): Promise<InstanceInfo> => {
        const ws = await apiOf(sandbox).get(sandbox.id)
        if (!ws) throw new Error(`Offbox workspace ${sandbox.id} not found`)
        return {
          id: ws.id,
          provider: 'offbox',
          status: ws.status === 'running' || ws.status === 'idle' ? 'running' : ws.status === 'failed' ? 'error' : 'stopped',
          createdAt: new Date(ws.created_at),
          timeout: (ws.spec?.ttl_seconds ?? 0) * 1000,
          metadata: {
            name: ws.name,
            project: ws.project,
            state: ws.status,
            ...(ws.spec?.image && { image: ws.spec.image }),
            ...(ws.spec?.size && { size: ws.spec.size }),
            ...(ws.spec?.resources && { resources: ws.spec.resources }),
            ...(ws.spec?.snapshot && { snapshot: ws.spec.snapshot }),
          },
        }
      },

      replacesUrlTokens: true,

      // A share link: anyone who has it reaches the port, with no sign-in, for 30 days or until the sandbox is
      // destroyed. Offbox shows a link's secret once and a new link for a port revokes the previous one, so a
      // handle keeps the link it made; `newToken: true` replaces it.
      getUrl: async (sandbox: OffboxSandbox, options: { port: number; protocol?: string; newToken?: boolean }): Promise<string> => {
        let links = shares.get(sandbox)
        if (!links) shares.set(sandbox, (links = new Map()))
        let link = options.newToken ? undefined : links.get(options.port)
        if (!link) {
          link = await apiOf(sandbox).share(sandbox.id, options.port, SHARE_TTL_SECONDS)
          links.set(options.port, link)
        }
        if (!options.protocol) return link
        const url = new URL(link)
        url.protocol = `${options.protocol}:`
        return url.toString()
      },

      getInstance: (sandbox: OffboxSandbox) => sandbox,

      // Sleep saves memory and disk and frees the machine's compute; a resume, or any command, wakes it
      // with its programs where they were.
      pause: async (sandbox: OffboxSandbox) => {
        const api = apiOf(sandbox)
        await api.sleep(sandbox.id)
        await waitFor(api, sandbox.id, isAsleep, 'asleep')
      },
      resume: async (sandbox: OffboxSandbox) => {
        const api = apiOf(sandbox)
        await api.start(sandbox.id)
        await waitFor(api, sandbox.id, isAwake, 'awake')
      },
      pauseCapabilities: offboxPauseCapabilities,

      lifetime: offboxLifetime,
      commandLimit: offboxCommandLimit,
      // No extendLifetime: there is no deadline to move.

      // Paths are absolute, or relative to the machine's checkout directory, where commands also start.
      filesystem: {
        readFile: async (sandbox: OffboxSandbox, path: string): Promise<string> => apiOf(sandbox).readFile(sandbox.id, path),

        // Offbox writes beside the target and renames over it, and makes missing directories.
        writeFile: async (sandbox: OffboxSandbox, path: string, content: string): Promise<void> => {
          await apiOf(sandbox).writeFile(sandbox.id, path, content)
        },

        mkdir: async (sandbox: OffboxSandbox, path: string, run: FsRunCommand): Promise<void> => {
          const r = await run(sandbox, `mkdir -p -- "${escapeShellArg(path)}"`)
          if (r.exitCode !== 0) throw new Error(`Failed to create directory ${path}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`)
        },

        readdir: async (sandbox: OffboxSandbox, path: string, run: FsRunCommand): Promise<FileEntry[]> => {
          // ls, not find -printf: BusyBox images lack -printf. ls succeeds on a plain file, so
          // directories are checked first; the trailing slash lists a symlinked directory's contents.
          const q = `"${escapeShellArg(path)}"`
          const r = await run(sandbox, `test -d ${q} || { echo "Not a directory" >&2; exit 1; }; LC_ALL=C ls -la -- ${q}/`)
          if (r.exitCode !== 0) throw new Error(`Cannot read directory ${path}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`)
          const entries: FileEntry[] = []
          for (const line of r.stdout.split('\n')) {
            if (!line.trim() || line.startsWith('total ')) continue
            const parts = line.split(/\s+/)
            if (parts.length < 9) continue
            const name = parts.slice(8).join(' ')
            if (name === '.' || name === '..') continue
            entries.push({
              name: parts[0].startsWith('l') ? name.split(' -> ')[0] : name,
              type: parts[0].startsWith('d') ? 'directory' : 'file',
              size: Number.parseInt(parts[4], 10) || 0,
            })
          }
          return entries
        },

        exists: async (sandbox: OffboxSandbox, path: string, run: FsRunCommand): Promise<boolean> => {
          const r = await run(sandbox, `test -e "${escapeShellArg(path)}"`)
          return r.exitCode === 0
        },

        remove: async (sandbox: OffboxSandbox, path: string, run: FsRunCommand): Promise<void> => {
          const r = await run(sandbox, `rm -rf -- "${escapeShellArg(path)}"`)
          if (r.exitCode !== 0) throw new Error(`Failed to remove ${path}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`)
        },
      },
    },

    snapshot: {
      // A snapshot is the machine's disk at one instant, taken while it runs on. Memory is not saved: a
      // sandbox made from it boots cold, with the files there and no programs running. One snapshot starts
      // any number of sandboxes. A copy that takes over a minute is `pending` first: wait with waitUntilReady().
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' },

      // `name`: lower-case letters, digits and single hyphens, at most 40 characters, unique in the organisation.
      create: async (config: ConfigWithApi, instanceId: string, options?: CreateSnapshotOptions): Promise<Snapshot> => {
        const info = await getApi(config).takeSnapshot(instanceId, options?.name)
        if (info.state === 'failed') throw new Error(`Offbox snapshot ${info.id} failed: ${info.message || 'no reason given'}`)
        return toSnapshot(info)
      },

      list: async (config: ConfigWithApi, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const rows = await getApi(config).listSnapshots(options?.instanceId ?? options?.sandboxId)
        const kept = rows.filter((row) => row.state !== 'deleting')
        return kept.slice(0, options?.limit ?? kept.length).map(toSnapshot)
      },

      delete: async (config: ConfigWithApi, snapshotId: string): Promise<void> => {
        await getApi(config).deleteSnapshot(snapshotId)
      },

      waitUntilReady: async (config: ConfigWithApi, snapshotId: string, options?: { timeoutMs?: number }): Promise<void> => {
        const api = getApi(config)
        const deadline = Date.now() + (options?.timeoutMs ?? SNAPSHOT_READY_TIMEOUT_MS)
        for (let delay = 500; ; delay = Math.min(delay * 1.5, 5000)) {
          const info = await api.getSnapshot(snapshotId)
          if (!info) throw new Error(`Offbox snapshot ${snapshotId} not found`)
          if (info.state === 'ready') return
          if (info.state !== 'pending') throw new Error(`Offbox snapshot ${snapshotId} is ${info.state}: ${info.message || 'not ready'}`)
          if (Date.now() + delay > deadline) throw new Error(`Offbox snapshot ${snapshotId} is not ready yet`)
          await sleep(delay)
        }
      },
    },
  },
})

export default offbox
