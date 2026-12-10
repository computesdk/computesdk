import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { defineProvider, escapeShellArg, startShellProcess, InstanceSizeError } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  InstanceSizeClass,
  InstanceSizeProfile,
  InstanceSizeSupport,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  FileEntry,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  RunCommandOptions,
  InstanceInfo,
} from '@computesdk/provider';

const PROVIDER = 'mosaic' as const;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 32;
// A queued request gives up its place rather than wait indefinitely, so a
// caller whose requests are all long-running keeps its concurrency: the queue
// smooths a burst of connection setups, it does not cap throughput.
const REQUEST_QUEUE_GRACE_MS = 1_000;
const COMMAND_HTTP_TIMEOUT_BUFFER_MS = 5_000;
// Commands with a timeout at or above this threshold run as durable processes
// and are polled with transient-error retries so a dropped HTTP connection
// cannot abort a long build. Short commands keep synchronous /exec for 1-RTT
// latency.
const DETACHED_COMMAND_THRESHOLD_MS = 60_000;
const PROCESS_HTTP_TIMEOUT_MS = 30_000;
const PROCESS_KILL_TIMEOUT_MS = 5_000;
const PROCESS_POLL_INITIAL_MS = 200;
const PROCESS_POLL_MAX_MS = 1_000;
const PROCESS_MAX_TRANSIENT_RETRIES = 5;
const PROCESS_RETRY_BASE_MS = 500;
const PROCESS_RETRY_MAX_MS = 5_000;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 502, 503, 504, 520, 521, 522, 523, 524]);
const BUILD_TIMEOUT_MS = 20 * 60 * 1000;
const BUILD_POLL_INTERVAL_MS = 2_000;
const WORKSPACE = '/workspace';
/** One files-API request carries at most 8 MiB, in either direction. */
const FILE_CHUNK_BYTES = 8 * 1024 * 1024;
/** Exec bodies are capped at 64 KiB; a shell write above this goes through the files API. */
const INLINE_WRITE_MAX_BYTES = 32 * 1024;
/** Mosaic's stock templates. Anything else is one of the caller's environments. */
const STOCK_TEMPLATES = [
  'base',
  'node-20',
  'node-22',
  'node-26',
  'node-22-agents',
  'python-3.11',
  'python-3.14',
] as const;

export interface MosaicConfig {
  /** Public or private Mosaic REST endpoint. Falls back to MOSAIC_API_URL. */
  baseUrl?: string;
  /** Bearer token. Falls back to MOSAIC_API_TOKEN. */
  apiKey?: string;
  /** Default template. */
  template?: string;
  /** Default memory allocation in MiB. */
  memoryMb?: number;
  /** Default vCPU allocation. */
  vcpu?: number;
  /** HTTP request timeout. */
  requestTimeoutMs?: number;
  /**
   * How many HTTP requests this client keeps in flight before it starts
   * queueing. `fetch` opens a connection per in-flight request, so an
   * unbounded client answers a burst of sandbox creates with a burst of TLS
   * handshakes. Defaults to 32; Infinity restores the unbounded behaviour.
   */
  maxConcurrentRequests?: number;
  /** Give sandboxes egress. On by default; installs and fetches need it. */
  networkEnabled?: boolean;
  /** How long a preview URL from getUrl stays valid. */
  previewExpiresInSeconds?: number;
  /** Environment to boot per standard `sizeClass`; defaults to {@link MOSAIC_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}

/**
 * Standard sizes with no stock create shape, served by an environment built
 * at that shape (`POST /v1/environments` takes 1-16 vCPU, 512-32768 MiB).
 */
export const MOSAIC_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'csdk-node22-1cpu-1gb',
});

/** The stock template that also serves the 8 and 16 vCPU create shapes. */
const LARGE_SHAPE_TEMPLATE = 'base';
/** Self-serve create shapes (vCPU, MiB); 8 and 16 vCPU only on `base`. */
const CREATE_SHAPES = [[1, 2048], [2, 4096], [4, 8192], [8, 16384], [16, 32768]] as const;
/** Largest create or environment shape Mosaic lists. */
const MAX_SHAPE = { vcpus: 16, memoryMiB: 32768 } as const;

export interface MosaicSandbox {
  id: string;
  template: string;
  memoryMb: number;
  vcpu: number;
  state: string;
  createdAt: Date;
  config: MosaicConfig;
  /** Hibernate the sandbox (POST /v1/sandboxes/{id}/pause); its disk and memory stay. */
  pause(options?: { killProcesses?: boolean }): Promise<void>;
  /** Wake a hibernated or archived sandbox under the same id. */
  resume(): Promise<void>;
}

export interface MosaicSnapshot {
  id: string;
  provider: typeof PROVIDER;
  createdAt: Date;
  metadata: {
    name?: string;
    template: string;
    memoryMb: number;
    vcpu: number;
    sourceImage?: string;
    sourceImageDigest?: string;
  };
}

/**
 * A Mosaic environment is built from a container image, so template.create
 * takes the image to build from alongside the ComputeSDK fields.
 */
