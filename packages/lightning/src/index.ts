/**
 * Lightning AI Provider - Factory-based Implementation
 *
 * Wraps the official `@lightningai/sdk` (Lightning AI Sandbox SDK) so Lightning
 * sandboxes can be driven through the ComputeSDK provider interface.
 *
 * The Lightning SDK is published ESM-only, so it is loaded lazily via dynamic
 * `import()` to keep this package consumable from both ESM and CommonJS. The SDK
 * authenticates through module-global configuration (`Sandbox.configure`), which
 * is (re)applied from the provider config before every collection operation.
 */

import { defineProvider, createConfigGate, createConfigStamp, InstanceSizeError } from '@computesdk/provider';

import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions, CreateSnapshotOptions, ListSnapshotsOptions, InstanceSizeClass } from '@computesdk/provider';

/** Default instance type used when none is supplied via config. */
const DEFAULT_INSTANCE_TYPE = 'cpu-1';

/**
 * Lightning's listed CPU instance types (docs: platform/build/sandbox#instance-types) and their
 * default writable disk (SDK `CreateSandboxParams.storageGb`). RAM and disk are listed in GB,
 * read as GiB. Each standard size takes the smallest type whose vCPU and RAM put it in that size.
 */
export const LIGHTNING_SIZE_INSTANCE_TYPES: Readonly<Partial<Record<InstanceSizeClass, {
  readonly instanceType: string; readonly vcpus: number; readonly memoryMiB: number; readonly diskMiB?: number;
}>>> = Object.freeze({
  // cpu-1's default disk is listed only as "≈5 GB", so no exact diskMiB is declared.
  xs: Object.freeze({ instanceType: 'cpu-1', vcpus: 1, memoryMiB: 1024 }),
  md: Object.freeze({ instanceType: 'cpu-2', vcpus: 2, memoryMiB: 8192, diskMiB: 10240 }),
  lg: Object.freeze({ instanceType: 'cpu-4', vcpus: 4, memoryMiB: 16384, diskMiB: 40960 }),
  xl: Object.freeze({ instanceType: 'cpu-8', vcpus: 8, memoryMiB: 32768, diskMiB: 61440 }),
  '2xl': Object.freeze({ instanceType: 'cpu-16', vcpus: 16, memoryMiB: 65536, diskMiB: 81920 }),
});

const UNSUPPORTED_SIZE_REASONS: Partial<Record<InstanceSizeClass, string>> = {
  sm: 'Lightning has no 1-vCPU instance type with 2 GiB RAM: cpu-1 has 1 GB, and cpu-2 (2 vCPU / 8 GB) is the md size.',
  '3xl': 'Lightning\'s largest instance type is cpu-16 (16 vCPU / 64 GB); it has no 32-vCPU type.',
};

/** Minimal view of the `@lightningai/sdk` `FileStat` we rely on. */
interface LightningFileStat {
  fileType: string;
  size: number;
  mtime: Date;
  mode: string;
}

/** Minimal view of the `@lightningai/sdk` `SnapshotData` we rely on. */
interface LightningSnapshotData {
  id: string;
  /** `saving` | `ready` | `failed`; only `ready` snapshots are restorable. */
  status: string;
  sizeBytes: number;
  sourceSandboxId: string;
  sourceSandboxName: string;
  runtime: string;
  /** `true` for control-plane auto-snapshots; `false` for user snapshots. */
  auto: boolean;
  createdAt: Date;
  expiresAt: Date | null;
}

/** ComputeSDK-normalized snapshot returned by the snapshot method group. */
export interface LightningSnapshot {
  id: string;
  provider: 'lightning';
  createdAt: Date;
  metadata: {
    status: string;
    sizeBytes: number;
    sourceSandboxId: string;
    sourceSandboxName: string;
    runtime: string;
    auto: boolean;
    expiresAt: Date | null;
  };
}

