/**
 * @computesdk/codewire — Codewire provider for ComputeSDK.
 *
 * Wraps `@codewire/sdk` to map the ComputeSDK provider interface onto
 * Codewire's hosted Cloud Hypervisor VM (`standard`) and `gvisor` sandboxes.
 */

import { Codewire, CodewireError, Environment, Sandbox, TimeoutError } from '@codewire/sdk';
import type {
  CreateEnvironmentRequest,
  CreatePresetRequest,
  PresetData,
  ProjectSpec,
  SandboxSnapshot,
} from '@codewire/sdk';
import {
  defineProvider,
  escapeShellArg,
  InstanceSizeError,
  TIMEOUT_EXIT_CODE,
} from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateTemplateOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  ListTemplatesOptions,
  ProcessHandle,
  RunCommandOptions,
  StartProcessOptions,
} from '@computesdk/provider';
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  runCodewireCommand,
  startCodewireProcess,
  streamCodewireCommand,
} from './process';

export type CodewireIsolationTier = 'standard' | 'gvisor' | 'confidential';

export interface CodewireConfig {
  /** Codewire API key (`cw_...`). Falls back to `CODEWIRE_API_KEY`. */
  apiKey?: string;
  /** Codewire organization ID. Falls back to `CODEWIRE_ORGANIZATION_ID` / `CODEWIRE_ORG_ID`, or auto-discovered from the API key. */
  organizationId?: string;
  /** Codewire API base URL. Falls back to `CODEWIRE_API_URL` / `CODEWIRE_SERVER_URL` / `https://codewire.sh`. */
  apiUrl?: string;
  /** Default isolation tier (`standard` Cloud Hypervisor VM or `gvisor`). Defaults to `standard`. */
  isolationTier?: CodewireIsolationTier;
  /** Default sandbox TTL in seconds. Defaults to `3600`. */
  defaultTtlSeconds?: number;
  /** Default workspace CPU millicores when not overridden per-create. Omit to use platform warm-pool defaults. */
  cpuMillicores?: number;
  /** Default workspace memory in MiB when not overridden per-create. Omit to use platform warm-pool defaults. */
  memoryMiB?: number;
  /** Default workspace disk in GiB when not overridden per-create. Omit to use platform warm-pool defaults. */
  diskGiB?: number;
  /** Per-request HTTP timeout in milliseconds. Defaults to `120_000`. */
  timeout?: number;
}

export interface CodewireSandboxHandle {
  id: string;
  orgId: string;
  apiUrl: string;
  apiKey: string;
  client: Codewire;
  env?: Environment;
  sandbox?: Sandbox;
  isolationTier: CodewireIsolationTier;
  state: string;
  createdAt: string;
  cpuMillicores?: number;
  memoryMb?: number;
  diskGb?: number;
}

export interface CodewireSnapshot {
  id: string;
  provider: 'codewire';
  createdAt: Date;
  metadata?: Record<string, unknown>;
}

export interface CodewireCreateTemplateOptions extends CreateTemplateOptions {
  /** Container image reference (e.g. `node:22`, `python:3.12-slim`). Defaults to `workspace`. */
  image?: string;
  /** Optional unique preset slug within the organization. */
  slug?: string;
  /** Initial working directory inside sandboxes created from this preset. Defaults to `/workspace`. */
  workingDirectory?: string;
  /** Default environment variables baked into the preset. */
  envs?: Record<string, string>;
  /** Optional install command run during setup. */
  installCommand?: string;
  /** Optional startup script run when a sandbox starts. */
  startupScript?: string;
  /** Default CPU millicores for sandboxes created from this preset. */
  cpuMillicores?: number;
  /** Default memory in MiB for sandboxes created from this preset. */
  memoryMiB?: number;
  /** Default disk in GiB for sandboxes created from this preset. */
  diskGiB?: number;
  /** Default sandbox TTL in seconds. */
  defaultTtlSeconds?: number;
}

export interface CodewireTemplate {
  id: string;
  name: string;
  provider: 'codewire';
  createdAt: Date;
  description?: string;
  slug?: string;
  official: boolean;
  image?: string;
  buildStatus: string;
  metadata?: Record<string, unknown>;
}

interface ResolvedContext {
  client: Codewire;
  orgId: string;
  apiUrl: string;
  apiKey: string;
}

type ConfigWithContext = CodewireConfig & {
  __ctxPromise?: Promise<ResolvedContext>;
};

const DEFAULT_API_URL = 'https://codewire.sh';
const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_READY_TIMEOUT_MS = 120_000;
// `Environment.extendTtl` adds 60..86400 seconds per call (environment.d.ts:90).
const MIN_TTL_EXTENSION_SECONDS = 60;
const MAX_TTL_EXTENSION_SECONDS = 86_400;
const SNAPSHOT_DELETE_RETRY_BUDGET_MS = 15_000;
const SNAPSHOT_DELETE_INITIAL_BACKOFF_MS = 500;
const SNAPSHOT_DELETE_MAX_BACKOFF_MS = 3_000;

// Reuse resolved organization discovery and Codewire clients across repeated
// `codewire({ apiKey })` factory calls with identical credentials so callers
// that create fresh provider instances per operation do not pay an extra
// `ListOrganizations` round trip on every create.
const resolvedContextCache = new Map<string, Promise<ResolvedContext>>();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const sandboxTimeouts = new WeakMap<CodewireSandboxHandle, number>();

