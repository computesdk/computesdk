import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RequestQueue } from './request-queue.js';
import { defineProvider, escapeShellArg, isUnifiedVolumeMounts, lifetimeSeconds, resolveVolumeRef, startShellProcess } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  CreateVolumeOptions,
  FileEntry,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  ListVolumesOptions,
  RunCommandOptions,
  InstanceInfo,
  Volume,
} from '@computesdk/provider';
import {
  isOciImageRef,
  isStockTemplate,
  MOSAIC_SIZE_TEMPLATES,
  mosaicMetadata,
  mosaicSizes,
  PROVIDER,
  mosaicLifetime,
  mosaicCommandLimit,
  mosaicPauseCapabilities,
} from './metadata';
import type { MosaicConfig } from './metadata';

export { MOSAIC_SIZE_TEMPLATES, mosaicMetadata };
export type { MosaicConfig };
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 32;
const COMMAND_HTTP_TIMEOUT_BUFFER_MS = 5_000;
// Commands with a timeout at or above this threshold run as durable processes
// and are polled with transient-error retries so a dropped HTTP connection
// cannot abort a long build. Short commands keep synchronous /exec for 1-RTT
// latency.
const DETACHED_COMMAND_THRESHOLD_MS = 60_000;
/**
 * How long a finished detached command may keep draining before it returns.
 * Descendants it leaves running (e.g. `nohup … &`) keep `draining` true for
 * their lifetime; the synchronous path returns when the command itself exits.
 */
const DETACHED_DRAIN_GRACE_MS = 2_000;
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
// The guest file API serves these roots only (mar-daemon normalize_scoped_path);
// anything else goes through the shell instead.
const FILE_API_ROOTS = ['/workspace', '/tmp', '/app', '/opt', '/mnt'];
const FILE_API_PREFIXES = ['/home/', '/shared/'];
/** One files-API read range carries at most 8 MiB; write in 6 MiB pieces below it. */
const FILE_CHUNK_BYTES = 8 * 1024 * 1024;
const FILE_WRITE_PIECE_BYTES = 6 * 1024 * 1024;
const FILE_MAX_BYTES = 256 * 1024 * 1024;
/** Exec bodies are capped at 64 KiB; a shell write above this stages through /tmp. */
const INLINE_WRITE_MAX_BYTES = 32 * 1024;


export interface MosaicSandbox {
  id: string;
  template: string;
  memoryMb: number;
  vcpu: number;
  state: string;
  createdAt: Date;
  config: MosaicConfig;
  /** The `max_lifetime_seconds` deadline this sandbox was created with, in ms; 0 = none. */
  lifetimeMs: number;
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

interface MarVolumeInfo {
  name: string;
  mount_path?: string;
  created_at?: string;
  objects?: number;
  size_bytes?: number;
}

export interface MosaicVolume extends Volume {
  id: string;
  name: string;
  mountPath: string;
  createdAt?: string;
  objects?: number;
  sizeBytes?: number;
}

function asVolume(info: MarVolumeInfo): MosaicVolume {
  return {
    id: info.name,
    name: info.name,
    mountPath: info.mount_path ?? '/mnt/data',
    ...(info.created_at ? { createdAt: info.created_at } : {}),
    ...(info.objects !== undefined ? { objects: info.objects } : {}),
    ...(info.size_bytes !== undefined ? { sizeBytes: info.size_bytes } : {}),
    native: info,
  };
}

function mapVolumes(
  volumes: unknown,
): Array<{ name: string; mount_path: string; read_only: boolean }> | undefined {
  if (volumes === undefined) return undefined;
  if (Array.isArray(volumes) && volumes.length === 0) return undefined;
  if (isUnifiedVolumeMounts(volumes)) {
    return volumes.map((mount) => {
      const ref = resolveVolumeRef(mount.volume);
      const name = ref.name ?? ref.id;
      if (!name) {
        throw new Error('A Mosaic volume mount needs the volume name or id.');
      }
      return {
        name,
        mount_path: mount.mountPath,
        read_only: mount.readOnly === true,
      };
    });
  }
  return volumes as Array<{ name: string; mount_path: string; read_only: boolean }>;
}

function maxLifetimeSecondsFor(timeoutMs?: number): number | undefined {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return lifetimeSeconds(timeoutMs);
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

interface DetachedLogState {
  stdout: string;
  stderr: string;
  stdoutOffset: number;
  stderrOffset: number;
  finishedAt?: number;
  finished: boolean;
}

/**
 * Streams detached process logs over SSE (`/processes/{id}/stream`) to avoid
 * polling backoff latency. Returns `finished: false` on unsupported endpoints
 * or dropped streams so the caller can resume from the last offsets via `/logs`.
 */
async function streamDetachedLogs(
  sandbox: MosaicSandbox,
  processPath: string,
  options: RunCommandOptions,
  deadline: number,
  timeoutMs: number,
  state: Omit<DetachedLogState, 'finished'>,
): Promise<DetachedLogState> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new CommandTimeoutError(timeoutMs);
  }
  const resolved = resolvedConfig(sandbox.config);
  const controller = new AbortController();
  const drainGraceSentinel = Symbol('drain-grace');
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlineTimer = setTimeout(
    () => controller.abort(new CommandTimeoutError(timeoutMs)),
    remainingMs,
  );
  let { stdout, stderr, stdoutOffset, stderrOffset, finishedAt } = state;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let callbackError: unknown;
  let hasCallbackError = false;

