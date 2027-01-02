/**
 * BoxLite Provider - REST adapter
 *
 * Talks to the BoxLite Box API v1 (https://github.com/boxlite-ai/boxlite) with
 * `fetch` — no SDK dependency. BoxLite boxes are hardware-isolated micro-VMs.
 * A created box answers immediately in `configured` state and boots lazily on
 * the first exec, so create returns fast and the first runCommand pays the
 * boot. Commands run through the API's synchronous exec (`sync: true`): one
 * HTTP request that waits for exit and returns bounded stdout/stderr, with a
 * status-polling fallback for servers that predate sync exec.
 */

import { defineProvider, escapeShellArg, isUnifiedVolumeMounts, resolveVolumeRef, withVolumeSettle } from '@computesdk/provider';

import { preconnect, requestHttp2 } from './http2';

import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '@computesdk/provider';

import { boxliteLifetime, boxliteCommandLimit, boxliteMetadata, boxliteSizes, boxlitePauseCapabilities } from './metadata';
import type { BoxLiteConfig } from './metadata';
export { boxliteMetadata };
export type { BoxLiteConfig };

/** A box as the BoxLite API returns it. */
export interface BoxLiteBox {
  box_id: string;
  name?: string | null;
  status: string;
  created_at: string;
  updated_at?: string;
  image?: string;
  cpus?: number;
  memory_mib?: number;
  [key: string]: unknown;
}

/** Sync exec reply (POST /exec with sync: true → 200). */
interface BoxLiteSyncExec {
  exit_code: number;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  error_message?: string;
}

/** Async exec reply (POST /exec → 201) and its status resource. */
interface BoxLiteExecution {
  execution_id: string;
  status?: 'running' | 'completed' | 'killed' | 'timed_out';
  exit_code?: number | null;
}

/** A box handle: the API's box plus the auth needed to act on it. */
export interface BoxLiteSandbox {
  id: string;
  data: BoxLiteBox;
  apiKey: string;
  baseUrl: string;
  /** Routing-slot prefix discovered from GET /v1/me ('' when the deployment has none). */
  prefix: string;
  /** Default command timeout in milliseconds. */
  timeoutMs: number;
  /** Log label threading this box's lifecycle (create → exec → pause/stop). */
  traceId: string;
}

const DEFAULT_BASE_URL = 'https://api.boxlite.ai';
// v0.1.0, pinned by digest (the multi-arch OCI index digest, so each runner
// architecture still resolves its own platform manifest).
const DEFAULT_IMAGE =
  'ghcr.io/boxlite-ai/boxlite-agent-node@sha256:ce1a08fae99992a985507ca7f8407aea02129c5b75374aa0c7458ce58866b30d';
const DEFAULT_CPUS = 1;
const DEFAULT_MEMORY_MIB = 512;
const DEFAULT_TIMEOUT_MS = 30_000;
/** BoxLite sync-exec bounds: timeout 0.1-300 s, output capture up to 10 MiB per stream. */
const MAX_EXEC_TIMEOUT_S = 300;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
/**
 * Raw bytes per writeFile chunk (base64-inflated 4/3 into the `sh -c` command
 * string). 64 KiB raw -> ~85.3 KiB base64, well below Linux's 128 KiB
 * MAX_ARG_STRLEN on 4 KiB-page guests.
 */
const WRITE_CHUNK_BYTES = 64 * 1024;
/** Statuses the API reports for a box whose VM is not up right now. */
const STOPPED_STATUSES = new Set(['stopping', 'stopped', 'paused']);
const ERROR_STATUSES = new Set(['failed', 'unknown']);

// Test detection for pool warming only: vitest runs must not open connections
// at import or instance construction. Transport selection does NOT consult
// this — tests that mock the API stub globalThis.fetch, which the
// NATIVE_FETCH !== globalThis.fetch check in shouldUseHttp2 catches, so
// real-API suites keep the HTTP/2 path. NODE_ENV is deliberately not
// consulted — customers run their own suites with NODE_ENV=test against the
// real API and must keep the HTTP/2 path.
const IN_TEST = typeof process === 'undefined' || process.env?.VITEST != null;

/** Global preconnect opt-out: BOXLITE_PRECONNECT=0 disables import-time and
 * per-instance pool warming regardless of config. */
const PRECONNECT_DISABLED = typeof process !== 'undefined' && process.env?.BOXLITE_PRECONNECT === '0';


// Transport: shared HTTP/2 session pool over node:http2 (same pattern as the
// kedge provider's transport). Sessions carry concurrent streams, so a small
// pool absorbs a 100-create burst — the undici h2 path serialises non-idempotent
// requests to one in-flight POST per session and, when connections < burst
// concurrency, drops server responses and hangs callers until its 300s headers
// timeout (undici@7.30.5, reproduced in isolation). Fallbacks to globalThis.fetch
// (HTTP/1.1): no node:http2, non-HTTPS base URL, proxy env, or a
// fetch stub installed after import (test runs).
const NATIVE_FETCH = globalThis.fetch;
type Http2 = typeof import('node:http2');
const h2: Http2 | undefined = typeof process !== 'undefined' && process.versions?.node
  ? (process.getBuiltinModule?.('node:http2') as Http2 | undefined)
  : undefined;

