/**
 * BuildPulse Provider - Factory-based Implementation
 *
 * Private Linux microVMs on the BuildPulse sandbox API
 * (https://buildpulse.io/docs/sandboxes). The API is a small JSON surface, so
 * this package talks to it with `fetch` and has no SDK dependency.
 *
 * A create answers at once with the sandbox `starting`; the first command
 * waits for it to be ready (the API holds an exec on a starting sandbox), so
 * create-then-run needs no polling. Commands run as root with `bash -lc`.
 */

import { randomUUID } from 'node:crypto';
import { defineProvider, escapeShellArg, InstanceSizeError } from '@computesdk/provider';

import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';

export interface BuildPulseConfig {
  /** BuildPulse API token (bp_..., with the sandbox:write scope) - falls back to BUILDPULSE_API_KEY */
  apiKey?: string;
  /** API base URL - falls back to BUILDPULSE_API_URL, then https://platform.buildpulse.io */
  baseUrl?: string;
}

/** A sandbox as the BuildPulse API returns it. */
export interface BuildPulseSandboxData {
  id: string;
  name?: string;
  size: string;
  arch?: string;
  state: 'starting' | 'ready' | 'pausing' | 'paused' | 'resuming' | 'deleting' | 'deleted' | 'failed' | string;
  createdAt: string;
  readyAt?: string;
  failure?: string;
  [key: string]: unknown;
}

export interface BuildPulseSandbox {
  id: string;
  data: BuildPulseSandboxData;
  apiKey: string;
  baseUrl: string;
  /** Environment variables from create, applied to every command (the API has none at create). */
  envs: Record<string, string>;
}

/** A command as the BuildPulse API returns it. */
interface CommandView {
  id: number;
  state: 'pending' | 'delivered' | 'done' | 'failed' | string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
  durationMs?: number;
}

type Auth = { apiKey: string; baseUrl: string };
type FsRunCommand = (sandbox: BuildPulseSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

// The API's limits: one command runs at most 600 s; one call waits at most 45 s.
const MAX_EXEC_SECONDS = 600;
const MAX_WAIT_SECONDS = 45;
// A create that finds no free capacity answers 503 with Retry-After while a host starts.
const CREATE_RETRY_MS = 3 * 60 * 1000;
// The only size today: 2 vCPU / 4 GiB / 20 GiB disk.
const DEFAULT_SIZE = 'x64-2x';
const NATIVE_SIZE_FIELDS = ['cpu', 'vcpus', 'cpus', 'memory', 'memoryMiB', 'memoryMb', 'memMiB', 'size'] as const;

function resolveConfig(config: BuildPulseConfig): Auth {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.BUILDPULSE_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing BuildPulse API key. Provide 'apiKey' in config or set BUILDPULSE_API_KEY environment variable. ` +
        `Create a token with the sandbox:write scope in your organization's settings at https://buildpulse.io`,
    );
  }
  const baseUrl = (config.baseUrl || env?.BUILDPULSE_API_URL || 'https://platform.buildpulse.io').replace(/\/+$/, '');
  return { apiKey, baseUrl };
}

class BuildPulseApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly retryAfterMs: number,
    message: string,
  ) {
    super(message);
  }
}

async function call(
  auth: Auth,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; res: Response }> {
  const res = await fetch(`${auth.baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${auth.apiKey}`,
      ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    },
    // A string body is sent as is (a file's content, as UTF-8); anything else as JSON.
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (!res.ok && res.status !== 404) {
    const text = await res.text();
    let reason = '';
    try {
      reason = (JSON.parse(text) as { reason?: string }).reason ?? '';
    } catch {
      // not JSON
    }
    const retry = Number(res.headers.get('Retry-After'));
    throw new BuildPulseApiError(
      res.status,
      reason,
      Number.isFinite(retry) && retry > 0 ? retry * 1000 : 0,
      `BuildPulse API error (${res.status}) on ${method} /api/v1${path}: ${text.trim()}`,
    );
  }
  return { status: res.status, res };
}

/** A JSON call; null on 404. A long exec sends newlines first, which JSON.parse skips. */
async function request<T>(auth: Auth, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; data: T | null }> {
  const { status, res } = await call(auth, method, path, body, headers);
  if (status === 404) {
    await res.body?.cancel();
    return { status, data: null };
  }
  const text = await res.text();
  return { status, data: (text.trim() ? JSON.parse(text) : null) as T };
}

function toSandbox(auth: Auth, data: BuildPulseSandboxData, envs: Record<string, string> = {}): BuildPulseSandbox {
  return { id: data.id, data, envs, ...auth };
}

