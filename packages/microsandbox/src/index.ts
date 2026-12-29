import { randomUUID } from 'node:crypto';
import { posix as posixPath } from 'node:path';
import {
  defineProvider,
  resolveVolumeRef,
  isUnifiedVolumeMounts,
  withVolumeSettle,
} from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeManager,
  ListSnapshotsOptions,
  ListVolumesOptions,
  ProcessRuntimeOptions,
  Provider,
  SnapshotCapabilities,
  Volume,
  VolumeMount,
} from '@computesdk/provider';
import type {
  Checkpoint,
  ComputeType,
  Context,
  Sandbox,
  SandboxConfigInspection,
  Volume as NativeVolume,
} from 'microsandbox';
import {
  runMicrosandboxCommand,
  startMicrosandboxProcess,
  streamMicrosandboxCommand,
} from './process';
import {
  microsandboxCloudPauseCapabilities,
  microsandboxCommandLimit,
  microsandboxLifetime,
  microsandboxLocalPauseCapabilities,
  microsandboxSizes,
} from './metadata';
import type { MicrosandboxPort } from './metadata';

export { microsandboxMetadata } from './metadata';
export type { MicrosandboxPort } from './metadata';

const PROVIDER = 'microsandbox' as const;
const LABEL_MARKER = 'computesdk.sandbox';
const LABEL_METADATA_PREFIX = 'computesdk.metadata.';
const LABEL_CREATE_ATTEMPT = 'computesdk.create-attempt';
const SNAPSHOT_LABEL_MARKER = 'computesdk.snapshot';
const SNAPSHOT_LABEL_SANDBOX = 'computesdk.sandbox-id';
const DEFAULT_IMAGE = 'alpine:3.21';
const DEFAULT_CPUS = 1;
const DEFAULT_MEMORY_MIB = 512;
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_NAME_PREFIX = 'csdk-';
const DEFAULT_LIST_PAGE_SIZE = 100;

/** Single-shot `fs.write` stays fast for small files; larger payloads stream in 3 MiB chunks (matching `FS_CHUNK_SIZE`). */
const FS_SINGLE_WRITE_MAX_BYTES = 256 * 1024;
const FS_WRITE_CHUNK_BYTES = 3 * 1024 * 1024;

const RUNTIME_IMAGES: Record<string, string> = {
  node: 'node:22-alpine',
  python: 'python:3.12-slim',
};

type MicrosandboxModule = typeof import('microsandbox');

export type { Sandbox as MicrosandboxSandbox } from 'microsandbox';

export interface MicrosandboxConfig {
  /**
   * Execution backend. Cloud is the default; pass `local` to use the runtime
   * installed on the calling machine.
   */
  backend?: 'cloud' | 'local';
  /** Cloud API key. Falls back to `MSB_API_KEY` (and `MSB_API_URL`). */
  apiKey?: string;
  /** Hosted API endpoint override. Requires `apiKey`. */
  apiUrl?: string;
  /** Named microsandbox cloud profile. Cannot be combined with `apiKey` or `apiUrl`. */
  profile?: string;
  /** Cloud compute tier (`performance` or `shared`). Cloud backend only. */
  computeType?: ComputeType;
  /** Cloud HTTP request timeout in milliseconds. Cloud backend only. */
  requestTimeoutMs?: number;
  /** Custom local home directory. Local backend only. */
  home?: string;
  /** Custom local config file path. Local backend only. */
  configPath?: string;
  /** Default OCI image. */
  image?: string;
  /** Default number of guest vCPUs. */
  cpus?: number;
  /** Default guest memory in MiB. */
  memoryMib?: number;
  /** Default writable root disk size in MiB. */
  rootDiskMib?: number;
  /** Delete the sandbox when it stops. Defaults to true. */
  ephemeral?: boolean;
  /** Default working directory inside the guest. */
  workdir?: string;
  /** Prefix for generated sandbox names. */
  namePrefix?: string;
  /** Local TCP port mappings. A number maps the same host and guest port. */
  ports?: Array<number | MicrosandboxPort>;
  /** Default sandbox idle timeout and command timeout in milliseconds (15 minutes). */
  timeout?: number;
  /** OCI pull policy. */
  pullPolicy?: 'always' | 'if-missing' | 'never';
  /** Enable guest networking. Defaults to true. */
  networkEnabled?: boolean;
}

export interface MicrosandboxSnapshot {
  id: string;
  provider: typeof PROVIDER;
  createdAt: Date;
  metadata: {
    name: string;
    sandboxId?: string;
    scope?: string;
    imageRef?: string;
    sizeBytes?: bigint;
    labels?: Record<string, string>;
  };
}

interface MicrosandboxInternalConfig extends MicrosandboxConfig {
  _getContext: () => Promise<Context>;
}

interface PortEntryLike {
  host?: number;
  guest?: number;
  hostPort?: number;
  guestPort?: number;
  bind?: string;
  hostBind?: string;
}