function shouldUseHttp2(url: string): boolean {
  if (!h2 || !url.startsWith('https://') || NATIVE_FETCH !== globalThis.fetch) return false;
  // Leave proxy routing to fetch.
  const env = process.env;
  return !(env?.https_proxy || env?.HTTPS_PROXY || env?.http_proxy || env?.HTTP_PROXY || env?.all_proxy || env?.ALL_PROXY);
}

function preconnectOrigin(url: string): void {
  if (!h2 || !shouldUseHttp2(url)) return;
  try {
    const u = new URL(url);
    if (u.username || u.password || u.search || u.hash) return;
    // preconnect() dedupes on the live pool and re-warms once every session
    // has idled out, so this stays callable on every instance construction.
    preconnect(h2, u.origin);
  } catch {
    // Configuration and connection errors belong to the first real request.
  }
}
if (!IN_TEST && !PRECONNECT_DISABLED && typeof NATIVE_FETCH === 'function' &&
    typeof process !== 'undefined' && process.env?.BOXLITE_API_KEY) {
  preconnectOrigin((process.env?.BOXLITE_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''));
}

interface HttpResponse {
  status: number;
  statusText: string;
  ok: boolean;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}

async function doFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<HttpResponse> {
  if (!shouldUseHttp2(url)) {
    return globalThis.fetch(url, init as RequestInit) as unknown as Promise<HttpResponse>;
  }
  const u = new URL(url);
  const res = await requestHttp2(h2!, u.origin, u.pathname + u.search, init.method ?? 'GET', init.headers ?? {}, init.body);
  if (res) {
    const raw = res;
    return {
      status: raw.status,
      statusText: raw.statusText,
      ok: raw.ok,
      text: async () => raw.text,
      headers: raw.headers,
    };
  }
  // Origin negotiated away from h2 — fall through to fetch for this request.
  return globalThis.fetch(url, init as RequestInit) as unknown as Promise<HttpResponse>;
}


interface BoxLiteAuth {
  apiKey: string;
  baseUrl: string;
  /** Log label reused across requests of one logical unit (a box lifecycle, one API call). */
  traceId?: string;
}

interface ResolvedConfig extends BoxLiteAuth {
  cpus: number;
  memoryMib: number;
  image: string;
  timeoutMs: number;
}

// The routing-slot prefix is per credential and stable; remember it per process.
// Values are in-flight promises so concurrent cold-cache callers share one
// discovery request instead of stampeding GET /v1/me. Failed flights are
// evicted so the next caller retries discovery.
const prefixCache = new Map<string, Promise<string>>();

export function resolveConfig(config: BoxLiteConfig): ResolvedConfig {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.BOXLITE_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      'Missing BoxLite API key. Provide \'apiKey\' in config or set BOXLITE_API_KEY environment variable. ' +
        'Create one in the BoxLite dashboard.',
    );
  }
  const baseUrl = (config.baseUrl || env?.BOXLITE_API_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  // Warms the shared h2 session pool for a (possibly custom) base URL; the
  // import-time preconnect already covered the default deployment. Config
  // preconnect:false (or BOXLITE_PRECONNECT=0) skips the warmup.
  if (!IN_TEST && !PRECONNECT_DISABLED && (config.preconnect ?? true)) preconnectOrigin(baseUrl);
  return {
    apiKey,
    baseUrl,
    // One log label per API call; toSandbox carries it onto the sandbox so all
    // subsequent box operations (exec/pause/stop) share it in the trace log.
    traceId: randomHex(32),
    cpus: config.cpus ?? DEFAULT_CPUS,
    memoryMib: Math.max(128, Math.round(config.memoryMib ?? DEFAULT_MEMORY_MIB)),
    image: config.image ?? DEFAULT_IMAGE,
    timeoutMs: config.timeout ?? DEFAULT_TIMEOUT_MS,
  };
}

/**
 * Box-scoped paths live under /v1/{prefix}/boxes when the deployment uses a
 * routing slot (discovered from Principal.path_prefix in GET /v1/me) and
 * /v1/boxes when it does not. The prefix is interpolated verbatim, including
 * any internal slashes (multi-segment values are supported).
 */
