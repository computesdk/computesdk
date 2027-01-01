/**
 * MacSwarm provider for ComputeSDK: macOS sandboxes on Apple silicon, over
 * MacSwarm's REST API (https://api.macswarm.com/v1/sandboxes).
 *
 * Create answers `starting` or `running`. A `starting` sandbox is polled
 * until it is `running` before `create()` returns. Commands, files, and
 * lifecycle all go through `fetch` with a Bearer API key.
 */

import { defineProvider, escapeShellArg, lifetimeSeconds, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';

import {
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  DEFAULT_LIFETIME_SECONDS,
  MACSWARM_COMMAND_LIMIT,
  MAX_COMMAND_CHARS,
  macswarmLifetime,
  macswarmOs,
  macswarmSizes,
} from './metadata';
import type { MacswarmConfig } from './metadata';

export type { MacswarmConfig } from './metadata';
export { macswarmMetadata } from './metadata';

/** The sandbox as MacSwarm's API returns it, plus the connection it was reached with. */
export interface MacswarmSandbox {
  id: string;
  status: 'starting' | 'running' | 'unknown';
  createdAt: string;
  expiresAt: string;
  metadata?: Record<string, string>;
  isolated?: boolean;
  _apiKey: string;
  _baseUrl: string;
}

/** A failed MacSwarm API call: its `{ error: { code, message } }` envelope. */
export class MacswarmError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
  ) {
    super(`MacSwarm ${status} ${code}: ${detail}`);
    this.name = 'MacswarmError';
  }
}

const DEFAULT_BASE_URL = 'https://api.macswarm.com';
const DEFAULT_READY_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** Extra wait past a command's timeout so the API can still report `timedOut`. */
const EXEC_GRACE_MS = 30_000;
/** How long one call keeps retrying 409 `sandbox_not_ready` and 429. */
const RETRY_BUDGET_MS = 120_000;
const DEFAULT_NOT_READY_RETRY_MS = 5_000;

interface Connection {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  readyTimeoutMs: number;
  pollIntervalMs: number;
}

interface ErrorEnvelope {
  code?: string;
  message?: string;
}

const connections = new WeakMap<MacswarmSandbox, Connection>();

const baseUrlOf = (configured: string | undefined): string => (configured || DEFAULT_BASE_URL).replace(/\/+$/, '');

function connect(config: MacswarmConfig): Connection {
  const apiKey = config.apiKey || process.env.MACSWARM_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      'Missing MacSwarm API key.\n\n' +
      'Create one at https://macswarm.com\n' +
      'Then pass it: macswarm({ apiKey: "msk_live_..." })\n' +
      'Or set MACSWARM_API_KEY in your environment.',
    );
  }
  return {
    apiKey,
    baseUrl: baseUrlOf(config.baseUrl || process.env.MACSWARM_API_URL),
    fetch: config.fetch ?? globalThis.fetch,
    readyTimeoutMs: config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
  };
}

function withConnection(record: Omit<MacswarmSandbox, '_apiKey' | '_baseUrl'>, conn: Connection): MacswarmSandbox {
  const sandbox = { ...record, _apiKey: conn.apiKey, _baseUrl: conn.baseUrl } as MacswarmSandbox;
  connections.set(sandbox, conn);
  return sandbox;
}

