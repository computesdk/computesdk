/**
 * Cathedral Provider for ComputeSDK
 *
 * Runs hardware-encrypted AMD SEV-SNP Linux sandboxes via the Cathedral HTTP API
 * (https://cathedral.computer/openapi.json). Zero external SDK dependencies —
 * talks directly to `/v1/sandboxes` with Node's built-in `fetch`.
 */

import { randomUUID } from 'node:crypto';
import {
  defineProvider,
  escapeShellArg,
  lifetimeSeconds,
  ShellFileSystem,
} from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '@computesdk/provider';
import {
  CATHEDRAL_DEFAULT_TEMPLATE,
  CATHEDRAL_SIZES,
  cathedralCommandLimit,
  cathedralLifetime,
  cathedralPauseCapabilities,
  cathedralRegions,
  cathedralSizes,
  findCathedralSize,
  megabytesToGiB,
} from './metadata';
import type { CathedralConfig, CathedralNetworkMode } from './metadata';

export {
  CATHEDRAL_DEFAULT_DISK_GIB,
  CATHEDRAL_DEFAULT_TEMPLATE,
  CATHEDRAL_DISK_GIB_OPTIONS,
  CATHEDRAL_SIZES,
  cathedralCommandLimit,
  cathedralLifetime,
  cathedralMetadata,
  cathedralPauseCapabilities,
  cathedralRegions,
  cathedralSizes,
} from './metadata';
export type {
  CathedralConfig,
  CathedralNetworkMode,
  CathedralSizeSpec,
  CathedralTemplateSize,
} from './metadata';

export const CATHEDRAL_DEFAULT_BASE_URL = 'https://cathedral.computer';
const SYNC_EXEC_MAX_SECONDS = 45;
const ASYNC_EXEC_MAX_SECONDS = 14_400;
const ASYNC_EXEC_WAIT_SECONDS = 25;
const LIFETIME_EXTEND_MIN_SECONDS = 60;
const LIFETIME_EXTEND_MAX_SECONDS = 86_400;
const CREATE_POLL_TIMEOUT_MS = 120_000;
const DEFAULT_API_TIMEOUT_MS = 60_000;
const FILE_IO_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_SPEND_FLOOR_SECONDS = 86_400;
const PORT_GRANT_REFRESH_MARGIN_MS = 30_000;
const LABEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/;
const MAX_LABELS = 16;

export interface CathedralSandboxData {
  id: string;
  state: string;
  template?: string | null;
  hardware?: string;
  resources?: { cpu: number; memory_gib: number; disk_gib?: number | null } | null;
  network?: string | null;
  egress_allowlist?: string[] | null;
  labels?: Record<string, string>;
  image?: string | null;
  image_digest?: string | null;
  hotel?: string | null;
  region?: string | null;
  sealed?: boolean | null;
  receipt_id?: string | null;
  receipt_url?: string | null;
  paused?: boolean | null;
  paused_at?: string | null;
  lifetime_deadline_at?: string | null;
  lifetime_cap_seconds?: number | null;
  keep_alive?: boolean | null;
  max_spend_usd?: string | number | null;
  created_at?: string | null;
  error?: string | null;
  error_code?: string | null;
  retry_after_s?: number | null;
  [key: string]: unknown;
}

export interface CathedralPortGrant {
  port: number;
  url_hint: string;
  expires_at?: string;
  link_id?: string;
  port_token?: string;
  public?: boolean;
}

export interface CathedralCachedPortGrant {
  grant: CathedralPortGrant;
  isPublic: boolean;
  ttlSeconds?: number;
}

export interface CathedralSandbox {
  id: string;
  data: CathedralSandboxData;
  apiKey: string;
  baseUrl: string;
  teamId?: string;
  timeoutMs: number;
  ports: Map<number, CathedralCachedPortGrant>;
}

interface ResolvedAuth {
  apiKey: string;
  baseUrl: string;
  teamId?: string;
}