async function resolvePrefix(auth: BoxLiteAuth): Promise<string> {
  const cacheKey = `${auth.baseUrl}|${auth.apiKey}`;
  const cached = prefixCache.get(cacheKey);
  if (cached) return cached;

  const flight = (async () => {
    const traceId = randomHex(32);
    const spanId = randomHex(16);
    const started = Date.now();
    const res = await doFetch(`${auth.baseUrl}/v1/me`, {
      headers: {
        Authorization: `Bearer ${auth.apiKey}`,
        'User-Agent': 'computesdk-boxlite',
      },
    });
    const text = await res.text();
    emitTraceLog({
      trace_id: traceId, span_id: spanId, cloud_trace_id: cloudTraceId(res.headers),
      method: 'GET', path: '/v1/me', status: res.status, dur_ms: Date.now() - started,
    });
    if (!res.ok) {
      throw new Error(`BoxLite API error (${res.status}) on GET /v1/me: ${errorMessage(text, res.statusText)}`);
    }
    let prefix = '';
    try {
      const me = JSON.parse(text) as { path_prefix?: string | null };
      prefix = (me.path_prefix || '').replace(/^\/+|\/+$/g, '');
    } catch {
      prefix = '';
    }
    return prefix;
  })();
  prefixCache.set(cacheKey, flight);
  try {
    return await flight;
  } catch (err) {
    // Evict only our own failed flight: a later caller may already have
    // installed a new one, and blindly deleting would discard it.
    if (prefixCache.get(cacheKey) === flight) prefixCache.delete(cacheKey);
    throw err;
  }
}

/**
 * Poll a box's status until `matched` holds (or the box 404s, or `capMs`
 * elapses). Per-iteration probe errors (transient 5xx, timeouts) are treated
 * as "keep waiting" — a flaky status read must never fail the main operation,
 * which then surfaces its own error if the state genuinely never settles.
 */
async function pollBoxStatus(
  auth: BoxLiteAuth,
  root: string,
  id: string,
  matched: (st: string | undefined, box: BoxLiteBox | null) => boolean,
  capMs: number,
): Promise<{ st: string | undefined; box: BoxLiteBox | null }> {
  const deadline = Date.now() + capMs;
  for (;;) {
    let box: BoxLiteBox | null = null;
    let probeFailed = false;
    try {
      box = await request<BoxLiteBox>(auth, 'GET', boxPath(root, id));
    } catch {
      // Transient probe error — keep polling until the deadline. Only a real
      // 404 (null without an error) means the box is gone and the wait ends.
      probeFailed = true;
    }
    const st = (box as { status?: string } | null)?.status;
    if (matched(st, box) || (!box && !probeFailed) || Date.now() >= deadline) return { st, box };
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function boxesRoot(auth: BoxLiteAuth): Promise<string> {
  const prefix = await resolvePrefix(auth);
  return `/v1${prefix ? `/${prefix}` : ''}/boxes`;
}

async function volumesRoot(auth: BoxLiteAuth): Promise<string> {
  const prefix = await resolvePrefix(auth);
  return `/v1${prefix ? `/${prefix}` : ''}/volumes`;
}

function boxPath(root: string, boxId: string, sub = ''): string {
  return `${root}/${encodeURIComponent(boxId)}${sub}`;
}

// Observability: each response's x-cloud-trace-context (LB/Cloud-Trace layer
// trace id — the same id Cloud Run request logs carry) is captured into
// structured stderr log lines, off by default — set BOXLITE_TRACE_LOG=1 to
// enable. trace_id/span_id in the log lines are client-side labels for local
// ordering.
const TRACE_HEX = '0123456789abcdef';

function randomHex(len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) out += TRACE_HEX[(Math.random() * 16) | 0];
  return out;
}

function emitTraceLog(entry: Record<string, unknown>): void {
  if (typeof process === 'undefined' || process.env?.BOXLITE_TRACE_LOG !== '1') return;
  try {
    process.stderr?.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: 'trace', ...entry })}\n`,
    );
  } catch {
    // Logging must never break a benchmark request.
  }
}

function cloudTraceId(headers: { get(name: string): string | null }): string | undefined {
  const raw = headers.get('x-cloud-trace-context');
  if (!raw) return undefined;
  return raw.split(';')[0].split('/')[0] || undefined;
}

function errorMessage(text: string, fallback: string): string {
  const trimmed = text.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = JSON.parse(trimmed) as { message?: string; error?: string };
    return parsed.message || parsed.error || trimmed;
  } catch {
    return trimmed;
  }
}

/** One API call. A 404 comes back as null (missing box / execution); other errors throw. */
async function request<T>(
  auth: BoxLiteAuth,
  method: string,
  path: string,
  body?: unknown,
  query = '',
): Promise<T | null> {
  const traceId = auth.traceId ?? randomHex(32);
  const spanId = randomHex(16);
  const started = Date.now();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.apiKey}`,
    'User-Agent': 'computesdk-boxlite',
  };
  let payload: string | undefined;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  let res: HttpResponse;
  try {
    res = await doFetch(`${auth.baseUrl}${path}${query}`, { method, headers, body: payload });
  } catch (e) {
    emitTraceLog({
      trace_id: traceId, span_id: spanId, method, path, query: query || undefined,
      status: 'network_error', dur_ms: Date.now() - started,
      box_id: (auth as { id?: string }).id, error: e instanceof Error ? e.message : String(e),
    });
    throw e;
  }
  const text = await res.text();
  emitTraceLog({
    trace_id: traceId, span_id: spanId, cloud_trace_id: cloudTraceId(res.headers),
    method, path, query: query || undefined, status: res.status, dur_ms: Date.now() - started,
    box_id: (auth as { id?: string }).id,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`BoxLite API error (${res.status}) on ${method} ${path}: ${errorMessage(text, res.statusText)}`);
  }
  return (text ? JSON.parse(text) : null) as T | null;
}