let sdkPromise: Promise<MicrosandboxModule> | undefined;

/**
 * Track the configured timeout per Sandbox instance so `getInfo()` reports
 * the exact timeout even when local config inspection omits lifecycle fields.
 */
const sandboxTimeouts = new WeakMap<Sandbox, number>();

/**
 * Cache volume `id -> NativeVolume` per Context so `volume.delete(id)` destroys
 * the exact volume handle directly without risking name reuse or scanning `list()`.
 */
const volumesById = new WeakMap<Context, Map<string, NativeVolume>>();

function rememberVolume(ctx: Context, volume: NativeVolume): void {
  if (!volume.id) return;
  let map = volumesById.get(ctx);
  if (!map) {
    map = new Map();
    volumesById.set(ctx, map);
  }
  map.set(volume.id, volume);
}

function forgetVolume(ctx: Context, idOrName: string, matched?: NativeVolume): void {
  const map = volumesById.get(ctx);
  if (!map) return;
  map.delete(idOrName);
  if (matched?.id) map.delete(matched.id);
  for (const [id, volume] of map) {
    if (volume.name === idOrName || (matched?.name && volume.name === matched.name)) {
      map.delete(id);
    }
  }
}

function loadSdk(): Promise<MicrosandboxModule> {
  sdkPromise ??= import('microsandbox');
  return sdkPromise;
}

function createContextGetter(config: MicrosandboxConfig): () => Promise<Context> {
  let ctxPromise: Promise<Context> | undefined;

  return () => {
    ctxPromise ??= (async () => {
      const { LocalContext, RemoteContext, configuredContext } = await loadSdk();
      const kind = config.backend ?? 'cloud';
      const hasCloudOptions =
        config.computeType !== undefined || config.requestTimeoutMs !== undefined;

      if (kind === 'local') {
        if (config.apiKey || config.apiUrl || config.profile) {
          throw new Error(`Microsandbox cloud credentials cannot be used with backend: 'local'.`);
        }
        if (hasCloudOptions) {
          throw new Error(
            `Microsandbox cloud options ('computeType', 'requestTimeoutMs') cannot be used with backend: 'local'.`,
          );
        }
        return new LocalContext({
          ...(config.home ? { home: config.home } : {}),
          ...(config.configPath ? { configPath: config.configPath } : {}),
        });
      }

      if (config.home || config.configPath) {
        throw new Error(
          `Microsandbox local options ('home', 'configPath') cannot be used with backend: 'cloud'.`,
        );
      }
      if (config.profile && (config.apiKey || config.apiUrl)) {
        throw new Error(`Microsandbox 'profile' cannot be combined with 'apiKey' or 'apiUrl'.`);
      }
      if (config.apiUrl && !config.apiKey) {
        throw new Error(`Microsandbox 'apiUrl' requires 'apiKey'.`);
      }

      const remoteOverrides = {
        ...(config.computeType ? { computeType: config.computeType } : {}),
        ...(config.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: config.requestTimeoutMs }
          : {}),
      };

      const applyRemoteOptions = (base: InstanceType<typeof RemoteContext>) => {
        if (!hasCloudOptions) return base;
        let builder = base.toBuilder();
        if (config.computeType !== undefined) builder = builder.computeType(config.computeType);
        if (config.requestTimeoutMs !== undefined) {
          builder = builder.requestTimeoutMs(config.requestTimeoutMs);
        }
        return builder.build();
      };

      if (config.profile) return applyRemoteOptions(RemoteContext.fromProfile(config.profile));

      const apiKey = config.apiKey ?? (process.env.MSB_API_KEY?.trim() || undefined);
      if (apiKey) {
        const url = config.apiKey ? config.apiUrl : process.env.MSB_API_URL?.trim() || undefined;
        return new RemoteContext({ apiKey, ...(url ? { url } : {}), ...remoteOverrides });
      }

      const envProfile = process.env.MSB_PROFILE?.trim() || undefined;
      if (envProfile) return applyRemoteOptions(RemoteContext.fromProfile(envProfile));

      const resolved = configuredContext();
      if (resolved.kind === 'remote') {
        return applyRemoteOptions(resolved as InstanceType<typeof RemoteContext>);
      }

      throw new Error(
        `Microsandbox cloud is the default, but no cloud credentials or profile were resolved. ` +
          `Provide 'apiKey', set MSB_API_KEY or MSB_PROFILE, configure an active cloud profile, or pass backend: 'local'.`,
      );
    })().catch((error) => {
      ctxPromise = undefined;
      throw error;
    });

    return ctxPromise;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' ? (error as { code?: string }).code : undefined;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return errorCode(error) === code;
}

function isFileNotFound(error: unknown): boolean {
  return errorCode(error) === 'ENOENT' || /not found|no such file|enoent/i.test(errorMessage(error));
}

function isUnsupported(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'unsupported' ||
    code === 'unsupportedOperation' ||
    /unsupported|not supported|unimplemented/i.test(errorMessage(error))
  );
}

