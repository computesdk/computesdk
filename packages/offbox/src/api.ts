/**
 * Offbox's public HTTP API, as the adapter uses it: workspaces (create, read,
 * list, destroy, sleep, start), commands, files, share links and snapshots.
 * Every call is one `fetch` with an API token as a bearer.
 */

import type { OffboxConfig } from './metadata'

/** The image `offbox` itself uses when none is named: Ubuntu with git, Node and Python. */
export const DEFAULT_IMAGE = 'public.ecr.aws/z3p7f1w8/workspace:latest'
export const DEFAULT_API_URL = 'https://app.offbox.sh'
export const DEFAULT_PROJECT = 'computesdk'
export const DEFAULT_READY_TIMEOUT_MS = 180_000

const REQUEST_TIMEOUT_MS = 30_000
/** A snapshot request waits for the disk copy, up to a minute on the server. */
const SNAPSHOT_REQUEST_TIMEOUT_MS = 90_000
const FILE_TIMEOUT_MS = 300_000

/** The fields of a workspace the adapter reads. */
export interface Workspace {
  id: string
  name: string
  project: string
  /** `workbench` or `runner` for machines Offbox's own tools made; absent for a sandbox. */
  kind?: string
  status: string
  status_message?: string
  desired_state?: string
  guest_connected?: boolean
  created_at: string
  spec?: { image?: string; size?: string; resources?: Resources; snapshot?: string; ttl_seconds?: number }
}

export interface Resources {
  cpus?: number
  memory_mb?: number
  disk_gb?: number
}

export interface CreateBody {
  name: string
  project: string
  pool?: string
  /** A ready snapshot (id or name) the machine's disk starts from. */
  snapshot?: string
  spec: {
    /** Left out with a snapshot: the machine takes the snapshot's image. */
    image?: string
    /** Without a prompt no agent runs: the machine starts idle and takes commands. */
    agent: { kind: 'claude' }
    size?: string
    resources?: Resources
    env?: Record<string, string>
    idle_timeout_seconds?: number
    /** The workspace is removed this long after it is created. Absent: no limit. */
    ttl_seconds?: number
  }
}

export interface SnapshotInfo {
  id: string
  name: string
  workspace_id: string
  image: string
  resources: Resources
  state: 'pending' | 'ready' | 'failed' | 'deleting'
  message?: string
  created_at: string
}

export interface ExecBody {
  command: string
  env?: Record<string, string>
  timeout_ms: number
}

/** One line of a streamed exec answer. */
export type ExecEvent =
  | { type: 'stdout' | 'stderr'; data: string }
  | { type: 'ping' }
  | { type: 'exit'; exit_code: number; timed_out: boolean; note?: string }
  | { type: 'error'; status?: number; detail?: string; title?: string }

/** An API refusal or failure, with the HTTP status when the API answered. */
export class OffboxError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'OffboxError'
  }
}

export interface ResolvedConfig {
  apiUrl: string
  apiKey: string
  project: string
  pool?: string
  image: string
  idleTimeoutMs?: number
  readyTimeoutMs: number
}

