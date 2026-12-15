/**
 * Beam Provider - Factory-based Implementation
 *
 * Containerized sandbox environments using the Beam platform.
 * Beam provides sandboxes with process management, filesystem access,
 * and port exposure capabilities.
 */

import beamClient, { Sandbox, SandboxInstance, beamOpts, Image, Volume as BeamVolume } from '@beamcloud/beam-js';
import { defineProvider, escapeShellArg, InstanceSizeError, createConfigGate, createConfigStamp, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle } from '@computesdk/provider';
import type { InstanceSizeProfile, InstanceSizeSupport } from '@computesdk/provider';
import type {
  CommandResult,
  InstanceInfo,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
} from 'computesdk';

type RunCommandFn = (sandbox: SandboxInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

export interface BeamConfig {
  token?: string;
  workspaceId?: string;
  gatewayUrl?: string;
  timeout?: number;
}

interface BeamOptsSnapshot {
  token: string;
  workspaceId: string;
  gatewayUrl: string;
  timeout: number;
}

let configuredOpts: BeamOptsSnapshot | null = null;

function resolveBeamOpts(config: BeamConfig): BeamOptsSnapshot {
  return {
    token: config.token || (typeof process !== 'undefined' && process.env?.BEAM_TOKEN) || '',
    workspaceId: config.workspaceId || (typeof process !== 'undefined' && process.env?.BEAM_WORKSPACE_ID) || '',
    // beamOpts.gatewayUrl/timeout are not the fallbacks: an earlier
    // configuration's custom values must not carry into the next one.
    gatewayUrl: config.gatewayUrl || 'https://app.beam.cloud',
    timeout: config.timeout || 30000,
  };
}

function configureBeamOpts(config: BeamConfig): void {
  const next = resolveBeamOpts(config);
  beamOpts.token = next.token;
  beamOpts.workspaceId = next.workspaceId;
  beamOpts.gatewayUrl = next.gatewayUrl;
  beamOpts.timeout = next.timeout;

  // The singleton BeamClient caches its axios instance — Authorization header
  // baked from beamOpts on first request — so a different credential has to
  // drop that client or every later call keeps the previous token.
  if (configuredOpts === null ||
    next.token !== configuredOpts.token ||
    next.workspaceId !== configuredOpts.workspaceId ||
    next.gatewayUrl !== configuredOpts.gatewayUrl ||
    next.timeout !== configuredOpts.timeout) {
    (beamClient as unknown as { _client?: unknown })._client = undefined;
    configuredOpts = next;
  }
}

/**
 * beamOpts and the singleton BeamClient are process-global: a different
 * credential must serialize against in-flight calls, not interleave with
 * them. The gate admits same-config calls concurrently; a different resolved
 * config waits for the active calls to drain, then installs itself once.
 */
const beamGate = createConfigGate();

/** Stamps created/connected instances so their instance ops re-enter the gate under their own config. */
const beamStamp = createConfigStamp<BeamConfig>();

/** The keep-warm this adapter sends when create sets no timeout, in seconds. */
const DEFAULT_KEEP_WARM_SECONDS = 300;

/**
 * Sandboxes this process created with `keepWarmSeconds: -1`, which Beam never
 * times out. Beam's SDK can't read the keep-warm back: `Sandbox.connect`
 * returns only the container and stub ids. A sandbox reached through
 * `getById` (or after a restart) isn't in this set, so `extendLifetime` gives
 * it a keep-warm even if it was created to never time out. The adapter itself
 * never sends -1; only the native `keepWarmSeconds: -1` option does.
 */
const neverTimesOut = new WeakSet<SandboxInstance>();

function beamKey(config: BeamConfig): string {
  return JSON.stringify(resolveBeamOpts(config));
}

async function withBeamConfig<T>(config: BeamConfig, fn: () => Promise<T>): Promise<T> {
  return beamGate.withConfig(beamKey(config), () => configureBeamOpts(config), fn);
}

/**
 * Instance ops use the config the instance was created under. An instance
 * arriving without a stamp (constructed outside this adapter) joins whatever
 * epoch is active without installing a config — the same best-effort
 * semantics it always had.
 */
function withBeamInstance<T>(sandbox: SandboxInstance, fn: () => Promise<T>): Promise<T> {
  const config = beamStamp.config(sandbox);
  if (config === undefined) {
    const key = configuredOpts === null ? 'beam.unconfigured' : JSON.stringify(configuredOpts);
    return beamGate.withConfig(key, undefined, fn);
  }
  return withBeamConfig(config, fn);
}

/**
 * Beam's exec gateway starts commands with a bare environment that has no
 * HOME, which breaks `$HOME`, `~` and tools that keep state there (npm, git).
 * Fill it from the passwd entry of the running user when it is unset.
 */
const HOME_PRELUDE = `[ -n "$HOME" ] || HOME=$(awk -F: -v u="$(id -u 2>/dev/null)" '$3==u{print $6;exit}' /etc/passwd 2>/dev/null); export HOME="\${HOME:-/}"`;

function shellEscape(arg: string): string {
  if (arg === '') return "''";
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function stableStringify(value: unknown): string {
  if (typeof value === 'bigint') {
    return `${value.toString()}n`;
  }

  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? String(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',')}}`;
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function sandboxCacheKey(sandboxConfig: any): string {
  return stableStringify({
    ...sandboxConfig,
    image: sandboxConfig.image?.config || sandboxConfig.image,
    __beamAuth: {
      token: beamOpts.token ? hashString(beamOpts.token) : '',
      workspaceId: beamOpts.workspaceId || '',
      gatewayUrl: beamOpts.gatewayUrl || '',
    },
  });
}

const MAX_SANDBOX_CACHE_ENTRIES = 32;
const sandboxCache = new Map<string, Sandbox>();
const sandboxReadiness = new WeakMap<SandboxInstance, Promise<void>>();

function ensureSandboxReady(sandbox: SandboxInstance): Promise<void> {
  const pending = sandboxReadiness.get(sandbox);
  if (pending) return pending;

  const readiness = Sandbox.connect(sandbox.containerId)
    .then(() => undefined)
    .catch((error) => {
      sandboxReadiness.delete(sandbox);
      throw error;
    });
  sandboxReadiness.set(sandbox, readiness);
  return readiness;
}

function getCachedSandbox(cacheKey: string, sandboxConfig: any): Sandbox {
  const cachedSandbox = sandboxCache.get(cacheKey);
  if (cachedSandbox) {
    sandboxCache.delete(cacheKey);
    sandboxCache.set(cacheKey, cachedSandbox);
    return cachedSandbox;
  }

  const sandbox = new Sandbox(sandboxConfig);
  sandboxCache.set(cacheKey, sandbox);

  while (sandboxCache.size > MAX_SANDBOX_CACHE_ENTRIES) {
    const oldestKey = sandboxCache.keys().next().value;
    if (oldestKey === undefined) break;
    sandboxCache.delete(oldestKey);
  }

  return sandbox;
}

/**
 * The file upload/download routes carry the whole file base64-encoded in one
 * gateway message, which the gateway caps at 16 MiB. Larger files move in
 * parts below that cap and are joined or split inside the sandbox.
 */
const FILE_CHUNK_BYTES = 8 * 1024 * 1024;

async function execOrThrow(sandbox: SandboxInstance, script: string, what: string): Promise<void> {
  const proc = await sandbox.exec(['sh', '-c', script]);
  await proc.wait();
  if (proc.exitCode) {
    const stderr = await proc.stderr.read().catch(() => '');
    throw new Error(`${what} failed (exit ${proc.exitCode})${stderr ? `: ${stderr}` : ''}`);
  }
}

async function writeLargeText(sandbox: SandboxInstance, path: string, content: string): Promise<void> {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length <= FILE_CHUNK_BYTES) {
    await sandbox.fs.writeText(path, content);
    return;
  }
  const prefix = `${path}.computesdk-part-${Date.now().toString(36)}`;
  const parts: string[] = [];
  try {
    for (let offset = 0, i = 0; offset < bytes.length; offset += FILE_CHUNK_BYTES, i++) {
      const part = `${prefix}-${String(i).padStart(6, '0')}`;
      parts.push(part);
      await sandbox.fs.writeBytes(part, bytes.subarray(offset, offset + FILE_CHUNK_BYTES));
    }
    await execOrThrow(sandbox, `cat ${parts.map(shellEscape).join(' ')} > ${shellEscape(path)}`, 'joining file parts');
  } finally {
    if (parts.length) {
      await execOrThrow(sandbox, `rm -f ${parts.map(shellEscape).join(' ')}`, 'removing file parts').catch(() => {});
    }
  }
}

// Downloads above ~4 MiB come back as HTTP 429 from the gateway.
const READ_CHUNK_BYTES = 1024 * 1024;

async function retryThrottled<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 4 || !/status code 429/.test(error instanceof Error ? error.message : String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

async function readLargeText(sandbox: SandboxInstance, path: string, resolveLinks = true): Promise<string> {
  let info: Awaited<ReturnType<SandboxInstance['fs']['statFile']>>;
  try {
    return await sandbox.fs.readText(path);
  } catch (error) {
    // The download gateway rejects absolute symlink targets, even inside the
    // guest. Resolve there, then let the same gateway validate the target.
    if (resolveLinks && error instanceof Error && error.message.includes('path escapes from parent')) {
      const proc = await sandbox.exec(['readlink', '-f', '--', path]);
      await proc.wait();
      if (proc.exitCode === 0) {
        const resolved = (await proc.stdout.read()).replace(/\n$/, '');
        if (resolved.startsWith('/') && resolved !== path) {
          return readLargeText(sandbox, resolved, false);
        }
      }
      throw error;
    }
    // Oversized downloads fail at the gateway; anything else is a real error.
    try {
      info = await retryThrottled(() => sandbox.fs.statFile(path));
    } catch {
      throw error;
    }
    if (!(Number(info.size) > READ_CHUNK_BYTES)) throw error;
  }
  const prefix = `/tmp/computesdk-read-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-`;
  try {
    await execOrThrow(sandbox, `split -a 6 -d -b ${READ_CHUNK_BYTES} ${shellEscape(path)} ${shellEscape(prefix)}`, 'splitting file');
    const count = Math.ceil(Number(info.size) / READ_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const part = `${prefix}${String(i).padStart(6, '0')}`;
      chunks.push(await retryThrottled(() => sandbox.fs.readBytes(part)).catch((error) => {
        throw new Error(`reading part ${i + 1}/${count}: ${error instanceof Error ? error.message : String(error)}`);
      }));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await execOrThrow(sandbox, `rm -f ${shellEscape(prefix)}*`, 'removing file parts').catch(() => {});
  }
}

/** Beam's Shared CPU tier caps a workload at 8 vCPU / 16 GiB (docs.beam.cloud pricing-and-billing). */
const SHARED_TIER_MAX_VCPUS = 8;
const SHARED_TIER_MAX_MEMORY_MIB = 16384;

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

/**
 * Beam sandboxes take arbitrary `cpu` (cores; beam-js accepts 0.1–64) and
 * `memory` (MiB) on the default Performance tier, so each standard size maps
 * to its exact profile.
 */
function resolveBeamSize(_config: BeamConfig, profile: InstanceSizeProfile, options?: CreateInstanceOptions): InstanceSizeSupport {
  const native = (options ?? {}) as Record<string, unknown>;
  if (native.cpu !== undefined || native.memory !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Beam cpu/memory fields');
  }
  if (native.snapshotId || native.sandboxId) {
    return { status: 'unsupported', reason: 'A Beam snapshot restore or sandbox attach keeps the source resources; standard sizes apply to new sandboxes only.' };
  }
  if (isSet(native.gpu) || isSet(native.gpuCount) || isSet(native.pool)) {
    return { status: 'unknown', reason: 'Beam does not list CPU/RAM limits for GPU or compute-pool placement.' };
  }
  if (native.cpuTier === 'shared' && (profile.vcpus > SHARED_TIER_MAX_VCPUS || profile.memoryMiB > SHARED_TIER_MAX_MEMORY_MIB)) {
    return { status: 'unsupported', reason: `Beam's Shared CPU tier is limited to ${SHARED_TIER_MAX_VCPUS} vCPU / ${SHARED_TIER_MAX_MEMORY_MIB} MiB.` };
  }
  return { status: 'supported', nativeOptions: { cpu: profile.vcpus, memory: profile.memoryMiB } };
}

