/**
 * Sprites Provider - Factory-based Implementation
 *
 * Two API generations sit behind api.sprites.dev, picked per organization:
 *   - v1 (`backend: "sprites_1"`): exec as a binary-framed stream, sprite-env
 *     file API, fixed 8 vCPU / 16 GB shape.
 *   - S2 (`backend: "sprites_2"`): JSON/NDJSON exec, write-only file API,
 *     sized creates (`config.max_cpus` / `config.max_ram_gb`), OCI images
 *     (`config.image_url`), checkpoints, forks and memory-preserving suspend.
 * Each sprite reports its backend, so every method dispatches on it.
 */

import { randomUUID } from 'node:crypto';

import { defineProvider, escapeShellArg, ShellFileSystem, startShellProcess } from '@computesdk/provider';
import { shQuote } from 'computesdk';

import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import { spritesCommandLimit, spritesLifetime, spritesSizes, spritesPauseCapabilities } from './metadata';
import type { SpritesConfig } from './metadata';

export { spritesMetadata } from './metadata';
export type { SpritesConfig } from './metadata';

export interface SpritesSandbox {
  id: string;
  status: string;
  [key: string]: any;
}

/** A restore point: a stopped "holder" sprite forked from the source's checkpoint, so it outlives the source. */
export interface SpritesSnapshot {
  /** Holder sprite name; pass it as `snapshotId` to restore. */
  id: string;
  provider: 'sprites';
  createdAt: Date;
  metadata?: Record<string, any>;
}

const FRAME_STDOUT = 0x01;
const FRAME_STDERR = 0x02;
const FRAME_EXIT = 0x03;
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** S2 caps exec at 600 s; without an explicit timeout_ms it kills a command after 30 s of silence. */
const S2_MAX_EXEC_TIMEOUT_MS = 600_000;
/** How long a create retries a 429 by default (`rateLimitRetryMs`). */
const CREATE_RATE_LIMIT_WINDOW_MS = 180_000;
/** Name prefix of snapshot holder sprites, so `snapshot.list` can find them. */
const SNAPSHOT_PREFIX = 'csdk-snap-';
const SNAPSHOT_READY_TIMEOUT_MS = 180_000;
/** S2 idle window bounds (idle_timeout_ms) and the adapter's default. */
const S2_MIN_IDLE_MS = 10_000;
const S2_MAX_IDLE_MS = 24 * 60 * 60 * 1000;
const S2_DEFAULT_IDLE_MS = 5 * 60 * 1000;

interface ExecResult { stdout: string; stderr: string; exitCode: number | null }
type Callbacks = { onStdout?: (data: string) => void; onStderr?: (data: string) => void };

const isS2 = (sandbox: SpritesSandbox): boolean => sandbox?.backend === 'sprites_2';

function credentials(config: SpritesConfig): { token: string; baseUrl: string } {
  const token = config.apiKey || (typeof process !== 'undefined' && process.env?.SPRITES_TOKEN) || '';
  const baseUrl = config.baseUrl || 'https://api.sprites.dev/v1';
  return { token, baseUrl };
}

function requireToken(token: string): void {
  if (!token) throw new Error(`Missing Sprites API token. Provide 'apiKey' in config or set SPRITES_TOKEN environment variable.`);
}

function spriteUrl(baseUrl: string, name: string, path = ''): string {
  return `${baseUrl}/sprites/${encodeURIComponent(name)}${path}`;
}

/** Retry a request that never reached the server (exec and fork are not idempotent). */
async function fetchWithConnectRetry(url: string, init: RequestInit, what: string): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if ((init.signal as AbortSignal | undefined)?.aborted) throw error;
      const code = (error as { cause?: { code?: string } })?.cause?.code;
      if (attempt < 4 && code && CONNECT_ERRORS.has(code)) {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        continue;
      }
      throw new Error(`Sprites ${what} request failed: ${error instanceof Error ? error.message : String(error)}${code ? ` (${code})` : ''}`);
    }
  }
}

/**
 * How long a 429 asks callers to wait. S2 sends `error.details.retry_ms` and a
 * `Retry-After` header; v1 sends `retry_after_seconds` in the body.
 */
async function rateLimitWaitMs(res: Response): Promise<number> {
  const MAX_WAIT_MS = 65_000;
  const body = await res.clone().json().catch(() => null) as { retry_after_seconds?: unknown; error?: { details?: { retry_ms?: unknown } } } | null;
  const retryMs = body?.error?.details?.retry_ms;
  if (typeof retryMs === 'number' && retryMs >= 0) return Math.min(retryMs + 250, MAX_WAIT_MS);
  if (typeof body?.retry_after_seconds === 'number') return Math.min((body.retry_after_seconds + 1) * 1000, MAX_WAIT_MS);
  const header = res.headers.get('retry-after')?.trim();
  if (header && /^\d+$/.test(header)) return Math.min((Number(header) + 1) * 1000, MAX_WAIT_MS);
  return 10_000;
}

/** Retry on 429 after the wait the server asks for, within a bounded window. */
async function fetchWithRateLimit(url: string, init: RequestInit, what: string, windowMs = 180_000): Promise<Response> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    const res = await fetchWithConnectRetry(url, init, what);
    if (res.status !== 429 || Date.now() >= deadline) return res;
    const waitMs = await rateLimitWaitMs(res);
    await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, Math.max(0, deadline - Date.now()))));
  }
}

/** Read an NDJSON response to the end; throws on a non-2xx status or an `error` event. */
async function readNdjson(res: Response, what: string): Promise<any[]> {
  const text = await res.text();
  if (!res.ok) throw new Error(`Sprites ${what} failed (${res.status}): ${text.slice(0, 500)}`);
  const events = text.split('\n').filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line); } catch { return { type: 'raw', data: line }; }
  });
  const error = events.find((e) => e?.type === 'error' || (e?.error && typeof e.error === 'object'));
  if (error) throw new Error(`Sprites ${what} failed: ${JSON.stringify(error.error ?? error).slice(0, 500)}`);
  return events;
}

async function postNdjson(token: string, url: string, body: unknown, what: string): Promise<any[]> {
  const res = await fetchWithRateLimit(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  }, what);
  return readNdjson(res, what);
}

const DESTROY_ATTEMPTS = 4;

