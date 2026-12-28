import { directUrl, setDirectUrl } from './direct'
import { preconnect, requestHttp2, type RawHttpResponse } from './http2'
import { getPool } from './worker'

const DEFAULT_BASE_URL = 'https://api.kedge.dev/api'
const DEFAULT_RUNTIME = 'node20'

// Honor fetch overrides installed after import.
const NATIVE_FETCH = globalThis.fetch
const h2 = typeof process !== 'undefined' && process.versions?.node
  ? (process.getBuiltinModule?.('node:http2') as typeof import('node:http2') | undefined)
  : undefined

function shouldUseHttp2(url: string): boolean {
  if (!h2 || !url.startsWith('https://') || globalThis.fetch !== NATIVE_FETCH) return false
  const env = process.env
  // Leave proxy routing, including NO_PROXY, to fetch.
  return env.KEDGE_DISABLE_H2 !== '1' &&
    !(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY)
}

// Each worker takes about 15 MB, so small machines go without unless asked. More than two add little.
const DEFAULT_IO_THREADS = h2 && process.getBuiltinModule('node:os').availableParallelism?.() >= 4 ? 2 : undefined

function ioThreadsFor(option?: number): number | undefined {
  const value = option ?? (typeof process === 'undefined' ? undefined : process.env.KEDGE_IO_THREADS)
  if (value === undefined || value === '') return DEFAULT_IO_THREADS
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? Math.min(n, 8) : undefined
}

export interface KedgeConfig {
  /** Kedge API token. Falls back to KEDGE_API_KEY, then KEDGE_TOKEN. */
  apiKey?: string
  /** API base URL. Falls back to KEDGE_API_URL, then https://api.kedge.dev/api. */
  baseUrl?: string
  /** Runtime for sandboxes that do not name one. Defaults to node20. */
  runtime?: string
  /** Allow network egress from the sandbox. Defaults to the server's policy. */
  network?: boolean
  /** Use HTTP/2 for HTTPS without a proxy. Set false for custom fetch dispatchers. */
  http2?: boolean
  /** Connect before the first request. Defaults to true. To skip connecting on import too, set KEDGE_PRECONNECT=0. */
  preconnect?: boolean
  /** Node.js worker threads for concurrent HTTP/2 requests: up to 8, or 0 for none. Falls back to KEDGE_IO_THREADS, then 2 on machines with 4 or more CPUs. */
  ioThreads?: number
}

export interface ResolvedConfig {
  ioThreads?: number
  authHeader: string
  baseUrl: string
  origin: string | null
  basePath: string
  runtime: string
  network?: boolean
  http2: boolean
}

export function resolveConfig(config: KedgeConfig): ResolvedConfig {
  const env = typeof process !== 'undefined' ? process.env : undefined
  const apiKey = config.apiKey || env?.KEDGE_API_KEY || env?.KEDGE_TOKEN || ''
  if (!apiKey) {
    throw new Error(
      'Missing Kedge API token. Set apiKey or KEDGE_API_KEY using `kedge token sdk --actions sandbox --expires 1h`.'
    )
  }
  const baseUrl = (config.baseUrl || env?.KEDGE_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const parsed = new URL(baseUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Kedge API URL must use HTTP or HTTPS')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Kedge API URL must not contain credentials, query parameters or a fragment')
  }
  return {
    ioThreads: ioThreadsFor(config.ioThreads),
    authHeader: `Bearer ${apiKey}`,
    baseUrl,
    origin: parsed.protocol === 'https:' ? parsed.origin : null,
    basePath: parsed.pathname === '/' ? '' : parsed.pathname,
    runtime: config.runtime || DEFAULT_RUNTIME,
    network: config.network,
    http2: (config.http2 ?? true) && shouldUseHttp2(baseUrl),
  }
}

/** Connects ahead of the first request, if there is a token to use. */
export function warmProvider(config: KedgeConfig) {
  if (!h2 || !(config.preconnect ?? !/^(0|false)$/i.test(process.env.KEDGE_PRECONNECT ?? ''))) return
  try {
    const { origin, basePath, http2, ioThreads } = resolveConfig(config)
    if (!origin || !http2) return
    // This thread sends requests until the workers have connected.
    preconnect(h2, origin, `${basePath}/health`)
    if (ioThreads) getPool(origin, ioThreads, `${basePath}/health`)
  } catch {
    // A missing token or bad URL belongs to the first real request.
  }
}

// Apps often create the client right before they need it, so use the environment's token to connect sooner.
warmProvider({})

export function canUseHttp2(config: ResolvedConfig) {
  return config.http2 && globalThis.fetch === NATIVE_FETCH
}

