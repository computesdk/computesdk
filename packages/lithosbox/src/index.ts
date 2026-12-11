import { posix } from 'node:path'
/**
 * @computesdk/lithosbox — LithosBox provider for ComputeSDK.
 *
 * Maps the ComputeSDK provider interface onto the LithosBox REST API
 * (https://docs.sandbox.lithosai.cloud). No vendor SDK is needed: every call
 * is a plain HTTPS request with a bearer API key.
 *
 * A create with no image boots the default sandbox, which ships Python 3.12
 * and Node.js 22 and is pre-warmed, so it is the fastest way to a usable
 * sandbox.
 */

import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'

import { defineProvider, escapeShellArg, InstanceSizeError, isUnifiedVolumeMounts, resolveVolumeRef, withVolumeSettle } from '@computesdk/provider'

import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '@computesdk/provider'

export interface LithosBoxConfig {
  /** API key. Falls back to `LITHOSBOX_API_KEY`, then `LITHOSBOX_TOKEN`. */
  apiKey?: string
  /** API base URL. Falls back to `LITHOSBOX_API_URL`, then the public API. */
  apiUrl?: string
  /** Default image for creates that name none. Omit to use the default sandbox. */
  image?: string
  /**
   * Default sandbox lifetime in milliseconds: the platform deletes the sandbox
   * once this long has passed since creation, even if `destroy()` never runs.
   * A create's own `timeout` wins. 0 = no lifetime.
   */
  timeout?: number
  /** How long a create waits for a first-time image build, in milliseconds (default 15 minutes). */
  templateWaitMs?: number
}

/** The sandbox object this provider hands back. */
export interface LithosBoxSandbox {
  id: string
  state: string
  image: string
  cpus: number
  memoryMb: number
  createdAt: Date
  timeoutMs: number
  /** Environment variables applied to every command run in this sandbox. */
  envs: Record<string, string>
  /** @internal */
  api: Api
  /** @internal The directory relative file paths resolve against (the exec working directory). */
  cwd?: string
}

export const DEFAULT_API_URL = 'https://api.sandbox.lithosai.cloud'

/** The synchronous exec endpoint stops commands after 110 s. */
const REQUEST_TIMEOUT_MS = 120_000
const CREATE_TIMEOUT_MS = 300_000
const DEFAULT_TEMPLATE_WAIT_MS = 15 * 60_000
const CAPACITY_RETRY_WINDOW_MS = 60_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export class LithosBoxApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'LithosBoxApiError'
  }

  /** The JSON error body, or undefined when the body is not JSON. */
  get json(): Record<string, unknown> | undefined {
    try {
      const d = JSON.parse(this.body)
      return d && typeof d === 'object' ? d : undefined
    } catch {
      return undefined
    }
  }
}

/** Thrown when a request never got an HTTP answer (network failure or client timeout). */
export class LithosBoxTransportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message)
    this.name = 'LithosBoxTransportError'
  }
}

// One keep-alive connection pool per process, shared by every provider instance,
// so a burst of creates reuses connections instead of opening one per request.
// node:http(s) rather than fetch: under many concurrent requests it costs far
// less client CPU per call.
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: Infinity })
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: Infinity })

interface RawResponse { status: number; text: string; body: Buffer; retryAfter?: string }

function send(url: URL, method: string, headers: Record<string, string>, data: string | Buffer | undefined, timeoutMs: number): Promise<RawResponse> {
  const secure = url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      method,
      headers: data === undefined ? headers : { ...headers, 'Content-Length': String(Buffer.byteLength(data)) },
      agent: secure ? httpsAgent : httpAgent,
    }, (res) => {
      const parts: Buffer[] = []
      res.on('data', (c: Buffer) => parts.push(c))
      res.on('end', () => {
        const ra = res.headers['retry-after']
        const body = Buffer.concat(parts)
        resolve({ status: res.statusCode ?? 0, text: body.toString('utf8'), body, retryAfter: Array.isArray(ra) ? ra[0] : ra })
      })
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)))
    req.on('error', reject)
    if (data !== undefined) req.write(data)
    req.end()
  })
}

