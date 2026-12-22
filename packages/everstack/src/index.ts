/**
 * Everstack Provider - Factory-based Implementation
 *
 * Firecracker microVM sandboxes on Everstack (https://everstack.ai). Everstack's sandbox API is a small JSON surface on
 * each organization's instance host, so this package talks to it with `fetch` and has no SDK dependency.
 *
 * Commands run through `sh -c` as root, from /workspace unless a `cwd` is given. Files are read and written through the
 * API's file endpoints; mkdir, readdir, exists and remove run as shell commands.
 */

import { defineProvider, escapeShellArg } from '@computesdk/provider';
import {
  EVERSTACK_COMMAND_DEFAULT_MS,
  EVERSTACK_COMMAND_MAX_MS,
  EVERSTACK_DISK_MIB,
  EVERSTACK_MACHINES,
  EVERSTACK_MAX_RESPONSE_BYTES,
  everstackCommandLimit,
  everstackLifetime,
  everstackPauseCapabilities,
  everstackSizes,
} from './metadata';
import type { EverstackConfig, EverstackMachineSize } from './metadata';

export { EVERSTACK_MACHINES, EVERSTACK_MAX_RESPONSE_BYTES, EVERSTACK_SIZES, everstackMetadata } from './metadata';
export type { EverstackConfig, EverstackMachineSize } from './metadata';

import type {
  CommandResult,
  CreateInstanceOptions,
  CreateTemplateOptions,
  FileEntry,
  InstanceInfo,
  ListTemplatesOptions,
  RunCommandOptions,
} from '@computesdk/provider';

/**
 * One of Everstack's built-in templates. Pass `id` or `slug` as `templateId` to `create`; the template sets the image,
 * environment and a default machine, and an explicit `size` still wins.
 */
export interface EverstackTemplate {
  id: string;
  slug: string;
  name: string;
  description?: string;
  image: string;
  cpu?: number;
  memoryMiB?: number;
  diskMiB?: number;
  tags: string[];
  provider: 'everstack';
}

type EverstackTemplateData = {
  id: string;
  slug?: string;
  name?: string;
  description?: string;
  image?: string;
  cpuLimit?: number;
  memoryMb?: number;
  diskMb?: number;
  tags?: string[];
};

function toTemplate(t: EverstackTemplateData): EverstackTemplate {
  return {
    id: t.id,
    slug: t.slug ?? t.id,
    name: t.name ?? t.slug ?? t.id,
    description: t.description,
    image: t.image ?? '',
    cpu: t.cpuLimit,
    memoryMiB: t.memoryMb,
    diskMiB: t.diskMb,
    tags: t.tags ?? [],
    provider: 'everstack',
  };
}

/** A sandbox instance as Everstack's API returns it (snake_case). */
export interface EverstackInstanceData {
  id: string;
  name?: string;
  /** `creating`, `started`, `stopping`, `stopped`, `error`, `destroyed`, ... */
  state?: string;
  /** `creating`, `running`, `stopped`, `failed`, `deleted`, ... */
  lifecycle_state?: string;
  desired_state?: string;
  error_reason?: string;
  created_at?: string;
  labels?: Record<string, string>;
  config?: { cpu_limit?: number; memory_mb?: number; disk_mb?: number; image?: string; work_dir?: string };
  [key: string]: unknown;
}

export interface EverstackSandbox {
  id: string;
  data: EverstackInstanceData;
  apiKey: string;
  baseUrl: string;
  /** Environment applied to every command, from `create({ envs })`. Everstack has no create-time env field. */
  envs?: Record<string, string>;
  /** The provider's `maxResponseBytes`; absent means the default. */
  maxResponseBytes?: number;
}

