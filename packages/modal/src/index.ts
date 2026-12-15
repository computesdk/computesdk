/**
 * Modal Provider - Factory-based Implementation
 */

import { defineProvider, escapeShellArg, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, InstanceSizeError } from '@computesdk/provider';

import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions } from '@computesdk/provider';

import { ModalClient, NotFoundError, SandboxFilesystemNotFoundError, TimeoutError as ModalTimeoutError } from 'modal';
import type { Sandbox, App, Image, SandboxCreateParams } from 'modal';
import { createHash } from 'node:crypto';

type ModalNativeSandbox = Sandbox;


const DEFAULT_IMAGE = 'node:22';
const DEFAULT_APP_NAME = 'computesdk-modal';
const DEFAULT_DAEMON_SSE_PORT = 38989;
const DEFAULT_MODAL_CPU_REQUEST = 0.125;
// The gVisor CPU quota uses physical cores, with two vCPUs per core.
const GVISOR_VCPUS_PER_CORE = 2;
/** Sandbox disk cannot be resized: the VM rootfs is a fixed 512 GiB (gVisor's default quota is the same). */
const MODAL_SANDBOX_DISK_MIB = 512 * 1024;

function resolveSandboxRuntime(options: Pick<SandboxCreateParams, 'runtime' | 'gpu'>): NonNullable<SandboxCreateParams['runtime']> {
  return options.runtime ?? (options.gpu ? 'gvisor' : 'vm');
}

/**
 * Modal rejects a `timeoutMs` that isn't a whole number of seconds, on create
 * and on exec. Round up so a caller's millisecond deadline (a job's remaining
 * budget, say) still runs instead of failing before it starts.
 */
function wholeSeconds(ms: number | undefined): number | undefined {
  return ms === undefined ? undefined : Math.ceil(ms / 1000) * 1000;
}

function mergeExposedPorts(primary?: number[], fallback?: number[], daemonSsePort?: number | false): number[] {
  const daemonPort = daemonSsePort === false ? undefined : (daemonSsePort ?? DEFAULT_DAEMON_SSE_PORT);
  const merged = [...(primary ?? fallback ?? [])];
  if (typeof daemonPort === 'number') merged.push(daemonPort);
  return Array.from(new Set(merged.filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)));
}

/**
 * `image` is a registry reference (`python:3.12`), so it skips the image-id
 * lookup: `fromId` only answers Modal image ids, and a registry tag would make
 * it fail one request before falling back. A snapshot or template id keeps the
 * id-first path so an evicted image can still be rebuilt from its tag.
 */
async function loadImage(client: ModalClient, app: App, source: { id?: string; image?: string }): Promise<Image> {
  let image: Image;
  if (source.id) {
    try {
      image = await client.images.fromId(source.id);
    } catch {
      image = client.images.fromRegistry(source.id);
    }
  } else if (source.image) {
    image = client.images.fromRegistry(source.image);
  } else {
    image = client.images.fromRegistry(DEFAULT_IMAGE);
  }
  return image.build(app);
}


export interface ModalConfig {
  tokenId?: string;
  tokenSecret?: string;
  timeout?: number;
  environment?: string;
  ports?: number[];
  daemonSsePort?: number | false;
  appName?: string;
}

export interface ModalCreateSandboxOptions extends CreateInstanceOptions {
  daemonSsePort?: number | false;
}

interface ModalResources {
  _client: ModalClient;
  _getApp: () => Promise<App>;
  _imageCache: Map<string, Promise<Image>>;
}

interface ModalInternalConfig extends ModalConfig, ModalResources {}

const MAX_RESOURCE_CACHE_SIZE = 32;
const MAX_IMAGE_CACHE_SIZE = 128;
const resourceCache = new Map<string, ModalResources>();

/** Keep recently used entries without retaining every configuration or image. */
function cached<T>(cache: Map<string, T>, key: string, limit: number, create: () => T): T {
  let value = cache.get(key);
  if (value === undefined) value = create();
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
  return value;
}