/** Deletes a sprite, repeating a dropped, throttled or 5xx request; throws if it may still exist, since it would keep billing. */
async function destroySprite(token: string, baseUrl: string, name: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    let retryable = true;
    let waitMs = 250 * attempt;
    try {
      const res = await fetch(spriteUrl(baseUrl, name), { method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` } });
      if (res.ok || res.status === 404) return;
      retryable = res.status === 429 || res.status >= 500;
      if (res.status === 429) waitMs = await rateLimitWaitMs(res);
      failure = `(${res.status}): ${(await res.text()).slice(0, 500)}`;
    } catch (error) {
      failure = `(${error instanceof Error ? error.message : String(error)})`;
    }
    if (!retryable || attempt >= DESTROY_ATTEMPTS) throw new Error(`Failed to destroy sprite ${name} ${failure}`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

async function getSprite(token: string, baseUrl: string, name: string): Promise<SpritesSandbox | null> {
  const res = await fetch(spriteUrl(baseUrl, name), { headers: { 'Authorization': `Bearer ${token}` } });
  if (!res.ok) return null;
  const data = await res.json() as SpritesSandbox;
  data._token = token;
  data._baseUrl = baseUrl;
  return data;
}

/** The configured `user`, trimmed; undefined when unset or blank. Throws on a non-string, so call it before sending any request. */
function configuredUser(config: SpritesConfig): string | undefined {
  if (config.user === undefined || config.user === null) return undefined;
  if (typeof config.user !== 'string') throw new TypeError(`Sprites provider option "user" must be a string, got ${typeof config.user}`);
  return config.user.trim() || undefined;
}

/** Records the configured `user` on a sprite object, so its exec calls carry it; returns the sprite. */
function withUser(sandbox: SpritesSandbox, user: string | undefined): SpritesSandbox {
  if (user) sandbox._user = user;
  return sandbox;
}

/** The account an exec runs as, or undefined for the image's default; only S2 can run an exec as another user. */
function execUser(sandbox: SpritesSandbox): string | undefined {
  const user: string | undefined = sandbox._user;
  if (user && !isS2(sandbox)) throw new Error(`Sprites provider option "user" needs a Sprites 2 sprite; ${sandbox.name} has backend ${sandbox.backend ?? 'sprites_1'}`);
  return user;
}

function mergedEnv(sandbox: SpritesSandbox, options?: RunCommandOptions): Record<string, string> {
  const env: Record<string, string> = { ...(sandbox._envs ?? {}), ...(options?.env ?? {}) };
  for (const key of Object.keys(env)) {
    if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
  }
  return env;
}

function execTimeoutMs(options?: RunCommandOptions): number {
  return options?.timeout ? Math.min(Math.ceil(options.timeout) + 15_000, S2_MAX_EXEC_TIMEOUT_MS) : S2_MAX_EXEC_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// S2 exec: POST /exec with a JSON body, NDJSON events back:
//   exec_status, then stdout/stderr {data}, then exec {exit_status}.
// Streamed events carry all output; the final event repeats it up to
// max_output_bytes, so that is set to its minimum to avoid sending it twice.
// ---------------------------------------------------------------------------
/** S2 caps each exec argument at 8 KiB; larger scripts are staged to a file over exec stdin first. */
const S2_MAX_INLINE_SCRIPT_BYTES = 7 * 1024;

/** The argv that runs `script` under bash, staging it to a file first when it's too big to pass inline. */
async function s2Argv(sandbox: SpritesSandbox, script: string): Promise<string[]> {
  if (Buffer.byteLength(script, 'utf8') <= S2_MAX_INLINE_SCRIPT_BYTES) return ['bash', '-c', script];
  const staged = `/tmp/.computesdk-exec-${Date.now()}-${randomUUID().slice(0, 8)}.sh`;
  const upload = await execFrames(sandbox, Buffer.from(script, 'utf8'), undefined, {}, ['bash', '-c', `cat > ${staged}`]);
  if (upload.exitCode !== 0) throw new Error(`Sprites exec: staging a ${script.length}-byte script failed (exit ${upload.exitCode}): ${upload.stderr.trim()}`);
  return ['bash', '-c', `bash ${staged}; __sp_rc=$?; rm -f ${staged}; exit $__sp_rc`];
}

async function s2Exec(sandbox: SpritesSandbox, script: string, options: RunCommandOptions | undefined, callbacks: Callbacks = {}, argv?: string[]): Promise<ExecResult> {
  argv ??= await s2Argv(sandbox, script);
  const body: Record<string, unknown> = {
    argv,
    timeout_ms: execTimeoutMs(options),
    max_output_bytes: 1,
    stream: true,
  };
  if (options?.cwd) body.cwd = options.cwd;
  const user = execUser(sandbox);
  if (user) body.user = user;
  const env = mergedEnv(sandbox, options);
  if (Object.keys(env).length > 0) body.env = env;

  const controller = new AbortController();
  const abortTimer = options?.timeout ? setTimeout(() => controller.abort(), options.timeout + 15_000) : undefined;
  let res: Response;
  try {
    res = await fetchWithConnectRetry(spriteUrl(sandbox._baseUrl, sandbox.name, '/exec'), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${sandbox._token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    }, 'exec');
  } catch (error) {
    clearTimeout(abortTimer);
    if (controller.signal.aborted) return { stdout: '', stderr: '', exitCode: 124 };
    throw error;
  }
  if (!res.ok) { clearTimeout(abortTimer); throw new Error(`Sprites exec failed (${res.status}): ${await res.text()}`); }
  if (!res.body) { clearTimeout(abortTimer); throw new Error('Sprites exec response has no body'); }

  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  let pending = '';
  const decoder = new TextDecoder();
  const handle = (line: string) => {
    if (!line.trim()) return;
    let event: any;
    try { event = JSON.parse(line); } catch { return; }
    switch (event.type) {
      case 'stdout':
        if (event.data) { stdout += event.data; callbacks.onStdout?.(event.data); }
        break;
      case 'stderr':
        if (event.data) { stderr += event.data; callbacks.onStderr?.(event.data); }
        break;
      case 'exec':
        if (typeof event.exit_status === 'number') exitCode = event.exit_status;
        break;
      case 'error':
        throw new Error(`Sprites exec failed: ${JSON.stringify(event.error ?? event).slice(0, 500)}`);
    }
  };

  const reader = res.body.getReader();
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        exitCode = 124;
        break;
      }
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf('\n')) >= 0) {
        handle(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
    }
    pending += decoder.decode();
    handle(pending);
  } finally {
    clearTimeout(abortTimer);
    await reader.cancel().catch(() => undefined);
  }
  return { stdout, stderr, exitCode };
}

// ---------------------------------------------------------------------------
// S2 WebSocket exec: GET /exec?cmd=... upgraded to a WebSocket. Binary
// messages are a stream byte then the payload (1 stdout, 2 stderr, 3 exit
// code); text messages are JSON notices such as session_info.
//
// Commands go over WebSocket rather than HTTP exec because an HTTP exec
// response sends nothing while the command is silent: Node's fetch gives up
// after 300 s of that, and the load balancer drops the idle connection at
// 350 s without telling the client. A WebSocket from Node survives both, and
// S2 doesn't apply its 30 s silent-exec limit to it. Opening one costs a
// handshake (~50 ms), so short internal calls (file operations, staging,
// background launches) stay on HTTP exec.
//
// A command outlives its socket: S2 keeps the session for 30 s after the last
// socket closes, so a dropped connection re-attaches by session id. The
// `output_offset` it sends counts stdout and stderr payload bytes together,
// and S2 replays everything after it, so no output is lost or repeated.
// ---------------------------------------------------------------------------
/** How long to keep re-attaching after a drop; S2 ends the command 30 s after its last socket closes. */
const S2_REATTACH_WINDOW_MS = 28_000;
/** Close codes that end a session for good: normal, token expired, and session failed or not found. */
const S2_FINAL_CLOSE_CODES = new Set([1000, 1008, 1011]);

/** Thrown when the socket never opened, so the command never started and HTTP exec can run it instead. */
class WsUnavailable extends Error {}

function s2WsUrl(sandbox: SpritesSandbox, argv: string[], options?: RunCommandOptions): string {
  const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/exec'));
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  for (const arg of argv) url.searchParams.append('cmd', arg);
  url.searchParams.set('path', argv[0]);
  url.searchParams.set('stdin', 'false');
  if (options?.cwd) url.searchParams.set('dir', options.cwd);
  const user = execUser(sandbox);
  if (user) url.searchParams.set('user', user);
  for (const [key, value] of Object.entries(mergedEnv(sandbox, options))) url.searchParams.append('env', `${key}=${value}`);
  return url.toString();
}

function s2WsAttachUrl(sandbox: SpritesSandbox, sessionId: string, outputOffset: number): string {
  const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, `/exec/${encodeURIComponent(sessionId)}`));
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('output_offset', String(outputOffset));
  return url.toString();
}

function s2WsRun(sandbox: SpritesSandbox, argv: string[], options: RunCommandOptions | undefined, callbacks: Callbacks): Promise<ExecResult> {
  const WS = (globalThis as { WebSocket?: any }).WebSocket;
  if (typeof WS !== 'function') return Promise.reject(new WsUnavailable('no global WebSocket'));
  return new Promise((resolve, reject) => {
    let ws: any;
    const outDecoder = new TextDecoder();
    const errDecoder = new TextDecoder();
    let stdout = '';
    let stderr = '';
    let exitCode: number | null = null;
    let sessionId: string | undefined;
    /** Output payload bytes received so far, both streams: where a re-attach resumes. */
    let received = 0;
    let settled = false;
    let timedOut = false;
    /** When the current outage began; unset while attached. */
    let droppedAt: number | undefined;
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(retryTimer); fn(); };
    const complete = () => {
      const out = outDecoder.decode();
      const err = errDecoder.decode();
      if (out) { stdout += out; callbacks.onStdout?.(out); }
      if (err) { stderr += err; callbacks.onStderr?.(err); }
      finish(() => resolve({ stdout, stderr, exitCode: timedOut ? 124 : exitCode }));
    };
    // The command's own deadline (withDeadline) normally ends it; this only
    // ends a socket that outlives it, like the HTTP path's abort timer.
    const timer = options?.timeout ? setTimeout(() => {
      timedOut = true;
      if (retryTimer) complete(); else ws.close(1000);
    }, options.timeout + 15_000) : undefined;

    const connect = (url: string, attaching: boolean) => {
      retryTimer = undefined;
      let opened = false;
      let ended = false;
      // Node's WebSocket (undici) accepts headers; browsers would ignore them and fail the upgrade, which falls back.
      const socket = new WS(url, { headers: { Authorization: `Bearer ${sandbox._token}` } });
      ws = socket;
      socket.binaryType = 'arraybuffer';
      socket.addEventListener('open', () => { opened = true; });
      socket.addEventListener('message', (event: { data: unknown }) => {
        if (ended) return;
        if (typeof event.data === 'string') {
          const text = event.data;
          let notice: any;
          try { notice = JSON.parse(text); } catch { return; }
          if (notice?.type === 'session_info') {
            if (typeof notice.session_id === 'string') sessionId = notice.session_id;
            droppedAt = undefined;
            attempts = 0;
          } else if (notice?.type === 'error') {
            finish(() => reject(new Error(`Sprites exec failed: ${text.slice(0, 500)}`)));
            socket.close(1000);
          }
          return;
        }
        const bytes = new Uint8Array(event.data as ArrayBuffer);
        if (!bytes.length) return;
        const stream = bytes[0];
        if (stream === FRAME_EXIT) {
          exitCode = bytes.length > 1 ? bytes[1] : 0;
          socket.close(1000);
          return;
        }
        if (stream !== FRAME_STDOUT && stream !== FRAME_STDERR) return;
        received += bytes.length - 1;
        const text = (stream === FRAME_STDOUT ? outDecoder : errDecoder).decode(bytes.subarray(1), { stream: true });
        if (!text) return;
        if (stream === FRAME_STDOUT) { stdout += text; callbacks.onStdout?.(text); } else { stderr += text; callbacks.onStderr?.(text); }
      });
      const closed = (code: number, reason = '') => {
        if (ended || settled) return;
        ended = true;
        if (!opened && !attaching) { finish(() => reject(new WsUnavailable(`WebSocket exec closed before opening (${code})`))); return; }
        if (exitCode !== null || timedOut) { complete(); return; }
        droppedAt ??= Date.now();
        const waitMs = Math.min(100 * 2 ** attempts++, 2_000);
        if (sessionId && !S2_FINAL_CLOSE_CODES.has(code) && Date.now() + waitMs - droppedAt < S2_REATTACH_WINDOW_MS) {
          const attachUrl = s2WsAttachUrl(sandbox, sessionId, received);
          retryTimer = setTimeout(() => connect(attachUrl, true), waitMs);
          return;
        }
        if (!stderr) stderr = `Sprites exec connection closed without an exit status (${code}${reason ? ` ${reason}` : ''})`;
        complete();
      };
      // A socket that fails to open may report only an error, so treat that as a close too.
      socket.addEventListener('error', () => { if (!opened) closed(1006); });
      socket.addEventListener('close', (event: { code: number; reason?: string }) => closed(event.code, event.reason));
    };

    try {
      connect(s2WsUrl(sandbox, argv, options), false);
    } catch (error) {
      finish(() => reject(new WsUnavailable(error instanceof Error ? error.message : String(error))));
    }
  });
}

/** Runs a command over WebSocket exec, or over HTTP exec if the socket can't be opened (the command never started then). */
async function s2WsExec(sandbox: SpritesSandbox, script: string, options: RunCommandOptions | undefined, callbacks: Callbacks = {}): Promise<ExecResult> {
  const argv = await s2Argv(sandbox, script);
  // Node returns an HTTP connection to its pool one tick after the response
  // body is read. Without this wait, a command run straight after create()
  // misses that connection and pays for a new TCP and TLS handshake.
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    return await s2WsRun(sandbox, argv, options, callbacks);
  } catch (error) {
    if (error instanceof WsUnavailable) return s2Exec(sandbox, script, options, callbacks, argv);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// v1 exec: POST /exec?cmd=bash&stdin=true, script on stdin. The response body
// is type-prefixed frames without lengths (0x01 stdout, 0x02 stderr, 0x03
// <exit byte>), one per HTTP chunk.
// ---------------------------------------------------------------------------
async function execFrames(sandbox: SpritesSandbox, script: string | Uint8Array, options: RunCommandOptions | undefined, callbacks: Callbacks = {}, argv: string[] = ['bash']): Promise<ExecResult> {
  const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/exec'));
  for (const arg of argv) url.searchParams.append('cmd', arg);
  url.searchParams.set('stdin', 'true');
  // Also accepted by v1; without it an S2 org would kill silent commands at 30 s.
  url.searchParams.set('timeout_ms', String(execTimeoutMs(options)));
  if (options?.cwd) url.searchParams.set('dir', options.cwd);
  const user = execUser(sandbox);
  if (user) url.searchParams.set('user', user);
  for (const [key, value] of Object.entries(mergedEnv(sandbox, options))) url.searchParams.append('env', `${key}=${value}`);

  const controller = new AbortController();
  const abortTimer = options?.timeout ? setTimeout(() => controller.abort(), options.timeout + 15000) : undefined;
  let res: Response;
  try {
    res = await fetchWithConnectRetry(url.toString(), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${sandbox._token}`, 'Content-Type': 'application/octet-stream' },
      body: script as BodyInit,
      signal: controller.signal,
    }, 'exec');
  } catch (error) {
    clearTimeout(abortTimer);
    if (controller.signal.aborted) return { stdout: '', stderr: '', exitCode: 124 };
    throw error;
  }
  if (!res.ok) { clearTimeout(abortTimer); throw new Error(`Sprites exec failed (${res.status}): ${await res.text()}`); }
  if (!res.body) throw new Error('Sprites exec response has no body');

  const decoders = { [FRAME_STDOUT]: new TextDecoder(), [FRAME_STDERR]: new TextDecoder() };
  const out = { [FRAME_STDOUT]: '', [FRAME_STDERR]: '' };
  let stream: typeof FRAME_STDOUT | typeof FRAME_STDERR = FRAME_STDOUT;
  let exitCode: number | null = null;
  const emit = (data: Uint8Array) => {
    if (!data.length) return;
    const text = decoders[stream].decode(data, { stream: true });
    if (!text) return;
    out[stream] += text;
    (stream === FRAME_STDOUT ? callbacks.onStdout : callbacks.onStderr)?.(text);
  };

  const reader = res.body.getReader();
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        exitCode = 124;
        break;
      }
      const { value, done } = chunk;
      if (done) break;
      if (!value?.length) continue;
      const type = value[0];
      if (type === FRAME_EXIT && value.length === 2) { exitCode = value[1]; continue; }
      if (type === FRAME_STDOUT || type === FRAME_STDERR) {
        stream = type;
        let payload = value.subarray(1);
        // An exit frame coalesced onto the end of the last output chunk.
        if (payload.length >= 2 && payload[payload.length - 2] === FRAME_EXIT) {
          exitCode = payload[payload.length - 1];
          payload = payload.subarray(0, payload.length - 2);
        }
        emit(payload);
      } else {
        emit(value);
      }
    }
  } finally {
    clearTimeout(abortTimer);
    await reader.cancel().catch(() => undefined);
  }
  for (const id of [FRAME_STDOUT, FRAME_STDERR] as const) {
    stream = id;
    const tail = decoders[id].decode();
    if (tail) { out[id] += tail; (id === FRAME_STDOUT ? callbacks.onStdout : callbacks.onStderr)?.(tail); }
  }
  return { stdout: out[FRAME_STDOUT], stderr: out[FRAME_STDERR], exitCode };
}

