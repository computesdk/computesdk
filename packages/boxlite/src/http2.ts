import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2';
import type { LookupFunction } from 'node:net';
import type { SecureContext } from 'node:tls';

type Http2 = typeof import('node:http2');
const H2_IDLE_MS = 120_000;
const FAMILY_TIMEOUT_MS = 25;

export interface RawHttpResponse {
  status: number;
  statusText: string;
  ok: boolean;
  text: string;
  headers: { get(name: string): string | null };
}

interface H2Entry {
  phase: 0 | 1 | 2; // 0=connecting, 1=connected, 2=settings
  session: ClientHttp2Session;
  inFlight: number;
  maxStreams: number;
  alpnFallback: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const pools = new Map<string, H2Entry[]>();
const h2Unsupported = new Set<string>();
let sharedSecureContext: SecureContext | undefined;

function getSecureContext(): SecureContext | undefined {
  const tls = process.getBuiltinModule?.('node:tls') as typeof import('node:tls') | undefined;
  return (sharedSecureContext ??= tls?.createSecureContext());
}

function armIdleTimer(entry: H2Entry) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (!entry.inFlight && !entry.session.destroyed) entry.session.destroy();
  }, H2_IDLE_MS);
  entry.idleTimer.unref?.();
}

function removeEntry(origin: string, entry: H2Entry) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  const list = pools.get(origin);
  if (!list) return;
  const idx = list.indexOf(entry);
  if (idx !== -1) list.splice(entry === list[idx] ? idx : -1, 1);
  if (!list.length) pools.delete(origin);
}

export function openH2Session(
  h2: Http2,
  origin: string,
  probe?: { family: number; lookup?: LookupFunction },
): H2Entry {
  const secureContext = getSecureContext();
  const session = h2.connect(origin, {
    ...(secureContext ? { secureContext } : {}),
    ...probe,
    ...(probe ? {} : { autoSelectFamilyAttemptTimeout: FAMILY_TIMEOUT_MS }),
    settings: { enablePush: false, initialWindowSize: 1024 * 1024 },
  });
  // Never keep a CLI/script alive solely because of an idle HTTP/2 session.
  session.unref();

  const entry: H2Entry = { session, phase: 0, inFlight: 0, maxStreams: 100, alpnFallback: false };
  const list = pools.get(origin);
  if (list) list.push(entry);
  else pools.set(origin, [entry]);
  armIdleTimer(entry);

  session.on('connect', (_s, socket) => {
    if (socket && 'setNoDelay' in socket) socket.setNoDelay(true);
    entry.phase = 1;
    if (session.alpnProtocol !== 'h2') {
      entry.alpnFallback = true;
      h2Unsupported.add(origin);
      removeEntry(origin, entry);
      session.destroy();
    }
  });
  session.on('remoteSettings', (settings: { maxConcurrentStreams?: number }) => {
    entry.phase = 2;
    const max = settings?.maxConcurrentStreams;
    if (typeof max === 'number' && Number.isFinite(max) && max >= 1) entry.maxStreams = Math.min(max, 1024);
  });
  const evict = () => removeEntry(origin, entry);
  session.on('goaway', evict);
  session.on('close', evict);
  session.on('error', evict);
  return entry;
}

function acquireSession(h2: Http2, origin: string): H2Entry {
  let best: H2Entry | undefined;
  for (const e of pools.get(origin) ?? []) {
    if (e.session.closed || e.session.destroyed || e.inFlight >= e.maxStreams) continue;
    if (!best || e.phase > best.phase || (e.phase === best.phase && e.inFlight < best.inFlight)) best = e;
  }
  return best ?? openH2Session(h2, origin);
}

export async function requestHttp2(
  h2: Http2,
  origin: string,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  allowRetry = true,
): Promise<RawHttpResponse | null> {
  if (h2Unsupported.has(origin)) return null;
  const entry = acquireSession(h2, origin);
  if (entry.inFlight === 0 && !entry.session.destroyed) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    entry.session.ref();
  }
  entry.inFlight++;

  let stream: ClientHttp2Stream | undefined;
  try {
    const buf = body === undefined ? undefined : Buffer.from(body);
    const reqHeaders: Record<string, string | number> = { ':method': method, ':path': path };
    for (const [name, value] of Object.entries(headers)) reqHeaders[name.toLowerCase()] = value;
    if (buf !== undefined) {
      reqHeaders['content-length'] = buf.byteLength;
      if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
    }
    stream = entry.session.request(reqHeaders, buf === undefined ? { endStream: true } : undefined);
    return await readResponse(stream, buf);
  } catch (error) {
    if (entry.alpnFallback) return null;
    const code = (error as NodeJS.ErrnoException).code;
    // A failed dial can cancel a pending stream before Node assigns an ID.
    // Never replay a command once the stream could have reached the server.
    const unsent = stream
      ? code === 'ERR_HTTP2_STREAM_CANCEL' && stream.id === undefined
      : code === 'ERR_HTTP2_GOAWAY_SESSION' || code === 'ERR_HTTP2_INVALID_SESSION';
    if (allowRetry && (unsent || stream?.rstCode === h2.constants.NGHTTP2_REFUSED_STREAM)) {
      removeEntry(origin, entry);
      return requestHttp2(h2, origin, path, method, headers, body, false);
    }
    throw error;
  } finally {
    entry.inFlight--;
    if (entry.inFlight === 0 && !entry.session.destroyed) {
      entry.session.unref();
      armIdleTimer(entry);
    }
  }
}

function readResponse(stream: ClientHttp2Stream, body?: Uint8Array): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    let status = 0;
    let text = '';
    let responseHeaders: Record<string, string> | undefined;
    let buf: Buffer | undefined;
    let bufs: Buffer[] | undefined;
    stream.on('response', (h) => {
      status = Number(h[':status']);
      responseHeaders = {};
      for (const [k, v] of Object.entries(h)) responseHeaders[k] = Array.isArray(v) ? String(v[0]) : String(v);
    });
    stream.on('data', (c: Buffer | string) => {
      if (typeof c === 'string') text += c;
      else if (bufs) bufs.push(c);
      else if (buf) bufs = [buf, c];
      else buf = c;
    });
    stream.on('error', reject);
    stream.on('close', () => {
      if (!stream.readableEnded || !status) reject(new Error('HTTP/2 stream closed before a complete response'));
    });
    stream.on('end', () => {
      if (!status || stream.aborted || stream.rstCode) return reject(new Error('HTTP/2 response interrupted'));
      const out = text || (bufs ? Buffer.concat(bufs).toString('utf8') : buf?.toString('utf8') ?? '');
      resolve({
        status,
        statusText: String(status),
        ok: status >= 200 && status < 300,
        text: out,
        headers: { get: (name: string) => responseHeaders?.[name.toLowerCase()] ?? null },
      });
    });
    if (body !== undefined) stream.end(body);
  });
}