function sharedResources(config: ModalConfig, appName: string): ModalResources {
  const key = createHash('sha256').update(JSON.stringify([
    config.tokenId,
    config.tokenSecret,
    config.environment,
    appName,
    Object.keys(process.env).filter((name) => name.startsWith('MODAL_')).sort()
      .map((name) => [name, process.env[name]]),
  ])).digest('hex');

  return cached(resourceCache, key, MAX_RESOURCE_CACHE_SIZE, () => {
    const client = new ModalClient({ tokenId: config.tokenId, tokenSecret: config.tokenSecret, environment: config.environment });
    let appPromise: Promise<App> | undefined;
    return {
      _client: client,
      // Start network I/O on first create. Concurrent providers share the
      // in-flight lookup, and a rejected lookup leaves the next call retryable.
      _getApp: () => {
        if (!appPromise) {
          appPromise = client.apps.fromName(appName, { createIfMissing: true }).catch((error) => {
            appPromise = undefined;
            throw error;
          });
        }
        return appPromise;
      },
      _imageCache: new Map(),
    };
  });
}


interface ModalSandbox {
  instance: ModalNativeSandbox; instanceId: string;
}

/** The framework-supplied command runner handed to filesystem callbacks. */
type CommandRunner = (
  sandbox: ModalSandbox,
  command: string,
  options?: RunCommandOptions,
) => Promise<CommandResult>;

const FALLBACK_WORKDIR = '/';

/** Cached `pwd` probes: relative filesystem paths resolve against the cwd a
 *  `runCommand` exec would use, so `writeFile('a.txt')` and `cat a.txt` agree. */
const workdirs = new WeakMap<ModalSandbox, Promise<string>>();

function workdirOf(sandbox: ModalSandbox, runCommand: CommandRunner): Promise<string> {
  let probe = workdirs.get(sandbox);
  if (!probe) {
    probe = runCommand(sandbox, 'pwd').then((result) => {
      const dir = result.stdout.trim();
      if (result.exitCode === 0 && dir.startsWith('/')) return dir;
      // runCommand reports exec failures as results, not rejections, so a
      // transient failure must not pin the workdir to the fallback forever —
      // evict and let the next filesystem op probe again.
      workdirs.delete(sandbox);
      return FALLBACK_WORKDIR;
    });
    workdirs.set(sandbox, probe);
    probe.catch(() => workdirs.delete(sandbox));
  }
  return probe;
}

/** Join `path` onto the sandbox workdir. Absolute paths pass through and skip
 *  the probe; empty and `.` segments are dropped; `..` segments are preserved
 *  for the sandbox filesystem to resolve physically — collapsing them
 *  lexically would mis-resolve when a preceding component is a symlink. */