  const armDrainTimer = () => {
    if (drainTimer !== undefined || finishedAt === undefined) return;
    const graceRemaining = DETACHED_DRAIN_GRACE_MS - (Date.now() - finishedAt);
    if (graceRemaining <= 0) {
      controller.abort(drainGraceSentinel);
      return;
    }
    drainTimer = setTimeout(() => controller.abort(drainGraceSentinel), graceRemaining);
  };

  try {
    const query = `stdout_offset=${stdoutOffset}&stderr_offset=${stderrOffset}`;
    const response = await fetch(`${resolved.baseUrl}${processPath}/stream?${query}`, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        accept: 'text/event-stream',
        ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
      },
    });
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || !contentType.toLowerCase().includes('text/event-stream') || !response.body) {
      await response.body?.cancel().catch(() => {});
      return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: false };
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n');
      } else if (done) {
        buffer += decoder.decode().replace(/\r\n/g, '\n');
      }

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');

        let eventName = '';
        const dataLines: string[] = [];
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5);
            dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
          }
        }
        if (eventName === 'error') {
          return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: false };
        }
        if ((eventName === '' || eventName === 'logs') && dataLines.length > 0) {
          let logs: MarProcessLogs;
          try {
            logs = JSON.parse(dataLines.join('\n')) as MarProcessLogs;
          } catch {
            return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: false };
          }
          stdoutOffset = logs.next_stdout_offset;
          stderrOffset = logs.next_stderr_offset;
          if (logs.stdout) {
            stdout += logs.stdout;
            try {
              options.onStdout?.(logs.stdout);
            } catch (err) {
              callbackError = err;
              hasCallbackError = true;
              throw err;
            }
          }
          if (logs.stderr) {
            stderr += logs.stderr;
            try {
              options.onStderr?.(logs.stderr);
            } catch (err) {
              callbackError = err;
              hasCallbackError = true;
              throw err;
            }
          }

          if (logs.state === 'finished') {
            if (!logs.draining) {
              return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: true };
            }
            finishedAt ??= Date.now();
            if (Date.now() - finishedAt >= DETACHED_DRAIN_GRACE_MS) {
              return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: true };
            }
            armDrainTimer();
          }
        }
      }

      if (done) {
        const finished = finishedAt !== undefined && Date.now() - finishedAt >= DETACHED_DRAIN_GRACE_MS;
        return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished };
      }
    }
  } catch (error) {
    if (hasCallbackError) {
      throw callbackError;
    }
    if (controller.signal.aborted) {
      if (controller.signal.reason === drainGraceSentinel) {
        return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: true };
      }
      if (controller.signal.reason instanceof CommandTimeoutError || Date.now() >= deadline) {
        throw new CommandTimeoutError(timeoutMs);
      }
    }
    if (error instanceof CommandTimeoutError) throw error;
    return { stdout, stderr, stdoutOffset, stderrOffset, finishedAt, finished: false };
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
    }
    clearTimeout(deadlineTimer);
    if (drainTimer !== undefined) clearTimeout(drainTimer);
  }
}

type StreamExecAttempt =
  | { kind: 'completed'; stdout: string; stderr: string; exitCode: number }
  | { kind: 'interrupted'; processId: string; stdout: string; stderr: string }
  | { kind: 'unsupported' };

const STREAM_EXEC_UNSUPPORTED_STATUSES = new Set([400, 404, 405, 415]);

async function readApiError(response: Response): Promise<MosaicApiError> {
  const body = await response.text().catch(() => '');
  let detail = body || response.statusText;
  try {
    const parsed = JSON.parse(body) as { error?: string; message?: string; remediation?: string };
    detail = [parsed.error, parsed.message, parsed.remediation].filter(Boolean).join(': ') || detail;
  } catch {
    // Keep the response body as the diagnostic.
  }
  return new MosaicApiError(
    response.status,
    `Mosaic API request failed (${response.status}): ${detail}`,
  );
}

