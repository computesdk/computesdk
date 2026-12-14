/**
 * Daytona v0 platform provider (`daytona-v0`), driven through the v0 client
 * that @daytona/sdk 2.x bundles (`new Daytona().v0`). Sandboxes live on
 * Daytona's v0 platform (app.daytona.io), separate from `daytona` (v2); the
 * same API key works on both.
 */

import { Daytona } from '@daytona/sdk';
import type { DaytonaV0Client } from '@daytona/sdk';
import type { Sandbox as DaytonaV0Sandbox } from '@daytona/sdk/v0';
import { resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, errorText } from '@computesdk/provider';
import { defineProvider, escapeShellArg, InstanceSizeError } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions, InstanceSizeClass,
} from '@computesdk/provider';

export interface DaytonaV0Config {
  /** Daytona API key - if not provided, will fallback to DAYTONA_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'python', 'node') */
  runtime?: string;
  /** Sandbox lifetime in milliseconds (v0 `ttlMinutes`, rounded up to whole minutes) */
  timeout?: number;
  /** Image booted for a `sizeClass` create without an `image`; defaults to `node:22` */
  sizeImage?: string;
}

// Daytona's 4 vCPU / 8 GB / 10 GB per sandbox (https://www.daytona.io/docs/en/sandboxes)
// is a new organization's starting limit, not a maximum, so every standard size
// is sent and an org held below it gets Daytona's error.

/** daytona.io/docs/en/sandboxes: a sandbox created without `resources.disk` gets 3 GiB. */
const DAYTONA_DEFAULT_DISK_GIB = 3;

/**
 * Disk (GiB) the ComputeSDK platform requests for each Daytona v0 size (20 GB is
 * the most v0 has accepted). xl and larger send no disk and get Daytona's default,
 * so a disk request never fails a create the org's CPU/RAM limits allow.
 */
const DAYTONA_V0_SIZE_DISK_GIB: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
  xs: 5,
  sm: 10,
  md: 20,
  lg: 20,
});

/** Stop/start can outlast the SDK's 60s default. */
const LIFECYCLE_TIMEOUT_S = 300;
/** Filesystem snapshots of a fresh default sandbox take ~5-8 minutes. */
const SNAPSHOT_TIMEOUT_S = 900;

type DaytonaV0Volume = Awaited<ReturnType<DaytonaV0Client['volume']['get']>>;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Matched by status/text, not `instanceof`: the root loads its own copy of the v0 module.
function isNotFound(err: unknown): boolean {
  return (err as { statusCode?: number }).statusCode === 404
    || (err as { status?: number }).status === 404
    || /not found|no such file/i.test(errorText(err));
}

function apiKeyOf(config: DaytonaV0Config): string {
  const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.DAYTONA_API_KEY) || '';
  if (!apiKey) {
    throw new Error(
      `Missing Daytona API key. Provide 'apiKey' in config or set DAYTONA_API_KEY environment variable. Get your API key from https://daytona.io/`
    );
  }
  return apiKey;
}

function client(config: DaytonaV0Config): DaytonaV0Client {
  return new Daytona({ apiKey: apiKeyOf(config) }).v0;
}

/**
 * Resolve a volume by id OR name — `volume.get()` looks up by name only,
 * so an id falls back to a list scan. Returns null when nothing matches.
 */
