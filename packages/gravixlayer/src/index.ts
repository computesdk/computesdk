/**
 * @computesdk/gravixlayer — GravixLayer provider for ComputeSDK.
 *
 * Cloud runtimes with a native filesystem API, live command streaming,
 * port publishing, templates, snapshots, and bucket-mount volumes.
 *
 * @see https://gravixlayer.ai
 */

import { defineProvider, isUnifiedVolumeMounts, resolveVolumeRef } from '@computesdk/provider'

import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  FileEntry,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  InstanceSizeClass,
  InstanceSizeManager,
  Provider,
  ProviderTemplateManager,
  RunCommandOptions,
  SandboxInfo,
  CreateVolumeOptions,
  ListVolumesOptions,
} from '@computesdk/provider'
import { GravixLayer, Runtime, TemplateBuilder, type RuntimeInfo, type StorageBucket } from 'gravixlayer'

export type { Runtime as GravixLayerRuntime }

export interface GravixLayerConfig {
  apiKey?: string
  baseUrl?: string
  cloud?: string
  region?: string
  timeout?: number
  maxRetries?: number
  http2?: boolean
  /** Template name to boot per standard `sizeClass`; defaults to {@link GRAVIXLAYER_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>
}

/**
 * GravixLayer fixes CPU and memory when a template is built, so each standard
 * size boots its own template. The platform ships these `base-*` templates
 * with matching shapes; `scripts/provider-setup.mjs gravixlayer` builds them
 * on deployments where they are absent.
 */
export const GRAVIXLAYER_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'base-xsmall',
  sm: 'base-small',
  md: 'base-medium',
  lg: 'base-large',
  xl: 'base-xlarge',
  '2xl': 'base-2xlarge',
})

function sizeTemplateOf(config: GravixLayerConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? GRAVIXLAYER_SIZE_TEMPLATES[sizeClass]
  return typeof name === 'string' && name.trim() ? name : undefined
}

/** A create that failed because a standard-size template was never built on this project. */
function missingSizeTemplate(config: GravixLayerConfig, templateId: unknown, error: unknown): string | undefined {
  if (typeof templateId !== 'string' || !isNotFound(error)) return undefined
  const sizeClass = (Object.keys(GRAVIXLAYER_SIZE_TEMPLATES) as InstanceSizeClass[]).find(c => sizeTemplateOf(config, c) === templateId)
  if (!sizeClass) return undefined
  return `GravixLayer size template '${templateId}' (sizeClass ${sizeClass}) is not available on this project; build it with \`template.create\` or point \`sizeTemplates.${sizeClass}\` at an existing template`
}

/**
 * Snapshots default to `hot` (filesystem and memory), so tmpfs paths such as
 * `/tmp` survive restore. Pass `kind: 'cold'` (or
 * `metadata.kind`) for a filesystem-only snapshot of the persistent disk.
 */
function snapshotKind(options?: CreateSnapshotOptions): 'hot' | 'cold' {
  const value =
    (options as { kind?: unknown } | undefined)?.kind ?? options?.metadata?.kind ?? 'hot'
  if (value !== 'hot' && value !== 'cold') {
    throw new Error(`Invalid GravixLayer snapshot kind: ${String(value)}. Use 'hot' or 'cold'.`)
  }
  return value
}

