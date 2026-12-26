/**
 * GMI Cloud Provider - Factory-based Implementation
 *
 * Sandboxes on GMI Cloud (https://www.gmicloud.ai), driven through the GMI Sandbox REST API
 * (https://docs.gmicloud.ai/agentbox-api/sandbox/overview), the API behind the official `gmi-sandbox-sdk`.
 * The control plane (https://console.gmicloud.ai/api/v2, `Authorization: Bearer <API key>`) creates, connects,
 * pauses, resumes and deletes sandboxes; each sandbox's own data plane (`https://{sandbox_key}.{domain}`,
 * `X-Access-Token: <sandbox_access_token>`) runs commands and moves files.
 */

import { defineProvider, escapeShellArg, extendFromNowMs, lifetimeSeconds, ShellFileSystem, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import type { Snapshot } from 'computesdk';

import { gmiCommandLimit, gmiLifetime, gmiPauseCapabilities } from './metadata';
import type { GmiConfig } from './metadata';

export type { GmiConfig } from './metadata';
export { gmiMetadata } from './metadata';

const DEFAULT_BASE_URL = 'https://console.gmicloud.ai/api/v2';
const DEFAULT_READY_TIMEOUT_MS = 300_000;
const SNAPSHOT_READY_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** File transfers can be large; stay under fetch's 300 s wait for an answer. */
const TRANSFER_TIMEOUT_MS = 290_000;
/** The longest the data plane holds `POST /executions?wait=true` open (1-25 s). */
const EXEC_WAIT_S = 25;
const EXEC_MAX_TIMEOUT_S = 3_600;
const EXEC_DEFAULT_TIMEOUT_S = 300;
const POLL_INITIAL_MS = 250;
const POLL_MAX_MS = 2_000;
const PAGE_SIZE = 100;

/** A sandbox as the control plane describes it (`GET /sandboxes/{id}` and list items). */
export interface GmiSandboxView {
  id: string;
  sandbox_key?: string;
  template_id?: string;
  snapshot_id?: string;
  idc_name?: string;
  state?: string;
  product?: string;
  resources?: { vcpu?: number; memory_mb?: number; disk_mb?: number };
  metadata?: Record<string, string>;
  failure?: { code?: string; message?: string };
  deletion?: { code?: string; message?: string };
  created_at?: string;
  started_at?: string;
  running_at?: string;
  end_at?: string;
  paused_at?: string;
  domain?: string;
}

/** The data-plane entry point and token from create or connect. */
interface GmiConnection {
  sandboxKey: string;
  domain: string;
  token: string;
}

/** A durable snapshot (`GET /snapshots/{snapshot_id}`). */
interface GmiSnapshotView {
  snapshot_id: string;
  name?: string;
  status?: string;
  idc_name?: string;
  source_sandbox_id?: string;
  vcpu?: number;
  ram_mb?: number;
  disk_size_mb?: number;
  metadata?: Record<string, string>;
  failure_code?: string;
  status_reason?: string;
  created_at?: string;
}

/** One command run in a sandbox (`POST /executions`, `GET /executions/{id}`). */
interface GmiExecution {
  execution_id: string;
  status: string;
  exit_code?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  failure_reason?: string;
}

/** An error answer from either plane: `{ code, message, request_id }`. */
export class GmiApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'GmiApiError';
  }
}

type Query = Record<string, string | number | undefined>;

interface Api {
  /** A JSON call to the control plane. */
  control<T = unknown>(method: string, path: string, opts?: { body?: unknown; query?: Query; timeoutMs?: number }): Promise<T>;
  /** A call to one sandbox's data plane; resolves with the successful response. */
  data(conn: GmiConnection, method: string, path: string, opts?: { query?: Query; json?: unknown; form?: FormData; timeoutMs?: number }): Promise<Response>;
}

export interface GmiInstance {
  /** The sandbox's control-plane ID (a UUID). */
  readonly id: string;
  /** The control plane's latest view of the sandbox. */
  view: GmiSandboxView;
  /** The data-plane connection; set by create and connect, cleared when GMI re-signs the token. */
  connection?: GmiConnection;
  /** The lifetime the sandbox was created with, in ms; 0 when not known. */
  timeoutMs: number;
  /** @internal */
  readonly api: Api;
  /** @internal */
  readonly readyTimeoutMs: number;
  /** @internal */
  workdir?: Promise<string>;
}

const env = (): Record<string, string | undefined> => (typeof process !== 'undefined' ? process.env : {});