type Auth = { apiKey: string; baseUrl: string; maxResponseBytes?: number };
type FsRunCommand = (sandbox: EverstackSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

/** The working directory commands start in: Everstack's workspace disk, the part that survives stop and resume. */
const WORKSPACE = '/workspace';
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 1_000;
/** How long past the command's own timeout to wait for Everstack's answer before giving up on the connection. */
const COMMAND_RESPONSE_GRACE_MS = 60_000;

/** Raised for an API answer that isn't a success, with the HTTP status kept for callers that branch on it. */
export class EverstackApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'EverstackApiError';
  }
}

function resolveConfig(config: EverstackConfig): Auth {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.EVERSTACK_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing Everstack API key. Provide 'apiKey' in config or set EVERSTACK_API_KEY environment variable. ` +
        `Create one in your Everstack console under Settings > API keys.`,
    );
  }
  const baseUrl = (config.baseUrl || env?.EVERSTACK_BASE_URL || '').replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(
      `Missing Everstack instance URL. Provide 'baseUrl' in config or set EVERSTACK_BASE_URL to your instance's URL, ` +
        `e.g. https://<instance>.eu-gra-1.everstack.ai`,
    );
  }
  const maxResponseBytes = config.maxResponseBytes ?? EVERSTACK_MAX_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error(`Everstack maxResponseBytes must be a positive whole number of bytes, got ${config.maxResponseBytes}`);
  }
  return { apiKey, baseUrl, maxResponseBytes };
}

function tooLarge(what: string, maxBytes: number): Error {
  return new Error(`${what} is larger than ${maxBytes} bytes, the Everstack adapter's maxResponseBytes limit`);
}

/** Reads a response body, failing as soon as it passes `maxBytes` rather than holding a body of any size in memory. */
async function readCapped(res: Response, maxBytes: number, what: string): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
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

function errorMessage(text: string, fallback: string): string {
  try {
    const body = JSON.parse(text);
    const err = body?.error ?? body;
    if (typeof err === 'string') return err;
    if (typeof err?.message === 'string') return err.message;
    if (typeof body?.message === 'string') return body.message;
  } catch {}
  return text.trim() || fallback;
}