/** GravixLayer requires a snapshot name; generate a unique one when none is given. */
function defaultSnapshotName(): string {
  return `computesdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** Snapshot returned by this provider's snapshot manager. */
export interface GravixLayerSnapshot {
  id: string
  provider: 'gravixlayer'
  createdAt: Date
  metadata: {
    name: string
    state: string
    kind: string
  }
}

/** Template returned by this provider's template manager. */
export interface GravixLayerTemplate {
  id: string
  provider: 'gravixlayer'
  name: string
  createdAt: Date
}

/** Extra fields accepted on template.create beyond ComputeSDK's base options. */
export interface GravixLayerCreateTemplateOptions extends CreateTemplateOptions {
  fromImage?: string
  dockerfile?: string
  run?: string[]
  vcpu?: number
  memoryMb?: number
  diskMb?: number
}

/** Public provider with GravixLayer-specific template.create options. */
export interface GravixLayerProvider
  extends Provider<Runtime, GravixLayerTemplate, GravixLayerSnapshot> {
  template: ProviderTemplateManager<GravixLayerTemplate, GravixLayerCreateTemplateOptions>
  readonly sizes: InstanceSizeManager
}

interface ResolvedClientOptions {
  apiKey: string
  baseUrl?: string
  cloud?: string
  region?: string
  timeout?: number
  maxRetries: number
  http2: boolean
}

const clients = new Map<string, GravixLayer>()

/**
 * Fast path over `clients`: a provider instance's config object resolves once,
 * and later calls on the same instance skip resolution and the identity string.
 * The entry also snapshots the raw config fields and the env vars resolution
 * consulted, so a mutated config object or a changed env var falls through to a
 * fresh resolve — identical semantics to resolving on every call. `WeakMap`
 * means the entry dies with the config; it cannot leak. Two provider instances
 * with equivalent options still share one client through the `clients` map.
 */
interface CachedResolution {
  client: GravixLayer
  config: Pick<
    GravixLayerConfig,
    'apiKey' | 'baseUrl' | 'cloud' | 'region' | 'timeout' | 'maxRetries' | 'http2'
  >
  env: [string | undefined, string | undefined, string | undefined, string | undefined]
}

let clientsByConfig = new WeakMap<GravixLayerConfig, CachedResolution>()

/** Clear the module-level GravixLayer client caches. For tests only. */
export function clearGravixLayerClients(): void {
  clients.clear()
  clientsByConfig = new WeakMap()
}

const createTimeoutMs = new WeakMap<object, number>()

/**
 * ComputeSDK status for every runtime status the API reports. Only a running
 * runtime accepts commands, so a paused or stopping one reports `stopped`.
 * A `Map`, so no status string can resolve to an `Object.prototype` member.
 */
const SANDBOX_STATUS: ReadonlyMap<string, SandboxInfo['status']> = new Map([
  ['creating', 'running'],
  ['running', 'running'],
  ['paused', 'stopped'],
  ['stopping', 'stopped'],
  ['stopped', 'stopped'],
  ['terminated', 'stopped'],
  ['timed_out', 'stopped'],
  ['failed', 'error'],
])

/** Statuses the API no longer counts as live. `getById` reports these as gone. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(['stopped', 'failed', 'terminated', 'timed_out'])

/** Runtime IDs are UUIDs. A string of any other shape cannot name a runtime. */
const RUNTIME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

/** Convert a millisecond timeout to whole seconds. Zero is allowed. */
function toTimeoutSeconds(ms: number, what: string): number {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`GravixLayer ${what} must be a non-negative finite number of milliseconds`)
  }
  return Math.ceil(ms / 1000)
}

function nonempty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function resolveClientOptions(config: GravixLayerConfig): ResolvedClientOptions {
  const apiKey = (config.apiKey ?? process.env.GRAVIXLAYER_API_KEY)?.trim()
  if (!apiKey) {
    throw new Error(
      'GravixLayer requires an API key. Pass `apiKey` or set the `GRAVIXLAYER_API_KEY` environment variable. Get a key at https://gravixlayer.ai .',
    )
  }

  const maxRetries = config.maxRetries ?? 0
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('GravixLayer maxRetries must be a non-negative integer')
  }

  const resolved: ResolvedClientOptions = {
    apiKey,
    maxRetries,
    http2: config.http2 ?? true,
  }

  const baseUrl = nonempty(config.baseUrl ?? process.env.GRAVIXLAYER_BASE_URL)
  if (baseUrl !== undefined) resolved.baseUrl = baseUrl

  const cloud = nonempty(config.cloud ?? process.env.GRAVIXLAYER_CLOUD)
  if (cloud !== undefined) resolved.cloud = cloud

  const region = nonempty(config.region ?? process.env.GRAVIXLAYER_REGION)
  if (region !== undefined) resolved.region = region

  if (config.timeout !== undefined) {
    if (!Number.isFinite(config.timeout) || config.timeout < 0) {
      throw new Error('GravixLayer timeout must be a non-negative finite number of milliseconds')
    }
    resolved.timeout = config.timeout
  }

  return resolved
}

function clientIdentity(options: ResolvedClientOptions): string {
  return JSON.stringify([
    options.apiKey,
    options.baseUrl ?? null,
    options.cloud ?? null,
    options.region ?? null,
    options.timeout ?? null,
    options.maxRetries,
    options.http2,
  ])
}

function getClient(config: GravixLayerConfig): GravixLayer {
  const cached = clientsByConfig.get(config)
  if (
    cached &&
    cached.config.apiKey === config.apiKey &&
    cached.config.baseUrl === config.baseUrl &&
    cached.config.cloud === config.cloud &&
    cached.config.region === config.region &&
    cached.config.timeout === config.timeout &&
    cached.config.maxRetries === config.maxRetries &&
    cached.config.http2 === config.http2 &&
    // env is only consulted when the matching config field is unset
    (config.apiKey !== undefined || process.env.GRAVIXLAYER_API_KEY === cached.env[0]) &&
    (config.baseUrl !== undefined || process.env.GRAVIXLAYER_BASE_URL === cached.env[1]) &&
    (config.cloud !== undefined || process.env.GRAVIXLAYER_CLOUD === cached.env[2]) &&
    (config.region !== undefined || process.env.GRAVIXLAYER_REGION === cached.env[3])
  ) {
    return cached.client
  }
  const options = resolveClientOptions(config)
  const key = clientIdentity(options)
  let client = clients.get(key)
  if (!client) {
    client = new GravixLayer({
      apiKey: options.apiKey,
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.cloud !== undefined ? { cloud: options.cloud } : {}),
      ...(options.region !== undefined ? { region: options.region } : {}),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      maxRetries: options.maxRetries,
      http2: options.http2,
    })
    clients.set(key, client)
  }
  clientsByConfig.set(config, {
    client,
    config: {
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      cloud: config.cloud,
      region: config.region,
      timeout: config.timeout,
      maxRetries: config.maxRetries,
      http2: config.http2,
    },
    env: [
      process.env.GRAVIXLAYER_API_KEY,
      process.env.GRAVIXLAYER_BASE_URL,
      process.env.GRAVIXLAYER_CLOUD,
      process.env.GRAVIXLAYER_REGION,
    ],
  })
  return client
}

/**
 * The SDK keeps a small HTTP/2 session pool per origin: a burst spreads over
 * a handful of connections whose handshakes run in parallel, while a quiet
 * caller keeps one session. `maxRetries: 0` keeps a refused create from
 * sleeping inside the caller's timer. `connect()` is intentionally not
 * called: it issues its own request and would compete with create.
 *
 * A boot can outlast the client's 60-second default, so create gets its own
 * HTTP deadline — longer than a slow boot and shorter than the benchmark's
 * 120s create budget. It is sent as `requestTimeoutMs`: `timeout` on create
 * options is the sandbox lifetime in seconds, so putting the budget there
 * would store a multi-day lifetime. An explicit provider `timeout` is kept
 * as the caller's cap. It does not add latency on a fast create; it only
 * releases the HTTP/2 stream if a boot never returns. `0` would hold that
 * stream until the process exits.
 */
const CREATE_HTTP_TIMEOUT_MS = 180_000

// `files/write` carries content inside a JSON string body, capped server-side
// at 2 MiB; escapes (`\"`, `\\`, `\n`, control chars) inflate it past raw
// UTF-8 length, so writes switch to the binary `upload` endpoint with
// headroom under the cap.
const FILE_WRITE_JSON_MAX_BYTES = 1024 * 1024

/**
 * Exact byte length of `JSON.stringify(content)` in UTF-8, without
 * materializing either encoding — and without scanning more than the cap.
 * Serializing a large body just to measure it cost seconds of CPU before
 * the first byte moved; this exits the moment the cap is exceeded, so the
 * worst case is a scan of the cap itself rather than the whole string.
 */
function fitsJsonWriteCap(content: string, cap: number): boolean {
  let bytes = 2 // surrounding quotes
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i)
    if (c === 0x22 || c === 0x5c) {
      bytes += 2 // " and \
    } else if (c < 0x20) {
      // short escapes \b \t \n \f \r are two bytes; other control
      // characters encode as \u00XX — six bytes
      bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6
    } else if (c < 0x80) {
      bytes += 1
    } else if (c < 0x800) {
      bytes += 2
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < content.length) {
      bytes += 4 // surrogate pair encodes as one four-byte UTF-8 sequence
      i++
    } else {
      bytes += 3 // BMP astral-less unit, or a lone surrogate replaced with U+FFFD
    }
    if (bytes > cap) return false
  }
  return bytes <= cap
}

