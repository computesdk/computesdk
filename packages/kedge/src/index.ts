import { defineProvider, escapeShellArg, InstanceSizeError, lifetimeSeconds } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateVolumeOptions,
  CreateTemplateOptions,
  DeclaredCommandLimit,
  ProviderTemplateManager,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
  Volume,
} from '@computesdk/provider'

import { ApiError, request, resolveConfig, warmProvider, type KedgeConfig, type ResolvedConfig } from './client'
import { sandboxPath, setDirectUrl } from './direct'
import { fileRequest, writeWithShell } from './files'

export type { KedgeConfig } from './client'

const PROVIDER = 'kedge' as const
const DEFAULT_TIMEOUT_MS = 300_000
const MAX_KEDGE_VCPUS = 32
const MAX_KEDGE_MEMORY_MIB = 65536

// Kedge gives "Each command ... a separate 10-minute limit" (https://kedge.dev/docs/sandboxes.md);
// runCommand sends `timeout` (seconds) only when given. The exec answer is one buffered response,
// read over HTTP/2 with no client timeout (http2.ts requestHttp2); with `http2: false` or a replaced
// global fetch it goes through fetch (client.ts request), which gives up after 300 s.
const KEDGE_COMMAND_LIMIT: DeclaredCommandLimit = { maxMs: 600_000 }

export interface KedgeCreateOptions extends CreateInstanceOptions {
  /** Select a preview-capable backend without opening any ports. */
  preview?: boolean
  ports?: number[]
  /** Override sandbox vCPUs (1..32). */
  cpus?: number
  /** Whether a one-vCPU sandbox can use up to four cores when available. Kedge allows it by default. */
  cpuBurst?: boolean
  /** Ephemeral scratch skips automatic crash recovery. Attached volumes keep their own policy. */
  scratchMode?: 'recoverable' | 'ephemeral'
  /** Override sandbox memory in MiB (256..65536). */
  memoryMb?: number
  /** Override per-sandbox network egress policy. */
  network?: boolean
}

export interface KedgeCreateTemplateOptions extends CreateTemplateOptions {
  sandboxId: string
}

export interface KedgeTemplate extends KedgeSnapshot {
  name: string
  templateId: string
}

export interface KedgeSnapshot {
  name?: string
  id: string
  provider: typeof PROVIDER
  createdAt: Date
  metadata?: Record<string, unknown>
}

export interface KedgeVolume extends Volume {
  id: string
  name: string
  sizeBytes?: number
  createdAt?: Date
}

export interface KedgeSandbox {
  scratchMode?: KedgeCreateOptions['scratchMode']
  id: string
  runtime: string
  status: string
  createdAt: Date
  /** Unset when the sandbox never expires. */
  expiresAt?: Date
}

interface KedgeSandboxResponse {
  scratch_mode?: KedgeCreateOptions['scratchMode']
  id: string
  runtime: string
  status: string
  created_at: string
  expires_at?: string
  /** Reaches this sandbox at its own host. Grants control of it, so never expose it. */
  direct_url?: string
}

interface KedgeExecResponse {
  stdout?: string
  stderr?: string
  exit_code?: number
  error?: string
}

interface KedgeSnapshotResponse {
  name?: string
  id: string
  source_sandbox_id?: string
  runtime: string
  status: string
  created_at: string
}

interface KedgeVolumeResponse {
  id: string
  name: string
  size_bytes?: number
  created_at?: string
}

const CURATED_RUNTIMES = new Set(['node20', 'python3', 'ruby', 'bash', 'cc', 'deno'])

// Keep credentials out of the native handle returned by getInstance().
const contexts = new WeakMap<KedgeSandbox, ResolvedConfig>()

function configFor(sandbox: KedgeSandbox): ResolvedConfig {
  const config = contexts.get(sandbox)
  if (!config) throw new Error('Unknown Kedge sandbox handle')
  return config
}

function toResult(record: KedgeSandboxResponse, config: ResolvedConfig) {
  const sandbox: KedgeSandbox = {
    scratchMode: record.scratch_mode,
    id: record.id,
    runtime: record.runtime,
    status: record.status,
    createdAt: new Date(record.created_at),
    expiresAt: record.expires_at ? new Date(record.expires_at) : undefined,
  }
  contexts.set(sandbox, config)
  if (record.direct_url) setDirectUrl(config, record.id, record.direct_url)
  return { instance: sandbox, instanceId: record.id }
}

