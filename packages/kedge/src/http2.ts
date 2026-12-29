import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2'
import type { SecureContext } from 'node:tls'

type Http2 = typeof import('node:http2')
const TICK_MS = 10_000
const QUIET_TICKS = 3

export interface RawHttpResponse {
  status: number
  statusText: string
  ok: boolean
  text: string
  /** The direct URL failed, so the API answered instead. */
  stale?: boolean
}

interface H2Entry {
  phase: 0 | 1 | 2 // 0=connecting, 1=connected, 2=settings
  session: ClientHttp2Session
  inFlight: number
  maxStreams: number
  alpnFallback: boolean
  quiet: number // ticks since it went idle, went busy or last answered
}

const pools = new Map<string, H2Entry[]>()
const h2Unsupported = new Set<string>()
let sharedSecureContext: SecureContext | undefined

function getSecureContext(): SecureContext | undefined {
  if (sharedSecureContext) return sharedSecureContext
  const tls = process.getBuiltinModule?.('node:tls') as typeof import('node:tls') | undefined
  return (sharedSecureContext = tls?.createSecureContext())
}

/**
 * Closes a session that has gone quiet. Requests keep it alive only while pings are
 * answered: a host that vanishes sends no reset, so they would hang for many minutes.
 */
function tick(origin: string, entry: H2Entry) {
  const { session } = entry
  // Node can't ping a session the server is closing, but its last requests may still finish.
  if (session.destroyed || (session.closed && entry.inFlight)) return
  if (++entry.quiet >= QUIET_TICKS) {
    // Other connections to the host are suspect too, so send nothing new on them.
    if (entry.inFlight) pools.delete(origin)
    session.destroy(entry.inFlight ? new Error('The host stopped responding') : undefined)
  } else if (entry.inFlight) {
    session.ping(error => { if (!error) entry.quiet = 0 })
  }
}

function removeEntry(origin: string, entry: H2Entry) {
  const list = pools.get(origin)
  if (!list) return
  const idx = list.indexOf(entry)
  if (idx !== -1) list.splice(idx, 1)
  if (!list.length) pools.delete(origin)
}

/** Opens two sessions. Given the API's health path, also connects to the host it says is likely to hold the next sandbox. */
export function preconnect(h2: Http2, origin: string, healthPath?: string): ClientHttp2Session[] {
  if (pools.has(origin) || h2Unsupported.has(origin)) return []
  const sessions = [openH2Session(h2, origin).session, openH2Session(h2, origin).session]
  if (healthPath) followHint(h2, sessions[0], healthPath)
  return sessions
}

function followHint(h2: Http2, session: ClientHttp2Session, healthPath: string) {
  // Unlike requestHttp2, leave the session unreferenced: this must not keep a script alive.
  const stream = session.request({ ':path': healthPath }, { endStream: true })
  stream.on('response', headers => {
    const host = /^<(https:\/\/[^/>]+)>; rel="preconnect"/.exec(String(headers.link))?.[1]
    if (host) preconnect(h2, host)
  })
  stream.on('error', () => {})
  stream.resume()
}

/** Whether a request can go out now, without a new connection. */
function isOpen(origin: string): boolean {
  return pools.get(origin)?.some(e => e.phase > 0 && isUsable(e)) ?? false
}

function isUsable(e: H2Entry): boolean {
  return !e.session.closed && !e.session.destroyed && e.inFlight < e.maxStreams
}

function openH2Session(h2: Http2, origin: string): H2Entry {
  const secureContext = getSecureContext()
  const session = h2.connect(origin, {
    ...(secureContext ? { secureContext } : {}),
    settings: { enablePush: false, initialWindowSize: 1024 * 1024 },
  })
  // Never keep a CLI/script alive solely because of an idle HTTP/2 session.
  session.unref()

  const entry: H2Entry = { session, phase: 0, inFlight: 0, maxStreams: 100, alpnFallback: false, quiet: 0 }
  const list = pools.get(origin)
  if (list) list.push(entry)
  else pools.set(origin, [entry])
  const timer = setInterval(tick, TICK_MS, origin, entry)
  timer.unref?.()

  session.on('connect', (_s, socket) => {
    if (socket && 'setNoDelay' in socket) socket.setNoDelay(true)
    entry.phase = 1
    if (session.alpnProtocol !== 'h2') {
      entry.alpnFallback = true
      h2Unsupported.add(origin)
      removeEntry(origin, entry)
      session.destroy()
    }
  })
  session.on('remoteSettings', (settings: { maxConcurrentStreams?: number }) => {
    entry.phase = 2
    const max = settings?.maxConcurrentStreams
    if (typeof max === 'number' && Number.isFinite(max) && max >= 1) entry.maxStreams = Math.min(max, 1024)
  })
  const evict = () => removeEntry(origin, entry)
  session.on('goaway', evict)
  session.on('close', () => { clearInterval(timer); evict() })
  session.on('error', evict)
  return entry
}