function withQuery(url: string, query?: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) params.set(key, String(value));
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

async function apiError(res: Response, what: string): Promise<GmiApiError> {
  const text = await res.text().catch(() => '');
  let body: { code?: string; message?: string; error?: string; request_id?: string } | undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  const why = body?.message || body?.error || text.slice(0, 300) || `HTTP ${res.status}`;
  return new GmiApiError(res.status, `GMI Cloud ${what}: ${why}${body?.code ? ` (${body.code})` : ''}`, body?.code, body?.request_id);
}

function createApi(config: GmiConfig): Api {
  const apiKey = config.apiKey || env().GMI_SANDBOX_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing GMI Cloud API key. Provide 'apiKey' in config or set the GMI_SANDBOX_API_KEY environment variable. ` +
        `Create a compute API key in the GMI Cloud Console (https://console.gmicloud.ai) under Access → API Keys.`,
    );
  }
  const baseUrl = (config.baseUrl || env().GMI_SANDBOX_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? globalThis.fetch;
  return {
    async control(method, path, opts = {}) {
      const res = await doFetch(withQuery(baseUrl + path, opts.query), {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...(opts.body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw await apiError(res, `${method} ${path}`);
      const text = await res.text();
      return text ? JSON.parse(text) : {};
    },
    async data(conn, method, path, opts = {}) {
      const res = await doFetch(withQuery(`https://${conn.sandboxKey}.${conn.domain}${path}`, opts.query), {
        method,
        headers: {
          'X-Access-Token': conn.token,
          Accept: 'application/json',
          ...(opts.json !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(opts.json !== undefined && { body: JSON.stringify(opts.json) }),
        ...(opts.form && { body: opts.form }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw await apiError(res, `${method} ${path}`);
      return res;
    },
  };
}

const isStatus = (error: unknown, status: number) => error instanceof GmiApiError && error.status === status;
const sandboxPath = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;
const snapshotPath = (id: string) => `/snapshots/${encodeURIComponent(id)}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function toInstance(api: Api, view: GmiSandboxView, config: GmiConfig, timeoutMs = 0): GmiInstance {
  return { id: view.id, view, timeoutMs, api, readyTimeoutMs: config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS };
}

/**
 * GMI states: provisioning, running, pausing, paused, resuming, evicting, checkpointing, updating, failed, deleting,
 * deleted. `updating` and `checkpointing` are "running but briefly busy".
 */
export function infoStatus(state: string | undefined): InstanceInfo['status'] {
  if (state === 'running' || state === 'updating' || state === 'checkpointing') return 'running';
  if (state === 'failed') return 'error';
  return 'stopped';
}

async function refresh(instance: GmiInstance): Promise<GmiSandboxView> {
  const { data } = await instance.api.control<{ data: GmiSandboxView }>('GET', sandboxPath(instance.id));
  instance.view = { ...instance.view, ...data };
  return instance.view;
}

function reasonOf(view: GmiSandboxView): string {
  const why = view.failure ?? view.deletion;
  return why?.code ? ` (${why.code}${why.message ? `: ${why.message}` : ''})` : '';
}

/** Polls `GET /sandboxes/{id}` until the sandbox reaches `target`; a state in `fatal` ends the wait. */
async function waitFor(instance: GmiInstance, target: string, fatal: readonly string[]): Promise<GmiSandboxView> {
  const deadline = Date.now() + instance.readyTimeoutMs;
  for (let delay = POLL_INITIAL_MS; ; delay = Math.min(delay * 2, POLL_MAX_MS)) {
    let view: GmiSandboxView | undefined;
    try {
      view = await refresh(instance);
    } catch (error) {
      // A passing network error, rate limit or server error is retried until the deadline; anything else the API refused is not.
      if (error instanceof GmiApiError && error.status < 500 && error.status !== 429) throw error;
      if (Date.now() + delay > deadline) throw error;
    }
    if (view?.state === target) return view;
    if (view?.state && fatal.includes(view.state)) {
      throw new Error(`GMI Cloud sandbox ${instance.id} is ${view.state}${reasonOf(view)}`);
    }
    if (Date.now() + delay > deadline) {
      throw new Error(
        `GMI Cloud sandbox ${instance.id} is still ${view?.state ?? 'unknown'} after ${Math.round(instance.readyTimeoutMs / 1000)} s (waiting for ${target})`,
      );
    }
    await sleep(delay);
  }
}

/** `POST /sandboxes/{id}/connect`: the current data-plane host and token. Re-read on every connect. */
async function connect(instance: GmiInstance): Promise<GmiConnection> {
  const { data } = await instance.api.control<{ data: GmiSandboxView & { sandbox_access_token?: string } }>(
    'POST',
    `${sandboxPath(instance.id)}/connect`,
    { body: {} },
  );
  if (!data.sandbox_key || !data.domain || !data.sandbox_access_token) {
    throw new Error(`GMI Cloud connect for sandbox ${instance.id} returned no data-plane host or token`);
  }
  instance.view = { ...instance.view, sandbox_key: data.sandbox_key, domain: data.domain, ...(data.end_at && { end_at: data.end_at }) };
  instance.connection = { sandboxKey: data.sandbox_key, domain: data.domain, token: data.sandbox_access_token };
  return instance.connection;
}

/** A data-plane call. A token GMI re-signed (401) is fetched again once with connect. */
async function dataPlane(
  instance: GmiInstance,
  method: string,
  path: string,
  opts?: { query?: Query; json?: unknown; form?: FormData; timeoutMs?: number },
): Promise<Response> {
  const conn = instance.connection ?? (await connect(instance));
  try {
    return await instance.api.data(conn, method, path, opts);
  } catch (error) {
    if (!isStatus(error, 401)) throw error;
    return instance.api.data(await connect(instance), method, path, opts);
  }
}

const TERMINAL_EXECUTION = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'timed_out']);

function execTimeoutS(options?: RunCommandOptions): number | undefined {
  if (options?.timeout === undefined) return undefined;
  if (options.timeout <= 0) return EXEC_MAX_TIMEOUT_S;
  return Math.min(EXEC_MAX_TIMEOUT_S, Math.max(1, Math.ceil(options.timeout / 1000)));
}

/**
 * `POST /executions` runs the command with the data plane's shell, waiting up to 25 s for the result; a longer command
 * is then polled with `GET /executions/{id}` until it ends. GMI ends it at `execution_timeout_seconds`.
 */
async function runCommand(instance: GmiInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const start = Date.now();
  // Detached with its output redirected: an execution only ends once its stdout and stderr are closed.
  const cmd = options?.background ? `nohup sh -c "${escapeShellArg(command)}" </dev/null >/dev/null 2>&1 &` : command;
  const timeoutS = execTimeoutS(options);
  const parameters = {
    command: cmd,
    ...(options?.env && Object.keys(options.env).length > 0 && { envs: options.env }),
    ...(options?.cwd && { cwd: options.cwd }),
    ...(timeoutS !== undefined && { execution_timeout_seconds: timeoutS }),
  };
  const started = await dataPlane(instance, 'POST', '/executions', {
    query: { wait: 'true', wait_timeout_seconds: EXEC_WAIT_S },
    json: { action: 'exec', parameters },
  });
  let execution = (await started.json()) as GmiExecution;
  // GMI stops the command at its own limit; this only keeps a lost answer from waiting forever.
  const deadline = Date.now() + ((timeoutS ?? EXEC_DEFAULT_TIMEOUT_S) + 60) * 1000;
  for (let delay = POLL_INITIAL_MS; !TERMINAL_EXECUTION.has(execution.status); delay = Math.min(delay * 2, POLL_MAX_MS)) {
    if (Date.now() + delay > deadline) {
      throw new Error(`GMI Cloud execution ${execution.execution_id} is still ${execution.status} past its time limit`);
    }
    await sleep(delay);
    const res = await dataPlane(instance, 'GET', `/executions/${encodeURIComponent(execution.execution_id)}`);
    execution = (await res.json()) as GmiExecution;
  }
  const exitCode =
    execution.status === 'timed_out' ? TIMEOUT_EXIT_CODE : typeof execution.exit_code === 'number' ? execution.exit_code : 1;
  const stderr = execution.stderr || (execution.failure_reason ? `GMI Cloud could not start the command: ${execution.failure_reason}` : '');
  return { stdout: execution.stdout ?? '', stderr, exitCode, durationMs: Date.now() - start };
}

/** The files API takes absolute paths only; a relative one is the sandbox's working directory's, as for commands. */
async function absolutePath(instance: GmiInstance, path: string): Promise<string> {
  if (path.startsWith('/')) return path;
  if (!instance.workdir) {
    instance.workdir = runCommand(instance, 'pwd').then((r) => {
      const dir = r.stdout.trim();
      if (r.exitCode === 0 && dir.startsWith('/')) return dir;
      instance.workdir = undefined;
      throw new Error(`Could not find the working directory of GMI Cloud sandbox ${instance.id}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`);
    });
    instance.workdir.catch(() => {
      instance.workdir = undefined;
    });
  }
  return `${(await instance.workdir).replace(/\/+$/, '')}/${path}`;
}

const shellFs = (instance: GmiInstance) => new ShellFileSystem((command, options) => runCommand(instance, command, options));

function stringMap(values: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
}

function toSnapshot(view: GmiSnapshotView): Snapshot {
  return {
    id: view.snapshot_id,
    provider: 'gmi',
    createdAt: view.created_at ? new Date(view.created_at) : new Date(0),
    metadata: {
      name: view.name,
      status: view.status,
      idcName: view.idc_name,
      sourceSandboxId: view.source_sandbox_id,
      vcpu: view.vcpu,
      ramMb: view.ram_mb,
      diskSizeMb: view.disk_size_mb,
      ...(view.metadata && { metadata: view.metadata }),
      ...(view.failure_code && { failureCode: view.failure_code, statusReason: view.status_reason }),
    },
  };
}

/** Every page of a list endpoint (`items`, `total`, `page`, `page_size` at the top level). */
async function listAll<T>(api: Api, path: string, query: Query = {}): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const res = await api.control<{ items?: T[]; total?: number }>('GET', path, { query: { ...query, page, page_size: PAGE_SIZE } });
    const batch = res.items ?? [];
    items.push(...batch);
    if (batch.length < PAGE_SIZE || (res.total !== undefined && items.length >= res.total)) return items;
  }
}

export const gmi = defineProvider<GmiInstance, GmiConfig, never, Snapshot>({
  name: 'gmi',
  methods: {
    instances: {
      lifetime: gmiLifetime,
      commandLimit: gmiCommandLimit,

      // A sandbox launches from a template (built in the GMI Cloud Console or through the API) or a ready snapshot.
      // Its CPU, memory and disk come from that template or snapshot; `product` picks a catalog SKU where the IDC
      // allows it. `timeout` is the sandbox's lifetime; it is deleted when that runs out.
      create: async (config: GmiConfig, options?: CreateInstanceOptions) => {
        if (options?.templateId && options?.snapshotId) {
          throw new Error('GMI Cloud creates a sandbox from a template or a snapshot, not both: pass templateId or snapshotId.');
        }
        const templateId = options?.snapshotId ? undefined : options?.templateId || config.templateId || env().GMI_SANDBOX_TEMPLATE_ID;
        if (!options?.snapshotId && !templateId) {
          throw new Error(
            'GMI Cloud sandboxes launch from a template or a snapshot. Pass templateId or snapshotId to create(), ' +
              "or set 'templateId' in config or the GMI_SANDBOX_TEMPLATE_ID environment variable. " +
              'Templates are created in the GMI Cloud Console or with the API (https://docs.gmicloud.ai/agentbox-api/sandbox/overview).',
          );
        }
        const api = createApi(config);
        const timeoutMs = options?.timeout ?? config.timeout ?? gmiLifetime.defaultMs;
        const idcName = (options?.idcName as string | undefined) || config.idcName || env().GMI_SANDBOX_IDC_NAME;
        const { data } = await api.control<{ data: GmiSandboxView & { sandbox_access_token?: string } }>('POST', '/sandboxes', {
          body: {
            ...(options?.snapshotId ? { snapshot_id: options.snapshotId } : { template_id: templateId }),
            ...(idcName && { idc_name: idcName }),
            ...(options?.product && { product: options.product }),
            timeout: lifetimeSeconds(timeoutMs),
            ...(options?.envs && Object.keys(options.envs).length > 0 && { env_vars: options.envs }),
            ...(options?.metadata && Object.keys(options.metadata).length > 0 && { metadata: stringMap(options.metadata) }),
          },
        });
        const instance = toInstance(api, { ...data, state: data.state ?? 'provisioning' }, config, timeoutMs);
        try {
          // Creation is asynchronous: the sandbox starts in `provisioning`. Connect once it runs, as the SDK does.
          await waitFor(instance, 'running', ['failed', 'deleting', 'deleted', 'paused']);
          await connect(instance);
          return { instance, instanceId: instance.id };
        } catch (error) {
          // Don't leave a billed sandbox behind that the caller has no handle on.
          await api.control('DELETE', sandboxPath(instance.id)).catch(() => undefined);
          throw error;
        }
      },

      getById: async (config: GmiConfig, instanceId: string) => {
        const api = createApi(config);
        try {
          const { data } = await api.control<{ data: GmiSandboxView }>('GET', sandboxPath(instanceId));
          // Deleted sandboxes stay readable (a soft delete) but are gone.
          if (data.state === 'deleting' || data.state === 'deleted') return null;
          return { instance: toInstance(api, data, config), instanceId: data.id };
        } catch (error) {
          if (isStatus(error, 404)) return null;
          throw error;
        }
      },

      // Active sandboxes: provisioning, running, pausing, paused, resuming, evicting and failed.
      list: async (config: GmiConfig) => {
        const api = createApi(config);
        const views = await listAll<GmiSandboxView>(api, '/sandboxes');
        return views.map((view) => ({ instance: toInstance(api, view, config), instanceId: view.id }));
      },

      // 200 `deleted` when the release finished in the request, 202 `deleting` while GMI finishes it; both are final.
      destroy: async (config: GmiConfig, instanceId: string) => {
        try {
          await createApi(config).control('DELETE', sandboxPath(instanceId));
        } catch (error) {
          if (!isStatus(error, 404)) throw error;
        }
      },

      runCommand,

      getInfo: async (instance: GmiInstance): Promise<InstanceInfo> => {
        const view = await refresh(instance);
        return {
          id: view.id,
          provider: 'gmi',
          status: infoStatus(view.state),
          createdAt: view.created_at ? new Date(view.created_at) : new Date(0),
          timeout: instance.timeoutMs,
          metadata: {
            state: view.state,
            idcName: view.idc_name,
            templateId: view.template_id,
            ...(view.snapshot_id && { snapshotId: view.snapshot_id }),
            sandboxKey: view.sandbox_key,
            endAt: view.end_at,
            ...(view.product && { product: view.product }),
            ...(view.resources && { resources: view.resources }),
            ...(view.failure && { failure: view.failure }),
          },
        };
      },

      // Port services answer at https://{port}-{sandbox_key}.{domain}. Sandboxes made by this adapter are created
      // without `secure`, so their ports need no traffic token.
      getUrl: async (instance: GmiInstance, options: { port: number; protocol?: string; public?: boolean; newToken?: boolean }) => {
        if (options.public === false || options.newToken) {
          throw new Error('GMI Cloud port URLs from this adapter are public: https://{port}-{sandbox_key}.{domain}.');
        }
        if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
          throw new Error(`Invalid port: ${options.port}`);
        }
        const conn = instance.connection ?? (await connect(instance));
        const ws = options.protocol === 'ws' || options.protocol === 'wss';
        return `${ws ? 'wss' : 'https'}://${options.port}-${conn.sandboxKey}.${conn.domain}`;
      },

      // `POST /sandboxes/{id}/timeout` sets the time left from now (from the pause, for a paused sandbox), so the
      // current deadline is read first and `ms` added to it. GMI re-signs the data-plane token on a new deadline.
      extendLifetime: async (instance: GmiInstance, ms: number): Promise<void> => {
        const view = await refresh(instance);
        if (!view.end_at) return;
        const pausedAt = view.state === 'paused' && view.paused_at ? Date.parse(view.paused_at) : NaN;
        const fromMs = extendFromNowMs(Date.parse(view.end_at), ms, Number.isNaN(pausedAt) ? Date.now() : pausedAt);
        const { data } = await instance.api.control<{ data: { new_end_at?: string } }>('POST', `${sandboxPath(instance.id)}/timeout`, {
          body: { timeout: lifetimeSeconds(fromMs) },
        });
        if (data?.new_end_at) instance.view = { ...instance.view, end_at: data.new_end_at };
        if (instance.timeoutMs > 0) instance.timeoutMs += ms;
        instance.connection = undefined;
      },
      getExpiresAt: async (instance: GmiInstance): Promise<Date | null> => {
        const view = await refresh(instance);
        return view.end_at ? new Date(view.end_at) : null;
      },

      // Pause is accepted as `pausing`; resume only works once it is `paused`, so wait for that.
      pause: async (instance: GmiInstance): Promise<void> => {
        await instance.api.control('POST', `${sandboxPath(instance.id)}/pause`);
        await waitFor(instance, 'paused', ['failed', 'deleting', 'deleted']);
        instance.connection = undefined;
      },
      // A resume keeps the runtime that was left at the pause and re-signs the token: connect again once running.
      resume: async (instance: GmiInstance): Promise<GmiInstance> => {
        await instance.api.control('POST', `${sandboxPath(instance.id)}/resume`);
        await waitFor(instance, 'running', ['failed', 'deleting', 'deleted']);
        await connect(instance);
        return instance;
      },
      pauseCapabilities: gmiPauseCapabilities,

      getInstance: (instance: GmiInstance): GmiInstance => instance,

      // readFile and writeFile use the data plane's file API; the rest run small POSIX shell commands.
      filesystem: {
        readFile: async (instance: GmiInstance, path: string): Promise<string> => {
          const res = await dataPlane(instance, 'GET', '/files', { query: { path: await absolutePath(instance, path) }, timeoutMs: TRANSFER_TIMEOUT_MS });
          return res.text();
        },
        writeFile: async (instance: GmiInstance, path: string, content: string): Promise<void> => {
          const target = await absolutePath(instance, path);
          const upload = () => {
            const form = new FormData();
            form.append('file', new Blob([content]), target.split('/').pop() || 'file');
            return dataPlane(instance, 'POST', '/files', { query: { path: target }, form, timeoutMs: TRANSFER_TIMEOUT_MS });
          };
          try {
            await upload();
          } catch (error) {
            // 404: the parent directory does not exist yet.
            if (!isStatus(error, 404)) throw error;
            await shellFs(instance).mkdir(target.slice(0, target.lastIndexOf('/')) || '/');
            await upload();
          }
        },
        mkdir: (instance: GmiInstance, path: string): Promise<void> => shellFs(instance).mkdir(path),
        readdir: (instance: GmiInstance, path: string): Promise<FileEntry[]> => shellFs(instance).readdir(path),
        exists: (instance: GmiInstance, path: string): Promise<boolean> => shellFs(instance).exists(path),
        remove: (instance: GmiInstance, path: string): Promise<void> => shellFs(instance).remove(path),
      },
    },

    snapshot: {
      // A snapshot is the sandbox's filesystem; memory and processes are not kept and a sandbox made from it boots
      // fresh. The source keeps running, and one snapshot can start many sandboxes. It is `creating` at first.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' },

      create: async (config: GmiConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<Snapshot> => {
        const { data } = await createApi(config).control<{ data: GmiSnapshotView }>('POST', '/snapshots', {
          body: {
            sandbox_id: instanceId,
            ...(options?.name && { name: options.name }),
            ...(options?.metadata && { metadata: stringMap(options.metadata) }),
          },
        });
        if (data.status === 'error') {
          throw new Error(`GMI Cloud snapshot ${data.snapshot_id} failed: ${data.status_reason || data.failure_code || 'no reason given'}`);
        }
        return toSnapshot(data);
      },

      list: async (config: GmiConfig, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const sourceId = options?.instanceId ?? options?.sandboxId;
        const views = await listAll<GmiSnapshotView>(createApi(config), '/snapshots', { source_sandbox_id: sourceId });
        const kept = views.filter((view) => view.status !== 'deleting');
        return kept.slice(0, options?.limit ?? kept.length).map(toSnapshot);
      },

      delete: async (config: GmiConfig, snapshotId: string): Promise<void> => {
        try {
          await createApi(config).control('DELETE', snapshotPath(snapshotId));
        } catch (error) {
          if (!isStatus(error, 404)) throw error;
        }
      },

      waitUntilReady: async (config: GmiConfig, snapshotId: string, options?: { timeoutMs?: number }): Promise<void> => {
        const api = createApi(config);
        const deadline = Date.now() + (options?.timeoutMs ?? SNAPSHOT_READY_TIMEOUT_MS);
        for (let delay = POLL_INITIAL_MS; ; delay = Math.min(delay * 2, POLL_MAX_MS)) {
          const { data } = await api.control<{ data: GmiSnapshotView }>('GET', snapshotPath(snapshotId));
          if (data.status === 'ready') return;
          if (data.status !== 'creating') {
            throw new Error(`GMI Cloud snapshot ${snapshotId} is ${data.status}: ${data.status_reason || data.failure_code || 'not ready'}`);
          }
          if (Date.now() + delay > deadline) throw new Error(`GMI Cloud snapshot ${snapshotId} is not ready yet`);
          await sleep(delay);
        }
      },
    },
  },
});

export default gmi;