interface ExecResponse {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms?: number;
  timed_out?: boolean | null;
  room_receipt_id?: string | null;
  room_receipt_url?: string | null;
}

interface AsyncExecStatusResponse {
  exec_id: string;
  state: 'running' | 'exited' | 'timed_out' | 'killed' | 'lost' | string;
  poll_after_s?: number | null;
  exit_code?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  duration_ms?: number | null;
  timed_out?: boolean;
  message?: string | null;
}

function env(key: string): string | undefined {
  return (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;
}

function resolveAuth(config: CathedralConfig): ResolvedAuth {
  const apiKey = (config.apiKey ?? env('CATHEDRAL_API_KEY') ?? '').trim();
  if (!apiKey) {
    throw new Error(
      'Missing Cathedral API key.\n\n' +
        'Create an API key at https://cathedral.computer\n' +
        'Then pass it: cathedral({ apiKey: "cat_sk_..." })\n' +
        'Or set CATHEDRAL_API_KEY in your environment.',
    );
  }
  const baseUrl = (
    config.baseUrl ??
    env('CATHEDRAL_API_BASE') ??
    env('CATHEDRAL_BASE_URL') ??
    env('CATHEDRAL_API_URL') ??
    CATHEDRAL_DEFAULT_BASE_URL
  )
    .trim()
    .replace(/\/+$/, '');
  const teamId = (config.teamId ?? env('CATHEDRAL_TEAM_ID') ?? '').trim() || undefined;
  return { apiKey, baseUrl, teamId };
}

function buildHeaders(auth: ResolvedAuth, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.apiKey}`,
    ...(auth.teamId ? { 'X-Cathedral-Team': auth.teamId } : {}),
    ...extra,
  };
}

async function apiJson<T>(
  auth: ResolvedAuth,
  method: string,
  path: string,
  options?: {
    body?: unknown;
    idempotencyKey?: string;
    timeoutMs?: number;
    allowNotFound?: boolean;
  },
): Promise<{ status: number; data: T | null }> {
  const headers = buildHeaders(auth, {
    ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
  });
  const res = await fetch(`${auth.baseUrl}${path}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_API_TIMEOUT_MS),
  });
  if (options?.allowNotFound && res.status === 404) {
    return { status: 404, data: null };
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Cathedral API error (${res.status}) on ${method} ${path}: ${text}`);
  }
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}

function sanitizeLabels(
  metadata?: Record<string, unknown>,
  name?: string,
): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  let count = 0;
  const add = (k: string, v: unknown) => {
    if (count >= MAX_LABELS || v === undefined || v === null) return;
    if (!LABEL_KEY_RE.test(k)) return;
    const str = typeof v === 'string' ? v : JSON.stringify(v);
    if (!str || str.length > 128) return;
    labels[k] = str;
    count++;
  };
  if (metadata) {
    for (const [k, v] of Object.entries(metadata)) add(k, v);
  }
  if (name && !labels.name) add('name', name);
  return count > 0 ? labels : undefined;
}

function computeMaxSpendUsd(hourlyRateUsd: number, lifetimeSec: number): string {
  // Cathedral's POST /v1/sandboxes/{id}/lifetime endpoint cannot raise max_spend_usd after
  // creation, so size the auto-computed spend cap to cover at least 24 hours (with 25% headroom)
  // when timeout is set without an explicit maxSpendUsd.
  const effectiveSec = Math.max(lifetimeSec, DEFAULT_MAX_SPEND_FLOOR_SECONDS);
  const raw = hourlyRateUsd * (effectiveSec / 3600) * 1.25;
  const cents = Math.min(100_000, Math.max(2, Math.ceil(raw * 100)));
  return (cents / 100).toFixed(2);
}

function isPortGrantExpired(grant: CathedralPortGrant): boolean {
  if (grant.expires_at === undefined || grant.expires_at === null) return false;
  const expiresMs = Date.parse(grant.expires_at);
  if (Number.isNaN(expiresMs)) return true;
  return expiresMs - Date.now() < PORT_GRANT_REFRESH_MARGIN_MS;
}

/** Maps ComputeSDK create options + provider config onto POST /v1/sandboxes body. */
export function buildCreateBody(
  config: CathedralConfig,
  options: CreateInstanceOptions = {},
): { body: Record<string, unknown>; timeoutMs: number } {
  const opts = options as CreateInstanceOptions & {
    network?: CathedralNetworkMode;
    egressAllowlist?: string[];
    maxSpendUsd?: string | number;
    ownHostsOnly?: boolean;
    requiredHardware?: 'amd_sev_snp';
    template?: string;
  };

  const cpu = typeof (opts.cpu ?? opts.vcpus ?? opts.cpus) === 'number'
    ? Number(opts.cpu ?? opts.vcpus ?? opts.cpus)
    : undefined;
  const memoryGiB = megabytesToGiB(opts.memory ?? opts.memoryMiB ?? opts.memoryMb ?? opts.memMiB);
  const diskGiB = megabytesToGiB(opts.diskMb ?? opts.diskMiB);

  const explicitTemplate = opts.templateId ?? opts.template;
  const hasResourceOverride = cpu !== undefined || memoryGiB !== undefined;

  const body: Record<string, unknown> = {
    required_hardware: opts.requiredHardware ?? config.requiredHardware ?? 'amd_sev_snp',
  };

  let matchedSize = findCathedralSize(
    explicitTemplate ?? (hasResourceOverride ? undefined : (config.template ?? CATHEDRAL_DEFAULT_TEMPLATE)),
    cpu,
    memoryGiB,
  );

  if (explicitTemplate) {
    body.template = explicitTemplate;
    if (diskGiB !== undefined) {
      body.resources = {
        ...(matchedSize ? { cpu: matchedSize.vcpus, memory_gib: matchedSize.memoryGiB } : {}),
        disk_gib: diskGiB,
      };
    }
  } else if (hasResourceOverride) {
    body.resources = {
      ...(cpu !== undefined ? { cpu } : {}),
      ...(memoryGiB !== undefined ? { memory_gib: memoryGiB } : {}),
      ...(diskGiB !== undefined ? { disk_gib: diskGiB } : {}),
    };
  } else {
    const defaultTpl = config.template ?? CATHEDRAL_DEFAULT_TEMPLATE;
    body.template = defaultTpl;
    if (diskGiB !== undefined) {
      matchedSize = findCathedralSize(defaultTpl);
      body.resources = {
        ...(matchedSize ? { cpu: matchedSize.vcpus, memory_gib: matchedSize.memoryGiB } : {}),
        disk_gib: diskGiB,
      };
    }
  }

  const image = opts.image ?? config.image;
  if (image) body.image = image;

  const network: CathedralNetworkMode = opts.network ?? config.network ?? 'internet';
  body.network = network;

  const allowlist = opts.egressAllowlist ?? config.egressAllowlist;
  if (network === 'allowlist' && allowlist && allowlist.length > 0) {
    body.egress_allowlist = allowlist;
  }

  if (opts.envs && Object.keys(opts.envs).length > 0) {
    body.env_vars = opts.envs;
  }

  const labels = sanitizeLabels(opts.metadata, opts.name);
  if (labels) body.labels = labels;

  const ownHostsOnly = opts.ownHostsOnly ?? config.ownHostsOnly;
  if (ownHostsOnly !== undefined) body.own_hosts_only = ownHostsOnly;

  const effectiveTimeoutMs = opts.timeout ?? config.timeout;
  let resolvedTimeoutMs = 0;
  if (effectiveTimeoutMs !== undefined) {
    const seconds = Math.max(60, lifetimeSeconds(effectiveTimeoutMs));
    body.lifetime_seconds = seconds;
    resolvedTimeoutMs = seconds * 1000;
    const explicitMaxSpend = opts.maxSpendUsd ?? config.maxSpendUsd;
    if (explicitMaxSpend !== undefined) {
      body.max_spend_usd = String(explicitMaxSpend);
    } else {
      const hourlyRate = matchedSize?.hourlyRateUsd ?? CATHEDRAL_SIZES[1]!.hourlyRateUsd;
      body.max_spend_usd = computeMaxSpendUsd(hourlyRate, seconds);
    }
  } else {
    const explicitMaxSpend = opts.maxSpendUsd ?? config.maxSpendUsd;
    if (explicitMaxSpend !== undefined) {
      body.max_spend_usd = String(explicitMaxSpend);
    }
  }

  return { body, timeoutMs: resolvedTimeoutMs };
}

function toSandbox(auth: ResolvedAuth, data: CathedralSandboxData, timeoutMs = 0): CathedralSandbox {
  return {
    id: data.id,
    data,
    ...auth,
    timeoutMs,
    ports: new Map(),
  };
}

function mapStatus(data: CathedralSandboxData): InstanceInfo['status'] {
  if (data.state === 'failed') return 'error';
  if (data.state === 'deleting' || data.state === 'deleted' || data.state === 'stopped') return 'stopped';
  return 'running';
}

function isWorkPath(filePath: string): boolean {
  if (!filePath.startsWith('/')) return true;
  return filePath === '/work' || filePath.startsWith('/work/');
}

function normalizeWorkPath(filePath: string): string {
  if (!filePath.startsWith('/')) {
    return `/work/${filePath.replace(/^\.\/+/, '')}`;
  }
  return filePath;
}

async function waitUntilRunning(
  auth: ResolvedAuth,
  initial: CathedralSandboxData,
): Promise<CathedralSandboxData> {
  let current = initial;
  const deadline = Date.now() + CREATE_POLL_TIMEOUT_MS;
  while (current.state === 'creating' || current.state === 'pending') {
    if (Date.now() > deadline) {
      throw new Error(`Cathedral sandbox ${current.id} did not reach running state within ${CREATE_POLL_TIMEOUT_MS}ms`);
    }
    const waitMs = Math.min(2_000, Math.max(250, (current.retry_after_s ?? 1) * 1000));
    await new Promise((r) => setTimeout(r, waitMs));
    const { data } = await apiJson<CathedralSandboxData>(
      auth,
      'GET',
      `/v1/sandboxes/${encodeURIComponent(current.id)}`,
    );
    if (!data) throw new Error(`Cathedral sandbox ${current.id} disappeared during creation`);
    current = data;
  }
  if (current.state === 'failed') {
    throw new Error(
      `Cathedral sandbox ${current.id} failed during creation (${current.error_code ?? 'unknown'}): ${current.error ?? 'no details'}`,
    );
  }
  return current;
}

async function runSyncExec(
  sandbox: CathedralSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const start = Date.now();
  const timeoutSeconds = options?.timeout
    ? Math.max(1, Math.min(SYNC_EXEC_MAX_SECONDS, Math.ceil(options.timeout / 1000)))
    : SYNC_EXEC_MAX_SECONDS;
  const body: Record<string, unknown> = {
    command,
    timeout_seconds: timeoutSeconds,
  };
  if (options?.cwd) body.cwd = options.cwd;
  if (options?.env && Object.keys(options.env).length > 0) body.env = options.env;

  const { data } = await apiJson<ExecResponse>(
    sandbox,
    'POST',
    `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/exec`,
    {
      body,
      timeoutMs: (timeoutSeconds + 15) * 1000,
    },
  );
  if (!data) throw new Error(`Cathedral sandbox ${sandbox.id} not found during exec`);
  const exitCode = data.timed_out ? 124 : data.exit_code;
  return {
    stdout: data.stdout ?? '',
    stderr: data.stderr ?? '',
    exitCode,
    durationMs: data.duration_ms ?? (Date.now() - start),
  };
}

async function runAsyncExec(
  sandbox: CathedralSandbox,
  command: string,
  options: RunCommandOptions,
): Promise<CommandResult> {
  const start = Date.now();
  const timeoutSeconds = Math.max(
    1,
    Math.min(ASYNC_EXEC_MAX_SECONDS, Math.ceil((options.timeout ?? 60_000) / 1000)),
  );
  const body: Record<string, unknown> = {
    command,
    timeout_seconds: timeoutSeconds,
  };
  if (options.cwd) body.cwd = options.cwd;
  if (options.env && Object.keys(options.env).length > 0) body.env = options.env;

  const { data: started } = await apiJson<AsyncExecStatusResponse>(
    sandbox,
    'POST',
    `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/execs`,
    {
      body,
      idempotencyKey: randomUUID(),
      timeoutMs: 30_000,
    },
  );
  if (!started?.exec_id) {
    throw new Error(`Cathedral async exec did not return exec_id for sandbox ${sandbox.id}`);
  }

  let status = started;
  const hardDeadline = Date.now() + (timeoutSeconds + 60) * 1000;
  while (status.state === 'running') {
    if (Date.now() > hardDeadline) {
      return {
        stdout: status.stdout ?? '',
        stderr: status.stderr ?? 'Command timed out waiting for Cathedral background exec',
        exitCode: 124,
        durationMs: Date.now() - start,
      };
    }
    const { data: polled } = await apiJson<AsyncExecStatusResponse>(
      sandbox,
      'GET',
      `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/execs/${encodeURIComponent(started.exec_id)}?wait=${ASYNC_EXEC_WAIT_SECONDS}`,
      { timeoutMs: (ASYNC_EXEC_WAIT_SECONDS + 15) * 1000 },
    );
    if (!polled) {
      throw new Error(`Cathedral background exec ${started.exec_id} not found`);
    }
    status = polled;
  }

  const exitCode = status.timed_out || status.state === 'timed_out'
    ? 124
    : (status.exit_code ?? (status.state === 'exited' ? 0 : 1));
  return {
    stdout: status.stdout ?? '',
    stderr: status.stderr ?? (status.message && exitCode !== 0 ? status.message : ''),
    exitCode,
    durationMs: status.duration_ms ?? (Date.now() - start),
  };
}

async function execCommand(
  sandbox: CathedralSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  if (options?.background) {
    const detached = `if command -v setsid >/dev/null 2>&1; then setsid nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 </dev/null & else nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 </dev/null & fi`;
    return runSyncExec(sandbox, detached, {
      cwd: options.cwd,
      env: options.env,
      timeout: Math.min(options.timeout ?? 15_000, SYNC_EXEC_MAX_SECONDS * 1000),
    });
  }
  if (options?.timeout && options.timeout > SYNC_EXEC_MAX_SECONDS * 1000) {
    return runAsyncExec(sandbox, command, options);
  }
  return runSyncExec(sandbox, command, options);
}

function shellFsFor(
  sandbox: CathedralSandbox,
  run: (sb: CathedralSandbox, cmd: string, opts?: RunCommandOptions) => Promise<CommandResult>,
): ShellFileSystem {
  return new ShellFileSystem((cmd, opts) => run(sandbox, cmd, opts));
}

export const cathedral = defineProvider<CathedralSandbox, CathedralConfig>({
  name: 'cathedral',
  regions: cathedralRegions,
  sizes: cathedralSizes,
  methods: {
    instances: {
      lifetime: cathedralLifetime,
      commandLimit: cathedralCommandLimit,
      pauseCapabilities: cathedralPauseCapabilities,

      create: async (config: CathedralConfig, options?: CreateInstanceOptions) => {
        const auth = resolveAuth(config);
        const { body, timeoutMs } = buildCreateBody(config, options);
        const { data } = await apiJson<CathedralSandboxData>(auth, 'POST', '/v1/sandboxes', {
          body,
          idempotencyKey: randomUUID(),
          timeoutMs: CREATE_POLL_TIMEOUT_MS,
        });
        if (!data?.id) throw new Error('Cathedral API returned no sandbox on create');
        const running = await waitUntilRunning(auth, data);
        return { instance: toSandbox(auth, running, timeoutMs), instanceId: running.id };
      },

      getById: async (config: CathedralConfig, instanceId: string) => {
        const auth = resolveAuth(config);
        const { data } = await apiJson<CathedralSandboxData>(
          auth,
          'GET',
          `/v1/sandboxes/${encodeURIComponent(instanceId)}`,
          { allowNotFound: true },
        );
        if (!data || data.state === 'deleted') return null;
        return { instance: toSandbox(auth, data), instanceId: data.id };
      },

      list: async (config: CathedralConfig) => {
        const auth = resolveAuth(config);
        const { data } = await apiJson<{ sandboxes?: CathedralSandboxData[] }>(
          auth,
          'GET',
          '/v1/sandboxes?state=running',
        );
        return (data?.sandboxes ?? []).map((row) => ({
          instance: toSandbox(auth, row),
          instanceId: row.id,
        }));
      },

      destroy: async (config: CathedralConfig, instanceId: string) => {
        const auth = resolveAuth(config);
        await apiJson(auth, 'DELETE', `/v1/sandboxes/${encodeURIComponent(instanceId)}`, {
          idempotencyKey: randomUUID(),
          allowNotFound: true,
        });
      },

      runCommand: async (
        sandbox: CathedralSandbox,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => execCommand(sandbox, command, options),

      getInfo: async (sandbox: CathedralSandbox): Promise<InstanceInfo> => {
        const { data } = await apiJson<CathedralSandboxData>(
          sandbox,
          'GET',
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}`,
          { allowNotFound: true },
        );
        const current = data ?? { ...sandbox.data, state: 'deleted' };
        sandbox.data = current;
        return {
          id: sandbox.id,
          provider: 'cathedral',
          status: mapStatus(current),
          createdAt: current.created_at ? new Date(current.created_at) : new Date(),
          timeout: sandbox.timeoutMs,
          metadata: {
            state: current.state,
            template: current.template,
            hardware: current.hardware,
            sealed: current.sealed,
            hotel: current.hotel,
            region: current.region,
            resources: current.resources,
            network: current.network,
            paused: current.paused,
            receiptId: current.receipt_id,
            receiptUrl: current.receipt_url,
            lifetimeDeadlineAt: current.lifetime_deadline_at,
          },
        };
      },

      getExpiresAt: async (sandbox: CathedralSandbox): Promise<Date | null> => {
        const { data } = await apiJson<CathedralSandboxData>(
          sandbox,
          'GET',
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}`,
          { allowNotFound: true },
        );
        if (data) sandbox.data = data;
        const current = data ?? sandbox.data;
        if (current.keep_alive) return null;
        return current.lifetime_deadline_at ? new Date(current.lifetime_deadline_at) : null;
      },

      extendLifetime: async (sandbox: CathedralSandbox, ms: number): Promise<void> => {
        if (sandbox.data.keep_alive) return;
        let remainingSeconds = Math.max(LIFETIME_EXTEND_MIN_SECONDS, lifetimeSeconds(ms));
        while (remainingSeconds > 0) {
          const chunk = Math.min(LIFETIME_EXTEND_MAX_SECONDS, Math.max(LIFETIME_EXTEND_MIN_SECONDS, remainingSeconds));
          const { data } = await apiJson<CathedralSandboxData>(
            sandbox,
            'POST',
            `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/lifetime`,
            {
              body: { extend_by_seconds: chunk },
              idempotencyKey: randomUUID(),
            },
          );
          if (data) sandbox.data = data;
          remainingSeconds -= chunk;
        }
        sandbox.timeoutMs += ms;
      },

      pause: async (sandbox: CathedralSandbox): Promise<void> => {
        const { data } = await apiJson<CathedralSandboxData>(
          sandbox,
          'POST',
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/pause`,
          { idempotencyKey: randomUUID() },
        );
        if (data) sandbox.data = data;
      },

      resume: async (sandbox: CathedralSandbox): Promise<void> => {
        const { data } = await apiJson<CathedralSandboxData>(
          sandbox,
          'POST',
          `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/resume`,
          { idempotencyKey: randomUUID() },
        );
        if (data) sandbox.data = data;
      },

      getUrl: async (
        sandbox: CathedralSandbox,
        options: { port: number; protocol?: string; public?: boolean; ttlSeconds?: number },
      ): Promise<string> => {
        let cached = sandbox.ports.get(options.port);
        if (
          cached &&
          (isPortGrantExpired(cached.grant) ||
            (options.public !== undefined && options.public !== cached.isPublic) ||
            (options.ttlSeconds !== undefined && options.ttlSeconds !== cached.ttlSeconds))
        ) {
          sandbox.ports.delete(options.port);
          cached = undefined;
        }
        if (!cached) {
          const { data } = await apiJson<CathedralPortGrant>(
            sandbox,
            'POST',
            `/v1/sandboxes/${encodeURIComponent(sandbox.id)}/ports`,
            {
              body: {
                port: options.port,
                ...(options.public !== undefined ? { public: options.public } : {}),
                ...(options.ttlSeconds !== undefined ? { ttl_seconds: options.ttlSeconds } : {}),
              },
            },
          );
          if (!data?.url_hint) {
            throw new Error(`Cathedral did not return a URL for port ${options.port} on sandbox ${sandbox.id}`);
          }
          cached = {
            grant: data,
            isPublic: options.public ?? data.public ?? false,
            ttlSeconds: options.ttlSeconds,
          };
          sandbox.ports.set(options.port, cached);
        }
        const url = cached.grant.url_hint.replace(/\/+$/, '');
        if (options.protocol === 'ws' || options.protocol === 'wss') {
          return url.replace(/^https:/, 'wss:');
        }
        return url;
      },

      getInstance: (sandbox: CathedralSandbox): CathedralSandbox => sandbox,

      filesystem: {
        readFile: async (sandbox: CathedralSandbox, path: string, run): Promise<string> => {
          if (isWorkPath(path)) {
            const target = normalizeWorkPath(path);
            const res = await fetch(
              `${sandbox.baseUrl}/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(target)}`,
              {
                headers: buildHeaders(sandbox),
                signal: AbortSignal.timeout(FILE_IO_TIMEOUT_MS),
              },
            );
            if (res.ok) return await res.text();
            if (res.status === 404) {
              throw new Error(`ENOENT: no such file or directory, open '${path}'`);
            }
            const body = await res.text();
            throw new Error(`Cathedral file read failed (${res.status}) for '${path}': ${body}`);
          }
          return shellFsFor(sandbox, run).readFile(path);
        },

        writeFile: async (sandbox: CathedralSandbox, path: string, content: string, run): Promise<void> => {
          if (isWorkPath(path)) {
            const target = normalizeWorkPath(path);
            const res = await fetch(
              `${sandbox.baseUrl}/v1/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(target)}`,
              {
                method: 'PUT',
                headers: buildHeaders(sandbox, { 'Content-Type': 'application/octet-stream' }),
                body: content,
                signal: AbortSignal.timeout(FILE_IO_TIMEOUT_MS),
              },
            );
            if (res.ok) return;
            const body = await res.text();
            throw new Error(`Cathedral file write failed (${res.status}) for '${path}': ${body}`);
          }
          return shellFsFor(sandbox, run).writeFile(path, content);
        },

        mkdir: async (sandbox: CathedralSandbox, path: string, run): Promise<void> =>
          shellFsFor(sandbox, run).mkdir(path),

        readdir: async (sandbox: CathedralSandbox, path: string, run): Promise<FileEntry[]> =>
          shellFsFor(sandbox, run).readdir(path),

        exists: async (sandbox: CathedralSandbox, path: string, run): Promise<boolean> =>
          shellFsFor(sandbox, run).exists(path),

        remove: async (sandbox: CathedralSandbox, path: string, run): Promise<void> =>
          shellFsFor(sandbox, run).remove(path),
      },
    },
  },
});

export default cathedral;