/** A token goes in the clear only to this computer itself. */
function insecure(apiUrl: string): boolean {
  const url = new URL(apiUrl)
  return url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

export function resolveConfig(config: OffboxConfig): ResolvedConfig {
  const env = typeof process !== 'undefined' ? process.env : {}
  const apiKey = config.apiKey || env.OFFBOX_API_KEY || env.OFFBOX_TOKEN
  if (!apiKey) {
    throw new Error(
      `Missing Offbox API token. Provide 'apiKey' in config or set the OFFBOX_API_KEY environment variable. ` +
        `Create one in the dashboard at https://app.offbox.sh under Settings.`,
    )
  }
  const apiUrl = config.apiUrl || env.OFFBOX_API_URL || DEFAULT_API_URL
  if (insecure(apiUrl)) {
    throw new Error(
      `Offbox API URL ${new URL(apiUrl).origin} is not HTTPS, so the API token would be sent in the clear. ` +
        `Use https://, or http:// only to localhost.`,
    )
  }
  return {
    apiUrl,
    apiKey,
    project: config.project || env.OFFBOX_PROJECT || DEFAULT_PROJECT,
    pool: config.pool || env.OFFBOX_POOL || undefined,
    image: config.image || env.OFFBOX_IMAGE || DEFAULT_IMAGE,
    idleTimeoutMs: config.idleTimeoutMs,
    readyTimeoutMs: config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
  }
}

/** The API's error as a problem document (RFC 9457), or its text. */
async function problem(response: Response): Promise<OffboxError> {
  const text = await response.text().catch(() => '')
  let detail = text.slice(0, 300)
  try {
    const parsed = JSON.parse(text) as { detail?: string; title?: string }
    detail = parsed.detail ?? parsed.title ?? detail
  } catch {
    // not JSON: keep the text
  }
  return new OffboxError(`Offbox API ${response.status}: ${detail || response.statusText}`, response.status)
}

export interface OffboxApi {
  readonly config: ResolvedConfig
  create(body: CreateBody, signal?: AbortSignal): Promise<Workspace>
  /** The workspace by id or name; `null` when there is none. */
  get(idOrName: string, signal?: AbortSignal): Promise<Workspace | null>
  list(): Promise<Workspace[]>
  destroy(id: string): Promise<void>
  sleep(id: string): Promise<void>
  start(id: string): Promise<void>
  /** Starts a command; the answer is a stream of {@link ExecEvent} lines. Closing it ends the command. */
  exec(id: string, body: ExecBody, signal: AbortSignal): Promise<Response>
  readFile(id: string, path: string): Promise<string>
  writeFile(id: string, path: string, content: string): Promise<void>
  share(id: string, port: number, ttlSeconds: number): Promise<string>
  takeSnapshot(id: string, name?: string): Promise<SnapshotInfo>
  getSnapshot(idOrName: string): Promise<SnapshotInfo | null>
  listSnapshots(workspace?: string): Promise<SnapshotInfo[]>
  deleteSnapshot(idOrName: string): Promise<void>
}

export function createApi(config: ResolvedConfig): OffboxApi {
  const auth = { Authorization: `Bearer ${config.apiKey}`, 'User-Agent': 'computesdk-offbox' }
  const url = (path: string) => new URL(path, config.apiUrl)
  const workspace = (id: string, rest = '') => `/v1/workspaces/${encodeURIComponent(id)}${rest}`

  async function send(method: string, path: string, body?: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Response> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
    return fetch(url(path), {
      method,
      headers: body === undefined ? auth : { ...auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    })
  }

  /** The answer's JSON; `null` for a 404 when `missing` allows it. */
  async function json<T>(response: Response, missing = false): Promise<T | null> {
    if (response.status === 404 && missing) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    if (!response.ok) throw await problem(response)
    const text = await response.text()
    return text ? (JSON.parse(text) as T) : null
  }

  /** A request whose answer only says it was taken. A 404 is fine when `missing` allows it. */
  async function done(response: Response, missing = false): Promise<void> {
    if (response.ok || (response.status === 404 && missing)) {
      await response.body?.cancel().catch(() => undefined)
      return
    }
    throw await problem(response)
  }

  return {
    config,

    async create(body, signal) {
      const ws = await json<Workspace>(await send('POST', '/v1/workspaces', body, { signal }))
      if (!ws?.id) throw new OffboxError('Offbox answered the create without a workspace')
      return ws
    },

    get: async (idOrName, signal) => json<Workspace>(await send('GET', workspace(idOrName), undefined, { signal }), true),

    async list() {
      const answer = await json<{ workspaces: Workspace[] }>(
        await send('GET', `/v1/workspaces?project=${encodeURIComponent(config.project)}`),
      )
      return answer?.workspaces ?? []
    },

    destroy: async (id) => done(await send('DELETE', workspace(id)), true),
    sleep: async (id) => done(await send('POST', workspace(id, '/sleep'))),
    start: async (id) => done(await send('POST', workspace(id, '/start'))),

    async exec(id, body, signal) {
      const response = await fetch(url(workspace(id, '/exec')), {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) throw await problem(response)
      return response
    },

    async readFile(id, path) {
      const response = await fetch(url(workspace(id, `/files?path=${encodeURIComponent(path)}`)), {
        headers: auth,
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      })
      if (!response.ok) throw await problem(response)
      return response.text()
    },

    async writeFile(id, path, content) {
      const response = await fetch(url(workspace(id, `/files?path=${encodeURIComponent(path)}`)), {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/octet-stream' },
        body: content,
        signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
      })
      await done(response)
    },

    async share(id, port, ttlSeconds) {
      const answer = await json<{ url: string }>(
        await send('POST', workspace(id, `/ports/${port}/shares`), { ttl_seconds: ttlSeconds }),
      )
      if (!answer?.url) throw new OffboxError('Offbox answered the share without a link')
      return answer.url
    },

    async takeSnapshot(id, name) {
      const answer = await json<SnapshotInfo>(
        await send('POST', workspace(id, '/snapshots'), name ? { name } : {}, { timeoutMs: SNAPSHOT_REQUEST_TIMEOUT_MS }),
      )
      if (!answer?.id) throw new OffboxError('Offbox answered the snapshot without an id')
      return answer
    },

    getSnapshot: async (idOrName) => json<SnapshotInfo>(await send('GET', `/v1/snapshots/${encodeURIComponent(idOrName)}`), true),

    async listSnapshots(workspaceId) {
      const query = workspaceId ? `?workspace=${encodeURIComponent(workspaceId)}` : ''
      const answer = await json<{ snapshots: SnapshotInfo[] }>(await send('GET', `/v1/snapshots${query}`))
      return answer?.snapshots ?? []
    },

    deleteSnapshot: async (idOrName) => done(await send('DELETE', `/v1/snapshots/${encodeURIComponent(idOrName)}`), true),
  }
}
