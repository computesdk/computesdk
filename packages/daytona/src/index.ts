/**
 * Daytona Provider - Factory-based Implementation (Daytona v2 platform)
 */

import { Daytona } from '@daytona/sdk';
import type { DaytonaV2Client } from '@daytona/sdk';
import {
  AuthenticationError, ConflictError, ImageBuilder, LimitExceededError, NotFoundError, Sandbox as DaytonaSandbox,
} from '@daytona/sdk/v2';
import type { CreateSandboxOptions } from '@daytona/sdk/v2';
import { resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, errorText } from '@computesdk/provider';
import { defineProvider, escapeShellArg, InstanceSizeError, TIMEOUT_EXIT_CODE } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions, InstanceSizeClass,
} from '@computesdk/provider';

/**
 * Daytona-specific configuration options
 */
export interface DaytonaConfig {
  /** Daytona API key - if not provided, will fallback to DAYTONA_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'python', 'node'); unused on Daytona v2, which boots images */
  runtime?: string;
  /** Sandbox lifetime in milliseconds (v2 `lifecyclePolicy.timeoutSeconds`) */
  timeout?: number;
  /** Registry image (e.g. 'node:22') built and booted for a `sizeClass` create without an `image`; defaults to the Daytona platform image */
  sizeImage?: string;
}

// Daytona publishes no per-sandbox CPU/RAM maximum: each organization has its
// own (dashboard → Limits), so every standard size is sent and an org held below
// it gets Daytona's error, e.g. "memory_max_mib cap 32768" for 3xl at 32 GiB.

/** daytona.io/docs/en/sandboxes: a sandbox created without `resources.disk` gets 3 GiB. */
const DAYTONA_DEFAULT_DISK_GIB = 3;

/** Disk (GiB) the ComputeSDK platform requests for each Daytona size: 5× the size's RAM. */
const DAYTONA_SIZE_DISK_GIB: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
  xs: 5,
  sm: 10,
  md: 20,
  lg: 40,
  xl: 80,
  '2xl': 160,
  '3xl': 320,
});

/** Pause/resume can outlast the SDK's default wait. */
const LIFECYCLE_TIMEOUT_S = 300;

/** v2's default and maximum sandbox lifetime (https://www.daytona.com/docs/linux-sandboxes). */
const DEFAULT_LIFETIME_S = 300;
const MAX_LIFETIME_S = 86_400;

/** Options `createFromSnapshot` accepts; the restore keeps the snapshot's resources, env and volumes. */
const SNAPSHOT_CREATE_KEYS = new Set([
  'name', 'labels', 'ports', 'lifecyclePolicy', 'region', 'waitSeconds', 'createTimeoutSeconds', 'idempotencyKey', 'autoDelete',
]);

/** v2 reserves these resource-ID prefixes for names. */
const RESERVED_NAME_RE = /^(img|snap|sbx|vol|fn)[-_]/i;

/** How long a snapshot delete retries while restored sandboxes are still being deleted. */
const SNAPSHOT_DELETE_DEADLINE_MS = 120_000;

const workDirs = new WeakMap<DaytonaSandbox, Promise<string>>();