/** Native Lightning sandbox instance surface we depend on. */
interface LightningNativeSandbox {
  readonly sandboxId: string;
  readonly name: string;
  readonly status: string;
  readonly ports: string[];
  /** Public HTTPS URLs for the sandbox's exposed ports, keyed by port number. */
  readonly portUrls: Record<string, string>;
  readonly instanceType: string;
  readonly runtime: string;
  readonly timeout: number;
  readonly createdAt: Date;
  /** Add time (ms) to the sandbox's maximum lifetime. */
  extendTimeout(timeout: number): Promise<void>;
  /** Re-read remote state into this object. */
  refresh(): Promise<void>;
  /** Return the public URL for one of the sandbox's exposed ports; throws if the port was not declared at create time. */
  getPortUrl(port: number | string): string;
  /** Capture a filesystem snapshot of this sandbox (waits for `ready` by default). */
  createSnapshot(params?: { excludes?: string[]; expiration?: number; wait?: boolean; waitTimeoutMs?: number }): Promise<LightningSnapshotData>;
  runCommand(opts: { cmd: string; args?: string[]; cwd?: string; env?: Record<string, string>; detached?: boolean }): Promise<{ output: string; exitCode: number | null }>;
  writeFile(params: { path: string; content: string }): Promise<void>;
  readFile(params: { path: string }): Promise<string | null>;
  delete(): Promise<void>;
  fs: {
    mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
    exists(path: string): Promise<boolean>;
    readdir(path: string): Promise<string[]>;
    stat(path: string): Promise<LightningFileStat>;
    rm(path: string, opts?: { recursive?: boolean }): Promise<void>;
  };
}

/** Static surface of the Lightning `Sandbox` class we depend on. */
interface LightningSandboxStatic {
  configure(config: { apiKey?: string; baseUrl?: string }): void;
  create(params: Record<string, unknown>): Promise<LightningNativeSandbox>;
  get(params: { sandboxId: string }): Promise<LightningNativeSandbox>;
  list(params?: { pageToken?: string; limit?: number }): Promise<{ sandboxes: LightningNativeSandbox[] }>;
  listSnapshots(params?: { name?: string; pageToken?: string; limit?: number; sortOrder?: 'asc' | 'desc' }): Promise<{ snapshots: LightningSnapshotData[] }>;
  getSnapshot(snapshotId: string): Promise<LightningSnapshotData>;
  deleteSnapshot(snapshotId: string): Promise<void>;
}

let _SandboxClass: LightningSandboxStatic | null = null;

/** Lazily load the ESM-only Lightning SDK (works under both ESM and CJS). */
async function loadSandbox(): Promise<LightningSandboxStatic> {
  if (!_SandboxClass) {
    const mod = await import('@lightningai/sdk');
    _SandboxClass = (mod as { Sandbox: unknown }).Sandbox as LightningSandboxStatic;
  }
  return _SandboxClass;
}

export interface LightningConfig {
  /** Lightning AI API key - falls back to LIGHTNING_SANDBOX_API_KEY, then LIGHTNING_API_KEY env vars. */
  apiKey?: string;
  /** Lightning Cloud base URL - falls back to LIGHTNING_CLOUD_URL, then production. */
  baseUrl?: string;
  /** Instance type for new sandboxes (e.g. "cpu-1", "cpu-2", ... "cpu-16"). Defaults to "cpu-1". */
  instanceType?: string;
  /** Curated runtime image for new sandboxes (e.g. "node24", "python313"). */
  runtime?: string;
  /** Whether new sandboxes persist filesystem state across stops via auto-snapshots. */
  persistent?: boolean;
  /** Request spot capacity for new sandboxes. */
  spot?: boolean;
  /** Ports to expose on new sandboxes when none are supplied per-create. */
  ports?: number[];
  /** Maximum sandbox lifetime in milliseconds before auto-stop. */
  timeout?: number;
}

