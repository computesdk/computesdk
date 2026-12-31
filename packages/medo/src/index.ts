/**
 * MeDo Sandbox Provider for ComputeSDK
 *
 * Factory-based implementation backed by MeDo Firecracker microVMs (REST
 * control plane + `sandbox-envd` Connect-RPC data plane), with zero third-party
 * runtime SDK dependencies.
 */

import {
  defineProvider,
  extendFromNowMs,
  lifetimeSeconds,
} from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ProcessRuntimeOptions,
  RunCommandOptions,
  StartProcessOptions,
} from '@computesdk/provider';
import type { Snapshot } from 'computesdk';

import {
  MedoAPIError,
  MedoControlClient,
  isLocalDomain,
  resolveDefaultTemplate,
  resolveEnvdBaseUrl,
  resolvePortHost,
  type CreateSandboxBody,
  type CreatedSandboxResponse,
  type PullImageResponse,
  type SandboxDetailResponse,
} from './client';
import { EnvdClient } from './envd';
import {
  medoCommandLimit,
  medoConcurrentCommands,
  medoLifetimeFor,
  medoOciImages,
  medoPauseCapabilities,
  medoRegions,
  medoSizes,
  medoSnapshotCapabilities,
  type MedoConfig,
} from './metadata';
import { runMedoCommand, startMedoProcess } from './process';

export {
  MEDO_DEFAULT_API_URL,
  MEDO_DEFAULT_DISK_MIB,
  MEDO_DEFAULT_DOMAIN,
  MEDO_DEFAULT_ENVD_URL,
  MEDO_DEFAULT_MAX_RESPONSE_BYTES,
  MEDO_DEFAULT_REGION,
  MEDO_DEFAULT_TIMEOUT_MS,
  MEDO_MAX_LIFETIME_MS,
  MEDO_SUPPORTED_SIZES,
  medoCommandLimit,
  medoConcurrentCommands,
  medoLifetimeFor,
  medoMetadata,
  medoOciImages,
  medoPauseCapabilities,
  medoRegions,
  medoSizes,
  medoSnapshotCapabilities,
  type MedoConfig,
} from './metadata';
export { MedoAPIError } from './client';
export { EnvdRPCError } from './envd';

/** Native MeDo sandbox handle exposed via `instance.getInstance()`. */
export class MedoSandbox {
  readonly sandboxId: string;
  templateId: string;
  image?: string;
  domain?: string;
  private envdClient?: EnvdClient;
  private envdAccessToken: string;

  constructor(
    readonly client: MedoControlClient,
    init: {
      sandboxId: string;
      templateId?: string;
      image?: string;
      domain?: string;
      envdAccessToken?: string;
    }
  ) {
    this.sandboxId = init.sandboxId;
    this.templateId = init.templateId ?? '';
    this.image = init.image;
    this.domain = init.domain;
    this.envdAccessToken = (init.envdAccessToken ?? '').trim();
  }

  /** Returns the configured data-plane `EnvdClient`, fetching missing token/domain lazily if needed. */
  async ensureEnvd(): Promise<EnvdClient> {
    const expectSecure = this.client.configSnapshot.secure !== false;
    if (!this.envdClient) {
      if (!this.envdAccessToken && expectSecure) {
        const detail = await this.client.getSandbox(this.sandboxId);
        if (detail) {
          if (detail.domain) this.domain = detail.domain;
          if (detail.envdAccessToken) this.envdAccessToken = detail.envdAccessToken.trim();
        }
      }
      const baseUrl = resolveEnvdBaseUrl(this.client.configSnapshot, this.sandboxId, this.domain);
      this.envdClient = new EnvdClient(
        baseUrl,
        this.envdAccessToken,
        this.sandboxId,
        this.client.configSnapshot.maxResponseBytes
      );
    }
    return this.envdClient;
  }

  /** Updates cached token/domain after resume or connect. */
  applyConnectionUpdate(update: { domain?: string; envdAccessToken?: string }): void {
    const domainChanged = Boolean(update.domain && update.domain !== this.domain);
    if (update.domain) this.domain = update.domain;
    if (update.envdAccessToken !== undefined) {
      this.envdAccessToken = update.envdAccessToken.trim();
      if (this.envdClient && !domainChanged) {
        this.envdClient.setAccessToken(this.envdAccessToken);
      }
    }
    if (domainChanged) {
      this.envdClient = undefined;
    }
  }

  async getDetail(): Promise<SandboxDetailResponse> {
    const detail = await this.client.getSandbox(this.sandboxId);
    if (!detail) {
      throw new MedoAPIError(404, `MeDo sandbox ${this.sandboxId} not found`);
    }
    this.applyConnectionUpdate({ domain: detail.domain, envdAccessToken: detail.envdAccessToken });
    return detail;
  }

