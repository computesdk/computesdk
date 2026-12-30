/**
 * Minimal HTTP/2 client for the getrollouts.dev API.
 *
 * One HTTP/2 session per API origin is kept for the whole process and shared by every
 * request, so a burst of sandboxes pays for one DNS lookup and one TLS handshake instead
 * of one per call. The session does not keep the process alive while it is idle.
 */

import http2 from 'node:http2';

/** Error thrown for a non-2xx answer of the API. */
export class GetrolloutsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'GetrolloutsApiError';
  }
}

export interface ApiResponse<T = any> {
  status: number;
  data: T;
  /** Response headers, names in lower case. */
  headers?: http2.IncomingHttpHeaders;
}

export interface RequestOptions {
  apiKey: string;
  body?: unknown;
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
  /** Statuses that are returned instead of thrown. */
  allow?: number[];
}

interface SessionHolder {
  session: http2.ClientHttp2Session;
  active: number;
}

/** Close an idle session after this long without requests. */
const IDLE_CLOSE_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/** HTTP/2 receive window per stream and for the whole session. */
const STREAM_WINDOW_BYTES = 16 * 1024 * 1024;
const SESSION_WINDOW_BYTES = 64 * 1024 * 1024;

const sessions = new Map<string, SessionHolder>();

function forget(origin: string, session: http2.ClientHttp2Session): void {
  if (sessions.get(origin)?.session === session) sessions.delete(origin);
}

function holderFor(origin: string): SessionHolder {
  const existing = sessions.get(origin);
  if (existing && !existing.session.closed && !existing.session.destroyed) return existing;

  // Large receive windows: with HTTP/2's 64 KiB default a download waits a round trip per
  // window, which caps a file read at a few MB/s across the Atlantic.
  const session = http2.connect(origin, { settings: { initialWindowSize: STREAM_WINDOW_BYTES } });
  session.on('connect', () => {
    try { session.setLocalWindowSize(SESSION_WINDOW_BYTES); } catch { /* older Node: keep the default */ }
  });
  const holder: SessionHolder = { session, active: 0 };
  // Errors reach the streams; without a listener a session error would be thrown globally.
  session.on('error', () => forget(origin, session));
  session.on('goaway', () => forget(origin, session));
  session.on('close', () => forget(origin, session));
  session.setTimeout(IDLE_CLOSE_MS, () => {
    if (holder.active === 0) session.close();
  });
  session.unref();
  sessions.set(origin, holder);
  return holder;
}

/** Errors after which the request provably did not reach the server. */
const NOT_SENT = new Set(['ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_INVALID_SESSION', 'ERR_HTTP2_SESSION_ERROR']);

function attempt<T>(origin: string, method: string, path: string, options: RequestOptions): Promise<ApiResponse<T> & { sent: boolean }> {
  return new Promise((resolve, reject) => {
    const holder = holderFor(origin);
    if (holder.active++ === 0) holder.session.ref();
    const release = () => {
      if (--holder.active === 0 && !holder.session.destroyed) holder.session.unref();
    };

    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    let sent = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      release();
      fn();
    };

    let stream: http2.ClientHttp2Stream;
    try {
      stream = holder.session.request({
        ':method': method,
        ':path': path,
        'x-api-key': options.apiKey,
        accept: 'application/json',
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      });
    } catch (err) {
      forget(origin, holder.session);
      finish(() => reject(Object.assign(err as Error, { sent: false })));
      return;
    }

    stream.on('ready', () => { sent = true; });
    let status = 0;
    let responseHeaders: http2.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];
    stream.on('response', (headers) => {
      sent = true;
      status = Number(headers[':status']);
      responseHeaders = headers;
    });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let data: unknown = text;
      if (text) {
        try { data = JSON.parse(text); } catch { /* keep text */ }
      } else {
        data = undefined;
      }
      finish(() => resolve({ status, data: data as T, headers: responseHeaders, sent: true }));
    });
    stream.on('error', (err: NodeJS.ErrnoException) => {
      const refused = (stream.rstCode ?? 0) === http2.constants.NGHTTP2_REFUSED_STREAM;
      finish(() => reject(Object.assign(err, { sent: sent && !refused && !NOT_SENT.has(err.code ?? '') })));
    });
    stream.setTimeout(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, () => {
      stream.close(http2.constants.NGHTTP2_CANCEL);
      finish(() => reject(Object.assign(new Error(`getrollouts: ${method} ${path} timed out`), { sent })));
    });

    if (payload) stream.end(payload);
    else stream.end();
  });
}