class Api {
  private readonly base: URL

  constructor(readonly baseUrl: string, private readonly apiKey: string) {
    this.base = new URL(baseUrl)
  }

  async request<T = any>(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const url = new URL(this.base.pathname.replace(/\/+$/, '') + path, this.base)
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let res: RawResponse
    try {
      res = await send(url, method, headers, body === undefined ? undefined : JSON.stringify(body), timeoutMs)
    } catch (err) {
      throw new LithosBoxTransportError(`${method} ${path}: ${(err as Error)?.message ?? err}`, err)
    }
    if (res.status < 200 || res.status >= 300) {
      const ra = Number.parseFloat(res.retryAfter ?? '')
      throw new LithosBoxApiError(
        `LithosBox API ${method} ${path} returned ${res.status}: ${res.text.trim().slice(0, 500) || 'no body'}`,
        res.status,
        res.text,
        Number.isFinite(ra) ? ra * 1000 : undefined,
      )
    }
    if (!res.text) return undefined as T
    try {
      return JSON.parse(res.text) as T
    } catch {
      return res.text as unknown as T
    }
  }

  /** Raw-bytes request (file transfer). Non-2xx throws LithosBoxApiError. */
  async raw(method: string, path: string, data: Buffer | undefined, timeoutMs = FILE_TIMEOUT_MS): Promise<Buffer> {
    const url = new URL(this.base.pathname.replace(/\/+$/, '') + path, this.base)
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}` }
    if (data !== undefined) headers['Content-Type'] = 'application/octet-stream'
    let res: RawResponse
    try {
      res = await send(url, method, headers, data, timeoutMs)
    } catch (err) {
      throw new LithosBoxTransportError(`${method} ${path}: ${(err as Error)?.message ?? err}`, err)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new LithosBoxApiError(
        `LithosBox API ${method} ${path} returned ${res.status}: ${res.text.trim().slice(0, 500) || 'no body'}`,
        res.status,
        res.text,
      )
    }
    return res.body
  }
}

/** Large transfers get a longer budget than ordinary API calls. */
const FILE_TIMEOUT_MS = 10 * 60_000

type ConfigWithApi = LithosBoxConfig & { __api?: Api }

function getApi(config: ConfigWithApi): Api {
  if (!config.__api) {
    const apiKey = config.apiKey ?? process.env.LITHOSBOX_API_KEY ?? process.env.LITHOSBOX_TOKEN
    if (!apiKey) {
      throw new Error(
        'Missing LithosBox API key.\n\n' +
        'Create one in the LithosBox console, then pass it: lithosbox({ apiKey: "..." })\n' +
        'or set LITHOSBOX_API_KEY in your environment.',
      )
    }
    const apiUrl = (config.apiUrl ?? process.env.LITHOSBOX_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, '')
    config.__api = new Api(apiUrl, apiKey)
  }
  return config.__api
}

interface VmDocument {
  vm_id?: string
  id?: string
  state?: string
  image?: string
  cpus?: number
  memory_mb?: number
  created_unix_ns?: number | string
  timeout_s?: number
}

function toSandbox(api: Api, d: VmDocument, envs: Record<string, string>): LithosBoxSandbox {
  const ns = Number(d.created_unix_ns ?? 0)
  return {
    id: String(d.vm_id ?? d.id ?? ''),
    state: d.state ?? '',
    image: d.image ?? '',
    cpus: d.cpus ?? 0,
    memoryMb: d.memory_mb ?? 0,
    createdAt: ns > 0 ? new Date(ns / 1e6) : new Date(),
    timeoutMs: (d.timeout_s ?? 0) * 1000,
    envs,
    api,
  }
}

function isNotFound(err: unknown): boolean {
  return err instanceof LithosBoxApiError && err.status === 404
}

/** A 503 that means "no host has room right now": retryable with backoff. */
function isCapacity(err: unknown): boolean {
  return err instanceof LithosBoxApiError && err.status === 503 && err.json?.error === 'capacity'
}

/** A 503 naming a template: the image's first build is running; wait for it, then retry. */
function buildingTemplate(err: unknown): string | undefined {
  if (!(err instanceof LithosBoxApiError) || err.status !== 503) return undefined
  const id = err.json?.template_id
  return typeof id === 'string' && id ? id : undefined
}

async function waitForTemplate(api: Api, templateId: string, deadline: number): Promise<void> {
  for (;;) {
    const t = await api.request<{ status?: string; status_detail?: string }>('GET', `/templates/${encodeURIComponent(templateId)}`)
    if (t?.status === 'ready') return
    if (t?.status === 'failed') {
      throw new Error(`LithosBox image build ${templateId} failed${t.status_detail ? `: ${t.status_detail}` : ''}`)
    }
    if (Date.now() >= deadline) throw new Error(`LithosBox image build ${templateId} did not finish in time`)
    await sleep(2000)
  }
}

/** Polls a create by its client-chosen id until it leaves the "creating" state. */
async function awaitCreated(api: Api, vmId: string, deadline: number): Promise<VmDocument> {
  for (;;) {
    try {
      const d = await api.request<VmDocument>('GET', `/vms/${vmId}`)
      if (d?.state && d.state !== 'creating') return d
    } catch (err) {
      if (!isNotFound(err) && !(err instanceof LithosBoxTransportError)) throw err
    }
    if (Date.now() >= deadline) {
      throw new Error(`LithosBox sandbox ${vmId} did not finish creating in time; if it appears later, delete it`)
    }
    await sleep(250)
  }
}

function checkCreated(d: VmDocument): VmDocument {
  if (d.state && ['failed', 'deleting', 'deleted'].includes(d.state)) {
    throw new Error(`LithosBox sandbox ${d.vm_id ?? d.id} creation did not complete: ${d.state}`)
  }
  return d
}

function positiveInt(name: string, v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
    throw new Error(`${name} must be a positive integer; got ${JSON.stringify(v)}`)
  }
  return v
}

/** Builds the shell script for one command: exported env, optional cwd, then the command. */
function shellScript(sandbox: LithosBoxSandbox, command: string, options?: RunCommandOptions): string {
  const lines: string[] = []
  for (const [k, v] of Object.entries({ ...sandbox.envs, ...(options?.env ?? {}) })) {
    // Env names are POSIX identifiers; anything else could break out of the assignment.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(k)}`)
    }
    lines.push(`export ${k}="${escapeShellArg(String(v))}"`)
  }
  if (options?.cwd) lines.push(`cd "${escapeShellArg(options.cwd)}" || exit $?`)
  lines.push(command)
  return lines.join('\n')
}