async function refreshSandbox(sandbox: KedgeSandbox, action?: 'pause' | 'resume') {
  const config = configFor(sandbox)
  const path = sandboxPath(sandbox.id)
  const record = await request<KedgeSandboxResponse>(
    config, action ? 'POST' : 'GET', action ? `${path}/${action}` : path, undefined, sandbox.id
  )
  if (record?.direct_url) setDirectUrl(config, sandbox.id, record.direct_url)
  if (!record && !action) throw new Error('Kedge returned an empty sandbox record')
  sandbox.status = record?.status ?? (action === 'pause' ? 'paused' : 'running')
  if (record?.expires_at) sandbox.expiresAt = new Date(record.expires_at)
}

function toSnapshot(record: KedgeSnapshotResponse): KedgeSnapshot {
  return {
    id: record.id,
    provider: PROVIDER,
    createdAt: new Date(record.created_at),
    name: record.name,
    metadata: { runtime: record.runtime, status: record.status, sourceSandboxId: record.source_sandbox_id },
  }
}

function toVolume(record: KedgeVolumeResponse): KedgeVolume {
  return {
    id: record.id,
    name: record.name,
    sizeBytes: record.size_bytes,
    createdAt: record.created_at ? new Date(record.created_at) : undefined,
  }
}

function buildShellCommand(command: string, options?: RunCommandOptions): string[] {
  let full = command
  for (const [key, value] of Object.entries(options?.env ?? {})) {
    if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key)) throw new Error('Invalid environment variable name')
    full = `export ${key}="${escapeShellArg(String(value))}" || exit $?\n${full}`
  }
  if (options?.cwd) full = `cd -- "${escapeShellArg(options.cwd)}" || exit $?\n${full}`
  if (options?.background) {
    // A nonzero command exit must never trigger a second launch.
    const launch = `(
  if command -v nohup >/dev/null 2>&1; then
    exec nohup sh -c "$1"
  else
    exec sh -c "$1"
  fi
) </dev/null >/dev/null 2>&1 &`
    return ['sh', '-c', launch, 'sh', full]
  }
  return ['sh', '-c', full]
}

async function execOrThrow(
  sandbox: KedgeSandbox,
  cmd: string,
  errorPrefix: string,
  runCommand: (sandbox: KedgeSandbox, command: string) => Promise<CommandResult>
): Promise<string> {
  const result = await runCommand(sandbox, cmd)
  if (result.exitCode !== 0) throw new Error(`${errorPrefix}: ${result.stderr}`)
  return result.stdout
}

async function saveSnapshot(config: KedgeConfig, instanceId: string, name?: string) {
  const record = await request<KedgeSnapshotResponse>(
    resolveConfig(config), 'POST', `${sandboxPath(instanceId)}/snapshots`,
    name ? { name } : undefined, instanceId
  )
  if (!record?.id) throw new Error('Kedge snapshot create returned no ID')
  return toSnapshot(record)
}

async function listSnapshots(config: KedgeConfig) {
  const records = await request<KedgeSnapshotResponse[]>(resolveConfig(config), 'GET', '/sandboxes/snapshots')
  return Array.isArray(records) ? records : []
}

async function deleteSnapshot(config: KedgeConfig, id: string) {
  try {
    await request<void>(resolveConfig(config), 'DELETE', `/sandboxes/snapshots/${encodeURIComponent(id)}`)
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error
  }
}

function toTemplate(snapshot: KedgeSnapshot): KedgeTemplate {
  if (!snapshot.name) throw new Error(`Kedge did not save the template name. Snapshot ${snapshot.id} was created.`)
  return { ...snapshot, name: snapshot.name, templateId: snapshot.id }
}

function templateSnapshotId(id?: string) {
  return id?.startsWith('snp_') || id?.startsWith('snp1_') ? id : undefined
}