/** The caller's command in a subshell with stdin from /dev/null, so it can't read the rest of the script bash is fed on stdin. */
function subshell(command: string): string {
  return `(\n${command}\n) </dev/null`;
}

/**
 * `subshell` under a deadline: job control puts the command in its own process
 * group and a watchdog SIGKILLs that whole group at the deadline, so nothing
 * the command spawned outlives it (exit 137).
 */
function withDeadline(command: string, timeoutMs?: number): string {
  if (!timeoutMs || timeoutMs <= 0) return subshell(command);
  const secs = (timeoutMs / 1000).toFixed(3);
  return `( set -m; ${subshell(command)} & __sp_pid=$!; ` +
    `( sleep ${secs}; kill -KILL -- -$__sp_pid 2>/dev/null ) </dev/null >/dev/null 2>&1 & __sp_wd=$!; ` +
    `wait $__sp_pid; __sp_rc=$?; kill -KILL -- -$__sp_wd 2>/dev/null; exit $__sp_rc )`;
}

/** `transport` picks S2's exec API: WebSocket for callers' commands, HTTP for short internal calls (see s2WsRun). */
async function runForeground(sandbox: SpritesSandbox, command: string, options?: RunCommandOptions, transport: 'ws' | 'http' = 'ws'): Promise<CommandResult> {
  const startTime = Date.now();
  if (isS2(sandbox)) {
    // S2 reports stdout, stderr and the exit status as separate events.
    try {
      const script = withDeadline(command, options?.timeout);
      const raw = transport === 'ws' ? await s2WsExec(sandbox, script, options) : await s2Exec(sandbox, script, options);
      return { stdout: raw.stdout, stderr: raw.stderr, exitCode: raw.exitCode ?? 1, durationMs: Date.now() - startTime };
    } catch (error) {
      throw Object.assign(new Error(`Sprites runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
    }
  }

  const id = `${Date.now()}_${randomUUID().slice(0, 8)}`;
  const delimiter = `__COMPUTESDK_EXIT_${id}__`;
  const errDelimiter = `__COMPUTESDK_STDERR_${id}__`;
  const errFile = `/tmp/.computesdk-stderr-${id}`;

  // Frames are one per HTTP chunk and a proxy may merge them, so the
  // exit code and stderr travel in-band behind delimiters on stdout
  // rather than relying on frame boundaries.
  const script = `${subshell(command)} 2>${escapeShellArg(errFile)}; __sp_ec=$?; echo "${delimiter}$__sp_ec"; echo "${errDelimiter}"; cat ${escapeShellArg(errFile)} 2>/dev/null; rm -f ${escapeShellArg(errFile)}\n`;

  try {
    const raw = await execFrames(sandbox, script, options);
    const delimIdx = raw.stdout.lastIndexOf(delimiter);
    if (delimIdx === -1) {
      return { stdout: raw.stdout, stderr: raw.stderr, exitCode: raw.exitCode ?? 1, durationMs: Date.now() - startTime };
    }
    const stdout = raw.stdout.substring(0, delimIdx);
    const after = raw.stdout.substring(delimIdx + delimiter.length);
    const nlIdx = after.indexOf('\n');
    const exitCode = parseInt((nlIdx === -1 ? after : after.substring(0, nlIdx)).trim(), 10) || 0;
    let stderr = '';
    if (nlIdx !== -1) {
      const rest = after.substring(nlIdx + 1);
      const errIdx = rest.indexOf(`${errDelimiter}\n`);
      if (errIdx !== -1) stderr = rest.substring(errIdx + errDelimiter.length + 1);
    }
    return { stdout, stderr: raw.stderr + stderr, exitCode, durationMs: Date.now() - startTime };
  } catch (error) {
    throw Object.assign(new Error(`Sprites runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
}

/**
 * Exec failures after which an idempotent call is safe to repeat: the output
 * stream was lost (`exec_stream_lost`, after which the command may or may not
 * have finished), the edge answered 502/503, or the connection dropped
 * mid-response.
 */
const RETRYABLE_EXEC = /exec_stream_lost|\((?:502|503)\)|ended mid-frame|terminated|ECONNRESET/;
const IDEMPOTENT_EXEC_ATTEMPTS = 4;

/** Runs an idempotent exec-backed call, repeating it after a RETRYABLE_EXEC failure; rethrows anything else. */
async function retryIdempotent<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt >= IDEMPOTENT_EXEC_ATTEMPTS || !RETRYABLE_EXEC.test(msg)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

/**
 * S2 file writes go over exec stdin rather than the file API:
 * S2's `fs/write` writes files and parent directories as root (the exec user
 * can't modify them) at ~4 MB/s, while exec stdin runs as the sprite's user
 * at ~30 MB/s. Exec bodies are capped at 10 MiB, so writes go in 8 MiB chunks,
 * and reads use the same size.
 */
const S2_CHUNK_BYTES = 8 * 1024 * 1024;

/** Chunks of one S2 file transfer in flight at once. */
const S2_TRANSFER_CONCURRENCY = 4;

/** Runs `fn(index)` for each index in [from, to), at most `limit` at a time; after a failure it starts no more and rethrows the first error. */
async function forEachLimited(from: number, to: number, limit: number, fn: (index: number) => Promise<void>): Promise<void> {
  let next = from;
  let failed = false;
  const worker = async () => {
    while (!failed && next < to) {
      const index = next++;
      try {
        await fn(index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(0, Math.min(limit, to - from)) }, worker));
}

/**
 * The script that writes chunk `index` of a file at its own offset. Every
 * chunk makes the parent directory, since chunks run in parallel; chunk 0
 * also sets the file's final length, cutting off whatever a longer old file
 * had past it. Writing by offset rather than appending makes every chunk
 * safe to retry: a repeat, or a lost attempt still running, writes the same
 * bytes to the same place. `obs` collects the pipe's small reads into one
 * 8 MiB write (and `seek` counts in obs blocks): with `bs` alone dd passes
 * each small read straight through, which measured 2.7x slower than `cat`.
 */
function s2WriteChunkScript(quotedPath: string, index: number, totalBytes: number): string {
  const write = `mkdir -p -- "$(dirname -- ${quotedPath})" && dd of=${quotedPath} ibs=65536 obs=${S2_CHUNK_BYTES} seek=${index} conv=notrunc`;
  return index === 0 ? `${write} && dd if=/dev/null of=${quotedPath} bs=1 seek=${totalBytes} 2>/dev/null` : write;
}

/** Writes `content` to `filePath` in 8 MiB offset-addressed chunks, several at once, retrying a chunk whose exec stream is lost. */
async function s2WriteFile(sandbox: SpritesSandbox, filePath: string, content: string): Promise<void> {
  // Single-quoted: these scripts run under `bash -c`, so the path must not be shell-parsed.
  const p = shQuote(filePath);
  const bytes = Buffer.from(content, 'utf8');
  const chunks = Math.max(1, Math.ceil(bytes.length / S2_CHUNK_BYTES));
  await forEachLimited(0, chunks, S2_TRANSFER_CONCURRENCY, (index) => retryIdempotent(async () => {
    const chunk = bytes.subarray(index * S2_CHUNK_BYTES, (index + 1) * S2_CHUNK_BYTES);
    const result = await execFrames(sandbox, chunk, undefined, {}, ['bash', '-c', s2WriteChunkScript(p, index, bytes.length)]);
    if (result.exitCode !== 0) throw new Error(`Failed to write file ${filePath} (exit ${result.exitCode}): ${result.stderr.trim()}`);
  }));
}

/**
 * S2 binary exec with `frames=length` (sprites-api 0.3.4+): each frame is a
 * stream byte, a 4-byte big-endian length, then the payload, so output bytes
 * survive any re-chunking. Returns null when the server doesn't echo
 * `Sprites-Exec-Frames: length` (older server, or a v1 sprite), so the caller
 * can fall back.
 */
async function s2ExecRaw(sandbox: SpritesSandbox, argv: string[]): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null } | null> {
  const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/exec'));
  for (const arg of argv) url.searchParams.append('cmd', arg);
  url.searchParams.set('frames', 'length');
  url.searchParams.set('timeout_ms', String(execTimeoutMs(undefined)));
  const user = execUser(sandbox);
  if (user) url.searchParams.set('user', user);
  for (const [key, value] of Object.entries(mergedEnv(sandbox, undefined))) url.searchParams.append('env', `${key}=${value}`);
  const res = await fetchWithConnectRetry(url.toString(), {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${sandbox._token}` },
  }, 'exec');
  if (res.status === 400 || (res.ok && res.headers.get('sprites-exec-frames') !== 'length')) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.ok) throw new Error(`Sprites exec failed (${res.status}): ${await res.text()}`);
  if (!res.body) throw new Error('Sprites exec response has no body');

  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let exitCode: number | null = null;
  let pending = Buffer.alloc(0);
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      pending = pending.length ? Buffer.concat([pending, value]) : Buffer.from(value);
      let i = 0;
      while (pending.length - i >= 5) {
        const len = pending.readUInt32BE(i + 1);
        if (pending.length - i - 5 < len) break;
        const type = pending[i];
        const payload = pending.subarray(i + 5, i + 5 + len);
        if (type === FRAME_STDOUT) out.push(payload);
        else if (type === FRAME_STDERR) err.push(payload);
        else if (type === FRAME_EXIT && len >= 1) exitCode = payload[0];
        i += 5 + len;
      }
      pending = pending.subarray(i);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (pending.length) throw new Error(`Sprites exec stream ended mid-frame (${pending.length} bytes left)`);
  return { stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), exitCode };
}

/** The script that prints chunk `index` of a file: up to 8 MiB from its offset. */
function s2ReadChunkScript(quotedPath: string, index: number): string {
  const head = `head -c ${S2_CHUNK_BYTES}`;
  return index === 0 ? `exec ${head} -- ${quotedPath}` : `tail -c +${index * S2_CHUNK_BYTES + 1} -- ${quotedPath} | ${head}`;
}

/**
 * Reads `filePath` as UTF-8 in 8 MiB chunks: the first call reports the size
 * and returns chunk 0, then the rest come several at once. A chunk whose exec
 * stream is lost is read again; a missing file throws ENOENT without a retry.
 */
async function s2ReadFile(sandbox: SpritesSandbox, filePath: string): Promise<string> {
  const p = shQuote(filePath);
  const check = `[ -f ${p} ] || { echo ENOENT >&2; exit 2; }; `;
  const fail = (exitCode: number | null, stderr: string): never => {
    if (stderr.includes('ENOENT')) throw new Error(`ENOENT: no such file or directory, open '${filePath}'`);
    throw new Error(`Failed to read file ${filePath} (exit ${exitCode}): ${stderr.trim()}`);
  };
  // Raw bytes over length-framed binary exec: 25% fewer bytes than base64 and no JSON decoding.
  const first = await retryIdempotent(async () => {
    const raw = await s2ExecRaw(sandbox, ['bash', '-c', `${check}wc -c < ${p} >&2 && ${s2ReadChunkScript(p, 0)}`]);
    if (raw && raw.exitCode !== 0) fail(raw.exitCode, raw.stderr);
    return raw;
  });
  if (!first) {
    // Older server: JSON exec with base64, since unframed binary output can splice frame bytes into data.
    const result = await retryIdempotent(async () => {
      const json = await s2Exec(sandbox, `${check}base64 -w0 -- ${p}`, undefined);
      if (json.exitCode !== 0) fail(json.exitCode, json.stderr);
      return json;
    });
    return Buffer.from(result.stdout, 'base64').toString('utf8');
  }
  // The size is the last stderr line, after anything the shell itself warned about.
  const size = Number(first.stderr.trim().split('\n').pop());
  /** Checks that chunk `index` has the length the size promised; anything else means the file changed during the read. */
  const checked = (index: number, chunk: Buffer): Buffer => {
    if (chunk.length !== Math.max(0, Math.min(S2_CHUNK_BYTES, size - index * S2_CHUNK_BYTES))) {
      throw new Error(`Failed to read file ${filePath}: it changed while it was being read`);
    }
    return chunk;
  };
  const chunks = [checked(0, first.stdout)];
  await forEachLimited(1, Math.ceil(size / S2_CHUNK_BYTES), S2_TRANSFER_CONCURRENCY, async (index) => {
    chunks[index] = await retryIdempotent(async () => {
      const raw = await s2ExecRaw(sandbox, ['bash', '-c', s2ReadChunkScript(p, index)]);
      if (!raw) throw new Error(`Failed to read file ${filePath}: the server stopped framing exec output`);
      if (raw.exitCode !== 0) fail(raw.exitCode, raw.stderr);
      return checked(index, raw.stdout);
    });
  });
  // Joined before decoding, since a chunk boundary can split a UTF-8 character.
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * S2 file listings, checks, mkdirs and removes as shell commands
 * (`mkdir -p`, `rm -rf`, `[ -e ]`, a listing). Each is idempotent, so a
 * command whose exec stream is lost runs again.
 */
const shellFs = (sandbox: SpritesSandbox) => new ShellFileSystem((command, options) => retryIdempotent(async () => {
  const result = await runForeground(sandbox, command, options, 'http');
  if (result.exitCode !== 0 && RETRYABLE_EXEC.test(result.stderr)) throw new Error(result.stderr);
  return result;
}));

// ---------------------------------------------------------------------------
// S2 snapshots. A checkpoint belongs to its sprite and can't be forked once
// the sprite is deleted, so a snapshot is a stopped holder sprite forked from
// the source's checkpoint, with its own checkpoint to fork restores from. The
// source checkpoint is taken synchronously (the source keeps running); the
// holder is prepared in the background and `waitUntilReady` waits for it.
// ---------------------------------------------------------------------------
const pendingSnapshots = new Map<string, Promise<void>>();
/** Holder name -> its checkpoint id, for restores in this process. */
const holderCheckpoints = new Map<string, string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The control plane briefly 404s/409s a sprite that is changing state; retry those for a bounded time. */
async function retryTransient<T>(what: string, fn: () => Promise<T>, windowMs = 30_000): Promise<T> {
  const deadline = Date.now() + windowMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (Date.now() > deadline || !/\((404|409|503)\)|not_found|storage_busy|vm_not_running/.test(msg)) throw error;
      await sleep(Math.min(250 * attempt, 2000));
    }
  }
}

async function newestCheckpointId(token: string, baseUrl: string, name: string): Promise<string | null> {
  const res = await fetch(spriteUrl(baseUrl, name, '/checkpoints'), { headers: { 'Authorization': `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Sprites checkpoint list failed (${res.status}): ${await res.text()}`);
  const data = await res.json() as Array<{ id: string; create_time?: string }> | { data?: Array<{ id: string; create_time?: string }> };
  const list = Array.isArray(data) ? data : (data.data ?? []);
  if (list.length === 0) return null;
  const sorted = [...list].sort((a, b) => Date.parse(b.create_time ?? '') - Date.parse(a.create_time ?? ''));
  return sorted[0].id;
}

/**
 * Checkpoints `name` under an id chosen here, and returns that id. Naming it
 * up front saves listing checkpoints afterwards, and a checkpoint taken at the
 * same time (an automatic one, say) can't be mistaken for this one.
 */
async function checkpoint(token: string, baseUrl: string, name: string, comment: string): Promise<string> {
  const id = `computesdk-${randomUUID()}`;
  await postNdjson(token, spriteUrl(baseUrl, name, '/checkpoint'), { id, comment }, 'checkpoint');
  return id;
}

async function prepareHolder(token: string, baseUrl: string, source: string, checkpointId: string, holder: string): Promise<void> {
  await postNdjson(token, spriteUrl(baseUrl, source, '/fork'), { id: checkpointId, new_sprite_name: holder }, 'snapshot fork');
  const holderCheckpoint = await retryTransient('holder checkpoint', () => checkpoint(token, baseUrl, holder, `computesdk snapshot of ${source}`));
  holderCheckpoints.set(holder, holderCheckpoint);
  // Checkpointing may start the holder; it only needs to exist, so stop it cold (best effort).
  await postNdjson(token, spriteUrl(baseUrl, holder, '/stop'), { mode: 'cold' }, 'snapshot holder stop').catch(() => undefined);
}

async function waitForHolder(token: string, baseUrl: string, holder: string, timeoutMs = SNAPSHOT_READY_TIMEOUT_MS): Promise<void> {
  const pending = pendingSnapshots.get(holder);
  if (pending) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Sprites snapshot ${holder} not ready within ${timeoutMs}ms`)), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return;
  }
  // Another process made it: ready once the holder has a checkpoint.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await newestCheckpointId(token, baseUrl, holder).catch(() => null)) return;
    if (Date.now() > deadline) throw new Error(`Sprites snapshot ${holder} not ready within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Restore: fork the holder's checkpoint into a new sprite and start it. */
async function restoreSnapshot(token: string, baseUrl: string, holder: string, name: string): Promise<SpritesSandbox> {
  await waitForHolder(token, baseUrl, holder);
  const checkpointId = holderCheckpoints.get(holder)
    ?? await retryTransient('snapshot lookup', async () => {
      const id = await newestCheckpointId(token, baseUrl, holder);
      if (!id) throw new Error(`Sprites snapshot ${holder} has no checkpoint to restore (404)`);
      return id;
    });
  await retryTransient('snapshot restore', () => postNdjson(token, spriteUrl(baseUrl, holder, '/fork'), { id: checkpointId, new_sprite_name: name }, 'snapshot restore'));
  // A fork is created stopped; start it so the restored sandbox is running when create() returns.
  await retryTransient('restore start', () => postNdjson(token, spriteUrl(baseUrl, name, '/start'), {}, 'restore start'));
  const sprite = await getSprite(token, baseUrl, name);
  if (!sprite) throw new Error(`Sprites restore of ${holder} into ${name} is not visible`);
  return sprite;
}

export const sprites = defineProvider<SpritesSandbox, SpritesConfig, any, SpritesSnapshot>({
  name: 'sprites',
  sizes: spritesSizes,
  methods: {
    instances: {
      lifetime: spritesLifetime,
      commandLimit: spritesCommandLimit,
      create: async (config: SpritesConfig, options?: CreateInstanceOptions) => {
        const { token, baseUrl } = credentials(config);
        requireToken(token);
        const user = configuredUser(config);

        try {
          const {
            timeout: _timeout, envs, name, metadata, image,
            templateId: _templateId, snapshotId,
            sandboxId: optSandboxId, namespace: _namespace, directory: _directory,
            ...providerOptions
          } = options || {};

          // Date.now() alone collides for concurrent creates (burst
          // benchmarks), so a uuid suffix keeps every default unique.
          const spriteName = name || optSandboxId || `sprite-${Date.now()}-${randomUUID().slice(0, 8)}`;

          if (snapshotId) {
            const data = await restoreSnapshot(token, baseUrl, snapshotId, spriteName);
            if (envs && Object.keys(envs).length > 0) data._envs = envs;
            return { instance: withUser(data, user), instanceId: data.name };
          }

          const body: Record<string, any> = {
            name: spriteName,
            url_settings: { auth: 'public' },
            ...providerOptions,
          };
          if (image) body.config = { ...(body.config ?? {}), image_url: image };
          // S2 puts a sprite to sleep 30 s after its last exec or request to
          // its URL: it suspends the sprite, freezing its processes until the
          // next one. A sandbox's background work should keep running, so it
          // sleeps only after the caller's timeout, or 5 minutes. Caller-set
          // config wins; v1 ignores these fields.
          body.config = {
            auto_idle: 'suspend',
            idle_timeout_ms: Math.min(Math.max(Math.round(_timeout ?? S2_DEFAULT_IDLE_MS), S2_MIN_IDLE_MS), S2_MAX_IDLE_MS),
            ...(body.config ?? {}),
          };
          if (envs && Object.keys(envs).length > 0) {
            // v1 reads env_vars; S2 ignores it, and also gets them on every exec.
            body.env_vars = envs;
          }
          if (metadata && typeof metadata === 'object') body.metadata = metadata;

          // Creation is rate-limited per account; a 429 body carries
          // retry_after_seconds, so retry within a bounded window
          // (`rateLimitRetryMs`) instead of surfacing a transient throttle as
          // a create failure.
          const retryMs = config.rateLimitRetryMs ?? CREATE_RATE_LIMIT_WINDOW_MS;
          const res = await fetchWithRateLimit(`${baseUrl}/sprites`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }, 'create', Number.isFinite(retryMs) ? Math.max(0, retryMs) : 0);

          if (!res.ok) {
            const text = await res.text();
            // `status` lets a caller tell a refused create (429: nothing was made) from other failures.
            throw Object.assign(new Error(`Sprites API error (${res.status}): ${text}`), { status: res.status });
          }

          const data = await res.json() as SpritesSandbox;
          data._token = token;
          data._baseUrl = baseUrl;
          if (envs && Object.keys(envs).length > 0) data._envs = envs;

          return { instance: withUser(data, user), instanceId: data.name };
        } catch (error) {
          if (error instanceof Error && error.message.includes('Sprites API error')) throw error;
          throw new Error(`Failed to create Sprites sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getById: async (config: SpritesConfig, sandboxId: string) => {
        const { token, baseUrl } = credentials(config);
        const user = configuredUser(config);
        try {
          const data = await getSprite(token, baseUrl, sandboxId);
          return data ? { instance: withUser(data, user), instanceId: data.name } : null;
        } catch { return null; }
      },

      list: async (config: SpritesConfig) => {
        const { token, baseUrl } = credentials(config);
        const user = configuredUser(config);
        try {
          const all: SpritesSandbox[] = [];
          let continuation: string | undefined;
          do {
            const url = new URL(`${baseUrl}/sprites`);
            url.searchParams.set('max_results', '500');
            if (continuation) url.searchParams.set('continuation_token', continuation);
            const res = await fetch(url.toString(), { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } });
            if (!res.ok) break;
            const data = await res.json() as SpritesSandbox[] | { sprites?: SpritesSandbox[]; data?: SpritesSandbox[]; has_more?: boolean; next_continuation_token?: string };
            if (Array.isArray(data)) { all.push(...data); break; }
            all.push(...(data.sprites ?? data.data ?? []));
            continuation = data.has_more ? data.next_continuation_token : undefined;
          } while (continuation);
          return all
            .filter((sprite) => !String(sprite.name ?? '').startsWith(SNAPSHOT_PREFIX))
            .map((sprite: SpritesSandbox) => { sprite._token = token; sprite._baseUrl = baseUrl; return { instance: withUser(sprite, user), instanceId: sprite.name }; });
        } catch { return []; }
      },

      destroy: async (config: SpritesConfig, sandboxId: string) => {
        const { token, baseUrl } = credentials(config);
        await destroySprite(token, baseUrl, sandboxId);
      },

      runCommand: async (sandbox: SpritesSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        if (!options?.background) return runForeground(sandbox, command, options);
        // The foreground script waits for the command to exit; the shell tier
        // launches it in its own session and returns once it runs.
        const startTime = Date.now();
        const job = await startShellProcess(
          (script, runOptions) => runForeground(sandbox, script, runOptions, 'http'),
          command,
          { cwd: options.cwd, env: options.env },
        );
        return { stdout: job.jobId, stderr: '', exitCode: 0, durationMs: Date.now() - startTime };
      },

      // Both exec APIs stream stdout and stderr separately while the command
      // runs, so callbacks get live, separated output natively.
      streamCommand: async (sandbox: SpritesSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        const callbacks = { onStdout: options.onStdout, onStderr: options.onStderr };
        const script = `${withDeadline(command, options.timeout)}\n`;
        const result = isS2(sandbox) ? await s2WsExec(sandbox, script, options, callbacks) : await execFrames(sandbox, script, options, callbacks);
        if (result.exitCode === null) throw new Error('Sprites exec response did not include an exit status');
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, durationMs: Date.now() - startTime };
      },

      // S2 suspend keeps memory and running processes; any start resumes it.
      pause: async (sandbox: SpritesSandbox): Promise<void> => {
        if (!isS2(sandbox)) throw new Error('Sprites pause needs an S2 organization (memory-preserving suspend)');
        const events = await postNdjson(sandbox._token, spriteUrl(sandbox._baseUrl, sandbox.name, '/suspend'), {}, 'suspend');
        const last = [...events].reverse().find((e) => e?.status);
        if (last && last.status !== 'suspended') {
          // Suspend falls back to a warm stop (memory lost) for some sprites; that isn't a pause.
          throw new Error(`Sprites could not suspend ${sandbox.name} with its memory (${last.reason ?? last.status})`);
        }
      },
      resume: async (sandbox: SpritesSandbox): Promise<void> => {
        await postNdjson(sandbox._token, spriteUrl(sandbox._baseUrl, sandbox.name, '/start'), {}, 'resume');
      },
      pauseCapabilities: spritesPauseCapabilities,

      getInfo: async (sandbox: SpritesSandbox): Promise<InstanceInfo> => {
        const token = sandbox._token;
        const baseUrl = sandbox._baseUrl;
        const name = sandbox.name;
        try {
          const res = await fetch(spriteUrl(baseUrl, name), { method: 'GET', headers: { 'Authorization': `Bearer ${token}` } });
          if (!res.ok) throw new Error(`Sprites API error (${res.status})`);
          const data = await res.json() as Record<string, any>;
          return {
            id: data.id || name, provider: 'sprites',
            status: data.status === 'running' || data.status === 'warm' ? 'running' : 'stopped',
            createdAt: new Date(data.created_at), timeout: 300000,
            metadata: { name: data.name, organization: data.organization, url: data.url, urlSettings: data.url_settings, lastStartedAt: data.last_started_at, lastActiveAt: data.last_active_at, backend: data.backend },
          };
        } catch (error) {
          throw new Error(`Failed to get Sprites info: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getUrl: async (sandbox: SpritesSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        if (sandbox.url) {
          const protocol = options.protocol || 'https';
          return `${protocol}://${sandbox.url.replace(/^https?:\/\//, '')}`;
        }
        const res = await fetch(spriteUrl(sandbox._baseUrl, sandbox.name), { method: 'GET', headers: { 'Authorization': `Bearer ${sandbox._token}` } });
        if (!res.ok) throw new Error(`Failed to get Sprites URL: API error (${res.status})`);
        const data = await res.json() as Record<string, any>;
        const protocol = options.protocol || 'https';
        return `${protocol}://${(data.url || '').replace(/^https?:\/\//, '')}`;
      },

      // S2's file API is write-only and writes as root; file bodies, listings and removes go over exec there.
      filesystem: {
        readFile: async (sandbox: SpritesSandbox, filePath: string): Promise<string> => {
          if (isS2(sandbox)) return s2ReadFile(sandbox, filePath);
          const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/read'));
          url.searchParams.set('path', filePath); url.searchParams.set('workingDir', '/');
          const res = await fetch(url.toString(), { method: 'GET', headers: { 'Authorization': `Bearer ${sandbox._token}` } });
          if (!res.ok) throw new Error(`Failed to read file: API error (${res.status})`);
          return res.text();
        },
        writeFile: async (sandbox: SpritesSandbox, filePath: string, content: string): Promise<void> => {
          if (isS2(sandbox)) return s2WriteFile(sandbox, filePath, content);
          const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/write'));
          url.searchParams.set('path', filePath); url.searchParams.set('workingDir', '/'); url.searchParams.set('mkdir', 'true');
          const res = await fetch(url.toString(), { method: 'PUT', headers: { 'Authorization': `Bearer ${sandbox._token}`, 'Content-Type': 'application/octet-stream' }, body: content });
          if (!res.ok) throw new Error(`Failed to write file: API error (${res.status})`);
        },
        mkdir: async (sandbox: SpritesSandbox, dirPath: string): Promise<void> => {
          if (isS2(sandbox)) return shellFs(sandbox).mkdir(dirPath);
          const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/write'));
          url.searchParams.set('path', `${dirPath}/.keep`); url.searchParams.set('workingDir', '/'); url.searchParams.set('mkdir', 'true');
          const res = await fetch(url.toString(), { method: 'PUT', headers: { 'Authorization': `Bearer ${sandbox._token}`, 'Content-Type': 'application/octet-stream' }, body: '' });
          if (!res.ok) throw new Error(`Failed to create directory: API error (${res.status})`);
        },
        readdir: async (sandbox: SpritesSandbox, dirPath: string): Promise<FileEntry[]> => {
          if (isS2(sandbox)) return shellFs(sandbox).readdir(dirPath);
          const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/list'));
          url.searchParams.set('path', dirPath); url.searchParams.set('workingDir', '/');
          const res = await fetch(url.toString(), { method: 'GET', headers: { 'Authorization': `Bearer ${sandbox._token}` } });
          if (!res.ok) throw new Error(`Failed to list directory: API error (${res.status})`);
          const data = await res.json() as { entries: any[]; count: number };
          return (data.entries || []).map((entry: any) => ({ name: entry.name, type: entry.isDir || entry.type === 'directory' ? 'directory' as const : 'file' as const, size: entry.size || 0, modified: new Date(entry.modified || entry.modTime || Date.now()) }));
        },
        exists: async (sandbox: SpritesSandbox, filePath: string): Promise<boolean> => {
          if (isS2(sandbox)) return shellFs(sandbox).exists(filePath);
          const fileUrl = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/read'));
          fileUrl.searchParams.set('path', filePath); fileUrl.searchParams.set('workingDir', '/');
          const fileRes = await fetch(fileUrl.toString(), { method: 'GET', headers: { 'Authorization': `Bearer ${sandbox._token}` } });
          if (fileRes.ok) return true;
          const dirUrl = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/list'));
          dirUrl.searchParams.set('path', filePath); dirUrl.searchParams.set('workingDir', '/');
          const dirRes = await fetch(dirUrl.toString(), { method: 'GET', headers: { 'Authorization': `Bearer ${sandbox._token}` } });
          return dirRes.ok;
        },
        remove: async (sandbox: SpritesSandbox, filePath: string): Promise<void> => {
          if (isS2(sandbox)) return shellFs(sandbox).remove(filePath);
          const url = new URL(spriteUrl(sandbox._baseUrl, sandbox.name, '/fs/delete'));
          url.searchParams.set('path', filePath); url.searchParams.set('workingDir', '/');
          const res = await fetch(url.toString(), { method: 'DELETE', headers: { 'Authorization': `Bearer ${sandbox._token}` } });
          if (!res.ok) throw new Error(`Failed to delete file: API error (${res.status})`);
        }
      },

      getInstance: (sandbox: SpritesSandbox): SpritesSandbox => sandbox,
    },

    // S2 only: checkpoint the source (live, disk and services, no memory),
    // then fork it into a holder sprite that restores fork from.
    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: false,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'eventual',
        excludes: ['/dev/shm'],
      },

      create: async (config: SpritesConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<SpritesSnapshot> => {
        const { token, baseUrl } = credentials(config);
        requireToken(token);
        const source = await getSprite(token, baseUrl, instanceId);
        if (!source) throw new Error(`Sprites snapshot: sprite ${instanceId} not found`);
        if (!isS2(source)) throw new Error('Sprites snapshots need an S2 organization (checkpoint + fork)');

        const checkpointId = await checkpoint(token, baseUrl, instanceId, options?.name ? `computesdk ${options.name}` : 'computesdk snapshot');
        const holder = `${SNAPSHOT_PREFIX}${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
        const preparing = prepareHolder(token, baseUrl, instanceId, checkpointId, holder);
        pendingSnapshots.set(holder, preparing);
        preparing.catch(() => undefined);
        return {
          id: holder,
          provider: 'sprites',
          createdAt: new Date(),
          metadata: { name: options?.name, sourceInstanceId: instanceId, sourceCheckpointId: checkpointId, ...options?.metadata },
        };
      },

      waitUntilReady: async (config: SpritesConfig, snapshotId: string, options?: { timeoutMs?: number }): Promise<void> => {
        const { token, baseUrl } = credentials(config);
        await waitForHolder(token, baseUrl, snapshotId, options?.timeoutMs ?? SNAPSHOT_READY_TIMEOUT_MS);
      },

      list: async (config: SpritesConfig, _options?: ListSnapshotsOptions): Promise<SpritesSnapshot[]> => {
        const { token, baseUrl } = credentials(config);
        const url = new URL(`${baseUrl}/sprites`);
        url.searchParams.set('max_results', '500');
        url.searchParams.set('prefix', SNAPSHOT_PREFIX);
        const res = await fetch(url.toString(), { headers: { 'Authorization': `Bearer ${token}` } });
        if (!res.ok) throw new Error(`Sprites snapshot list failed (${res.status})`);
        const data = await res.json() as { sprites?: SpritesSandbox[]; data?: SpritesSandbox[] } | SpritesSandbox[];
        const all = Array.isArray(data) ? data : (data.sprites ?? data.data ?? []);
        return all
          .filter((sprite) => String(sprite.name ?? '').startsWith(SNAPSHOT_PREFIX))
          .map((sprite) => ({ id: sprite.name, provider: 'sprites' as const, createdAt: new Date(sprite.created_at ?? Date.now()), metadata: {} }));
      },

      delete: async (config: SpritesConfig, snapshotId: string): Promise<void> => {
        const { token, baseUrl } = credentials(config);
        await pendingSnapshots.get(snapshotId)?.catch(() => undefined);
        pendingSnapshots.delete(snapshotId);
        holderCheckpoints.delete(snapshotId);
        const res = await fetch(spriteUrl(baseUrl, snapshotId), { method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` } });
        if (!res.ok && res.status !== 404) throw new Error(`Sprites snapshot delete failed (${res.status}): ${await res.text()}`);
      },
    },
  }
});
