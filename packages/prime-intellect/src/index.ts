/**
 * Prime Intellect Provider - Factory-based Implementation
 *
 * CPU and GPU sandboxes on Prime Intellect (https://docs.primeintellect.ai/sandboxes).
 * Talks to the Sandboxes REST API (`https://api.primeintellect.ai/api/v1/sandbox`,
 * `Authorization: Bearer <PRIME_API_KEY>`) with Node's built-in `fetch`, and to each
 * sandbox's gateway for commands (ConnectRPC `command_session.CommandSession/Start`)
 * and files (`/upload`, `/download`). No runtime dependencies beyond ComputeSDK.
 *
 * GPUs: `gpuClass` resolves to `gpu_type` / `gpu_count` / `spot` (see `./metadata`).
 * Create errors are typed so routers can tell a capacity miss
 * (`PrimeIntellectCapacityError`) from an account that lacks on-demand GPU access
 * (`PrimeIntellectGpuNotEnabledError`, 403 `gpu_on_demand_beta_required`).
 */

import { randomUUID } from 'node:crypto';
import {
  defineProvider,
  escapeShellArg,
  lifetimeMinutes,
  ShellFileSystem,
  TIMEOUT_EXIT_CODE,
} from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  ProcessRuntimeOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import { COMMAND_SESSION_START_PATH, connectServerStream, ConnectRpcError, encodeStartRequest } from './connect';
import type { CommandEnd } from './connect';
import {
  PRIME_INTELLECT_COMMAND_DEFAULT_MS,
  PRIME_INTELLECT_DEFAULT_BASE_URL,
  PRIME_INTELLECT_DEFAULT_DISK_GB,
  PRIME_INTELLECT_DEFAULT_IMAGE,
  PRIME_INTELLECT_DEFAULT_LIFETIME_MS,
  PRIME_INTELLECT_GPU_TYPES,
  primeIntellectCommandLimitFor,
  primeIntellectGpuModel,
  primeIntellectGpus,
  primeIntellectLifetimeFor,
  primeIntellectOciImages,
  primeIntellectPauseCapabilities,
  primeIntellectRegions,
  primeIntellectSizes,
} from './metadata';
import type { PrimeIntellectConfig } from './metadata';

export {
  PRIME_INTELLECT_COMMAND_DEFAULT_MS,
  PRIME_INTELLECT_DEFAULT_ACCOUNT_GPU_LIMIT,
  PRIME_INTELLECT_DEFAULT_BASE_URL,
  PRIME_INTELLECT_DEFAULT_DISK_GB,
  PRIME_INTELLECT_DEFAULT_IMAGE,
  PRIME_INTELLECT_DEFAULT_LIFETIME_MS,
  PRIME_INTELLECT_GPU_PRICES_USD_PER_HOUR,
  PRIME_INTELLECT_GPU_TYPES,
  PRIME_INTELLECT_HOST_PRICES_USD_PER_HOUR,
  PRIME_INTELLECT_MAX_CPU_MEMORY_GB,
  PRIME_INTELLECT_MAX_MEMORY_GB_PER_GPU,
  PRIME_INTELLECT_MAX_VCPUS,
  primeIntellectCommandLimit,
  primeIntellectCommandLimitFor,
  primeIntellectGpuModel,
  primeIntellectGpus,
  primeIntellectLifetime,
  primeIntellectLifetimeFor,
  primeIntellectMetadata,
  primeIntellectOciImages,
  primeIntellectPauseCapabilities,
  primeIntellectRegions,
  primeIntellectSizes,
} from './metadata';
export type { PrimeIntellectConfig } from './metadata';

const API_PREFIX = '/api/v1/sandbox';
const USER_AGENT = 'computesdk-prime-intellect/1.0.0';
const REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_READY_TIMEOUT_MS = 600_000;
const POLL_INTERVAL_MS = 1_000;
/** Refresh a gateway token this long before Prime's `expires_at` (tokens last 30 minutes, files.md). */
const GATEWAY_TOKEN_SKEW_MS = 60_000;
/** Tag the adapter gives a sandbox it exposes, and the network it creates for it (networks.md). */
const PUBLIC_TAG = 'computesdk-public';
/** Ports Prime reserves for the sandbox API and SSH; they can't be exposed (networks.md). */
const RESERVED_PORTS = new Set([49983, 2222]);

/** Prime's status values (OpenAPI `SandboxStatus`). */
export type PrimeIntellectStatus = 'PENDING' | 'PROVISIONING' | 'RUNNING' | 'PAUSED' | 'ERROR' | 'TERMINATED' | 'TIMEOUT';

/** `SandboxResponse` (OpenAPI), the fields the adapter reads. */
export interface PrimeIntellectSandboxData {
  id: string;
  name: string;
  dockerImage?: string;
  cpuCores?: number;
  memoryGB?: number;
  diskSizeGB?: number;
  gpuCount?: number;
  gpuType?: string | null;
  status: PrimeIntellectStatus | string;
  timeoutMinutes?: number;
  terminationReason?: string | null;
  labels?: string[];
  createdAt: string;
  updatedAt?: string;
  startedAt?: string | null;
  terminatedAt?: string | null;
  exitCode?: number | null;
  errorType?: string | null;
  errorMessage?: string | null;
  teamId?: string | null;
  /** Not in the response; the adapter remembers whether the create asked for spot. */
  spot?: boolean;
}

/** `SandboxAuthResponse` (OpenAPI), from `POST /api/v1/sandbox/{id}/auth`. */
interface GatewayAuth {
  token: string;
  gateway_url: string;
  user_ns: string;
  job_id: string;
  expires_at: string;
}