function connectionOf(sandbox: MacswarmSandbox): Connection {
  const stored = connections.get(sandbox);
  if (stored) return stored;
  return {
    apiKey: sandbox._apiKey,
    baseUrl: sandbox._baseUrl,
    fetch: globalThis.fetch,
    readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function retryAfterMs(response: Response, fallbackMs: number): number {
  const raw = response.headers.get('retry-after');
  if (raw !== null && /^\d+$/.test(raw.trim())) return Number(raw.trim()) * 1000;
  return fallbackMs;
}

async function parseError(response: Response): Promise<MacswarmError> {
  const text = await response.text();
  let envelope: ErrorEnvelope | undefined;
  try {
    envelope = (JSON.parse(text) as { error?: ErrorEnvelope }).error;
  } catch { /* a proxy can answer a 5xx that is not JSON */ }
  if (envelope?.code) return new MacswarmError(response.status, envelope.code, envelope.message ?? '');
  return new MacswarmError(response.status, 'http_error', text.slice(0, 200) || response.statusText || `HTTP ${response.status}`);
}

/**
 * Node's fetch gives up waiting for response headers after 300 s. A MacSwarm
 * exec answers in one response when the command ends, which can take up to
 * an hour, so this raises that wait for the Node dispatcher.
 */
function withLongTimeout(init: RequestInit, timeoutMs: number): RequestInit {
  if (typeof process === 'undefined' || !process.versions?.node) return init;
  const dispatcher = (globalThis as Record<symbol, { dispatch?: (options: unknown, handler: unknown) => unknown } | undefined>)[
    Symbol.for('undici.globalDispatcher.1')
  ];
  if (!dispatcher?.dispatch) return init;
  return Object.assign({}, init, {
    dispatcher: {
      dispatch: (options: unknown, handler: unknown) =>
        dispatcher.dispatch!({ ...(options as object), headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler),
    },
  });
}

async function request(
  conn: Connection,
  method: string,
  path: string,
  init: { json?: unknown; signal?: AbortSignal; timeoutMs?: number; retryNotReady?: boolean } = {},
): Promise<Response> {
  const url = `${conn.baseUrl}${path}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${conn.apiKey}`,
    accept: 'application/json',
    'user-agent': 'computesdk-macswarm',
  };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  const deadline = Date.now() + RETRY_BUDGET_MS;
  for (;;) {
    let fetchInit: RequestInit = { method, headers, body, signal: init.signal };
    if (init.timeoutMs !== undefined) fetchInit = withLongTimeout(fetchInit, init.timeoutMs);
    const response = await conn.fetch(url, fetchInit);
    if (response.ok || response.status === 204) return response;
    const error = await parseError(response);
    const retryable =
      (response.status === 429) ||
      (init.retryNotReady && response.status === 409 && error.code === 'sandbox_not_ready');
    if (retryable) {
      const waitMs = retryAfterMs(response, response.status === 409 ? DEFAULT_NOT_READY_RETRY_MS : 1_000);
      if (Date.now() + waitMs <= deadline) {
        await delay(waitMs, init.signal);
        continue;
      }
    }
    throw error;
  }
}

async function jsonOf<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function stringMetadata(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function createTimeoutSeconds(config: MacswarmConfig, options?: CreateInstanceOptions): number | undefined {
  if (options?.timeout !== undefined) return lifetimeSeconds(options.timeout);
  if (config.timeout !== undefined) return config.timeout;
  return undefined;
}

async function waitUntilRunning(conn: Connection, sandbox: MacswarmSandbox, signal?: AbortSignal): Promise<MacswarmSandbox> {
  const deadline = Date.now() + conn.readyTimeoutMs;
  let current = sandbox;
  try {
    while (current.status === 'starting') {
      if (Date.now() >= deadline) {
        throw new Error(`MacSwarm: sandbox ${sandbox.id} was not running within ${conn.readyTimeoutMs} ms`);
      }
      const response = await request(conn, 'GET', `/v1/sandboxes/${encodeURIComponent(current.id)}`, { signal });
      const waitMs = retryAfterMs(response, conn.pollIntervalMs);
      current = withConnection(await jsonOf<Omit<MacswarmSandbox, '_apiKey' | '_baseUrl'>>(response), conn);
      if (current.status === 'running') return current;
      if (current.status !== 'starting') {
        throw new MacswarmError(409, 'sandbox_not_ready', `sandbox ${sandbox.id} is ${current.status}`);
      }
      await delay(Math.min(waitMs, Math.max(0, deadline - Date.now())), signal);
    }
    if (current.status !== 'running') {
      throw new MacswarmError(409, 'sandbox_not_ready', `sandbox ${sandbox.id} is ${current.status}`);
    }
    return current;
  } catch (error) {
    try {
      await destroySandbox(conn, sandbox.id);
    } catch (cleanupError) {
      if (error instanceof Error) Object.assign(error, { sandboxId: sandbox.id, cleanupError });
    }
    throw error;
  }
}

async function destroySandbox(conn: Connection, id: string): Promise<void> {
  try {
    await request(conn, 'DELETE', `/v1/sandboxes/${encodeURIComponent(id)}`);
  } catch (error) {
    if (!(error instanceof MacswarmError && error.status === 404)) throw error;
  }
}

function commandTimeoutSeconds(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined;
  return lifetimeSeconds(timeoutMs);
}

async function exec(
  sandbox: MacswarmSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  if (command.length < 1 || command.length > MAX_COMMAND_CHARS) {
    throw new Error(`MacSwarm: command must be 1 to ${MAX_COMMAND_CHARS} characters`);
  }
  const startTime = Date.now();
  const timeoutSeconds = commandTimeoutSeconds(options?.timeout) ?? DEFAULT_COMMAND_TIMEOUT_SECONDS;
  const body: Record<string, unknown> = { command };
  if (options?.cwd) body.cwd = options.cwd;
  if (options?.env && Object.keys(options.env).length > 0) body.env = options.env;
  if (options?.timeout !== undefined) body.timeout = commandTimeoutSeconds(options.timeout);
  if (options?.background) body.background = true;

  const conn = connectionOf(sandbox);
  const response = await request(conn, 'POST', `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/exec`, {
    json: body,
    retryNotReady: true,
    timeoutMs: options?.background ? 60_000 : timeoutSeconds * 1000 + EXEC_GRACE_MS,
  });
  const result = await jsonOf<{
    stdout?: string;
    stderr?: string;
    exitCode?: number | null;
    durationMs?: number;
    truncated?: boolean;
    timedOut?: boolean;
    started?: boolean;
  }>(response);

  if (options?.background) {
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : 0,
      durationMs: result.durationMs ?? Date.now() - startTime,
    };
  }

  let exitCode: number;
  if (result.timedOut) exitCode = TIMEOUT_EXIT_CODE;
  else if (typeof result.exitCode === 'number') exitCode = result.exitCode;
  else throw new Error(`MacSwarm: command finished without an exit code`);

  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode,
    durationMs: result.durationMs ?? Date.now() - startTime,
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(result.truncated ? { truncated: true } : {}),
  };
}

async function shell(sandbox: MacswarmSandbox, command: string, what: string): Promise<CommandResult> {
  const result = await exec(sandbox, command);
  if (result.exitCode !== 0) {
    throw new Error(`MacSwarm: failed to ${what}: ${(result.stderr || result.stdout).trim() || `exit code ${result.exitCode}`}`);
  }
  return result;
}

const quoted = (path: string): string => `"${escapeShellArg(path)}"`;

function filesQuery(path: string, encoding?: 'utf8' | 'base64'): string {
  const query = new URLSearchParams({ path });
  if (encoding) query.set('encoding', encoding);
  return `/files?${query}`;
}

export const macswarm = defineProvider<MacswarmSandbox, MacswarmConfig>({
  name: 'macswarm',
  sizes: macswarmSizes,
  os: macswarmOs,
  methods: {
    instances: {
      lifetime: macswarmLifetime,
      commandLimit: MACSWARM_COMMAND_LIMIT,
      create: async (config: MacswarmConfig, options?: CreateInstanceOptions) => {
        const conn = connect(config);
        options?.signal?.throwIfAborted();
        const body: Record<string, unknown> = {};
        const timeout = createTimeoutSeconds(config, options);
        if (timeout !== undefined) body.timeout = timeout;
        const metadata = stringMetadata(options?.metadata);
        if (metadata) body.metadata = metadata;
        if (config.isolated !== undefined) body.isolated = config.isolated;

        const response = await request(conn, 'POST', '/v1/sandboxes', { json: body, signal: options?.signal });
        let sandbox = withConnection(await jsonOf<Omit<MacswarmSandbox, '_apiKey' | '_baseUrl'>>(response), conn);
        if (sandbox.status === 'starting') sandbox = await waitUntilRunning(conn, sandbox, options?.signal);
        else if (sandbox.status !== 'running') {
          await destroySandbox(conn, sandbox.id);
          throw new MacswarmError(409, 'sandbox_not_ready', `sandbox ${sandbox.id} is ${sandbox.status}`);
        }
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config: MacswarmConfig, sandboxId: string) => {
        const conn = connect(config);
        try {
          const response = await request(conn, 'GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
          const sandbox = withConnection(await jsonOf<Omit<MacswarmSandbox, '_apiKey' | '_baseUrl'>>(response), conn);
          return { instance: sandbox, instanceId: sandbox.id };
        } catch (error) {
          if (error instanceof MacswarmError && error.status === 404) return null;
          throw error;
        }
      },

      list: async (config: MacswarmConfig) => {
        const conn = connect(config);
        const response = await request(conn, 'GET', '/v1/sandboxes');
        const { sandboxes } = await jsonOf<{ sandboxes: Array<Omit<MacswarmSandbox, '_apiKey' | '_baseUrl'>> }>(response);
        return sandboxes.map((record) => {
          const sandbox = withConnection(record, conn);
          return { instance: sandbox, instanceId: sandbox.id };
        });
      },

      destroy: async (config: MacswarmConfig, sandboxId: string) => {
        await destroySandbox(connect(config), sandboxId);
      },

      runCommand: async (sandbox: MacswarmSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        return exec(sandbox, command, options);
      },

      getInfo: async (sandbox: MacswarmSandbox): Promise<InstanceInfo> => {
        const conn = connectionOf(sandbox);
        const response = await request(conn, 'GET', `/v1/sandboxes/${encodeURIComponent(sandbox.id)}`);
        const record = await jsonOf<Omit<MacswarmSandbox, '_apiKey' | '_baseUrl'>>(response);
        const createdAt = new Date(record.createdAt);
        const expiresAt = new Date(record.expiresAt);
        const timeout = Number.isFinite(expiresAt.getTime()) && Number.isFinite(createdAt.getTime())
          ? Math.max(0, expiresAt.getTime() - createdAt.getTime())
          : DEFAULT_LIFETIME_SECONDS * 1000;
        return {
          id: record.id,
          provider: 'macswarm',
          status: record.status === 'unknown' ? 'error' : 'running',
          createdAt,
          timeout,
          metadata: {
            status: record.status,
            expiresAt: record.expiresAt,
            isolated: record.isolated,
            ...(record.metadata ?? {}),
          },
        };
      },

      getUrl: async (): Promise<string> => {
        throw new Error('MacSwarm does not support getUrl: sandboxes expose no ports to the internet.');
      },

      filesystem: {
        readFile: async (sandbox: MacswarmSandbox, path: string): Promise<string> => {
          const conn = connectionOf(sandbox);
          try {
            const response = await request(
              conn,
              'GET',
              `/v1/sandboxes/${encodeURIComponent(sandbox.id)}${filesQuery(path, 'utf8')}`,
              { retryNotReady: true },
            );
            const file = await jsonOf<{ content: string; encoding: string }>(response);
            return file.content;
          } catch (error) {
            if (!(error instanceof MacswarmError && error.status === 422 && error.code === 'not_utf8')) throw error;
            const response = await request(
              conn,
              'GET',
              `/v1/sandboxes/${encodeURIComponent(sandbox.id)}${filesQuery(path, 'base64')}`,
              { retryNotReady: true },
            );
            const file = await jsonOf<{ content: string }>(response);
            return Buffer.from(file.content, 'base64').toString('utf8');
          }
        },

        writeFile: async (sandbox: MacswarmSandbox, path: string, content: string): Promise<void> => {
          await request(connectionOf(sandbox), 'PUT', `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files`, {
            json: { path, content, encoding: 'utf8' },
            retryNotReady: true,
          });
        },

        mkdir: async (sandbox: MacswarmSandbox, path: string): Promise<void> => {
          await shell(sandbox, `mkdir -p -- ${quoted(path)}`, `create directory ${path}`);
        },

        readdir: async (sandbox: MacswarmSandbox, path: string): Promise<FileEntry[]> => {
          const result = await shell(
            sandbox,
            `find ${quoted(path)} -mindepth 1 -maxdepth 1 -exec stat -f '%HT%t%z%t%m%t%N' {} +`,
            `list directory ${path}`,
          );
          const entries: FileEntry[] = [];
          for (const line of result.stdout.split('\n')) {
            const [type, size, modified, ...rest] = line.split('\t');
            if (rest.length === 0) continue;
            const full = rest.join('\t');
            entries.push({
              name: full.slice(full.lastIndexOf('/') + 1),
              type: type === 'Directory' ? 'directory' : 'file',
              size: Number(size),
              modified: new Date(Number(modified) * 1000),
            });
          }
          return entries;
        },

        exists: async (sandbox: MacswarmSandbox, path: string): Promise<boolean> => {
          const result = await exec(sandbox, `test -e ${quoted(path)}`);
          return result.exitCode === 0;
        },

        remove: async (sandbox: MacswarmSandbox, path: string): Promise<void> => {
          const conn = connectionOf(sandbox);
          try {
            await request(conn, 'DELETE', `/v1/sandboxes/${encodeURIComponent(sandbox.id)}${filesQuery(path)}`, {
              retryNotReady: true,
            });
          } catch (error) {
            if (error instanceof MacswarmError && (error.status === 400 || error.code === 'is_a_directory')) {
              await shell(sandbox, `rm -rf -- ${quoted(path)}`, `remove ${path}`);
              return;
            }
            if (error instanceof MacswarmError && error.status === 404) {
              await shell(sandbox, `rm -rf -- ${quoted(path)}`, `remove ${path}`);
              return;
            }
            throw error;
          }
        },
      },

      getInstance: (sandbox: MacswarmSandbox): MacswarmSandbox => sandbox,
    },
  },
});