/** POST /exec keeping the 200 (sync reply) vs 201 (async reply) distinction. */
async function execRequest(
  sandbox: BoxLiteSandbox,
  body: Record<string, unknown>,
): Promise<{ status: number; sync: BoxLiteSyncExec | null; async: BoxLiteExecution | null; message?: string }> {
  const root = await boxesRoot(sandbox);
  const spanId = randomHex(16);
  const started = Date.now();
  const res = await doFetch(`${sandbox.baseUrl}${boxPath(root, sandbox.id, '/exec')}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sandbox.apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'computesdk-boxlite',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  emitTraceLog({
    trace_id: sandbox.traceId, span_id: spanId, cloud_trace_id: cloudTraceId(res.headers),
    method: 'POST', path: boxPath(root, sandbox.id, '/exec'), status: res.status,
    dur_ms: Date.now() - started, box_id: sandbox.id,
  });
  if (res.status === 404) throw new Error(`BoxLite box ${sandbox.id} not found`);
  if (!res.ok) {
    return { status: res.status, sync: null, async: null, message: errorMessage(text, res.statusText) };
  }
  const parsed = text ? (JSON.parse(text) as BoxLiteSyncExec & BoxLiteExecution) : null;
  if (res.status === 201) {
    return { status: 201, sync: null, async: parsed ? { execution_id: parsed.execution_id } : null };
  }
  return {
    status: 200,
    sync: parsed
      ? {
          exit_code: parsed.exit_code,
          stdout: parsed.stdout ?? '',
          stderr: parsed.stderr ?? '',
          stdout_truncated: parsed.stdout_truncated ?? false,
          stderr_truncated: parsed.stderr_truncated ?? false,
          error_message: parsed.error_message,
        }
      : null,
    async: null,
  };
}

/** Fallback for servers without sync exec: poll the execution to a terminal status. */
async function pollExecution(
  sandbox: BoxLiteSandbox,
  executionId: string,
  timeoutMs: number,
): Promise<{ exitCode: number; timedOut: boolean }> {
  const root = await boxesRoot(sandbox);
  const path = boxPath(root, sandbox.id, `/executions/${encodeURIComponent(executionId)}`);
  const deadline = Date.now() + timeoutMs + 5_000;
  while (Date.now() < deadline) {
    const execution = await request<BoxLiteExecution>(sandbox, 'GET', path);
    if (!execution) throw new Error(`BoxLite execution ${executionId} not found`);
    if (execution.status === 'completed' || execution.status === 'killed' || execution.status === 'timed_out') {
      return { exitCode: execution.exit_code ?? (execution.status === 'completed' ? 0 : 137), timedOut: execution.status === 'timed_out' };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { exitCode: 124, timedOut: true };
}

/** Sync-exec timeout in seconds, clamped to the API's 0.1-300 s window. */
function timeoutSeconds(ms: number): number {
  return Math.min(MAX_EXEC_TIMEOUT_S, Math.max(0.1, ms / 1000));
}

function toSandbox(auth: ResolvedConfig & { prefix: string }, data: BoxLiteBox): BoxLiteSandbox {
  return { id: data.box_id, data, apiKey: auth.apiKey, baseUrl: auth.baseUrl, prefix: auth.prefix, timeoutMs: auth.timeoutMs, traceId: auth.traceId ?? randomHex(32) };
}

export function instanceStatus(status: string): InstanceInfo['status'] {
  if (STOPPED_STATUSES.has(status)) return 'stopped';
  if (ERROR_STATUSES.has(status)) return 'error';
  return 'running';
}

/** Maps ComputeSDK's create options onto the body of POST /boxes. */
export function createBody(config: ResolvedConfig, options: CreateInstanceOptions = {}): Record<string, unknown> {
  const native = options as CreateInstanceOptions & { cpus?: number; memory_mib?: number };
  const body: Record<string, unknown> = {};
  const image = options.image ?? options.templateId ?? (options.runtime === 'python' ? 'python:3.11-slim' : config.image);
  body.image = image;
  const cpus = native.cpus ?? options.vcpus ?? options.cpu ?? config.cpus;
  body.cpus = Math.min(16, Math.max(0.125, cpus));
  const memory = native.memory_mib ?? options.memoryMiB ?? options.memMiB ?? options.memory ?? config.memoryMib;
  body.memory_mib = Math.max(128, Math.round(memory));
  // Unified volume mounts → BoxLite's typed mounts. The REST server treats a
  // bind source as its own filesystem, so only `type=volume` mounts cross the
  // wire; legacy `volumes` bodies are never emitted alongside typed mounts.
  const unifiedMounts = options.volumes !== undefined && isUnifiedVolumeMounts(options.volumes) ? options.volumes : undefined;
  if (unifiedMounts) {
    body.mounts = unifiedMounts.map((m: any) => {
      const mount: Record<string, unknown> = {
        type: 'volume',
        source: resolveVolumeRef(m.volume).name ?? resolveVolumeRef(m.volume).id,
        target: m.mountPath,
      };
      // BoxLite MountSpec.read_only, gated server-side by
      // volume_read_only_enabled; sending it only when requested keeps
      // servers without the capability untouched.
      if (m.readOnly === true) mount.read_only = true;
      return mount;
    });
  }
  if (options.envs && Object.keys(options.envs).length > 0) body.env = options.envs;
  if (options.name) body.name = options.name;
  // BoxLite auto-stops idle boxes after 900 s by default and auto-resumes them
  // on the next access; keepAwake disables the stop instead.
  if (options.keepAwake === true) body.auto_stop = 0;
  return body;
}

// A leading dash would be read as an option by rm, mkdir and test.
function shellPath(path: string): string {
  return `"${escapeShellArg(path.startsWith('-') ? `./${path}` : path)}"`;
}

async function mustSucceed(
  sandbox: BoxLiteSandbox,
  command: string,
  what: string,
  opts?: { failOnTruncate?: boolean; failOnFallback?: boolean },
): Promise<CommandResult> {
  const result = await runShellCommand(sandbox, command, undefined, opts);
  if (result.exitCode !== 0) throw new Error(`Failed to ${what}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  return result;
}

/** Low-level synchronous shell command: raw result with observability flags. */
interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** True when the server started an async execution instead (sync exec unsupported): exit code is real, output is not captured. */
  viaFallback: boolean;
}

