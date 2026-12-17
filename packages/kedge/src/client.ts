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

function parseIoThreads(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isInteger(n) && n >= 2 && n <= 8 ? n : undefined
}

function warmOrigin(url: string, preconnectOpt?: boolean, ioThreads?: number, http2Opt?: boolean) {
  if (!h2 || http2Opt === false || !shouldUseHttp2(url)) return
  try {
    const { origin, username, password, search, hash } = new URL(url)
    if (username || password || search || hash) return
    if (ioThreads && getPool(origin, ioThreads)) return
    if (preconnectOpt) preconnect(h2, origin)
  } catch {
    // Configuration and connection errors belong to the first real request.
  }
}

export function warmProvider(config: KedgeConfig) {
  const env = typeof process !== 'undefined' ? process.env : undefined
  const ioThreads = parseIoThreads(config.ioThreads ?? env?.KEDGE_IO_THREADS)
  if (ioThreads !== undefined || config.preconnect) {
    const url = config.baseUrl || env?.KEDGE_API_URL || DEFAULT_BASE_URL
    warmOrigin(url, config.preconnect, ioThreads, config.http2)
  }
}

// Opt-in warmup at import time only when explicitly requested via env.
if (h2) {
  const env = process.env
  const envThreads = parseIoThreads(env.KEDGE_IO_THREADS)
  const envPreconnect = /^(1|true)$/i.test(env.KEDGE_PRECONNECT ?? '')
  if (envThreads !== undefined || envPreconnect) {
    const token = env.KEDGE_API_KEY || env.KEDGE_TOKEN || ''
    if (token) warmOrigin(env.KEDGE_API_URL || DEFAULT_BASE_URL, envPreconnect, envThreads)
  }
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
  /** Use HTTP/2 for direct HTTPS connections. Set false for custom fetch dispatchers. */
  http2?: boolean
  /** Open HTTP/2 sessions when kedge() is constructed instead of on first use (default false). */
  preconnect?: boolean
  /** Use 2–8 Node.js worker threads for concurrent HTTP/2 requests. */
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
    ioThreads: parseIoThreads(config.ioThreads ?? env?.KEDGE_IO_THREADS),
    authHeader: `Bearer ${apiKey}`,
    baseUrl,
    origin: parsed.protocol === 'https:' ? parsed.origin : null,
    basePath: parsed.pathname === '/' ? '' : parsed.pathname,
    runtime: config.runtime || DEFAULT_RUNTIME,
    network: config.network,
    http2: config.http2 ?? true,
  }
}

export function canUseHttp2(config: ResolvedConfig) {
  return config.http2 && shouldUseHttp2(config.baseUrl)
}

export async function pooledRequest(config: ResolvedConfig, method: string, path: string, body?: string | Uint8Array) {
  if (h2 && config.origin && canUseHttp2(config)) {
    const args = [config.basePath + path, method, config.authHeader, body] as const
    const pool = config.ioThreads ? getPool(config.origin, config.ioThreads) : undefined
    const selected = pool?.select()
    const send = selected instanceof Promise ? await selected : selected
    return send ? await send(...args) : await requestHttp2(h2, config.origin, ...args)
  }
  return null
}

export function checkAccess(status: number, text: string) {
  if (status === 401) throw new ApiError(status, 'Kedge authentication failed. Check apiKey or KEDGE_API_KEY.')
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
  body?: unknown
): Promise<T> {
  const jsonBody = body === undefined ? undefined : JSON.stringify(body)

  let response: RawHttpResponse | null = null
  try {
    response = await pooledRequest(config, method, path, jsonBody)
    if (response === null) {
      const res = await fetch(`${config.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: config.authHeader,
          ...(jsonBody === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: jsonBody,
      })
      response = {
        status: res.status,
        statusText: res.statusText,
        ok: res.ok,
        text: res.status === 204 ? '' : await res.text(),
      }
    }
  } catch (error) {
    throw new Error(
      `Failed to reach the Kedge API at ${config.baseUrl}: ${error instanceof Error ? error.message : String(error)}`
    )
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
    if (response.status === 429) {
      throw new ApiError(429, 'Kedge sandbox limit reached. Destroy a sandbox or wait for one to expire.')
    }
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