export interface MosaicTemplateOptions extends CreateTemplateOptions {
  /** Registry reference, e.g. `python:3.12-slim`. linux/amd64, must have /bin/sh. */
  image?: string;
  /**
   * Guest memory (MiB) captured in the environment. Shapes are fixed at
   * build time and validated against the pairs `GET /v1/limits` publishes —
   * e.g. 16384 is the build shape a 16 GiB / 8 vCPU sandbox restores at.
   */
  memoryMb?: number;
  /** vCPU count captured in the environment; must form a supported shape with memoryMb. */
  vcpu?: number;
  /** Delete the environment this long after it is built. */
  retentionSeconds?: number;
  /** Used for this one pull and never stored. */
  registryUsername?: string;
  registryPassword?: string;
}

interface MarCreateResponse {
  id: string;
  state: string;
  tti_ms: number;
}

interface MarExecResponse {
  stdout: string;
  stderr: string;
  exit_code: number;
  tti_ms: number;
}

interface MarProcessInfo {
  id: string;
  state: string;
  exit_code: number | null;
  termination?: {
    signal?: string;
    oom_killed?: boolean;
    timed_out?: boolean;
  };
}

interface MarProcessLogs {
  process_id?: string;
  stdout: string;
  stderr: string;
  next_stdout_offset: number;
  next_stderr_offset: number;
  state: string;
  draining?: boolean;
}

interface MarVmInfo {
  id: string;
  template: string;
  state: string;
  memory_mb: number;
  vcpu: number;
}

interface MarSnapshotInfo {
  id: string;
  name?: string | null;
  source_sandbox_id?: string;
  template: string;
  memory_mb: number;
  vcpu: number;
  created_at_ns: number;
  source_image?: string;
  source_image_digest?: string;
}

interface MarOperation {
  id: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  error?: string | null;
  environment?: MarSnapshotInfo;
}

interface MarFileEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory' | 'symlink';
  size: number;
  modified_at_ns: number;
}

class MosaicApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'MosaicApiError';
  }
}

class CommandTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Mosaic command timed out after ${timeoutMs}ms`);
    this.name = 'CommandTimeoutError';
  }
}

function isTransientTransportError(error: unknown, allowInFlightConflict = false): boolean {
  if (error instanceof CommandTimeoutError) return false;
  if (error instanceof MosaicApiError) {
    if (TRANSIENT_HTTP_STATUSES.has(error.status)) return true;
    return allowInFlightConflict && error.status === 409 && error.message.includes('idempotency_key_in_flight');
  }
  if (error instanceof TypeError) return true;
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'Mosaic API request timed out');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDetachedStartUnsupportedError(error: unknown): boolean {
  if (!(error instanceof MosaicApiError)) return false;
  if (error.status === 409 && error.message.includes('keep_no_output')) return true;
  if (error.status === 400 && error.message.includes('isolated live recovery')) return true;
  return false;
}

async function withTransientRetries<T>(
  fn: (attemptTimeoutMs: number) => Promise<T>,
  deadline: number,
  timeoutMs: number,
  allowInFlightConflict = false,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new CommandTimeoutError(timeoutMs);
    try {
      return await fn(Math.min(PROCESS_HTTP_TIMEOUT_MS, remaining));
    } catch (error) {
      if (error instanceof CommandTimeoutError) throw error;
      const afterErrorRemaining = deadline - Date.now();
      if (afterErrorRemaining <= 0) throw new CommandTimeoutError(timeoutMs);
      if (!isTransientTransportError(error, allowInFlightConflict) || attempt >= PROCESS_MAX_TRANSIENT_RETRIES) {
        throw error;
      }
      const delay = Math.min(PROCESS_RETRY_MAX_MS, PROCESS_RETRY_BASE_MS * 2 ** attempt);
      await sleep(Math.min(delay, afterErrorRemaining));
    }
  }
}

async function killProcessBestEffort(config: MosaicConfig, processPath: string): Promise<void> {
  try {
    await request<void>(config, processPath, { method: 'DELETE' }, PROCESS_KILL_TIMEOUT_MS);
  } catch {
    // Best-effort cleanup after a command timeout.
  }
}

async function execDetached(
  sandbox: MosaicSandbox,
  command: string,
  options: RunCommandOptions,
  timeoutMs: number,
): Promise<CommandResult> {
  const started = performance.now();
  const deadline = Date.now() + timeoutMs;
  const idempotencyKey = randomUUID();
  const basePath = `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/processes`;
  const cmd = commandWithOptions(command, options);

  let startedProcess: MarProcessInfo;
  try {
    startedProcess = await withTransientRetries(
      (attemptTimeoutMs) =>
        request<MarProcessInfo>(
          sandbox.config,
          basePath,
          {
            method: 'POST',
            headers: { 'idempotency-key': idempotencyKey },
            body: JSON.stringify({
              cmd,
              timeout_ms: timeoutMs,
              pty: false,
            }),
          },
          attemptTimeoutMs,
        ),
      deadline,
      timeoutMs,
      true,
    );
  } catch (error) {
    // Edge refuses keyed /processes for keep_no_output orgs and isolated live
    // recovery refuses daemon-owned process deadlines, both before launch.
    if (isDetachedStartUnsupportedError(error)) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new CommandTimeoutError(timeoutMs);
      return exec(sandbox, command, { ...options, timeout: remainingMs });
    }
    throw error;
  }

  const processPath = `${basePath}/${encodeURIComponent(startedProcess.id)}`;
  // Close stdin explicitly so commands reading stdin receive EOF on both Linux and Windows.
  if (startedProcess.state === 'running') {
    try {
      await withTransientRetries(
        (attemptTimeoutMs) =>
          request<void>(
            sandbox.config,
            `${processPath}/input`,
            {
              method: 'POST',
              body: JSON.stringify({ data: '', close: true }),
            },
            attemptTimeoutMs,
          ),
        deadline,
        timeoutMs,
      );
    } catch (error) {
      if (!(error instanceof MosaicApiError && (error.status === 400 || error.status === 404 || error.status === 409))) {
        await killProcessBestEffort(sandbox.config, processPath);
        throw error;
      }
    }
  }
  let stdout = '';
  let stderr = '';
  let stdoutOffset = 0;
  let stderrOffset = 0;
  let idlePolls = 0;

  for (;;) {
    let logs: MarProcessLogs;
    try {
      logs = await withTransientRetries(
        (attemptTimeoutMs) =>
          request<MarProcessLogs>(
            sandbox.config,
            `${processPath}/logs?stdout_offset=${stdoutOffset}&stderr_offset=${stderrOffset}`,
            { method: 'GET' },
            attemptTimeoutMs,
          ),
        deadline,
        timeoutMs,
      );
    } catch (error) {
      await killProcessBestEffort(sandbox.config, processPath);
      throw error;
    }

    if (logs.stdout) {
      stdout += logs.stdout;
      options.onStdout?.(logs.stdout);
    }
    if (logs.stderr) {
      stderr += logs.stderr;
      options.onStderr?.(logs.stderr);
    }
    stdoutOffset = logs.next_stdout_offset;
    stderrOffset = logs.next_stderr_offset;

    if (logs.state === 'finished' && !logs.draining) break;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await killProcessBestEffort(sandbox.config, processPath);
      throw new CommandTimeoutError(timeoutMs);
    }

    idlePolls = logs.stdout || logs.stderr ? 0 : idlePolls + 1;
    const delay = Math.min(
      PROCESS_POLL_MAX_MS,
      PROCESS_POLL_INITIAL_MS * 2 ** Math.min(Math.max(idlePolls - 1, 0), 32),
    );
    await sleep(Math.min(delay, remaining));
  }

  // Once finished, drain any trailing output written between the guest's log
  // read and its exit-file check, then read the final exit code. Each attempt
  // stays bounded by PROCESS_HTTP_TIMEOUT_MS and PROCESS_MAX_TRANSIENT_RETRIES
  // without misreporting an already-finished command as timed out.
  for (let drainPass = 0; drainPass < 10; drainPass += 1) {
    const trailing = await withTransientRetries(
      (attemptTimeoutMs) =>
        request<MarProcessLogs>(
          sandbox.config,
          `${processPath}/logs?stdout_offset=${stdoutOffset}&stderr_offset=${stderrOffset}`,
          { method: 'GET' },
          attemptTimeoutMs,
        ),
      Number.POSITIVE_INFINITY,
      timeoutMs,
    );
    if (trailing.stdout) {
      stdout += trailing.stdout;
      options.onStdout?.(trailing.stdout);
    }
    if (trailing.stderr) {
      stderr += trailing.stderr;
      options.onStderr?.(trailing.stderr);
    }
    const advanced = trailing.next_stdout_offset > stdoutOffset || trailing.next_stderr_offset > stderrOffset;
    stdoutOffset = trailing.next_stdout_offset;
    stderrOffset = trailing.next_stderr_offset;
    if (!trailing.stdout && !trailing.stderr && !advanced) break;
  }

  const info = await withTransientRetries(
    (attemptTimeoutMs) =>
      request<MarProcessInfo>(
        sandbox.config,
        processPath,
        { method: 'GET' },
        attemptTimeoutMs,
      ),
    Number.POSITIVE_INFINITY,
    timeoutMs,
  );
  if (info.termination?.timed_out) {
    throw new CommandTimeoutError(timeoutMs);
  }
  return {
    stdout,
    stderr,
    exitCode: info.exit_code ?? 1,
    durationMs: performance.now() - started,
  };
}

// The connections a burst opens belong to the process, not to one provider
// object, so the count is shared; the limit is the caller's own.
let inFlight = 0;
const queued: Array<() => void> = [];

/**
 * Waits for room among the in-flight requests, or for the grace period,
 * whichever comes first.
 */
async function takeRequestSlot(limit: number): Promise<void> {
  if (inFlight < limit) {
    inFlight += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    const proceed = () => {
      clearTimeout(timer);
      const waiting = queued.indexOf(proceed);
      if (waiting >= 0) queued.splice(waiting, 1);
      resolve();
    };
    const timer = setTimeout(proceed, REQUEST_QUEUE_GRACE_MS);
    // Node keeps the process alive for a pending timer it does not need to.
    (timer as unknown as { unref?: () => void }).unref?.();
    queued.push(proceed);
  });
  inFlight += 1;
}

function releaseRequestSlot(): void {
  inFlight -= 1;
  queued.shift()?.();
}

function env(name: string): string | undefined {
  return typeof process === 'undefined' ? undefined : process.env?.[name];
}

function resolvedConfig(config: MosaicConfig): Required<MosaicConfig> {
  const baseUrl = config.baseUrl || env('MOSAIC_API_URL') || '';
  if (!baseUrl) {
    throw new Error('Missing Mosaic API URL. Provide baseUrl or set MOSAIC_API_URL.');
  }
  return {
    baseUrl: baseUrl.replace(/\/$/, ''),
    apiKey: config.apiKey || env('MOSAIC_API_TOKEN') || '',
    template: config.template || 'node-20',
    memoryMb: config.memoryMb ?? 4096,
    vcpu: config.vcpu ?? 2,
    requestTimeoutMs: config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxConcurrentRequests: config.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
    networkEnabled: config.networkEnabled ?? true,
    previewExpiresInSeconds: config.previewExpiresInSeconds ?? 3600,
    sizeTemplates: config.sizeTemplates ?? {},
  };
}

async function request<T>(
  config: MosaicConfig,
  path: string,
  init: RequestInit = {},
  timeoutMs?: number,
): Promise<T> {
  const resolved = resolvedConfig(config);
  // The slot is taken before the deadline starts, so time spent queueing is
  // not charged against the caller's timeout.
  await takeRequestSlot(resolved.maxConcurrentRequests);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Mosaic API request timed out')),
    timeoutMs ?? resolved.requestTimeoutMs,
  );
  const upstreamSignal = init.signal;
  const abort = () => controller.abort(upstreamSignal?.reason);
  upstreamSignal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(`${resolved.baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
        ...init.headers,
      },
    });
    const body = await response.text();
    if (!response.ok) {
      let detail = body;
      try {
        const parsed = JSON.parse(body);
        // The gateway names the remedy in `message`; `error` alone is a code.
        detail = [parsed.error, parsed.message, parsed.remediation].filter(Boolean).join(': ') || body;
      } catch {
        // Keep the response body as the diagnostic.
      }
      throw new MosaicApiError(response.status, `Mosaic API request failed (${response.status}): ${detail}`);
    }
    return (body ? JSON.parse(body) : undefined) as T;
  } finally {
    releaseRequestSlot();
    clearTimeout(timer);
    upstreamSignal?.removeEventListener('abort', abort);
  }
}