async function runShellCommandRaw(
  sandbox: BoxLiteSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<ShellResult> {
  const start = Date.now();
  const timeoutMs = options?.timeout ?? sandbox.timeoutMs;
  const body: Record<string, unknown> = {
    // BoxLite takes a program plus argv, while ComputeSDK's runCommand passes a
    // shell command line — run it under `sh -c` (busybox-safe on alpine images).
    command: 'sh',
    args: ['-c', command],
    sync: true,
    timeout_seconds: timeoutSeconds(timeoutMs),
    max_output_bytes: MAX_OUTPUT_BYTES,
  };
  if (options?.cwd) body.working_dir = options.cwd;
  if (options?.env && Object.keys(options.env).length > 0) body.env = options.env;

  const reply = await execRequest(sandbox, body);

  if (reply.status === 408) {
    return { stdout: '', stderr: reply.message || `command timed out after ${timeoutMs} ms`, exitCode: 124, durationMs: Date.now() - start, stdoutTruncated: false, stderrTruncated: false, viaFallback: false };
  }
  if (!reply.sync) {
    // Server without sync exec: 201 + execution_id — the command still runs
    // and the exit code is recoverable by polling, but output is not captured.
    if (reply.async?.execution_id) {
      const polled = await pollExecution(sandbox, reply.async.execution_id, timeoutMs);
      return {
        stdout: '',
        stderr: polled.timedOut ? `command timed out after ${timeoutMs} ms` : 'executed via async fallback; output capture unavailable',
        exitCode: polled.exitCode,
        durationMs: Date.now() - start,
        stdoutTruncated: false,
        stderrTruncated: false,
        viaFallback: true,
      };
    }
    return { stdout: '', stderr: reply.message || 'BoxLite exec returned no result', exitCode: 1, durationMs: Date.now() - start, stdoutTruncated: false, stderrTruncated: false, viaFallback: false };
  }

  const sync = reply.sync;
  return {
    stdout: sync.stdout,
    stderr: sync.stderr,
    exitCode: sync.exit_code,
    durationMs: Date.now() - start,
    stdoutTruncated: sync.stdout_truncated,
    stderrTruncated: sync.stderr_truncated,
    viaFallback: false,
  };
}

/** One synchronous shell command on the box. */
async function runShellCommand(
  sandbox: BoxLiteSandbox,
  command: string,
  options?: RunCommandOptions,
  { failOnTruncate = false, failOnFallback = false }: { failOnTruncate?: boolean; failOnFallback?: boolean } = {},
): Promise<CommandResult> {
  const raw = await runShellCommandRaw(sandbox, command, options);
  const truncated = raw.stdoutTruncated || raw.stderrTruncated;
  if (truncated && failOnTruncate) {
    // The capture limit applies to the base64-encoded stream, so a truncated
    // decode is corrupt data — only the filesystem readers fail hard here.
    throw new Error(
      `BoxLite captured only the first ${MAX_OUTPUT_BYTES} bytes of the encoded stream (base64 inflates data 4/3, so this covers ~7.5 MiB of raw file). Split the read into chunks.`,
    );
  }
  if (raw.viaFallback && failOnFallback) {
    throw new Error('This BoxLite deployment does not honor sync exec, so command output is not captured and this read cannot be served.');
  }
  let stderr = raw.stderr;
  if (truncated) {
    // runCommand keeps the real exit code and reports the dropped tail in stderr.
    const streams = [raw.stdoutTruncated && 'stdout', raw.stderrTruncated && 'stderr'].filter(Boolean).join(' and ');
    stderr += `${stderr ? '\n' : ''}[boxlite] ${streams} truncated at the ${MAX_OUTPUT_BYTES} byte per-stream capture limit.`;
  }
  return { stdout: raw.stdout, stderr, exitCode: raw.exitCode, durationMs: raw.durationMs };
}

/**
 * Create a BoxLite provider instance using the factory pattern.
 */
export const boxlite = defineProvider<BoxLiteSandbox, BoxLiteConfig>({
  name: 'boxlite',
  // BoxLite sizes boxes freely (0.125-16 vCPUs, >=128 MiB), so every standard
  // size class maps directly onto the create body. 3xl needs 32 vCPUs, above
  // the API's 16-vCPU cap.
  sizes: boxliteSizes,
  methods: {
    instances: {
      create: async (config: BoxLiteConfig, options?: CreateInstanceOptions) => {
        const resolved = resolveConfig(config);
        const prefix = await resolvePrefix(resolved);
        const root = `/v1${prefix ? `/${prefix}` : ''}/boxes`;
        const data = await request<BoxLiteBox>(resolved, 'POST', root, createBody(resolved, options));
        if (!data) throw new Error('BoxLite API returned no box on create');
        return { instance: toSandbox({ ...resolved, prefix }, data), instanceId: data.box_id };
      },

      getById: async (config: BoxLiteConfig, instanceId: string) => {
        const resolved = resolveConfig(config);
        const prefix = await resolvePrefix(resolved);
        const root = `/v1${prefix ? `/${prefix}` : ''}/boxes`;
        const data = await request<BoxLiteBox>(resolved, 'GET', boxPath(root, instanceId));
        return data ? { instance: toSandbox({ ...resolved, prefix }, data), instanceId: data.box_id } : null;
      },

      list: async (config: BoxLiteConfig) => {
        const resolved = resolveConfig(config);
        const prefix = await resolvePrefix(resolved);
        const root = `/v1${prefix ? `/${prefix}` : ''}/boxes`;
        const boxes: BoxLiteBox[] = [];
        let pageToken: string | null = null;
        do {
          const query: string = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : '';
          const page: { boxes: BoxLiteBox[]; next_page_token?: string | null } | null = await request<{
            boxes: BoxLiteBox[];
            next_page_token?: string | null;
          }>(resolved, 'GET', root, undefined, query);
          boxes.push(...(page?.boxes ?? []));
          pageToken = page?.next_page_token || null;
        } while (pageToken);
        return boxes.map((data) => ({ instance: toSandbox({ ...resolved, prefix }, data), instanceId: data.box_id }));
      },

      destroy: async (config: BoxLiteConfig, instanceId: string) => {
        const resolved = resolveConfig(config);
        const prefix = await resolvePrefix(resolved);
        const root = `/v1${prefix ? `/${prefix}` : ''}/boxes`;
        // force=true: benchmarks and agents destroy boxes right after exec,
        // while the VM is still up. A 404 (already gone) is success.
        await request(resolved, 'DELETE', boxPath(root, instanceId), undefined, '?force=true');
      },

      runCommand: async (sandbox: BoxLiteSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        let cmd = command;
        if (options?.background) {
          cmd = `nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 &`;
        }
        return runShellCommand(sandbox, cmd, options);
      },

      getInfo: async (sandbox: BoxLiteSandbox): Promise<InstanceInfo> => {
        const root = await boxesRoot(sandbox);
        const data = await request<BoxLiteBox>(sandbox, 'GET', boxPath(root, sandbox.id));
        const current = data ?? sandbox.data;
        return {
          id: sandbox.id,
          provider: 'boxlite',
          status: data ? instanceStatus(current.status) : 'stopped',
          createdAt: current.created_at ? new Date(current.created_at) : new Date(),
          // BoxLite sets no lifetime, so there is none to report.
          timeout: 0,
          metadata: {
            boxliteStatus: current.status,
            image: current.image,
            cpus: current.cpus,
            memoryMiB: current.memory_mib,
            name: current.name ?? undefined,
          },
        };
      },

      getUrl: async (_sandbox: BoxLiteSandbox, options: { port: number }): Promise<string> => {
        throw new Error(`BoxLite does not expose preview URLs through the REST API (port ${options.port} requested). Use the box network tunnel endpoint directly.`);
      },

      // pause/resume map to BoxLite's stop/start: the VM is torn down and the
      // disk (plus auto_resume) brings it back on the next access. Memory does
      // not survive; a paused box also restarts lazily on its next exec.
      pause: async (sandbox: BoxLiteSandbox): Promise<void> => {
        const root = await boxesRoot(sandbox);
        // A freshly created box is still provisioning and /stop answers 409
        // ("Box is not started") until first boot lands; wait for running.
        // Already-settled states end the wait at the first probe: a stopped
        // or idle box is already paused, and failed/unknown surfaces through
        // the /stop call's own API error instead of spinning.
        const ready = await pollBoxStatus(
          sandbox,
          root,
          sandbox.id,
          (st) => st === 'running' || st === 'started' || st === 'stopped' || st === 'idle' || ERROR_STATUSES.has(st ?? ''),
          60_000,
        );
        if (!ready.box) throw new Error(`BoxLite box ${sandbox.id} not found`);
        if (ready.st === 'stopped' || ready.st === 'idle') return;
        const data = await request<BoxLiteBox>(sandbox, 'POST', boxPath(root, sandbox.id, '/stop'));
        if (!data) throw new Error(`BoxLite box ${sandbox.id} not found`);
        // The stop is asynchronous: /start on a still-stopping box answers 409
        // "Box is not started". Settle to stopped before pause returns so the
        // caller's resume lands on a stopped box and pauseMs reflects real time.
        await pollBoxStatus(sandbox, root, sandbox.id, (st) => st === 'stopped' || st === 'idle', 30_000);
      },
      resume: async (sandbox: BoxLiteSandbox): Promise<void> => {
        const root = await boxesRoot(sandbox);
        const data = await request<BoxLiteBox>(sandbox, 'POST', boxPath(root, sandbox.id, '/start'));
        if (!data) throw new Error(`BoxLite box ${sandbox.id} not found`);
        // /start is asynchronous; wait until the box is actually running so the
        // caller's resume time reflects time-to-usable, not time-to-accepted.
        await pollBoxStatus(sandbox, root, sandbox.id, (st) => st === 'running' || st === 'started', 60_000);
      },
      pauseCapabilities: boxlitePauseCapabilities,
      lifetime: boxliteLifetime,
      commandLimit: boxliteCommandLimit,

      getInstance: (sandbox: BoxLiteSandbox): BoxLiteSandbox => sandbox,

      // The REST API has no file endpoints, so file operations run as shell
      // commands through sync exec.
      filesystem: {
        readFile: async (sandbox: BoxLiteSandbox, path: string): Promise<string> => {
          // One captured exec holds ~7.5 MiB of raw file (10 MiB per-stream
          // cap, base64 inflates 4/3), so the size check rides inside the
          // same command: a file that fits is base64'd in that single round
          // trip, anything larger answers with a `__BIG__<bytes>` marker
          // ('_' is outside the base64 alphabet, so the marker cannot
          // collide with file content) and the read continues in 6 MiB
          // slices — a multiple of 3, so the base64 pieces concatenate into
          // the exact full encoding. Slices enforce the same capture guards
          // as the single read.
          const answer = await mustSucceed(
            sandbox,
            `p=${shellPath(path)}; s=$(wc -c < "$p" | tr -d " \\t"); ` +
              'if [ -n "$s" ] && [ "$s" -le 7340032 ]; then base64 "$p"; ' +
              'elif [ -n "$s" ]; then printf \'__BIG__%s\' "$s"; else exit 111; fi',
            `read ${path}`,
            { failOnTruncate: true, failOnFallback: true },
          );
          const trimmed = answer.stdout.trim();
          if (!trimmed.startsWith('__BIG__')) {
            return Buffer.from(answer.stdout, 'base64').toString('utf8');
          }
          const total = Number.parseInt(trimmed.slice('__BIG__'.length), 10);
          if (!Number.isFinite(total)) {
            throw new Error(`Failed to read ${path}: size marker did not parse (${trimmed})`);
          }
          const SLICE = 6 * 1024 * 1024;
          let encoded = '';
          for (let offset = 1; offset <= total; offset += SLICE) {
            const piece = await mustSucceed(
              sandbox,
              `tail -c +${offset} ${shellPath(path)} | head -c ${SLICE} | base64`,
              `read ${path} @${offset}`,
              { failOnTruncate: true, failOnFallback: true },
            );
            encoded += piece.stdout.trim();
          }
          return Buffer.from(encoded, 'base64').toString('utf8');
        },

        writeFile: async (sandbox: BoxLiteSandbox, path: string, content: string): Promise<void> => {
          const data = Buffer.from(content, 'utf8');
          const suffix = `.tmp-${Math.random().toString(36).slice(2, 10)}`;
          // Resolve symlinks inside each shell command so writeFile never
          // depends on captured stdout (empty on async-fallback deployments)
          // and always stages the temp file beside the target on the same fs.
          const resolveDest =
            `dest=${shellPath(path)}; ` +
            `if [ -L "$dest" ]; then dest=$(readlink -f "$dest") || exit 1; fi; ` +
            `tmp="$dest"${suffix}; `;
          await mustSucceed(
            sandbox,
            `${resolveDest}if [ -d "$dest" ]; then echo 'Is a directory' >&2; exit 1; fi; : > "$tmp"`,
            `create ${path}`,
          );
          try {
            for (let offset = 0; offset < data.length; offset += WRITE_CHUNK_BYTES) {
              const chunk = data.subarray(offset, offset + WRITE_CHUNK_BYTES).toString('base64');
              await mustSucceed(sandbox, `${resolveDest}printf %s ${escapeShellArg(chunk)} | base64 -d >> "$tmp"`, `write ${path}`);
            }
            const commitCmd =
              `${resolveDest}` +
              `if [ -d "$dest" ]; then echo 'Is a directory' >&2; exit 1; fi; ` +
              `if [ -e "$dest" ] && [ ! -f "$dest" ]; then cat "$tmp" > "$dest" && rm -f "$tmp"; ` +
              `else if [ -f "$dest" ]; then mode=$(stat -c %a "$dest" 2>/dev/null) && [ -n "$mode" ] && chmod "$mode" "$tmp"; fi; ` +
              `mv -f "$tmp" "$dest"; fi`;
            await mustSucceed(sandbox, commitCmd, `write ${path}`);
          } catch (err) {
            await runShellCommand(sandbox, `${resolveDest}rm -f "$tmp"`).catch(() => {});
            throw err;
          }
        },

        mkdir: async (sandbox: BoxLiteSandbox, path: string): Promise<void> => {
          await mustSucceed(sandbox, `mkdir -p ${shellPath(path)}`, `create ${path}`);
        },

        readdir: async (sandbox: BoxLiteSandbox, path: string): Promise<FileEntry[]> => {
          const dir = shellPath(path);
          // POSIX sh (busybox-safe): type, size, mtime epoch seconds, name per line.
          const cmd =
            `cd ${dir} 2>/dev/null || exit 9; ` +
            `for f in * .[!.]* ..?*; do ` +
            `[ -e "$f" ] || continue; ` +
            `if [ -d "$f" ]; then t=d; else t=f; fi; ` +
            `printf '%s\\t%s\\t%s\\t%s\\n' "$t" "$(stat -c %s "$f" 2>/dev/null || echo 0)" "$(stat -c %Y "$f" 2>/dev/null || echo 0)" "$f"; ` +
            `done`;
          const result = await runShellCommand(sandbox, cmd, undefined, { failOnTruncate: true, failOnFallback: true });
          if (result.exitCode === 9) throw new Error(`Failed to list ${path}: not a directory or not found`);
          if (result.exitCode !== 0) throw new Error(`Failed to list ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
          return result.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [kind, size, modified, ...name] = line.split('\t');
              return {
                name: name.join('\t'),
                type: kind === 'd' ? ('directory' as const) : ('file' as const),
                size: Number(size),
                modified: new Date(Number(modified) * 1000),
              };
            });
        },

        exists: async (sandbox: BoxLiteSandbox, path: string): Promise<boolean> => {
          const result = await runShellCommand(sandbox, `test -e ${shellPath(path)}`);
          return result.exitCode === 0;
        },

        remove: async (sandbox: BoxLiteSandbox, path: string): Promise<void> => {
          await mustSucceed(sandbox, `rm -rf ${shellPath(path)}`, `remove ${path}`);
        },
      },

    },

    volume: {
      create: async (config: BoxLiteConfig, options: { name?: string }) => {
        const auth = resolveConfig(config);
        const data = await request<{ id: string; name: string }>(
          auth,
          'POST',
          await volumesRoot(auth),
          options?.name ? { name: options.name } : {},
        );
        if (!data?.id) throw new Error('BoxLite API returned no volume on create');
        return { id: data.id, name: data.name, native: data };
      },
      get: async (config: BoxLiteConfig, volumeIdOrName: string) => {
        const auth = resolveConfig(config);
        const data = await request<{ id: string; name: string } | null>(auth, 'GET', `${await volumesRoot(auth)}/${encodeURIComponent(volumeIdOrName)}`);
        return data ? { id: data.id, name: data.name, native: data } : null;
      },
      list: async (config: BoxLiteConfig) => {
        const auth = resolveConfig(config);
        const data = await request<{ volumes?: Array<{ id: string; name: string }> }>(auth, 'GET', await volumesRoot(auth));
        return (data?.volumes ?? []).map((v) => ({ id: v.id, name: v.name, native: v }));
      },
      delete: async (config: BoxLiteConfig, volumeIdOrName: string) => {
        const auth = resolveConfig(config);
        const path = `${await volumesRoot(auth)}/${encodeURIComponent(volumeIdOrName)}`;
        // An already-deleting or missing volume counts as removed (REST contract).
        await withVolumeSettle(() => request<unknown>(auth, 'DELETE', path));
      },
    },
  },
});

export default boxlite;
