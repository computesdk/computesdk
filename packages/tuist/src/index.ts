/**
 * Tuist provider for ComputeSDK.
 *
 * Talks to Tuist's public sandboxes API (`/api/accounts/:handle/sandboxes`)
 * with an account token that has the `account:sandboxes:write` scope.
 * Linux sandboxes are Firecracker microVMs; macOS sandboxes are Apple
 * silicon VMs with Xcode.
 */

import { defineProvider, escapeShellArg, InstanceSizeError, ShellFileSystem } from '@computesdk/provider';
import type { InstanceSizeSupport } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
  Snapshot,
} from 'computesdk';

export type TuistPlatform = 'linux' | 'darwin';

export interface TuistConfig {
  /** Account token with the `account:sandboxes:write` scope. Defaults to `TUIST_TOKEN`. */
  token?: string;
  /** Handle of the account that owns the sandboxes. Defaults to `TUIST_ACCOUNT_HANDLE`. */
  accountHandle?: string;
  /** Tuist server. Defaults to `TUIST_URL`, then `https://tuist.dev`. */
  baseUrl?: string;
  /** Platform of new sandboxes when the create options don't pick one. Defaults to `linux`. */
  platform?: TuistPlatform;
  /**
   * Whether create and resume wait up to about 25 seconds in the server for
   * a host or the account's limit to free up. Defaults to `false`: a busy
   * fleet answers 503 and a limit 429 at once, so ComputeSDK can fall back
   * to another provider.
   */
  waitForCapacity?: boolean;
  /** Custom fetch implementation, for example for tests. */
  fetch?: typeof fetch;
}

/** A sandbox as the Tuist API returns it. */
export interface TuistSandboxRecord {
  id: string;
  state: 'creating' | 'running' | 'resuming' | 'paused' | 'archived' | 'error' | 'deleted';
  status?: string;
  platform?: TuistPlatform;
  template: string;
  vcpus: number;
  memory_mb: number;
  workspace_gb: number;
  guaranteed_vcpus?: number;
  lifetime_seconds?: number | null;
  expires_at?: string | null;
  error_message?: string | null;
  name?: string | null;
  labels?: Record<string, string>;
  inserted_at: string;
}

/** A snapshot as the Tuist API returns it: a sandbox's disks, without memory. */
export interface TuistSnapshotRecord {
  id: string;
  name: string | null;
  sandbox_id: string;
  platform: TuistPlatform;
  template: string;
  workspace_gb: number;
  status: 'saving' | 'ready';
  size_bytes: number | null;
  created_at: string;
  expires_at: string;
}

/** The native handle ComputeSDK passes back to every instance method. */
export interface TuistSandbox {
  readonly client: TuistClient;
  record: TuistSandboxRecord;
  /** `envs` from create, applied to every command run through this handle. */
  readonly envs: Record<string, string>;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exit_code: number | null;
}

interface StartedCommand {
  id: string;
  status: 'running' | 'exited' | 'timed_out' | 'cancelled' | 'lost';
  exit_code?: number | null;
  stdout?: string;
  stderr?: string;
  stdout_offset?: number;
  stderr_offset?: number;
  complete?: boolean;
}

type LogLine =
  | { type: 'stdout' | 'stderr'; data: string; offset: number }
  | { type: 'exit'; status: StartedCommand['status']; exit_code: number | null }
  | { type: 'error'; message: string; code?: string };

export class TuistAPIError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'TuistAPIError';
  }
}

const DEFAULT_BASE_URL = 'https://tuist.dev';
// `exec` answers inline and refuses timeouts above ten minutes; longer
// commands go through `POST .../commands`, which allows six hours.
const EXEC_MAX_TIMEOUT_MS = 600_000;
const MIN_LIFETIME_SECONDS = 300;
const MAX_LIFETIME_SECONDS = 86_400;
const DEFAULT_LIFETIME_SECONDS = 7_200;
// Writes up to this size go through one `exec`, which is several times
// faster than the files API's trip through object storage.
const INLINE_WRITE_BYTES = 32 * 1024;
const LOG_STREAM_RETRIES = 5;
// A create refused by the account's per-minute limit is retried after the
// server's `retry-after`, up to this long in total.
const RATE_LIMIT_BUDGET_MS = 60_000;