const kedgeProvider = defineProvider<KedgeSandbox, KedgeConfig, KedgeTemplate, KedgeSnapshot, KedgeVolume>({
  name: PROVIDER,
  sizes: (_config, profile, opts?: KedgeCreateOptions) => {
    if (opts?.snapshotId || templateSnapshotId(opts?.templateId)) {
      throw new InstanceSizeError('conflict', 'snapshot restores keep the source size. Omit sizeClass.')
    }
    if (opts?.cpus !== undefined || opts?.memoryMb !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with cpus or memoryMb')
    }
    if (opts?.cpuBurst && profile.vcpus !== 1) {
      return { status: 'unsupported', reason: 'cpuBurst requires a one-vCPU size (xs or sm).' }
    }
    if (profile.vcpus > MAX_KEDGE_VCPUS || profile.memoryMiB > MAX_KEDGE_MEMORY_MIB) {
      return {
        status: 'unsupported',
        reason: `Kedge supports up to ${MAX_KEDGE_VCPUS} vCPU / ${MAX_KEDGE_MEMORY_MIB} MiB; ${profile.sizeClass} exceeds this.`,
      }
    }
    return { status: 'supported', nativeOptions: { cpus: profile.vcpus, memoryMb: profile.memoryMiB } }
  },
  methods: {
    instances: {
      // `ttl_seconds` counts from creation and has no maximum (https://kedge.dev/docs/sandboxes).
      lifetime: { unbounded: true, defaultMs: DEFAULT_TIMEOUT_MS },
      commandLimit: KEDGE_COMMAND_LIMIT,
      pauseCapabilities: { memory: true },

      create: async (config: KedgeConfig, options?: KedgeCreateOptions) => {
        const resolved = resolveConfig(config)
        const cpus = options?.cpus
        const memoryMb = options?.memoryMb
        const network = options?.network ?? resolved.network
        const template = templateSnapshotId(options?.templateId)
        if (options?.templateId && options.snapshotId) throw new Error('Choose either templateId or snapshotId.')
        if (template && (options?.runtime || options?.image)) throw new Error('Templates keep their runtime and image.')
        const snapshotId = options?.snapshotId ?? template
        if (options?.cpuBurst && cpus !== 1 && !snapshotId) {
          throw new Error('cpuBurst requires one vCPU. Set cpus to 1 or choose xs or sm.')
        }
        const image = options?.image && !CURATED_RUNTIMES.has(options.image) ? options.image : undefined
        const explicitRuntime =
          options?.runtime ||
          (!template && options?.templateId) ||
          (options?.image && CURATED_RUNTIMES.has(options.image) ? options.image : undefined)

        if (snapshotId && (cpus !== undefined || memoryMb !== undefined || options?.cpuBurst !== undefined || image)) {
          throw new Error('Kedge snapshot restores keep the source size and image. Omit cpus, memoryMb, cpuBurst and image.')
        }
        if ((options?.volumes?.length ?? 0) > 1) {
          throw new Error('Kedge supports one volume per sandbox. Pass a single mount.')
        }
        if (snapshotId && options?.volumes?.length) {
          throw new Error('Kedge does not support attaching volumes when restoring from a snapshot')
        }
        if (options?.volumes?.some(v => v.readOnly)) {
          throw new Error('Kedge does not support read-only volume mounts')
        }

        const payload: Record<string, unknown> = {
          ttl_seconds: lifetimeSeconds(options?.timeout ?? DEFAULT_TIMEOUT_MS),
        }
        if (snapshotId) {
          payload.snapshot_id = snapshotId
          if (explicitRuntime) payload.runtime = explicitRuntime
        } else if (image) {
          payload.image = image
        } else {
          payload.runtime = explicitRuntime || resolved.runtime
        }
        if (cpus !== undefined) payload.cpus = cpus
        if (options?.cpuBurst !== undefined) payload.cpu_burst = options.cpuBurst
        if (options?.scratchMode !== undefined) payload.scratch_mode = options.scratchMode
        if (memoryMb !== undefined) payload.memory_mb = memoryMb
        if (network !== undefined) payload.network = network
        if (options?.preview || options?.ports?.length) payload.preview = true
        if (options?.volumes?.length) {
          payload.volumes = options.volumes.map(v => ({
            volume_id: typeof v.volume === 'string' ? v.volume : (v.volume.id ?? v.volume.name),
            mount_path: v.mountPath,
          }))
        }

        const record = await request<KedgeSandboxResponse>(resolved, 'POST', '/sandboxes', payload)
        if (!record?.id) throw new Error('Kedge create returned a sandbox without an ID')
        return toResult(record, resolved)
      },

      getById: async (config: KedgeConfig, sandboxId: string) => {
        const resolved = resolveConfig(config)
        try {
          const record = await request<KedgeSandboxResponse>(resolved, 'GET', sandboxPath(sandboxId), undefined, sandboxId)
          return record?.id ? toResult(record, resolved) : null
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) return null
          throw error
        }
      },

      list: async (config: KedgeConfig) => {
        const resolved = resolveConfig(config)
        const records = await request<KedgeSandboxResponse[]>(resolved, 'GET', '/sandboxes')
        return Array.isArray(records) ? records.map(record => toResult(record, resolved)) : []
      },

      destroy: async (config: KedgeConfig, sandboxId: string) => {
        const resolved = resolveConfig(config)
        try {
          await request<void>(resolved, 'DELETE', sandboxPath(sandboxId), undefined, sandboxId)
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error
        }
        setDirectUrl(resolved, sandboxId)
      },

      pause: sandbox => refreshSandbox(sandbox, 'pause'),
      resume: sandbox => refreshSandbox(sandbox, 'resume'),

      runCommand: async (
        sandbox: KedgeSandbox,
        command: string,
        options?: RunCommandOptions
      ): Promise<CommandResult> => {
        const startTime = Date.now()
        const body: Record<string, unknown> = { cmd: buildShellCommand(command, options) }
        if (options?.timeout) body.timeout = lifetimeSeconds(options.timeout)

        const result = await request<KedgeExecResponse>(
          configFor(sandbox),
          'POST',
          `${sandboxPath(sandbox.id)}/exec`,
          body,
          sandbox.id
        )
        const durationMs = Date.now() - startTime
        if (typeof result?.exit_code !== 'number') {
          return { stdout: '', stderr: result?.error || 'Kedge exec returned no exit code', exitCode: 1, durationMs }
        }
        return {
          stdout: result.stdout ?? '',
          stderr: result.stderr || result.error || '',
          exitCode: result.exit_code,
          durationMs,
        }
      },

      getInfo: async (sandbox: KedgeSandbox): Promise<InstanceInfo> => {
        // Another client can pause or destroy the VM.
        await refreshSandbox(sandbox)
        return {
          id: sandbox.id,
          provider: PROVIDER,
          status: sandbox.status === 'running' ? 'running' : 'stopped',
          createdAt: sandbox.createdAt,
          timeout: sandbox.expiresAt ? Math.max(0, sandbox.expiresAt.getTime() - sandbox.createdAt.getTime()) : 0,
          metadata: { runtime: sandbox.runtime, expiresAt: sandbox.expiresAt?.toISOString() },
        }
      },

      replacesUrlTokens: true,
      getUrl: async (sandbox, { port, protocol = 'https', public: isPublic, newToken }) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 to 65535.')
        if (!['http', 'https', 'ws', 'wss'].includes(protocol)) throw new Error('Use HTTP or WebSocket previews.')
        if (isPublic && newToken) throw new Error('Only private previews have tokens.')
        const result = await request<{ url: string }>(
          configFor(sandbox), 'POST', `${sandboxPath(sandbox.id)}/preview`,
          { port, public: isPublic, new_token: newToken }, sandbox.id
        )
        if (!result?.url?.startsWith('https://')) throw new Error('Kedge returned no HTTPS preview URL.')
        return protocol.startsWith('ws') ? result.url.replace(/^https:/, 'wss:') : result.url
      },

      filesystem: {
        readFile: async (sandbox, path, runCommand) => {
          const res = await fileRequest(configFor(sandbox), sandbox.id, path, 'GET')
          if (res !== null) return res
          return execOrThrow(sandbox, `cat -- "${escapeShellArg(path)}"`, `Failed to read ${path}`, runCommand)
        },
        writeFile: async (sandbox, path, content, runCommand) => {
          const res = await fileRequest(configFor(sandbox), sandbox.id, path, 'PUT', content)
          if (res === null) {
            await writeWithShell(path, content, cmd => execOrThrow(sandbox, cmd, `Failed to write ${path}`, runCommand))
          }
        },
        mkdir: async (sandbox, path, runCommand) => {
          await execOrThrow(sandbox, `mkdir -p -- "${escapeShellArg(path)}"`, `Failed to create ${path}`, runCommand)
        },
        readdir: async (sandbox, path, runCommand): Promise<FileEntry[]> => {
          const stdout = await execOrThrow(
            sandbox,
            // BusyBox find lacks -printf. Terminate entries with NUL so names may contain newlines.
            `CDPATH=; cd -- "${escapeShellArg(path)}" || exit 1
if find . -maxdepth 0 -printf "" 2>/dev/null; then
  find . -mindepth 1 -maxdepth 1 -printf '%y %s %T@ %f\\0'
else
  for f in ./* ./.[!.]* ./..?*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    kind=f
    if [ -d "$f" ] && [ ! -L "$f" ]; then kind=d; fi
    meta=$(stat -c "%s %Y" "$f") || exit 1
    printf "%s %s %s\\000" "$kind" "$meta" "\${f#./}"
  done
fi`,
            `Failed to list ${path}`,
            runCommand
          )
          return stdout.split('\0').filter(Boolean).map(entry => {
            const [type, size, mtime, ...name] = entry.split(' ')
            return {
              name: name.join(' '),
              type: type === 'd' ? ('directory' as const) : ('file' as const),
              size: Number(size) || 0,
              modified: new Date(Math.round(Number(mtime) * 1000)),
            }
          })
        },
        exists: async (sandbox, path, runCommand) =>
          (await runCommand(sandbox, `test -e "${escapeShellArg(path)}"`)).exitCode === 0,
        remove: async (sandbox, path, runCommand) => {
          const res = await fileRequest(configFor(sandbox), sandbox.id, path, 'DELETE')
          if (res === null) {
            await execOrThrow(sandbox, `rm -rf -- "${escapeShellArg(path)}"`, `Failed to remove ${path}`, runCommand)
          }
        },
      },

      getInstance: (sandbox: KedgeSandbox): KedgeSandbox => sandbox,
    },

    template: {
      create: async (config, options) => {
        const { name, sandboxId, description, metadata } = options as KedgeCreateTemplateOptions
        if (!name?.trim() || !sandboxId) throw new Error('Kedge templates require name and sandboxId.')
        if (description !== undefined || metadata !== undefined) throw new Error('Kedge templates support a name only.')
        return toTemplate(await saveSnapshot(config, sandboxId, name.trim()))
      },
      list: async (config, options) => {
        const records = await listSnapshots(config)
        return records.filter(r => r.name).slice(0, options?.limit).map(r => toTemplate(toSnapshot(r)))
      },
      delete: deleteSnapshot,
    },

    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: true,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'immediate',
      },
      create: (config, instanceId, options) => saveSnapshot(config, instanceId, options?.name),
      list: async (config, options): Promise<KedgeSnapshot[]> => {
        const records = await listSnapshots(config)
        const source = options?.instanceId ?? options?.sandboxId
        const matches = source === undefined ? records : records.filter(r => r.source_sandbox_id === source)
        return matches.slice(0, options?.limit).map(toSnapshot)
      },
      delete: deleteSnapshot,
    },

    volume: {
      create: async (config: KedgeConfig, options: CreateVolumeOptions): Promise<KedgeVolume> => {
        const resolved = resolveConfig(config)
        const record = await request<KedgeVolumeResponse>(resolved, 'POST', '/sandboxes/volumes', {
          name: options.name,
          ...(options.sizeBytes ? { size_bytes: options.sizeBytes } : {}),
        })
        if (!record?.id) throw new Error('Kedge volume create returned no ID')
        return toVolume(record)
      },
      get: async (config: KedgeConfig, volumeIdOrName: string): Promise<KedgeVolume | null> => {
        const resolved = resolveConfig(config)
        try {
          const record = await request<KedgeVolumeResponse>(
            resolved,
            'GET',
            `/sandboxes/volumes/${encodeURIComponent(volumeIdOrName)}`
          )
          return record?.id ? toVolume(record) : null
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) return null
          throw error
        }
      },
      list: async (config, options): Promise<KedgeVolume[]> => {
        const resolved = resolveConfig(config)
        const records = await request<KedgeVolumeResponse[]>(resolved, 'GET', '/sandboxes/volumes')
        return Array.isArray(records) ? records.slice(0, options?.limit).map(toVolume) : []
      },
      delete: async (config: KedgeConfig, volumeIdOrName: string): Promise<void> => {
        const resolved = resolveConfig(config)
        try {
          await request<void>(resolved, 'DELETE', `/sandboxes/volumes/${encodeURIComponent(volumeIdOrName)}`)
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error
        }
      },
    },
  },
})

type KedgeProvider = Omit<ReturnType<typeof kedgeProvider>, 'template'> & {
  readonly template: ProviderTemplateManager<KedgeTemplate, KedgeCreateTemplateOptions>
}

/** Create a Kedge provider and connect to the API in the background. */
export function kedge(config: Parameters<typeof kedgeProvider>[0]): KedgeProvider {
  warmProvider(config)
  return kedgeProvider(config) as KedgeProvider
}