interface Auth {
  apiKey: string;
  baseUrl: string;
  teamId?: string;
}

export interface PrimeIntellectSandbox extends Auth {
  id: string;
  data: PrimeIntellectSandboxData;
  readyTimeoutMs: number;
  commandTimeoutMs: number;
  gateway?: { auth: GatewayAuth; expiresAtMs: number };
}

// ── errors ───────────────────────────────────────────────────────────────────

/** An error answer from Prime (control plane or gateway). `status` is the HTTP status. */
export class PrimeIntellectApiError extends Error {
  readonly provider = 'prime-intellect';
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly requestId?: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'PrimeIntellectApiError';
  }
}

/**
 * Prime had no capacity for the sandbox (a `PLACEMENT_FAILED` sandbox, a 503 "at
 * capacity", or a GPU create still waiting for a GPU at the ready deadline). The
 * message reads "... has no GPU capacity available ...", which routers classify as
 * a capacity miss, not an outage or an account problem.
 */
export class PrimeIntellectCapacityError extends PrimeIntellectApiError {
  constructor(message: string, readonly sandboxId?: string, status = 503, code = 'no_capacity') {
    super(status, message, code, undefined, true);
    this.name = 'PrimeIntellectCapacityError';
  }
}

/**
 * On-demand GPU sandboxes are a beta the account doesn't have: Prime answers
 * `403 gpu_on_demand_beta_required` (gpus.md, Spot vs. on-demand). A refusal for
 * this account, not an outage; a spot request (`gpuClass: { spot: true }`) works
 * on every account.
 */
export class PrimeIntellectGpuNotEnabledError extends PrimeIntellectApiError {
  readonly fallback = false;
  constructor(message: string, requestId?: string) {
    super(403, message, 'gpu_on_demand_beta_required', requestId, false);
    this.name = 'PrimeIntellectGpuNotEnabledError';
  }
}

/** The sandbox stopped: `ERROR`, `TERMINATED` or `TIMEOUT`. `preempted` when a spot GPU was taken back. */
export class PrimeIntellectSandboxNotRunningError extends PrimeIntellectApiError {
  readonly preempted: boolean;
  constructor(
    readonly sandboxId: string,
    readonly sandboxStatus: string,
    readonly errorType: string | null | undefined,
    readonly terminationReason: string | null | undefined,
    message: string,
  ) {
    super(410, message, errorType ?? 'sandbox_not_running');
    this.name = 'PrimeIntellectSandboxNotRunningError';
    this.preempted = errorType === 'PREEMPTED';
  }
}

/** 429 codes Prime sends for a hard account quota (prime-sandboxes core/client.py). */
const HARD_QUOTA_CODES = new Set([
  'quota_exceeded', 'sandbox_limit_exceeded', 'limit_exceeded', 'resource_limit_exceeded',
  'wallet_limit_exceeded', 'storage_limit_exceeded', 'concurrency_limit_exceeded',
]);

/** `errorType`s meaning Prime found no capacity to place the sandbox (prime-sandboxes sandbox.py). */
const PLACEMENT_ERROR_TYPES = new Set(['PLACEMENT_FAILED', 'PLACEMENT_NO_CAPACITY', 'PLACEMENT_TIMEOUT']);

interface ParsedError { message: string; code?: string; requestId?: string; retryable?: boolean }

/**
 * Prime's error bodies come in several shapes (prime-sandboxes core/client.py):
 * `{ error: { code, message, request_id, retryable }, detail }` (OpenAPI
 * `UnifiedErrorEnvelope`), `{ detail: "..." }`, FastAPI `{ detail: [{ loc, msg }] }`,
 * `{ errors: [{ param, details }] }`, and the gateway's `{ error: "<code>", message }`.
 */
export function parseErrorBody(text: string): ParsedError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { message: text.trim().slice(0, 500) };
  }
  if (!parsed || typeof parsed !== 'object') return { message: String(parsed) };
  const body = parsed as Record<string, unknown>;
  const error = body.error;
  if (error && typeof error === 'object') {
    const e = error as Record<string, unknown>;
    return {
      message: typeof e.message === 'string' ? e.message : (typeof body.detail === 'string' ? body.detail : text),
      code: typeof e.code === 'string' ? e.code : undefined,
      requestId: typeof e.request_id === 'string' ? e.request_id : undefined,
      retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
    };
  }
  if (typeof error === 'string') {
    return { message: typeof body.message === 'string' ? body.message : error, code: error };
  }
  const detail = body.detail;
  if (typeof detail === 'string') {
    const code = typeof body.code === 'string' ? body.code : (/^[a-z][a-z0-9_]+$/.test(detail) ? detail : undefined);
    return { message: detail, code };
  }
  if (Array.isArray(detail)) {
    return { message: (detail as Array<{ loc?: unknown; msg?: unknown }>).map(d => `${Array.isArray(d?.loc) ? d.loc.join('.') + ': ' : ''}${String(d?.msg ?? JSON.stringify(d))}`).join('; ') };
  }
  if (Array.isArray(body.errors)) {
    return { message: (body.errors as Array<{ param?: unknown; details?: unknown }>).map(e => `${String(e?.param ?? '')}: ${String(e?.details ?? JSON.stringify(e))}`).join('; ') };
  }
  return { message: text.trim().slice(0, 500) };
}