  async health(): Promise<boolean> {
    const envd = await this.ensureEnvd();
    return envd.health();
  }

  getHost(port: number): string {
    return resolvePortHost(this.client.configSnapshot, this.sandboxId, port, this.domain);
  }

  /** Forks this running/paused microVM into one or more CoW child sandboxes (`POST /sandboxes/{id}/fork`). */
  async fork(options: { count?: number; timeoutMs?: number } = {}): Promise<MedoSandbox[]> {
    const timeoutSeconds = options.timeoutMs !== undefined ? lifetimeSeconds(options.timeoutMs) : undefined;
    const children = await this.client.forkSandbox(this.sandboxId, {
      count: options.count,
      timeoutSeconds,
    });
    return children.map(
      (c) =>
        new MedoSandbox(this.client, {
          sandboxId: c.sandboxID,
          templateId: c.templateID,
          image: c.image,
          domain: c.domain ?? this.domain,
          envdAccessToken: c.envdAccessToken,
        })
    );
  }

  /** Dynamically resizes CPU and/or memory (`POST /sandboxes/{id}/resize`). */
  async resize(options: { cpuCount?: number; memoryMB?: number }): Promise<SandboxDetailResponse> {
    const detail = await this.client.resizeSandbox(this.sandboxId, options);
    this.applyConnectionUpdate({ domain: detail.domain, envdAccessToken: detail.envdAccessToken });
    return detail;
  }

  /** Pre-materializes an OCI image (and optional warm memory seed) on the cluster (`POST /images/pull`). */
  async pullImage(image: string, options?: { warmSeed?: boolean; templateID?: string }): Promise<PullImageResponse> {
    return this.client.pullImage(image, options);
  }
}