// Codewire FileService/WriteFiles caps concurrent write batches per environment at 2.
// Queue writeFile calls per sandbox handle so Promise.all([writeFile(...), ...])
// never hits `resource_exhausted`.
const WRITE_BATCH_CONCURRENCY = 2;
const writeSemaphores = new WeakMap<
  CodewireSandboxHandle,
  { active: number; queue: Array<() => void> }
>();

async function withWriteSlot<T>(
  handle: CodewireSandboxHandle,
  fn: () => Promise<T>
): Promise<T> {
  let state = writeSemaphores.get(handle);
  if (!state) {
    state = { active: 0, queue: [] };
    writeSemaphores.set(handle, state);
  }
  if (state.active >= WRITE_BATCH_CONCURRENCY) {
    await new Promise<void>((resolve) => state!.queue.push(resolve));
  }
  state.active += 1;
  try {
    return await fn();
  } finally {
    state.active -= 1;
    const next = state.queue.shift();
    if (next) next();
  }
}

export const CODEWIRE_SIZE_SHAPES: Readonly<
  Partial<Record<InstanceSizeClass, { vcpus: number; memoryMiB: number; diskGiB: number }>>
> = Object.freeze({
  xs: Object.freeze({ vcpus: 1, memoryMiB: 1024, diskGiB: 120 }),
  sm: Object.freeze({ vcpus: 1, memoryMiB: 2048, diskGiB: 120 }),
  md: Object.freeze({ vcpus: 2, memoryMiB: 4096, diskGiB: 120 }),
  lg: Object.freeze({ vcpus: 4, memoryMiB: 8192, diskGiB: 120 }),
  xl: Object.freeze({ vcpus: 8, memoryMiB: 16384, diskGiB: 120 }),
  '2xl': Object.freeze({ vcpus: 16, memoryMiB: 32768, diskGiB: 120 }),
});

function resolveApiKey(config: CodewireConfig): string {
  const apiKey = config.apiKey ?? process.env.CODEWIRE_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing API key for codewire.\n\n' +
        'Get your key in your Codewire organization settings.\n' +
        'Then pass it: codewire({ apiKey: "cw_..." })\n' +
        'Or set CODEWIRE_API_KEY in your environment.'
    );
  }
  return apiKey;
}

function resolveApiUrl(config: CodewireConfig): string {
  return (
    config.apiUrl ??
    process.env.CODEWIRE_API_URL ??
    process.env.CODEWIRE_SERVER_URL ??
    DEFAULT_API_URL
  ).replace(/\/+$/, '');
}

/**
 * Connect-JSON helper retained only for RPCs not yet exposed on `@codewire/sdk@0.2.0`'s
 * public client (`OrganizationService/ListOrganizations` and SnapshotService
 * `GetSnapshot` / `ListSnapshots` / `DeleteSnapshot`).
 */