/**
 * Resolve the API key from config or environment, throwing a helpful error if missing.
 * Env precedence matches the Lightning SDK: `LIGHTNING_SANDBOX_API_KEY` wins over `LIGHTNING_API_KEY`.
 */
function resolveApiKey(config: LightningConfig): string {
  const apiKey =
    config.apiKey ||
    (typeof process !== 'undefined' && (process.env?.LIGHTNING_SANDBOX_API_KEY || process.env?.LIGHTNING_API_KEY)) ||
    '';

  if (!apiKey) {
    throw new Error(
      'Missing Lightning AI API key. Provide `apiKey` in config or set the ' +
        'LIGHTNING_SANDBOX_API_KEY (or LIGHTNING_API_KEY) environment variable.\n' +
        'Generate a key from your Lightning AI account settings: https://lightning.ai/'
    );
  }

  return apiKey;
}

/**
 * Resolve the Cloud base URL from config or environment. Returns `undefined` when
 * neither is set, letting the SDK default to production (`https://lightning.ai`).
 */
function resolveBaseUrl(config: LightningConfig): string | undefined {
  return (
    config.baseUrl ||
    (typeof process !== 'undefined' ? process.env?.LIGHTNING_CLOUD_URL : undefined) ||
    undefined
  );
}

/**
 * The Lightning SDK keeps auth/base-url in process-global state
 * (`Sandbox.configure`) and reads it lazily on every HTTP request (including
 * the polling `get` calls issued inside `create`). A different API key must
 * serialize against in-flight calls — the gate admits same-config calls
 * concurrently; a different resolved config waits for the active calls to
 * drain, then installs itself once.
 */
const lightningGate = createConfigGate();

/** Install a config into the SDK's process-global state. `_SandboxClass` must be loaded. */
function installConfig(config: LightningConfig): void {
  _SandboxClass!.configure({ apiKey: resolveApiKey(config), baseUrl: resolveBaseUrl(config) });
}

/** Identity of a config for gating: resolved API key + base URL. Validates the key is present. */
function configKey(config: LightningConfig): string {
  return `${resolveApiKey(config)} ${resolveBaseUrl(config) ?? ''}`;
}

/** Run `fn` with `config` installed and held for the whole operation. */
async function withSandbox<T>(config: LightningConfig, fn: (Sandbox: LightningSandboxStatic) => Promise<T>): Promise<T> {
  await loadSandbox(); // ensure the SDK class is available for installConfig
  return lightningGate.withConfig(configKey(config), () => installConfig(config), () => fn(_SandboxClass!));
}

/** Stamps created/connected sandboxes so their instance ops re-enter the gate under their own config. */
const lightningStamp = createConfigStamp<LightningConfig>();

function stampConfig(sandbox: LightningNativeSandbox, config: LightningConfig): LightningNativeSandbox {
  return lightningStamp.stamp(sandbox, config);
}

/** Run an instance operation under the gate using the sandbox's stamped config. */
function withStamped<T>(sandbox: LightningNativeSandbox, fn: () => Promise<T>): Promise<T> {
  const config = lightningStamp.config(sandbox);
  if (config === undefined) {
    return lightningGate.withConfig('lightning.unconfigured', undefined, fn);
  }
  return withSandbox(config, () => fn());
}

/** Lightning's edge answers API calls from unsupported regions with an HTML "not available in your region" page (HTTP 403). */
function isRegionBlocked(message: string): boolean {
  return message.includes('403') && message.toLowerCase().includes('not available in your region');
}

/** Map a Lightning sandbox status string onto the ComputeSDK status enum. */
function mapStatus(status: string): InstanceInfo['status'] {
  const s = (status || '').toLowerCase();
  if (s.includes('fail') || s.includes('error')) return 'error';
  if (s.includes('stop') || s.includes('pause') || s.includes('terminat') || s.includes('delet')) return 'stopped';
  return 'running';
}

