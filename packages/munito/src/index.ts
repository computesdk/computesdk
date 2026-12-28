/**
 * Munito AI Provider - Factory-based Implementation
 *
 * EU Firecracker microVM sandboxes on Munito AI (https://munito.ai, https://docs.munito.ai/sandboxes).
 * Talks directly to the Munito Sandboxes REST API (`/sandboxes/v1`) with Node's built-in `fetch`
 * (and `node:https` for long-running/streaming exec requests past fetch's 300 s body timeout),
 * with zero external runtime dependencies.
 *
 * Commands run in `/bin/bash -lc` from `/workspace` unless `cwd` is given. Files use native
 * read/write/list/delete endpoints; `mkdir` and `exists` run shell commands.
 */

import {
  defineProvider,
  escapeShellArg,
  extendFromNowMs,
  lifetimeSeconds,
  TIMEOUT_EXIT_CODE,
} from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateTemplateOptions,
  FileEntry,
  InstanceInfo,
  ListTemplatesOptions,
  ProcessRuntimeOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import {
  MUNITO_BUILTIN_TEMPLATES,
  MUNITO_COMMAND_DEFAULT_MS,
  MUNITO_COMMAND_MAX_MS,
  MUNITO_DEFAULT_BASE_URL,
  MUNITO_DEFAULT_DISK_GIB,
  MUNITO_EPHEMERAL_MAX_LIFETIME_S,
  MUNITO_MAX_DISK_GIB,
  MUNITO_MAX_RESPONSE_BYTES,
  MUNITO_PRESETS,
  munitoCommandLimit,
  munitoLifetimeFor,
  munitoPauseCapabilities,
  munitoRegions,
  munitoSizes,
} from './metadata';
import type {
  MunitoConfig,
  MunitoCpuKind,
  MunitoPresetSize,
} from './metadata';

export {
  MUNITO_BUILTIN_TEMPLATES,
  MUNITO_COMMAND_DEFAULT_MS,
  MUNITO_COMMAND_MAX_MS,
  MUNITO_DEFAULT_BASE_URL,
  MUNITO_DEFAULT_DISK_GIB,
  MUNITO_DEFAULT_DISK_MIB,
  MUNITO_DEFAULT_LIFETIME_MS,
  MUNITO_EPHEMERAL_MAX_LIFETIME_MS,
  MUNITO_MAX_DISK_GIB,
  MUNITO_MAX_RESPONSE_BYTES,
  MUNITO_PERSISTENT_MAX_LIFETIME_MS,
  MUNITO_PRESETS,
  MUNITO_SIZES,
  MUNITO_TRIAL_MAX_LIFETIME_MS,
  munitoCommandLimit,
  munitoLifetime,
  munitoLifetimeFor,
  munitoMetadata,
  munitoPauseCapabilities,
  munitoRegions,
  munitoSizes,
} from './metadata';
export type {
  MunitoBuiltinTemplate,
  MunitoConfig,
  MunitoCpuKind,
  MunitoLifetimePlan,
  MunitoPresetSize,
  MunitoSizeMapping,
} from './metadata';

const API_PREFIX = '/sandboxes/v1';
const USER_AGENT = 'computesdk-munito/1.0.0';
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
const DEFAULT_SIGNED_URL_EXPIRES_S = 3_600;
const COMMAND_RESPONSE_GRACE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const BUILTIN_TEMPLATE_SET = new Set<string>(MUNITO_BUILTIN_TEMPLATES);

/** A sandbox record returned by `/sandboxes/v1/sandboxes`. */
export interface MunitoSandboxData {
  id: string;
  object?: 'sandbox';
  status: 'pending' | 'running' | 'paused' | 'stopped' | 'failed';
  template: string;
  size: string;
  vcpus: number;
  memory_mib: number;
  disk_gib: number;
  cpu_kind?: MunitoCpuKind;
  internet: boolean;
  persistent: boolean;
  metadata: Record<string, string>;
  /** Unix epoch seconds. */
  created_at: number;
  started_at?: number | null;
  /** Unix epoch seconds. */
  expires_at: number;
  ended_at?: number | null;
  end_reason?: 'deleted' | 'timeout' | 'error' | 'credits' | null;
  public_ports?: number[];
  hostname?: string | null;
  [key: string]: unknown;
}

/** Native handle wrapped by ComputeSDK's provider instance. */
export interface MunitoSandbox {
  id: string;
  data: MunitoSandboxData;
  apiKey: string;
  baseUrl: string;
  signedUrlExpiresInSeconds: number;
  readyTimeoutMs: number;
  maxResponseBytes: number;
}

/** A Munito template (built-in or workspace custom container image). */
export interface MunitoTemplate {
  id: string;
  name: string;
  builtin: boolean;
  status: 'building' | 'ready' | 'failed';
  image?: string | null;
  version?: number | null;
  createdAt?: Date;
  provider: 'munito';
}