/** Turn an HTTP error answer into the adapter's typed errors. */
export function apiError(status: number, text: string, what: string): PrimeIntellectApiError {
  const { message, code, requestId, retryable } = parseErrorBody(text);
  if (code === 'gpu_on_demand_beta_required' || /gpu_on_demand_beta_required/.test(message)) {
    return new PrimeIntellectGpuNotEnabledError(
      `Prime Intellect: on-demand GPU sandboxes are not enabled on this account (403 gpu_on_demand_beta_required). ` +
      `Ask Prime support for on-demand beta access, or request a spot GPU (gpuClass: { ..., spot: true }). Detail: ${message}`,
      requestId,
    );
  }
  if ((status === 503 || (code !== undefined && /capacity/i.test(code))) && /capacity/i.test(`${code ?? ''} ${message}`)) {
    return new PrimeIntellectCapacityError(`Prime Intellect has no capacity available right now (${what}, HTTP ${status}): ${message}`, undefined, status, code ?? 'no_capacity');
  }
  if (status === 429 && code !== undefined && HARD_QUOTA_CODES.has(code)) {
    return new PrimeIntellectApiError(status, `Prime Intellect account limit reached (${code}) on ${what}: ${message}`, code, requestId, false);
  }
  const label = code ? `HTTP ${status} ${code}` : `HTTP ${status}`;
  return new PrimeIntellectApiError(status, `Prime Intellect ${what} failed (${label}): ${message}`, code, requestId, retryable ?? (status === 429 || status >= 500));
}

function describeGpu(data: Pick<PrimeIntellectSandboxData, 'gpuCount' | 'gpuType' | 'spot'>): string {
  return `${data.gpuCount}x ${data.gpuType}${data.spot ? ' (spot)' : ''}`;
}

/** The error for a sandbox that ended before (or while) it could be used. */
export function notRunningError(data: PrimeIntellectSandboxData): PrimeIntellectApiError {
  const gpu = (data.gpuCount ?? 0) > 0;
  const detail = [data.errorType, data.errorMessage].filter(Boolean).join(': ');
  if (data.errorType && PLACEMENT_ERROR_TYPES.has(data.errorType)) {
    const message = gpu
      ? `Prime Intellect has no GPU capacity available for ${describeGpu(data)} on sandbox ${data.id} (${detail})`
      : `Prime Intellect has no capacity available for sandbox ${data.id} (${detail})`;
    return new PrimeIntellectCapacityError(message, data.id, 503, data.errorType);
  }
  if (data.errorType === 'PREEMPTED') {
    return new PrimeIntellectSandboxNotRunningError(
      data.id, data.status, data.errorType, data.terminationReason,
      `Prime Intellect preempted spot sandbox ${data.id} (${describeGpu(data)}): its GPU was taken back for an on-demand sandbox after SIGTERM and a 5-minute grace period`,
    );
  }
  return new PrimeIntellectSandboxNotRunningError(
    data.id, data.status, data.errorType, data.terminationReason,
    `Prime Intellect sandbox ${data.id} is ${data.status}${detail ? ` (${detail})` : ''}${data.terminationReason ? `, termination reason ${data.terminationReason}` : ''}`,
  );
}

// ── config and HTTP ──────────────────────────────────────────────────────────

export function resolveConfig(config: PrimeIntellectConfig = {}): Auth {
  const env = typeof process !== 'undefined' ? process.env : {};
  const apiKey = config.apiKey ?? env.PRIME_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing Prime Intellect API key.\n\n' +
      'Create a key with the sandbox scope at https://app.primeintellect.ai/dashboard/tokens\n' +
      'Then pass it: primeIntellect({ apiKey: "..." })\n' +
      'Or set PRIME_API_KEY in your environment.',
    );
  }
  const teamId = config.teamId ?? env.PRIME_TEAM_ID;
  const baseUrl = (config.baseUrl ?? env.PRIME_API_BASE_URL ?? env.PRIME_BASE_URL ?? PRIME_INTELLECT_DEFAULT_BASE_URL).replace(/\/+$/, '');
  return { apiKey, baseUrl, ...(teamId ? { teamId } : {}) };
}

interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** Return null instead of throwing on 404. */
  allowNotFound?: boolean;
}