/** Sends over HTTP/2, or returns null where fetch must be used. An id sends to that sandbox's own host if possible. */
export async function pooledRequest(
  config: ResolvedConfig, method: string, path: string, body?: string | Uint8Array, id?: string
) {
  if (h2 && config.origin && canUseHttp2(config)) {
    const args = [config.basePath + path, method, config.authHeader, body, directUrl(config, id, path)] as const
    const send = config.ioThreads && getPool(config.origin, config.ioThreads, `${config.basePath}/health`)?.()
    const res = send ? await send(...args) : await requestHttp2(h2, config.origin, ...args)
    if (res?.stale) setDirectUrl(config, id!)
    return res
  }
  return null
}

/** Whether a fetch failed before its request could be sent. */
export function failedToConnect(cause: unknown): boolean {
  const error = cause as (NodeJS.ErrnoException & { errors?: unknown[] }) | undefined
  if (Array.isArray(error?.errors)) return error.errors.length > 0 && error.errors.every(failedToConnect)
  return error?.syscall === 'connect' || error?.syscall === 'getaddrinfo' || error?.code === 'EAI_AGAIN' ||
    error?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    /CERT|LEAF_SIGNATURE|before secure TLS|HTTP Tunneling/.test(`${error?.code} ${error?.message}`)
}

/**
 * Sends with fetch to the sandbox's own host, or to the API if that host can't be reached
 * or refuses the URL. A read also goes to the API if the connection is lost.
 */
export async function fetchRequest(
  config: ResolvedConfig, path: string, id: string | undefined, method: string,
  send: (url: string, headers: Record<string, string>) => Promise<Response>
): Promise<Response> {
  const direct = directUrl(config, id, path)
  if (direct) {
    let failure: Error | undefined
    const res = await send(direct, {}).catch(error => {
      if (method === 'GET' || failedToConnect(error?.cause)) return
      // Some runtimes put the URL in the message.
      failure = new Error(`Lost the connection to the sandbox host (${error?.cause?.code ?? error?.name})`)
    })
    if (res && res.status !== 401) return res
    await res?.body?.cancel()
    setDirectUrl(config, id!)
    if (failure) throw failure
  }
  return send(config.baseUrl + path, { Authorization: config.authHeader })
}

export function checkAccess(status: number, text: string) {
  if (status === 401) throw new ApiError(status, 'Kedge authentication failed. Check apiKey, KEDGE_API_KEY or KEDGE_TOKEN.')
  if (status === 403) {
    const hint = /outbound network/i.test(text)
      ? 'This account cannot enable outbound networking. Omit network or set it to false.'
      : 'Check sandbox permissions on the token and account.'
    throw new ApiError(status, `Kedge denied access (403). ${hint}`)
  }
}

export async function request<T>(
  config: ResolvedConfig,
  method: string,
  path: string,
  body?: unknown,
  id?: string
): Promise<T> {
  const jsonBody = body === undefined ? undefined : JSON.stringify(body)

  let response: RawHttpResponse | null = null
  try {
    response = await pooledRequest(config, method, path, jsonBody, id)
    if (response === null) {
      const res = await fetchRequest(config, path, id, method, (url, headers) => fetch(url, {
        method,
        headers: { ...headers, ...(jsonBody === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: jsonBody,
      }))
      response = {
        status: res.status,
        statusText: res.statusText,
        ok: res.ok,
        text: res.status === 204 ? '' : await res.text(),
      }
    }
  } catch (error) {
    const target = id === undefined ? config.baseUrl : `sandbox ${id}`
    throw new Error(`Kedge request to ${target} failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (response.status === 204) return undefined as T

  let data: unknown = null
  if (response.text) {
    try {
      data = JSON.parse(response.text)
    } catch {
      if (response.ok) throw new Error(`Invalid JSON from Kedge API ${method} ${path}`)
    }
  }

  if (!response.ok) {
    checkAccess(response.status, response.text)
    const message = (data as { error?: string } | null)?.error || response.text || response.statusText
    const error = new ApiError(response.status, `Kedge API ${method} ${path} failed (${response.status}): ${message}`)
    // Skip detach retries when another live sandbox holds the volume.
    if (
      response.status === 409 && method === 'POST' && path === '/sandboxes' &&
      (body as { volumes?: unknown[] })?.volumes?.length &&
      /\bvolume (?:is )?(?:(?:currently|already) )?(?:attached|mounted|held|in use)\b/i.test(message)
    ) {
      Object.assign(error, { volumeHeld: true })
    }
    throw error
  }

  return data as T
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}