function isStockTemplate(value: string): boolean {
  return (STOCK_TEMPLATES as readonly string[]).includes(value);
}

function memoryFor(config: Required<MosaicConfig>, options?: CreateInstanceOptions): number {
  return options?.memoryMb ?? options?.memoryMiB ?? options?.memMiB ?? options?.memory ?? config.memoryMb;
}

function vcpuFor(config: Required<MosaicConfig>, options?: CreateInstanceOptions): number {
  return options?.vcpus ?? options?.cpus ?? options?.cpu ?? config.vcpu;
}

/**
 * Mosaic boots either a stock template or one of the caller's own
 * environments, which are named. ComputeSDK spells the second one three ways
 * — `snapshotId`, `image`, or a `templateId` that is not stock — and they all
 * mean the same request here.
 */
function bootFrom(
  config: Required<MosaicConfig>,
  options?: CreateInstanceOptions,
): { template?: string; snapshot_id?: string } {
  const environment =
    options?.snapshotId ||
    options?.image ||
    (options?.templateId && !isStockTemplate(options.templateId) ? options.templateId : undefined);
  if (environment) return { snapshot_id: environment };
  if (options?.templateId) return { template: options.templateId };
  if (options?.runtime === 'python') return { template: 'python-3.11' };
  if (options?.runtime === 'node') return { template: 'node-20' };
  return isStockTemplate(config.template)
    ? { template: config.template }
    : { snapshot_id: config.template };
}

function sandboxHandle(fields: Omit<MosaicSandbox, 'pause' | 'resume'>): MosaicSandbox {
  const path = `/v1/sandboxes/${encodeURIComponent(fields.id)}`;
  const sandbox: MosaicSandbox = {
    ...fields,
    pause: async (options) => {
      await request<unknown>(fields.config, `${path}/pause`, {
        method: 'POST',
        body: JSON.stringify(options?.killProcesses ? { kill_processes: true } : {}),
      });
      sandbox.state = 'paused';
    },
    resume: async () => {
      await request<unknown>(fields.config, `${path}/resume`, { method: 'POST', body: '{}' });
      sandbox.state = 'running';
    },
  };
  return sandbox;
}

function fromInfo(config: MosaicConfig, info: MarVmInfo): MosaicSandbox {
  return sandboxHandle({
    id: info.id,
    template: info.template,
    memoryMb: info.memory_mb,
    vcpu: info.vcpu,
    state: info.state,
    createdAt: new Date(),
    config,
  });
}