async function apiJson<T>(auth: Auth, method: string, path: string, what: string, options: RequestOptions = {}): Promise<T | null> {
  const url = new URL(`${auth.baseUrl}${API_PREFIX}${path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${auth.apiKey}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  if (res.status === 404 && options.allowNotFound) return null;
  if (!res.ok) throw apiError(res.status, text, what);
  return (text ? JSON.parse(text) : {}) as T;
}

function sandboxPath(id: string, suffix = ''): string {
  return `/${encodeURIComponent(id)}${suffix}`;
}

async function fetchSandbox(auth: Auth, id: string): Promise<PrimeIntellectSandboxData | null> {
  return apiJson<PrimeIntellectSandboxData>(auth, 'GET', sandboxPath(id), `get sandbox ${id}`, { allowNotFound: true });
}

const TERMINAL = new Set(['ERROR', 'TERMINATED', 'TIMEOUT']);

export function infoStatus(data: Pick<PrimeIntellectSandboxData, 'status'>): InstanceInfo['status'] {
  if (data.status === 'ERROR') return 'error';
  if (data.status === 'RUNNING' || data.status === 'PENDING' || data.status === 'PROVISIONING') return 'running';
  return 'stopped';
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Poll until `RUNNING`; a stopped sandbox or the deadline throws the typed error. */
async function waitForRunning(auth: Auth, initial: PrimeIntellectSandboxData, timeoutMs: number, spot?: boolean): Promise<PrimeIntellectSandboxData> {
  const deadline = Date.now() + timeoutMs;
  let data = initial;
  for (;;) {
    data = { ...data, ...(spot === undefined ? {} : { spot }) };
    if (data.status === 'RUNNING') return data;
    if (TERMINAL.has(data.status)) throw notRunningError(data);
    if (Date.now() >= deadline) {
      const seconds = Math.round(timeoutMs / 1000);
      if ((data.gpuCount ?? 0) > 0 && data.status === 'PENDING' && !data.errorType) {
        throw new PrimeIntellectCapacityError(
          `Prime Intellect has no GPU capacity available for ${describeGpu(data)} on sandbox ${data.id}: still PENDING after ${seconds} s`,
          data.id,
        );
      }
      throw new PrimeIntellectApiError(504, `Prime Intellect sandbox ${data.id} did not become RUNNING within ${seconds} s (status ${data.status})`, 'ready_timeout', undefined, true);
    }
    await sleep(POLL_INTERVAL_MS);
    const next = await fetchSandbox(auth, data.id);
    if (!next) throw new PrimeIntellectApiError(404, `Prime Intellect sandbox ${data.id} disappeared while starting`, 'sandbox_not_found');
    data = next;
  }
}

/** API fields a create passes through to `POST /api/v1/sandbox` as given (OpenAPI CreateSandboxRequest). */
const PASSTHROUGH_FIELDS = [
  'start_command', 'cpu_cores', 'memory_gb', 'gpu_count', 'gpu_type', 'spot', 'idle_timeout_minutes',
  'secrets', 'labels', 'network_rules', 'arch', 'restart_policy', 'checkpoint_interval_minutes',
  'checkpoint_retention', 'advanced_configs', 'idempotency_key',
] as const;

/** The `POST /api/v1/sandbox` body for a create (after sizeClass/gpuClass resolution). */
export function createBody(config: PrimeIntellectConfig, options: CreateInstanceOptions = {}, teamId?: string): Record<string, unknown> {
  const native = options as Record<string, unknown>;
  if (options.snapshotId !== undefined || options.templateId !== undefined) {
    throw new Error('Prime Intellect boots Docker images: pass `image` instead of templateId/snapshotId.');
  }
  const body: Record<string, unknown> = {
    name: options.name ?? `computesdk-${randomUUID().slice(0, 8)}`,
    docker_image: options.image ?? native.docker_image ?? config.image ?? PRIME_INTELLECT_DEFAULT_IMAGE,
    disk_size_gb: native.disk_size_gb ?? config.diskSizeGb ?? PRIME_INTELLECT_DEFAULT_DISK_GB,
    timeout_minutes: lifetimeMinutes(options.timeout ?? config.timeout ?? PRIME_INTELLECT_DEFAULT_LIFETIME_MS),
  };
  for (const field of PASSTHROUGH_FIELDS) {
    if (native[field] !== undefined) body[field] = native[field];
  }
  const env = { ...(native.environment_vars as Record<string, string> | undefined), ...options.envs };
  if (Object.keys(env).length > 0) body.environment_vars = env;
  // Prime denies all egress unless a list is given; an empty denylist opens it.
  if (native.network_allowlist !== undefined) body.network_allowlist = native.network_allowlist;
  else if (native.network_denylist !== undefined) body.network_denylist = native.network_denylist;
  else if (config.internet !== false) body.network_denylist = [];
  const team = (native.team_id as string | undefined) ?? teamId;
  if (team) body.team_id = team;
  // VM is the only runtime; the SDK always sends it, and an idempotency key.
  body.vm = true;
  body.idempotency_key ??= randomUUID().replace(/-/g, '');
  if (body.gpu_count !== undefined && Number(body.gpu_count) > 0 && body.spot === undefined) body.spot = false;
  return body;
}

// ── gateway: auth, commands, files ───────────────────────────────────────────

async function gatewayAuth(sandbox: PrimeIntellectSandbox, refresh = false): Promise<GatewayAuth> {
  if (!refresh && sandbox.gateway && Date.now() < sandbox.gateway.expiresAtMs - GATEWAY_TOKEN_SKEW_MS) return sandbox.gateway.auth;
  const auth = await apiJson<GatewayAuth>(sandbox, 'POST', sandboxPath(sandbox.id, '/auth'), `gateway auth for sandbox ${sandbox.id}`);
  if (!auth?.token || !auth.gateway_url) throw new PrimeIntellectApiError(502, `Prime Intellect returned no gateway token for sandbox ${sandbox.id}`);
  const expires = Date.parse(auth.expires_at);
  sandbox.gateway = { auth, expiresAtMs: Number.isNaN(expires) ? Date.now() + 25 * 60_000 : expires };
  return auth;
}

function gatewayBase(auth: GatewayAuth): string {
  return `${auth.gateway_url.replace(/\/+$/, '')}/${auth.user_ns}/${auth.job_id}`;
}

/** Runs the command under bash when the image has it (Prime's SDK uses `/bin/bash -c`), else `sh`. */
const SHELL_SELECT = 'if command -v bash >/dev/null 2>&1; then exec bash -c "$1"; else exec sh -c "$1"; fi';

export function commandSpec(command: string, options?: RunCommandOptions): { cmd: string; args: string[]; envs?: Record<string, string>; cwd?: string } {
  const script = options?.background ? `nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 &` : command;
  return {
    cmd: '/bin/sh',
    args: ['-c', SHELL_SELECT, 'sh', script],
    ...(options?.env && Object.keys(options.env).length > 0 ? { envs: options.env } : {}),
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  };
}

/** Extra time past a command's own deadline before the adapter gives up on its stream. */
export const COMMAND_STREAM_BACKSTOP_MARGIN_MS = 30_000;
/** `AbortSignal.timeout` overflows (and fires at once) above 2^31-1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** The client-side deadline for a command stream: its timeout plus a margin, clamped to what a timer can hold. */
export function commandStreamBackstopMs(timeoutMs: number): number {
  return Math.min(timeoutMs + COMMAND_STREAM_BACKSTOP_MARGIN_MS, MAX_TIMER_MS);
}

async function runCommandOnce(sandbox: PrimeIntellectSandbox, command: string, options: RunCommandOptions | undefined, sessionUuid: string, refresh: boolean): Promise<{ stdout: Buffer[]; stderr: Buffer[]; end?: CommandEnd; events: number }> {
  const auth = await gatewayAuth(sandbox, refresh);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let end: CommandEnd | undefined;
  let events = 0;
  const timeoutMs = options?.background ? 30_000 : (options?.timeout ?? sandbox.commandTimeoutMs);
  await connectServerStream({
    url: `${gatewayBase(auth)}${COMMAND_SESSION_START_PATH}`,
    token: auth.token,
    request: encodeStartRequest({ ...commandSpec(command, options), sessionUuid }),
    timeoutMs,
    // Backstop in case the gateway never sends end-of-stream (a stalled proxy or
    // half-open connection): Connect-Timeout-Ms only tells the server.
    signal: AbortSignal.timeout(commandStreamBackstopMs(timeoutMs)),
    userAgent: USER_AGENT,
    onEvent: (event) => {
      events++;
      if (event.kind === 'stdout') {
        stdout.push(Buffer.from(event.data));
        options?.onStdout?.(Buffer.from(event.data).toString('utf8'));
      } else if (event.kind === 'stderr') {
        stderr.push(Buffer.from(event.data));
        options?.onStderr?.(Buffer.from(event.data).toString('utf8'));
      } else if (event.kind === 'end') {
        end = event.end;
      }
    },
  });
  return { stdout, stderr, end, events };
}

async function runCommand(sandbox: PrimeIntellectSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const startedAt = Date.now();
  const sessionUuid = randomUUID();
  let result;
  try {
    result = await runCommandOnce(sandbox, command, options, sessionUuid, false);
  } catch (error) {
    // A token Prime no longer accepts: refresh once. Start is idempotent by session_uuid.
    if (error instanceof ConnectRpcError && error.code === 'unauthenticated') {
      try {
        result = await runCommandOnce(sandbox, command, options, sessionUuid, true);
      } catch (retryError) {
        throw await commandError(sandbox, retryError);
      }
    } else {
      throw await commandError(sandbox, error);
    }
  }
  const { stdout, stderr, end } = result;
  if (!end) throw new PrimeIntellectApiError(502, `Prime Intellect command stream on sandbox ${sandbox.id} ended without an exit status`);
  const out = Buffer.concat(stdout).toString('utf8');
  const err = Buffer.concat(stderr).toString('utf8');
  const timedOut = end.killCause === 'timeout';
  return {
    stdout: out,
    stderr: err,
    exitCode: timedOut ? TIMEOUT_EXIT_CODE : end.exitCode,
    durationMs: Date.now() - startedAt,
    ...(timedOut ? { timedOut: true } : {}),
    ...(end.outputTruncated ? { truncated: true } : {}),
  };
}

/** A gateway error on a stopped sandbox becomes the sandbox's own error (preemption, timeout). */
async function commandError(sandbox: PrimeIntellectSandbox, error: unknown): Promise<Error> {
  if (error instanceof ConnectRpcError && (error.code === 'not_found' || error.code === 'unavailable' || error.code === 'failed_precondition')) {
    const data = await fetchSandbox(sandbox, sandbox.id).catch(() => null);
    if (data && TERMINAL.has(data.status)) return notRunningError({ ...data, spot: sandbox.data.spot });
    if (!data) return new PrimeIntellectApiError(404, `Prime Intellect sandbox ${sandbox.id} not found`, 'sandbox_not_found');
  }
  // The stream backstop fired: the gateway never finished the stream.
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new PrimeIntellectApiError(504, `Prime Intellect command stream on sandbox ${sandbox.id} did not finish before the client-side deadline (no end-of-stream from the gateway)`, 'command_stream_timeout', undefined, true);
  }
  if (error instanceof ConnectRpcError) {
    return new PrimeIntellectApiError(error.httpStatus ?? 502, `Prime Intellect command on sandbox ${sandbox.id} failed (${error.code}): ${error.message}`, error.code);
  }
  return error as Error;
}

async function gatewayFetch(sandbox: PrimeIntellectSandbox, path: string, filePath: string, what: string, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const auth = await gatewayAuth(sandbox, attempt > 0);
    const url = new URL(`${gatewayBase(auth)}${path}`);
    url.searchParams.set('path', filePath);
    url.searchParams.set('sandbox_id', sandbox.id);
    const res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${auth.token}`, 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 5),
    });
    if (res.status === 401 && attempt === 0) continue;
    if (res.ok) return res;
    const text = await res.text();
    const parsed = parseErrorBody(text);
    if (parsed.code === 'sandbox_terminated' || parsed.code === 'sandbox_not_found') {
      const data = await fetchSandbox(sandbox, sandbox.id).catch(() => null);
      if (data && TERMINAL.has(data.status)) throw notRunningError({ ...data, spot: sandbox.data.spot });
    }
    if (res.status === 404 && parsed.code === undefined) throw new Error(`File not found: ${filePath}`);
    if (res.status === 507) throw new PrimeIntellectApiError(507, `Prime Intellect ${what} failed: the sandbox disk is full`, 'disk_full');
    throw apiError(res.status, text, what);
  }
}