export interface MunitoCreateTemplateOptions extends CreateTemplateOptions {
  /** Container image reference (linux/amd64), e.g. `node:22-slim`. */
  image?: string;
  /** Optional credentials for a private container registry. */
  registryAuth?: { username: string; password: string };
}

interface MunitoTemplateData {
  id: string;
  name: string;
  status: 'building' | 'ready' | 'failed';
  version?: number | null;
  image?: string | null;
  created_at?: number;
}

interface MunitoExecResultData {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  timed_out: boolean;
  truncated: boolean;
}

interface MunitoFileEntryData {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mode: number;
  modified_at: number;
}

interface Auth {
  apiKey: string;
  baseUrl: string;
  signedUrlExpiresInSeconds: number;
  readyTimeoutMs: number;
  maxResponseBytes: number;
}

type FsRunCommand = (sandbox: MunitoSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

/** Raised for non-2xx Munito API responses, retaining HTTP status and RFC 9457 error code. */
export class MunitoApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'MunitoApiError';
  }
}

export function resolveConfig(config: MunitoConfig = {}): Auth {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.MUNITO_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      'Missing Munito AI API key.\n\n' +
        'Create one at https://console.munito.ai\n' +
        'Then pass it: munito({ apiKey: "mto_..." })\n' +
        'Or set MUNITO_API_KEY in your environment.',
    );
  }
  const baseUrl = (config.baseUrl || env?.MUNITO_BASE_URL || MUNITO_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const signedUrlExpiresInSeconds = config.signedUrlExpiresInSeconds ?? DEFAULT_SIGNED_URL_EXPIRES_S;
  if (!Number.isSafeInteger(signedUrlExpiresInSeconds) || signedUrlExpiresInSeconds < 60 || signedUrlExpiresInSeconds > 7 * 86_400) {
    throw new Error(`Munito signedUrlExpiresInSeconds must be an integer between 60 and 604800, got ${config.signedUrlExpiresInSeconds}`);
  }
  const readyTimeoutMs = config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
    throw new Error(`Munito readyTimeoutMs must be a positive number of milliseconds, got ${config.readyTimeoutMs}`);
  }
  const maxResponseBytes = config.maxResponseBytes ?? MUNITO_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error(`Munito maxResponseBytes must be a positive integer, got ${config.maxResponseBytes}`);
  }
  return { apiKey, baseUrl, signedUrlExpiresInSeconds, readyTimeoutMs, maxResponseBytes };
}

function randomUUID(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

function tooLarge(what: string, maxBytes: number): Error {
  return new Error(`${what} exceeded ${maxBytes} bytes, the Munito adapter's maxResponseBytes limit`);
}

function parseApiError(text: string, fallback: string): { message: string; code?: string } {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const nested = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : undefined;
    const code = typeof parsed.code === 'string'
      ? parsed.code
      : typeof nested?.code === 'string'
        ? nested.code
        : undefined;
    const detail = typeof parsed.detail === 'string'
      ? parsed.detail
      : typeof parsed.message === 'string'
        ? parsed.message
        : typeof nested?.message === 'string'
          ? nested.message
          : typeof parsed.title === 'string'
            ? parsed.title
            : undefined;
    if (detail) return { message: detail, code };
  } catch {
    // Non-JSON error body; fall back to raw text.
  }
  return { message: text.trim() || fallback };
}

const ERROR_BODY_MAX_BYTES = 64 * 1024;

async function readCapped(
  res: Response,
  maxBytes: number,
  what: string,
  controller?: AbortController,
): Promise<Uint8Array> {
  const abortStream = async () => {
    controller?.abort();
    await res.body?.cancel().catch(() => {});
  };
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await abortStream();
    throw tooLarge(what, maxBytes);
  }
  if (!res.body) {
    const whole = new Uint8Array(await res.arrayBuffer());
    if (whole.byteLength > maxBytes) throw tooLarge(what, maxBytes);
    return whole;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      controller?.abort();
      await reader.cancel().catch(() => {});
      throw tooLarge(what, maxBytes);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function readErrorText(res: Response, maxBytes: number): Promise<string> {
  const cap = Math.min(maxBytes, ERROR_BODY_MAX_BYTES);
  if (!res.body) {
    const whole = new Uint8Array(await res.arrayBuffer());
    return new TextDecoder().decode(whole.subarray(0, cap));
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = cap - total;
    if (value.byteLength >= remaining) {
      parts.push(value.subarray(0, remaining));
      total += remaining;
      await reader.cancel().catch(() => {});
      break;
    }
    parts.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder().decode(out);
}

function requestSignal(timeoutMs: number): { controller: AbortController; signal: AbortSignal } {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
  return { controller, signal };
}

function authHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': USER_AGENT,
    ...extra,
  };
}