/** In-flight or completed publish, so concurrent getUrl calls share one request. */
const publishedUrls = new WeakMap<Runtime, Map<number, Promise<string>>>()

/** A status this version does not know is reported as stopped, never as running. */
function mapStatus(status: string): SandboxInfo['status'] {
  return SANDBOX_STATUS.get(status) ?? 'stopped'
}

function parseCreatedAt(startedAt: string | undefined): Date {
  if (startedAt) {
    const date = new Date(startedAt)
    if (!Number.isNaN(date.getTime())) return date
  }
  return new Date()
}

function leaseTimeoutMs(startedAt: string | undefined, timeoutAt: string | undefined): number {
  if (!startedAt || !timeoutAt) return 0
  const start = new Date(startedAt).getTime()
  const end = new Date(timeoutAt).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  const delta = end - start
  return delta > 0 ? delta : 0
}

function rememberTimeout(sandbox: Runtime, timeoutMs: number | undefined): Runtime {
  if (timeoutMs !== undefined) createTimeoutMs.set(sandbox, timeoutMs)
  return sandbox
}

function bindRuntime(client: GravixLayer, info: RuntimeInfo): Runtime {
  return new Runtime(client.runtime, info)
}

// `storage.buckets.create` returns while the managed bucket is still
// `provisioning`; a mount attempted before `active` is rejected with
// `bucket not active`. `volume.create` must hand back an attachable volume,
// so it waits — prod buckets activate in ~2s; the deadline covers a slow
// provision. Unknown non-active statuses keep polling until the deadline so
// a state added later degrades to a timeout, not a silent early return.
const BUCKET_ACTIVE_TIMEOUT_MS = 60_000