function isRunningSourceRejected(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'snapshotSandboxRunning' || code === 'snapshotSourceRunning') return true;
  return /snapshot_source_running|stop the sandbox before snapshotting/i.test(errorMessage(error));
}

function timeoutFor(config: MicrosandboxConfig, options?: CreateInstanceOptions): number {
  return options?.timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS;
}

function cpusFor(config: MicrosandboxConfig, options?: CreateInstanceOptions): number {
  return options?.cpus ?? options?.vcpus ?? options?.cpu ?? config.cpus ?? DEFAULT_CPUS;
}

function memoryFor(config: MicrosandboxConfig, options?: CreateInstanceOptions): number {
  return (
    options?.memoryMiB ??
    (options as { memoryMib?: number } | undefined)?.memoryMib ??
    options?.memMiB ??
    options?.memoryMb ??
    options?.memory ??
    config.memoryMib ??
    DEFAULT_MEMORY_MIB
  );
}

function rootDiskFor(
  config: MicrosandboxConfig,
  options?: CreateInstanceOptions,
): number | undefined {
  return (
    (options as { rootDiskMib?: number } | undefined)?.rootDiskMib ??
    options?.diskMiB ??
    options?.diskMb ??
    config.rootDiskMib
  );
}

function resolveMountVolumeName(mount: VolumeMount): string {
  const ref = resolveVolumeRef(mount.volume);
  const volumeName = (ref.name ?? ref.id ?? '').trim();
  if (!volumeName) {
    throw new Error(
      `Microsandbox volume mount at ${JSON.stringify(mount.mountPath)} requires a volume name or id.`,
    );
  }
  return volumeName;
}

function imageFor(config: MicrosandboxConfig, options?: CreateInstanceOptions): string {
  return (
    options?.image ??
    options?.templateId ??
    config.image ??
    (options?.runtime ? RUNTIME_IMAGES[options.runtime] : undefined) ??
    DEFAULT_IMAGE
  );
}

function normalizePorts(
  config: MicrosandboxConfig,
  options?: CreateInstanceOptions,
): MicrosandboxPort[] {
  const raw = [
    ...(config.ports ?? []),
    ...((options?.ports as Array<number | MicrosandboxPort> | undefined) ?? []),
  ];
  const byGuest = new Map<number, MicrosandboxPort>();
  for (const entry of raw) {
    const port = typeof entry === 'number' ? { host: entry, guest: entry } : entry;
    byGuest.set(port.guest, port);
  }
  return [...byGuest.values()];
}

function encodeMetadata(metadata: Record<string, unknown>): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    try {
      labels[`${LABEL_METADATA_PREFIX}${key}`] = JSON.stringify(value);
    } catch {
      labels[`${LABEL_METADATA_PREFIX}${key}`] = String(value);
    }
  }
  return labels;
}

function decodeMetadata(labels: Record<string, string> | undefined): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (!key.startsWith(LABEL_METADATA_PREFIX)) continue;
    const metadataKey = key.slice(LABEL_METADATA_PREFIX.length);
    try {
      metadata[metadataKey] = JSON.parse(value);
    } catch {
      metadata[metadataKey] = value;
    }
  }
  return metadata;
}

function extractPorts(cfg: SandboxConfigInspection): PortEntryLike[] {
  const network = (cfg.spec as { network?: { ports?: PortEntryLike[] } }).network;
  return network?.ports ?? [];
}

function extractLifecycle(cfg: SandboxConfigInspection): {
  ephemeral?: boolean;
  idleTimeoutSecs?: number | null;
  maxDurationSecs?: number | null;
} {
  const lifecycle = (
    cfg.spec as {
      lifecycle?: {
        ephemeral?: boolean;
        idleTimeoutSecs?: number | null;
        maxDurationSecs?: number | null;
      };
    }
  ).lifecycle;
  return lifecycle ?? {};
}

function urlHostForBind(bind: string | undefined): string {
  if (!bind || bind === '0.0.0.0') return '127.0.0.1';
  if (bind === '::' || bind === '[::]') return '[::1]';
  if (bind.startsWith('[') && bind.endsWith(']')) return bind;
  return bind.includes(':') ? `[${bind}]` : bind;
}

function mapStatus(status: string): InstanceInfo['status'] {
  if (status === 'running' || status === 'draining') return 'running';
  if (status === 'stopped' || status === 'paused') return 'stopped';
  return 'error';
}

function backendLabel(sandbox: Sandbox): 'local' | 'cloud' {
  return sandbox.contextKind === 'remote' ? 'cloud' : 'local';
}