async function resolveVolume(d: DaytonaV0Client, idOrName: string): Promise<DaytonaV0Volume | null> {
  try {
    return await d.volume.get(idOrName);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const volumes = await d.volume.list();
  return (volumes ?? []).find((v) => v.id === idOrName) ?? null;
}

/** Every v0 snapshot across all pages, id'd by name (what `create` returns and v0 `create({ snapshot })` takes). */
async function listSnapshots(d: DaytonaV0Client) {
  const snapshots = [];
  for (let page = 1; ; page++) {
    const res = await d.snapshot.list({ page });
    for (const s of res.items ?? []) {
      snapshots.push({
        id: s.name, provider: 'daytona-v0', createdAt: new Date(s.createdAt), metadata: { name: s.name, uuid: s.id, state: s.state },
      });
    }
    if (page >= (res.totalPages ?? 1)) return snapshots;
  }
}

/** Poll until the volume is ready or errored; mounts and deletes reject the transitional states. */
async function waitVolumeReady(d: DaytonaV0Client, idOrName: string, deadlineMs = 60_000): Promise<DaytonaV0Volume | null> {
  const deadline = Date.now() + deadlineMs;
  let lastState: string | null = null;
  for (;;) {
    const volume = await resolveVolume(d, idOrName);
    if (volume && (volume.state === 'ready' || volume.state === 'error')) return volume;
    if (volume) lastState = volume.state;
    if (Date.now() >= deadline) {
      if (lastState === null) return null;
      throw new Error(`Daytona volume ${idOrName} stuck in state ${lastState}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

export const daytonaV0 = defineProvider<DaytonaV0Sandbox, DaytonaV0Config>({
  name: 'daytona-v0',
  // https://www.daytona.io/docs/en/regions: shared regions are `us` and `eu`.
  regions: {
    support: () => ({ placement: 'selectable', regions: { us: ['us'], eu: ['eu'] } }),
    nativeOptions: region => ({ target: region }),
  },
  sizes: (config, profile, options) => {
    const native = options as Record<string, unknown> | undefined;
    if (native?.disk !== undefined || native?.gpu !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona disk/gpu resources');
    }
    if (options?.templateId !== undefined || options?.snapshotId !== undefined || native?.snapshot !== undefined) {
      return {
        status: 'unsupported',
        reason: 'A Daytona snapshot fixes CPU, memory and disk; drop templateId/snapshotId/snapshot to boot the standard size from an image.',
      };
    }
    const memoryGiB = profile.memoryMiB / 1024;
    const disk = DAYTONA_V0_SIZE_DISK_GIB[profile.sizeClass];
    // v0 applies `resources` only to image-based creates; without an image it
    // boots the default snapshot at 1 vCPU / 1 GiB.
    return {
      status: 'supported',
      nativeOptions: {
        ...(native?.image === undefined && { image: config.sizeImage ?? 'node:22' }),
        resources: { cpu: profile.vcpus, memory: memoryGiB, ...(disk !== undefined && { disk }) },
      },
      resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: (disk ?? DAYTONA_DEFAULT_DISK_GIB) * 1024 },
    };
  },
  methods: {
    instances: {
      create: async (config: DaytonaV0Config, options?: CreateInstanceOptions) => {
        const d = client(config);
        const runtime = (options as any)?.runtime || config.runtime || 'node';
        const timeout = options?.timeout ?? config.timeout;

        try {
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
            // Handled by the instance factory, not v0 create params.
            signal: _signal,
            runtime: _runtime,
            ...providerOptions
          } = (options || {}) as CreateInstanceOptions & Record<string, any>;

          // `volumes` only counts as unified VolumeMount[] when every entry
          // carries `volume`; a provider-native volumes spec reaches the wire untouched.
          const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
          if (unifiedVolumes?.some((m: any) => m.readOnly === true)) {
            throw new Error('Daytona v0 cannot mount a volume read-only');
          }
          if (volumes !== undefined && !unifiedVolumes) (providerOptions as any).volumes = volumes;

          const createParams: Record<string, any> = {
            language: runtime === 'python' ? 'python' : 'javascript',
            ...providerOptions,
            ...(unifiedVolumes && {
              volumes: unifiedVolumes.map((m: any) => ({
                volumeId: resolveVolumeRef(m.volume).id ?? resolveVolumeRef(m.volume).name,
                mountPath: m.mountPath,
              })),
            }),
          };

          if (envs && Object.keys(envs).length > 0) createParams.envVars = envs;
          if (name) createParams.name = name;
          if (metadata && typeof metadata === 'object') {
            const labels: Record<string, string> = {};
            for (const [k, v] of Object.entries(metadata)) {
              labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
            }
            createParams.labels = labels;
          }

          const sourceId = templateId || snapshotId;
          if (sourceId) createParams.snapshot = sourceId;

          // Wall-clock lifetime: v0 destroys the sandbox when it elapses, whatever its state.
          if (timeout && createParams.ttlMinutes === undefined) {
            createParams.ttlMinutes = Math.max(1, Math.ceil(timeout / 60_000));
          }

          const session = await d.create(createParams as any);
          return { instance: session, instanceId: session.id };
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          if (status === 401 || status === 403) {
            throw new Error(`Daytona authentication failed. Please check your DAYTONA_API_KEY environment variable (${errorText(error)})`);
          }
          throw new Error(`Failed to create Daytona v0 sandbox: ${errorText(error)}`);
        }
      },

      getById: async (config: DaytonaV0Config, sandboxId: string) => {
        try {
          const session = await client(config).get(sandboxId);
          // A deleted sandbox stays readable as `destroying` until the API drops it.
          if (session.state === 'destroying' || session.state === 'destroyed') return null;
          return { instance: session, instanceId: sandboxId };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw new Error(`Failed to get Daytona v0 sandbox ${sandboxId}: ${errorText(error)}`);
        }
      },

      list: async (config: DaytonaV0Config) => {
        try {
          const sandboxes = [];
          for await (const session of client(config).list()) {
            if (session.state === 'destroying' || session.state === 'destroyed') continue;
            sandboxes.push({ instance: session, instanceId: session.id });
          }
          return sandboxes;
        } catch (error) {
          throw new Error(`Failed to list Daytona v0 sandboxes: ${errorText(error)}`);
        }
      },

      destroy: async (config: DaytonaV0Config, sandboxId: string) => {
        try {
          const sandbox = await client(config).get(sandboxId);
          await sandbox.delete();
        } catch (error) {
          if (isNotFound(error)) return;
          throw new Error(`Failed to destroy Daytona v0 sandbox ${sandboxId}: ${errorText(error)}`);
        }
      },

      runCommand: async (sandbox: DaytonaV0Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          let fullCommand = command;
          if (options?.background) fullCommand = `nohup sh -c ${shellQuote(command)} > /dev/null 2>&1 &`;

          // executeCommand returns one merged `result` — separate stderr by
          // redirecting it to a file and cat'ing it back behind a delimiter,
          // and capture the command's exit code in-band. The command runs in a
          // subshell on its own lines, so a trailing `&`, a heredoc terminator
          // or an `exit` still reach the trailer.
          const errFile = `/tmp/.computesdk-stderr-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          const delim = `__COMPUTESDK_STDERR_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
          const wrapped = `(\n${fullCommand}\n) 2>${escapeShellArg(errFile)}; __dy_ec=$?; echo "${delim}$__dy_ec"; cat ${escapeShellArg(errFile)} 2>/dev/null; rm -f ${escapeShellArg(errFile)}`;

          const env = options?.env && Object.keys(options.env).length > 0 ? options.env : undefined;
          const response = await sandbox.process.executeCommand(
            wrapped,
            options?.cwd,
            env,
            options?.timeout !== undefined ? Math.max(1, Math.ceil(options.timeout / 1000)) : undefined,
          );
          const merged = response.result || '';
          const delimIdx = merged.lastIndexOf(delim);
          let stdout = merged;
          let stderr = '';
          let exitCode = response.exitCode || 0;
          if (delimIdx !== -1) {
            stdout = merged.substring(0, delimIdx);
            const after = merged.substring(delimIdx + delim.length);
            const newlineIdx = after.indexOf('\n');
            exitCode = parseInt(newlineIdx === -1 ? after : after.substring(0, newlineIdx), 10) || 0;
            stderr = newlineIdx === -1 ? '' : after.substring(newlineIdx + 1);
          }
          return { stdout, stderr, exitCode, durationMs: Date.now() - startTime };
        } catch (error) {
          throw new Error(`Daytona command execution failed: ${errorText(error)}`);
        }
      },

      getInfo: async (sandbox: DaytonaV0Sandbox): Promise<InstanceInfo> => {
        const state = String(sandbox.state ?? '');
        return {
          id: sandbox.id,
          provider: 'daytona-v0',
          status: state === 'error' ? 'error' : ['stopped', 'archived', 'destroying', 'destroyed'].includes(state) ? 'stopped' : 'running',
          createdAt: new Date(),
          timeout: 300000,
          metadata: { daytonaSandboxId: sandbox.id, state }
        };
      },

      getUrl: async (sandbox: DaytonaV0Sandbox, options: { port: number; protocol?: string }): Promise<string> => {
        try {
          const previewInfo = await sandbox.getPreviewLink(options.port);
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

      // Native toolbox file API: bytes travel as multipart uploads/downloads.
      filesystem: {
        readFile: async (sandbox: DaytonaV0Sandbox, path: string): Promise<string> => {
          try {
            const data = await sandbox.fs.downloadFile(path);
            return Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? '');
          } catch (error) {
            throw new Error(`File not found or cannot be read: ${path} (${errorText(error)})`);
          }
        },
        writeFile: async (sandbox: DaytonaV0Sandbox, path: string, content: string): Promise<void> => {
          // A string source is read as a local path by the SDK — always pass bytes.
          await sandbox.fs.uploadFile(Buffer.from(content, 'utf8'), path);
        },
        mkdir: async (sandbox: DaytonaV0Sandbox, path: string): Promise<void> => {
          await sandbox.fs.createFolder(path, '755');
        },
        readdir: async (sandbox: DaytonaV0Sandbox, path: string): Promise<FileEntry[]> => {
          const files = await sandbox.fs.listFiles(path);
          return (files ?? []).map((f) => ({
            name: f.name,
            type: f.isDir ? 'directory' as const : 'file' as const,
            size: f.size || 0,
            modified: new Date(f.modTime || Date.now()),
          }));
        },
        exists: async (sandbox: DaytonaV0Sandbox, path: string): Promise<boolean> => {
          try {
            await sandbox.fs.getFileDetails(path);
            return true;
          } catch (error) {
            if (isNotFound(error)) return false;
            throw error;
          }
        },
        remove: async (sandbox: DaytonaV0Sandbox, path: string): Promise<void> => {
          try {
            await sandbox.fs.deleteFile(path, true);
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
      },

      getInstance: (sandbox: DaytonaV0Sandbox): DaytonaV0Sandbox => sandbox,

      // Container sandboxes reject the memory-preserving `pause()`, so pause
      // is a stop: the rootfs survives, running processes do not.
      pause: async (sandbox: DaytonaV0Sandbox): Promise<void> => {
        await sandbox.stop(LIFECYCLE_TIMEOUT_S);
      },
      resume: async (sandbox: DaytonaV0Sandbox): Promise<void> => {
        await sandbox.start(LIFECYCLE_TIMEOUT_S);
      },
      pauseCapabilities: { memory: false },

      // v0 sets no TTL and no auto-delete unless asked (SDK v0/Daytona.d.ts CreateSandboxBaseParams);
      // auto-stop only stops the sandbox.
      lifetime: { unbounded: true },
      // `setTtl` re-anchors the deadline from now in whole minutes; 0 would turn the TTL off.
      extendLifetime: async (sandbox: DaytonaV0Sandbox, ms: number): Promise<void> => {
        await sandbox.refreshData();
        if (!sandbox.autoDestroyAt) return;
        await sandbox.setTtl(Math.max(1, Math.ceil(ms / 60_000)));
      },
    },

    snapshot: {
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false },
      create: async (config: DaytonaV0Config, sandboxId: string, options?: { name?: string }) => {
        try {
          const name = options?.name || `snapshot-${Date.now()}`;
          // The runtime-FS capture lives on the Sandbox; `snapshot.create` registers an Image definition.
          const sandbox = await client(config).get(sandboxId);
          await sandbox.createSnapshot(name, SNAPSHOT_TIMEOUT_S);
          return { id: name, provider: 'daytona-v0', createdAt: new Date(), metadata: { name } };
        } catch (error) {
          throw new Error(`Failed to create Daytona v0 snapshot: ${errorText(error)}`);
        }
      },
      list: async (config: DaytonaV0Config) => {
        return listSnapshots(client(config));
      },
      delete: async (config: DaytonaV0Config, snapshotId: string) => {
        await client(config).snapshot.delete(snapshotId);
      }
    },

    template: {
      create: async (_config: DaytonaV0Config, _options: { name: string }) => {
        throw new Error('To create a template in Daytona v0, create a snapshot from a running sandbox using snapshot.create()');
      },
      list: async (config: DaytonaV0Config) => {
        return listSnapshots(client(config));
      },
      delete: async (config: DaytonaV0Config, templateId: string) => {
        await client(config).snapshot.delete(templateId);
      }
    },

    volume: {
      create: async (config: DaytonaV0Config, options) => {
        const d = client(config);
        const created = await d.volume.create(options.name);
        const volume = await waitVolumeReady(d, created.id);
        if (!volume || volume.state !== 'ready') {
          throw new Error(`Daytona volume ${options.name} is not mountable (state: ${volume?.state ?? 'unresolvable'})`);
        }
        return { id: volume.id, name: volume.name, native: volume };
      },
      get: async (config: DaytonaV0Config, idOrName: string) => {
        const volume = await resolveVolume(client(config), idOrName);
        return volume ? { id: volume.id, name: volume.name, native: volume } : null;
      },
      list: async (config: DaytonaV0Config) => {
        const volumes = await client(config).volume.list();
        return (volumes ?? []).map((v) => ({ id: v.id, name: v.name, native: v }));
      },
      delete: async (config: DaytonaV0Config, idOrName: string) => {
        const d = client(config);
        if (!(await resolveVolume(d, idOrName))) return;
        const volume = await waitVolumeReady(d, idOrName);
        if (volume) await withVolumeSettle(() => d.volume.delete(volume));
      },
    }
  }
});