async function readFileNative(sandbox: PrimeIntellectSandbox, filePath: string): Promise<string> {
  const res = await gatewayFetch(sandbox, '/download', filePath, `read ${filePath}`, { method: 'GET' });
  return Buffer.from(await res.arrayBuffer()).toString('utf8');
}

async function writeFileNative(sandbox: PrimeIntellectSandbox, filePath: string, content: string): Promise<void> {
  const name = filePath.split('/').filter(Boolean).pop() ?? 'file';
  // "Uploads overwrite the file and create parent directories" (files.md).
  const form = new FormData();
  form.append('file', new Blob([content]), name);
  await gatewayFetch(sandbox, '/upload', filePath, `write ${filePath}`, { method: 'POST', body: form });
}

// ── ports (private networks, networks.md) ────────────────────────────────────

interface NetworkRule { from: string; to: string; ports?: number[] | null }
interface NetworkResponse { id: string; name: string; rules: NetworkRule[]; members?: Array<{ sandbox_id: string; tags: string[] }> | null }

function networkName(sandboxId: string): string {
  return `computesdk-${sandboxId}`;
}

async function findNetwork(auth: Auth, name: string): Promise<NetworkResponse | undefined> {
  const list = await apiJson<{ networks?: NetworkResponse[] }>(auth, 'GET', '/networks', 'list networks', { query: { team_id: auth.teamId } });
  return list?.networks?.find(network => network.name === name);
}