/**
 * Sends one API request over the shared session. A request that provably never reached
 * the server (the session was closing or refused the stream) is retried once on a new
 * session; anything else is not, so a create is never sent twice.
 */
export async function apiRequest<T = any>(origin: string, method: string, path: string, options: RequestOptions): Promise<ApiResponse<T>> {
  let res: ApiResponse<T>;
  try {
    res = await attempt<T>(origin, method, path, options);
  } catch (err) {
    if ((err as { sent?: boolean }).sent) throw err;
    res = await attempt<T>(origin, method, path, options);
  }
  if (res.status >= 200 && res.status < 300) return res;
  if (options.allow?.includes(res.status)) return res;
  const body = res.data as { message?: string } | string | undefined;
  const detail = typeof body === 'string' ? body : body?.message;
  throw new GetrolloutsApiError(
    `getrollouts API ${method} ${path} failed with HTTP ${res.status}${detail ? `: ${String(detail).slice(0, 300)}` : ''}`,
    res.status,
    res.data,
  );
}

/** Raw answer of {@link rawRequest}: status, headers and the body bytes. */
export interface RawResponse {
  status: number;
  headers: http2.IncomingHttpHeaders;
  body: Buffer;
}

export interface RawRequestOptions {
  headers?: Record<string, string>;
  body?: Buffer;
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
  /** Abort once the answer body exceeds this many bytes (default DEFAULT_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
}

/** Largest raw answer body read into memory by default: 512 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024 * 1024;

/** Error thrown when a raw answer is larger than maxResponseBytes. */
export class ResponseTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`getrollouts: response larger than ${limit} bytes, aborted (raise maxResponseBytes to allow it)`);
    this.name = 'ResponseTooLargeError';
  }
}

function rawAttempt(origin: string, method: string, path: string, options: RawRequestOptions): Promise<RawResponse & { sent: boolean }> {
  return new Promise((resolve, reject) => {
    const holder = holderFor(origin);
    if (holder.active++ === 0) holder.session.ref();
    let settled = false;
    let sent = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (--holder.active === 0 && !holder.session.destroyed) holder.session.unref();
      fn();
    };
    let stream: http2.ClientHttp2Stream;
    try {
      stream = holder.session.request({
        ':method': method,
        ':path': path,
        ...(options.body ? { 'content-length': String(options.body.length) } : {}),
        ...options.headers,
      });
    } catch (err) {
      forget(origin, holder.session);
      finish(() => reject(Object.assign(err as Error, { sent: false })));
      return;
    }
    let status = 0;
    let headers: http2.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];
    const limit = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    let received = 0;
    const tooLarge = () => {
      stream.close(http2.constants.NGHTTP2_CANCEL);
      chunks.length = 0;
      finish(() => reject(Object.assign(new ResponseTooLargeError(limit), { sent: true })));
    };
    stream.on('ready', () => { sent = true; });
    stream.on('response', (h) => {
      sent = true;
      status = Number(h[':status']);
      headers = h;
      const declared = Number(h['content-length']);
      if (Number.isFinite(declared) && declared > limit) tooLarge();
    });
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      received += chunk.length;
      if (received > limit) { tooLarge(); return; }
      chunks.push(chunk);
    });
    stream.on('end', () => finish(() => resolve({ status, headers, body: Buffer.concat(chunks), sent: true })));
    stream.on('error', (err: NodeJS.ErrnoException) => {
      const refused = (stream.rstCode ?? 0) === http2.constants.NGHTTP2_REFUSED_STREAM;
      finish(() => reject(Object.assign(err, { sent: sent && !refused && !NOT_SENT.has(err.code ?? '') })));
    });
    stream.setTimeout(options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, () => {
      stream.close(http2.constants.NGHTTP2_CANCEL);
      finish(() => reject(Object.assign(new Error(`getrollouts: ${method} ${path} timed out`), { sent })));
    });
    if (options.body) stream.end(options.body);
    else stream.end();
  });
}

/**
 * One request with a raw body and a raw answer over the shared session of origin (for
 * example a sandbox's envd file endpoint). Retried once only if it provably never reached
 * the server, like apiRequest. Any status is returned; the caller decides what is an error.
 */
export async function rawRequest(origin: string, method: string, path: string, options: RawRequestOptions = {}): Promise<RawResponse> {
  try {
    return await rawAttempt(origin, method, path, options);
  } catch (err) {
    if ((err as { sent?: boolean }).sent) throw err;
    return rawAttempt(origin, method, path, options);
  }
}

/** Closes every shared session (for tests and clean shutdown). */
export function closeSessions(): void {
  for (const { session } of sessions.values()) session.close();
  sessions.clear();
}