/** v2 file APIs take absolute paths only; resolve relative ones against the sandbox's working directory, as v0 did. */
async function absolutePath(sandbox: DaytonaSandbox, path: string): Promise<string> {
  if (path.startsWith('/')) return path;
  let workDir = workDirs.get(sandbox);
  if (!workDir) {
    workDir = sandbox.exec('pwd').then((r) => r.stdout.trim() || '/');
    workDir.catch(() => workDirs.delete(sandbox));
    workDirs.set(sandbox, workDir);
  }
  const parts: string[] = [];
  for (const part of `${await workDir}/${path}`.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isNotFound(err: unknown): boolean {
  return err instanceof NotFoundError
    || (err as { statusCode?: number }).statusCode === 404
    || (err as { status?: number }).status === 404
    || /not found|no such file/i.test(errorText(err));
}

/** A registry image build, optionally replacing the image's entrypoint (e.g. `['sleep', 'infinity']`). */
function imageBuild(ref: string, entrypoint?: readonly string[]): ImageBuilder {
  const image = ImageBuilder.fromRegistry(ref);
  return entrypoint ? image.entrypoint(...entrypoint) : image;
}

function client(config: DaytonaConfig): DaytonaV2Client {
  const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.DAYTONA_API_KEY) || undefined;
  return new Daytona({ apiKey }).v2;
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

/**
 * Create a Daytona provider instance using the factory pattern
 */
export const daytona = defineProvider<DaytonaSandbox, DaytonaConfig>({
  name: 'daytona',
  // https://www.daytona.io/docs/en/regions: shared regions are `us` and `eu`.
  regions: {
    support: () => ({ placement: 'selectable', regions: { us: ['us'], eu: ['eu'] } }),
    nativeOptions: region => ({ region }),
  },
  sizes: (config, profile, options) => {
    const native = options as Record<string, unknown> | undefined;
    if (native?.disk !== undefined || native?.gpu !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona disk/gpu resources');
    }
    if (options?.snapshotId !== undefined || native?.snapshot !== undefined) {
      return {
        status: 'unsupported',
        reason: 'A Daytona snapshot fixes CPU, memory and disk; drop snapshotId/snapshot to boot the standard size from an image.',
      };
    }
    const memoryGiB = profile.memoryMiB / 1024;
    const disk = DAYTONA_SIZE_DISK_GIB[profile.sizeClass];
    return {
      status: 'supported',
      nativeOptions: {
        ...(native?.image === undefined && options?.templateId === undefined && config.sizeImage !== undefined && { image: config.sizeImage }),
        resources: { cpu: profile.vcpus, memory: memoryGiB, ...(disk !== undefined && { disk }) },
      },
      resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: (disk ?? DAYTONA_DEFAULT_DISK_GIB) * 1024 },
    };
  },
  methods: {
    instances: {
      create: async (config: DaytonaConfig, options?: CreateInstanceOptions) => {
        const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.DAYTONA_API_KEY) || '';

        if (!apiKey) {
          throw new Error(
            `Missing Daytona API key. Provide 'apiKey' in config or set DAYTONA_API_KEY environment variable. Get your API key from https://daytona.io/`
          );
        }

        const timeout = options?.timeout ?? config.timeout;

        try {
          const d = client({ ...config, apiKey });

          const {
            timeout: _timeout,
            envs,
            name,
            metadata,
            templateId,
            snapshotId,
            sandboxId: _sandboxId,
            namespace: _namespace,
            directory: _directory,
            volumes,
            ports,
            // v0-only create fields with no v2 equivalent.
            runtime: _runtime,
            language: _language,
            image: nativeImage,
            entrypoint,
            snapshot: nativeSnapshot,
            // Handled by the instance factory; v2 rejects unknown create keys.
            signal: _signal,
            ephemeral,
            // v0 auto-stop/delete/archive intervals; v2 rejects them.
            autoStopInterval,
            autoDeleteInterval,
            autoArchiveInterval: _autoArchiveInterval,
            lifecyclePolicy,
            ...providerOptions
          } = (options || {}) as CreateInstanceOptions & Record<string, any>;

          // `volumes` only counts as unified VolumeMount[] when every entry
          // carries `volume`; a provider-native volumes spec reaches the SDK untouched.
          const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;

          const createOptions: Record<string, any> = {
            ...providerOptions,
            ...(volumes !== undefined && {
              volumes: unifiedVolumes
                ? unifiedVolumes.map((m: any) => ({
                  volumeId: resolveVolumeRef(m.volume).id ?? resolveVolumeRef(m.volume).name,
                  mountPath: m.mountPath,
                  ...(m.readOnly !== undefined && { readOnly: m.readOnly }),
                }))
                : volumes,
            }),
          };

          if (Array.isArray(ports) && ports.length > 0) {
            createOptions.ports = ports.map((port: number | { port: number }) => typeof port === 'number' ? { port } : port);
          }
          if (envs && Object.keys(envs).length > 0) createOptions.env = envs;
          if (name) createOptions.name = name;

          if (metadata && typeof metadata === 'object') {
            const labels: Record<string, string> = {};
            for (const [k, v] of Object.entries(metadata)) {
              labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
            }
            createOptions.labels = labels;
          }

          // Linux pause/resume needs a persistent sandbox; attached volumes block pause.
          const snapshot = snapshotId || nativeSnapshot;
          const mountsVolumes = Array.isArray(volumes) ? volumes.length > 0 : volumes !== undefined;
          if (!snapshot && createOptions.persistent === undefined) {
            createOptions.persistent = !ephemeral && !mountsVolumes;
          }

          // The lifetime ends a sandbox after 300s by default (a persistent one pauses).
          // v0 auto-stop kept the disk; a persistent sandbox pauses (resumable via resume()) unless v0 auto-delete was 0.
          const idleAction = createOptions.persistent && autoDeleteInterval !== 0 ? 'pause' : 'delete';
          const policy: Record<string, unknown> = {
            ...(timeout && { timeoutSeconds: Math.ceil(timeout / 1000) }),
            ...(typeof autoStopInterval === 'number' && autoStopInterval > 0 && {
              idleExpirySeconds: autoStopInterval * 60, onIdleTimeout: idleAction,
            }),
            ...lifecyclePolicy,
          };
          if (Object.keys(policy).length > 0) createOptions.lifecyclePolicy = policy;

          // v2 snapshots (memory + disk) boot through createFromSnapshot;
          // templates are registered v2 images, the successor of v0 snapshots.
          // A native `image` is a registry ref (as on v0), which v2 only boots via a build.
          if (entrypoint !== undefined && (!nativeImage || templateId || snapshot)) {
            throw new Error('entrypoint applies only to an image boot');
          }
          if (entrypoint !== undefined && (!Array.isArray(entrypoint) || entrypoint.length === 0 || !entrypoint.every((a) => typeof a === 'string'))) {
            throw new Error('entrypoint must be a non-empty array of strings');
          }
          if (snapshot) {
            const rejected = Object.keys(createOptions).filter((k) => !SNAPSHOT_CREATE_KEYS.has(k));
            if (rejected.length > 0) {
              throw new Error(`a snapshot restore keeps the snapshot's settings and does not accept: ${rejected.join(', ')}`);
            }
          }
          const session = snapshot
            ? await d.createFromSnapshot(snapshot, createOptions as any)
            : nativeImage && !templateId
              ? await d.createFromBuild(imageBuild(nativeImage, entrypoint), createOptions as any)
              : await d.create(templateId || undefined, createOptions as CreateSandboxOptions);

          // Named or keyed creates can return an existing sandbox.
          const mayExist = Boolean(createOptions.name || createOptions.idempotencyKey);
          const usable = () => session.state === 'started' ||
            (mayExist && (session.state === 'paused' || session.state === 'stopped'));
          if (createOptions.waitSeconds !== 0 && !usable()) {
            await session.refreshData().catch(() => {});
            if (!usable()) {
              if (!mayExist) await d.delete(session.id).catch(() => {});
              throw new Error(`sandbox ${session.id} was still ${session.state} when the create wait ended`);
            }
          }

          return { instance: session, instanceId: session.id };
        } catch (error) {
          if (error instanceof AuthenticationError) {
            throw Object.assign(new Error(`Daytona authentication failed. Please check your DAYTONA_API_KEY environment variable (${error.message})`), { cause: error });
          }
          if (error instanceof LimitExceededError) {
            const { limit, current, max } = error as LimitExceededError & { limit?: string; current?: number; max?: number };
            const detail = limit ? ` (${limit}: ${current ?? '?'} of ${max ?? '?'})` : '';
            throw Object.assign(new Error(`Daytona organization limit reached${detail}: ${error.message}`), { cause: error });
          }
          throw Object.assign(new Error(`Failed to create Daytona sandbox: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      getById: async (config: DaytonaConfig, sandboxId: string) => {
        try {
          const session = await client(config).get(sandboxId);
          return { instance: session, instanceId: sandboxId };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw new Error(`Failed to get Daytona sandbox ${sandboxId}: ${errorText(error)}`);
        }
      },

      list: async (config: DaytonaConfig) => {
        try {
          const sandboxes = await collect(client(config).iter());
          return sandboxes.map((session) => ({ instance: session, instanceId: session.id }));
        } catch (error) {
          throw new Error(`Failed to list Daytona sandboxes: ${errorText(error)}`);
        }
      },

      destroy: async (config: DaytonaConfig, sandboxId: string) => {
        try {
          await client(config).delete(sandboxId);
        } catch (error) {
          if (isNotFound(error)) return;
          throw new Error(`Failed to destroy Daytona sandbox ${sandboxId}: ${errorText(error)}`);
        }
      },

      runCommand: async (sandbox: DaytonaSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          const fullCommand = options?.background
            ? `nohup sh -c ${shellQuote(command)} > /dev/null 2>&1 &`
            : command;
          const env = options?.env && Object.keys(options.env).length > 0 ? options.env : undefined;
          const result = await sandbox.exec(fullCommand, {
            ...(options?.cwd && { cwd: options.cwd }),
            ...(env && { env }),
            // Server-side deadline: the sandbox kills the process tree, as v0 did.
            ...(options?.timeout !== undefined && { executionTimeoutSeconds: Math.max(1, Math.ceil(options.timeout / 1000)) }),
          });
          if (result.reason === 'timed_out') {
            return {
              stdout: result.stdout,
              stderr: result.stderr || `Command timed out after ${options?.timeout}ms`,
              exitCode: TIMEOUT_EXIT_CODE,
              durationMs: Date.now() - startTime,
            };
          }
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode ?? (result.reason === 'exited' ? 0 : 1),
            durationMs: Date.now() - startTime,
          };
        } catch (error) {
          throw new Error(`Daytona command execution failed: ${errorText(error)}`);
        }
      },

      getInfo: async (sandbox: DaytonaSandbox): Promise<InstanceInfo> => {
        const state = sandbox.state;
        return {
          id: sandbox.id,
          provider: 'daytona',
          status: state === 'error' ? 'error' : ['stopped', 'paused', 'destroyed'].includes(state) ? 'stopped' : 'running',
          createdAt: new Date(),
          timeout: 300000,
          metadata: { daytonaSandboxId: sandbox.id, state }
        };
      },

      getUrl: async (sandbox: DaytonaSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        try {
          const previewInfo = await sandbox.ports.previewLink(options.port);
          let url = previewInfo.url;
          if (options.protocol) {
            const urlObj = new URL(url);
            urlObj.protocol = options.protocol + ':';
            url = urlObj.toString();
          }
          return url;
        } catch (error) {
          throw new Error(`Failed to get Daytona preview URL for port ${options.port}: ${errorText(error)}`);
        }
      },

      filesystem: {
        readFile: async (sandbox: DaytonaSandbox, path: string): Promise<string> => {
          try {
            return await sandbox.fs.readText(await absolutePath(sandbox, path));
          } catch (error) {
            throw new Error(`File not found or cannot be read: ${path} (${errorText(error)})`);
          }
        },
        writeFile: async (sandbox: DaytonaSandbox, path: string, content: string): Promise<void> => {
          await sandbox.fs.writeText(await absolutePath(sandbox, path), content);
        },
        mkdir: async (sandbox: DaytonaSandbox, path: string): Promise<void> => {
          await sandbox.fs.mkdir(await absolutePath(sandbox, path), { mode: '755' });
        },
        readdir: async (sandbox: DaytonaSandbox, path: string): Promise<FileEntry[]> => {
          const files = await sandbox.fs.list(await absolutePath(sandbox, path));
          return files.items.map((f) => ({
            name: f.name,
            type: f.isDir ? 'directory' as const : 'file' as const,
            size: f.size || 0,
            modified: new Date(f.modifiedAt || f.modTime || Date.now()),
          }));
        },
        exists: async (sandbox: DaytonaSandbox, path: string): Promise<boolean> => {
          try {
            await sandbox.fs.stat(await absolutePath(sandbox, path));
            return true;
          } catch (error) {
            if (isNotFound(error)) return false;
            throw error;
          }
        },
        remove: async (sandbox: DaytonaSandbox, path: string): Promise<void> => {
          try {
            await sandbox.fs.remove(await absolutePath(sandbox, path), { recursive: true });
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
      },

      getInstance: (sandbox: DaytonaSandbox): DaytonaSandbox => sandbox,

      // Persistent v2 sandboxes pause with their memory, so running processes survive.
      pause: async (sandbox: DaytonaSandbox): Promise<void> => {
        await sandbox.pause({ timeoutSeconds: LIFECYCLE_TIMEOUT_S });
      },
      resume: async (sandbox: DaytonaSandbox): Promise<void> => {
        await sandbox.resume({ timeoutSeconds: LIFECYCLE_TIMEOUT_S });
      },
      pauseCapabilities: { memory: true },

      lifetime: { defaultMs: DEFAULT_LIFETIME_S * 1000, maxMs: MAX_LIFETIME_S * 1000 },
      // `timeoutSeconds` re-anchors the deadline from now (SDK v2/Sandbox.d.ts updateLifecyclePolicy).
      extendLifetime: async (sandbox: DaytonaSandbox, ms: number): Promise<void> => {
        const timeoutSeconds = Math.min(Math.max(Math.ceil(ms / 1000), 1), MAX_LIFETIME_S);
        await sandbox.updateLifecyclePolicy({ timeoutSeconds });
      },
    },

    // v2 snapshots capture memory and disk of a running sandbox.
    snapshot: {
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: async (config: DaytonaConfig, sandboxId: string, options?: { name?: string }) => {
        try {
          const requested = options?.name || `snapshot-${Date.now()}`;
          const name = RESERVED_NAME_RE.test(requested) ? `cs-${requested}` : requested;
          const sandbox = await client(config).get(sandboxId);
          const captured = await sandbox.createSnapshot(name);
          // Capture is queued; restore needs a ready snapshot.
          const snapshot = await client(config).snapshots.get(captured.id, { wait: 'ready', timeoutSeconds: 1200 });
          if (snapshot.status !== 'ready') {
            throw new Error(`snapshot ${snapshot.id} is ${snapshot.status}`);
          }
          return { id: snapshot.id, provider: 'daytona', createdAt: new Date(snapshot.createdAt), metadata: { name: snapshot.name, status: snapshot.status } };
        } catch (error) {
          throw new Error(`Failed to create Daytona snapshot: ${errorText(error)}`);
        }
      },
      list: async (config: DaytonaConfig) => {
        try {
          const snapshots = await collect(client(config).snapshots.iter());
          return snapshots.map((s) => ({
            id: s.id, provider: 'daytona', createdAt: new Date(s.createdAt), metadata: { name: s.name, status: s.status },
          }));
        } catch { return []; }
      },
      delete: async (config: DaytonaConfig, snapshotId: string) => {
        const deadline = Date.now() + SNAPSHOT_DELETE_DEADLINE_MS;
        for (;;) {
          try {
            await client(config).snapshots.delete(snapshotId);
            return;
          } catch (error) {
            if (isNotFound(error)) return;
            // 409 while sandboxes restored from it are still being deleted.
            if (!(error instanceof ConflictError) || Date.now() >= deadline) {
              throw new Error(`Failed to delete Daytona snapshot ${snapshotId}: ${errorText(error)}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 3_000));
          }
        }
      }
    },

    // v2 images replace v0 snapshots as the boot source for new sandboxes.
    template: {
      create: async (_config: DaytonaConfig, _options: { name: string }) => {
        throw new Error('To create a template in Daytona, capture an image from a running sandbox with sandbox.captureImage()');
      },
      list: async (config: DaytonaConfig) => {
        try {
          const images = await collect(client(config).images.iter());
          return images.map((i) => ({
            id: i.id, provider: 'daytona', createdAt: new Date(i.createdAt), metadata: { name: i.name, status: i.status },
          }));
        } catch { return []; }
      },
      delete: async (config: DaytonaConfig, templateId: string) => {
        try { await client(config).images.delete(templateId); } catch { /* ignore */ }
      }
    },

    volume: {
      create: async (config: DaytonaConfig, options) => {
        const volume = await client(config).volumes.create({ name: options.name });
        if (volume.status !== 'ready') {
          throw new Error(`Daytona volume ${options.name} is not mountable (status: ${volume.rawStatus})`);
        }
        return { id: volume.id, name: volume.name, native: volume };
      },
      get: async (config: DaytonaConfig, idOrName: string) => {
        try {
          const volume = await client(config).volumes.get(idOrName);
          return { id: volume.id, name: volume.name, native: volume };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },
      list: async (config: DaytonaConfig) => {
        const volumes = await collect(client(config).volumes.iter());
        return volumes.map((v) => ({ id: v.id, name: v.name, native: v }));
      },
      delete: async (config: DaytonaConfig, idOrName: string) => {
        try {
          await withVolumeSettle(() => client(config).volumes.delete(idOrName));
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },
    }
  }
});

export { daytonaV0 } from './v0';
export type { DaytonaV0Config } from './v0';