/**
 * Publish `port` at `https://<port>-<sandbox-id>.sandbox-v2-prod.pinfra.io`: a rule
 * `internet -> tag:computesdk-public` on a network the adapter keeps per sandbox
 * (`computesdk-<id>`). Rules replace the whole list, so the existing rules are
 * read first and kept. The URL is public and unauthenticated, HTTP only, and the
 * server must listen on 0.0.0.0.
 */
async function exposePort(sandbox: PrimeIntellectSandbox, port: number): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port ${String(port)}; ports are integers from 1 to 65535`);
  if (RESERVED_PORTS.has(port)) throw new Error(`Prime Intellect reserves port ${port} for the sandbox API and SSH; it can't be exposed`);
  const name = networkName(sandbox.id);
  let network = await findNetwork(sandbox, name);
  if (!network) {
    network = (await apiJson<NetworkResponse>(sandbox, 'POST', '/networks', 'create network', {
      body: { name, rules: [], ...(sandbox.teamId ? { team_id: sandbox.teamId } : {}) },
    }))!;
  }
  const networkPath = `/networks/${encodeURIComponent(network.id)}`;
  await apiJson(sandbox, 'PUT', `${networkPath}/members/${encodeURIComponent(sandbox.id)}`, 'add network member', { body: { tags: [PUBLIC_TAG] } });
  const current = (await apiJson<NetworkResponse>(sandbox, 'GET', networkPath, 'get network')) ?? network;
  const rules = current.rules ?? [];
  const to = `tag:${PUBLIC_TAG}`;
  const existing = rules.find(rule => rule.from === 'internet' && rule.to === to);
  if (!existing?.ports?.includes(port)) {
    const others = rules.filter(rule => rule !== existing);
    const ports = [...new Set([...(existing?.ports ?? []), port])].sort((a, b) => a - b);
    await apiJson(sandbox, 'PUT', `${networkPath}/rules`, 'set network rules', { body: { rules: [...others, { from: 'internet', to, ports }] } });
  }
  return `https://${port}-${sandbox.id}.sandbox-v2-prod.pinfra.io`;
}

// ── GPU availability ─────────────────────────────────────────────────────────

export interface PrimeIntellectGpuAvailability {
  /** Canonical Prime `gpu_type`, e.g. `H100_80GB` or `RTX_PRO_6000B_96GB`. */
  gpuType: string;
  /** The standard model, when it is one the adapter declares. */
  model?: import('@computesdk/provider').GpuModel;
  available: boolean;
  /** SXM (NVSwitch) nodes, where "a sandbox takes 1 GPU or the whole node". */
  sxm: boolean;
}

/**
 * Live GPU availability, `GET /api/v1/sandbox/gpu-availability` (gpus.md): a
 * point-in-time snapshot, not a reservation. With `spot: true` only free GPUs
 * count; without it, capacity that preempting spot sandboxes would free counts
 * too. Needs a key with `sandbox:read`; rate limit 300 requests / 60 s.
 */
export async function primeIntellectGpuAvailability(
  config: PrimeIntellectConfig = {},
  query: { count?: number; spot?: boolean; model?: import('@computesdk/provider').GpuModel } = {},
): Promise<PrimeIntellectGpuAvailability[]> {
  const auth = resolveConfig(config);
  const gpuType = query.model === undefined ? undefined : PRIME_INTELLECT_GPU_TYPES[query.model]?.canonical;
  if (query.model !== undefined && gpuType === undefined) return [];
  const res = await apiJson<{ gpus?: Array<{ gpu_type: string; available: boolean; sxm: boolean }> }>(auth, 'GET', '/gpu-availability', 'GPU availability', {
    query: { gpu_count: query.count ?? 1, spot: query.spot ?? false, gpu_type: gpuType, team_id: auth.teamId },
  });
  return (res?.gpus ?? []).map(gpu => {
    const model = primeIntellectGpuModel(gpu.gpu_type);
    return { gpuType: gpu.gpu_type, ...(model ? { model } : {}), available: gpu.available === true, sxm: gpu.sxm === true };
  });
}

// ── provider ─────────────────────────────────────────────────────────────────

function toSandbox(auth: Auth, config: PrimeIntellectConfig, data: PrimeIntellectSandboxData): PrimeIntellectSandbox {
  return {
    ...auth,
    id: data.id,
    data,
    readyTimeoutMs: config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    commandTimeoutMs: config.commandTimeoutMs ?? PRIME_INTELLECT_COMMAND_DEFAULT_MS,
  };
}