async function connectPost<T>(
  apiUrl: string,
  apiKey: string,
  procedure: string,
  body: Record<string, unknown>,
  timeoutMs = 120_000
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiUrl}/${procedure}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // leave parsed empty
      }
    }
    if (!res.ok) {
      const code = typeof parsed.code === 'string' ? parsed.code : `http_${res.status}`;
      const msg = typeof parsed.message === 'string' ? parsed.message : text || `HTTP ${res.status}`;
      const err = new Error(`Codewire ${procedure} failed (${code}): ${msg}`) as Error & {
        status?: number;
        code?: string;
        details?: unknown;
      };
      err.status = res.status;
      err.code = code;
      err.details = parsed.details;
      throw err;
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverOrganizationId(apiUrl: string, apiKey: string): Promise<string> {
  const data = await connectPost<{
    organizations?: Array<{ organization?: { id?: string } }>;
  }>(apiUrl, apiKey, 'codewire.v1.OrganizationService/ListOrganizations', {}, 30_000);
  const orgs = data.organizations ?? [];
  if (orgs.length > 1) {
    throw new Error(
      'This Codewire credential belongs to multiple organizations. Set CODEWIRE_ORGANIZATION_ID or pass organizationId.'
    );
  }
  const orgId = orgs[0]?.organization?.id;
  if (!orgId) {
    throw new Error(
      'Could not auto-discover a Codewire organization for this API key. Set CODEWIRE_ORGANIZATION_ID or pass organizationId.'
    );
  }
  return orgId;
}

async function getContext(config: ConfigWithContext): Promise<ResolvedContext> {
  if (config.__ctxPromise) {
    return config.__ctxPromise;
  }

  const apiKey = resolveApiKey(config);
  const apiUrl = resolveApiUrl(config);
  const explicitOrgId =
    config.organizationId ??
    process.env.CODEWIRE_ORGANIZATION_ID ??
    process.env.CODEWIRE_ORG_ID;
  const timeout = config.timeout ?? 120_000;
  const cacheKey = `${apiUrl}\0${apiKey}\0${explicitOrgId ?? ''}\0${timeout}`;

  let cached = resolvedContextCache.get(cacheKey);
  if (!cached) {
    const pending = (async () => {
      const orgId = explicitOrgId ?? (await discoverOrganizationId(apiUrl, apiKey));
      const client = new Codewire({
        apiKey,
        organizationId: orgId,
        apiUrl,
        timeout,
      });
      return { client, orgId, apiUrl, apiKey };
    })().catch((err) => {
      if (resolvedContextCache.get(cacheKey) === pending) {
        resolvedContextCache.delete(cacheKey);
      }
      if (config.__ctxPromise === pending) {
        config.__ctxPromise = undefined;
      }
      throw err;
    });
    resolvedContextCache.set(cacheKey, pending);
    cached = pending;
  }

  config.__ctxPromise = cached;
  return cached;
}

function isSnapshotInUseError(err: unknown): boolean {
  const e = err as Error & { status?: number; code?: string };
  if (e?.status === 409) {
    return true;
  }
  const code = typeof e?.code === 'string' ? e.code.toLowerCase() : '';
  if (code === 'failed_precondition' || code === 'already_exists') {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('snapshot_in_use') || msg.includes('in use');
}

function mapStatus(state: string): 'running' | 'stopped' | 'error' {
  const normalized = state.toLowerCase();
  if (normalized === 'running' || normalized === 'environment_state_running') {
    return 'running';
  }
  if (
    normalized === 'error' ||
    normalized === 'failed' ||
    normalized === 'environment_state_error'
  ) {
    return 'error';
  }
  return 'stopped';
}

function isWorkspaceFilePath(p: string): boolean {
  if (!p) return false;
  if (p === '/workspace' || p.startsWith('/workspace/')) {
    return !p.split('/').includes('..');
  }
  return !p.startsWith('/') && !p.split('/').includes('..');
}

function toWorkspaceAbsolute(p: string): string {
  if (p === '/workspace' || p.startsWith('/workspace/')) return p;
  return `/workspace/${p.replace(/^\/+/, '')}`;
}

function joinPath(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`;
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

function fromEnvironment(ctx: ResolvedContext, env: Environment): CodewireSandboxHandle {
  return {
    id: env.id,
    orgId: ctx.orgId,
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    client: ctx.client,
    env,
    isolationTier: env.isolation_tier as CodewireIsolationTier,
    state: env.state,
    createdAt: env.created_at,
    cpuMillicores: env.cpu_millicores,
    memoryMb: env.memory_mb,
    diskGb: env.disk_gb,
  };
}

function fromSandbox(ctx: ResolvedContext, sandbox: Sandbox): CodewireSandboxHandle {
  return {
    ...fromEnvironment(ctx, sandbox.environment),
    sandbox,
  };
}

async function ensureSandbox(handle: CodewireSandboxHandle): Promise<Sandbox> {
  if (!handle.sandbox) {
    handle.sandbox = await handle.client.sandboxes.get(handle.id);
    if (!handle.env) {
      handle.env = handle.sandbox.environment;
    }
  }
  return handle.sandbox;
}

function mapPresetToTemplate(preset: PresetData): CodewireTemplate {
  return {
    id: preset.id,
    name: preset.name,
    provider: 'codewire',
    createdAt: new Date(preset.created_at),
    ...(preset.description ? { description: preset.description } : {}),
    ...(preset.slug ? { slug: preset.slug } : {}),
    official: preset.official,
    ...(preset.project_spec.image ? { image: preset.project_spec.image } : {}),
    buildStatus: preset.build_status,
    metadata: {
      slug: preset.slug ?? undefined,
      official: preset.official,
      buildStatus: preset.build_status,
      image: preset.project_spec.image,
      workingDirectory: preset.project_spec.working_directory,
      defaultTtlSeconds: preset.default_ttl_seconds ?? undefined,
    },
  };
}

async function waitForStopped(
  ctx: ResolvedContext,
  envId: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const env = await ctx.client.environments.get(envId);
    const state = env.state.toLowerCase();
    if (state === 'stopped') {
      return;
    }
    if (state === 'error' || state === 'deleted' || state === 'destroyed') {
      throw new Error(`Codewire environment ${envId} entered state ${state} while stopping`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Codewire environment ${envId} did not stop within ${timeoutMs}ms`);
}

async function waitForSnapshotReadyConnect(
  ctx: ResolvedContext,
  snapshotId: string,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await connectPost<{ snapshot?: Record<string, unknown> }>(
      ctx.apiUrl,
      ctx.apiKey,
      'codewire.v1.SnapshotService/GetSnapshot',
      { orgId: ctx.orgId, snapshotId },
      30_000
    );
    const snap = res.snapshot;
    const state = String(snap?.state ?? '').toUpperCase();
    if (state === 'SNAPSHOT_STATE_READY' || state === 'READY') {
      return snap ?? { id: snapshotId, state };
    }
    if (state === 'SNAPSHOT_STATE_FAILED' || state === 'FAILED') {
      const code = snap?.failureCode ?? snap?.failure_code ?? 'unknown';
      throw new Error(`Codewire snapshot ${snapshotId} failed (${code})`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Codewire snapshot ${snapshotId} not ready after ${timeoutMs}ms`);
}

export const codewire = defineProvider<
  CodewireSandboxHandle,
  ConfigWithContext,
  CodewireTemplate,
  CodewireSnapshot
>({
  name: 'codewire',
  regions: {
    // Codewire hosted runtime clusters currently run in Europe (ams3, fra).
    support: () => ({ placement: 'fixed', regions: { eu: ['eu'] } }),
  },
  sizes: (_config, profile, options) => {
    const raw = options as Record<string, unknown> | undefined;
    if (raw?.cpuMillicores !== undefined || raw?.diskGiB !== undefined) {
      throw new InstanceSizeError(
        'conflict',
        'cannot combine sizeClass with native Codewire cpuMillicores/diskGiB'
      );
    }
    const shape = CODEWIRE_SIZE_SHAPES[profile.sizeClass];
    if (!shape) {
      return {
        status: 'unsupported',
        reason: 'Codewire standard sizes span xs (1/1 GiB) through 2xl (16/32 GiB).',
      };
    }
    return {
      status: 'supported',
      nativeOptions: {
        cpuMillicores: shape.vcpus * 1000,
        memoryMiB: shape.memoryMiB,
        diskGiB: shape.diskGiB,
      },
      resolved: {
        vcpus: shape.vcpus,
        memoryMiB: shape.memoryMiB,
        diskMiB: shape.diskGiB * 1024,
      },
    };
  },
  methods: {
    instances: {
      create: async (config: ConfigWithContext, options?: CreateInstanceOptions) => {
        const ctx = await getContext(config);
        const raw = (options ?? {}) as CreateInstanceOptions & {
          size?: InstanceSizeClass;
          cpuMillicores?: number;
          diskGiB?: number;
          isolationTier?: CodewireIsolationTier;
          ttlSeconds?: number;
          ports?: number[];
        };

        const sizeShape = raw.size ? CODEWIRE_SIZE_SHAPES[raw.size] : undefined;

        const isolationTier: CodewireIsolationTier =
          raw.isolationTier ?? config.isolationTier ?? 'standard';

        const cpuMillicores =
          raw.cpuMillicores ??
          (raw.vcpus !== undefined ? Math.round(raw.vcpus * 1000) : undefined) ??
          (raw.cpu !== undefined ? Math.round(raw.cpu * 1000) : undefined) ??
          (raw.cpus !== undefined ? Math.round(raw.cpus * 1000) : undefined) ??
          (sizeShape ? sizeShape.vcpus * 1000 : undefined) ??
          config.cpuMillicores;

        const memoryMiB =
          raw.memoryMiB ??
          raw.memoryMb ??
          raw.memMiB ??
          raw.memory ??
          sizeShape?.memoryMiB ??
          config.memoryMiB;

        const diskGiB = raw.diskGiB ?? sizeShape?.diskGiB ?? config.diskGiB;

        const hasExplicitResources =
          cpuMillicores !== undefined || memoryMiB !== undefined || diskGiB !== undefined;

        const timeoutMs = raw.timeout ?? DEFAULT_READY_TIMEOUT_MS;
        const ttlSeconds =
          raw.ttlSeconds ??
          (raw.timeout ? Math.max(60, Math.ceil(raw.timeout / 1000)) : undefined) ??
          config.defaultTtlSeconds ??
          DEFAULT_TTL_SECONDS;

        const sourceSnapshotId =
          raw.snapshotId ?? (raw as Record<string, unknown>).sourceSnapshotId;
        const snapshotId =
          typeof sourceSnapshotId === 'string' && sourceSnapshotId.length > 0
            ? sourceSnapshotId
            : undefined;

        // Omit default `workspace` image when restoring from a snapshot or booting a preset,
        // unless the caller explicitly overrode `image`.
        const image = raw.image ?? (snapshotId || raw.templateId ? undefined : 'workspace');

        // `Sandboxes.create` does not expose `application_ports`; use `environments.create`
        // when pre-registering ports at creation time.
        if (raw.ports && raw.ports.length > 0) {
          const projectSpec: ProjectSpec = {
            schema_version: 1,
            working_directory: '/workspace',
            ...(image ? { image } : {}),
            ...(raw.envs ? { environment: raw.envs } : {}),
            application_ports: raw.ports.map((p) => ({
              port: p,
              label: `port-${p}`,
              access: 'public',
            })),
            ...(hasExplicitResources
              ? {
                  resources: {
                    cpu_millicores: cpuMillicores ?? 2000,
                    memory_mib: BigInt(memoryMiB ?? 8192),
                    disk_gib: BigInt(diskGiB ?? 120),
                  },
                }
              : {}),
          };

          const createReq: CreateEnvironmentRequest = {
            project_spec: projectSpec,
            ttl_seconds: ttlSeconds,
            isolation_tier: isolationTier,
            ...(raw.name ? { name: raw.name } : {}),
            ...(raw.templateId ? { preset_id: raw.templateId } : {}),
            ...(snapshotId ? { source_snapshot_id: snapshotId } : {}),
          };

          // Call without { wait: true } so warm-pool hits (which already return
          // state === "running" inline) avoid an extra getEnvironment() round trip.
          const env = await ctx.client.environments.create(createReq);
          if (env.state !== 'running') {
            await env.waitReady({ timeout: timeoutMs, interval: 250 });
          }

          const handle = fromEnvironment(ctx, env);
          sandboxTimeouts.set(handle, timeoutMs);
          return { instance: handle, instanceId: handle.id };
        }

        // Call with { wait: false } so warm-pool hits (which already return
        // state === "running" inline) avoid an extra getEnvironment() round trip.
        const sandbox = await ctx.client.sandboxes.create({
          ...(image ? { image } : {}),
          ...(raw.name ? { name: raw.name } : {}),
          ...(raw.templateId ? { presetId: raw.templateId } : {}),
          ...(snapshotId ? { snapshot: snapshotId } : {}),
          ...(raw.envs ? { env: raw.envs } : {}),
          ...(hasExplicitResources
            ? {
                resources: {
                  cpuMillicores: cpuMillicores ?? 2000,
                  memoryMib: BigInt(memoryMiB ?? 8192),
                  diskGib: BigInt(diskGiB ?? 120),
                },
              }
            : {}),
          workingDirectory: '/workspace',
          isolationTier,
          timeout: ttlSeconds,
          wait: false,
        });
        if (sandbox.state !== 'running') {
          await sandbox.waitReady({ timeout: timeoutMs, interval: 250 });
        }

        const handle = fromSandbox(ctx, sandbox);
        sandboxTimeouts.set(handle, timeoutMs);
        return { instance: handle, instanceId: handle.id };
      },

      getById: async (config: ConfigWithContext, instanceId: string) => {
        const ctx = await getContext(config);
        try {
          const sandbox = await ctx.client.sandboxes.get(instanceId);
          return { instance: fromSandbox(ctx, sandbox), instanceId: sandbox.id };
        } catch (err) {
          if (err instanceof CodewireError && err.status === 404) {
            return null;
          }
          throw err;
        }
      },

      list: async (config: ConfigWithContext) => {
        const ctx = await getContext(config);
        const sandboxes = await ctx.client.sandboxes.list();
        return sandboxes.map((sandbox) => ({
          instance: fromSandbox(ctx, sandbox),
          instanceId: sandbox.id,
        }));
      },

      destroy: async (config: ConfigWithContext, instanceId: string) => {
        const ctx = await getContext(config);
        try {
          await ctx.client.environments.delete(instanceId);
        } catch (err) {
          if (err instanceof CodewireError && err.status === 404) {
            return;
          }
          throw err;
        }
      },

      runCommand: async (
        handle: CodewireSandboxHandle,
        command: string,
        options?: RunCommandOptions
      ): Promise<CommandResult> => {
        if (options?.onStdout || options?.onStderr || options?.background || handle.sandbox) {
          return runCodewireCommand(await ensureSandbox(handle), command, options);
        }

        const startTime = Date.now();
        if (options?.timeout !== undefined && options.timeout <= 0) {
          return {
            stdout: '',
            stderr: '',
            exitCode: TIMEOUT_EXIT_CODE,
            durationMs: Date.now() - startTime,
          };
        }
        const timeoutMs = options?.timeout ?? DEFAULT_EXEC_TIMEOUT_MS;
        const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));

        try {
          const result = await handle.client.environments.exec(handle.id, {
            command: ['sh', '-c', command],
            ...(options?.env ? { env: options.env } : {}),
            ...(options?.cwd ? { working_dir: options.cwd } : {}),
            timeout: timeoutSeconds,
          });
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exit_code,
            durationMs: Date.now() - startTime,
          };
        } catch (error) {
          if (
            error instanceof TimeoutError ||
            (error instanceof CodewireError && error.status === 504)
          ) {
            return {
              stdout: '',
              stderr: error instanceof Error ? error.message : String(error),
              exitCode: TIMEOUT_EXIT_CODE,
              durationMs: Date.now() - startTime,
            };
          }
          throw error;
        }
      },

      streamCommand: async (
        handle: CodewireSandboxHandle,
        command: string,
        options: RunCommandOptions
      ): Promise<CommandResult> =>
        streamCodewireCommand(await ensureSandbox(handle), command, options),

      startProcess: async (
        handle: CodewireSandboxHandle,
        command: string,
        options: StartProcessOptions
      ): Promise<ProcessHandle> =>
        startCodewireProcess(await ensureSandbox(handle), command, options),

      // Codewire has no total cap in its SDK, and each TTL extension may be
      // repeated, so no maxMs is declared. The adapter sends a one-hour TTL
      // unless the caller sets `timeout`/`ttlSeconds` or `defaultTtlSeconds`.
      lifetime: { defaultMs: DEFAULT_TTL_SECONDS * 1000 },
      extendLifetime: async (handle: CodewireSandboxHandle, ms: number) => {
        // `extendTtl` only adds time (`Sandbox.setTimeout` calls it too), so
        // add what it takes to reach now + ms from the current deadline.
        const env = await handle.client.environments.get(handle.id);
        if (env.ttl_seconds === undefined && !env.shutdown_at) return; // no TTL: nothing ends it
        const target = Date.now() + Math.max(0, ms);
        const deadline = env.shutdown_at ? Date.parse(env.shutdown_at) : NaN;
        // Unknown deadline: add the whole `ms`, which never shortens its life.
        let remaining = Math.ceil((Number.isNaN(deadline) ? ms : target - deadline) / 1000);
        while (remaining > 0) {
          const seconds = Math.min(Math.max(remaining, MIN_TTL_EXTENSION_SECONDS), MAX_TTL_EXTENSION_SECONDS);
          await env.extendTtl(seconds);
          remaining -= seconds;
        }
      },

      getInfo: async (handle: CodewireSandboxHandle): Promise<InstanceInfo> => ({
        id: handle.id,
        provider: 'codewire',
        status: mapStatus(handle.state),
        createdAt: new Date(handle.createdAt),
        timeout: sandboxTimeouts.get(handle) ?? DEFAULT_READY_TIMEOUT_MS,
        metadata: {
          isolationTier: handle.isolationTier,
          cpuMillicores: handle.cpuMillicores,
          memoryMb: handle.memoryMb,
          diskGb: handle.diskGb,
        },
      }),

      getUrl: async (
        handle: CodewireSandboxHandle,
        options: { port: number; protocol?: string; public?: boolean; label?: string }
      ): Promise<string> => {
        const existingPorts = await handle.client.environments.listPorts(handle.id);
        let portObj = existingPorts.find((p) => p.port === options.port);
        if (!portObj) {
          portObj = await handle.client.environments.createPort(handle.id, {
            port: options.port,
            label: options.label ?? `port-${options.port}`,
            access: options.public === false ? 'org_members' : 'public',
          });
        }
        if (!portObj.preview_url) {
          throw new Error(`Codewire returned no preview URL for port ${options.port}`);
        }
        if (options.protocol) {
          const parsed = new URL(portObj.preview_url);
          parsed.protocol = `${options.protocol}:`;
          return parsed.toString();
        }
        return portObj.preview_url;
      },

      getInstance: (handle: CodewireSandboxHandle) => handle,

      pause: async (handle: CodewireSandboxHandle) => {
        await handle.client.environments.suspend(handle.id);
        handle.state = 'suspended';
      },

      resume: async (handle: CodewireSandboxHandle) => {
        await handle.client.environments.resume(handle.id);
        handle.state = 'running';
      },

      pauseCapabilities: { memory: true },

      filesystem: {
        readFile: async (
          handle: CodewireSandboxHandle,
          filePath: string,
          runCommand
        ): Promise<string> => {
          if (isWorkspaceFilePath(filePath)) {
            const abs = toWorkspaceAbsolute(filePath);
            try {
              const buf = await handle.client.environments.downloadFile(
                handle.id,
                abs
              );
              return textDecoder.decode(buf);
            } catch (err) {
              // Codewire FileService rejects symlinks by design (O_NOFOLLOW);
              // fall back to in-sandbox shell read only when the target is a symlink.
              const q = `"${escapeShellArg(abs)}"`;
              const sym = await runCommand(
                handle,
                `test -L ${q} && test -f ${q} && base64 < ${q} | tr -d '\\n'`
              );
              if (sym.exitCode === 0) {
                return Buffer.from(sym.stdout, 'base64').toString('utf8');
              }
              throw err;
            }
          }
          const q = `"${escapeShellArg(filePath)}"`;
          const res = await runCommand(handle, `test -f ${q} && base64 < ${q} | tr -d '\\n'`);
          if (res.exitCode !== 0) {
            throw new Error(`Failed to read file ${filePath}: ${res.stderr || 'not found'}`);
          }
          return Buffer.from(res.stdout, 'base64').toString('utf8');
        },

        writeFile: async (
          handle: CodewireSandboxHandle,
          filePath: string,
          content: string,
          runCommand
        ): Promise<void> => {
          const bytes = textEncoder.encode(content);
          const writeToWorkspace = async (absWorkspacePath: string) => {
            // Stay under 100 MiB edge/gateway request body caps: files <= 64 MiB
            // stream directly in one binary UploadFile RPC; larger files (e.g.
            // 128 MiB) stream in 64 MiB binary UploadFile parts and concatenate.
            const UPLOAD_PART_BYTES = 64 * 1024 * 1024;
            if (bytes.byteLength <= UPLOAD_PART_BYTES) {
              await withWriteSlot(handle, () =>
                handle.client.environments.uploadFile(
                  handle.id,
                  bytes,
                  absWorkspacePath
                )
              );
              return;
            }
            const prefix = `/workspace/.computesdk-part-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            const parts: Array<{ path: string; slice: Uint8Array }> = [];
            for (let offset = 0, idx = 0; offset < bytes.byteLength; offset += UPLOAD_PART_BYTES, idx += 1) {
              parts.push({
                path: `${prefix}-${idx}`,
                slice: bytes.subarray(offset, Math.min(offset + UPLOAD_PART_BYTES, bytes.byteLength)),
              });
            }
            const partPaths = parts.map((p) => p.path);
            try {
              await Promise.all(
                parts.map((part) =>
                  withWriteSlot(handle, () =>
                    handle.client.environments.uploadFile(
                      handle.id,
                      part.slice,
                      part.path
                    )
                  )
                )
              );
              const targetQ = `"${escapeShellArg(absWorkspacePath)}"`;
              const partsQ = partPaths.map((p) => `"${escapeShellArg(p)}"`).join(' ');
              const res = await runCommand(
                handle,
                `mkdir -p "$(dirname ${targetQ})" && cat ${partsQ} > ${targetQ} && rm -f ${partsQ}`
              );
              if (res.exitCode !== 0) {
                throw new Error(`multipart writeFile assembly failed (${res.exitCode}): ${res.stderr || res.stdout}`);
              }
            } catch (err) {
              if (partPaths.length > 0) {
                const partsQ = partPaths.map((p) => `"${escapeShellArg(p)}"`).join(' ');
                await runCommand(handle, `rm -f ${partsQ}`).catch(() => {});
              }
              throw err;
            }
          };

          if (isWorkspaceFilePath(filePath)) {
            await writeToWorkspace(toWorkspaceAbsolute(filePath));
            return;
          }

          const q = `"${escapeShellArg(filePath)}"`;
          // Stay well below Linux MAX_ARG_STRLEN (128 KiB) for inline shell writes;
          // stage larger payloads through /workspace via FileService/uploadFile and mv.
          if (bytes.byteLength <= 48 * 1024) {
            const b64 = Buffer.from(bytes).toString('base64');
            const res = await runCommand(
              handle,
              `mkdir -p "$(dirname ${q})" && printf '%s' '${b64}' | base64 -d > ${q}`
            );
            if (res.exitCode !== 0) {
              throw new Error(`writeFile failed (${res.exitCode}): ${res.stderr || res.stdout}`);
            }
            return;
          }

          const stageRel = `.computesdk-stage-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          const stageAbs = `/workspace/${stageRel}`;
          const sq = `"${escapeShellArg(stageAbs)}"`;
          await writeToWorkspace(stageAbs);
          const res = await runCommand(
            handle,
            `mkdir -p "$(dirname ${q})" && mv -f ${sq} ${q}`
          );
          if (res.exitCode !== 0) {
            await runCommand(handle, `rm -f ${sq}`).catch(() => {});
            throw new Error(`writeFile failed (${res.exitCode}): ${res.stderr || res.stdout}`);
          }
        },

        mkdir: async (
          handle: CodewireSandboxHandle,
          dirPath: string,
          runCommand
        ): Promise<void> => {
          const res = await runCommand(handle, `mkdir -p "${escapeShellArg(dirPath)}"`);
          if (res.exitCode !== 0) {
            throw new Error(`mkdir failed (${res.exitCode}): ${res.stderr || res.stdout}`);
          }
        },

        readdir: async (
          handle: CodewireSandboxHandle,
          dirPath: string,
          runCommand
        ): Promise<FileEntry[]> => {
          if (isWorkspaceFilePath(dirPath)) {
            const entries = await handle.client.environments.listFiles(
              handle.id,
              toWorkspaceAbsolute(dirPath)
            );
            return entries.map((entry) => ({
              name: entry.name,
              path: joinPath(dirPath, entry.name),
              type: entry.is_dir ? 'directory' : 'file',
              size: Number(entry.size),
              modified: entry.mod_time ? new Date(entry.mod_time) : new Date(0),
            }));
          }
          const q = `"${escapeShellArg(dirPath)}"`;
          const res = await runCommand(
            handle,
            `ls -1Ap -- ${q} | while IFS= read -r n; do ` +
              `[ -z "$n" ] && continue; ` +
              `case "$n" in */) t=directory; n="\${n%/}" ;; *) t=file ;; esac; ` +
              `p="${escapeShellArg(dirPath)}/$n"; ` +
              `s=$(stat -c '%s %Y' -- "$p" 2>/dev/null || echo "0 0"); ` +
              `printf '%s\\t%s\\t%s\\n' "$t" "$s" "$n"; ` +
              `done`
          );
          if (res.exitCode !== 0) {
            throw new Error(`readdir failed (${res.exitCode}): ${res.stderr || res.stdout}`);
          }
          return res.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [type, sizeAndMtime, name] = line.split('\t');
              const [sizeStr, mtimeStr] = (sizeAndMtime ?? '0 0').split(' ');
              return {
                name: name ?? '',
                path: joinPath(dirPath, name ?? ''),
                type: type === 'directory' ? 'directory' : 'file',
                size: Number.parseInt(sizeStr ?? '0', 10) || 0,
                modified: new Date((Number.parseInt(mtimeStr ?? '0', 10) || 0) * 1000),
              };
            });
        },

        exists: async (
          handle: CodewireSandboxHandle,
          targetPath: string,
          runCommand
        ): Promise<boolean> => {
          if (isWorkspaceFilePath(targetPath)) {
            const files = handle.env?.files ?? (await ensureSandbox(handle)).environment.files;
            return await files.exists(toWorkspaceAbsolute(targetPath));
          }
          const res = await runCommand(handle, `test -e "${escapeShellArg(targetPath)}"`);
          return res.exitCode === 0;
        },

        remove: async (
          handle: CodewireSandboxHandle,
          targetPath: string,
          runCommand
        ): Promise<void> => {
          const res = await runCommand(handle, `rm -rf "${escapeShellArg(targetPath)}"`);
          if (res.exitCode !== 0) {
            throw new Error(`remove failed (${res.exitCode}): ${res.stderr || res.stdout}`);
          }
        },
      },
    },

    snapshot: {
      // Codewire SnapshotService captures a running standard VM live via
      // Cloud Hypervisor vm.snapshot (memory, processes, tmpfs, rootfs, and
      // /workspace) without stopping the source VM, and restores copies into
      // new environments via source_snapshot_id.
      capabilities: {
        scope: 'rootfs',
        memory: true,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'eventual',
      },

      create: async (
        config: ConfigWithContext,
        sandboxId: string,
        options?: { name?: string; metadata?: Record<string, unknown> }
      ): Promise<CodewireSnapshot> => {
        const ctx = await getContext(config);
        const stopTimeoutMs = config.timeout ?? DEFAULT_READY_TIMEOUT_MS;

        const rawName = (options?.name ?? `csdk-${Date.now()}`)
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 60) || `csdk-${Date.now()}`;

        const sandbox = await ctx.client.sandboxes.get(sandboxId);
        let snap: SandboxSnapshot;
        try {
          // Standard VMs support live quiesced disk+memory snapshots without stopping
          // the source environment or killing running processes.
          snap = await sandbox.snapshot(rawName);
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
          if (!msg.includes('must be stopped')) {
            throw err;
          }
          // Fallback for tiers/deployments that require a stopped source environment.
          // Restart the source afterwards so the declared `destroysSource: false` /
          // `source: 'kept'` contract holds for callers.
          await sandbox.stop();
          await waitForStopped(ctx, sandboxId, stopTimeoutMs);
          try {
            snap = await sandbox.snapshot(rawName);
          } finally {
            await sandbox.start();
            await sandbox.waitReady({ timeout: stopTimeoutMs, interval: 250 });
          }
        }

        return {
          id: snap.id,
          provider: 'codewire',
          createdAt: new Date(snap.createdAt ?? new Date().toISOString()),
          metadata: {
            name: snap.name || rawName,
            sourceEnvironmentId: snap.sourceEnvironmentId || sandboxId,
            state: snap.state,
            hasLiveCheckpoint: snap.hasLiveCheckpoint,
          },
        };
      },

      waitUntilReady: async (
        config: ConfigWithContext,
        snapshotId: string,
        options?: { timeoutMs?: number }
      ): Promise<void> => {
        const ctx = await getContext(config);
        await waitForSnapshotReadyConnect(ctx, snapshotId, options?.timeoutMs ?? 5 * 60_000);
      },

      list: async (config: ConfigWithContext): Promise<CodewireSnapshot[]> => {
        const ctx = await getContext(config);
        const res = await connectPost<{ snapshots?: Array<Record<string, unknown>> }>(
          ctx.apiUrl,
          ctx.apiKey,
          'codewire.v1.SnapshotService/ListSnapshots',
          { orgId: ctx.orgId },
          30_000
        );
        return (res.snapshots ?? []).map((snap) => ({
          id: String(snap.id ?? ''),
          provider: 'codewire' as const,
          createdAt: new Date(String(snap.createdAt ?? new Date().toISOString())),
          metadata: {
            name: snap.name,
            sourceEnvironmentId: snap.sourceEnvironmentId,
            state: snap.state,
            sizeBytes: snap.sizeBytes,
          },
        }));
      },

      delete: async (config: ConfigWithContext, snapshotId: string): Promise<void> => {
        const ctx = await getContext(config);
        const deadline = Date.now() + SNAPSHOT_DELETE_RETRY_BUDGET_MS;
        let backoffMs = SNAPSHOT_DELETE_INITIAL_BACKOFF_MS;
        for (;;) {
          try {
            await connectPost(
              ctx.apiUrl,
              ctx.apiKey,
              'codewire.v1.SnapshotService/DeleteSnapshot',
              { orgId: ctx.orgId, snapshotId },
              30_000
            );
            return;
          } catch (err) {
            const e = err as Error & { status?: number; code?: string };
            if (e.status === 404 || e.code === 'not_found') {
              return;
            }
            const remainingMs = deadline - Date.now();
            if (!isSnapshotInUseError(err) || remainingMs <= 0) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, Math.min(backoffMs, remainingMs)));
            backoffMs = Math.min(backoffMs * 2, SNAPSHOT_DELETE_MAX_BACKOFF_MS);
          }
        }
      },
    },

    template: {
      create: async (
        config: ConfigWithContext,
        options: CodewireCreateTemplateOptions
      ): Promise<CodewireTemplate> => {
        const name = options.name?.trim();
        if (!name) {
          throw new Error('A Codewire template (preset) name is required.');
        }

        const ctx = await getContext(config);
        const hasResources =
          options.cpuMillicores !== undefined ||
          options.memoryMiB !== undefined ||
          options.diskGiB !== undefined;

        const projectSpec: ProjectSpec = {
          schema_version: 1,
          working_directory: options.workingDirectory ?? '/workspace',
          image: options.image ?? 'workspace',
          ...(options.envs ? { environment: options.envs } : {}),
          ...(options.installCommand ? { install_command: options.installCommand } : {}),
          ...(options.startupScript ? { startup_script: options.startupScript } : {}),
          ...(hasResources
            ? {
                resources: {
                  ...(options.cpuMillicores !== undefined
                    ? { cpu_millicores: options.cpuMillicores }
                    : {}),
                  ...(options.memoryMiB !== undefined
                    ? { memory_mib: BigInt(options.memoryMiB) }
                    : {}),
                  ...(options.diskGiB !== undefined
                    ? { disk_gib: BigInt(options.diskGiB) }
                    : {}),
                },
              }
            : {}),
        };

        const req: CreatePresetRequest = {
          name,
          ...(options.slug ? { slug: options.slug } : {}),
          ...(options.description !== undefined ? { description: options.description } : {}),
          ...(options.defaultTtlSeconds !== undefined
            ? { default_ttl_seconds: options.defaultTtlSeconds }
            : {}),
          project_spec: projectSpec,
        };

        const preset = await ctx.client.presets.create(req);
        return mapPresetToTemplate(preset);
      },

      list: async (
        config: ConfigWithContext,
        options?: ListTemplatesOptions
      ): Promise<CodewireTemplate[]> => {
        if (options?.limit === 0) return [];
        const ctx = await getContext(config);
        const presets = await ctx.client.presets.list();
        const templates = presets.map(mapPresetToTemplate);
        return options?.limit === undefined ? templates : templates.slice(0, options.limit);
      },

      delete: async (config: ConfigWithContext, templateId: string): Promise<void> => {
        const ctx = await getContext(config);
        try {
          await ctx.client.presets.delete(templateId);
        } catch (err) {
          if (err instanceof CodewireError && err.status === 404) {
            return;
          }
          throw err;
        }
      },
    },
  },
});