// Calls the JSON API. A 404 comes back as null; other errors throw.
async function request<T>(auth: Auth, method: string, path: string, body?: unknown): Promise<T | null> {
  const headers: Record<string, string> = { 'x-evs-api-key': auth.apiKey, 'User-Agent': 'computesdk-everstack' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${auth.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) throw new EverstackApiError(res.status, `Everstack API error (${res.status}) on ${method} ${path}: ${errorMessage(text, res.statusText)}`);
  // Only a 404 is null; an empty success body (a 204 from stop or revive, say) is still a success.
  return (text ? JSON.parse(text) : {}) as T;
}

const sandboxPath = (id: string, sub = '') => `/v1/sandbox/${encodeURIComponent(id)}${sub}`;
const instancePath = (id: string, sub = '') => `/v1/sandbox/instances/${encodeURIComponent(id)}${sub}`;

/** A deleted sandbox stays readable for a while with state `destroyed`; to callers it no longer exists. */
function isGone(data: EverstackInstanceData): boolean {
  return data.state === 'destroyed' || data.lifecycle_state === 'deleted' || data.desired_state === 'terminated';
}

export function infoStatus(data: EverstackInstanceData): InstanceInfo['status'] {
  if (data.state === 'started') return 'running';
  if (data.state === 'error' || data.lifecycle_state === 'failed') return 'error';
  return 'stopped';
}

async function getInstance(auth: Auth, id: string): Promise<EverstackInstanceData | null> {
  const res = await request<{ instance?: EverstackInstanceData }>(auth, 'GET', instancePath(id));
  return res?.instance ?? null;
}

/** Polls until the sandbox reports `started`, or fails on `error`/deletion/timeout. */
async function waitForState(auth: Auth, id: string, want: 'started' | 'stopped', timeoutMs: number): Promise<EverstackInstanceData> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const data = await getInstance(auth, id);
    if (!data || isGone(data)) throw new Error(`Everstack sandbox ${id} was deleted while waiting for it to be ${want}`);
    if (data.state === want) return data;
    if (data.state === 'error' || data.lifecycle_state === 'failed') {
      throw new Error(`Everstack sandbox ${id} failed${data.error_reason ? `: ${data.error_reason}` : ''}`);
    }
    if (Date.now() >= deadline) throw new Error(`Everstack sandbox ${id} was not ${want} after ${Math.round(timeoutMs / 1000)}s (state: ${data.state})`);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

function toSandbox(auth: Auth, data: EverstackInstanceData, envs?: Record<string, string>): EverstackSandbox {
  return { id: data.id, data, ...auth, ...(envs && Object.keys(envs).length > 0 ? { envs } : {}) };
}

function randomUUID(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`;
}

/** Maps ComputeSDK's create options onto the body of POST /v1/sandbox. */
export function createBody(config: EverstackConfig, options: CreateInstanceOptions = {}): Record<string, unknown> {
  // request_id makes create idempotent, so a retried request can't start a second sandbox.
  const body: Record<string, unknown> = { request_id: randomUUID() };
  const size = options.size as string | undefined;
  if (size !== undefined) {
    const machine = EVERSTACK_MACHINES[size as EverstackMachineSize];
    if (!machine) throw new Error(`Unknown Everstack size '${size}'; use one of ${Object.keys(EVERSTACK_MACHINES).join(', ')}`);
    body.cpu_limit = machine.cpu;
    body.memory_mb = machine.memoryMiB;
    body.disk_mb = EVERSTACK_DISK_MIB;
  }
  if (options.templateId) body.template_id = options.templateId;
  if (options.snapshotId) body.snapshot_id = options.snapshotId;
  if (options.image) body.image = options.image;
  if (options.name) body.name = options.name;
  if (options.metadata && Object.keys(options.metadata).length > 0) {
    body.labels = Object.fromEntries(Object.entries(options.metadata).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  }
  const autoStop = (options.autoStopMinutes as number | undefined) ?? config.autoStopMinutes;
  if (autoStop !== undefined) body.auto_stop_interval = autoStop;
  return body;
}

/** Wraps a command so `envs` apply to every part of it and background commands detach. */
export function wrapCommand(command: string, envs?: Record<string, string>, background?: boolean): string {
  let script = command;
  if (envs && Object.keys(envs).length > 0) {
    const exports = Object.entries(envs)
      .map(([k, v]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
        return `export ${k}="${escapeShellArg(v)}"`;
      })
      .join('; ');
    script = `${exports}; ${script}`;
  }
  return background ? `nohup sh -c "${escapeShellArg(script)}" >/dev/null 2>&1 &` : script;
}

/**
 * Parses the command endpoint's SSE answer. Everstack sends stdout and stderr split on newlines, one frame per line,
 * then an `exit` frame, so joining each stream's lines with `\n` rebuilds the output exactly.
 */
export function parseCommandStream(text: string): { stdout: string; stderr: string; exitCode: number } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode: number | undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    let frame: { type?: string; data?: string };
    try {
      frame = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    if (frame.type === 'stdout') stdout.push(frame.data ?? '');
    else if (frame.type === 'stderr') stderr.push(frame.data ?? '');
    else if (frame.type === 'exit') exitCode = Number(frame.data);
    else if (frame.type === 'error') throw new Error(`Everstack command failed: ${frame.data ?? 'unknown error'}`);
  }
  if (exitCode === undefined || Number.isNaN(exitCode)) {
    throw new Error('Everstack closed the command stream before the command finished');
  }
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode };
}

/**
 * POSTs JSON and returns the status and body text. In Node this uses node:https (or node:http), so a long command
 * isn't cut off by fetch's 300 s body timeout; elsewhere it falls back to fetch. The response only arrives once the
 * command ends, so `deadlineMs` bounds the whole wait and a stalled connection can't hang the caller forever.
 * A body longer than `maxBytes` aborts the request rather than being buffered.
 */
async function postLong(
  url: string,
  apiKey: string,
  body: unknown,
  deadlineMs: number,
  maxBytes: number,
): Promise<{ status: number; text: string }> {
  const what = 'Everstack command output';
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    'x-evs-api-key': apiKey,
    'Content-Type': 'application/json',
    'Content-Length': String(new TextEncoder().encode(payload).length),
    'User-Agent': 'computesdk-everstack',
  };
  const isNode = typeof process !== 'undefined' && !!process.versions?.node;
  const lib = isNode ? await (url.startsWith('https:') ? import('node:https') : import('node:http')).catch(() => null) : null;
  if (lib) {
    return new Promise((resolve, reject) => {
      const req = lib.request(url, { method: 'POST', headers }, (res) => {
        const parts: Uint8Array[] = [];
        let total = 0;
        let tooBig = false;
        res.on('data', (c: Uint8Array) => {
          if (tooBig) return;
          total += c.byteLength;
          if (total > maxBytes) {
            tooBig = true;
            const err = tooLarge(what, maxBytes);
            reject(err);
            req.destroy(err);
            return;
          }
          parts.push(c);
        });
        res.on('end', () => {
          if (!tooBig) resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') });
        });
        res.on('error', reject);
      });
      req.setTimeout(deadlineMs, () => req.destroy(new Error(`Everstack sent no command result within ${Math.round(deadlineMs / 1000)} s`)));
      req.on('error', reject);
      req.end(payload);
    });
  }
  const res = await fetch(url, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(deadlineMs) });
  return { status: res.status, text: new TextDecoder().decode(await readCapped(res, maxBytes, what)) };
}

async function exec(sandbox: EverstackSandbox, command: string, options?: RunCommandOptions): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const timeout = Math.max(1, Math.min(EVERSTACK_COMMAND_MAX_MS, Math.ceil(options?.timeout ?? EVERSTACK_COMMAND_DEFAULT_MS)));
  const body: Record<string, unknown> = {
    command,
    cwd: options?.cwd ?? WORKSPACE,
    // Everstack stops a command with no timeout after 30 s; use the adapter's default instead, and its cap.
    timeout,
  };
  const path = sandboxPath(sandbox.id, '/command');
  const maxBytes = sandbox.maxResponseBytes ?? EVERSTACK_MAX_RESPONSE_BYTES;
  const { status, text } = await postLong(`${sandbox.baseUrl}${path}`, sandbox.apiKey, body, timeout + COMMAND_RESPONSE_GRACE_MS, maxBytes);
  if (status < 200 || status >= 300) {
    if (status === 404) throw new Error(`Everstack sandbox ${sandbox.id} not found`);
    throw new EverstackApiError(status, `Everstack API error (${status}) on POST ${path}: ${errorMessage(text, String(status))}`);
  }
  try {
    return parseCommandStream(text);
  } catch (err) {
    // If the sandbox was stopped under the command (stopped from elsewhere, or by an older Everstack whose idle auto-stop
    // did not count running commands), say so plainly
    // instead of surfacing the transport error Everstack reports for it.
    const data = await getInstance(sandbox, sandbox.id).catch(() => null);
    if (data && !isGone(data) && data.state !== 'started') {
      throw new Error(
        `Everstack stopped sandbox ${sandbox.id} (state ${data.state}) while the command was running; ` +
          'the command did not finish',
      );
    }
    throw err;
  }
}

// A leading dash would be read as an option by find, mkdir and rm.
function shellPath(path: string): string {
  return `"${escapeShellArg(path.startsWith('-') ? `./${path}` : path)}"`;
}

async function mustSucceed(run: FsRunCommand, sandbox: EverstackSandbox, command: string, what: string): Promise<CommandResult> {
  const result = await run(sandbox, command);
  if (result.exitCode !== 0) throw new Error(`Failed to ${what}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  return result;
}

async function readFileRaw(sandbox: EverstackSandbox, path: string): Promise<string> {
  const url = `${sandbox.baseUrl}${sandboxPath(sandbox.id, `/files/download?path=${encodeURIComponent(path)}`)}`;
  const res = await fetch(url, { headers: { 'x-evs-api-key': sandbox.apiKey, 'User-Agent': 'computesdk-everstack' } });
  if (!res.ok) {
    const text = await res.text();
    throw new EverstackApiError(res.status, `Failed to read ${path}: ${errorMessage(text, res.statusText)}`);
  }
  return new TextDecoder().decode(await readCapped(res, sandbox.maxResponseBytes ?? EVERSTACK_MAX_RESPONSE_BYTES, `File ${path}`));
}

async function writeFileRaw(sandbox: EverstackSandbox, path: string, content: string): Promise<void> {
  const url = `${sandbox.baseUrl}${sandboxPath(sandbox.id, `/files/upload?path=${encodeURIComponent(path)}`)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'x-evs-api-key': sandbox.apiKey, 'Content-Type': 'application/octet-stream', 'User-Agent': 'computesdk-everstack' },
    body: new TextEncoder().encode(content),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new EverstackApiError(res.status, `Failed to write ${path}: ${errorMessage(text, res.statusText)}`);
  }
}

export const everstack = defineProvider<EverstackSandbox, EverstackConfig>({
  name: 'everstack',
  sizes: everstackSizes,
  methods: {
    instances: {
      lifetime: everstackLifetime,
      commandLimit: everstackCommandLimit,

      // Create returns as soon as Everstack has accepted the request; the sandbox then boots, so this waits for it.
      create: async (config: EverstackConfig, options?: CreateInstanceOptions) => {
        const auth = resolveConfig(config);
        const created = await request<{ id?: string }>(auth, 'POST', '/v1/sandbox', createBody(config, options));
        if (!created?.id) throw new Error('Everstack API returned no sandbox on create');
        let data: EverstackInstanceData;
        try {
          data = await waitForState(auth, created.id, 'started', config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
        } catch (error) {
          // Don't leave a sandbox that never started running (and billing) behind.
          await request(auth, 'POST', sandboxPath(created.id, '/terminate'), {}).catch(() => {});
          throw error;
        }
        return { instance: toSandbox(auth, data, options?.envs), instanceId: data.id };
      },

      getById: async (config: EverstackConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        const data = await getInstance(auth, instanceId);
        return data && !isGone(data) ? { instance: toSandbox(auth, data), instanceId: data.id } : null;
      },

      list: async (config: EverstackConfig) => {
        const auth = resolveConfig(config);
        const res = await request<{ instances?: EverstackInstanceData[] }>(auth, 'GET', '/v1/sandbox/instances?limit=1000');
        return (res?.instances ?? []).filter((row) => !isGone(row)).map((row) => ({ instance: toSandbox(auth, row), instanceId: row.id }));
      },

      // Terminate is the call that deletes; a sandbox that is already gone leaves nothing to do.
      destroy: async (config: EverstackConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        await request(auth, 'POST', sandboxPath(instanceId, '/terminate'), {});
      },

      runCommand: async (sandbox: EverstackSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const start = Date.now();
        const envs = { ...sandbox.envs, ...options?.env };
        const result = await exec(sandbox, wrapCommand(command, envs, options?.background), options);
        return { ...result, durationMs: Date.now() - start };
      },

      getInfo: async (sandbox: EverstackSandbox): Promise<InstanceInfo> => {
        const data = (await getInstance(sandbox, sandbox.id)) ?? { ...sandbox.data, state: 'destroyed' };
        return {
          id: sandbox.id,
          provider: 'everstack',
          status: isGone(data) ? 'stopped' : infoStatus(data),
          createdAt: data.created_at ? new Date(data.created_at) : new Date(),
          timeout: 0,
          metadata: {
            state: data.state,
            lifecycleState: data.lifecycle_state,
            name: data.name,
            cpu: data.config?.cpu_limit,
            memoryMiB: data.config?.memory_mb,
            diskMiB: data.config?.disk_mb,
            ...(data.error_reason ? { errorReason: data.error_reason } : {}),
          },
        };
      },

      // A signed preview URL for the port (valid one hour). It carries its own token, so whoever holds it can open it.
      getUrl: async (sandbox: EverstackSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        const data = await request<{ url?: string }>(sandbox, 'POST', instancePath(sandbox.id, '/preview-url'), { port: options.port });
        if (!data?.url) throw new Error(`Everstack sandbox ${sandbox.id} not found`);
        const ws = options.protocol === 'ws' || options.protocol === 'wss';
        return ws ? data.url.replace(/^https?/, 'wss') : data.url;
      },

      // Stop keeps the /workspace disk; resume boots the sandbox from it. Running processes and memory don't survive.
      pause: async (sandbox: EverstackSandbox): Promise<void> => {
        if (!(await request(sandbox, 'POST', sandboxPath(sandbox.id, '/stop'), {}))) throw new Error(`Everstack sandbox ${sandbox.id} not found`);
        await waitForState(sandbox, sandbox.id, 'stopped', DEFAULT_READY_TIMEOUT_MS);
      },
      resume: async (sandbox: EverstackSandbox): Promise<EverstackSandbox> => {
        if (!(await request(sandbox, 'POST', sandboxPath(sandbox.id, '/revive'), {}))) throw new Error(`Everstack sandbox ${sandbox.id} not found`);
        const data = await waitForState(sandbox, sandbox.id, 'started', DEFAULT_READY_TIMEOUT_MS);
        return toSandbox(sandbox, data, sandbox.envs);
      },
      pauseCapabilities: everstackPauseCapabilities,

      getInstance: (sandbox: EverstackSandbox): EverstackSandbox => sandbox,

      filesystem: {
        readFile: async (sandbox: EverstackSandbox, path: string): Promise<string> => readFileRaw(sandbox, path),
        // Parent directories are created as needed.
        writeFile: async (sandbox: EverstackSandbox, path: string, content: string): Promise<void> => writeFileRaw(sandbox, path, content),
        mkdir: async (sandbox: EverstackSandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `mkdir -p ${shellPath(path)}`, `create ${path}`);
        },
        readdir: async (sandbox: EverstackSandbox, path: string, run: FsRunCommand): Promise<FileEntry[]> => {
          const result = await mustSucceed(run, sandbox, `find ${shellPath(path)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'`, `list ${path}`);
          return result.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [kind, size, modified, ...name] = line.split('\t');
              return { name: name.join('\t'), type: kind === 'd' ? ('directory' as const) : ('file' as const), size: Number(size), modified: new Date(Number(modified) * 1000) };
            });
        },
        exists: async (sandbox: EverstackSandbox, path: string, run: FsRunCommand): Promise<boolean> => {
          const result = await run(sandbox, `test -e ${shellPath(path)}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: EverstackSandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `rm -rf ${shellPath(path)}`, `remove ${path}`);
        },
      },
    },

    // Everstack's templates are a built-in catalog (node, deno, python, go, rust, ubuntu): listable, not buildable.
    template: {
      create: async (_config: EverstackConfig, _options: CreateTemplateOptions): Promise<EverstackTemplate> => {
        throw new Error('Everstack templates are built in and cannot be created; list them and pass one as templateId');
      },
      list: async (config: EverstackConfig, options?: ListTemplatesOptions): Promise<EverstackTemplate[]> => {
        const res = await request<{ templates?: EverstackTemplateData[] }>(resolveConfig(config), 'GET', '/v1/sandbox/templates');
        const templates = (res?.templates ?? []).map(toTemplate);
        return options?.limit === undefined ? templates : templates.slice(0, Math.max(0, options.limit));
      },
      delete: async (_config: EverstackConfig, _templateId: string): Promise<void> => {
        throw new Error('Everstack templates are built in and cannot be deleted');
      },
    },
  },
});

export default everstack;