async function writeGuestFile(
  fs: ReturnType<Sandbox['fs']>,
  path: string,
  content: string,
): Promise<void> {
  const data = Buffer.from(content);
  if (data.byteLength <= FS_SINGLE_WRITE_MAX_BYTES) {
    await fs.write(path, data);
    return;
  }
  const sink = await fs.writeStream(path);
  try {
    for (let offset = 0; offset < data.byteLength; offset += FS_WRITE_CHUNK_BYTES) {
      await sink.write(data.subarray(offset, offset + FS_WRITE_CHUNK_BYTES));
    }
  } finally {
    await sink.close();
  }
}

async function readGuestFileStreamed(
  fs: ReturnType<Sandbox['fs']>,
  path: string,
): Promise<string> {
  const stream = await fs.readStream(path);
  return new TextDecoder().decode(await stream.collect());
}

async function retry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (hasErrorCode(error, 'sandboxNotFound') || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function retrySourceDisk<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!/snapshot_source_disk_unavailable/.test(errorMessage(error)) || attempt === 11) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

async function cleanupFailedCreate(ctx: Context, name: string, attempt: string): Promise<void> {
  // Only remove a partial sandbox if this attempt created it.
  try {
    const existing = await ctx.sandboxes.get(name);
    const cfg = await existing.config();
    if (cfg.spec.labels?.[LABEL_CREATE_ATTEMPT] === attempt) {
      await retry(() => existing.destroy({ timeoutMs: 10_000 }));
    }
  } catch (cleanupError) {
    if (!hasErrorCode(cleanupError, 'sandboxNotFound')) {
      console.warn(
        `[microsandbox] Failed-create cleanup failed for ${JSON.stringify(name)}; check and remove it manually.`,
      );
    }
  }
}

async function cleanupIfAborted(
  sandbox: Sandbox,
  name: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal?.aborted) return;
  try {
    await retry(() => sandbox.destroy({ timeoutMs: 5_000 }));
  } catch (error) {
    if (!hasErrorCode(error, 'sandboxNotFound')) {
      console.warn(
        `[microsandbox] Aborted sandbox cleanup failed for ${JSON.stringify(name)} after 3 attempts; check and remove it manually.`,
      );
      throw Object.assign(new Error('Aborted sandbox cleanup failed'), { cause: error });
    }
  }
  signal.throwIfAborted();
}

interface SandboxBuilderLike {
  workdir(path: string): this;
  envs(envs: Record<string, string>): this;
  disableNetwork(): this;
  port(host: number, guest: number): this;
  portBind(bind: string, host: number, guest: number): this;
  volume(mountPath: string, configure: (b: { named(name: string): { readonly(): any } }) => any): this;
}

function applySharedSandboxOptions<T extends SandboxBuilderLike>(
  builder: T,
  ctxKind: Context['kind'],
  config: MicrosandboxConfig,
  options: CreateInstanceOptions | undefined,
  ports: MicrosandboxPort[],
  unifiedVolumes: VolumeMount[] | undefined,
): T {
  const workdir = options?.directory ?? config.workdir;
  if (workdir) builder = builder.workdir(workdir);
  if (options?.envs && Object.keys(options.envs).length > 0) builder = builder.envs(options.envs);
  if (config.networkEnabled === false) builder = builder.disableNetwork();
  if (ctxKind === 'local') {
    for (const port of ports) {
      builder = port.bind
        ? builder.portBind(port.bind, port.host, port.guest)
        : builder.port(port.host, port.guest);
    }
  }
  if (unifiedVolumes) {
    for (const mount of unifiedVolumes) {
      const volumeName = resolveMountVolumeName(mount);
      builder = builder.volume(mount.mountPath, (b) => {
        const named = b.named(volumeName);
        return mount.readOnly ? named.readonly() : named;
      });
    }
  }
  return builder;
}

function toSnapshotInfo(
  checkpoint: Checkpoint,
  sandboxId?: string,
  labels?: Record<string, string>,
): MicrosandboxSnapshot {
  const name = checkpoint.name ?? checkpoint.digest;
  return {
    id: checkpoint.reference ?? name,
    provider: PROVIDER,
    createdAt: new Date(checkpoint.createdAt),
    metadata: {
      name,
      ...(sandboxId ? { sandboxId } : {}),
      ...(checkpoint.scope ? { scope: checkpoint.scope } : {}),
      ...(checkpoint.imageRef ? { imageRef: checkpoint.imageRef } : {}),
      ...(checkpoint.sizeBytes != null ? { sizeBytes: checkpoint.sizeBytes } : {}),
      ...(labels ? { labels } : {}),
    },
  };
}

function toVolumeInfo(volume: NativeVolume): Volume {
  return {
    id: volume.id,
    name: volume.name,
    ...(volume.kind ? { kind: volume.kind } : {}),
    ...(volume.createdAt ? { createdAt: volume.createdAt } : {}),
    native: volume,
  };
}

const LOCAL_SNAPSHOT_CAPABILITIES: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: true,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'immediate',
};

const CLOUD_SNAPSHOT_CAPABILITIES: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp'],
  fork: true,
  readiness: 'immediate',
};