/** Normalize a Lightning `SnapshotData` onto the ComputeSDK snapshot shape. */
function toSnapshot(snap: LightningSnapshotData): LightningSnapshot {
  return {
    id: snap.id,
    provider: 'lightning',
    createdAt: snap.createdAt instanceof Date ? snap.createdAt : new Date(snap.createdAt ?? Date.now()),
    metadata: {
      status: snap.status,
      sizeBytes: snap.sizeBytes ?? 0,
      sourceSandboxId: snap.sourceSandboxId,
      sourceSandboxName: snap.sourceSandboxName,
      runtime: snap.runtime,
      auto: snap.auto ?? false,
      expiresAt: snap.expiresAt ?? null,
    },
  };
}

export const lightning = defineProvider<LightningNativeSandbox, LightningConfig>({
  name: 'lightning',
  sizes: (_config, profile, options) => {
    if (options?.instanceType !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Lightning instanceType');
    }
    const storageGb = options?.storageGb;
    if (storageGb !== undefined && (typeof storageGb !== 'number' || !Number.isSafeInteger(storageGb) || storageGb < 0)) {
      throw new InstanceSizeError('invalid', 'storageGb must be a non-negative integer number of GB');
    }
    const shape = LIGHTNING_SIZE_INSTANCE_TYPES[profile.sizeClass];
    if (!shape) {
      return { status: 'unsupported', reason: UNSUPPORTED_SIZE_REASONS[profile.sizeClass] ?? `Lightning has no instance type for ${profile.sizeClass}.` };
    }
    // A storageGb override replaces the instance type's default disk; 0 inherits it.
    const diskMiB = storageGb ? storageGb * 1024 : shape.diskMiB;
    return {
      status: 'supported',
      nativeOptions: { instanceType: shape.instanceType },
      resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, ...(diskMiB === undefined ? {} : { diskMiB }) },
    };
  },
  methods: {
    instances: {
      create: async (config: LightningConfig, options?: CreateInstanceOptions) => {
        const {
          timeout: optTimeout,
          envs: _envs,
          name,
          metadata: _metadata,
          templateId,
          snapshotId,
          sandboxId: _sandboxId,
          namespace: _namespace,
          directory: _directory,
          ports: optPorts,
          ...providerOptions
        } = options || {};

        // A per-create instanceType (including one from sizeClass) wins over the config default.
        const params: Record<string, unknown> = {
          ...providerOptions,
          instanceType: providerOptions.instanceType ?? config.instanceType ?? DEFAULT_INSTANCE_TYPE,
        };

        if (name) params.name = name;

        const ports = (optPorts && optPorts.length > 0) ? optPorts : config.ports;
        if (ports && ports.length > 0) params.ports = ports;

        const timeout = optTimeout ?? config.timeout;
        if (timeout) params.timeout = timeout;

        if (config.runtime) params.runtime = config.runtime;
        if (config.spot !== undefined) params.spot = config.spot;
        if (config.persistent !== undefined) params.persistent = config.persistent;

        const source = snapshotId || templateId;
        if (source) params.snapshotId = source;

        try {
          // The gate is held across the whole create (including the SDK's internal
          // polling), so every request uses this config's credentials.
          const sandbox = await withSandbox(config, (Sandbox) => Sandbox.create(params));
          stampConfig(sandbox, config);
          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (error instanceof Error) {
            if (isRegionBlocked(error.message)) {
              throw new Error(
                'Failed to create Lightning sandbox: Lightning AI rejected the request with HTTP 403 ' +
                  '"Lightning AI is not available in your region". The API is not reachable from this network/region.'
              );
            }
            if (error.message.includes('401') || error.message.toLowerCase().includes('unauthorized') || error.message.toLowerCase().includes('api key')) {
              throw new Error('Lightning AI authentication failed. Please check your LIGHTNING_API_KEY.');
            }
            if (error.message.toLowerCase().includes('quota') || error.message.toLowerCase().includes('limit')) {
              throw new Error('Lightning AI quota exceeded. Please check your usage at https://lightning.ai/');
            }
          }
          throw new Error(`Failed to create Lightning sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getById: async (config: LightningConfig, sandboxId: string) => {
        try {
          const sandbox = await withSandbox(config, (Sandbox) => Sandbox.get({ sandboxId }));
          stampConfig(sandbox, config);
          return { instance: sandbox, instanceId: sandboxId };
        } catch {
          return null;
        }
      },

      list: async (config: LightningConfig) => {
        try {
          const { sandboxes } = await withSandbox(config, (Sandbox) => Sandbox.list());
          return sandboxes.map((sandbox) => ({ instance: stampConfig(sandbox, config), instanceId: sandbox.sandboxId }));
        } catch {
          return [];
        }
      },

      destroy: async (config: LightningConfig, sandboxId: string) => {
        try {
          // get + delete run under a single held config so the delete request
          // can't pick up another instance's credentials.
          await withSandbox(config, async (Sandbox) => {
            const sandbox = await Sandbox.get({ sandboxId });
            await sandbox.delete();
          });
        } catch {
          /* Sandbox may already be deleted - ignore. */
        }
      },

      runCommand: async (sandbox: LightningNativeSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          let fullCommand = command;
          if (options?.background) fullCommand = `nohup ${fullCommand} > /dev/null 2>&1 &`;

          const hasEnv = options?.env && Object.keys(options.env).length > 0;
          const result = await withStamped(sandbox, () => sandbox.runCommand({
            cmd: 'sh',
            args: ['-c', fullCommand],
            cwd: options?.cwd,
            env: hasEnv ? options!.env : undefined,
          }));

          // Lightning exposes a single combined stdout/stderr stream via `output`.
          return {
            stdout: result.output ?? '',
            stderr: '',
            exitCode: result.exitCode ?? 0,
            durationMs: Date.now() - startTime,
          };
        } catch (error) {
          return {
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
            exitCode: 127,
            durationMs: Date.now() - startTime,
          };
        }
      },

      // No `lifetime`: the adapter sends no timeout unless asked and the SDK
      // states no default or total cap.
      // extendTimeout ADDS ms to the sandbox's timeout, which runs from
      // createdAt, so add only what reaches now + ms. A timeout of 0 means
      // none was set and nothing ends the sandbox, so it is left alone: adding
      // to it would give it a limit. When only createdAt is missing, add the
      // full ms: the sandbox then lives at least that long.
      extendLifetime: (sandbox: LightningNativeSandbox, ms: number) => withStamped(sandbox, async () => {
        await sandbox.refresh();
        if (!sandbox.timeout) return;
        const created = sandbox.createdAt instanceof Date ? sandbox.createdAt.getTime() : NaN;
        const deadline = created + (sandbox.timeout || NaN);
        const add = Math.ceil(Number.isFinite(deadline) ? Date.now() + ms - deadline : ms);
        if (add > 0) await sandbox.extendTimeout(add);
      }),

      getInfo: async (sandbox: LightningNativeSandbox): Promise<InstanceInfo> => ({
        id: sandbox.sandboxId,
        provider: 'lightning',
        status: mapStatus(sandbox.status),
        createdAt: sandbox.createdAt instanceof Date ? sandbox.createdAt : new Date(sandbox.createdAt ?? Date.now()),
        timeout: sandbox.timeout || 0,
        metadata: {
          name: sandbox.name,
          instanceType: sandbox.instanceType,
          runtime: sandbox.runtime,
          ports: sandbox.ports,
          portUrls: sandbox.portUrls,
        },
      }),

      getUrl: async (sandbox: LightningNativeSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        // Lightning returns a public HTTPS URL per port declared at create time
        // (e.g. https://8080-<sandbox-id>-s.cloudspaces.litng.ai). `getPortUrl`
        // throws a helpful error when the port was not exposed.
        const url = sandbox.getPortUrl(options.port);
        // Honor a caller-requested scheme (e.g. `wss` for websockets) while
        // keeping Lightning's proxy host; default to the SDK's https URL.
        return options.protocol ? url.replace(/^[a-z]+:\/\//i, `${options.protocol}://`) : url;
      },

      filesystem: {
        readFile: async (sandbox: LightningNativeSandbox, path: string): Promise<string> => {
          const content = await withStamped(sandbox, () => sandbox.readFile({ path }));
          if (content === null) throw new Error(`File not found: ${path}`);
          return content;
        },
        writeFile: async (sandbox: LightningNativeSandbox, path: string, content: string): Promise<void> => {
          await withStamped(sandbox, () => sandbox.writeFile({ path, content }));
        },
        mkdir: async (sandbox: LightningNativeSandbox, path: string): Promise<void> => {
          await withStamped(sandbox, () => sandbox.fs.mkdir(path, { recursive: true }));
        },
        readdir: async (sandbox: LightningNativeSandbox, path: string): Promise<FileEntry[]> => {
          // The whole listing (readdir + per-entry stat) runs under one held config.
          return withStamped(sandbox, async () => {
            const names = await sandbox.fs.readdir(path);
            const base = path.endsWith('/') ? path.slice(0, -1) : path;
            return Promise.all(
              names.map(async (name): Promise<FileEntry> => {
                try {
                  const stat = await sandbox.fs.stat(`${base}/${name}`);
                  return {
                    name,
                    type: stat.fileType.toLowerCase().includes('directory') ? 'directory' : 'file',
                    size: stat.size ?? 0,
                    modified: stat.mtime instanceof Date ? stat.mtime : new Date(stat.mtime ?? Date.now()),
                  };
                } catch {
                  return { name, type: 'file', size: 0, modified: new Date() };
                }
              })
            );
          });
        },
        exists: async (sandbox: LightningNativeSandbox, path: string): Promise<boolean> => {
          return withStamped(sandbox, () => sandbox.fs.exists(path));
        },
        remove: async (sandbox: LightningNativeSandbox, path: string): Promise<void> => {
          await withStamped(sandbox, () => sandbox.fs.rm(path, { recursive: true }));
        },
      },

      getInstance: (sandbox: LightningNativeSandbox): LightningNativeSandbox => sandbox,
    },

    snapshot: {
      // Capture a filesystem snapshot of an existing sandbox. Lightning snapshots
      // are unnamed, so `options.name`/`options.metadata` are accepted for API
      // parity but not persisted. Restore via `snapshotId` on sandbox create.
      create: async (config: LightningConfig, sandboxId: string, _options?: CreateSnapshotOptions): Promise<LightningSnapshot> => {
        try {
          // get + createSnapshot run under a single held config.
          const snapshot = await withSandbox(config, async (Sandbox) => {
            const sandbox = await Sandbox.get({ sandboxId });
            return sandbox.createSnapshot();
          });
          return toSnapshot(snapshot);
        } catch (error) {
          throw new Error(
            `Failed to create Lightning snapshot for sandbox '${sandboxId}': ${error instanceof Error ? error.message : String(error)}`
          );
        }
      },

      list: async (config: LightningConfig, options?: ListSnapshotsOptions): Promise<LightningSnapshot[]> => {
        try {
          const { snapshots } = await withSandbox(config, (Sandbox) => Sandbox.listSnapshots(options?.limit ? { limit: options.limit } : undefined));
          // Lightning's list API has no sandbox filter, so narrow client-side.
          const filtered = options?.sandboxId
            ? snapshots.filter((snap) => snap.sourceSandboxId === options.sandboxId)
            : snapshots;
          return filtered.map(toSnapshot);
        } catch {
          return [];
        }
      },

      delete: async (config: LightningConfig, snapshotId: string): Promise<void> => {
        try {
          await withSandbox(config, (Sandbox) => Sandbox.deleteSnapshot(snapshotId));
        } catch {
          /* Snapshot may already be deleted - ignore. */
        }
      },
    },
  },
});