/** Maps ComputeSDK's create options onto the body of POST /api/v1/sandboxes. */
function createBody(options: CreateInstanceOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const size = (options as { size?: unknown }).size;
  body.size = typeof size === 'string' ? size : DEFAULT_SIZE;
  if (options.templateId) body.template = options.templateId;
  if (options.name) body.name = options.name.slice(0, 64);
  if (typeof options.timeout === 'number' && options.timeout > 0) {
    body.timeoutSeconds = Math.min(86400, Math.ceil(options.timeout / 1000));
  }
  if (options.metadata) {
    const metadata: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.metadata).slice(0, 16)) {
      metadata[key] = (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 256);
    }
    body.metadata = metadata;
  }
  return body;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function wrapCommand(command: string, options?: RunCommandOptions): string {
  if (options?.background) return `nohup bash -lc "${escapeShellArg(command)}" >/dev/null 2>&1 &`;
  return command;
}

function infoStatus(state: string): InstanceInfo['status'] {
  if (state === 'failed') return 'error';
  if (state === 'paused' || state === 'pausing' || state === 'deleting' || state === 'deleted') return 'stopped';
  return 'running';
}

// A leading dash would be read as an option by find, mkdir and rm.
function shellPath(path: string): string {
  return `"${escapeShellArg(path.startsWith('-') ? `./${path}` : path)}"`;
}