function startedAtMs(data: PrimeIntellectSandboxData): number | undefined {
  const at = Date.parse(data.startedAt ?? data.createdAt);
  return Number.isNaN(at) ? undefined : at;
}

/** The deadline Prime enforces: `timeoutMinutes` counted from when the sandbox started; null for none (negative). */
export function expiresAt(data: PrimeIntellectSandboxData): Date | null {
  if (data.timeoutMinutes === undefined || data.timeoutMinutes < 0) return null;
  const start = startedAtMs(data);
  return start === undefined ? null : new Date(start + data.timeoutMinutes * 60_000);
}

type FsRun = (sandbox: PrimeIntellectSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;
const shellFs = (sandbox: PrimeIntellectSandbox, run: FsRun) => new ShellFileSystem((command, options) => run(sandbox, command, options));

async function waitForStatus(sandbox: PrimeIntellectSandbox, status: PrimeIntellectStatus): Promise<PrimeIntellectSandboxData> {
  const deadline = Date.now() + sandbox.readyTimeoutMs;
  for (;;) {
    const data = await fetchSandbox(sandbox, sandbox.id);
    if (!data) throw new PrimeIntellectApiError(404, `Prime Intellect sandbox ${sandbox.id} not found`, 'sandbox_not_found');
    if (data.status === status) return data;
    if (TERMINAL.has(data.status)) throw notRunningError({ ...data, spot: sandbox.data.spot });
    if (Date.now() >= deadline) throw new PrimeIntellectApiError(504, `Prime Intellect sandbox ${sandbox.id} did not become ${status} (status ${data.status})`, 'status_timeout', undefined, true);
    await sleep(POLL_INTERVAL_MS);
  }
}

const definePrimeIntellect = (factoryConfig: PrimeIntellectConfig) =>
  defineProvider<PrimeIntellectSandbox, PrimeIntellectConfig>({
    name: 'prime-intellect',
    sizes: primeIntellectSizes,
    regions: primeIntellectRegions,
    gpus: primeIntellectGpus,
    methods: {
      instances: {
        lifetime: primeIntellectLifetimeFor(factoryConfig),
        commandLimit: primeIntellectCommandLimitFor(factoryConfig),
        pauseCapabilities: primeIntellectPauseCapabilities,
        ociImages: primeIntellectOciImages,

        create: async (config: PrimeIntellectConfig, options?: CreateInstanceOptions) => {
          const auth = resolveConfig(config);
          const body = createBody(config, options, auth.teamId);
          const created = await apiJson<PrimeIntellectSandboxData>(auth, 'POST', '', 'create sandbox', { body });
          if (!created?.id) throw new PrimeIntellectApiError(502, 'Prime Intellect returned no sandbox on create');
          const spot = Number(body.gpu_count ?? 0) > 0 ? body.spot === true : undefined;
          let data: PrimeIntellectSandboxData;
          try {
            data = await waitForRunning(auth, created, config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS, spot);
          } catch (error) {
            await apiJson(auth, 'DELETE', sandboxPath(created.id), `delete sandbox ${created.id}`, { allowNotFound: true }).catch(() => {});
            throw error;
          }
          return { instance: toSandbox(auth, config, data), instanceId: data.id };
        },

        getById: async (config: PrimeIntellectConfig, instanceId: string) => {
          const auth = resolveConfig(config);
          const data = await fetchSandbox(auth, instanceId);
          return data && !TERMINAL.has(data.status) ? { instance: toSandbox(auth, config, data), instanceId: data.id } : null;
        },

        list: async (config: PrimeIntellectConfig) => {
          const auth = resolveConfig(config);
          const out: Array<{ instance: PrimeIntellectSandbox; instanceId: string }> = [];
          let cursor: string | undefined;
          let page = 1;
          for (;;) {
            const res = await apiJson<{ sandboxes?: PrimeIntellectSandboxData[]; has_next?: boolean; hasNext?: boolean; next_cursor?: string | null; nextCursor?: string | null }>(
              auth, 'GET', '', 'list sandboxes',
              { query: { is_active: true, per_page: 100, team_id: auth.teamId, ...(cursor ? { cursor } : { page }) } },
            );
            const rows = res?.sandboxes ?? [];
            for (const row of rows) {
              if (!TERMINAL.has(row.status)) out.push({ instance: toSandbox(auth, config, row), instanceId: row.id });
            }
            const hasNext = res?.has_next ?? res?.hasNext ?? false;
            if (!hasNext || rows.length === 0) break;
            const next = res?.next_cursor ?? res?.nextCursor ?? undefined;
            if (next) {
              if (next === cursor) throw new Error('Prime Intellect list pagination cursor did not advance');
              cursor = next;
            } else {
              page++;
            }
          }
          return out;
        },

        destroy: async (config: PrimeIntellectConfig, instanceId: string) => {
          const auth = resolveConfig(config);
          await apiJson(auth, 'DELETE', sandboxPath(instanceId), `delete sandbox ${instanceId}`, { allowNotFound: true });
          // Drop the network getUrl made for this sandbox, if any; best effort.
          await findNetwork(auth, networkName(instanceId))
            .then(network => network && apiJson(auth, 'DELETE', `/networks/${encodeURIComponent(network.id)}`, 'delete network', { allowNotFound: true }))
            .catch(() => {});
        },

        runCommand: async (sandbox: PrimeIntellectSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
          runCommand(sandbox, command, options),

        getInfo: async (sandbox: PrimeIntellectSandbox): Promise<InstanceInfo> => {
          const data = (await fetchSandbox(sandbox, sandbox.id)) ?? { ...sandbox.data, status: 'TERMINATED' };
          const gpuModel = primeIntellectGpuModel(data.gpuType);
          return {
            id: sandbox.id,
            provider: 'prime-intellect',
            status: infoStatus(data),
            createdAt: new Date(data.createdAt),
            timeout: data.timeoutMinutes !== undefined && data.timeoutMinutes > 0 ? data.timeoutMinutes * 60_000 : 0,
            metadata: {
              name: data.name,
              status: data.status,
              image: data.dockerImage,
              cpuCores: data.cpuCores,
              memoryGB: data.memoryGB,
              diskSizeGB: data.diskSizeGB,
              ...((data.gpuCount ?? 0) > 0 ? {
                gpuCount: data.gpuCount, gpuType: data.gpuType, ...(gpuModel ? { gpuModel } : {}),
                ...(sandbox.data.spot !== undefined ? { spot: sandbox.data.spot } : {}),
              } : {}),
              ...(data.errorType ? { errorType: data.errorType, errorMessage: data.errorMessage } : {}),
              ...(data.terminationReason ? { terminationReason: data.terminationReason } : {}),
              ...(data.errorType === 'PREEMPTED' ? { preempted: true } : {}),
              teamId: data.teamId,
            },
          };
        },

        getUrl: async (sandbox: PrimeIntellectSandbox, options: { port: number; protocol?: string }): Promise<string> => {
          const url = await exposePort(sandbox, options.port);
          return options.protocol === 'ws' || options.protocol === 'wss' ? url.replace(/^https:/, 'wss:') : url;
        },

        getExpiresAt: async (sandbox: PrimeIntellectSandbox): Promise<Date | null> => {
          const data = await fetchSandbox(sandbox, sandbox.id);
          if (!data) throw new PrimeIntellectApiError(404, `Prime Intellect sandbox ${sandbox.id} not found`, 'sandbox_not_found');
          sandbox.data = { ...data, spot: sandbox.data.spot };
          return expiresAt(data);
        },

        extendLifetime: async (sandbox: PrimeIntellectSandbox, ms: number): Promise<void> => {
          const data = await fetchSandbox(sandbox, sandbox.id);
          if (!data) throw new PrimeIntellectApiError(404, `Prime Intellect sandbox ${sandbox.id} not found`, 'sandbox_not_found');
          // No deadline: nothing to move.
          if (data.timeoutMinutes === undefined || data.timeoutMinutes < 0) return;
          // timeout_minutes is the total lifetime from start, so the deadline moves by `ms`.
          const updated = await apiJson<PrimeIntellectSandboxData>(sandbox, 'PUT', sandboxPath(sandbox.id, '/timeout'), `extend sandbox ${sandbox.id}`, {
            body: { timeout_minutes: data.timeoutMinutes + lifetimeMinutes(ms) },
          });
          if (updated?.id) sandbox.data = { ...updated, spot: sandbox.data.spot };
        },

        pause: async (sandbox: PrimeIntellectSandbox): Promise<void> => {
          if ((sandbox.data.gpuCount ?? 0) > 0) {
            throw new Error('Prime Intellect cannot pause a GPU sandbox (pause-resume.md, Limitations); destroy it instead, or keep it running.');
          }
          await apiJson(sandbox, 'POST', sandboxPath(sandbox.id, '/pause'), `pause sandbox ${sandbox.id}`);
          sandbox.data = { ...(await waitForStatus(sandbox, 'PAUSED')), spot: sandbox.data.spot };
          sandbox.gateway = undefined;
        },

        resume: async (sandbox: PrimeIntellectSandbox): Promise<PrimeIntellectSandbox> => {
          await apiJson(sandbox, 'POST', sandboxPath(sandbox.id, '/resume'), `resume sandbox ${sandbox.id}`);
          sandbox.data = { ...(await waitForStatus(sandbox, 'RUNNING')), spot: sandbox.data.spot };
          sandbox.gateway = undefined;
          return sandbox;
        },

        getInstance: (sandbox: PrimeIntellectSandbox): PrimeIntellectSandbox => sandbox,

        filesystem: {
          readFile: async (sandbox: PrimeIntellectSandbox, filePath: string): Promise<string> => readFileNative(sandbox, filePath),
          writeFile: async (sandbox: PrimeIntellectSandbox, filePath: string, content: string): Promise<void> => writeFileNative(sandbox, filePath, content),
          mkdir: async (sandbox: PrimeIntellectSandbox, dirPath: string, run: FsRun): Promise<void> => shellFs(sandbox, run).mkdir(dirPath),
          readdir: async (sandbox: PrimeIntellectSandbox, dirPath: string, run: FsRun): Promise<FileEntry[]> => shellFs(sandbox, run).readdir(dirPath),
          exists: async (sandbox: PrimeIntellectSandbox, targetPath: string, run: FsRun): Promise<boolean> => shellFs(sandbox, run).exists(targetPath),
          remove: async (sandbox: PrimeIntellectSandbox, targetPath: string, run: FsRun): Promise<void> => shellFs(sandbox, run).remove(targetPath),
        },
      },
    },
  });

/**
 * Create a Prime Intellect sandbox provider.
 *
 * @example
 * ```typescript
 * import { primeIntellect } from '@computesdk/prime-intellect';
 *
 * const provider = primeIntellect({ apiKey: process.env.PRIME_API_KEY });
 * const sandbox = await provider.instances.create({ gpuClass: { model: 'h100', spot: true }, sizeClass: 'xl' });
 * const result = await sandbox.runCommand('nvidia-smi');
 * await sandbox.destroy();
 * ```
 */
export const primeIntellect = (config: PrimeIntellectConfig & ProcessRuntimeOptions = {}) => definePrimeIntellect(config)(config);

export default primeIntellect;