function stringifyMetadata(metadata?: Record<string, unknown>): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (v !== undefined && v !== null) {
      out[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function wrapControlError(action: string, error: unknown): Error {
  if (error instanceof MedoAPIError) {
    if (error.isRateLimited) {
      return Object.assign(new Error(`MeDo rate limited ${action}: ${error.message}`), { cause: error });
    }
    if (error.isUnauthorized) {
      return Object.assign(
        new Error('MeDo authentication failed. Please check your MEDO_API_KEY environment variable.'),
        { cause: error }
      );
    }
    return Object.assign(new Error(`Failed to ${action} MeDo sandbox: ${error.message}`), { cause: error });
  }
  return Object.assign(
    new Error(`Failed to ${action} MeDo sandbox: ${error instanceof Error ? error.message : String(error)}`),
    { cause: error }
  );
}

async function sandboxEndAt(sandbox: MedoSandbox): Promise<Date> {
  const detail = await sandbox.getDetail();
  const endAt = new Date(detail.endAt);
  if (Number.isNaN(endAt.getTime())) {
    throw new Error(`MeDo reported no readable endAt for sandbox ${sandbox.sandboxId}`);
  }
  return endAt;
}

function buildCreateBody(config: MedoConfig, options?: CreateInstanceOptions): CreateSandboxBody {
  const timeoutMs = options?.timeout ?? medoLifetimeFor(config).defaultMs;
  const templateId = options?.templateId?.trim() || undefined;
  const image = options?.image?.trim() || undefined;
  const snapshotId = options?.snapshotId?.trim() || undefined;

  const cpuCount =
    typeof options?.cpuCount === 'number'
      ? options.cpuCount
      : typeof options?.vcpus === 'number'
        ? options.vcpus
        : typeof options?.cpus === 'number'
          ? options.cpus
          : typeof options?.cpu === 'number'
            ? options.cpu
            : undefined;

  const memoryMB =
    typeof options?.memoryMB === 'number'
      ? options.memoryMB
      : typeof options?.memoryMiB === 'number'
        ? options.memoryMiB
        : typeof options?.memMiB === 'number'
          ? options.memMiB
          : typeof options?.memoryMb === 'number'
            ? options.memoryMb
            : typeof options?.memory === 'number'
              ? options.memory
              : undefined;

  const body: CreateSandboxBody = {
    timeout: lifetimeSeconds(timeoutMs),
    secure: typeof options?.secure === 'boolean' ? options.secure : (config.secure ?? true),
  };

  if (snapshotId) {
    body.snapshotID = snapshotId;
  }
  if (image) {
    body.image = image;
  }
  if (templateId) {
    body.templateID = templateId;
  } else if (!image && !snapshotId) {
    body.templateID = resolveDefaultTemplate(config);
  }

  if (cpuCount !== undefined && cpuCount > 0) body.cpuCount = Math.round(cpuCount);
  if (memoryMB !== undefined && memoryMB > 0) body.memoryMB = Math.round(memoryMB);
  if (options?.envs && Object.keys(options.envs).length > 0) body.envVars = options.envs;

  const md = stringifyMetadata(options?.metadata);
  if (md) body.metadata = md;

  if (typeof options?.allowInternetAccess === 'boolean') {
    body.allow_internet_access = options.allowInternetAccess;
  } else if (typeof options?.allow_internet_access === 'boolean') {
    body.allow_internet_access = options.allow_internet_access;
  }
  if (options?.network && typeof options.network === 'object') {
    body.network = options.network as CreateSandboxBody['network'];
  }
  if (options?.lifecycle && typeof options.lifecycle === 'object') {
    body.lifecycle = options.lifecycle as CreateSandboxBody['lifecycle'];
  }
  if (typeof options?.autoPause === 'boolean') {
    body.autoPause = options.autoPause;
  }

  return body;
}

/**
 * Creates a ComputeSDK provider backed by MeDo Firecracker microVMs.
 */
export const medo = (config: MedoConfig & ProcessRuntimeOptions = {}) =>
  defineProvider<MedoSandbox, MedoConfig>({
    name: 'medo',
    regions: medoRegions,
    sizes: medoSizes,
    methods: {
      instances: {
        create: async (cfg: MedoConfig, options?: CreateInstanceOptions) => {
          const client = new MedoControlClient(cfg);
          const body = buildCreateBody(cfg, options);

          let created: CreatedSandboxResponse;
          try {
            created = await client.createSandbox(body, options?.signal);
          } catch (error) {
            throw wrapControlError('create', error);
          }

          if (!created?.sandboxID) {
            throw new Error('MeDo create() returned a sandbox without sandboxID');
          }

          const sandbox = new MedoSandbox(client, {
            sandboxId: created.sandboxID,
            templateId: created.templateID,
            image: created.image ?? body.image,
            domain: created.domain,
            envdAccessToken: created.envdAccessToken,
          });
          return { instance: sandbox, instanceId: created.sandboxID };
        },

        getById: async (cfg: MedoConfig, sandboxId: string) => {
          const client = new MedoControlClient(cfg);
          try {
            const detail = await client.getSandbox(sandboxId);
            if (!detail) return null;
            const sandbox = new MedoSandbox(client, {
              sandboxId: detail.sandboxID,
              templateId: detail.templateID,
              image: detail.image,
              domain: detail.domain,
              envdAccessToken: detail.envdAccessToken,
            });
            return { instance: sandbox, instanceId: detail.sandboxID };
          } catch (error) {
            if (error instanceof MedoAPIError && error.isNotFound) return null;
            throw wrapControlError('get', error);
          }
        },

        list: async (cfg: MedoConfig) => {
          const client = new MedoControlClient(cfg);
          try {
            const items = await client.listSandboxes();
            return items.map((item) => {
              const sandbox = new MedoSandbox(client, {
                sandboxId: item.sandboxID,
                templateId: item.templateID,
                image: item.image,
              });
              return { instance: sandbox, instanceId: item.sandboxID };
            });
          } catch (error) {
            throw wrapControlError('list', error);
          }
        },

        destroy: async (cfg: MedoConfig, sandboxId: string) => {
          const client = new MedoControlClient(cfg);
          try {
            await client.deleteSandbox(sandboxId);
          } catch (error) {
            if (error instanceof MedoAPIError && error.isNotFound) return;
            throw wrapControlError('destroy', error);
          }
        },

        runCommand: async (sandbox: MedoSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
          const envd = await sandbox.ensureEnvd();
          return runMedoCommand(envd, command, options);
        },

        streamCommand: async (sandbox: MedoSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> => {
          const envd = await sandbox.ensureEnvd();
          return runMedoCommand(envd, command, options);
        },

        startProcess: async (sandbox: MedoSandbox, command: string, options: StartProcessOptions) => {
          const envd = await sandbox.ensureEnvd();
          return startMedoProcess(envd, command, options);
        },

        getInfo: async (sandbox: MedoSandbox): Promise<InstanceInfo> => {
          const detail = await sandbox.getDetail();
          const startedAt = new Date(detail.startedAt);
          const endAt = new Date(detail.endAt);
          const timeout =
            !Number.isNaN(startedAt.getTime()) && !Number.isNaN(endAt.getTime())
              ? Math.max(0, endAt.getTime() - startedAt.getTime())
              : 0;

          return {
            id: detail.sandboxID,
            provider: 'medo',
            status: detail.state === 'paused' ? 'stopped' : 'running',
            createdAt: Number.isNaN(startedAt.getTime()) ? new Date() : startedAt,
            timeout,
            metadata: {
              ...(detail.metadata ?? {}),
              templateId: detail.templateID,
              ...(detail.image ? { image: detail.image } : {}),
              cpuCount: detail.cpuCount,
              memoryMB: detail.memoryMB,
              endAt: detail.endAt,
            },
          };
        },

        getUrl: async (sandbox: MedoSandbox, options: { port: number; protocol?: string }): Promise<string> => {
          const host = sandbox.getHost(options.port);
          const protocol = options.protocol || (isLocalDomain(host) ? 'http' : 'https');
          return `${protocol}://${host}`;
        },

        filesystem: {
          readFile: async (sandbox: MedoSandbox, path: string): Promise<string> => {
            const envd = await sandbox.ensureEnvd();
            return envd.readFile(path);
          },
          writeFile: async (sandbox: MedoSandbox, path: string, content: string): Promise<void> => {
            const envd = await sandbox.ensureEnvd();
            await envd.writeFile(path, content);
          },
          mkdir: async (sandbox: MedoSandbox, path: string): Promise<void> => {
            const envd = await sandbox.ensureEnvd();
            await envd.mkdir(path);
          },
          readdir: async (sandbox: MedoSandbox, path: string): Promise<FileEntry[]> => {
            const envd = await sandbox.ensureEnvd();
            return envd.readdir(path);
          },
          exists: async (sandbox: MedoSandbox, path: string): Promise<boolean> => {
            const envd = await sandbox.ensureEnvd();
            return envd.exists(path);
          },
          remove: async (sandbox: MedoSandbox, path: string): Promise<void> => {
            const envd = await sandbox.ensureEnvd();
            await envd.remove(path);
          },
        },

        pause: async (sandbox: MedoSandbox): Promise<void> => {
          await sandbox.client.pauseSandbox(sandbox.sandboxId);
        },

        resume: async (sandbox: MedoSandbox): Promise<MedoSandbox> => {
          const resumed = await sandbox.client.resumeSandbox(sandbox.sandboxId);
          sandbox.applyConnectionUpdate({
            domain: resumed.domain,
            envdAccessToken: resumed.envdAccessToken,
          });
          return sandbox;
        },

        pauseCapabilities: medoPauseCapabilities,
        lifetime: medoLifetimeFor(config),
        commandLimit: medoCommandLimit,
        concurrentCommands: medoConcurrentCommands,
        ociImages: medoOciImages,

        extendLifetime: async (sandbox: MedoSandbox, ms: number): Promise<void> => {
          const deadline = await sandboxEndAt(sandbox);
          const nextTimeoutMs = extendFromNowMs(deadline.getTime(), ms);
          await sandbox.client.setTimeout(sandbox.sandboxId, lifetimeSeconds(nextTimeoutMs));
        },

        getExpiresAt: (sandbox: MedoSandbox): Promise<Date> => sandboxEndAt(sandbox),

        getInstance: (sandbox: MedoSandbox): MedoSandbox => sandbox,
      },

      snapshot: {
        capabilities: medoSnapshotCapabilities,

        create: async (
          cfg: MedoConfig,
          sandboxId: string,
          options?: CreateSnapshotOptions
        ): Promise<Snapshot> => {
          const client = new MedoControlClient(cfg);
          const isDiskOnly = options?.scope === 'disk';
          try {
            const snap = await client.createSnapshot(sandboxId, {
              name: options?.name,
              memory: !isDiskOnly,
              scope: isDiskOnly ? 'disk' : 'full',
              ...(isDiskOnly ? { filesystemOnly: true } : {}),
              metadata: stringifyMetadata(options?.metadata),
            });
            return {
              id: snap.snapshotID,
              provider: 'medo',
              createdAt: snap.createdAt ? new Date(snap.createdAt) : new Date(),
              metadata: {
                ...(snap.metadata ?? {}),
                name: options?.name ?? snap.names?.[0],
                memory: snap.memory,
                ...(snap.sizeBytes !== undefined ? { sizeBytes: snap.sizeBytes } : {}),
              },
            };
          } catch (error) {
            throw wrapControlError('snapshot', error);
          }
        },

        list: async (cfg: MedoConfig, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
          const client = new MedoControlClient(cfg);
          try {
            const snaps = await client.listSnapshots({
              sandboxId: options?.instanceId ?? options?.sandboxId,
              limit: options?.limit,
            });
            return snaps.map((snap) => ({
              id: snap.snapshotID,
              provider: 'medo',
              createdAt: snap.createdAt ? new Date(snap.createdAt) : new Date(),
              metadata: {
                ...(snap.metadata ?? {}),
                name: snap.names?.[0],
                sandboxId: snap.sandboxID,
                memory: snap.memory,
                ...(snap.sizeBytes !== undefined ? { sizeBytes: snap.sizeBytes } : {}),
              },
            }));
          } catch (error) {
            throw wrapControlError('list snapshots for', error);
          }
        },

        delete: async (cfg: MedoConfig, snapshotId: string): Promise<void> => {
          const client = new MedoControlClient(cfg);
          try {
            await client.deleteSnapshot(snapshotId);
          } catch (error) {
            throw wrapControlError('delete snapshot for', error);
          }
        },
      },
    },
  })(config);