function acquireSession(h2: Http2, origin: string): H2Entry {
  let best: H2Entry | undefined
  for (const e of pools.get(origin) ?? []) {
    if (!isUsable(e)) continue
    if (!best || e.phase > best.phase || (e.phase === best.phase && e.inFlight < best.inFlight)) best = e
  }
  return best ?? openH2Session(h2, origin)
}

/**
 * Sends to the sandbox's own host once a connection to it is open. Until then the
 * API's warm connection answers sooner than a new dial would.
 */
export async function requestHttp2(
  h2: Http2,
  origin: string,
  path: string,
  method: string,
  auth: string,
  body?: string | Uint8Array,
  direct?: string
): Promise<RawHttpResponse | null> {
  if (direct) {
    const host = new URL(direct).origin
    if (isOpen(host)) {
      const res = await send(h2, host, direct.slice(host.length), method, '', body, async () => null).catch(error => {
        // Only a read is safe to repeat.
        if (method !== 'GET') throw error
        return null
      })
      if (res && res.status !== 401) return res
      const viaApi = await send(h2, origin, path, method, auth, body)
      return viaApi && { ...viaApi, stale: true }
    }
    preconnect(h2, host)
  }
  return send(h2, origin, path, method, auth, body)
}

async function send(
  h2: Http2,
  origin: string,
  path: string,
  method: string,
  auth: string,
  body?: string | Uint8Array,
  /** Answers instead if the request was never processed. */
  retry: (() => Promise<RawHttpResponse | null>) | null = () => send(h2, origin, path, method, auth, body, null)
): Promise<RawHttpResponse | null> {
  if (h2Unsupported.has(origin)) return null
  const entry = acquireSession(h2, origin)
  if (entry.inFlight++ === 0) {
    entry.quiet = 0
    if (!entry.session.destroyed) entry.session.ref()
  }

  let stream: ClientHttp2Stream | undefined
  try {
    const buf = typeof body === 'string' ? Buffer.from(body) : body
    const headers: Record<string, string | number> = { ':method': method, ':path': path }
    if (auth) headers.authorization = auth
    if (buf !== undefined) {
      headers['content-type'] = typeof body === 'string' ? 'application/json' : 'application/octet-stream'
      if (method === 'POST' && typeof body !== 'string') headers['content-encoding'] = 'zstd'
      headers['content-length'] = buf.byteLength
    }
    stream = entry.session.request(headers, buf === undefined ? { endStream: true } : undefined)
    return await readResponse(stream, buf)
  } catch (error) {
    if (entry.alpnFallback) return null
    const code = (error as NodeJS.ErrnoException).code
    // A failed dial can cancel a pending stream before Node assigns an ID.
    // Never replay a command once the stream could have reached the server.
    const unsent = stream
      ? code === 'ERR_HTTP2_STREAM_CANCEL' && stream.id === undefined
      : code === 'ERR_HTTP2_GOAWAY_SESSION' || code === 'ERR_HTTP2_INVALID_SESSION'
    if (retry && (unsent || stream?.rstCode === h2.constants.NGHTTP2_REFUSED_STREAM)) {
      removeEntry(origin, entry)
      return retry()
    }
    throw error
  } finally {
    entry.inFlight--
    entry.quiet = 0
    if (entry.inFlight === 0 && !entry.session.destroyed) entry.session.unref()
  }
}

function readResponse(stream: ClientHttp2Stream, body?: Uint8Array): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    let status = 0
    let text = ''
    let buf: Buffer | undefined
    let bufs: Buffer[] | undefined
    stream.on('response', h => { status = Number(h[':status']) })
    stream.on('data', (c: Buffer | string) => {
      if (typeof c === 'string') text += c
      else if (bufs) bufs.push(c)
      else if (buf) bufs = [buf, c]
      else buf = c
    })
    stream.on('error', reject)
    stream.on('close', () => {
      if (!stream.readableEnded || !status) reject(new Error('HTTP/2 stream closed before a complete response'))
    })
    stream.on('end', () => {
      if (!status || stream.aborted || stream.rstCode) return reject(new Error('HTTP/2 response interrupted'))
      const out = text || (bufs ? Buffer.concat(bufs).toString('utf8') : buf?.toString('utf8') ?? '')
      resolve({ status, statusText: String(status), ok: status >= 200 && status < 300, text: out })
    })
    if (body !== undefined) stream.end(body)
  })
}