async function waitForBucketActive(client: GravixLayer, bucketId: string): Promise<StorageBucket> {
  const deadline = Date.now() + BUCKET_ACTIVE_TIMEOUT_MS
  for (;;) {
    const bucket = await client.storage.buckets.get(bucketId)
    if (bucket.status === 'active') return bucket
    if (bucket.status === 'failed' || bucket.status === 'error' || bucket.status === 'deleted') {
      // The bucket exists but can never be mounted — best-effort cleanup so
      // it doesn't linger as an orphan the caller can't reach.
      await client.storage.buckets.delete(bucket.id).catch(() => false)
      throw new Error(`GravixLayer bucket ${bucketId} reached terminal status '${bucket.status}' before becoming active`)
    }
    if (Date.now() >= deadline) {
      throw new Error(`GravixLayer bucket ${bucketId} did not reach 'active' within ${BUCKET_ACTIVE_TIMEOUT_MS}ms (status: ${bucket.status}); the bucket still exists — delete it via storage.buckets.delete('${bucketId}')`)
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
}

async function publishedUrl(sandbox: Runtime, port: number): Promise<string> {
  let ports = publishedUrls.get(sandbox)
  const existing = ports?.get(port)
  if (existing) return existing

  const pending = sandbox.service(port).then((handle) => {
    if (!handle.url) {
      throw new Error(`GravixLayer did not return a URL for port ${port}.`)
    }
    return handle.url
  })
  if (!ports) {
    ports = new Map()
    publishedUrls.set(sandbox, ports)
  }
  ports.set(port, pending)
  try {
    return await pending
  } catch (error) {
    ports.delete(port)
    throw error
  }
}

async function runCommand(
  sandbox: Runtime,
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const started = performance.now()

  if (options.background && (options.onStdout || options.onStderr)) {
    throw new Error('runCommand with streaming callbacks does not support background mode.')
  }

  const environment = validateEnvironment(options.env)
  const opts: {
    workingDir?: string
    environment?: Record<string, string>
    timeout?: number
    background?: boolean
    onStdout?: (chunk: string) => void
    onStderr?: (chunk: string) => void
  } = {}

  if (options.cwd) opts.workingDir = options.cwd
  if (Object.keys(environment).length > 0) opts.environment = environment
  if (options.timeout !== undefined) {
    opts.timeout = toTimeoutSeconds(options.timeout, 'command timeout')
  }
  if (options.onStdout) opts.onStdout = options.onStdout
  if (options.onStderr) opts.onStderr = options.onStderr

  if (options.background) {
    await sandbox.runCmd(command, { ...opts, background: true })
    return { stdout: '', stderr: '', exitCode: 0, durationMs: elapsedMs(started) }
  }

  const result = await sandbox.runCmd(command, opts)
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    durationMs:
      typeof result.durationMs === 'number' && Number.isFinite(result.durationMs)
        ? Math.max(0, result.durationMs)
        : elapsedMs(started),
  }
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started))
}

const createGravixLayerProvider = defineProvider<
  Runtime,
  GravixLayerConfig,
  GravixLayerTemplate,
  GravixLayerSnapshot