async function resolveSandboxPath(
  sandbox: ModalSandbox,
  path: string,
  runCommand: CommandRunner,
): Promise<string> {
  const combined = path.startsWith('/')
    ? path
    : `${await workdirOf(sandbox, runCommand)}/${path}`;
  const segments: string[] = [];
  for (const segment of combined.split('/')) {
    if (segment === '' || segment === '.') continue;
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** gRPC RESOURCE_EXHAUSTED (Modal's rate limit), or an error that says it was rate limited. */
function isRateLimited(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /RESOURCE_EXHAUSTED|rate.?limit|too many requests|\b429\b/i.test(error.message);
}

const _modal = defineProvider<ModalSandbox, ModalInternalConfig>({
  name: 'modal',
  // https://modal.com/docs/guide/region-selection: Modal's own names are the standard areas.
  regions: {
    support: () => ({
      placement: 'selectable',
      regions: {
        us: ['us'],
        'us-east': ['us-east'],
        'us-central': ['us-central'],
        'us-south': ['us-south'],
        'us-west': ['us-west'],
        ca: ['ca'],
        eu: ['eu'],
        'eu-west': ['eu-west', 'uk'],
        'eu-north': ['eu-north'],
        'eu-south': ['eu-south'],
        ap: ['ap'],
        'ap-northeast': ['ap-northeast', 'jp', 'kr'],
        'ap-southeast': ['ap-southeast', 'au'],
        'ap-south': ['ap-south', 'in'],
        sa: ['sa'],
        me: ['me'],
        af: ['af'],
      },
    }),
    nativeOptions: region => ({ regions: [region] }),
  },
  // Request and limit both equal the profile, so the Sandbox neither gets less
  // nor bursts past it (Modal's default CPU limit is the request + 16 cores).
  sizes: (_config, profile, options) => {
    const native = (options ?? {}) as Partial<SandboxCreateParams>;
    if (native.memoryLimitMiB !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with Modal memoryLimitMiB');
    }
    const experimental = native.experimentalOptions;
    if (experimental !== null && typeof experimental === 'object' &&
        experimental.vm_sidecar_memory_reserve_mib !== undefined) {
      return { status: 'unsupported', reason: 'A VM sidecar memory reserve is carved out of the Sandbox memory, leaving the main VM below the standard size.' };
    }
    const isVm = resolveSandboxRuntime(native) === 'vm';
    // The guest VM gets one vCPU per whole core of the CPU limit. Keep the
    // default request so CPU usage can burst up to that limit.
    const cpuLimit = isVm ? profile.vcpus : profile.vcpus / GVISOR_VCPUS_PER_CORE;
    const cpu = isVm ? DEFAULT_MODAL_CPU_REQUEST : cpuLimit;
    return {
      status: 'supported',
      nativeOptions: { cpu, cpuLimit, memoryMiB: profile.memoryMiB, memoryLimitMiB: profile.memoryMiB },
      resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: MODAL_SANDBOX_DISK_MIB },
    };
  },
  methods: {
    instances: {
      create: async (config: ModalInternalConfig, options?: CreateInstanceOptions) => {
        try {
          const client = config._client;

          const app = await config._getApp();

          const modalOptions = (options ?? {}) as ModalCreateSandboxOptions;
          const {
            timeout: optTimeout,
            envs,
            name,
            metadata: _metadata,
            templateId,
            snapshotId,
            image: optImage,
            sandboxId: _sandboxId,
            namespace: _namespace,
            directory: _directory,
            ports: optPorts,
            daemonSsePort: optDaemonSsePort,
            volumes,
            ...providerOptions
          } = modalOptions;

          // `volumes` only counts as unified VolumeMount[] when every entry
          // carries `volume`; a provider-native volumes spec stays in
          // providerOptions and reaches the wire untouched.
          const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
          if (volumes !== undefined && !unifiedVolumes) (providerOptions as any).volumes = volumes;

          // A snapshot or template is a Modal image id and wins over `image`;
          // `image` is a registry reference for the base root filesystem and,
          // when neither is given, `loadImage` still falls back to DEFAULT_IMAGE.
          const imageName = typeof optImage === 'string' && optImage.trim() ? optImage.trim() : undefined;
          const sourceId = snapshotId || templateId;
          const source = sourceId ? { id: sourceId } : imageName ? { image: imageName } : {};
          const cacheKey = sourceId || imageName || DEFAULT_IMAGE;
          const promise = cached(config._imageCache, cacheKey, MAX_IMAGE_CACHE_SIZE, () => {
            const pending = loadImage(client, app, source).catch((err) => {
              // An evicted or invalidated load must not remove its replacement.
              if (config._imageCache.get(cacheKey) === pending) config._imageCache.delete(cacheKey);
              throw err;
            });
            return pending;
          });
          const image = await promise;

          const sandboxOptions: SandboxCreateParams = {
            ...(providerOptions as Partial<SandboxCreateParams>),
          };
          sandboxOptions.runtime = resolveSandboxRuntime(sandboxOptions);

          const ports = mergeExposedPorts(optPorts, config.ports, optDaemonSsePort ?? config.daemonSsePort);
          if (ports && ports.length > 0) sandboxOptions.encryptedPorts = ports;

          const timeout = optTimeout ?? config.timeout;
          if (timeout) sandboxOptions.timeoutMs = wholeSeconds(timeout);

          if (envs && Object.keys(envs).length > 0) sandboxOptions.env = envs;
          if (name) sandboxOptions.name = name;

          // Unified mounts → modal's {mountPath: Volume} wire shape. Volume
          // handles resolve via volumes.fromName (native Volume objects pass
          // through directly; strings/ids get createIfMissing semantics).
          if (unifiedVolumes) {
            const volumeMap: Record<string, any> = {};
            for (const m of unifiedVolumes as any[]) {
              const ref = resolveVolumeRef(m.volume);
              volumeMap[m.mountPath] = ref.native ?? await client.volumes.fromName(
                ref.name ?? ref.id!, { createIfMissing: true }
              );
            }
            sandboxOptions.volumes = volumeMap;
          }

          const sandbox = await client.sandboxes.create(app, image, sandboxOptions);
          const sandboxId = sandbox.sandboxId;

          return { instance: { instance: sandbox, instanceId: sandboxId }, instanceId: sandboxId };
        } catch (error) {
          // gRPC RESOURCE_EXHAUSTED is Modal's rate limit: a retry-later answer, not a
          // quota. Keep it recognisable (message and the SDK error as `cause`).
          if (isRateLimited(error)) {
            throw Object.assign(new Error(`Modal rate limited the create: ${(error as Error).message}`), { cause: error });
          }
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('credentials')) {
              throw Object.assign(new Error(`Modal authentication failed. Please provide tokenId and tokenSecret via config or set the MODAL_TOKEN_ID and MODAL_TOKEN_SECRET environment variables.`), { cause: error });
            }
            if (error.message.includes('quota') || error.message.includes('limit')) {
              throw Object.assign(new Error(`Modal quota exceeded. Please check your usage at https://modal.com/`), { cause: error });
            }
          }
          throw Object.assign(new Error(`Failed to create Modal sandbox: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      getById: async (config: ModalInternalConfig, sandboxId: string) => {
        try {
          const client = config._client;
          const sandbox = await client.sandboxes.fromId(sandboxId);
          return { instance: { instance: sandbox, instanceId: sandboxId }, instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (_config: ModalConfig) => {
        throw new Error(`Modal provider does not support listing sandboxes.`);
      },

      destroy: async (config: ModalInternalConfig, sandboxId: string) => {
        try {
          const client = config._client;
          const sandbox = await client.sandboxes.fromId(sandboxId);
          // Volume writes are only committed once the container has exited, so
          // wait for exit: a sandbox mounting the same volume right after
          // destroy() would otherwise see none of this sandbox's writes.
          if (sandbox && typeof sandbox.terminate === 'function') await sandbox.terminate({ wait: true });
        } catch { /* already terminated */ }
      },

      runCommand: async (modalSandbox: ModalSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          let fullCommand = command;
          if (options?.cwd) fullCommand = `cd "${escapeShellArg(options.cwd)}" && ${fullCommand}`;
          if (options?.background) fullCommand = `nohup sh -c '${fullCommand.replace(/'/g, `'\\''`)}' > /dev/null 2>&1 &`;
          // Exported (not `K=v cmd`) so every part of a compound command sees it.
          if (options?.env && Object.keys(options.env).length > 0) {
            const exports = Object.entries(options.env).map(([k, v]) => `export ${k}="${escapeShellArg(String(v))}";`).join(' ');
            fullCommand = `${exports} ${fullCommand}`;
          }

          const proc = await modalSandbox.instance.exec(['sh', '-c', fullCommand], { stdout: 'pipe', stderr: 'pipe', timeoutMs: wholeSeconds(options?.timeout) });
          // Drain both pipes while the command runs, and wait for their EOFs
          // as well as process exit so trailing output is included.
          const [stdout, stderr, exitCode] = await Promise.all([
            proc.stdout.readText(),
            proc.stderr.readText(),
            proc.wait(),
          ]);
          return { stdout, stderr, exitCode, durationMs: Date.now() - startTime };
        } catch (error) {
          // The command outlived its timeout: a command outcome, reported as a shell's `timeout` would.
          if (options?.timeout !== undefined && error instanceof ModalTimeoutError) {
            return { stdout: '', stderr: `Command timed out after ${options.timeout}ms`, exitCode: 124, durationMs: Date.now() - startTime };
          }
          throw Object.assign(new Error(`Modal runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      getInfo: async (modalSandbox: ModalSandbox): Promise<InstanceInfo> => {
        let status: 'running' | 'stopped' | 'error' = 'running';
        try {
          const pollResult = await modalSandbox.instance.poll();
          if (pollResult !== null) status = pollResult === 0 ? 'stopped' : 'error';
        } catch { status = 'running'; }

        return {
          id: modalSandbox.instanceId,
          provider: 'modal',
          status,
          createdAt: new Date(),
          timeout: 300000,
          metadata: { modalSandboxId: modalSandbox.instanceId, realModalImplementation: true, runtime: 'node' }
        };
      },

      getUrl: async (modalSandbox: ModalSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        try {
          const tunnels = await modalSandbox.instance.tunnels();
          const tunnel = tunnels[options.port];
          if (!tunnel) throw new Error(`No tunnel found for port ${options.port}. Available ports: ${Object.keys(tunnels).join(', ')}`);
          let url = tunnel.url;
          if (options.protocol) { const urlObj = new URL(url); urlObj.protocol = options.protocol + ':'; url = urlObj.toString(); }
          return url;
        } catch (error) {
          throw Object.assign(new Error(`Failed to get Modal tunnel URL for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      filesystem: {
        readFile: async (modalSandbox: ModalSandbox, path: string, runCommand: CommandRunner): Promise<string> => {
          const resolved = await resolveSandboxPath(modalSandbox, path, runCommand);
          try {
            return await modalSandbox.instance.filesystem.readText(resolved);
          } catch (error) {
            throw new Error(`Failed to read file ${path}: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        writeFile: async (modalSandbox: ModalSandbox, path: string, content: string, runCommand: CommandRunner): Promise<void> => {
          const resolved = await resolveSandboxPath(modalSandbox, path, runCommand);
          try {
            await modalSandbox.instance.filesystem.writeText(content, resolved);
          } catch (error) {
            throw new Error(`Failed to write file ${path}: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        mkdir: async (modalSandbox: ModalSandbox, path: string, runCommand: CommandRunner): Promise<void> => {
          const resolved = await resolveSandboxPath(modalSandbox, path, runCommand);
          try {
            await modalSandbox.instance.filesystem.makeDirectory(resolved, { createParents: true });
          } catch (error) {
            throw new Error(`mkdir failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        readdir: async (modalSandbox: ModalSandbox, path: string, runCommand: CommandRunner): Promise<FileEntry[]> => {
          const resolved = await resolveSandboxPath(modalSandbox, path, runCommand);
          try {
            const entries = await modalSandbox.instance.filesystem.listFiles(resolved);
            return entries.map((entry) => ({
              name: entry.name,
              type: entry.type === 'directory' ? 'directory' as const : 'file' as const,
              size: entry.size,
              modified: new Date(entry.modifiedTime * 1000),
            }));
          } catch (error) {
            throw new Error(`ls failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        exists: async (modalSandbox: ModalSandbox, path: string, runCommand: CommandRunner): Promise<boolean> => {
          const resolved = await resolveSandboxPath(modalSandbox, path, runCommand);
          try {
            await modalSandbox.instance.filesystem.stat(resolved);
            return true;
          } catch (error) {
            if (error instanceof SandboxFilesystemNotFoundError) return false;
            throw error;
          }
        },
        remove: async (modalSandbox: ModalSandbox, path: string, runCommand: CommandRunner): Promise<void> => {
          // An empty or dot-only path would resolve to the workdir itself —
          // refuse it rather than recursively delete the sandbox's whole cwd.
          if (path.split('/').every((s) => s === '' || s === '.')) {
            throw new Error(`remove: refusing ambiguous path: ${JSON.stringify(path)}`);
          }
          const resolved = await resolveSandboxPath(modalSandbox, path, runCommand);
          try {
            await modalSandbox.instance.filesystem.remove(resolved, { recursive: true });
          } catch (error) {
            if (error instanceof SandboxFilesystemNotFoundError) return;
            throw new Error(`rm failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      },

      getInstance: (sandbox: ModalSandbox): ModalSandbox => sandbox,
    },

    snapshot: {
      create: async (config: ModalInternalConfig, sandboxId: string) => {
        try {
          const client = config._client;
          const sandbox = await client.sandboxes.fromId(sandboxId);
          const image = await sandbox.snapshotFilesystem();
          return { id: image.imageId, image, provider: 'modal', createdAt: new Date() };
        } catch (error) {
          throw new Error(`Failed to create Modal snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      list: async (_config: ModalConfig) => [],
      delete: async (config: ModalInternalConfig, snapshotId: string) => {
        config._imageCache.delete(snapshotId);
        try {
          await config._client.images.delete(snapshotId);
        } catch (error) {
          if (error instanceof NotFoundError) return;
          throw new Error(`Failed to delete Modal snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      // `snapshotFilesystem` images the whole container rootfs (incl. /tmp and
      // $HOME, not mounted volumes); processes don't carry over and the source
      // keeps running.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false },
    },

    volume: {
      create: async (config: ModalInternalConfig, options) => {
        const volume = await config._client.volumes.fromName(options.name, { createIfMissing: true });
        return { name: options.name, native: volume };
      },
      get: async (config: ModalInternalConfig, name: string) => {
        try {
          const volume = await config._client.volumes.fromName(name);
          return { name, native: volume };
        } catch { return null; }
      },
      delete: async (config: ModalInternalConfig, name: string) => {
        await withVolumeSettle(() => config._client.volumes.delete(name));
      },
    }
  }
});

/**
 * Create a Modal provider instance.
 */
export function modal(config: ModalConfig = {}): ReturnType<typeof _modal> {
  const appName = config.appName ?? DEFAULT_APP_NAME;
  return _modal({
    ...config,
    appName,
    ...sharedResources(config, appName),
  });
}