/** Linux shapes by vCPU; the API takes 2, 4 and 8 vCPUs with 4, 8 and 16 GiB. */
const LINUX_SHAPES: Record<number, number> = { 2: 4096, 4: 8192, 8: 16384 };
/** macOS sandboxes hold a whole 8-core VM with 8, 16 or 24 GiB. */
const DARWIN_VCPUS = 8;
const LINUX_WORKSPACE_MIB = 10 * 1024;

export class TuistClient {
  readonly baseUrl: string;
  readonly accountHandle: string;
  readonly waitForCapacity: boolean;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(config: TuistConfig) {
    const env = typeof process !== 'undefined' ? process.env : {};
    const token = config.token ?? env.TUIST_TOKEN;
    const accountHandle = config.accountHandle ?? env.TUIST_ACCOUNT_HANDLE;
    if (!token || !accountHandle) {
      throw new Error(
        'Missing Tuist credentials.\n\n' +
          'Create an account token with the account:sandboxes:write scope:\n' +
          '  tuist account tokens create <account-handle> --scopes account:sandboxes:write --name computesdk\n' +
          'Then pass it: tuist({ token: "tuist_...", accountHandle: "<account-handle>" })\n' +
          'Or set TUIST_TOKEN and TUIST_ACCOUNT_HANDLE in your environment.',
      );
    }
    this.#token = token;
    this.accountHandle = accountHandle;
    this.baseUrl = (config.baseUrl ?? env.TUIST_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.waitForCapacity = config.waitForCapacity ?? false;
    this.#fetch = config.fetch ?? globalThis.fetch;
  }

  url(path: string): string {
    return `${this.baseUrl}/api/accounts/${encodeURIComponent(this.accountHandle)}/sandboxes${path}`;
  }

  async send(method: string, path: string, init: { json?: unknown; body?: BodyInit; contentType?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}`, accept: 'application/json' };
    let body = init.body;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.json);
    } else if (init.contentType) {
      headers['content-type'] = init.contentType;
    }
    const response = await this.#fetch(this.url(path), { method, headers, body });
    if (response.ok) return response;

    const text = await response.text();
    let payload: { code?: string; message?: string } = {};
    try {
      payload = JSON.parse(text);
    } catch {
      // Not the API's JSON error body, e.g. a gateway error page.
    }
    const route = path.split('?')[0] || '/';
    const reason = payload.message ?? (text.slice(0, 200) || response.statusText);
    const hint =
      response.status === 401 || response.status === 403
        ? ` Use an account token of "${this.accountHandle}" with the account:sandboxes:write scope.`
        : '';
    throw new TuistAPIError(
      `Tuist API ${method} ${route} failed with ${response.status}${payload.code ? ` (${payload.code})` : ''}: ${reason}${hint}`,
      response.status,
      payload.code,
      Number(response.headers.get('retry-after')) || undefined,
    );
  }

  async request<T>(method: string, path: string, json?: unknown): Promise<T> {
    const response = await this.send(method, path, json === undefined ? {} : { json });
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  /**
   * Streams a command's output until its `exit` line, reconnecting from the
   * last byte offsets when a proxy cuts the stream or the server ends it.
   */
  async *logs(sandboxId: string, commandId: string, offsets = { stdout: 0, stderr: 0 }): AsyncGenerator<LogLine> {
    let drops = 0;
    while (true) {
      let failure: TuistAPIError | undefined;
      try {
        const response = await this.send(
          'GET',
          `/${sandboxId}/commands/${commandId}/logs?stdout_offset=${offsets.stdout}&stderr_offset=${offsets.stderr}`,
        );
        for await (const line of readLines(response.body!)) {
          const parsed = JSON.parse(line) as LogLine;
          drops = 0;
          if (parsed.type === 'stdout') offsets.stdout = parsed.offset;
          if (parsed.type === 'stderr') offsets.stderr = parsed.offset;
          if (parsed.type === 'error') {
            failure = new TuistAPIError(parsed.message, 502, parsed.code);
            break;
          }
          yield parsed;
          if (parsed.type === 'exit') return;
        }
      } catch (error) {
        const dropped =
          error instanceof TypeError ||
          (error instanceof TuistAPIError && error.code === undefined && [502, 503, 504].includes(error.status));
        if (!dropped || ++drops > LOG_STREAM_RETRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * drops));
        continue;
      }
      if (failure) throw failure;
    }
  }
}

async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim() !== '') yield line;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim() !== '') yield buffer;
}

function platformOf(config: TuistConfig, options?: CreateInstanceOptions): TuistPlatform {
  if (options?.platform === 'linux' || options?.platform === 'darwin') return options.platform;
  if (options?.xcodeVersion !== undefined || options?.osVersion !== undefined || options?.repository !== undefined) return 'darwin';
  return config.platform ?? 'linux';
}

function envFor(sandbox: TuistSandbox, options?: RunCommandOptions): Record<string, string> {
  const env = { ...sandbox.envs, ...options?.env };
  for (const name of Object.keys(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
  }
  return env;
}

/** The command as one `bash -lc` script, with `cwd` and `env` applied to all of it. */
function shellScript(command: string, env: Record<string, string>, cwd?: string): string {
  const exports = Object.entries(env)
    .map(([name, value]) => `export ${name}="${escapeShellArg(value)}"; `)
    .join('');
  const cd = cwd ? `cd "${escapeShellArg(cwd)}" || exit 1; ` : '';
  return `${exports}${cd}${command}`;
}

/** Exit code for a command that ended without one, as `timeout(1)` reports. */
function exitCodeOf(status: StartedCommand['status'], exitCode: number | null | undefined): number {
  if (typeof exitCode === 'number') return exitCode;
  return status === 'timed_out' ? 124 : status === 'cancelled' ? 130 : 1;
}

/**
 * Runs a command through `POST .../commands`: env and cwd natively, up to six
 * hours, output streamed as it arrives. A short command answers inline.
 */
async function runDetached(sandbox: TuistSandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const start = Date.now();
  const { client, record } = sandbox;
  const env = envFor(sandbox, options);
  const streaming = options.onStdout !== undefined || options.onStderr !== undefined;
  const started = await client.request<StartedCommand>('POST', `/${record.id}/commands`, {
    command,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.timeout ? { timeout_ms: Math.max(1, Math.ceil(options.timeout)) } : {}),
    ...(options.background || streaming ? {} : { wait_seconds: 10 }),
  });

  if (options.background) {
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
  }

  let stdout = started.stdout ?? '';
  let stderr = started.stderr ?? '';
  if (started.complete) {
    return { stdout, stderr, exitCode: exitCodeOf(started.status, started.exit_code), durationMs: Date.now() - start };
  }

  // The server checks a command's deadline about every 15 seconds, so a
  // shorter timeout would let the command run on; cancel it at the deadline.
  let timedOut = false;
  const timer =
    options.timeout !== undefined
      ? setTimeout(() => {
          timedOut = true;
          client.send('POST', `/${record.id}/commands/${started.id}/cancel`).catch(() => {});
        }, Math.max(0, options.timeout - (Date.now() - start)))
      : undefined;
  try {
    const offsets = { stdout: started.stdout_offset ?? 0, stderr: started.stderr_offset ?? 0 };
    for await (const line of client.logs(record.id, started.id, offsets)) {
      if (line.type === 'stdout') {
        stdout += line.data;
        options.onStdout?.(line.data);
      } else if (line.type === 'stderr') {
        stderr += line.data;
        options.onStderr?.(line.data);
      } else if (line.type === 'exit') {
        const status = timedOut && line.status === 'cancelled' ? 'timed_out' : line.status;
        return { stdout, stderr, exitCode: exitCodeOf(status, line.exit_code), durationMs: Date.now() - start };
      }
    }
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`Tuist command ${started.id} output ended without an exit status.`);
}

async function runCommand(sandbox: TuistSandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  if (options.background || (options.timeout !== undefined && options.timeout > EXEC_MAX_TIMEOUT_MS)) {
    return runDetached(sandbox, command, options);
  }
  const start = Date.now();
  // `exec` kills a command after 60 seconds unless told otherwise, so a
  // command without a timeout gets the longest `exec` allows.
  const result = await sandbox.client.request<ExecResult>('POST', `/${sandbox.record.id}/exec`, {
    command: shellScript(command, envFor(sandbox, options), options.cwd),
    timeout_ms: Math.max(1, Math.ceil(options.timeout ?? EXEC_MAX_TIMEOUT_MS)),
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exit_code ?? 1,
    durationMs: Date.now() - start,
  };
}

const shellFs = (sandbox: TuistSandbox) => new ShellFileSystem((command, options) => runCommand(sandbox, command, options));

function lifetimeSeconds(ms: number): number {
  return Math.min(MAX_LIFETIME_SECONDS, Math.max(MIN_LIFETIME_SECONDS, Math.ceil(ms / 1000)));
}

/**
 * Tuist labels are string to string, so only string `metadata` values become
 * labels; other values are dropped.
 */
function labelsOf(metadata: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const labels = Object.fromEntries(Object.entries(metadata).filter(([, value]) => typeof value === 'string'));
  return Object.keys(labels).length > 0 ? (labels as Record<string, string>) : undefined;
}

async function createSandbox(client: TuistClient, body: Record<string, unknown>): Promise<TuistSandboxRecord> {
  const giveUpAt = Date.now() + RATE_LIMIT_BUDGET_MS;
  while (true) {
    try {
      return await client.request<TuistSandboxRecord>('POST', '', body);
    } catch (error) {
      // Names are unique per account among sandboxes not yet deleted.
      if (error instanceof TuistAPIError && error.code === 'name_taken') {
        throw new TuistAPIError(
          `Tuist sandbox name "${body.name}" already exists: ${error.message}`,
          error.status,
          error.code,
        );
      }
      // Only the per-minute create limit clears in seconds. A busy fleet
      // (503) or an account or member at its limit (429 with a five-minute
      // `retry-after`) is thrown at once so ComputeSDK falls back.
      if (!(error instanceof TuistAPIError && error.code === 'rate_limited')) throw error;
      const waitMs = (error.retryAfterSeconds ?? 2) * 1000;
      if (Date.now() + waitMs > giveUpAt) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

async function getSandbox(client: TuistClient, id: string): Promise<TuistSandboxRecord | null> {
  try {
    return await client.request<TuistSandboxRecord>('GET', `/${encodeURIComponent(id)}`);
  } catch (error) {
    if (error instanceof TuistAPIError && error.status === 404) return null;
    throw error;
  }
}

function toSnapshot(record: TuistSnapshotRecord): Snapshot {
  return {
    id: record.id,
    provider: 'tuist',
    createdAt: new Date(record.created_at),
    metadata: {
      name: record.name,
      instanceId: record.sandbox_id,
      platform: record.platform,
      template: record.template,
      workspaceGb: record.workspace_gb,
      status: record.status,
      sizeBytes: record.size_bytes,
      expiresAt: record.expires_at,
    },
  };
}

// A snapshot takes its platform, template and disk from its sandbox, so the
// API refuses these next to `snapshot_id`.
const SNAPSHOT_FIXED_OPTIONS = ['platform', 'templateId', 'template', 'xcodeVersion', 'osVersion', 'repository', 'workspaceGb'] as const;

const provider = defineProvider<TuistSandbox, TuistConfig>({
  name: 'tuist',
  sizes: (config, profile, options): InstanceSizeSupport => {
    const platform = platformOf(config, options);
    if (options?.vcpus !== undefined || options?.memoryMb !== undefined || options?.guaranteedVcpus !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Tuist vcpus/memoryMb/guaranteedVcpus');
    }
    if (platform === 'darwin') {
      if (profile.vcpus !== DARWIN_VCPUS) {
        return {
          status: 'unsupported',
          reason: `Tuist macOS sandboxes hold a whole ${DARWIN_VCPUS}-vCPU VM, so only xl fits; ${profile.sizeClass} needs ${profile.vcpus} vCPU.`,
        };
      }
      return {
        status: 'supported',
        nativeOptions: { vcpus: DARWIN_VCPUS, memoryMb: profile.memoryMiB },
        resolved: { vcpus: DARWIN_VCPUS, memoryMiB: profile.memoryMiB },
      };
    }
    const memoryMb = LINUX_SHAPES[profile.vcpus];
    if (memoryMb === undefined || memoryMb < profile.memoryMiB) {
      return {
        status: 'unsupported',
        reason: `Tuist Linux sandboxes come in 2, 4 and 8 vCPU with 4, 8 and 16 GiB; ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.`,
      };
    }
    // A Linux sandbox bursts into 16 vCPUs but is only guaranteed a vCPU per
    // 4 GiB unless asked for more, so the class's vCPUs are reserved here.
    return {
      status: 'supported',
      nativeOptions: { vcpus: profile.vcpus, memoryMb, guaranteedVcpus: profile.vcpus },
      resolved: { vcpus: profile.vcpus, memoryMiB: memoryMb, diskMiB: LINUX_WORKSPACE_MIB },
    };
  },
  methods: {
    instances: {
      create: async (config, options = {}) => {
        const client = new TuistClient(config);
        const fromSnapshot = options.snapshotId !== undefined;
        if (fromSnapshot) {
          const fixed = SNAPSHOT_FIXED_OPTIONS.filter((key) => (options as Record<string, unknown>)[key] !== undefined);
          if (fixed.length > 0) {
            throw new Error(`A Tuist sandbox created from a snapshot takes ${fixed.join(', ')} from the snapshot; omit them.`);
          }
        }
        const body = Object.fromEntries(
          Object.entries({
            snapshot_id: options.snapshotId,
            platform: fromSnapshot ? undefined : platformOf(config, options),
            name: options.name,
            labels: labelsOf(options.metadata),
            template: options.templateId ?? options.template,
            xcode_version: options.xcodeVersion,
            os_version: options.osVersion,
            repository: options.repository,
            vcpus: options.vcpus,
            memory_mb: options.memoryMb,
            workspace_gb: options.workspaceGb,
            guaranteed_vcpus: options.guaranteedVcpus,
            lifetime_seconds: options.timeout !== undefined ? lifetimeSeconds(options.timeout) : undefined,
            wait_for_capacity: client.waitForCapacity,
          }).filter(([, value]) => value !== undefined),
        );
        const record = await createSandbox(client, body);
        if (record.state === 'error') {
          await client.send('DELETE', `/${record.id}`).catch(() => {});
          throw new Error(`Tuist sandbox ${record.id} failed to boot: ${record.error_message ?? 'unknown error'}`);
        }
        return { instance: { client, record, envs: { ...options.envs } }, instanceId: record.id };
      },

      getById: async (config, instanceId) => {
        const client = new TuistClient(config);
        const record = await getSandbox(client, instanceId);
        return record ? { instance: { client, record, envs: {} }, instanceId: record.id } : null;
      },

      list: async (config) => {
        const client = new TuistClient(config);
        const results: Array<{ instance: TuistSandbox; instanceId: string }> = [];
        for (let page = 1; ; page += 1) {
          const response = await client.request<{
            sandboxes: TuistSandboxRecord[];
            pagination_metadata: { has_next_page: boolean };
          }>('GET', `?page=${page}&page_size=100`);
          for (const record of response.sandboxes) {
            results.push({ instance: { client, record, envs: {} }, instanceId: record.id });
          }
          if (!response.pagination_metadata.has_next_page) return results;
        }
      },

      destroy: async (config, instanceId) => {
        const client = new TuistClient(config);
        try {
          await client.send('DELETE', `/${encodeURIComponent(instanceId)}`);
        } catch (error) {
          if (!(error instanceof TuistAPIError && error.status === 404)) throw error;
        }
      },

      runCommand,

      streamCommand: (sandbox, command, options) => runDetached(sandbox, command, options),

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        sandbox.record = (await getSandbox(sandbox.client, sandbox.record.id)) ?? { ...sandbox.record, state: 'deleted' };
        const { record } = sandbox;
        return {
          id: record.id,
          provider: 'tuist',
          status: record.state === 'error' ? 'error' : record.state === 'running' || record.state === 'creating' ? 'running' : 'stopped',
          createdAt: new Date(record.inserted_at),
          timeout: (record.lifetime_seconds ?? DEFAULT_LIFETIME_SECONDS) * 1000,
          metadata: {
            platform: record.platform ?? 'linux',
            state: record.state,
            template: record.template,
            vcpus: record.vcpus,
            guaranteedVcpus: record.guaranteed_vcpus,
            memoryMb: record.memory_mb,
            workspaceGb: record.workspace_gb,
            expiresAt: record.expires_at,
            name: record.name ?? undefined,
            labels: record.labels ?? {},
          },
        };
      },

      replacesUrlTokens: true,

      getUrl: async (sandbox, { port, protocol, public: isPublic, newToken }) => {
        // `access_url` carries the port's access token, so a program can open a
        // members-only URL without signing in. Visibility is sent every time
        // because the API otherwise keeps an earlier exposure's.
        const visibility = isPublic ? 'public' : 'members';
        const exposed = await sandbox.client.request<{ url: string; access_url: string }>(
          'PUT',
          `/${sandbox.record.id}/ports/${encodeURIComponent(port)}?visibility=${visibility}${newToken ? '&rotate_token=true' : ''}`,
        );
        const url = exposed.access_url ?? exposed.url;
        return protocol === 'ws' || protocol === 'wss' ? url.replace(/^https:/, 'wss:') : url;
      },

      pause: async (sandbox) => {
        sandbox.record = await sandbox.client.request<TuistSandboxRecord>('POST', `/${sandbox.record.id}/pause`);
      },

      resume: async (sandbox) => {
        sandbox.record = await sandbox.client.request<TuistSandboxRecord>('POST', `/${sandbox.record.id}/resume`, {
          wait_for_capacity: sandbox.client.waitForCapacity,
        });
        return sandbox;
      },

      pauseCapabilities: { memory: true },

      lifetime: { defaultMs: DEFAULT_LIFETIME_SECONDS * 1000, maxMs: MAX_LIFETIME_SECONDS * 1000 },

      extendLifetime: async (sandbox, ms) => {
        sandbox.record = await sandbox.client.request<TuistSandboxRecord>('POST', `/${sandbox.record.id}/extend`, {
          lifetime_seconds: lifetimeSeconds(ms),
        });
      },

      getInstance: (sandbox) => sandbox,

      filesystem: {
        readFile: async (sandbox, path) => {
          const response = await sandbox.client.send('GET', `/${sandbox.record.id}/files?path=${encodeURIComponent(path)}`);
          return response.text();
        },

        writeFile: async (sandbox, path, content) => {
          const bytes = Buffer.from(content, 'utf8');
          if (bytes.byteLength <= INLINE_WRITE_BYTES) return shellFs(sandbox).writeFile(path, content);
          await sandbox.client.send('PUT', `/${sandbox.record.id}/files?path=${encodeURIComponent(path)}`, {
            body: bytes,
            contentType: 'application/octet-stream',
          });
        },

        mkdir: (sandbox, path) => shellFs(sandbox).mkdir(path),
        readdir: (sandbox, path): Promise<FileEntry[]> => shellFs(sandbox).readdir(path),
        exists: (sandbox, path) => shellFs(sandbox).exists(path),
        remove: (sandbox, path) => shellFs(sandbox).remove(path),
      },
    },

    snapshot: {
      // Saving pauses a running sandbox, copies its disks and resumes it;
      // memory and processes are not kept, and a restore is a new sandbox.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' },

      create: async (config, instanceId, options: CreateSnapshotOptions = {}) => {
        const client = new TuistClient(config);
        const record = await client.request<TuistSnapshotRecord>(
          'POST',
          `/${encodeURIComponent(instanceId)}/snapshots`,
          options.name ? { name: options.name } : {},
        );
        return toSnapshot(record);
      },

      list: async (config, options: ListSnapshotsOptions = {}) => {
        const client = new TuistClient(config);
        const instanceId = options.instanceId ?? options.sandboxId;
        const snapshots: Snapshot[] = [];
        for (let page = 1; ; page += 1) {
          const response = await client.request<{
            snapshots: TuistSnapshotRecord[];
            pagination_metadata: { has_next_page: boolean };
          }>('GET', `/snapshots?page=${page}&page_size=100`);
          for (const record of response.snapshots) {
            if (instanceId !== undefined && record.sandbox_id !== instanceId) continue;
            snapshots.push(toSnapshot(record));
            if (options.limit !== undefined && snapshots.length >= options.limit) return snapshots;
          }
          if (!response.pagination_metadata.has_next_page) return snapshots;
        }
      },

      delete: async (config, snapshotId) => {
        const client = new TuistClient(config);
        try {
          await client.send('DELETE', `/snapshots/${encodeURIComponent(snapshotId)}`);
        } catch (error) {
          if (!(error instanceof TuistAPIError && error.status === 404)) throw error;
        }
      },

      waitUntilReady: async (config, snapshotId, { timeoutMs = 600_000 } = {}) => {
        const client = new TuistClient(config);
        const giveUpAt = Date.now() + timeoutMs;
        while (true) {
          const record = await client.request<TuistSnapshotRecord>('GET', `/snapshots/${encodeURIComponent(snapshotId)}`);
          if (record.status === 'ready') return;
          if (Date.now() >= giveUpAt) {
            throw new Error(`Tuist snapshot ${snapshotId} was not ready after ${Math.round(timeoutMs / 1000)} s.`);
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      },
    },
  },
});

export const tuist = (config: TuistConfig = {}) => provider(config);