>({
  name: 'gravixlayer',
  sizes: (config, profile, options) => {
    if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined || nonempty(options?.image)) {
      return { status: 'unsupported', reason: 'A GravixLayer template or snapshot fixes CPU and memory; drop templateId/image/snapshotId/sandboxId to boot the standard size template.' }
    }
    const templateId = sizeTemplateOf(config, profile.sizeClass)
    if (!templateId) {
      return { status: 'unknown', reason: 'No GravixLayer size template is set up for this standard shape.' }
    }
    return { status: 'supported', nativeOptions: { templateId } }
  },
  methods: {
    instances: {
      create: async (config: GravixLayerConfig, options: CreateInstanceOptions = {}) => {
        const template = nonempty(options.templateId)
        // `image` is a template name: the template built from that image.
        // Same source as `templateId`, so a differing pair is a conflict.
        const image = nonempty(options.image)
        if (template && image && template !== image) {
          throw new Error('`image` and `templateId` name two different templates; pass one')
        }
        const source = template ?? image
        if (source && options.snapshotId) {
          throw new Error('A runtime starts from a template or a snapshot, not both')
        }

        const envVars = validateEnvironment(options.envs)
        const client = getClient(config)

        const body: {
          template?: string
          snapshot?: string
          envVars?: Record<string, string>
          /** Sandbox lifetime in seconds. */
          timeout?: number
          /** HTTP deadline for this request, in milliseconds. */
          requestTimeoutMs?: number
          metadata?: Record<string, unknown>
          cloud?: string
          region?: string
          mounts?: Array<{ kind: 'bucket'; bucket: string; path: string; mode: 'ro' | 'rw' }>
          signal?: AbortSignal
        } = {}

        if (options.snapshotId) {
          body.snapshot = options.snapshotId
        } else if (source) {
          body.template = source
        }

        if (Object.keys(envVars).length > 0) body.envVars = envVars

        if (options.timeout !== undefined) {
          body.timeout = toTimeoutSeconds(options.timeout, 'sandbox timeout')
        }

        if (isPlainObject(options.metadata)) {
          body.metadata = options.metadata
        }

        // Unified mounts → gravixlayer's [{kind:'bucket',bucket,path,mode}] wire
        // shape; buckets are created via `provider.volume`/`compute.volume`.
        const volumes = options.volumes
        if (isUnifiedVolumeMounts(volumes) && volumes.length > 0) {
          body.mounts = volumes.map((m) => ({
            kind: 'bucket' as const,
            bucket: resolveVolumeRef(m.volume).id ?? resolveVolumeRef(m.volume).name ?? '',
            path: m.mountPath,
            mode: m.readOnly ? 'ro' : 'rw',
          }))
        }

        if (typeof options.cloud === 'string') body.cloud = options.cloud
        if (typeof options.region === 'string') body.region = options.region
        if (options.signal) body.signal = options.signal
        if (!options.snapshotId && config.timeout === undefined) {
          body.requestTimeoutMs = CREATE_HTTP_TIMEOUT_MS
        }

        let sandbox: Runtime
        try {
          sandbox = await client.runtime.create(body)
        } catch (error) {
          const notBuilt = missingSizeTemplate(config, options.templateId, error)
          if (notBuilt) throw Object.assign(new Error(notBuilt), { status: 404, cause: error })
          if (image && !template && isNotFound(error)) {
            throw Object.assign(new Error(
              `GravixLayer template '${image}' is not available on this project; build it with \`template.create\` or pass an existing \`templateId\``,
            ), { status: 404, cause: error })
          }
          throw error
        }
        // Report the lease the runtime actually got: seconds, rounded up.
        rememberTimeout(
          sandbox,
          body.timeout === undefined ? undefined : body.timeout * 1000,
        )
        return { instance: sandbox, instanceId: sandbox.runtimeId }
      },

      getById: async (config: GravixLayerConfig, sandboxId: string) => {
        const client = getClient(config)
        if (!RUNTIME_ID.test(sandboxId)) return null
        try {
          const sandbox = await client.runtime.get(sandboxId)
          if (ENDED_STATUSES.has(sandbox.status)) return null
          return { instance: sandbox, instanceId: sandbox.runtimeId }
        } catch (error) {
          if (isNotFound(error)) return null
          throw error
        }
      },

      list: async (config: GravixLayerConfig) => {
        const client = getClient(config)
        const pageSize = 100
        let offset = 0
        const sandboxes: Array<{ instance: Runtime; instanceId: string }> = []
        const seen = new Set<string>()

        for (;;) {
          const page = await client.runtime.list({ limit: pageSize, offset })
          const marker = page.runtimes[0]?.runtimeId
          if (marker && seen.has(marker)) break
          if (marker) seen.add(marker)
          for (const info of page.runtimes) {
            if (!info.runtimeId) continue
            // The list payload is enough to bind a handle. A follow-up get
            // per row would add one round trip per runtime.
            const sandbox = bindRuntime(client, info)
            sandboxes.push({ instance: sandbox, instanceId: sandbox.runtimeId })
          }
          offset += page.runtimes.length
          if (
            page.runtimes.length < pageSize ||
            !Number.isFinite(page.total) ||
            offset >= page.total
          ) {
            break
          }
        }

        return sandboxes
      },

      destroy: async (config: GravixLayerConfig, sandboxId: string) => {
        const client = getClient(config)
        try {
          await client.runtime.kill(sandboxId)
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      },

      runCommand,

      streamCommand: runCommand,

      getInfo: async (sandbox: Runtime): Promise<SandboxInfo> => {
        await sandbox.refresh()
        const info = sandbox.info
        return {
          id: sandbox.runtimeId,
          provider: 'gravixlayer',
          status: mapStatus(info.status),
          createdAt: parseCreatedAt(info.startedAt),
          timeout:
            createTimeoutMs.get(sandbox) ?? leaseTimeoutMs(info.startedAt, info.timeoutAt),
          ...(info.metadata !== undefined ? { metadata: info.metadata } : {}),
        }
      },

      getUrl: async (sandbox: Runtime, options: { port: number; protocol?: string }) => {
        const { port } = options
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Invalid port: ${port}`)
        }
        const value = await publishedUrl(sandbox, port)
        if (!options.protocol) return value
        const url = new URL(value)
        url.protocol = `${options.protocol.replace(/:$/, '')}:`
        return url.toString()
      },

      getInstance: (sandbox: Runtime) => sandbox,

      attachVolume: async (instance: Runtime, volume, mountPath: string) => {
        const ref = resolveVolumeRef(volume)
        await instance.mounts.attach({
          kind: 'bucket',
          bucket: ref.id ?? ref.name ?? '',
          path: mountPath,
          mode: 'rw',
        })
      },

      detachVolume: async (instance: Runtime, volume, mountPath?: string) => {
        const ref = resolveVolumeRef(volume)
        const id = ref.id ?? ref.name
        const { mounts } = await instance.mounts.list()
        const mount = mounts.find(
          (m: { id?: string; targetId?: string; mountPath?: string }) =>
            id !== undefined
              ? (m.targetId === id || m.id === id) && (mountPath === undefined || m.mountPath === mountPath)
              : m.mountPath === mountPath,
        )
        if (mount?.id) await instance.mounts.detach(mount.id)
      },

      pause: async (sandbox: Runtime) => {
        await sandbox.pause()
      },

      resume: async (sandbox: Runtime) => {
        await sandbox.resume()
      },

      // Pause freezes memory: files and running processes survive resume.
      pauseCapabilities: { memory: true },

      // A runtime "runs until you stop it, or until a timeout you set expires"
      // (gravixlayer README, Runtimes); the adapter sets none unless asked.
      lifetime: { unbounded: true },
      // `Runtime.setTimeout(seconds)` sets a new timeout (POST runtime/{id}/timeout);
      // the SDK takes a positive whole number of seconds and returns the new `timeoutAt`.
      // It doesn't say whether the seconds count from now or from the start, so the
      // deadline is read back, and a deadline short of now + ms is fixed once by
      // sending the time since the start plus ms.
      extendLifetime: async (sandbox: Runtime, ms: number): Promise<void> => {
        await sandbox.refresh()
        if (!sandbox.timeoutAt) return
        // The SDK doesn't say whether setTimeout counts from now or from the
        // runtime's start. First send elapsed + ms: counted from the start it
        // lands on `target`, counted from now it lands later. Either way the
        // deadline is never short of `target`, so it never falls in the past.
        // Then read it back; if it landed well past `target`, it counts from
        // now, so bring it down to ms.
        const target = Date.now() + ms
        const startedAt = sandbox.startedAt ? Date.parse(sandbox.startedAt) : NaN
        if (!Number.isFinite(startedAt)) {
          await sandbox.setTimeout(Math.max(1, Math.ceil(ms / 1000)))
        } else {
          await sandbox.setTimeout(Math.max(1, Math.ceil((target - startedAt) / 1000)))
          await sandbox.refresh()
          const deadline = sandbox.timeoutAt ? Date.parse(sandbox.timeoutAt) : NaN
          if (Number.isFinite(deadline) && deadline > target + 5_000) {
            await sandbox.setTimeout(Math.max(1, Math.ceil(ms / 1000)))
          }
        }
        // getInfo reads the lease from startedAt/timeoutAt from now on.
        createTimeoutMs.delete(sandbox)
      },

      filesystem: {
        readFile: async (sandbox: Runtime, path: string): Promise<string> => {
          return sandbox.file.downloadText(path)
        },

        writeFile: async (sandbox: Runtime, path: string, content: string): Promise<void> => {
          // `files/write` carries content inside a JSON string body capped
          // server-side; escapes inflate it past raw UTF-8 length, so measure
          // the encoded form. Larger payloads stream through binary upload.
          if (!fitsJsonWriteCap(content, FILE_WRITE_JSON_MAX_BYTES)) {
            await sandbox.file.upload(path, new TextEncoder().encode(content))
          } else {
            await sandbox.file.write(path, content)
          }
        },

        mkdir: async (sandbox: Runtime, path: string): Promise<void> => {
          await sandbox.file.createDirectory(path)
        },

        readdir: async (sandbox: Runtime, path: string): Promise<FileEntry[]> => {
          const listing = await sandbox.file.list(path)
          return listing.files.map((entry) => {
            const fileEntry: FileEntry = {
              name: entry.name,
              type: entry.isDir ? 'directory' : 'file',
              size: entry.size,
            }
            const modified = new Date(entry.modifiedAt)
            if (!Number.isNaN(modified.getTime())) {
              fileEntry.modified = modified
            }
            return fileEntry
          })
        },

        exists: async (sandbox: Runtime, path: string): Promise<boolean> => {
          return (await sandbox.file.getInfo(path)).exists
        },

        remove: async (sandbox: Runtime, path: string): Promise<void> => {
          await sandbox.file.delete(path)
        },
      },
    },

    snapshot: {
      // Hot snapshots (the default) keep the whole rootfs, `/tmp` included,
      // and running processes. The source keeps running.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },

      create: async (
        config: GravixLayerConfig,
        sandboxId: string,
        options?: CreateSnapshotOptions,
      ): Promise<GravixLayerSnapshot> => {
        const name = nonempty(options?.name) ?? defaultSnapshotName()
        const client = getClient(config)
        const description =
          options &&
          'description' in options &&
          typeof (options as { description?: unknown }).description === 'string'
            ? (options as { description: string }).description
            : undefined
        const kind = snapshotKind(options)
        const snapshot = await client.snapshots.create(sandboxId, name, {
          kind,
          ...(description !== undefined ? { description } : {}),
        })
        return {
          id: snapshot.id,
          provider: 'gravixlayer',
          createdAt: new Date(snapshot.createdAt),
          metadata: {
            name: snapshot.name,
            state: snapshot.state,
            kind: snapshot.kind,
          },
        }
      },

      list: async (
        config: GravixLayerConfig,
        options?: ListSnapshotsOptions,
      ): Promise<GravixLayerSnapshot[]> => {
        const client = getClient(config)
        const pageSize = 100
        let offset = 0
        const snapshots: GravixLayerSnapshot[] = []
        const limit = options?.limit
        const seen = new Set<string>()

        for (;;) {
          const take =
            limit === undefined ? pageSize : Math.min(pageSize, Math.max(0, limit - snapshots.length))
          if (limit !== undefined && take === 0) break

          const page = await client.snapshots.list({
            limit: take,
            offset,
            ...(options?.sandboxId ? { runtimeId: options.sandboxId } : {}),
          })

          const marker = page.snapshots[0]?.id
          if (marker && seen.has(marker)) break
          if (marker) seen.add(marker)

          for (const snapshot of page.snapshots) {
            snapshots.push({
              id: snapshot.id,
              provider: 'gravixlayer',
              createdAt: new Date(snapshot.createdAt),
              metadata: {
                name: snapshot.name,
                state: snapshot.state,
                kind: snapshot.kind,
              },
            })
            if (limit !== undefined && snapshots.length >= limit) return snapshots
          }

          offset += page.snapshots.length
          if (page.snapshots.length === 0 || offset >= page.total) break
          if (page.snapshots.length < take) break
        }

        return snapshots
      },

      delete: async (config: GravixLayerConfig, snapshotId: string) => {
        const client = getClient(config)
        try {
          await client.snapshots.delete(snapshotId)
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      },
    },

    template: {
      create: async (
        config: GravixLayerConfig,
        options: GravixLayerCreateTemplateOptions,
      ): Promise<GravixLayerTemplate> => {
        const name = nonempty(options.name)
        if (!name) {
          throw new Error('GravixLayer templates require a name.')
        }

        const fromImage = nonempty(options.fromImage)
        const dockerfile = nonempty(options.dockerfile)
        if (!fromImage && !dockerfile) {
          throw new Error(
            'A GravixLayer template build needs `fromImage` or `dockerfile`. Select an existing template with `templateId` on sandbox create.',
          )
        }
        if (fromImage && dockerfile) {
          throw new Error('Specify either fromImage or dockerfile, not both.')
        }

        const builder = new TemplateBuilder(name, options.description ?? '')
        if (fromImage) builder.fromImage(fromImage)
        if (dockerfile) builder.dockerfile(dockerfile)

        if (Array.isArray(options.run)) {
          for (const command of options.run) {
            if (typeof command === 'string' && command.trim() !== '') {
              builder.run(command)
            }
          }
        }

        if (typeof options.vcpu === 'number' && Number.isFinite(options.vcpu) && options.vcpu > 0) {
          builder.vcpu(options.vcpu)
        }
        if (
          typeof options.memoryMb === 'number' &&
          Number.isFinite(options.memoryMb) &&
          options.memoryMb > 0
        ) {
          builder.memory(options.memoryMb)
        }
        if (
          typeof options.diskMb === 'number' &&
          Number.isFinite(options.diskMb) &&
          options.diskMb > 0
        ) {
          builder.disk(options.diskMb)
        }

        if (options.metadata) {
          const tags: Record<string, string> = {}
          for (const [key, value] of Object.entries(options.metadata)) {
            if (typeof value === 'string') tags[key] = value
          }
          if (Object.keys(tags).length > 0) builder.tags(tags)
        }

        const client = getClient(config)
        const status = await client.templates.buildAndWait(builder)
        return {
          id: status.templateId,
          provider: 'gravixlayer',
          name,
          createdAt: new Date(),
        }
      },

      list: async (
        config: GravixLayerConfig,
        options?: ListTemplatesOptions,
      ): Promise<GravixLayerTemplate[]> => {
        const client = getClient(config)
        const pageSize = 100
        let offset = 0
        const templates: GravixLayerTemplate[] = []
        const limit = options?.limit
        const seen = new Set<string>()

        for (;;) {
          const take =
            limit === undefined ? pageSize : Math.min(pageSize, Math.max(0, limit - templates.length))
          if (limit !== undefined && take === 0) break

          const page = await client.templates.list({ limit: take, offset })
          const marker = page.templates[0]?.id
          if (marker && seen.has(marker)) break
          if (marker) seen.add(marker)
          for (const template of page.templates) {
            templates.push({
              id: template.id,
              provider: 'gravixlayer',
              name: template.name,
              createdAt: new Date(template.createdAt),
            })
            if (limit !== undefined && templates.length >= limit) return templates
          }

          offset += page.templates.length
          // TemplateListResponse has no total; stop on a short/empty page.
          if (page.templates.length === 0 || page.templates.length < take) break
        }

        return templates
      },

      delete: async (config: GravixLayerConfig, templateId: string) => {
        const client = getClient(config)
        try {
          await client.templates.delete(templateId)
        } catch (error) {
          if (!isNotFound(error)) throw error
        }
      },
    },

    // GravixLayer "volumes" are managed object-storage buckets mounted into a
    // runtime (`mounts: [{kind:'bucket'}]` at create, or runtime.attachVolume).
    volume: {
      create: async (config: GravixLayerConfig, options: CreateVolumeOptions) => {
        const client = getClient(config)
        const bucket = await client.storage.buckets.create(options.name)
        const ready = bucket.status === 'active' ? bucket : await waitForBucketActive(client, bucket.id)
        return { id: ready.id, name: ready.name, native: ready }
      },

      get: async (config: GravixLayerConfig, idOrName: string) => {
        const client = getClient(config)
        const bucket = await client.storage.buckets.get(idOrName).catch((err: unknown) => {
          if ((err as { status?: number })?.status === 404) return null
          throw err
        })
        return bucket ? { id: bucket.id, name: bucket.name, native: bucket } : null
      },

      list: async (config: GravixLayerConfig, options?: ListVolumesOptions) => {
        const client = getClient(config)
        const page = await client.storage.buckets.list()
        const buckets = page.buckets ?? []
        const limited = options?.limit === undefined ? buckets : buckets.slice(0, options.limit)
        return limited.map((b: { id?: string; name?: string }) => ({ id: b.id, name: b.name, native: b }))
      },

      delete: async (config: GravixLayerConfig, idOrName: string) => {
        const client = getClient(config)
        const bucket = await client.storage.buckets.get(idOrName).catch((err: unknown) => {
          if ((err as { status?: number })?.status === 404) return null
          throw err
        })
        if (!bucket) return
        await client.storage.buckets.delete(bucket.id ?? idOrName)
      },
    },
  },
})

/** Preserve GravixLayer-specific template.create options on the public provider. */
export function gravixlayer(config: GravixLayerConfig = {}): GravixLayerProvider {
  const provider = createGravixLayerProvider(config)
  return { ...provider, template: provider.template! }
}