// JSON helper. Returns null on 404; enforces auth.maxResponseBytes before JSON.parse.
async function apiJson<T>(
  auth: Auth,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T | null> {
  const headers = authHeaders(auth.apiKey, {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...extraHeaders,
  });
  const { controller, signal } = requestSignal(REQUEST_TIMEOUT_MS);
  const res = await fetch(`${auth.baseUrl}${API_PREFIX}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.ok) {
    const text = await readErrorText(res, auth.maxResponseBytes);
    const err = parseApiError(text, res.statusText);
    throw new MunitoApiError(res.status, `Munito API error (${res.status}) on ${method} ${path}: ${err.message}`, err.code);
  }
  const text = new TextDecoder().decode(await readCapped(res, auth.maxResponseBytes, `${method} ${path}`, controller));
  return (text ? JSON.parse(text) : {}) as T;
}

function sandboxPath(id: string, suffix = ''): string {
  return `/sandboxes/${encodeURIComponent(id)}${suffix}`;
}

export function infoStatus(data: MunitoSandboxData): InstanceInfo['status'] {
  if (data.status === 'running' || data.status === 'pending') return 'running';
  if (data.status === 'failed') return 'error';
  return 'stopped';
}

function isGone(data: MunitoSandboxData): boolean {
  return data.status === 'stopped';
}

function toSandbox(auth: Auth, data: MunitoSandboxData): MunitoSandbox {
  return {
    id: data.id,
    data,
    apiKey: auth.apiKey,
    baseUrl: auth.baseUrl,
    signedUrlExpiresInSeconds: auth.signedUrlExpiresInSeconds,
    readyTimeoutMs: auth.readyTimeoutMs,
    maxResponseBytes: auth.maxResponseBytes,
  };
}

async function fetchSandbox(auth: Auth, id: string): Promise<MunitoSandboxData | null> {
  return apiJson<MunitoSandboxData>(auth, 'GET', sandboxPath(id));
}

async function waitForRunning(auth: Auth, initial: MunitoSandboxData): Promise<MunitoSandboxData> {
  if (initial.status === 'running') return initial;
  const deadline = Date.now() + auth.readyTimeoutMs;
  let current = initial;
  while (current.status === 'pending') {
    if (Date.now() >= deadline) {
      throw new Error(`Munito sandbox ${initial.id} did not become running within ${Math.round(auth.readyTimeoutMs / 1000)}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    const next = await fetchSandbox(auth, initial.id);
    if (!next || next.status === 'stopped') {
      throw new Error(`Munito sandbox ${initial.id} stopped while starting`);
    }
    current = next;
  }
  if (current.status === 'failed') {
    throw new Error(`Munito sandbox ${initial.id} failed to start`);
  }
  return current;
}

function parsePorts(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const ports = new Set<number>();
  for (const item of raw) {
    const port = typeof item === 'number' ? item : Number(item);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid Munito port ${String(item)}; ports must be integers from 1 to 65535`);
    }
    ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** Maps ComputeSDK create options onto `POST /sandboxes/v1/sandboxes`. */
export function createBody(config: MunitoConfig, options: CreateInstanceOptions = {}): Record<string, unknown> {
  if (options.snapshotId !== undefined) {
    throw new Error(
      'Munito does not support creating a sandbox from snapshotId. Use pause()/resume() on a persistent sandbox or custom templates instead.',
    );
  }
  if (options.image !== undefined) {
    throw new Error(
      'Munito boots sandboxes from templates rather than ad-hoc OCI images. Deploy the image with provider.template.create({ name, image }) and pass templateId.',
    );
  }

  const rec = options as Record<string, unknown>;
  const body: Record<string, unknown> = {};

  const template = (options.templateId ?? rec.template ?? config.template) as string | undefined;
  if (template !== undefined) body.template = template;

  const preset = rec.size as string | undefined;
  const vcpus = (rec.vcpus ?? rec.cpus ?? rec.cpu) as number | undefined;
  const memoryMiB = (rec.memory_mib ?? rec.memoryMiB ?? rec.memMiB ?? rec.memoryMb ?? rec.memory) as number | undefined;
  if (preset !== undefined && (vcpus !== undefined || memoryMiB !== undefined)) {
    throw new Error('Pass either Munito preset `size` or custom `vcpus` + `memory_mib`, not both.');
  }
  if (preset !== undefined) {
    if (!(preset in MUNITO_PRESETS)) {
      throw new Error(`Unknown Munito size '${preset}'; use one of ${Object.keys(MUNITO_PRESETS).join(', ')} or pass vcpus and memory_mib.`);
    }
    body.size = preset as MunitoPresetSize;
  } else if (vcpus !== undefined || memoryMiB !== undefined) {
    if (vcpus === undefined || memoryMiB === undefined) {
      throw new Error('Munito custom sizes require both `vcpus` and `memory_mib`.');
    }
    body.vcpus = vcpus;
    body.memory_mib = memoryMiB;
  }

  const diskGib = (rec.disk_gib ?? rec.diskGib) as number | undefined;
  if (diskGib !== undefined) {
    if (!Number.isInteger(diskGib) || diskGib < MUNITO_DEFAULT_DISK_GIB || diskGib > MUNITO_MAX_DISK_GIB) {
      throw new Error(`Munito disk_gib must be an integer from ${MUNITO_DEFAULT_DISK_GIB} to ${MUNITO_MAX_DISK_GIB}, got ${String(diskGib)}`);
    }
    body.disk_gib = diskGib;
  }

  const cpuKind = (rec.cpuKind ?? rec.cpu_kind ?? config.cpuKind) as MunitoCpuKind | undefined;
  if (cpuKind !== undefined) body.cpu_kind = cpuKind;

  if (rec.gpu !== undefined) body.gpu = rec.gpu;

  const timeoutMs = options.timeout ?? config.timeout;
  let timeoutSec: number | undefined;
  if (timeoutMs !== undefined) {
    timeoutSec = lifetimeSeconds(timeoutMs);
    body.timeout = timeoutSec;
  }

  const explicitPersistent =
    (rec.persistent as boolean | undefined) ??
    (options.ephemeral !== undefined ? !options.ephemeral : undefined) ??
    config.persistent;
  const networks = rec.networks as string[] | undefined;
  if (networks && networks.length > 0) body.networks = networks;
  if (typeof rec.hostname === 'string' && rec.hostname) body.hostname = rec.hostname;

  if (explicitPersistent !== undefined) {
    body.persistent = explicitPersistent;
  } else if (
    timeoutSec !== undefined &&
    timeoutSec > MUNITO_EPHEMERAL_MAX_LIFETIME_S &&
    rec.gpu === undefined &&
    (!networks || networks.length === 0)
  ) {
    // Paid non-persistent sandboxes cap at 24 h; upgrade to persistent automatically for >24 h requests.
    body.persistent = true;
  }

  const explicitInternet = (rec.internet as boolean | undefined) ?? config.internet;
  if (explicitInternet !== undefined) {
    body.internet = explicitInternet;
  } else if (rec.gpu === undefined) {
    body.internet = true;
  }

  const envs = {
    ...(options.envs ?? {}),
    ...((rec.env as Record<string, string> | undefined) ?? {}),
  };
  if (Object.keys(envs).length > 0) body.env = envs;

  if (options.metadata && Object.keys(options.metadata).length > 0) {
    body.metadata = Object.fromEntries(
      Object.entries(options.metadata).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
    );
  }

  const publicPorts = parsePorts(rec.publicPorts ?? rec.public_ports ?? rec.ports);
  if (publicPorts) body.public_ports = publicPorts;

  if (Array.isArray(rec.sshKeys ?? rec.ssh_keys)) {
    const keys = (rec.sshKeys ?? rec.ssh_keys) as string[];
    if (keys.length > 0) body.ssh_keys = keys;
  }

  return body;
}

function resolveExecTimeoutSeconds(timeoutMs?: number): number {
  const effectiveMs = Math.max(1_000, Math.min(MUNITO_COMMAND_MAX_MS, Math.ceil(timeoutMs ?? MUNITO_COMMAND_DEFAULT_MS)));
  return Math.max(1, Math.min(Math.floor(MUNITO_COMMAND_MAX_MS / 1000), Math.ceil(effectiveMs / 1000)));
}

function execBody(command: string, options: RunCommandOptions | undefined, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    command,
    timeout: resolveExecTimeoutSeconds(options?.timeout),
    stream,
  };
  if (options?.cwd) body.cwd = options.cwd;
  if (options?.env && Object.keys(options.env).length > 0) body.env = options.env;
  return body;
}

interface ExecStreamState {
  stdout: string;
  stderr: string;
  totalBytes: number;
  exitCode?: number;
  durationMs?: number;
  timedOut: boolean;
}

/** Parses one NDJSON line emitted by `POST /sandboxes/v1/sandboxes/{id}/exec` (`stream: true`). */
export function applyExecEventLine(
  line: string,
  state: ExecStreamState,
  maxBytes: number,
  options?: RunCommandOptions,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame: {
    type?: string;
    data?: string;
    exit_code?: number;
    duration_ms?: number;
    timed_out?: boolean;
    error?: { code?: string; message?: string };
  };
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (frame.type === 'stdout') {
    const chunk = frame.data ?? '';
    state.totalBytes += new TextEncoder().encode(chunk).byteLength;
    if (state.totalBytes > maxBytes) throw tooLarge('Munito command output', maxBytes);
    state.stdout += chunk;
    if (chunk) options?.onStdout?.(chunk);
  } else if (frame.type === 'stderr') {
    const chunk = frame.data ?? '';
    state.totalBytes += new TextEncoder().encode(chunk).byteLength;
    if (state.totalBytes > maxBytes) throw tooLarge('Munito command output', maxBytes);
    state.stderr += chunk;
    if (chunk) options?.onStderr?.(chunk);
  } else if (frame.type === 'exit') {
    state.exitCode = typeof frame.exit_code === 'number' ? frame.exit_code : 0;
    state.durationMs = typeof frame.duration_ms === 'number' ? frame.duration_ms : undefined;
    state.timedOut = frame.timed_out === true;
  } else if (frame.type === 'error') {
    throw new Error(`Munito command failed: ${frame.error?.message || frame.error?.code || 'unknown error'}`);
  }
}

/**
 * POSTs JSON to `/exec` over `node:https`/`node:http` in Node so long-running commands (>300 s)
 * are not cut off by Undici's `fetch` body timeout. Supports both single JSON replies and live
 * NDJSON streaming chunks.
 */
async function postExec(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  deadlineMs: number,
  maxBytes: number,
  onChunk?: (chunk: string) => void,
): Promise<{ status: number; text: string }> {
  const payload = JSON.stringify(body);
  const headers = authHeaders(apiKey, {
    'Content-Type': 'application/json',
    'Content-Length': String(new TextEncoder().encode(payload).length),
  });
  const isNode = typeof process !== 'undefined' && !!process.versions?.node;
  const lib = isNode
    ? await (url.startsWith('https:') ? import('node:https') : import('node:http')).catch(() => null)
    : null;

  if (lib) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let activeRes: { destroy(): void } | undefined;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
        activeRes?.destroy();
        req.destroy();
      };

      const req = lib.request(url, { method: 'POST', headers }, (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const decoder = new TextDecoder();
        const parts: Uint8Array[] = [];
        let total = 0;

        res.on('data', (chunk: Uint8Array) => {
          if (settled) return;
          if (onChunk && status >= 200 && status < 300) {
            try {
              onChunk(decoder.decode(chunk, { stream: true }));
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
            }
            return;
          }
          total += chunk.byteLength;
          if (total > maxBytes) {
            fail(tooLarge('Munito command response', maxBytes));
            return;
          }
          parts.push(chunk);
        });

        res.on('end', () => {
          if (settled) return;
          if (onChunk && status >= 200 && status < 300) {
            try {
              const tail = decoder.decode();
              if (tail) onChunk(tail);
              settled = true;
              resolve({ status, text: '' });
            } catch (err) {
              fail(err instanceof Error ? err : new Error(String(err)));
            }
            return;
          }
          settled = true;
          resolve({ status, text: Buffer.concat(parts).toString('utf8') });
        });

        res.on('error', (err) => fail(err));
      });

      req.setTimeout(deadlineMs, () => {
        fail(new Error(`Munito command timed out waiting for response after ${Math.round(deadlineMs / 1000)}s`));
      });
      req.on('error', (err) => fail(err));
      req.end(payload);
    });
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: payload,
    signal: AbortSignal.timeout(deadlineMs),
  });
  if (onChunk && res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk(decoder.decode(value, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) onChunk(tail);
    return { status: res.status, text: '' };
  }
  return {
    status: res.status,
    text: new TextDecoder().decode(await readCapped(res, maxBytes, 'Munito command response')),
  };
}

async function execForeground(
  sandbox: MunitoSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = Date.now();
  const body = execBody(command, options, false);
  const timeoutSec = body.timeout as number;
  const path = sandboxPath(sandbox.id, '/exec');
  const { status, text } = await postExec(
    `${sandbox.baseUrl}${API_PREFIX}${path}`,
    sandbox.apiKey,
    body,
    timeoutSec * 1000 + COMMAND_RESPONSE_GRACE_MS,
    sandbox.maxResponseBytes,
  );
  if (status === 404) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
  if (status < 200 || status >= 300) {
    const err = parseApiError(text, String(status));
    throw new MunitoApiError(status, `Munito API error (${status}) on POST ${path}: ${err.message}`, err.code);
  }
  const parsed = JSON.parse(text) as MunitoExecResultData;
  const exitCode = parsed.timed_out && parsed.exit_code === 0 ? TIMEOUT_EXIT_CODE : parsed.exit_code;
  return {
    stdout: parsed.stdout ?? '',
    stderr: parsed.stderr ?? '',
    exitCode,
    durationMs: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : Date.now() - startedAt,
  };
}

async function execStreaming(
  sandbox: MunitoSandbox,
  command: string,
  options: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = Date.now();
  const body = execBody(command, options, true);
  const timeoutSec = body.timeout as number;
  const path = sandboxPath(sandbox.id, '/exec');
  const state: ExecStreamState = { stdout: '', stderr: '', totalBytes: 0, timedOut: false };
  let buffer = '';

  const { status, text } = await postExec(
    `${sandbox.baseUrl}${API_PREFIX}${path}`,
    sandbox.apiKey,
    body,
    timeoutSec * 1000 + COMMAND_RESPONSE_GRACE_MS,
    sandbox.maxResponseBytes,
    (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        applyExecEventLine(line, state, sandbox.maxResponseBytes, options);
      }
    },
  );
  if (status === 404) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
  if (status < 200 || status >= 300) {
    const err = parseApiError(text, String(status));
    throw new MunitoApiError(status, `Munito API error (${status}) on POST ${path}: ${err.message}`, err.code);
  }
  if (buffer.trim()) {
    applyExecEventLine(buffer, state, sandbox.maxResponseBytes, options);
  }
  if (state.exitCode === undefined) {
    throw new Error(`Munito closed the command stream on sandbox ${sandbox.id} before emitting an exit event`);
  }
  const exitCode = state.timedOut && state.exitCode === 0 ? TIMEOUT_EXIT_CODE : state.exitCode;
  return {
    stdout: state.stdout,
    stderr: state.stderr,
    exitCode,
    durationMs: state.durationMs ?? Date.now() - startedAt,
  };
}

async function execBackground(
  sandbox: MunitoSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = Date.now();
  const body: Record<string, unknown> = { command };
  if (options?.cwd) body.cwd = options.cwd;
  if (options?.env && Object.keys(options.env).length > 0) body.env = options.env;
  if (options?.timeout !== undefined) body.timeout = lifetimeSeconds(options.timeout);
  const res = await apiJson(sandbox, 'POST', sandboxPath(sandbox.id, '/commands'), body);
  if (!res) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
  return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
}

function shellPath(filePath: string): string {
  return `"${escapeShellArg(filePath.startsWith('-') ? `./${filePath}` : filePath)}"`;
}

async function readFileNative(sandbox: MunitoSandbox, filePath: string): Promise<string> {
  const url = `${sandbox.baseUrl}${API_PREFIX}${sandboxPath(sandbox.id, `/files/content?path=${encodeURIComponent(filePath)}`)}`;
  const { controller, signal } = requestSignal(REQUEST_TIMEOUT_MS);
  const res = await fetch(url, {
    headers: authHeaders(sandbox.apiKey),
    signal,
  });
  if (!res.ok) {
    const text = await readErrorText(res, sandbox.maxResponseBytes);
    const err = parseApiError(text, res.statusText);
    throw new MunitoApiError(res.status, `Failed to read ${filePath}: ${err.message}`, err.code);
  }
  return new TextDecoder().decode(await readCapped(res, sandbox.maxResponseBytes, `File ${filePath}`, controller));
}

async function writeFileNative(sandbox: MunitoSandbox, filePath: string, content: string): Promise<void> {
  const url = `${sandbox.baseUrl}${API_PREFIX}${sandboxPath(sandbox.id, `/files/content?path=${encodeURIComponent(filePath)}`)}`;
  const bytes = new TextEncoder().encode(content);
  const res = await fetch(url, {
    method: 'PUT',
    headers: authHeaders(sandbox.apiKey, { 'Content-Type': 'application/octet-stream' }),
    body: bytes,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await readErrorText(res, sandbox.maxResponseBytes);
    const err = parseApiError(text, res.statusText);
    throw new MunitoApiError(res.status, `Failed to write ${filePath}: ${err.message}`, err.code);
  }
  await res.body?.cancel().catch(() => {});
}

async function readdirNative(sandbox: MunitoSandbox, dirPath: string): Promise<FileEntry[]> {
  const res = await apiJson<{ data?: MunitoFileEntryData[] }>(
    sandbox,
    'GET',
    sandboxPath(sandbox.id, `/files?path=${encodeURIComponent(dirPath)}`),
  );
  if (!res) throw new MunitoApiError(404, `Directory ${dirPath} not found in Munito sandbox ${sandbox.id}`);
  return (res.data ?? []).map((entry) => ({
    name: entry.name,
    type: entry.type === 'directory' ? ('directory' as const) : ('file' as const),
    size: entry.size,
    modified: new Date(entry.modified_at * 1000),
  }));
}

async function removeNative(sandbox: MunitoSandbox, targetPath: string): Promise<void> {
  await apiJson(
    sandbox,
    'DELETE',
    sandboxPath(sandbox.id, `/files?path=${encodeURIComponent(targetPath)}&recursive=true`),
  );
}

function toTemplate(row: MunitoTemplateData): MunitoTemplate {
  return {
    id: row.id,
    name: row.name,
    builtin: false,
    status: row.status,
    image: row.image,
    version: row.version,
    createdAt: row.created_at ? new Date(row.created_at * 1000) : undefined,
    provider: 'munito',
  };
}

function builtinTemplates(): MunitoTemplate[] {
  return MUNITO_BUILTIN_TEMPLATES.map((name) => ({
    id: name,
    name,
    builtin: true,
    status: 'ready',
    provider: 'munito',
  }));
}

const defineMunito = (factoryConfig: MunitoConfig) =>
  defineProvider<MunitoSandbox, MunitoConfig, MunitoTemplate, never>({
    name: 'munito',
    sizes: munitoSizes,
    regions: munitoRegions,
    methods: {
      instances: {
        lifetime: munitoLifetimeFor(factoryConfig),
        commandLimit: munitoCommandLimit,
        pauseCapabilities: munitoPauseCapabilities,

        create: async (config: MunitoConfig, options?: CreateInstanceOptions) => {
          const auth = resolveConfig(config);
          const created = await apiJson<MunitoSandboxData>(
            auth,
            'POST',
            '/sandboxes',
            createBody(config, options),
            { 'Idempotency-Key': randomUUID() },
          );
          if (!created?.id) throw new Error('Munito API returned no sandbox on create');
          let data: MunitoSandboxData;
          try {
            data = await waitForRunning(auth, created);
          } catch (error) {
            await apiJson(auth, 'DELETE', sandboxPath(created.id)).catch(() => {});
            throw error;
          }
          return { instance: toSandbox(auth, data), instanceId: data.id };
        },

        getById: async (config: MunitoConfig, instanceId: string) => {
          const auth = resolveConfig(config);
          const data = await fetchSandbox(auth, instanceId);
          return data && !isGone(data) ? { instance: toSandbox(auth, data), instanceId: data.id } : null;
        },

        list: async (config: MunitoConfig) => {
          const auth = resolveConfig(config);
          const out: Array<{ instance: MunitoSandbox; instanceId: string }> = [];
          let after: string | undefined;
          for (;;) {
            const qs = after ? `?limit=100&after=${encodeURIComponent(after)}` : '?limit=100';
            const res = await apiJson<{ data?: MunitoSandboxData[]; has_more?: boolean }>(auth, 'GET', `/sandboxes${qs}`);
            const rows = res?.data ?? [];
            for (const row of rows) {
              if (!isGone(row)) out.push({ instance: toSandbox(auth, row), instanceId: row.id });
            }
            if (!res?.has_more || rows.length === 0) break;
            const next = rows[rows.length - 1]!.id;
            if (next === after) {
              throw new Error('Munito list pagination cursor did not advance');
            }
            after = next;
          }
          return out;
        },

        destroy: async (config: MunitoConfig, instanceId: string) => {
          const auth = resolveConfig(config);
          await apiJson(auth, 'DELETE', sandboxPath(instanceId));
        },

        runCommand: async (sandbox: MunitoSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
          if (options?.background) return execBackground(sandbox, command, options);
          return execForeground(sandbox, command, options);
        },

        streamCommand: async (sandbox: MunitoSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> => {
          return execStreaming(sandbox, command, options);
        },

        getInfo: async (sandbox: MunitoSandbox): Promise<InstanceInfo> => {
          const data = (await fetchSandbox(sandbox, sandbox.id)) ?? { ...sandbox.data, status: 'stopped' as const };
          const timeoutMs =
            data.expires_at && data.created_at && data.expires_at > data.created_at
              ? (data.expires_at - data.created_at) * 1000
              : 0;
          return {
            id: sandbox.id,
            provider: 'munito',
            status: infoStatus(data),
            createdAt: new Date(data.created_at * 1000),
            timeout: timeoutMs,
            metadata: {
              status: data.status,
              template: data.template,
              size: data.size,
              vcpus: data.vcpus,
              memoryMiB: data.memory_mib,
              diskGiB: data.disk_gib,
              cpuKind: data.cpu_kind,
              internet: data.internet,
              persistent: data.persistent,
              expiresAt: data.expires_at ? new Date(data.expires_at * 1000).toISOString() : undefined,
              ...(data.end_reason ? { endReason: data.end_reason } : {}),
            },
          };
        },

        getUrl: async (
          sandbox: MunitoSandbox,
          options: { port: number; protocol?: string; public?: boolean },
        ): Promise<string> => {
          const port = options.port;
          if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`Invalid Munito port ${String(port)}; ports must be integers from 1 to 65535`);
          }
          let url: string | undefined;
          if (options.public === false) {
            const signed = await apiJson<{ url?: string }>(
              sandbox,
              'POST',
              sandboxPath(sandbox.id, `/ports/${port}/url`),
              { expires_in: sandbox.signedUrlExpiresInSeconds },
            );
            url = signed?.url;
          } else {
            const portInfo = await apiJson<{ url?: string }>(
              sandbox,
              'PUT',
              sandboxPath(sandbox.id, `/ports/${port}`),
              { public: true },
            );
            url = portInfo?.url;
          }
          if (!url) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
          if (options.protocol === 'ws' || options.protocol === 'wss') {
            return url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
          }
          return url;
        },

        getExpiresAt: async (sandbox: MunitoSandbox): Promise<Date | null> => {
          const data = await fetchSandbox(sandbox, sandbox.id);
          if (!data) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
          sandbox.data = data;
          return data.expires_at ? new Date(data.expires_at * 1000) : null;
        },

        extendLifetime: async (sandbox: MunitoSandbox, ms: number): Promise<void> => {
          const current = await fetchSandbox(sandbox, sandbox.id);
          if (!current) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
          if (!current.expires_at) return;
          const nextFromNowMs = extendFromNowMs(current.expires_at * 1000, ms);
          const updated = await apiJson<MunitoSandboxData>(
            sandbox,
            'POST',
            sandboxPath(sandbox.id, '/timeout'),
            { timeout: lifetimeSeconds(nextFromNowMs) },
          );
          if (!updated) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
          sandbox.data = updated;
        },

        pause: async (sandbox: MunitoSandbox): Promise<void> => {
          const updated = await apiJson<MunitoSandboxData>(sandbox, 'POST', sandboxPath(sandbox.id, '/pause'));
          if (!updated) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
          sandbox.data = updated;
        },

        resume: async (sandbox: MunitoSandbox): Promise<MunitoSandbox> => {
          const updated = await apiJson<MunitoSandboxData>(sandbox, 'POST', sandboxPath(sandbox.id, '/resume'), {});
          if (!updated) throw new MunitoApiError(404, `Munito sandbox ${sandbox.id} not found`);
          const running = await waitForRunning(sandbox, updated);
          sandbox.data = running;
          return toSandbox(sandbox, running);
        },

        getInstance: (sandbox: MunitoSandbox): MunitoSandbox => sandbox,

        filesystem: {
          readFile: async (sandbox: MunitoSandbox, filePath: string): Promise<string> => readFileNative(sandbox, filePath),
          writeFile: async (sandbox: MunitoSandbox, filePath: string, content: string): Promise<void> => writeFileNative(sandbox, filePath, content),
          mkdir: async (sandbox: MunitoSandbox, dirPath: string, run: FsRunCommand): Promise<void> => {
            const res = await run(sandbox, `mkdir -p ${shellPath(dirPath)}`);
            if (res.exitCode !== 0) {
              throw new Error(`Failed to create directory ${dirPath}: ${res.stderr.trim() || `exit code ${res.exitCode}`}`);
            }
          },
          readdir: async (sandbox: MunitoSandbox, dirPath: string): Promise<FileEntry[]> => readdirNative(sandbox, dirPath),
          exists: async (sandbox: MunitoSandbox, targetPath: string, run: FsRunCommand): Promise<boolean> => {
            const res = await run(sandbox, `test -e ${shellPath(targetPath)}`);
            return res.exitCode === 0;
          },
          remove: async (sandbox: MunitoSandbox, targetPath: string): Promise<void> => removeNative(sandbox, targetPath),
        },
      },

      template: {
        create: async (config: MunitoConfig, options: CreateTemplateOptions): Promise<MunitoTemplate> => {
          const auth = resolveConfig(config);
          const opts = options as MunitoCreateTemplateOptions;
          if (!opts.image) {
            throw new Error('Munito template.create requires an `image` (linux/amd64 container image, e.g. "node:22-slim").');
          }
          const body: Record<string, unknown> = { name: opts.name, image: opts.image };
          if (opts.registryAuth) body.registry_auth = opts.registryAuth;
          const created = await apiJson<MunitoTemplateData>(auth, 'POST', '/templates', body);
          if (!created?.id) throw new Error('Munito API returned no template on create');
          return toTemplate(created);
        },

        list: async (config: MunitoConfig, options?: ListTemplatesOptions): Promise<MunitoTemplate[]> => {
          const auth = resolveConfig(config);
          const builtins = builtinTemplates();
          const res = await apiJson<{ data?: MunitoTemplateData[] }>(auth, 'GET', '/templates');
          const custom = (res?.data ?? []).map(toTemplate);
          const all = [...builtins, ...custom];
          return options?.limit === undefined ? all : all.slice(0, Math.max(0, options.limit));
        },

        delete: async (config: MunitoConfig, templateId: string): Promise<void> => {
          if (BUILTIN_TEMPLATE_SET.has(templateId)) {
            throw new Error(`Munito built-in template '${templateId}' cannot be deleted.`);
          }
          const auth = resolveConfig(config);
          await apiJson(auth, 'DELETE', `/templates/${encodeURIComponent(templateId)}`);
        },
      },
    },
  });

/**
 * Create a Munito AI sandbox provider.
 *
 * @example
 * ```typescript
 * import { munito } from '@computesdk/munito';
 *
 * const provider = munito({ apiKey: process.env.MUNITO_API_KEY });
 * const sandbox = await provider.instances.create({ sizeClass: 'md' });
 * const result = await sandbox.runCommand('echo "Hello from Munito!"');
 * await sandbox.destroy();
 * ```
 */
export const munito = (config: MunitoConfig & ProcessRuntimeOptions = {}) => defineMunito(config)(config);

export default munito;