async function mustSucceed(run: FsRunCommand, sandbox: BuildPulseSandbox, command: string, what: string): Promise<CommandResult> {
  const result = await run(sandbox, command);
  if (result.exitCode !== 0) throw new Error(`Failed to ${what}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  return result;
}

/**
 * Runs fn; a 409 (the sandbox is not ready yet, e.g. its host is still
 * starting) waits for the sandbox to be ready and runs fn again. Exec holds a
 * call to a starting sandbox itself; the files endpoints do not.
 */
async function whenReady<T>(sandbox: BuildPulseSandbox, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + CREATE_RETRY_MS;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof BuildPulseApiError) || error.status !== 409 || Date.now() > deadline) throw error;
      const { data } = await request<BuildPulseSandboxData>(
        sandbox,
        'GET',
        `/sandboxes/${encodeURIComponent(sandbox.id)}?waitFor=ready&timeout=${MAX_WAIT_SECONDS}`,
      );
      if (!data || data.state !== 'ready') throw error;
    }
  }
}

/** Run one command and wait for it, polling past the API's per-call wait. */
async function exec(sandbox: BuildPulseSandbox, command: string, options?: RunCommandOptions): Promise<CommandView> {
  const env = { ...sandbox.envs, ...(options?.env ?? {}) };
  const timeoutSeconds = Math.min(MAX_EXEC_SECONDS, Math.max(1, Math.ceil((options?.timeout ?? 300_000) / 1000)));
  const body = {
    command,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    timeoutSeconds,
    waitSeconds: MAX_WAIT_SECONDS,
  };
  const path = `/sandboxes/${encodeURIComponent(sandbox.id)}`;
  // A sandbox whose host is still starting can outlast one exec's wait (409).
  const view = (await whenReady(sandbox, () => request<CommandView>(sandbox, 'POST', `${path}/exec`, body))).data;
  if (!view) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
  let current: CommandView = view;
  const until = Date.now() + timeoutSeconds * 1000 + 60_000;
  while (current.state !== 'done' && current.state !== 'failed') {
    if (Date.now() > until) throw new Error(`BuildPulse command ${current.id} in sandbox ${sandbox.id} did not finish`);
    const { data } = await request<CommandView>(sandbox, 'GET', `${path}/commands/${current.id}?waitSeconds=${MAX_WAIT_SECONDS}`);
    if (!data) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
    current = data;
  }
  if (current.state === 'failed') throw new Error(`BuildPulse command could not run in sandbox ${sandbox.id}: ${current.error ?? 'failed'}`);
  return current;
}

export const buildpulse = defineProvider<BuildPulseSandbox, BuildPulseConfig>({
  name: 'buildpulse',
  // One size today: x64-2x, 2 vCPU / 4 GiB (https://buildpulse.io/docs/sandboxes).
  sizes: (_config, profile, options) => {
    if (NATIVE_SIZE_FIELDS.some((field) => (options as Record<string, unknown> | undefined)?.[field] !== undefined)) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native BuildPulse size field');
    }
    if (profile.vcpus !== 2 || profile.memoryMiB !== 4096) {
      return { status: 'unsupported', reason: `BuildPulse has one sandbox size, 2 vCPU / 4 GB (x64-2x); not ${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GB.` };
    }
    return { status: 'supported', nativeOptions: { size: DEFAULT_SIZE } };
  },
  methods: {
    instances: {
      create: async (config: BuildPulseConfig, options?: CreateInstanceOptions) => {
        const auth = resolveConfig(config);
        const body = createBody(options);
        // One key for every retry of this create, so a retried request never makes a second sandbox.
        const headers = { 'Idempotency-Key': randomUUID() };
        const deadline = Date.now() + CREATE_RETRY_MS;
        for (;;) {
          try {
            const { data } = await request<BuildPulseSandboxData>(auth, 'POST', '/sandboxes', body, headers);
            if (!data) throw new Error('BuildPulse API returned no sandbox on create');
            return { instance: toSandbox(auth, data, options?.envs ?? {}), instanceId: data.id };
          } catch (error) {
            // 503: no free capacity yet (a host is starting). Anything else is the caller's to see.
            if (!(error instanceof BuildPulseApiError) || error.status !== 503 || Date.now() > deadline) throw error;
            await sleep(Math.min(Math.max(error.retryAfterMs, 1000), 10_000));
          }
        }
      },

      getById: async (config: BuildPulseConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        const { data } = await request<BuildPulseSandboxData>(auth, 'GET', `/sandboxes/${encodeURIComponent(instanceId)}`);
        return data && data.state !== 'deleted' ? { instance: toSandbox(auth, data), instanceId: data.id } : null;
      },

      list: async (config: BuildPulseConfig) => {
        const auth = resolveConfig(config);
        const { data } = await request<{ sandboxes: BuildPulseSandboxData[] }>(auth, 'GET', '/sandboxes');
        return (data?.sandboxes ?? []).map((row) => ({ instance: toSandbox(auth, row), instanceId: row.id }));
      },

      destroy: async (config: BuildPulseConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        await request(auth, 'DELETE', `/sandboxes/${encodeURIComponent(instanceId)}`);
      },

      runCommand: async (sandbox: BuildPulseSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const start = Date.now();
        const view = await exec(sandbox, wrapCommand(command, options), options);
        return { stdout: view.stdout ?? '', stderr: view.stderr ?? '', exitCode: view.exitCode ?? 0, durationMs: Date.now() - start };
      },

      getInfo: async (sandbox: BuildPulseSandbox): Promise<InstanceInfo> => {
        const { data } = await request<BuildPulseSandboxData>(sandbox, 'GET', `/sandboxes/${encodeURIComponent(sandbox.id)}`);
        const current = data ?? { ...sandbox.data, state: 'deleted' };
        return {
          id: sandbox.id,
          provider: 'buildpulse',
          status: infoStatus(current.state),
          createdAt: new Date(current.createdAt),
          timeout: 0,
          metadata: { state: current.state, size: current.size, arch: current.arch, name: current.name, failure: current.failure },
        };
      },

      getUrl: async (): Promise<string> => {
        throw new Error('BuildPulse sandboxes do not expose ports yet.');
      },

      getInstance: (sandbox: BuildPulseSandbox): BuildPulseSandbox => sandbox,

      filesystem: {
        // Files move through the API directly (up to 100 MB), not through a command.
        readFile: async (sandbox: BuildPulseSandbox, path: string): Promise<string> => {
          const { status, res } = await whenReady(sandbox, () =>
            call(sandbox, 'GET', `/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(path)}`),
          );
          if (status === 404) {
            const text = await res.text();
            throw new Error(`Failed to read ${path}: ${text.trim() || 'not found'}`);
          }
          return res.text();
        },
        writeFile: async (sandbox: BuildPulseSandbox, path: string, content: string): Promise<void> => {
          const { status, res } = await whenReady(sandbox, () =>
            call(sandbox, 'PUT', `/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(path)}`, content, {
              'Content-Type': 'application/octet-stream',
            }),
          );
          const text = await res.text();
          if (status === 404) throw new Error(`Failed to write ${path}: ${text.trim() || 'sandbox not found'}`);
          const view = (text.trim() ? JSON.parse(text) : {}) as CommandView;
          if (view.state === 'failed') throw new Error(`Failed to write ${path}: ${view.error ?? 'failed'}`);
        },
        mkdir: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `mkdir -p ${shellPath(path)}`, `create ${path}`);
        },
        readdir: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<FileEntry[]> => {
          const result = await mustSucceed(
            run,
            sandbox,
            // find lists nothing for a plain file, so reject non-directories first; the trailing slash follows a symlinked directory.
            `test -d ${shellPath(path)} || { echo "Not a directory" >&2; exit 1; }; find ${shellPath(`${path}/`)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'`,
            `list ${path}`,
          );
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
        exists: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<boolean> => {
          const result = await run(sandbox, `test -e ${shellPath(path)}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `rm -rf ${shellPath(path)}`, `remove ${path}`);
        },
      },
    },
  },
});

export default buildpulse;