/**
 * Runs a command over Mosaic's streaming `/exec` endpoint (`stream: true`),
 * falling back to `/processes` when unsupported or interrupted after start.
 */
async function execStreaming(
  sandbox: MosaicSandbox,
  cmd: string,
  options: RunCommandOptions,
  deadline: number,
  timeoutMs: number,
  idempotencyKey: string,
): Promise<StreamExecAttempt> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw new CommandTimeoutError(timeoutMs);
  }
  const resolved = resolvedConfig(sandbox.config);
  const controller = new AbortController();
  const deadlineTimer = setTimeout(
    () => controller.abort(new CommandTimeoutError(timeoutMs)),
    remainingMs,
  );
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let detachDeadlineListener: (() => void) | undefined;
  let processId: string | undefined;
  let stdout = '';
  let stderr = '';
  let callbackError: unknown;
  let hasCallbackError = false;

  const invokeCallback = (cb: ((chunk: string) => void) | undefined, chunk: string) => {
    if (!cb) return;
    try {
      cb(chunk);
    } catch (err) {
      callbackError = err;
      hasCallbackError = true;
      throw err;
    }
  };

  try {
    const start = await withTransientRetries<
      { kind: 'response'; response: Response } | { kind: 'unsupported' }
    >(
      async (attemptTimeoutMs) => {
        if (controller.signal.aborted) {
          throw new CommandTimeoutError(timeoutMs);
        }
        const attemptController = new AbortController();
        const onDeadlineAbort = () => attemptController.abort(controller.signal.reason);
        controller.signal.addEventListener('abort', onDeadlineAbort, { once: true });
        const detach = () => controller.signal.removeEventListener('abort', onDeadlineAbort);
        const attemptTimer = setTimeout(
          () => attemptController.abort(new Error('Mosaic API request timed out')),
          attemptTimeoutMs,
        );
        try {
          const res = await fetch(
            `${resolved.baseUrl}/v1/sandboxes/${encodeURIComponent(sandbox.id)}/exec`,
            {
              method: 'POST',
              signal: attemptController.signal,
              headers: {
                'content-type': 'application/json',
                accept: 'text/event-stream',
                'idempotency-key': idempotencyKey,
                ...(resolved.apiKey ? { authorization: `Bearer ${resolved.apiKey}` } : {}),
              },
              body: JSON.stringify({
                cmd,
                timeout_ms: timeoutMs,
                stream: true,
              }),
            },
          );
          clearTimeout(attemptTimer);
          if (!res.ok) {
            const resProcessId = res.headers.get('x-mosaic-process-id') ?? undefined;
            if (resProcessId) {
              detach();
              return { kind: 'response', response: res };
            }
            if (STREAM_EXEC_UNSUPPORTED_STATUSES.has(res.status)) {
              await res.body?.cancel().catch(() => {});
              detach();
              return { kind: 'unsupported' };
            }
            const apiError = await readApiError(res);
            detach();
            if (isDetachedStartUnsupportedError(apiError)) {
              return { kind: 'unsupported' };
            }
            throw apiError;
          }
          detachDeadlineListener = detach;
          return { kind: 'response', response: res };
        } catch (err) {
          clearTimeout(attemptTimer);
          detach();
          if (controller.signal.aborted) {
            throw new CommandTimeoutError(timeoutMs);
          }
          throw err;
        }
      },
      deadline,
      timeoutMs,
      true,
    );
    if (start.kind === 'unsupported') {
      return { kind: 'unsupported' };
    }
    const response = start.response;
    const contentType = response.headers.get('content-type') ?? '';
    processId = response.headers.get('x-mosaic-process-id') ?? undefined;
    if (response.ok && contentType.toLowerCase().includes('application/json')) {
      const data = (await response.json().catch(() => null)) as MarExecResponse | null;
      if (data && typeof data.exit_code === 'number') {
        const out = data.stdout ?? '';
        const err = data.stderr ?? '';
        if (out) invokeCallback(options.onStdout, out);
        if (err) invokeCallback(options.onStderr, err);
        return { kind: 'completed', stdout: out, stderr: err, exitCode: data.exit_code };
      }
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (processId) {
        return { kind: 'interrupted', processId, stdout, stderr };
      }
      throw await readApiError(response);
    }
    if (!contentType.toLowerCase().includes('text/event-stream') || !response.body) {
      await response.body?.cancel().catch(() => {});
      if (processId) {
        return { kind: 'interrupted', processId, stdout, stderr };
      }
      throw new MosaicApiError(
        response.status,
        `Mosaic API streaming exec returned unexpected content-type: ${contentType || 'none'}`,
      );
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, '\n');
      } else if (done) {
        buffer += decoder.decode().replace(/\r\n/g, '\n');
      }

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');

        let eventName = '';
        const dataLines: string[] = [];
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5);
            dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
          }
        }
        if (dataLines.length === 0) continue;

        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
        } catch (err) {
          if (processId) {
            return { kind: 'interrupted', processId, stdout, stderr };
          }
          throw err;
        }

        if (eventName === 'start' && typeof payload.process_id === 'string') {
          processId = payload.process_id;
          continue;
        }
        if (eventName === 'stdout' && typeof payload.text === 'string') {
          stdout += payload.text;
          invokeCallback(options.onStdout, payload.text);
          continue;
        }
        if (eventName === 'stderr' && typeof payload.text === 'string') {
          stderr += payload.text;
          invokeCallback(options.onStderr, payload.text);
          continue;
        }
        if (eventName === 'exit') {
          const termination =
            payload.termination && typeof payload.termination === 'object'
              ? (payload.termination as { timed_out?: boolean })
              : undefined;
          if (
            payload.state === 'timed_out' ||
            payload.timed_out === true ||
            termination?.timed_out === true
          ) {
            processId = undefined;
            throw new CommandTimeoutError(timeoutMs);
          }
          const exitCode = typeof payload.exit_code === 'number' ? payload.exit_code : 1;
          return { kind: 'completed', stdout, stderr, exitCode };
        }
        if (eventName === 'error') {
          if (typeof payload.process_id === 'string') processId = payload.process_id;
          if (processId) {
            return { kind: 'interrupted', processId, stdout, stderr };
          }
          const message =
            typeof payload.message === 'string'
              ? payload.message
              : typeof payload.error === 'string'
                ? payload.error
                : 'Streaming exec failed';
          throw new MosaicApiError(502, `Mosaic API streaming exec failed: ${message}`);
        }
      }

      if (done) {
        if (processId) {
          return { kind: 'interrupted', processId, stdout, stderr };
        }
        throw new MosaicApiError(502, 'Mosaic API streaming exec ended before process start');
      }
    }
  } catch (error) {
    if (hasCallbackError) {
      if (processId) {
        await killProcessBestEffort(
          sandbox.config,
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/processes/${encodeURIComponent(processId)}`,
        );
      }
      throw callbackError;
    }
    if (controller.signal.aborted && (controller.signal.reason instanceof CommandTimeoutError || Date.now() >= deadline)) {
      if (processId) {
        await killProcessBestEffort(
          sandbox.config,
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/processes/${encodeURIComponent(processId)}`,
        );
      }
      throw new CommandTimeoutError(timeoutMs);
    }
    if (error instanceof CommandTimeoutError) {
      if (processId) {
        await killProcessBestEffort(
          sandbox.config,
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/processes/${encodeURIComponent(processId)}`,
        );
      }
      throw error;
    }
    if (error instanceof MosaicApiError) {
      throw error;
    }
    if (processId) {
      return { kind: 'interrupted', processId, stdout, stderr };
    }
    throw error;
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
    }
    detachDeadlineListener?.();
    clearTimeout(deadlineTimer);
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

  const streamedExec = await execStreaming(sandbox, cmd, options, deadline, timeoutMs, idempotencyKey);
  if (streamedExec.kind === 'completed') {
    return {
      stdout: streamedExec.stdout,
      stderr: streamedExec.stderr,
      exitCode: streamedExec.exitCode,
      durationMs: performance.now() - started,
    };
  }

  let processPath: string;
  let stdout = '';
  let stderr = '';
  let stdoutOffset = 0;
  let stderrOffset = 0;
  let idlePolls = 0;
  let finishedAt: number | undefined;
  let streamFinished = false;

  if (streamedExec.kind === 'interrupted') {
    processPath = `${basePath}/${encodeURIComponent(streamedExec.processId)}`;
    stdout = streamedExec.stdout;
    stderr = streamedExec.stderr;
    const encoder = new TextEncoder();
    stdoutOffset = encoder.encode(stdout).length;
    stderrOffset = encoder.encode(stderr).length;
  } else {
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
            'exec',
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

    processPath = `${basePath}/${encodeURIComponent(startedProcess.id)}`;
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
              'exec',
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

    try {
      const streamed = await streamDetachedLogs(
        sandbox,
        processPath,
        options,
        deadline,
        timeoutMs,
        { stdout, stderr, stdoutOffset, stderrOffset, finishedAt },
      );
      stdout = streamed.stdout;
      stderr = streamed.stderr;
      stdoutOffset = streamed.stdoutOffset;
      stderrOffset = streamed.stderrOffset;
      finishedAt = streamed.finishedAt;
      streamFinished = streamed.finished;
    } catch (error) {
      await killProcessBestEffort(sandbox.config, processPath);
      throw error;
    }
  }

  for (; !streamFinished;) {
    let logs: MarProcessLogs;
    try {
      logs = await withTransientRetries(
        (attemptTimeoutMs) =>
          request<MarProcessLogs>(
            sandbox.config,
            `${processPath}/logs?stdout_offset=${stdoutOffset}&stderr_offset=${stderrOffset}`,
            { method: 'GET' },
            attemptTimeoutMs,
            'exec',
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

    if (logs.state === 'finished') {
      if (!logs.draining) break;
      finishedAt ??= Date.now();
      if (Date.now() - finishedAt >= DETACHED_DRAIN_GRACE_MS) break;
    }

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
  // read and its exit-file check, and read the final exit code concurrently.
  // Each attempt stays bounded by PROCESS_HTTP_TIMEOUT_MS and
  // PROCESS_MAX_TRANSIENT_RETRIES without misreporting an already-finished
  // command as timed out.
  const drainTrailingLogs = async () => {
    for (let drainPass = 0; drainPass < 10; drainPass += 1) {
      const trailing = await withTransientRetries(
        (attemptTimeoutMs) =>
          request<MarProcessLogs>(
            sandbox.config,
            `${processPath}/logs?stdout_offset=${stdoutOffset}&stderr_offset=${stderrOffset}`,
            { method: 'GET' },
            attemptTimeoutMs,
            'exec',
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
  };

  const fetchFinalInfo = () =>
    withTransientRetries(
      (attemptTimeoutMs) =>
        request<MarProcessInfo>(
          sandbox.config,
          processPath,
          { method: 'GET' },
          attemptTimeoutMs,
          'exec',
        ),
      Number.POSITIVE_INFINITY,
      timeoutMs,
    );

  const [, info] = await Promise.all([drainTrailingLogs(), fetchFinalInfo()]);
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
const requestQueue = new RequestQueue();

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
    requestQueuePolicy: config.requestQueuePolicy ?? 'fifo',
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
  operation: 'other' | 'exec' = 'other',
): Promise<T> {
  const resolved = resolvedConfig(config);
  const upstreamSignal = init.signal ?? undefined;
  // The slot is taken before the deadline starts, so time spent queueing is
  // not charged against the caller's timeout.
  const releaseRequestSlot = await requestQueue.acquire(
    resolved.maxConcurrentRequests,
    operation === 'exec' && resolved.requestQueuePolicy === 'exec-first',
    upstreamSignal,
  );
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Mosaic API request timed out')),
    timeoutMs ?? resolved.requestTimeoutMs,
  );
  const abort = () => controller.abort(upstreamSignal?.reason);
  upstreamSignal?.addEventListener('abort', abort, { once: true });
  // The signal may have fired after the queue handed off its slot and before
  // this continuation installed its listener.
  if (upstreamSignal?.aborted) abort();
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

function memoryFor(config: Required<MosaicConfig>, options?: CreateInstanceOptions): number {
  return options?.memoryMb ?? options?.memoryMiB ?? options?.memMiB ?? options?.memory ?? config.memoryMb;
}

function vcpuFor(config: Required<MosaicConfig>, options?: CreateInstanceOptions): number {
  return options?.vcpus ?? options?.cpus ?? options?.cpu ?? config.vcpu;
}

/**
 * Mosaic boots a stock template, a named snapshot/environment (`snapshot_id`),
 * or a container image directly (`image`). Bare `options.image` names without
 * `:`, `/`, or `@` stay on `snapshot_id` for backward compatibility with named
 * environments.
 */
function bootFrom(
  config: Required<MosaicConfig>,
  options?: CreateInstanceOptions,
): { template?: string; snapshot_id?: string; image?: string } {
  if (options?.snapshotId) return { snapshot_id: options.snapshotId };
  const image = typeof options?.image === 'string' && options.image.trim().length > 0
    ? options.image.trim()
    : undefined;
  if (image) return isOciImageRef(image) ? { image } : { snapshot_id: image };
  if (options?.templateId) {
    return isStockTemplate(options.templateId)
      ? { template: options.templateId }
      : { snapshot_id: options.templateId };
  }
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
    lifetimeMs: 0,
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
    'exec',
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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

// Quotes a file path for the shell, expanding a leading `~` or `~/` to $HOME
// as an unquoted path would; `~user` stays literal.
function shellPath(path: string): string {
  if (path === '~') return '"$HOME"';
  if (path.startsWith('~/')) return `"$HOME"/${shellQuote(path.slice(2))}`;
  return shellQuote(path);
}

/**
 * The absolute path the file API would act on, or null when the path is one
 * the API refuses or would read differently from the shell, so the shell must
 * handle it. Relative paths resolve against /workspace, where commands run.
 */
export function fileApiPath(path: string): string | null {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) return null;
  if (path.startsWith('~') || path.endsWith('/') || path === '.' || path.endsWith('/.')) return null;
  const parts: string[] = [];
  for (const part of (path.startsWith('/') ? path : `/workspace/${path}`).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  const absolute = `/${parts.join('/')}`;
  // The guest links E2B's /home/user to /workspace but refuses it as a scope.
  if (absolute === '/home/user' || absolute.startsWith('/home/user/')) return null;
  const served = FILE_API_ROOTS.some((root) => absolute === root || absolute.startsWith(`${root}/`))
    || FILE_API_PREFIXES.some((prefix) => absolute.startsWith(prefix) && absolute.length > prefix.length);
  return served ? absolute : null;
}

function filesPath(sandbox: MosaicSandbox, suffix: string): string {
  return `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files${suffix}`;
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof MosaicApiError && error.status === 404 && /path_not_found/.test(error.message);
}

function isPathRefusalError(error: unknown): boolean {
  if (!(error instanceof MosaicApiError)) return false;
  if (error.status === 400) return true;
  if (error.status === 403) return !/insufficient_scope/.test(error.message);
  return false;
}

function isUnscopedFileError(error: unknown): boolean {
  return error instanceof MosaicApiError && error.status === 400 && /invalid_path on /.test(error.message);
}

async function routeFileOp<T>(
  path: string,
  native: (target: string) => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  const target = fileApiPath(path);
  if (!target) return fallback();
  try {
    return await native(target);
  } catch (error) {
    if (isUnscopedFileError(error)) return fallback();
    throw error;
  }
}

/** Reads through the files API in 8 MiB ranges, pinned to the first range's version. */
async function readViaFilesApi(sandbox: MosaicSandbox, path: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let offset = 0;
  let version: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ path, offset: String(offset), length: String(FILE_CHUNK_BYTES) });
    if (version) query.set('version', version);
    const range = await request<{ content_base64: string; size: number; offset?: number; total_size?: number; version?: string; eof?: boolean }>(
      sandbox.config,
      filesPath(sandbox, `/content?${query}`),
      { method: 'GET' },
    );
    const bytes = Buffer.from(range.content_base64, 'base64');
    if (version !== undefined && range.version !== undefined && range.version !== version) {
      throw new Error(`Failed to read ${path}: the file changed while it was read`);
    }
    parts.push(bytes);
    offset += bytes.length;
    version = range.version ?? version;
    const done = range.eof ?? (range.total_size === undefined || offset >= range.total_size);
    if (done || bytes.length === 0) break;
  }
  return Buffer.concat(parts);
}

/** Writes in place in 6 MiB pieces (truncating then appending) to preserve inode/owner/mode. */
async function writeViaFilesApi(sandbox: MosaicSandbox, path: string, bytes: Buffer): Promise<void> {
  if (bytes.length > FILE_MAX_BYTES) {
    throw new Error(`Failed to write ${path}: content is ${bytes.length} bytes; max is ${FILE_MAX_BYTES}`);
  }
  let offset = 0;
  do {
    const piece = bytes.subarray(offset, offset + FILE_WRITE_PIECE_BYTES);
    await request<void>(sandbox.config, filesPath(sandbox, '/content'), {
      method: 'PUT',
      body: JSON.stringify({
        path,
        content_base64: piece.toString('base64'),
        create_parents: true,
        ...(offset > 0 ? { append: true } : {}),
      }),
    });
    offset += FILE_WRITE_PIECE_BYTES;
  } while (offset < bytes.length);
}

async function listViaFilesApi(sandbox: MosaicSandbox, path: string): Promise<MarFileEntry[]> {
  const listing = await request<{ entries?: MarFileEntry[] }>(
    sandbox.config,
    filesPath(sandbox, `?${new URLSearchParams({ path })}`),
    { method: 'GET' },
  );
  return listing?.entries ?? [];
}

function withoutDirectorySuffix(path: string): string {
  for (let stripped = path; ;) {
    if (stripped.length > 1 && stripped.endsWith('/')) stripped = stripped.slice(0, -1);
    else if (stripped.endsWith('/.')) stripped = stripped.slice(0, -2);
    else return stripped;
  }
}

async function confirmedAbsent(sandbox: MosaicSandbox, target: string): Promise<boolean> {
  for (let path = target; ;) {
    const slash = path.lastIndexOf('/');
    const parent = fileApiPath(path.slice(0, slash) || '/');
    if (!parent) return false;
    try {
      const name = path.slice(slash + 1);
      return !(await listViaFilesApi(sandbox, parent)).some((entry) => entry.name === name);
    } catch (error) {
      if (!isMissingFileError(error)) return false;
      path = parent;
    }
  }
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

async function withStagingDirectory<T>(
  sandbox: MosaicSandbox,
  failure: string,
  runCommand: Exec,
  use: (staged: string) => Promise<T>,
): Promise<T> {
  const directory = (await shell(runCommand, sandbox, 'mktemp -d /tmp/.mosaic-stage-XXXXXXXX', failure)).trim();
  try {
    return await use(`${directory}/data`);
  } finally {
    await runCommand(sandbox, `rm -rf -- ${shellQuote(directory)}`).catch(() => undefined);
  }
}

export const mosaic = defineProvider<MosaicSandbox, MosaicConfig, MosaicSnapshot, MosaicSnapshot, MosaicVolume>({
  name: PROVIDER,
  sizes: mosaicSizes,
  methods: {
    instances: {
      create: async (config, options) => {
        const resolved = resolvedConfig(config);
        const boot = bootFrom(resolved, options);
        const memoryMb = memoryFor(resolved, options);
        const vcpu = vcpuFor(resolved, options);
        const volumes = mapVolumes(options?.volumes);
        const maxLifetimeSeconds = maxLifetimeSecondsFor(options?.timeout);
        const defaultCreateHttpTimeoutMs = boot.image ? 210_000 : DEFAULT_TIMEOUT_MS;
        // The sandbox lifetime is not an HTTP deadline; the create wait has its own.
        const createHttpTimeoutMs = config.requestTimeoutMs ?? defaultCreateHttpTimeoutMs;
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
              ...(volumes ? { volumes } : {}),
              ...(maxLifetimeSeconds !== undefined ? { max_lifetime_seconds: maxLifetimeSeconds } : {}),
            }),
            signal: options?.signal,
          },
          createHttpTimeoutMs,
        );
        const sandbox = sandboxHandle({
          id: created.id,
          template: boot.image ?? boot.template ?? boot.snapshot_id ?? resolved.template,
          memoryMb,
          vcpu,
          state: created.state,
          createdAt: new Date(),
          config,
          lifetimeMs: maxLifetimeSeconds !== undefined ? maxLifetimeSeconds * 1000 : 0,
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
          // The configured lifetime (max_lifetime_seconds), 0 when none.
          timeout: sandbox.lifetimeMs,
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
          const target = fileApiPath(path);
          if (!target) {
            return shell(runCommand, sandbox, `cat -- ${shellPath(path)}`, `Failed to read ${path}`);
          }
          try {
            return (await readViaFilesApi(sandbox, target)).toString('utf8');
          } catch (error) {
            // The files API refuses to follow a symlink or unscoped path; the
            // shell reads through it, and reports a missing file the same way.
            if (!(error instanceof MosaicApiError) || error.status >= 500) throw error;
            return shell(runCommand, sandbox, `cat -- ${shellPath(path)}`, `Failed to read ${path}`);
          }
        },

        writeFile: async (sandbox, path, content, runCommand): Promise<void> => {
          const bytes = Buffer.from(content, 'utf8');
          return routeFileOp(
            path,
            (target) => writeViaFilesApi(sandbox, target, bytes),
            async () => {
              const quoted = shellPath(path);
              const parent = `mkdir -p -- "$(dirname -- ${quoted})"`;
              if (bytes.length <= INLINE_WRITE_MAX_BYTES) {
                await shell(
                  runCommand,
                  sandbox,
                  `${parent} && printf %s ${shellQuote(bytes.toString('base64'))} | base64 -d > ${quoted}`,
                  `Failed to write ${path}`,
                );
                return;
              }
              await withStagingDirectory(sandbox, `Failed to write ${path}`, runCommand, async (staged) => {
                await writeViaFilesApi(sandbox, staged, bytes);
                await shell(
                  runCommand,
                  sandbox,
                  `${parent} && cat -- ${shellQuote(staged)} > ${quoted}`,
                  `Failed to write ${path}`,
                );
              });
            },
          );
        },

        mkdir: async (sandbox, path, runCommand): Promise<void> =>
          routeFileOp(
            path,
            async (target) => {
              await request<void>(sandbox.config, filesPath(sandbox, '/mkdir'), {
                method: 'POST',
                body: JSON.stringify({ path: target, recursive: true }),
              });
            },
            async () => {
              await shell(runCommand, sandbox, `mkdir -p -- ${shellPath(path)}`, `Failed to create ${path}`);
            },
          ),

        readdir: async (sandbox, path, runCommand): Promise<FileEntry[]> =>
          routeFileOp(
            path,
            async (target) =>
              (await listViaFilesApi(sandbox, target)).map((entry) => ({
                name: entry.name,
                type: entry.kind === 'directory' ? ('directory' as const) : ('file' as const),
                size: entry.size,
                modified: new Date(Math.round(entry.modified_at_ns / 1_000_000)),
              })),
            async () => {
              const listing = await withStagingDirectory(sandbox, `Failed to list ${path}`, runCommand, async (staged) => {
                const directory = staged.slice(0, staged.lastIndexOf('/'));
                await shell(
                  runCommand,
                  sandbox,
                  `CDPATH= cd -P -- ${shellPath(path)} && find . -mindepth 1 -maxdepth 1 ! -samefile ${shellQuote(directory)} `
                  + `-printf '%y\\t%s\\t%T@\\t%f\\0' > ${shellQuote(staged)}`,
                  `Failed to list ${path}`,
                );
                return (await readViaFilesApi(sandbox, staged)).toString('utf8');
              });
              return listing.split('\0').filter(Boolean).map((line): FileEntry => {
                const [kind, size, modified, ...name] = line.split('\t');
                return {
                  name: name.join('\t'),
                  type: kind === 'd' ? 'directory' : 'file',
                  size: Number(size),
                  modified: new Date(Number(modified) * 1000),
                };
              }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
            },
          ),

        exists: async (sandbox, path, runCommand): Promise<boolean> =>
          routeFileOp(
            path,
            async (target) => {
              const slash = target.lastIndexOf('/');
              const parent = fileApiPath(target.slice(0, slash) || '/');
              try {
                if (parent) {
                  const name = target.slice(slash + 1);
                  return (await listViaFilesApi(sandbox, parent)).some((entry) => entry.name === name);
                }
                await listViaFilesApi(sandbox, target);
                return true;
              } catch (error) {
                if (isMissingFileError(error)) {
                  if (parent) return false;
                  return (await runCommand(sandbox, `test -e ${shellPath(path)}`)).exitCode === 0;
                }
                if (!isPathRefusalError(error)) throw error;
                return (await runCommand(sandbox, `test -e ${shellPath(path)}`)).exitCode === 0;
              }
            },
            async () => (await runCommand(sandbox, `test -e ${shellPath(path)}`)).exitCode === 0,
          ),

        remove: async (sandbox, path, runCommand): Promise<void> => {
          const native = async (target: string) => {
            try {
              await request<void>(
                sandbox.config,
                filesPath(sandbox, `/content?${new URLSearchParams({ path: target, recursive: 'true' })}`),
                { method: 'DELETE' },
              );
            } catch (error) {
              // Like `rm -rf`, removing a path that is already gone succeeds.
              if (await confirmedAbsent(sandbox, target)) return;
              throw error;
            }
          };
          const directory = withoutDirectorySuffix(path);
          if (directory !== path && fileApiPath(directory) === '/workspace') {
            return native('/workspace');
          }
          return routeFileOp(path, native, async () => {
            const quoted = shellPath(path);
            const guard = `if [ ! -L ${quoted} ] && [ ${quoted} -ef /workspace ]; `
              + `then echo 'rm: refusing to remove the workspace root' >&2; exit 1; fi; `;
            await shell(runCommand, sandbox, `${guard}rm -rf -- ${quoted}`, `Failed to remove ${path}`);
          });
        },
      },

      getInstance: (sandbox) => sandbox,

      pause: (sandbox) => sandbox.pause(),
      resume: async (sandbox) => {
        await sandbox.resume();
      },
      pauseCapabilities: mosaicPauseCapabilities,
      lifetime: mosaicLifetime,
      commandLimit: mosaicCommandLimit,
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

    volume: {
      create: async (config, options: CreateVolumeOptions) => {
        const info = await request<MarVolumeInfo>(config, '/v1/volumes', {
          method: 'POST',
          body: JSON.stringify({ name: options.name }),
        });
        return asVolume(info);
      },

      get: async (config, volumeIdOrName) => {
        try {
          const info = await request<MarVolumeInfo>(
            config,
            `/v1/volumes/${encodeURIComponent(volumeIdOrName)}`,
            { method: 'GET' },
          );
          return asVolume(info);
        } catch (error) {
          if (error instanceof MosaicApiError && error.status === 404) return null;
          throw error;
        }
      },

      list: async (config, options?: ListVolumesOptions) => {
        const result = await request<{ volumes?: MarVolumeInfo[] }>(config, '/v1/volumes', {
          method: 'GET',
        });
        const volumes = (result.volumes ?? []).map(asVolume);
        return options?.limit !== undefined ? volumes.slice(0, options.limit) : volumes;
      },

      delete: async (config, volumeIdOrName) => {
        try {
          await request<void>(
            config,
            `/v1/volumes/${encodeURIComponent(volumeIdOrName)}`,
            { method: 'DELETE' },
          );
        } catch (error) {
          if (error instanceof MosaicApiError && error.status === 404) return;
          throw error;
        }
      },
    },
  },
});

export default mosaic;