function makeProvider(backend: 'local' | 'cloud') {
  return defineProvider<Sandbox, MicrosandboxInternalConfig, never, MicrosandboxSnapshot>({
    name: PROVIDER,
    sizes: microsandboxSizes,
    methods: {
      instances: {
        lifetime: microsandboxLifetime,
        // See metadata.ts: local is uncapped; cloud polls a detached command, limit unknown.
        commandLimit: microsandboxCommandLimit(backend),
        create: async (config, options) => {
          options?.signal?.throwIfAborted();
          const ctx = await config._getContext();
          const name = options?.name ?? `${config.namePrefix ?? DEFAULT_NAME_PREFIX}${randomUUID()}`;
          const timeoutMs = timeoutFor(config, options);
          const hasExplicitTimeout = options?.timeout !== undefined || config.timeout !== undefined;
          const timeoutSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
          const ports = normalizePorts(config, options);
          const attempt = randomUUID();
          const labels = {
            [LABEL_MARKER]: 'true',
            [LABEL_CREATE_ATTEMPT]: attempt,
            ...encodeMetadata(options?.metadata ?? {}),
          };
          const unifiedVolumes = isUnifiedVolumeMounts(options?.volumes)
            ? (options.volumes as VolumeMount[])
            : undefined;

          let launch: () => Promise<Sandbox>;
          if (options?.snapshotId) {
            let restore = ctx.sandboxes
              .restore(options.snapshotId)
              .name(name)
              .idleTimeoutSeconds(timeoutSecs)
              .labels(labels);
            if (hasExplicitTimeout) {
              restore = restore.maxDurationSeconds(timeoutSecs);
            }

            try {
              const checkpoint = await ctx.checkpoints.get(options.snapshotId);
              if (checkpoint.scope === 'full') restore = restore.cowMemory();
            } catch {
              // Scope lookup unavailable — restore as-is.
            }

            if (ctx.kind === 'local') restore = restore.allowMissingResources();
            restore = applySharedSandboxOptions(
              restore as unknown as SandboxBuilderLike,
              ctx.kind,
              config,
              options,
              ports,
              unifiedVolumes,
            ) as unknown as typeof restore;
            launch = () => restore.restore();
          } else {
            let builder = ctx.sandboxes
              .builder(name)
              .image(imageFor(config, options))
              .cpus(cpusFor(config, options))
              .memory(memoryFor(config, options))
              .detached(true)
              .ephemeral(options?.ephemeral ?? config.ephemeral ?? true)
              .idleTimeoutSeconds(timeoutSecs)
              .labels(labels);
            if (hasExplicitTimeout) {
              builder = builder.maxDurationSeconds(timeoutSecs);
            }

            const rootDiskMib = rootDiskFor(config, options);
            if (rootDiskMib !== undefined) builder = builder.rootDisk(rootDiskMib);
            if (config.pullPolicy) builder = builder.pullPolicy(config.pullPolicy);
            builder = applySharedSandboxOptions(
              builder as unknown as SandboxBuilderLike,
              ctx.kind,
              config,
              options,
              ports,
              unifiedVolumes,
            ) as unknown as typeof builder;
            launch = () => builder.create();
          }

          let sandbox: Sandbox;
          try {
            sandbox = await launch();
          } catch (error) {
            await cleanupFailedCreate(ctx, name, attempt);
            throw error;
          }

          await cleanupIfAborted(sandbox, name, options?.signal);
          sandboxTimeouts.set(sandbox, timeoutMs);
          return { instance: sandbox, instanceId: sandbox.name };
        },

        getById: async (config, instanceId) => {
          const ctx = await config._getContext();
          try {
            const sandbox = await ctx.sandboxes.get(instanceId);
            sandboxTimeouts.set(sandbox, config.timeout ?? DEFAULT_TIMEOUT_MS);
            return { instance: sandbox, instanceId: sandbox.name };
          } catch (error) {
            if (hasErrorCode(error, 'sandboxNotFound')) return null;
            throw error;
          }
        },

        list: async (config) => {
          const ctx = await config._getContext();
          const sandboxes: Array<{ instance: Sandbox; instanceId: string }> = [];
          let cursor: string | undefined;
          do {
            const page = await ctx.sandboxes.listWith((list) => {
              let configured = list.limit(DEFAULT_LIST_PAGE_SIZE).label(LABEL_MARKER, 'true');
              if (cursor) configured = configured.cursor(cursor);
              return configured;
            });
            for (const sandbox of page.sandboxes) {
              sandboxTimeouts.set(sandbox, config.timeout ?? DEFAULT_TIMEOUT_MS);
              sandboxes.push({ instance: sandbox, instanceId: sandbox.name });
            }
            cursor = page.nextCursor;
          } while (cursor);
          return sandboxes;
        },

        destroy: async (config, instanceId) => {
          const ctx = await config._getContext();
          try {
            const sandbox = await ctx.sandboxes.get(instanceId);
            await retry(() => sandbox.destroy({ timeoutMs: 10_000 }));
          } catch (error) {
            if (!hasErrorCode(error, 'sandboxNotFound')) throw error;
          }
        },

        runCommand: runMicrosandboxCommand,
        streamCommand: streamMicrosandboxCommand,

        // Native Job-backed startProcess is supported on local sandboxes; cloud
        // omits it so ComputeSDK routes to its shell process runtime.
        ...(backend === 'local' ? { startProcess: startMicrosandboxProcess } : {}),

        getInfo: async (sandbox): Promise<InstanceInfo> => {
          const fallbackTimeout = sandboxTimeouts.get(sandbox) ?? DEFAULT_TIMEOUT_MS;
          const backendKind = backendLabel(sandbox);
          try {
            const [info, cfg] = await Promise.all([sandbox.info(), sandbox.config()]);
            const lifecycle = extractLifecycle(cfg);
            const reportedSecs = lifecycle.maxDurationSecs ?? lifecycle.idleTimeoutSecs;
            return {
              id: info.name,
              provider: PROVIDER,
              status: mapStatus(info.status),
              createdAt: info.createdAt ? new Date(info.createdAt) : new Date(),
              timeout: reportedSecs != null ? reportedSecs * 1000 : fallbackTimeout,
              metadata: {
                ...decodeMetadata(cfg.spec.labels),
                backend: backendKind,
                isolation: 'microvm',
              },
            };
          } catch (error) {
            if (!hasErrorCode(error, 'sandboxNotFound')) throw error;
            return {
              id: sandbox.name,
              provider: PROVIDER,
              status: 'stopped',
              createdAt: new Date(),
              timeout: fallbackTimeout,
              metadata: { backend: backendKind, isolation: 'microvm' },
            };
          }
        },

        getUrl: async (sandbox, options) => {
          if (sandbox.contextKind === 'remote') {
            throw new Error(
              'Microsandbox cloud does not currently support published ports. Use the local backend for this operation.',
            );
          }
          const cfg = await sandbox.config();
          const match = extractPorts(cfg).find(
            (port) => Number(port.guest ?? port.guestPort) === options.port,
          );
          const hostPort = match ? Number(match.host ?? match.hostPort) : NaN;
          if (!match || !Number.isInteger(hostPort)) {
            throw new Error(
              `Guest port ${options.port} was not published. Configure it before creating the microsandbox sandbox.`,
            );
          }
          const host = urlHostForBind(match.bind ?? match.hostBind);
          return `${options.protocol ?? 'http'}://${host}:${hostPort}`;
        },

        getInstance: (sandbox) => sandbox,

        // Local freezes VM RAM in place; cloud pauses persistent (`ephemeral: false`)
        // sandboxes by stopping the VM while preserving its root disk.
        ...(backend === 'local'
          ? {
              pause: async (sandbox: Sandbox) => {
                await sandbox.pause();
              },
              resume: async (sandbox: Sandbox) => {
                await sandbox.resume();
              },
              pauseCapabilities: microsandboxLocalPauseCapabilities,
            }
          : {
              pause: async (sandbox: Sandbox) => {
                const cfg = await sandbox.config();
                if (extractLifecycle(cfg).ephemeral) {
                  throw new Error(
                    `Microsandbox cloud pause requires a persistent sandbox because stopping an ephemeral sandbox removes it. ` +
                      `Create ${sandbox.name} with ephemeral: false to pause and resume it.`,
                  );
                }
                await retry(() => sandbox.stopWithTimeout(10_000));
                await sandbox.waitUntilStopped();
              },
              resume: async (sandbox: Sandbox) => {
                await sandbox.ensureRunning();
              },
              pauseCapabilities: microsandboxCloudPauseCapabilities,
            }),

        filesystem: {
          readFile: async (sandbox, path) => readGuestFileStreamed(sandbox.fs(), path),
          writeFile: async (sandbox, path, content) => {
            const fs = sandbox.fs();
            try {
              await writeGuestFile(fs, path, content);
            } catch (error) {
              const parent = posixPath.dirname(path);
              if (!isFileNotFound(error) || parent === '.' || parent === '/') {
                throw error;
              }
              await fs.mkdir(parent);
              await writeGuestFile(fs, path, content);
            }
          },
          mkdir: async (sandbox, path) => sandbox.fs().mkdir(path),
          readdir: async (sandbox, path): Promise<FileEntry[]> => {
            const entries = await sandbox.fs().list(path);
            return entries.map((entry) => ({
              name: posixPath.basename(entry.path),
              type: entry.kind === 'directory' ? 'directory' : 'file',
              size: Number(entry.size),
              ...(entry.modified ? { modified: entry.modified } : {}),
            }));
          },
          exists: async (sandbox, path) => sandbox.fs().exists(path),
          remove: async (sandbox, path) => {
            const fs = sandbox.fs();
            try {
              await fs.remove(path);
            } catch (error) {
              if (isFileNotFound(error)) return;
              const stat = await fs.stat(path).catch(() => null);
              if (stat?.kind !== 'directory') throw error;
              try {
                await fs.removeDir(path);
              } catch (dirError) {
                if (!isFileNotFound(dirError)) throw dirError;
              }
            }
          },
        },
      },

      snapshot: {
        // Local supports live full-memory fork snapshots; cloud supports live
        // disk-only snapshots on running sandboxes (ephemeral or persistent),
        // falling back to stop-capture-restart for persistent sandboxes on older
        // cloud backends.
        capabilities:
          backend === 'local' ? LOCAL_SNAPSHOT_CAPABILITIES : CLOUD_SNAPSHOT_CAPABILITIES,

        create: async (config, instanceId, options?: CreateSnapshotOptions) => {
          const ctx = await config._getContext();
          const sandbox = await ctx.sandboxes.get(instanceId);
          const info = await sandbox.info();
          const wasRunning = info.status === 'running' || info.status === 'draining';
          const name = options?.name ?? `csdk-snapshot-${Date.now().toString(36)}`;
          const labels = {
            [SNAPSHOT_LABEL_MARKER]: 'true',
            [SNAPSHOT_LABEL_SANDBOX]: instanceId,
            ...encodeMetadata(options?.metadata ?? {}),
          };

          const buildCheckpoint = (full: boolean) => {
            let builder = ctx.checkpoints.builder(name).fromSandbox(instanceId);
            if (full) builder = builder.full().guestFlush('auto');
            for (const [key, value] of Object.entries(labels)) {
              builder = builder.label(key, value);
            }
            return builder.create();
          };

          // Cloud advertises `memory: false` and treats `options.scope` as a
          // hint (matching other disk-only ComputeSDK providers): capture live
          // disk without failing on `scope: 'full'`.
          if (ctx.kind === 'remote') {
            if (wasRunning) {
              try {
                const checkpoint = await buildCheckpoint(false);
                return toSnapshotInfo(
                  checkpoint,
                  instanceId,
                  Object.fromEntries(await checkpoint.labels()),
                );
              } catch (liveError) {
                if (!isRunningSourceRejected(liveError)) throw liveError;
              }
            }
          } else if (wasRunning && options?.scope !== 'disk') {
            try {
              const checkpoint = await buildCheckpoint(true);
              return toSnapshotInfo(checkpoint, instanceId, Object.fromEntries(await checkpoint.labels()));
            } catch (liveError) {
              const fallbackAllowed =
                isUnsupported(liveError) || errorCode(liveError) === 'snapshotSandboxRunning';
              if (!fallbackAllowed || options?.scope === 'full') throw liveError;
            }
          }

          // Stopped disk-only fallback; stopping an ephemeral sandbox removes it,
          // and stopped ephemeral cloud sandboxes cannot be snapshotted.
          const cfg = await sandbox.config();
          if (extractLifecycle(cfg).ephemeral && (wasRunning || ctx.kind === 'remote')) {
            throw new Error(
              wasRunning
                ? `Microsandbox sandbox ${instanceId} is ephemeral and would be removed by the stop a snapshot requires. ` +
                    `Create it with ephemeral: false to snapshot it.`
                : `Microsandbox cloud snapshots of stopped sandboxes require a persistent sandbox. ` +
                    `Create ${instanceId} with ephemeral: false, or snapshot it while running.`,
            );
          }

          if (wasRunning) {
            await retry(() => sandbox.stopWithTimeout(10_000));
            await sandbox.waitUntilStopped();
          }

          let snapshotError: unknown;
          let checkpoint: Checkpoint | undefined;
          try {
            checkpoint = await retrySourceDisk(() => buildCheckpoint(false));
          } catch (error) {
            snapshotError = error;
          }

          if (wasRunning) {
            try {
              await sandbox.ensureRunning();
            } catch (restartError) {
              if (!snapshotError) {
                throw new Error(
                  `Snapshot ${name} was created, but restarting sandbox ${instanceId} failed: ${errorMessage(restartError)}`,
                );
              }
            }
          }
          if (snapshotError) throw snapshotError;

          const resolved = checkpoint!;
          return toSnapshotInfo(resolved, instanceId, Object.fromEntries(await resolved.labels()));
        },

        list: async (config, options?: ListSnapshotsOptions) => {
          const ctx = await config._getContext();
          const filterInstanceId = options?.instanceId ?? options?.sandboxId;
          const snapshots: MicrosandboxSnapshot[] = [];
          for (const checkpoint of await ctx.checkpoints.list()) {
            const labels = Object.fromEntries(await checkpoint.labels());
            if (labels[SNAPSHOT_LABEL_MARKER] !== 'true') continue;
            const sandboxId =
              labels[SNAPSHOT_LABEL_SANDBOX] ?? (await checkpoint.sourceSandbox()) ?? undefined;
            if (filterInstanceId && sandboxId !== filterInstanceId) continue;
            snapshots.push(toSnapshotInfo(checkpoint, sandboxId, labels));
            if (options?.limit && snapshots.length >= options.limit) break;
          }
          return snapshots;
        },

        delete: async (config, snapshotId) => {
          const ctx = await config._getContext();
          try {
            await ctx.checkpoints.remove(snapshotId, { force: true });
          } catch (error) {
            if (!hasErrorCode(error, 'snapshotNotFound')) throw error;
          }
        },
      },

      volume: {
        create: async (config, options) => {
          const ctx = await config._getContext();
          if (options.kind === 'disk' && ctx.kind !== 'local') {
            throw new Error(
              `Microsandbox volume kind 'disk' is only supported on backend: 'local'.`,
            );
          }
          if (
            options.sizeBytes !== undefined &&
            (typeof options.sizeBytes !== 'number' ||
              !Number.isFinite(options.sizeBytes) ||
              options.sizeBytes <= 0)
          ) {
            throw new RangeError(`Microsandbox volume sizeBytes must be a positive finite number.`);
          }
          let builder = ctx.volumes.builder(options.name);
          if (ctx.kind === 'local' && options.kind === 'disk') {
            builder = builder.disk();
            if (options.sizeBytes !== undefined) {
              builder = builder.size(Math.max(1, Math.ceil(options.sizeBytes / (1024 * 1024))));
            }
          } else if (options.sizeBytes !== undefined) {
            const mib =
              ctx.kind === 'remote'
                ? Math.max(1, Math.ceil(options.sizeBytes / (1024 * 1024 * 1024))) * 1024
                : Math.max(1, Math.ceil(options.sizeBytes / (1024 * 1024)));
            builder = builder.quota(mib);
          }
          if (options.labels) {
            for (const [key, value] of Object.entries(options.labels as Record<string, unknown>)) {
              if (value !== undefined) builder = builder.label(key, String(value));
            }
          }
          const created = await builder.create();
          rememberVolume(ctx, created);
          return toVolumeInfo(created);
        },
        get: async (config, idOrName: string) => {
          const ctx = await config._getContext();
          try {
            const volume = await ctx.volumes.get(idOrName);
            rememberVolume(ctx, volume);
            return toVolumeInfo(volume);
          } catch (error) {
            if (!hasErrorCode(error, 'volumeNotFound')) throw error;
          }
          const listed = await ctx.volumes.list();
          for (const volume of listed) rememberVolume(ctx, volume);
          const matched = listed.find((v) => v.id === idOrName || v.name === idOrName);
          return matched ? toVolumeInfo(matched) : null;
        },
        list: async (config, options?: ListVolumesOptions) => {
          const ctx = await config._getContext();
          const listed = await ctx.volumes.list();
          for (const volume of listed) rememberVolume(ctx, volume);
          const mapped = listed.map(toVolumeInfo);
          return options?.limit !== undefined && options.limit >= 0
            ? mapped.slice(0, options.limit)
            : mapped;
        },
        delete: async (config, idOrName: string) => {
          const ctx = await config._getContext();
          const cached = volumesById.get(ctx)?.get(idOrName);
          if (cached) {
            try {
              await withVolumeSettle(() =>
                typeof cached.destroy === 'function'
                  ? cached.destroy()
                  : ctx.volumes.remove(cached.name),
              );
            } catch (error) {
              if (!hasErrorCode(error, 'volumeNotFound')) throw error;
            } finally {
              forgetVolume(ctx, idOrName, cached);
            }
            return;
          }
          try {
            await withVolumeSettle(() => ctx.volumes.remove(idOrName));
            forgetVolume(ctx, idOrName);
            return;
          } catch (error) {
            if (!hasErrorCode(error, 'volumeNotFound')) throw error;
          }
          const listed = await ctx.volumes.list();
          const matched = listed.find((v) => v.id === idOrName || v.name === idOrName);
          if (!matched) return;
          try {
            await withVolumeSettle(() =>
              typeof matched.destroy === 'function'
                ? matched.destroy()
                : ctx.volumes.remove(matched.name),
            );
          } catch (error) {
            if (!hasErrorCode(error, 'volumeNotFound')) throw error;
          } finally {
            forgetVolume(ctx, idOrName, matched);
          }
        },
      },
    },
  });
}

const cloudProvider = makeProvider('cloud');
const localProvider = makeProvider('local');

/** Create a cloud-first microsandbox provider, or opt into the local runtime explicitly. */
export function microsandbox(
  config: MicrosandboxConfig & ProcessRuntimeOptions = {},
): Provider<Sandbox, never, MicrosandboxSnapshot, Volume> & {
  readonly sizes: InstanceSizeManager;
} {
  const internal: MicrosandboxInternalConfig & ProcessRuntimeOptions = {
    ...config,
    _getContext: createContextGetter(config),
  };
  return (config.backend ?? 'cloud') === 'local'
    ? localProvider(internal)
    : cloudProvider(internal);
}

export default microsandbox;