interface ExecResponse {
  stdout?: string
  stderr?: string
  exit_code?: number
}

interface StreamChunk { seq: number; fd?: string; data_b64?: string }
interface StreamRead {
  exec_id?: string
  next_seq?: number
  chunks?: StreamChunk[]
  exit?: { exit_code?: number; reason?: string; signal?: number }
}

/** Runs a command through the streamed exec API: no 110 s budget, output read by long poll. */
async function streamedExec(
  sandbox: LithosBoxSandbox,
  args: string[],
  timeoutMs: number | undefined,
  options?: RunCommandOptions,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const path = `/vms/${sandbox.id}/exec`
  const start: Record<string, unknown> = { args, stream: true }
  if (timeoutMs !== undefined && timeoutMs > 0) start.timeout_s = Math.ceil(timeoutMs / 1000)
  const started = await sandbox.api.request<StreamRead>('POST', path, start)
  if (!started?.exec_id) throw new Error('LithosBox API did not start a streamed exec')
  const out: Buffer[] = []
  const err: Buffer[] = []
  let nextSeq = Number(started.next_seq ?? 0)
  let failingSince: number | undefined
  for (;;) {
    let d: StreamRead
    try {
      d = await sandbox.api.request<StreamRead>('POST', path, { exec_id: started.exec_id, from_seq: nextSeq })
      failingSince = undefined
    } catch (e) {
      const transient = e instanceof LithosBoxTransportError ||
        (e instanceof LithosBoxApiError && (e.status >= 500 || e.status === 429))
      if (e instanceof LithosBoxApiError && (e.status === 410 || e.status === 404)) {
        return { stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') || 'command lost', exitCode: 1 }
      }
      failingSince ??= Date.now()
      if (!transient || Date.now() - failingSince > 300_000) throw e
      await sleep(1000)
      continue
    }
    for (const c of d.chunks ?? []) {
      const data = Buffer.from(c.data_b64 ?? '', 'base64')
      if (c.fd === 'stderr') {
        err.push(data)
        options?.onStderr?.(data.toString('utf8'))
      } else {
        out.push(data)
        options?.onStdout?.(data.toString('utf8'))
      }
    }
    nextSeq = Number(d.next_seq ?? nextSeq)
    if (d.exit) {
      const reason = d.exit.reason ?? 'exited'
      const exitCode = reason === 'timeout' ? 124 : Number(d.exit.exit_code ?? (reason === 'exited' ? 0 : 1))
      const stderr = Buffer.concat(err).toString('utf8')
      return {
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: reason === 'timeout' ? `${stderr}${stderr ? '\n' : ''}Command timed out after ${timeoutMs}ms` : stderr,
        exitCode,
      }
    }
  }
}

/** Starts `cmd` detached and still reports a command that dies on the spot. */
function backgroundWrapper(cmd: string): string {
  const q = `'${cmd.replace(/'/g, `'\\''`)}'`
  return (
    `__lb_err=$(mktemp /tmp/.lithosbox-bg.XXXXXX); ` +
    `nohup sh -c ${q} >/dev/null 2>"$__lb_err" & __lb_pid=$!; sleep 0.25; ` +
    `if kill -0 "$__lb_pid" 2>/dev/null; then rm -f "$__lb_err"; ` +
    `else wait "$__lb_pid"; __lb_rc=$?; cat "$__lb_err" >&2; rm -f "$__lb_err"; exit $__lb_rc; fi`
  )
}

async function runCommand(sandbox: LithosBoxSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const startTime = Date.now()
  let script = shellScript(sandbox, command, options)
  if (options?.background) script = backgroundWrapper(script)
  const args = ['sh', '-c', script]
  const timeoutMs = options?.timeout
  // The synchronous exec API takes no deadline, so any timeout runs streamed,
  // where the API kills the command when `timeout_s` passes.
  const wantsStream = (timeoutMs !== undefined && timeoutMs > 0) || Boolean(options?.onStdout || options?.onStderr)
  const streaming = !options?.background && wantsStream

  if (streaming) {
    const r = await streamedExec(sandbox, args, timeoutMs, options)
    return { ...r, durationMs: Date.now() - startTime }
  }

  try {
    const r = await sandbox.api.request<ExecResponse>('POST', `/vms/${sandbox.id}/exec`, { args },
      REQUEST_TIMEOUT_MS + 5_000)
    return {
      stdout: r?.stdout ?? '',
      stderr: r?.stderr ?? '',
      exitCode: Number(r?.exit_code ?? 0),
      durationMs: Date.now() - startTime,
    }
  } catch (err) {
    if (err instanceof LithosBoxApiError && err.status === 504) {
      return { stdout: '', stderr: `Command timed out: ${err.body.trim()}`, exitCode: 124, durationMs: Date.now() - startTime }
    }
    throw err
  }
}

/**
 * The file endpoints take absolute paths; a relative one resolves against the
 * directory commands run in (asked once per sandbox), as it would for exec.
 */
async function absolutePath(sandbox: LithosBoxSandbox, path: string): Promise<string> {
  if (path.startsWith('/')) return path
  if (sandbox.cwd === undefined) {
    const r = await runCommand(sandbox, 'pwd')
    sandbox.cwd = r.exitCode === 0 && r.stdout.trim().startsWith('/') ? r.stdout.trim() : '/'
  }
  return posix.join(sandbox.cwd, path)
}

export interface LithosBoxSnapshot {
  id: string
  provider: string
  createdAt: Date
  metadata?: Record<string, unknown>
}

interface SnapshotDocument {
  snapshot_id?: string
  vm_id?: string
  state?: string
  durable?: boolean
  created_unix_ns?: number | string
  data_bytes?: number
}

function toSnapshot(d: SnapshotDocument): LithosBoxSnapshot {
  const ns = Number(d.created_unix_ns ?? 0)
  return {
    id: String(d.snapshot_id ?? ''),
    provider: 'lithosbox',
    createdAt: ns > 0 ? new Date(ns / 1e6) : new Date(),
    metadata: { sourceSandboxId: d.vm_id, state: d.state, durable: d.durable, dataBytes: d.data_bytes },
  }
}

function infoStatus(state: string): InstanceInfo['status'] {
  if (state === 'failed') return 'error'
  return ['running', 'creating', ''].includes(state) ? 'running' : 'stopped'
}

/** How a sandbox was paused, so resume can take the matching path. */
const pausedVia = new WeakMap<LithosBoxSandbox, 'sleep' | 'stop'>()

interface VolumeDocument {
  id: string
  name: string
  size_gb?: number
  state?: string
  attached_vm?: string
}

function toVolume(v: VolumeDocument) {
  return { id: v.id, name: v.name, sizeBytes: v.size_gb ? v.size_gb * 1024 * 1024 * 1024 : undefined, state: v.state }
}

export const lithosbox = defineProvider<LithosBoxSandbox, ConfigWithApi, never, LithosBoxSnapshot>({
  name: 'lithosbox',
  sizes: (_config, profile, options) => {
    const native = options as Record<string, unknown> | undefined
    if (native?.cpus !== undefined || native?.memoryMb !== undefined || native?.memory_mb !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native LithosBox cpus/memoryMb')
    }
    if (options?.snapshotId !== undefined || options?.templateId !== undefined) {
      return { status: 'unsupported', reason: 'A LithosBox snapshot or template restore keeps its own shape; drop snapshotId/templateId to boot a standard size.' }
    }
    // LithosBox takes any vCPU count and memory size, so every standard size is
    // its exact shape. The account's plan may cap the largest shape; the API
    // refuses a shape above that cap with a message naming the maximum.
    return {
      status: 'supported',
      nativeOptions: { cpus: profile.vcpus, memoryMb: profile.memoryMiB },
      resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
    }
  },
  methods: {
    instances: {
      create: async (config: ConfigWithApi, options?: CreateInstanceOptions) => {
        const api = getApi(config)
        const native = (options ?? {}) as CreateInstanceOptions & Record<string, unknown>
        const body: Record<string, unknown> = { vm_id: randomUUID() }

        const image = options?.image ?? config.image
        if (options?.snapshotId) body.snapshot_id = options.snapshotId
        else if (options?.templateId) body.template = options.templateId
        else if (image) body.image = image

        const cpus = positiveInt('cpus', native.cpus ?? native.vcpus)
        const memoryMb = positiveInt('memoryMb', native.memoryMb ?? native.memory_mb ?? native.memoryMiB ?? native.memMiB)
        if (cpus !== undefined) body.cpus = cpus
        if (memoryMb !== undefined) body.memory_mb = memoryMb
        const diskMiB = positiveInt('diskMiB', native.diskMiB)
        if (diskMiB !== undefined) body.writable_size_bytes = diskMiB * 1024 * 1024

        // `runtime` is also ComputeSDK's language hint (node, python); only the
        // LithosBox guest kinds are forwarded. "vm" is a full machine that can
        // run Docker.
        if (options?.runtime === 'vm' || options?.runtime === 'container') body.runtime = options.runtime

        // Volumes mount at create. A volume is attached to one sandbox at a
        // time and mounted read-write.
        const volumes = (options as any)?.volumes
        if (volumes !== undefined) {
          if (!isUnifiedVolumeMounts(volumes)) throw new Error('volumes must be [{ volume, mountPath }]')
          body.volumes = volumes.map((m) => {
            if (m.readOnly) throw new Error('LithosBox volumes mount read-write only')
            const ref = resolveVolumeRef(m.volume)
            const v = ref.id ?? ref.name
            if (!v) throw new Error('volume mount needs a volume id or name')
            return { volume: v, mount_path: m.mountPath }
          })
        }

        const lifetimeMs = options?.timeout ?? config.timeout
        if (lifetimeMs !== undefined && lifetimeMs > 0) body.timeout_s = Math.max(1, Math.ceil(lifetimeMs / 1000))

        const createDeadline = Date.now() + (config.templateWaitMs ?? DEFAULT_TEMPLATE_WAIT_MS)
        let capacitySince: number | undefined
        let doc: VmDocument
        for (let attempt = 0; ; attempt++) {
          if (options?.signal?.aborted) throw options.signal.reason ?? new Error('create aborted')
          try {
            // The client-chosen vm_id makes the create idempotent: a retry gets
            // the sandbox the first attempt made, never a second one.
            doc = await api.request<VmDocument>('POST', '/vms', body, CREATE_TIMEOUT_MS)
            if (doc?.state === 'creating') doc = await awaitCreated(api, String(body.vm_id), createDeadline)
            break
          } catch (err) {
            const templateId = buildingTemplate(err)
            if (templateId) {
              await waitForTemplate(api, templateId, createDeadline)
              continue
            }
            if (isCapacity(err)) {
              capacitySince ??= Date.now()
              if (Date.now() - capacitySince > CAPACITY_RETRY_WINDOW_MS) throw err
              const ra = (err as LithosBoxApiError).retryAfterMs
              await sleep(ra ?? Math.min(5000, 250 * 2 ** Math.min(attempt, 4)))
              continue
            }
            if (err instanceof LithosBoxTransportError) {
              // The create may have succeeded with its answer lost: find it by id.
              doc = await awaitCreated(api, String(body.vm_id), Date.now() + 20_000)
              break
            }
            throw err
          }
        }
        const sandbox = toSandbox(api, checkCreated(doc), { ...(options?.envs ?? {}) })
        if (!sandbox.id) sandbox.id = String(body.vm_id)
        if (lifetimeMs !== undefined && lifetimeMs > 0) sandbox.timeoutMs = lifetimeMs
        return { instance: sandbox, instanceId: sandbox.id }
      },

      getById: async (config: ConfigWithApi, sandboxId: string) => {
        const api = getApi(config)
        try {
          const d = await api.request<VmDocument>('GET', `/vms/${encodeURIComponent(sandboxId)}`)
          return { instance: toSandbox(api, d, {}), instanceId: sandboxId }
        } catch (err) {
          if (isNotFound(err)) return null
          throw err
        }
      },

      list: async (config: ConfigWithApi) => {
        const api = getApi(config)
        const d = await api.request<{ vms?: VmDocument[] }>('GET', '/vms')
        return (d?.vms ?? []).map((v) => {
          const s = toSandbox(api, v, {})
          return { instance: s, instanceId: s.id }
        })
      },

      destroy: async (config: ConfigWithApi, sandboxId: string) => {
        try {
          await getApi(config).request('DELETE', `/vms/${encodeURIComponent(sandboxId)}`)
        } catch (err) {
          if (!isNotFound(err)) throw err // already gone is fine
        }
      },

      runCommand,

      getInfo: async (sandbox: LithosBoxSandbox): Promise<InstanceInfo> => {
        try {
          const d = await sandbox.api.request<VmDocument>('GET', `/vms/${sandbox.id}`)
          if (d?.state) sandbox.state = d.state
        } catch (err) {
          if (!isNotFound(err)) throw err
          sandbox.state = 'deleted'
        }
        return {
          id: sandbox.id,
          provider: 'lithosbox',
          status: infoStatus(sandbox.state),
          createdAt: sandbox.createdAt,
          timeout: sandbox.timeoutMs,
          metadata: { image: sandbox.image, cpus: sandbox.cpus, memoryMb: sandbox.memoryMb, state: sandbox.state },
        }
      },

      getUrl: async (sandbox: LithosBoxSandbox, options: { port: number; protocol?: string }) => {
        const d = await sandbox.api.request<{ public_url?: string }>('POST', `/vms/${sandbox.id}/expose`, { guest_port: options.port })
        if (!d?.public_url) throw new Error(`LithosBox returned no public URL for port ${options.port}`)
        if (!options.protocol) return d.public_url
        const u = new URL(d.public_url)
        u.protocol = `${options.protocol}:`
        return u.toString()
      },

      getInstance: (sandbox: LithosBoxSandbox) => sandbox,

      // Pause = sleep: the sandbox keeps its memory, processes and files and
      // uses no CPU. A sandbox that is busy (work in flight) declines to
      // sleep, so pause retries briefly, then falls back to stop, which
      // checkpoints the sandbox to storage whatever it is doing.
      pause: async (sandbox: LithosBoxSandbox) => {
        const deadline = Date.now() + 5_000
        for (;;) {
          const r = await sandbox.api.request<{ slept?: boolean }>('POST', `/vms/${sandbox.id}/sleep`)
          if (r?.slept) {
            pausedVia.set(sandbox, 'sleep')
            sandbox.state = 'slept'
            return
          }
          const d = await sandbox.api.request<VmDocument>('GET', `/vms/${sandbox.id}`)
          if (d?.state === 'slept') {
            pausedVia.set(sandbox, 'sleep')
            sandbox.state = 'slept'
            return
          }
          if (Date.now() >= deadline) break
          await sleep(250)
        }
        await sandbox.api.request('POST', `/vms/${sandbox.id}/stop`, undefined, CREATE_TIMEOUT_MS)
        pausedVia.set(sandbox, 'stop')
        sandbox.state = 'stopped'
      },
      resume: async (sandbox: LithosBoxSandbox) => {
        const path = pausedVia.get(sandbox) === 'stop' ? 'start' : 'resume'
        // A stop is still being written to storage for a moment after it
        // returns; start answers 503 "retry" until then.
        const deadline = Date.now() + CREATE_TIMEOUT_MS
        for (;;) {
          try {
            await sandbox.api.request('POST', `/vms/${sandbox.id}/${path}`, undefined, CREATE_TIMEOUT_MS)
            break
          } catch (err) {
            const retryable = err instanceof LithosBoxApiError && err.status === 503 && /retry/i.test(err.body ?? '')
            if (!retryable || Date.now() >= deadline) throw err
            await sleep(Math.min(err.retryAfterMs ?? 500, 2_000))
          }
        }
        pausedVia.delete(sandbox)
        sandbox.state = 'running'
      },
      pauseCapabilities: { memory: true },

      filesystem: {
        readFile: async (sandbox: LithosBoxSandbox, path: string): Promise<string> => {
          const data = await sandbox.api.raw('GET', `/vms/${sandbox.id}/files?path=${encodeURIComponent(await absolutePath(sandbox, path))}`, undefined)
          return data.toString('utf8')
        },

        writeFile: async (sandbox: LithosBoxSandbox, path: string, content: string): Promise<void> => {
          await sandbox.api.raw('PUT', `/vms/${sandbox.id}/files?path=${encodeURIComponent(await absolutePath(sandbox, path))}`, Buffer.from(content, 'utf8'))
        },

        mkdir: async (sandbox: LithosBoxSandbox, path: string): Promise<void> => {
          const r = await runCommand(sandbox, `mkdir -p "${escapeShellArg(path)}"`)
          if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to create directory: ${path}`)
        },

        readdir: async (sandbox: LithosBoxSandbox, path: string): Promise<FileEntry[]> => {
          const r = await runCommand(sandbox, `test -d "${escapeShellArg(path)}" && ls -la -- "${escapeShellArg(path)}/"`)
          if (r.exitCode !== 0) throw new Error(r.stderr || `Cannot read directory: ${path}`)
          const entries: FileEntry[] = []
          for (const line of r.stdout.split('\n')) {
            if (!line.trim() || line.startsWith('total ')) continue
            const parts = line.split(/\s+/)
            if (parts.length < 9) continue
            const name = parts.slice(8).join(' ')
            if (name === '.' || name === '..') continue
            entries.push({
              name,
              type: parts[0].startsWith('d') ? 'directory' : 'file',
              size: Number.parseInt(parts[4], 10) || 0,
            } as FileEntry)
          }
          return entries
        },

        exists: async (sandbox: LithosBoxSandbox, path: string): Promise<boolean> => {
          const r = await runCommand(sandbox, `test -e "${escapeShellArg(path)}"`)
          return r.exitCode === 0
        },

        remove: async (sandbox: LithosBoxSandbox, path: string): Promise<void> => {
          const r = await runCommand(sandbox, `rm -rf "${escapeShellArg(path)}"`)
          if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to remove: ${path}`)
        },
      },
    },

    snapshot: {
      // A snapshot captures the whole running sandbox (disk, memory and
      // processes) and leaves it running. Restoring creates a new sandbox
      // with its own id: create({ snapshotId }).
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },

      create: async (config: ConfigWithApi, sandboxId: string): Promise<LithosBoxSnapshot> => {
        const d = await getApi(config).request<SnapshotDocument>('POST', `/vms/${encodeURIComponent(sandboxId)}/snapshot`,
          { snapshot_id: randomUUID(), leave_paused: false }, CREATE_TIMEOUT_MS)
        return toSnapshot(d)
      },

      list: async (config: ConfigWithApi): Promise<LithosBoxSnapshot[]> => {
        const d = await getApi(config).request<{ snapshots?: SnapshotDocument[] }>('GET', '/snapshots')
        return (d?.snapshots ?? []).map(toSnapshot)
      },

      delete: async (config: ConfigWithApi, snapshotId: string): Promise<void> => {
        try {
          await getApi(config).request('DELETE', `/snapshots/${encodeURIComponent(snapshotId)}`)
        } catch (err) {
          if (!isNotFound(err)) throw err
        }
      },
    },
    volume: {
      create: async (config: ConfigWithApi, options) => {
        const body: Record<string, unknown> = { name: options.name }
        if (options.sizeBytes) body.size_gb = Math.max(1, Math.ceil(options.sizeBytes / (1024 * 1024 * 1024)))
        const v = await getApi(config).request<VolumeDocument>('POST', '/volumes', body)
        return toVolume(v)
      },
      get: async (config: ConfigWithApi, idOrName: string) => {
        try {
          return toVolume(await getApi(config).request<VolumeDocument>('GET', `/volumes/${encodeURIComponent(idOrName)}`))
        } catch (err) {
          if (isNotFound(err)) return null
          throw err
        }
      },
      list: async (config: ConfigWithApi) => {
        const d = await getApi(config).request<{ volumes?: VolumeDocument[] }>('GET', '/volumes')
        return (d?.volumes ?? []).map(toVolume)
      },
      delete: async (config: ConfigWithApi, idOrName: string) => {
        // A sandbox delete returns before its volume is released, so a delete
        // issued right after one can see "in use" for a moment.
        await withVolumeSettle(async () => {
          try {
            await getApi(config).request('DELETE', `/volumes/${encodeURIComponent(idOrName)}`)
          } catch (err) {
            if (!isNotFound(err)) throw err
          }
        }, { intervalMs: 500, deadlineMs: 60_000 })
      },
    },
  },
})