export const beam = defineProvider<SandboxInstance, BeamConfig>({
  name: 'beam',
  regions: {
    support: (_config, options) => options?.pool === undefined
      ? { placement: 'fixed', regions: { us: ['us'] } }
      : { placement: 'unknown', regions: {}, reason: 'A Beam compute pool has its own placement.' },
  },
  sizes: resolveBeamSize,
  methods: {
    instances: {
      create: async (config: BeamConfig, options?: CreateInstanceOptions) =>
        withBeamConfig(config, async () => {
        if (!beamOpts.token) {
          throw new Error(
            `Missing Beam token. Provide 'token' in config or set BEAM_TOKEN environment variable. Get your token from https://app.beam.cloud`
          );
        }

        if (!beamOpts.workspaceId) {
          throw new Error(
            `Missing Beam workspace ID. Provide 'workspaceId' in config or set BEAM_WORKSPACE_ID environment variable.`
          );
        }

        let cacheKey: string | undefined;

        try {
          const {
            timeout: optTimeout,
            envs,
            name,
            metadata: _metadata,
            templateId: _templateId,
            snapshotId,
            sandboxId: _sandboxId,
            namespace: _namespace,
            directory: _directory,
            volumes,
            ...providerOptions
          } = options || {};

          // `volumes` only counts as unified VolumeMount[] when every entry
          // carries `volume`; a provider-native volumes spec stays in
          // providerOptions and reaches the wire untouched.
          const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
          if (volumes !== undefined && !unifiedVolumes) (providerOptions as any).volumes = volumes;

          // A Beam snapshot is a memory + filesystem checkpoint; restoring it
          // boots a new sandbox from the checkpoint, not from an image.
          if (snapshotId) {
            const restored = await Sandbox.createFromSnapshot(snapshotId);
            sandboxReadiness.set(restored, Promise.resolve());
            return { instance: beamStamp.stamp(restored, config), instanceId: restored.containerId };
          }

          const optRuntime = (options as any)?.runtime as string | undefined;
          const runtime = optRuntime || 'node';
          const sandboxName = name || 'computesdk-sandbox';

          const sandboxConfig: any = {
            name: sandboxName,
            keepWarmSeconds: DEFAULT_KEEP_WARM_SECONDS,
            ...providerOptions,
          };

          const timeout = optTimeout ?? config.timeout;
          if (timeout) sandboxConfig.keepWarmSeconds = Math.ceil(timeout / 1000);

          if (runtime === 'node' && !sandboxConfig.image) {
            // Full image, not -slim: sandboxes are expected to run tooling
            // like git that the slim variant strips. dockerEnabled alone
            // cannot schedule a box — it must pair with a Docker-equipped
            // image, so the default gets beam-js's withDocker() build steps.
            sandboxConfig.image = sandboxConfig.dockerEnabled
              ? Image.fromRegistry('node:24').withDocker()
              : Image.fromRegistry('node:24');
          } else if (typeof sandboxConfig.image === 'string') {
            // Plain registry strings (e.g. from `image:` create options) must
            // be normalized to an Image — beam-js requires the object, a bare
            // string fails scheduling.
            sandboxConfig.image = Image.fromRegistry(sandboxConfig.image);
          }

          // Unified mounts → beam's native Volume objects (mountPath is baked
          // into the Volume, so the wire shape is Volume[] with no paths).
          if (unifiedVolumes) {
            sandboxConfig.volumes = unifiedVolumes.map((m: any) => {
              const ref = resolveVolumeRef(m.volume);
              // The mount path lives on the Volume itself, so a native handle
              // created for another path is rebound to this mount's path.
              const native = ref.native instanceof BeamVolume ? ref.native : undefined;
              if (native && native.mountPath === m.mountPath) return native;
              const volume = new BeamVolume(native?.name ?? ref.name ?? ref.id!, m.mountPath);
              if (native?.ready) {
                volume.ready = true;
                volume.volumeId = native.volumeId;
              }
              return volume;
            });
          }

          if (envs) {
            sandboxConfig.env = envs;
          }

          cacheKey = sandboxCacheKey(sandboxConfig);
          const sandbox = getCachedSandbox(cacheKey, sandboxConfig);
          const instance = await sandbox.create({ waitForReady: false });
          if (sandboxConfig.keepWarmSeconds === -1) neverTimesOut.add(instance);
          return { instance: beamStamp.stamp(instance, config), instanceId: instance.containerId };
        } catch (error) {
          if (cacheKey) sandboxCache.delete(cacheKey);
          if (error instanceof Error && (error.message.includes('unauthorized') || error.message.includes('401'))) {
            throw Object.assign(new Error(
              `Beam authentication failed. Please check your BEAM_TOKEN environment variable. Get your token from https://app.beam.cloud`
            ), { cause: error });
          }
          throw Object.assign(new Error(
            `Failed to create Beam sandbox: ${error instanceof Error ? error.message : String(error)}`
          ), { cause: error });
        }
        }),

      getById: async (config: BeamConfig, sandboxId: string) =>
        withBeamConfig(config, async () => {
          if (!beamOpts.token) return null;
          try {
            const instance = await Sandbox.connect(sandboxId);
            return { instance: beamStamp.stamp(instance, config), instanceId: instance.containerId };
          } catch { return null; }
        }),

      list: async (_config: BeamConfig) => [],

      destroy: async (config: BeamConfig, sandboxId: string) =>
        withBeamConfig(config, async () => {
          if (!beamOpts.token) return;
          try {
            await Sandbox.terminate(sandboxId);
          } catch { /* Sandbox might already be destroyed */ }
        }),

      runCommand: async (sandbox: SandboxInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
        withBeamInstance(sandbox, async () => {
        const startTime = Date.now();
        try {
          // export (not a VAR=x prefix) so env reaches every part of a
          // compound command; cwd likewise scopes the whole script.
          let fullCommand = command;
          const setup: string[] = [];
          for (const [k, v] of Object.entries(options?.env ?? {})) setup.push(`export ${k}="${escapeShellArg(String(v))}"`);
          if (options?.cwd) setup.push(`cd "${escapeShellArg(options.cwd)}" || exit 1`);
          if (setup.length) fullCommand = `${setup.join('; ')}\n${fullCommand}`;
          if (options?.background) fullCommand = `nohup sh -c ${shellEscape(fullCommand)} > /dev/null 2>&1 &`;
          fullCommand = `${HOME_PRELUDE}; ${fullCommand}`;

          // wait:true makes the gateway block until the command finishes, so a
          // client-side timeout must launch with wait:false to get the process
          // handle up front. The deadline clock covers the launch call too.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = options?.timeout !== undefined
            ? new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), options.timeout); })
            : undefined;
          let timedOut = false;
          let proc: Awaited<ReturnType<SandboxInstance['exec']>>;
          try {
            proc = await sandbox.exec(
              ['sh', '-c', fullCommand],
              { wait: options?.timeout === undefined } as Parameters<SandboxInstance['exec']>[1],
            );
            const outcome = deadline
              ? await Promise.race([proc.wait().then(() => 'done' as const), deadline])
              : (await proc.wait(), 'done' as const);
            if (outcome === 'timeout') {
              timedOut = true;
              await proc.kill().catch(() => {});
            }
          } finally {
            clearTimeout(timer);
          }
          sandboxReadiness.set(sandbox, Promise.resolve());
          const [stdoutStr, stderrStr] = await Promise.all([proc.stdout.read(), proc.stderr.read()]);
          const stderr = timedOut
            ? `Command timed out after ${options?.timeout}ms` + (stderrStr ? `\n${stderrStr}` : '')
            : stderrStr || '';
          return { stdout: stdoutStr || '', stderr, exitCode: timedOut ? 124 : (proc.exitCode || 0), durationMs: Date.now() - startTime };
        } catch (error) {
          return { stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: 127, durationMs: Date.now() - startTime };
        }
        }),

      getInfo: async (sandbox: SandboxInstance): Promise<InstanceInfo> => {
        let runtime = 'python';
        const runtimeHint = sandbox as SandboxInstance & { runtime?: unknown; image?: unknown; imageName?: unknown };
        if (typeof runtimeHint.runtime === 'string') {
          const lower = runtimeHint.runtime.toLowerCase();
          if (lower.includes('node')) runtime = 'node';
          else if (lower.includes('python')) runtime = 'python';
        } else if (typeof runtimeHint.image === 'string') {
          const imageStr = runtimeHint.image.toLowerCase();
          if (imageStr.includes('node')) runtime = 'node';
          else if (imageStr.includes('python')) runtime = 'python';
        } else if (typeof runtimeHint.imageName === 'string') {
          const imageNameStr = runtimeHint.imageName.toLowerCase();
          if (imageNameStr.includes('node')) runtime = 'node';
          else if (imageNameStr.includes('python')) runtime = 'python';
        }
        return {
          id: sandbox.containerId,
          provider: 'beam',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000,
          metadata: { containerId: sandbox.containerId, runtime },
        };
      },

      // Beam ends a sandbox when its keep-warm runs out; no total cap is published.
      lifetime: { defaultMs: DEFAULT_KEEP_WARM_SECONDS * 1000 },
      // `updateTtl(seconds)` sets "the number of seconds to keep the sandbox alive" (-1: never).
      extendLifetime: async (sandbox: SandboxInstance, ms: number) => {
        if (!Number.isFinite(ms) || ms <= 0) throw new Error('Beam lifetime extension must be a positive number of milliseconds');
        // One this process created to never time out has no deadline to move.
        // A reattached one can't be told apart (see `neverTimesOut`).
        if (neverTimesOut.has(sandbox)) return;
        await withBeamInstance(sandbox, () => sandbox.updateTtl(Math.ceil(ms / 1000)));
      },

      getUrl: async (sandbox: SandboxInstance, options: { port: number; protocol?: string }): Promise<string> =>
        withBeamInstance(sandbox, async () => {
          try {
            await ensureSandboxReady(sandbox);
            return await sandbox.exposePort(options.port);
          } catch (error) {
            throw new Error(`Failed to get Beam URL for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }),

      filesystem: {
        readFile: async (sandbox: SandboxInstance, path: string, _runCommand: RunCommandFn): Promise<string> =>
          withBeamInstance(sandbox, async () => {
            await ensureSandboxReady(sandbox);
            try {
              return await readLargeText(sandbox, path);
            } catch (error) {
              throw new Error(`Failed to read file ${path}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }),
        writeFile: async (sandbox: SandboxInstance, path: string, content: string, _runCommand: RunCommandFn): Promise<void> =>
          withBeamInstance(sandbox, async () => {
            await ensureSandboxReady(sandbox);
            try {
              await writeLargeText(sandbox, path, content);
            } catch (error) {
              throw new Error(`Failed to write file ${path}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }),
        mkdir: async (sandbox: SandboxInstance, path: string, runCommand: RunCommandFn): Promise<void> => {
          const result = await runCommand(sandbox, `mkdir -p ${shellEscape(path)}`);
          if (result.exitCode !== 0) throw new Error(`Failed to create directory ${path}: ${result.stderr}`);
        },
        readdir: async (sandbox: SandboxInstance, path: string, _runCommand: RunCommandFn): Promise<FileEntry[]> =>
          withBeamInstance(sandbox, async () => {
            await ensureSandboxReady(sandbox);
            const files = await sandbox.fs.listFiles(path);
            return files.map((file: any) => ({
            name: file.name,
            type: file.isDir ? 'directory' as const : 'file' as const,
            size: Number(file.size) || 0,
            modified: file.modTime ? new Date(file.modTime * 1000) : new Date(),
          }));
          }),
        exists: async (sandbox: SandboxInstance, path: string, runCommand: RunCommandFn): Promise<boolean> => {
          const result = await runCommand(sandbox, `test -f ${shellEscape(path)} || test -d ${shellEscape(path)}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: SandboxInstance, path: string, runCommand: RunCommandFn): Promise<void> => {
          const result = await runCommand(sandbox, `rm -rf ${shellEscape(path)}`);
          if (result.exitCode !== 0) throw new Error(`Failed to remove ${path}: ${result.stderr}`);
        },
      },

      getInstance: (sandbox: SandboxInstance): SandboxInstance => sandbox,
    },

    snapshot: {
      // snapshot-memory checkpoints memory and filesystem; the checkpoint id
      // restores through `create({ snapshotId })`. Verified live: running
      // processes, /tmp, /root, /etc and /opt survive, the source keeps
      // running, but the /mnt/code mount (the default cwd) is not kept.
      capabilities: { scope: 'rootfs', path: '/root', memory: true, destroysSource: false },
      create: async (config: BeamConfig, instanceId: string, options?: { name?: string; metadata?: Record<string, string> }) =>
        withBeamConfig(config, async () => {
          try {
            const instance = await Sandbox.connect(instanceId);
            const id = await instance.snapshot();
            return { id, provider: 'beam', instanceId, createdAt: new Date(), metadata: { ...options?.metadata, ...(options?.name ? { name: options.name } : {}) } };
          } catch (error) {
            throw new Error(`Failed to create Beam snapshot: ${error instanceof Error ? error.message : String(error)}`);
          }
        }),
      // beam-js exposes no checkpoint list or delete RPC.
      list: async (_config: BeamConfig) => [],
      delete: async (_config: BeamConfig, _snapshotId: string) => { /* no delete API */ },
    },

    volume: {
      // Volume identity is the NAME: every Beam storage operation
      // (getOrCreate, mount, delete) is name-keyed, so `Volume.id` carries
      // the name — the same normalization namespace applies to its tag.
      create: async (config: BeamConfig, options) =>
        withBeamConfig(config, async () => {
          const volume = new BeamVolume(options.name, options.mountPath ?? '/volume');
          await volume.getOrCreate();
          return { id: volume.name, name: volume.name, native: volume };
        }),
      get: async (config: BeamConfig, name: string) =>
        withBeamConfig(config, async () => {
          // beam-js has no get-by-name RPC; return a handle bound to the
          // caller's mountPath (defaults for read paths).
          const volume = new BeamVolume(name, '/volume');
          return { id: name, name, native: volume };
        }),
      delete: async (config: BeamConfig, idOrName: string) =>
        withBeamConfig(config, () =>
          withVolumeSettle(async () => {
            // beam-js wraps no volume delete RPC, but the hosted gateway
            // serves the transcoded DeleteVolume route — POST
            // /api/v1/gateway/volumes/{name}/delete (verified live: 401
            // auth-gated where unknown paths 404 and wrong methods 501).
            const response = await beamClient.request({
              method: 'POST',
              url: `/api/v1/gateway/volumes/${encodeURIComponent(idOrName)}/delete`,
            });
            if (response.data?.ok === false) {
              throw new Error(response.data.errMsg ?? response.data.err_msg ?? response.data.errorMsg ?? response.data.error_msg ?? response.data.error ?? 'Beam volume delete failed');
            }
          })),
    },
  },
});

export type { SandboxInstance as BeamSandboxInstance } from '@beamcloud/beam-js';