function asSnapshot(info: MarSnapshotInfo): MosaicSnapshot {
  return {
    id: info.id,
    provider: PROVIDER,
    createdAt: new Date(Math.round(info.created_at_ns / 1_000_000)),
    metadata: {
      ...(info.name ? { name: info.name } : {}),
      template: info.template,
      memoryMb: info.memory_mb,
      vcpu: info.vcpu,
      ...(info.source_image ? { sourceImage: info.source_image } : {}),
      ...(info.source_image_digest ? { sourceImageDigest: info.source_image_digest } : {}),
    },
  };
}

function commandWithOptions(command: string, options?: RunCommandOptions): string {
  let result = command;
  if (options?.cwd) result = `cd "${escapeShellArg(options.cwd)}" && ${result}`;
  if (options?.env && Object.keys(options.env).length > 0) {
    const assignments = Object.entries(options.env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${JSON.stringify(key)}`);
      }
      return `${key}="${escapeShellArg(value)}"`;
    });
    // Exported first, so every part of a compound command (and the cd) sees them.
    result = `export ${assignments.join(' ')}; ${result}`;
  }
  return result;
}

async function exec(
  sandbox: MosaicSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const started = performance.now();
  const httpTimeoutMs = options?.timeout
    ? options.timeout + COMMAND_HTTP_TIMEOUT_BUFFER_MS
    : undefined;
  const result = await request<MarExecResponse>(
    sandbox.config,
    `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/exec`,
    {
      method: 'POST',
      body: JSON.stringify({
        cmd: commandWithOptions(command, options),
        ...(options?.timeout ? { timeout_ms: options.timeout } : {}),
      }),
    },
    httpTimeoutMs,
  );
  options?.onStdout?.(result.stdout);
  options?.onStderr?.(result.stderr);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exit_code,
    durationMs: performance.now() - started,
  };
}

/**
 * The files API is scoped to /workspace, where a sandbox's work belongs and
 * where it is fastest and binary-safe. Anything outside it — /tmp, /etc — is
 * still a legitimate place for a command to have written, so those paths go
 * through the shell instead of failing.
 */
function inWorkspace(path: string): boolean {
  return !path.startsWith('/') || path === WORKSPACE || path.startsWith(`${WORKSPACE}/`);
}

function filesPath(sandbox: MosaicSandbox, suffix: string): string {
  return `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files${suffix}`;
}

/** Reads through the files API in 8 MiB ranges, pinned to the first range's version. */
async function readViaFilesApi(sandbox: MosaicSandbox, path: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let offset = 0;
  let version: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ path, offset: String(offset), length: String(FILE_CHUNK_BYTES) });
    if (version) query.set('version', version);
    const range = await request<{ content_base64: string; size: number; total_size?: number; version?: string; eof?: boolean }>(
      sandbox.config,
      filesPath(sandbox, `/content?${query}`),
      { method: 'GET' },
    );
    const bytes = Buffer.from(range.content_base64, 'base64');
    parts.push(bytes);
    offset += bytes.length;
    version = range.version ?? version;
    const done = range.eof ?? (range.total_size === undefined || offset >= range.total_size);
    if (done || bytes.length === 0) break;
  }
  return Buffer.concat(parts);
}

async function putFile(sandbox: MosaicSandbox, path: string, bytes: Buffer): Promise<void> {
  await request<void>(sandbox.config, filesPath(sandbox, '/content'), {
    method: 'PUT',
    body: JSON.stringify({ path, content_base64: bytes.toString('base64'), create_parents: true }),
  });
}

type Exec = (sandbox: MosaicSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

async function shell(
  runCommand: Exec,
  sandbox: MosaicSandbox,
  command: string,
  failure: string,
): Promise<string> {
  const result = await runCommand(sandbox, command);
  if (result.exitCode !== 0) {
    throw new Error(`${failure}: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  }
  return result.stdout;
}

function sizeTemplateOf(config: MosaicConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? MOSAIC_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() !== '' ? name : undefined;
}

/**
 * Stock templates serve 1/2048, 2/4096 and 4/8192; `base` also serves 8/16384
 * and 16/32768. A snapshot or environment restores at its captured shape.
 */
function resolveSize(config: MosaicConfig, profile: InstanceSizeProfile, options?: CreateInstanceOptions): InstanceSizeSupport {
  for (const field of ['vcpu', 'memory_mb', 'memoryMB']) {
    if ((options as Record<string, unknown> | undefined)?.[field] !== undefined) {
      throw new InstanceSizeError('conflict', `cannot combine sizeClass with native Mosaic ${field}`);
    }
  }
  if (profile.vcpus > MAX_SHAPE.vcpus || profile.memoryMiB > MAX_SHAPE.memoryMiB) {
    return { status: 'unsupported', reason: `Mosaic's largest shape is ${MAX_SHAPE.vcpus} vCPU / ${MAX_SHAPE.memoryMiB} MiB, below ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.` };
  }
  const restore = options?.snapshotId || options?.image ||
    (options?.templateId && !isStockTemplate(options.templateId) ? options.templateId : undefined);
  if (restore) {
    return { status: 'unsupported', reason: 'A Mosaic snapshot or environment restores at the shape it was captured at and cannot be resized; drop snapshotId/image/templateId to boot a standard size.' };
  }
  const shape = { vcpus: profile.vcpus, memoryMb: profile.memoryMiB };
  const sizeTemplate = sizeTemplateOf(config, profile.sizeClass);
  if (sizeTemplate) {
    if (options?.templateId) {
      return { status: 'unsupported', reason: `Mosaic stock templates have no ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB shape; drop templateId to boot the '${sizeTemplate}' size environment.` };
    }
    return { status: 'supported', nativeOptions: { templateId: sizeTemplate, ...shape } };
  }
  if (!CREATE_SHAPES.some(([vcpus, memoryMiB]) => vcpus === profile.vcpus && memoryMiB === profile.memoryMiB)) {
    return { status: 'unsupported', reason: `Mosaic has no ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB create shape (its smallest is 1 vCPU / 2048 MiB); set sizeTemplates.${profile.sizeClass} to an environment built at that shape.` };
  }
  const largeShape = profile.vcpus > 4;
  const runtimeTemplate = options?.runtime === 'python' || options?.runtime === 'node';
  if (options?.templateId) {
    if (largeShape && options.templateId !== LARGE_SHAPE_TEMPLATE) {
      return { status: 'unsupported', reason: `Mosaic template '${options.templateId}' serves only 1, 2 and 4 vCPU; use templateId '${LARGE_SHAPE_TEMPLATE}' for ${profile.vcpus} vCPU.` };
    }
    return { status: 'supported', nativeOptions: shape };
  }
  if (!runtimeTemplate && config.template !== undefined && config.template !== '' && !isStockTemplate(config.template)) {
    return { status: 'unsupported', reason: `The configured Mosaic environment '${config.template}' restores at the shape it was captured at; pass a stock templateId to boot a standard size.` };
  }
  if (!largeShape) return { status: 'supported', nativeOptions: shape };
  // `base` carries Node 22 and Python 3.11, so it also satisfies a runtime request.
  if (runtimeTemplate || !config.template || config.template === LARGE_SHAPE_TEMPLATE) {
    return { status: 'supported', nativeOptions: { templateId: LARGE_SHAPE_TEMPLATE, ...shape } };
  }
  return { status: 'unsupported', reason: `The configured Mosaic template '${config.template}' serves only 1, 2 and 4 vCPU; configure template '${LARGE_SHAPE_TEMPLATE}' or pass templateId '${LARGE_SHAPE_TEMPLATE}' for ${profile.vcpus} vCPU.` };
}

export const mosaic = defineProvider<MosaicSandbox, MosaicConfig, MosaicSnapshot, MosaicSnapshot>({
  name: PROVIDER,
  sizes: resolveSize,
  methods: {
    instances: {
      create: async (config, options) => {
        const resolved = resolvedConfig(config);
        const boot = bootFrom(resolved, options);
        const memoryMb = memoryFor(resolved, options);
        const vcpu = vcpuFor(resolved, options);
        const created = await request<MarCreateResponse>(
          config,
          '/v1/sandboxes',
          {
            method: 'POST',
            // ComputeSDK TTI measures create -> command-over-vsock. SSH setup
            // is benchmarked separately and must not contaminate this metric.
            body: JSON.stringify({
              ...boot,
              memory_mb: memoryMb,
              vcpu,
              enable_ssh: false,
              network_enabled: resolved.networkEnabled,
              ...(options?.metadata ? { metadata: options.metadata } : {}),
            }),
            signal: options?.signal,
          },
          options?.timeout,
        );
        const sandbox = sandboxHandle({
          id: created.id,
          template: boot.template ?? boot.snapshot_id ?? resolved.template,
          memoryMb,
          vcpu,
          state: created.state,
          createdAt: new Date(),
          config,
        });
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config, sandboxId) => {
        try {
          const info = await request<MarVmInfo>(config, `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, {
            method: 'GET',
          });
          return { instance: fromInfo(config, info), instanceId: sandboxId };
        } catch (error) {
          if (error instanceof MosaicApiError && (error.status === 400 || error.status === 404)) return null;
          throw error;
        }
      },

      list: async (config) => {
        const result = await request<{ sandboxes: MarVmInfo[] }>(config, '/v1/sandboxes', { method: 'GET' });
        return result.sandboxes.map((info) => ({ instance: fromInfo(config, info), instanceId: info.id,
        }));
      },

      destroy: async (config, sandboxId) => {
        try {
          await request<void>(config, `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, { method: 'DELETE' });
        } catch (error) {
          if (error instanceof MosaicApiError && (error.status === 400 || error.status === 404)) return;
          throw error;
        }
      },

      runCommand: async (sandbox, command, options): Promise<CommandResult> => {
        if (!options?.background) {
          if (options?.timeout !== undefined && options.timeout >= DETACHED_COMMAND_THRESHOLD_MS) {
            return execDetached(sandbox, command, options, options.timeout);
          }
          return exec(sandbox, command, options);
        }
        // exec waits for the command's whole process group, so a trailing `&`
        // hangs until the timeout; the shell tier launches it in its own
        // session and returns once it runs. Unlike a durable process (which
        // keeps the sandbox busy, so pause answers 409), it survives pause.
        const started = performance.now();
        const job = await startShellProcess(
          (script, runOptions) => exec(sandbox, script, runOptions),
          command,
          { cwd: options.cwd, env: options.env },
        );
        return {
          stdout: job.jobId,
          stderr: '',
          exitCode: 0,
          durationMs: performance.now() - started,
        };
      },

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        const info = await request<MarVmInfo>(
          sandbox.config,
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}`,
          { method: 'GET' },
        );
        return {
          id: info.id,
          provider: PROVIDER,
          status: info.state === 'running' ? 'running' : info.state === 'paused' ? 'stopped' : 'error',
          createdAt: sandbox.createdAt,
          timeout: resolvedConfig(sandbox.config).requestTimeoutMs,
          metadata: {
            template: info.template,
            memoryMb: info.memory_mb,
            vcpu: info.vcpu,
          },
        };
      },

      getUrl: async (sandbox, options): Promise<string> => {
        if (options.protocol && options.protocol !== 'https') {
          // Previews terminate TLS at Mosaic's edge; the guest port is plain HTTP.
          throw new Error(
            `Mosaic previews are served over https; ${options.protocol} was requested for port ${options.port}.`,
          );
        }
        const resolved = resolvedConfig(sandbox.config);
        const preview = await request<{ url: string }>(
          sandbox.config,
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/previews`,
          {
            method: 'POST',
            body: JSON.stringify({
              port: options.port,
              expires_in_seconds: resolved.previewExpiresInSeconds,
            }),
          },
        );
        return preview.url;
      },

      filesystem: {
        readFile: async (sandbox, path, runCommand): Promise<string> => {
          if (!inWorkspace(path)) {
            return shell(runCommand, sandbox, `cat "${escapeShellArg(path)}"`, `Failed to read ${path}`);
          }
          try {
            return (await readViaFilesApi(sandbox, path)).toString('utf8');
          } catch (error) {
            // The files API refuses to follow a symlink; the shell reads
            // through it, and reports a missing file the same way.
            if (!(error instanceof MosaicApiError) || error.status >= 500) throw error;
            return shell(runCommand, sandbox, `cat "${escapeShellArg(path)}"`, `Failed to read ${path}`);
          }
        },

        writeFile: async (sandbox, path, content, runCommand): Promise<void> => {
          const bytes = Buffer.from(content, 'utf8');
          const workspace = inWorkspace(path);
          if (!workspace && bytes.length <= INLINE_WRITE_MAX_BYTES) {
            const directory = path.slice(0, path.lastIndexOf('/')) || '/';
            await shell(
              runCommand,
              sandbox,
              `mkdir -p "${escapeShellArg(directory)}" && printf %s "${escapeShellArg(bytes.toString('base64'))}" | base64 -d > "${escapeShellArg(path)}"`,
              `Failed to write ${path}`,
            );
            return;
          }
          if (workspace && bytes.length <= FILE_CHUNK_BYTES) {
            await putFile(sandbox, path, bytes);
            return;
          }
          // Too big for one exec or one files request: upload the parts under
          // /workspace, then join them at the destination in the guest.
          const staging = `${WORKSPACE}/.computesdk-upload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
          const parts: string[] = [];
          try {
            for (let offset = 0; offset < bytes.length || parts.length === 0; offset += FILE_CHUNK_BYTES) {
              const part = `${staging}/${String(parts.length).padStart(6, '0')}`;
              await putFile(sandbox, part, bytes.subarray(offset, offset + FILE_CHUNK_BYTES));
              parts.push(part);
            }
            const absolute = path.startsWith('/') ? path : `${WORKSPACE}/${path}`;
            const directory = absolute.slice(0, absolute.lastIndexOf('/')) || '/';
            await shell(
              runCommand,
              sandbox,
              `mkdir -p "${escapeShellArg(directory)}" && cat "${escapeShellArg(staging)}"/* > "${escapeShellArg(absolute)}"`,
              `Failed to write ${path}`,
            );
          } finally {
            await runCommand(sandbox, `rm -rf "${escapeShellArg(staging)}"`).catch(() => undefined);
          }
        },

        mkdir: async (sandbox, path, runCommand): Promise<void> => {
          if (!inWorkspace(path)) {
            await shell(runCommand, sandbox, `mkdir -p "${escapeShellArg(path)}"`, `Failed to create ${path}`);
            return;
          }
          await request<void>(
            sandbox.config,
            `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files/mkdir`,
            { method: 'POST', body: JSON.stringify({ path, recursive: true }) },
          );
        },

        readdir: async (sandbox, path, runCommand): Promise<FileEntry[]> => {
          if (!inWorkspace(path)) {
            const listing = await shell(
              runCommand,
              sandbox,
              `ls -Ap --time-style=+%s -l "${escapeShellArg(path)}"`,
              `Failed to list ${path}`,
            );
            return listing
              .split('\n')
              .slice(1)
              .flatMap((line) => {
                const parts = line.trim().split(/\s+/);
                if (parts.length < 7) return [];
                const name = parts.slice(6).join(' ');
                return [
                  {
                    name: name.replace(/\/$/, ''),
                    type: name.endsWith('/') ? ('directory' as const) : ('file' as const),
                    size: Number.parseInt(parts[4], 10) || 0,
                    modified: new Date(Number.parseInt(parts[5], 10) * 1000),
                  },
                ];
              });
          }
          const listing = await request<{ entries: MarFileEntry[] }>(
            sandbox.config,
            `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(path)}`,
            { method: 'GET' },
          );
          return listing.entries.map((entry) => ({
            name: entry.name,
            type: entry.kind === 'directory' ? ('directory' as const) : ('file' as const),
            size: entry.size,
            modified: new Date(Math.round(entry.modified_at_ns / 1_000_000)),
          }));
        },

        exists: async (sandbox, path, runCommand): Promise<boolean> => {
          const result = await runCommand(
            sandbox,
            `test -e "${escapeShellArg(path)}"`,
          );
          return result.exitCode === 0;
        },

        remove: async (sandbox, path, runCommand): Promise<void> => {
          if (!inWorkspace(path)) {
            await shell(runCommand, sandbox, `rm -rf "${escapeShellArg(path)}"`, `Failed to remove ${path}`);
            return;
          }
          await request<void>(
            sandbox.config,
            `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files/content?path=${encodeURIComponent(path)}&recursive=true`,
            { method: 'DELETE' },
          );
        },
      },

      getInstance: (sandbox) => sandbox,

      pause: (sandbox) => sandbox.pause(),
      resume: async (sandbox) => {
        await sandbox.resume();
      },
      pauseCapabilities: { memory: true },
    },

    snapshot: {
      // A checkpoint captures memory and the whole disk (including /tmp, which
      // is not a tmpfs) while the source keeps running.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: async (config, sandboxId, options?: CreateSnapshotOptions) => {
        const snapshot = await request<MarSnapshotInfo>(
          config,
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`,
          { method: 'POST', body: JSON.stringify(options?.name ? { name: options.name } : {}) },
        );
        return asSnapshot(snapshot);
      },

      list: async (config, options?: ListSnapshotsOptions) => {
        const result = await request<{ snapshots: MarSnapshotInfo[] }>(config, '/v1/snapshots', {
          method: 'GET',
        });
        const matching = options?.sandboxId
          ? result.snapshots.filter((snapshot) => snapshot.source_sandbox_id === options.sandboxId)
          : result.snapshots;
        const snapshots = matching.map(asSnapshot);
        return options?.limit ? snapshots.slice(0, options.limit) : snapshots;
      },

      delete: async (config, snapshotId) => {
        await request<void>(config, `/v1/snapshots/${encodeURIComponent(snapshotId)}`, { method: 'DELETE' });
      },
    },

    template: {
      /**
       * A Mosaic template is an environment built from a container image. The
       * build runs in a throwaway VM and takes minutes, so this polls the
       * operation the gateway returns; the environment it yields restores as
       * fast as a stock template.
       */
      create: async (config: MosaicConfig, options: MosaicTemplateOptions) => {
        if (!options.image) {
          throw new Error(
            'Mosaic builds a template from a container image: pass `image`, e.g. { name: "my-env", image: "python:3.12-slim" }.',
          );
        }
        let operation = await request<MarOperation>(config, '/v1/environments', {
          method: 'POST',
          body: JSON.stringify({
            image: options.image,
            name: options.name,
            ...(options.memoryMb !== undefined ? { memory_mb: options.memoryMb } : {}),
            ...(options.vcpu !== undefined ? { vcpu: options.vcpu } : {}),
            ...(options.retentionSeconds ? { retention_seconds: options.retentionSeconds } : {}),
            ...(options.registryUsername ? { registry_username: options.registryUsername } : {}),
            ...(options.registryPassword ? { registry_password: options.registryPassword } : {}),
          }),
        });
        const deadline = Date.now() + BUILD_TIMEOUT_MS;
        while (operation.status === 'pending' || operation.status === 'running') {
          if (Date.now() > deadline) {
            throw new Error(`Mosaic image build did not finish within ${BUILD_TIMEOUT_MS / 60_000} minutes.`);
          }
          await new Promise((resolve) => setTimeout(resolve, BUILD_POLL_INTERVAL_MS));
          operation = await request<MarOperation>(
            config,
            `/v1/operations/${encodeURIComponent(operation.id)}`,
            { method: 'GET' },
          );
        }
        if (operation.status === 'failed' || !operation.environment) {
          throw new Error(`Mosaic image build failed: ${operation.error || 'no environment was produced'}`);
        }
        return asSnapshot(operation.environment);
      },

      list: async (config, options?: ListTemplatesOptions) => {
        const result = await request<{ snapshots: MarSnapshotInfo[] }>(config, '/v1/snapshots', {
          method: 'GET',
        });
        const templates = result.snapshots.filter((snapshot) => snapshot.source_image).map(asSnapshot);
        return options?.limit ? templates.slice(0, options.limit) : templates;
      },

      delete: async (config, templateId) => {
        await request<void>(config, `/v1/snapshots/${encodeURIComponent(templateId)}`, { method: 'DELETE' });
      },
    },
  },
});

export default mosaic;
