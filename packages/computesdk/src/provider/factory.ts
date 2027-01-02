/**
 * Provider Factory - Creates providers from method definitions
 * 
 * Eliminates boilerplate by auto-generating Provider/Sandbox classes
 * from simple method definitions with automatic feature detection.
 */

// Import all types from local types
import type {
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
  InstanceFileSystem,
  Provider,
  ProviderInstanceManager,
  ProviderTemplateManager,
  ProviderSnapshotManager,
  ProviderVolumeManager,
  ProviderInstance,
  InstanceInfo,
  CommandResult,
  CreateSnapshotOptions,
  ListSnapshotsOptions,
  CreateTemplateOptions,
  ListTemplatesOptions,
  StartProcessOptions,
  ProcessStatus,
  ProcessHandle,
  InstanceEgressInfo,
  Volume,
  SnapshotCapabilities,
  PauseCapabilities,
  LifetimeCapabilities,
  DeclaredLifetime,
  DeclaredCommandLimit,
  DockerCapabilities,
  CreateVolumeOptions,
  ListVolumesOptions,
  ProcessRuntimeOptions,
  ProcessTier,
} from './types/index.js';
import { ShellProcessRuntime } from './shell-process.js';
import {
  daemonSeedScriptCommand,
  parseSeedInvocationOutput,
  type SeedCommandInput,
  type SeedCommandResult,
  type SeedInput,
  type SeedInvocationResult,
} from 'daemond';
import { readInstanceEgress, setupInstanceEgress } from './egress.js';
import { withVolumeSettle } from './utils.js';
import { ShellFileSystem } from './shell-filesystem';
import { PowerShellFileSystem } from './powershell-filesystem';
import { InstanceSizeError, hasInstanceSizeRequest, validateInstanceSizeOptions, type InstanceSizeManager, type InstanceSizeMetadata } from '../sizes';
import { applyInstanceSizePatch, createInstanceSizeManager, type InstanceSizeResolver } from './sizes.js';
import { getRegionRequest, resolveRegionRequest, type RegionManager, type RegionPlacement } from '../regions';
import { resolveLifetimeOptions, validateExtendMs } from '../lifetime';
import { applyRegionPatch, createRegionManager, type RegionResolver } from './regions.js';
import { InstanceGpuError, getGpuRequest, type InstanceGpuManager, type InstanceGpuMetadata } from '../gpus';
import { applyGpuPatch, createInstanceGpuManager, type InstanceGpuResolver } from './gpus.js';
import { InstanceOsError, getInstanceOs, type InstanceOsManager } from '../os';
import { applyOsPatch, createOsManager, type InstanceOsResolver } from './os.js';
import type { SandboxGroupOptions, SandboxGroupView, SandboxPlan } from '../router/types.js';

type DaemonStreamState = {
  token: string;
  rawSseUrl: string;
};

const DEFAULT_DAEMON_SSE_PORT = 38989;

/**
 * Each daemon `wait` request blocks at most this long, so a long-running
 * process never has to outlive a provider's own command timeout — the wait
 * loop simply re-issues the request.
 */
const DAEMON_WAIT_CHUNK_MS = 30_000;

function createDaemonRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

/**
 * Parses a seed-launcher invocation, turning a failed or empty launcher run
 * into a `daemond:`-prefixed capability error — e.g. a sandbox that lacks a JS
 * runtime and could not bootstrap one exits 127 with the reason on stderr —
 * instead of the opaque "expected JSON output". Callers can match on the
 * `daemond:` prefix to degrade to plain `runCommand`.
 */
function parseDaemonSeedResult(result: CommandResult, phase: string): SeedInvocationResult {
  const stdout = (result.stdout ?? '').trim();
  const stderrTail = (result.stderr ?? '').trim().slice(-400);
  if (!stdout) {
    throw new Error(
      `daemond: ${phase} produced no JSON output (exit code ${result.exitCode ?? 'unknown'})` +
        (stderrTail ? `: ${stderrTail}` : '')
    );
  }
  try {
    return parseSeedInvocationOutput(result.stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `daemond: ${phase} failed: ${detail}` +
        (stderrTail ? ` (stderr: ${stderrTail})` : '')
    );
  }
}

function emitMissingOutput(
  emitted: string,
  finalOutput: string,
  emit: (data: string) => void
): void {
  if (!finalOutput) return;
  if (!emitted) {
    emit(finalOutput);
    return;
  }
  if (finalOutput.startsWith(emitted)) {
    const missing = finalOutput.slice(emitted.length);
    if (missing) emit(missing);
    return;
  }
  if (finalOutput.includes(emitted)) {
    return;
  }
  if (emitted.includes(finalOutput)) {
    return;
  }
  if (!emitted.includes(finalOutput)) {
    emit(finalOutput);
  }
}

/**
 * Emits the incremental output between two status snapshots using the
 * daemon's byte counters: `totalBytes` is the number of bytes ever appended
 * to the stream (before truncation), so the undelivered tail is the last
 * `totalBytes - seen.bytes` bytes of the current buffer — correct even when
 * the buffer was truncated or is identical to the previous snapshot.
 */
export function emitProcessDiff(
  seen: { bytes: number },
  buffer: string,
  totalBytes: number | undefined,
  emit?: (chunk: string) => void
): void {
  if (totalBytes === undefined || totalBytes <= seen.bytes) return;
  const newBytes = totalBytes - seen.bytes;
  seen.bytes = totalBytes;
  if (newBytes <= 0 || !emit) return;
  const buf = Buffer.from(buffer, 'utf8');
  emit(buf.subarray(Math.max(0, buf.length - newBytes)).toString('utf8'));
}

function parseSseDataLines(raw: string): string[] {
  const chunks = raw.split(/\n\n+/);
  const out: string[] = [];
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    for (const line of lines) {
      if (line.startsWith('data:')) {
        out.push(line.slice(5).trim());
      }
    }
  }
  return out;
}

function pickString(source: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function pickNullableNumber(source: Record<string, unknown> | undefined, keys: string[]): number | null | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number') return value;
    if (value === null) return null;
  }
  return undefined;
}

function normalizeDaemonStreamEvent(payload: unknown): {
  type?: string;
  requestId?: string;
  jobId?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  signal?: string | null;
} {
  if (!payload || typeof payload !== 'object') return {};
  const record = payload as Record<string, unknown>;
  const data = (record.data && typeof record.data === 'object')
    ? (record.data as Record<string, unknown>)
    : undefined;
  const type = pickString(record, ['type', 'event']);
  const requestId = pickString(record, ['requestId']) ?? pickString(data, ['requestId']);
  const jobId = pickString(record, ['jobId']) ?? pickString(data, ['jobId']);
  const stdout = pickString(record, ['stdout', 'output', 'chunk']) ?? pickString(data, ['stdout', 'output', 'chunk']);
  const stderr = pickString(record, ['stderr']) ?? pickString(data, ['stderr']);
  const exitCode = pickNullableNumber(record, ['exitCode']) ?? pickNullableNumber(data, ['exitCode']);
  const signal = pickString(record, ['signal']) ?? pickString(data, ['signal']);
  return { type, requestId, jobId, stdout, stderr, exitCode, signal };
}

async function streamDaemonEvents(
  sseUrl: string,
  filter: { requestId?: { current?: string }; jobId?: string },
  callbacks: {
    onStdout?: (data: string) => void;
    onStderr?: (data: string) => void;
    onExit?: (exitCode: number | null, signal: string | null) => void;
    /** Called once the stream is open and verified (2xx with a body). */
    onOpen?: () => void;
    /** Called for every event matching the filter, before type handling. */
    onEvent?: (event: ReturnType<typeof normalizeDaemonStreamEvent>) => void;
    markStdout: (chunk?: string) => void;
    markStderr: (chunk?: string) => void;
  },
  signal: AbortSignal
): Promise<void> {
  const response = await fetch(sseUrl, { signal });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to open daemon event stream: ${response.status}`);
  }
  callbacks.onOpen?.();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';

    for (const frame of frames) {
      const dataLines = parseSseDataLines(frame);
      for (const dataLine of dataLines) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataLine);
        } catch {
          continue;
        }
        const event = normalizeDaemonStreamEvent(parsed);
        if (filter.requestId?.current && event.requestId !== filter.requestId.current) {
          continue;
        }
        if (filter.jobId && event.jobId !== filter.jobId) {
          continue;
        }
        callbacks.onEvent?.(event);
        if (event.type === 'command.exit') {
          callbacks.onExit?.(event.exitCode ?? null, event.signal ?? null);
          return;
        }
        if ((event.type === 'command.stdout' || !event.type) && event.stdout && callbacks.onStdout) {
          callbacks.markStdout(event.stdout);
          callbacks.onStdout(event.stdout);
        }
        const stderrChunk = event.stderr ?? (event.type === 'command.stderr' ? event.stdout : undefined);
        if ((event.type === 'command.stderr' || !event.type) && stderrChunk && callbacks.onStderr) {
          callbacks.markStderr(stderrChunk);
          callbacks.onStderr(stderrChunk);
        }
      }
    }
  }
}

/**
 * Result shape returned by instance lifecycle methods.
 *
 * Canonical shape is `{ instance, instanceId }`; the legacy
 * `{ sandbox, sandboxId }` shape is still accepted for backwards
 * compatibility — the factory normalizes both.
 */
export type InstanceLifecycleResult<TInstance> =
  | { instance: TInstance; instanceId: string }
  | { sandbox: TInstance; sandboxId: string };

function normalizeInstanceResult<TInstance>(
  result: InstanceLifecycleResult<TInstance>
): { instance: TInstance; instanceId: string } {
  if ('instance' in result) {
    return { instance: result.instance, instanceId: result.instanceId };
  }
  return { instance: result.sandbox, instanceId: result.sandboxId };
}

/**
 * Flat instance method implementations - all operations in one place
 */
export interface InstanceMethods<TInstance = any, TConfig = any> {
  // Collection operations (map to compute.instances.*)
  create: (config: TConfig, options?: CreateInstanceOptions) => Promise<InstanceLifecycleResult<TInstance>>;
  getById: (config: TConfig, instanceId: string) => Promise<InstanceLifecycleResult<TInstance> | null>;
  list: (config: TConfig) => Promise<InstanceLifecycleResult<TInstance>[]>;
  destroy: (config: TConfig, instanceId: string) => Promise<void>;
  /**
   * Optional dry run of `create`: runs the provider's create checks with the
   * same options and reports where it would place, creating nothing. Only
   * the ComputeSDK platform router implements it.
   */
  plan?: (config: TConfig, options?: CreateInstanceOptions) => Promise<SandboxPlan>;
  /**
   * Optional: create `count` instances together and return once they are
   * ready (or the group gives up). Only the ComputeSDK platform router
   * implements it (`POST /api/v1/sandboxes/groups`).
   */
  createGroup?: (config: TConfig, options: CreateInstanceOptions & SandboxGroupOptions) => Promise<{
    group: SandboxGroupView;
    instances: InstanceLifecycleResult<TInstance>[];
  }>;
  /** Releases a group: every instance it started is destroyed. */
  releaseGroup?: (config: TConfig, groupId: string) => Promise<SandboxGroupView>;

  // Instance operations
  runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

  /**
   * The language `runCommand` speaks on this instance. Omitted: `'posix'` (a
   * POSIX `sh`). A Windows instance whose commands are Windows PowerShell
   * scripts answers `'powershell'`: its filesystem fallback is then
   * `PowerShellFileSystem`, and the POSIX-only tiers (the shell process tier
   * and daemond) refuse before sending it a `sh` script.
   */
  shell?: (instance: TInstance) => 'posix' | 'powershell';

  /**
   * Optional native streaming implementation, used instead of the daemond SSE
   * bridge when the caller passes `onStdout`/`onStderr`.
   *
   * The bridge reaches the daemon over an HTTP port inside the sandbox, so it
   * only works where that port is routable from the caller. A provider whose
   * own API streams a process's output — Tensorlake's `followStdout`, for
   * instance — should stream through it rather than expose a port, and this is
   * where that implementation goes. Callbacks must fire while the command runs;
   * a provider that can only deliver output at exit should leave this unset.
   */
  streamCommand?: (instance: TInstance, command: string, options: RunCommandOptions) => Promise<CommandResult>;

  /**
   * Optional native background-process implementation, used for
   * `instance.startProcess` instead of the shell process tier. Same contract
   * as the framework's handle: stdin writes (when `options.stdin`), status
   * snapshots with all output so far, callbacks, wait and kill. Leave unset
   * unless the provider's API runs detached processes with live output.
   */
  startProcess?: (instance: TInstance, command: string, options: StartProcessOptions) => Promise<ProcessHandle>;
  getInfo: (instance: TInstance) => Promise<InstanceInfo>;
  getUrl: (instance: TInstance, options: { port: number; protocol?: string; public?: boolean; label?: string; newToken?: boolean }) => Promise<string>;
  /**
   * Set when `getUrl` handles `newToken: true` (gives a token port a new
   * token). Without it, `instance.getUrl({ newToken: true })` throws instead of
   * returning a URL whose old token still works.
   */
  replacesUrlTokens?: boolean;

  /**
   * Optional runtime volume attach. Providers that support attaching a volume
   * to a live instance (novita, miosa, tenki, createos) implement these; the
   * instance then exposes `attachVolume`/`detachVolume`. Create-time mounts
   * don't need them — they map `CreateInstanceOptions.volumes` inside
   * `create` instead.
   */
  attachVolume?: (instance: TInstance, volume: string | Volume, mountPath: string) => Promise<void>;
  detachVolume?: (instance: TInstance, volume: string | Volume, mountPath?: string) => Promise<void>;

  /**
   * Optional native pause/resume, exposed as `instance.pause()`/`resume()`.
   * Implement both or neither. `resume` may return a fresh native handle,
   * which replaces the old one. Declare what survives in `pauseCapabilities`.
   */
  pause?: (instance: TInstance) => Promise<void>;
  resume?: (instance: TInstance) => Promise<TInstance | void>;
  pauseCapabilities?: PauseCapabilities;

  /**
   * The configured running interval: `maxMs`, `unbounded`, or `unknown`.
   * `extendable` is derived
   * from `extendLifetime`. An undeclared or unknown limit never qualifies for
   * `minLifetimeMs`.
   */
  lifetime?: DeclaredLifetime;
  /** How long one foreground command can run (`maxMs`, `unbounded`, `unknown`); a declaration only. */
  commandLimit?: DeclaredCommandLimit;
  /**
   * Set when overlapping `runCommand` calls on one instance run at the same
   * time: each call is its own exec on the provider, so a second starts while
   * the first is still running and neither fails for it. Leave unset when the
   * provider runs one command at a time or rejects an overlapping call, and
   * until two overlapping commands have been seen to run together: unset tells
   * callers to run commands one after another. A declaration only, exposed as
   * `provider.sandbox.concurrentCommands`.
   */
  concurrentCommands?: true;
  /**
   * Set when create's `image` boots any public OCI image reference
   * (`node:24-bookworm`, `ghcr.io/org/app:tag`, a digest pin) as the
   * instance's root filesystem, not only an image or template registered with
   * the provider first. A declaration only, exposed as
   * `provider.sandbox.ociImages`.
   */
  ociImages?: true;
  /**
   * Set when the provider itself supplies a running Docker daemon: a create
   * with `docker.createOptions` boots an instance whose daemon runs
   * containers, with nothing to install. A VM that merely allows installing
   * dockerd declares nothing. A declaration only, exposed as
   * `provider.sandbox.docker`.
   */
  docker?: DockerCapabilities;
  /**
   * Optional native lifetime extension, exposed as `instance.extendLifetime(ms)`.
   * Moves the instance's current deadline `ms` later (passed to the provider as
   * is); never shortens it, and leaves an instance without a deadline as it is.
   * Requires `getExpiresAt`.
   */
  extendLifetime?: (instance: TInstance, ms: number) => Promise<void>;
  /**
   * The instance's current deadline, read fresh from the vendor: `null` when it
   * has none. Exposed as `instance.getExpiresAt()`; required with
   * `extendLifetime`, so a caller can compute how far to extend.
   */
  getExpiresAt?: (instance: TInstance) => Promise<Date | null>;

  // Optional provider-specific typed getInstance method
  getInstance?: (instance: TInstance) => TInstance;

  /**
   * Optional: whether an egress router was ever requested for this instance,
   * for providers that record it (the platform's `sandbox.egress`). `false`
   * lets `getById` skip probing the instance for the router's pointer file;
   * `undefined`, or no method, means unknown, so it probes.
   */
  egressRequested?: (instance: TInstance) => boolean | undefined;

  // Optional filesystem methods
  filesystem?: {
    readFile: (instance: TInstance, path: string, runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>) => Promise<string>;
    writeFile: (instance: TInstance, path: string, content: string, runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>) => Promise<void>;
    mkdir: (instance: TInstance, path: string, runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>) => Promise<void>;
    readdir: (instance: TInstance, path: string, runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>) => Promise<FileEntry[]>;
    exists: (instance: TInstance, path: string, runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>) => Promise<boolean>;
    remove: (instance: TInstance, path: string, runCommand: (instance: TInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>) => Promise<void>;
  };
}

/** @deprecated Use {@link InstanceMethods} instead. */
export type SandboxMethods<TInstance = any, TConfig = any> = InstanceMethods<TInstance, TConfig>;

/**
 * Template method implementations
 */
export interface TemplateMethods<TTemplate = any, TConfig = any, TCreateOptions extends CreateTemplateOptions = CreateTemplateOptions> {
  create: (config: TConfig, options: TCreateOptions) => Promise<TTemplate>;
  list: (config: TConfig, options?: ListTemplatesOptions) => Promise<TTemplate[]>;
  delete: (config: TConfig, templateId: string) => Promise<void>;
}

/**
 * Snapshot method implementations  
 */
export interface SnapshotMethods<TSnapshot = any, TConfig = any> {
  create: (config: TConfig, instanceId: string, options?: CreateSnapshotOptions) => Promise<TSnapshot>;
  list: (config: TConfig, options?: ListSnapshotsOptions) => Promise<TSnapshot[]>;
  delete: (config: TConfig, snapshotId: string) => Promise<void>;
  /**
   * What snapshots keep and what the source needs; see {@link SnapshotCapabilities}.
   * Declare it only when `create({ snapshotId })` restores one into a new instance.
   */
  capabilities?: SnapshotCapabilities;
  /** For `readiness: 'eventual'` providers: resolve once the snapshot can be restored. */
  waitUntilReady?: (config: TConfig, snapshotId: string, options?: { timeoutMs?: number }) => Promise<void>;
}

/**
 * Volume method implementations — providers with an independent, mountable
 * persistent-volume primitive. Mounting itself happens in `create`
 * (`CreateInstanceOptions.volumes`) or via `InstanceMethods.attachVolume`.
 */
export interface VolumeMethods<TVolume extends Volume = Volume, TConfig = any> {
  create: (config: TConfig, options: CreateVolumeOptions) => Promise<TVolume>;
  get: (config: TConfig, volumeIdOrName: string) => Promise<TVolume | null>;
  list?: (config: TConfig, options?: ListVolumesOptions) => Promise<TVolume[]>;
  delete: (config: TConfig, volumeIdOrName: string) => Promise<void>;
}

/**
 * Provider configuration for defineProvider()
 */
export interface ProviderConfig<TInstance = any, TConfig = any, TTemplate = any, TSnapshot = any, TVolume extends Volume = Volume> {
  name: string;
  /** Pure local standard-size capability and native request resolution. */
  sizes?: InstanceSizeResolver<TConfig>;
  /** Pure local standard-region placement and native request resolution. */
  regions?: RegionResolver<TConfig>;
  /** Pure local GPU declarations and native request resolution. */
  gpus?: InstanceGpuResolver<TConfig>;
  /** Which operating systems the adapter boots, and the native options that boot each. Omitted: Linux only. */
  os?: InstanceOsResolver<TConfig>;
  methods: {
    /** Instance lifecycle methods (canonical key). */
    instances?: InstanceMethods<TInstance, TConfig>;
    /** @deprecated Use `instances`. Still honored as a fallback. */
    sandbox?: InstanceMethods<TInstance, TConfig>;
    template?: TemplateMethods<TTemplate, TConfig>;
    snapshot?: SnapshotMethods<TSnapshot, TConfig>;
    volume?: VolumeMethods<TVolume, TConfig>;
  };
}

/**
 * Auto-generated filesystem implementation that wraps provider methods
 */
class SupportedFileSystem<TInstance> implements InstanceFileSystem {
  constructor(
    private instance: TInstance,
    private methods: NonNullable<InstanceMethods<TInstance>['filesystem']>,
    private allMethods: InstanceMethods<TInstance>
  ) {}

  async readFile(path: string): Promise<string> {
    return this.methods.readFile(this.instance, path, this.allMethods.runCommand);
  }

  async writeFile(path: string, content: string): Promise<void> {
    return this.methods.writeFile(this.instance, path, content, this.allMethods.runCommand);
  }

  async mkdir(path: string): Promise<void> {
    return this.methods.mkdir(this.instance, path, this.allMethods.runCommand);
  }

  async readdir(path: string): Promise<FileEntry[]> {
    return this.methods.readdir(this.instance, path, this.allMethods.runCommand);
  }

  async exists(path: string): Promise<boolean> {
    return this.methods.exists(this.instance, path, this.allMethods.runCommand);
  }

  async remove(path: string): Promise<void> {
    return this.methods.remove(this.instance, path, this.allMethods.runCommand);
  }
}





/**
 * Generated instance class - implements the ProviderInstance interface
 */
class GeneratedInstance<TInstance = any> implements ProviderInstance<TInstance> {
  readonly instanceId: string;
  /** @deprecated Use `instanceId`. Always identical to it. */
  readonly sandboxId: string;
  readonly provider: string;
  readonly filesystem: InstanceFileSystem;
  /** Set at create when `CreateInstanceOptions.egress` was passed. */
  egress?: InstanceEgressInfo;
  sizing?: InstanceSizeMetadata;
  /** Set at create when `CreateInstanceOptions.regionClass` was resolved locally. */
  regionPlacement?: RegionPlacement;
  /** Set at create when `CreateInstanceOptions.gpuClass` was resolved. */
  gpuPlacement?: InstanceGpuMetadata;
  /** Present only when the provider implements runtime attach. */
  readonly attachVolume?: (volume: string | Volume, mountPath: string) => Promise<void>;
  /** Present only when the provider implements runtime detach. */
  readonly detachVolume?: (volume: string | Volume, mountPath?: string) => Promise<void>;
  /** Present only when the provider implements native pause/resume. */
  readonly pause?: () => Promise<void>;
  readonly resume?: () => Promise<void>;
  /** Present only when the provider implements lifetime extension. */
  readonly extendLifetime?: (ms: number) => Promise<void>;
  /** Present whenever `extendLifetime` is. */
  readonly getExpiresAt?: () => Promise<Date | null>;
  private daemonStreamState?: DaemonStreamState;
  /** Which runtime serves streaming `runCommand` and `startProcess`. */
  readonly processRuntime: { streaming: ProcessTier; processes: ProcessTier };
  /** The shell process tier, built on the provider's plain `runCommand`. */
  private readonly shell: ShellProcessRuntime;
  /** `runCommand` runs Windows PowerShell here (`InstanceMethods.shell`), not a POSIX `sh`. */
  private get powershell(): boolean {
    return this.methods.shell?.(this.instance) === 'powershell';
  }
  /** The POSIX-only tiers (shell process tier, daemond) can't drive a PowerShell instance. */
  private requirePosix(what: string): void {
    if (this.powershell) {
      throw new Error(`${what} needs a POSIX shell, and ${this.provider} instance ${this.instanceId} runs Windows PowerShell; use runCommand without streaming callbacks or background processes.`);
    }
  }
  constructor(
    private instance: TInstance,
    instanceId: string,
    providerName: string,
    private methods: InstanceMethods<TInstance>,
    private config: any,
    private destroyMethod: (config: any, instanceId: string) => Promise<void>,
    private providerInstance: Provider,
    private runtimeMode: 'shell' | 'daemond' = 'shell'
  ) {
    this.instanceId = instanceId;
    const fallback: ProcessTier = runtimeMode === 'daemond' ? 'daemond' : 'shell';
    this.processRuntime = {
      streaming: methods.streamCommand ? 'native' : fallback,
      processes: methods.startProcess ? 'native' : fallback,
    };
    this.shell = new ShellProcessRuntime((command, options) => this.methods.runCommand(this.instance, command, options));
    this.sandboxId = instanceId;
    this.provider = providerName;

    // Auto-detect filesystem support
    if (methods.filesystem) {
      this.filesystem = new SupportedFileSystem(instance, methods.filesystem, methods);
    } else if (this.powershell) {
      this.filesystem = new PowerShellFileSystem((command, options) => this.methods.runCommand(this.instance, command, options));
    } else {
      this.filesystem = new ShellFileSystem((command, options) => this.methods.runCommand(this.instance, command, options));
    }

    // Runtime attach/detach are only exposed when the provider implements
    // them — `typeof instance.attachVolume === 'function'` is the
    // capability signal callers check.
    if (methods.attachVolume) {
      const attach = methods.attachVolume.bind(methods);
      // Settle-wrap: a re-attach raced against the previous sandbox's async
      // unmount gets "still attached" until the control plane catches up.
      // Providers' attach-consistency windows run ~120s in the wild, so the
      // deadline runs longer than the 120s delete settle.
      this.attachVolume = (volume, mountPath) =>
        withVolumeSettle(() => attach(this.instance, volume, mountPath), { deadlineMs: 180_000 });
    }
    if (methods.detachVolume) {
      const detach = methods.detachVolume.bind(methods);
      this.detachVolume = (volume, mountPath) => detach(this.instance, volume, mountPath);
    }
    if (methods.pause && methods.resume) {
      const pause = methods.pause.bind(methods);
      const resume = methods.resume.bind(methods);
      this.pause = () => pause(this.instance);
      this.resume = async () => {
        const next = await resume(this.instance);
        if (next) this.instance = next;
      };
    }
    if (methods.extendLifetime) {
      const extend = methods.extendLifetime.bind(methods);
      this.extendLifetime = async (ms) => {
        await extend(this.instance, validateExtendMs(ms));
      };
    }
    if (methods.getExpiresAt) {
      const expiresAt = methods.getExpiresAt.bind(methods);
      this.getExpiresAt = () => expiresAt(this.instance);
    }
  }

  getInstance(): TInstance {
    // Use provider-specific typed getInstance if available
    if (this.methods.getInstance) {
      return this.methods.getInstance(this.instance);
    }
    // Fallback to returning the instance directly
    return this.instance;
  }

  private async resolveDaemonSseUrl(
    rawUrl: string,
    expectedToken: string
  ): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Invalid daemon SSE URL returned by command invocation.');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported daemon SSE URL protocol: ${parsed.protocol}`);
    }

    const urlToken = parsed.searchParams.get('token');
    if (!urlToken || urlToken !== expectedToken) {
      throw new Error('Daemon SSE URL token mismatch.');
    }

    const parsedPort = parsed.port ? Number(parsed.port) : NaN;
    if (!Number.isFinite(parsedPort) || parsedPort <= 0) {
      throw new Error('Daemon SSE URL must include a valid port.');
    }

    const providerBaseUrl = await this.methods.getUrl(this.instance, { port: parsedPort });
    const providerUrl = new URL(providerBaseUrl);

    parsed = new URL(providerUrl.toString());
    parsed.pathname = '/events';
    parsed.search = `?token=${encodeURIComponent(expectedToken)}`;
    parsed.hash = '';

    return parsed.toString();
  }

  async runCommand(
    command: string,
    options?: RunCommandOptions
  ): Promise<CommandResult> {
    if (options?.onStdout || options?.onStderr) {
      if (options.background) {
        throw new Error('runCommand with streaming callbacks does not support background mode.');
      }

      // A provider that streams over its own API needs neither the daemon nor a
      // routable port for it, so it is asked first.
      if (this.methods.streamCommand) {
        return await this.methods.streamCommand(this.instance, command, options);
      }

      this.requirePosix('Streaming runCommand');
      if (this.runtimeMode !== 'daemond') {
        return await this.shell.runCommand(command, options);
      }

      const forwardedOptions: RunCommandOptions = { ...options };
      delete forwardedOptions.onStdout;
      delete forwardedOptions.onStderr;

      await this.ensureDaemon(options, forwardedOptions);

      const daemonPayload: SeedCommandInput = {
        command: 'sh',
        args: ['-lc', command],
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeout,
        requestId: createDaemonRequestId(),
      };

      const daemonCommand = daemonSeedScriptCommand(
        { ssePort: DEFAULT_DAEMON_SSE_PORT },
        daemonPayload
      );

      const requestIdFilter: { current?: string } = { current: daemonPayload.requestId };
      let streamStdout = '';
      let streamStderr = '';

      const streamController = new AbortController();
      let streamPromise: Promise<void> | undefined;
      let streamFinalized = false;
      const finalizeStream = async () => {
        if (streamFinalized) return;
        streamFinalized = true;
        streamController.abort();
        if (streamPromise) {
          await streamPromise;
        }
      };

      if ((options.onStdout || options.onStderr) && this.daemonStreamState?.rawSseUrl) {
        streamPromise = this.resolveDaemonSseUrl(
          this.daemonStreamState.rawSseUrl,
          this.daemonStreamState.token
        )
          .then((sseUrl) => streamDaemonEvents(
            sseUrl,
            { requestId: requestIdFilter },
            {
              onStdout: options.onStdout,
              onStderr: options.onStderr,
              markStdout: (chunk?: string) => {
                if (chunk) streamStdout += chunk;
              },
              markStderr: (chunk?: string) => {
                if (chunk) streamStderr += chunk;
              },
            },
            streamController.signal
          ))
          .then(() => undefined)
          .catch(() => undefined);
      }
      try {
        const daemonResult = await this.methods.runCommand(this.instance, daemonCommand, forwardedOptions);
        const invocation = parseDaemonSeedResult(daemonResult, 'daemon command');
        this.daemonStreamState = {
          token: invocation.token,
          rawSseUrl: invocation.daemon.sseUrl,
        };

        await finalizeStream();

        if (options.onStdout) {
          emitMissingOutput(streamStdout, invocation.command.stdout, options.onStdout);
        }
        if (options.onStderr) {
          emitMissingOutput(streamStderr, invocation.command.stderr, options.onStderr);
        }

        return {
          stdout: invocation.command.stdout,
          stderr: invocation.command.stderr,
          exitCode: invocation.command.exitCode ?? -1,
          durationMs: daemonResult.durationMs,
        };
      } finally {
        await finalizeStream();
      }
    }

    // Pass command and options directly to provider - no preprocessing
    // Provider is responsible for handling cwd, env, background, etc.
    return await this.methods.runCommand(this.instance, command, options);
  }

  /**
   * Boots (or reuses) the in-sandbox daemon so daemon jobs can be addressed.
   * `options` carries the caller's cwd/env/timeout for the bootstrap probe;
   * `forwardedOptions` is passed to the provider's own runCommand.
   */
  private async ensureDaemon(
    options: { cwd?: string; env?: Record<string, string>; timeout?: number },
    forwardedOptions: RunCommandOptions
  ): Promise<DaemonStreamState> {
    this.requirePosix('daemond');
    if (!this.daemonStreamState) {
      const bootstrapPayload: SeedCommandInput = {
        command: 'sh',
        args: ['-lc', 'true'],
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeout,
        requestId: createDaemonRequestId(),
      };
      const bootstrapCommand = daemonSeedScriptCommand(
        { ssePort: DEFAULT_DAEMON_SSE_PORT },
        bootstrapPayload
      );
      const bootstrapResult = await this.methods.runCommand(this.instance, bootstrapCommand, forwardedOptions);
      const bootstrapInvocation = parseDaemonSeedResult(bootstrapResult, 'daemon bootstrap');
      this.daemonStreamState = {
        token: bootstrapInvocation.token,
        rawSseUrl: bootstrapInvocation.daemon.sseUrl,
      };
    }
    return this.daemonStreamState;
  }

  /**
   * Runs a single daemon job-control request (exec/stdin/closeStdin/status/
   * wait/kill) through the provider's runCommand and parses the result.
   */
  private async daemonJobRequest(
    payload: SeedInput,
    phase: string,
    opts?: {
      argvEncoding?: 'quoted' | 'base64';
      timeout?: number;
      cwd?: string;
      env?: Record<string, string>;
    }
  ): Promise<{ invocation: SeedInvocationResult; result: CommandResult }> {
    const command = daemonSeedScriptCommand(
      { ssePort: DEFAULT_DAEMON_SSE_PORT },
      payload,
      opts?.argvEncoding ? { argvEncoding: opts.argvEncoding } : undefined
    );
    const runOptions: RunCommandOptions = {};
    if (opts?.cwd) runOptions.cwd = opts.cwd;
    if (opts?.env) runOptions.env = opts.env;
    if (opts?.timeout) runOptions.timeout = opts.timeout;
    const result = await this.methods.runCommand(this.instance, command, runOptions);
    const invocation = parseDaemonSeedResult(result, phase);
    this.daemonStreamState = {
      token: invocation.token,
      rawSseUrl: invocation.daemon.sseUrl,
    };
    return { invocation, result };
  }

  /**
   * Order of preference: the provider's native `startProcess`, then the shell
   * process tier over plain `runCommand`, or daemond when the provider was
   * configured with `processRuntime: 'daemond'`.
   */
  async startProcess(
    command: string,
    options: StartProcessOptions = {}
  ): Promise<ProcessHandle> {
    if (this.methods.startProcess) {
      const handle = await this.methods.startProcess(this.instance, command, options);
      return handle.runtime ? handle : Object.assign(handle, { runtime: 'native' as const });
    }
    this.requirePosix('startProcess');
    if (this.runtimeMode === 'daemond') return await this.startDaemondProcess(command, options);
    return await this.shell.startProcess(command, options);
  }

  async attachProcess(jobId: string, options: StartProcessOptions = {}): Promise<ProcessHandle> {
    this.requirePosix('attachProcess');
    return this.shell.attachProcess(jobId, options);
  }

  /**
   * Starts a process on daemond regardless of the configured runtime. The
   * egress router uses it: its shim is a Node program, and daemond's bootstrap
   * is what puts Node on images that lack it.
   */
  async startDaemondProcess(
    command: string,
    options: StartProcessOptions = {}
  ): Promise<ProcessHandle> {
    const forwardedOptions: RunCommandOptions = {};
    if (options.cwd) forwardedOptions.cwd = options.cwd;
    if (options.env) forwardedOptions.env = options.env;

    await this.ensureDaemon(options, forwardedOptions);

    const { invocation } = await this.daemonJobRequest(
      {
        command: 'sh',
        args: ['-lc', command],
        cwd: options.cwd,
        env: options.env,
        detach: true,
        stdin: options.stdin === true,
        requestId: createDaemonRequestId(),
      } satisfies SeedCommandInput,
      'daemon start',
      { cwd: options.cwd, env: options.env }
    );

    const jobId = invocation.command.jobId;
    if (!jobId) {
      throw new Error('daemond: process did not start');
    }
    const pid = invocation.command.pid ?? null;

    let exitFired = false;
    const fireExit = (exitCode: number | null, signal: string | null): void => {
      if (exitFired) return;
      exitFired = true;
      options.onExit?.({ exitCode, signal });
    };

    const toStatus = (snapshot: typeof invocation.command): ProcessStatus => ({
      status: snapshot.status === 'exited' ? 'exited' : 'running',
      exitCode: snapshot.exitCode ?? null,
      signal: snapshot.signal ?? null,
      stdout: snapshot.stdout ?? '',
      stderr: snapshot.stderr ?? '',
      truncated: snapshot.truncated,
    });

    const getRawStatus = async (): Promise<typeof invocation.command> => {
      const { invocation: statusInvocation } = await this.daemonJobRequest(
        { status: jobId },
        'process status',
        { cwd: options.cwd, env: options.env }
      );
      return statusInvocation.command;
    };

    const watcher =
      options.onStdout || options.onStderr || options.onExit
        ? this.watchProcessOutput(jobId, options, getRawStatus, fireExit)
        : undefined;

    const self = this;
    return {
      pid,
      jobId,
      runtime: 'daemond' as const,
      async write(data: string | Uint8Array): Promise<void> {
        const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
        await self.daemonJobRequest(
          { stdin: jobId, data: bytes.toString('base64'), encoding: 'base64' },
          'stdin write',
          { argvEncoding: 'base64', cwd: options.cwd, env: options.env }
        );
      },
      async closeStdin(): Promise<void> {
        await self.daemonJobRequest(
          { closeStdin: jobId },
          'stdin close',
          { cwd: options.cwd, env: options.env }
        );
      },
      status: async (): Promise<ProcessStatus> => toStatus(await getRawStatus()),
      async wait(waitOptions?: { timeout?: number }): Promise<CommandResult & { signal: string | null }> {
        const startedAt = Date.now();
        const deadline =
          waitOptions?.timeout !== undefined ? startedAt + waitOptions.timeout : undefined;
        // Chunk the daemon wait so a long-running process never outlives a
        // provider's own command timeout — each request blocks at most
        // DAEMON_WAIT_CHUNK_MS and the loop re-issues it.
        while (true) {
          const remaining = deadline !== undefined ? deadline - Date.now() : DAEMON_WAIT_CHUNK_MS;
          if (remaining <= 0) {
            throw new Error(`daemond: process ${jobId} did not exit within ${waitOptions?.timeout}ms`);
          }
          const chunk = Math.min(remaining, DAEMON_WAIT_CHUNK_MS);
          const { invocation: waitInvocation } = await self.daemonJobRequest(
            { wait: jobId, timeoutMs: chunk },
            'process wait',
            {
              cwd: options.cwd,
              env: options.env,
              timeout: chunk + 5000,
            }
          );
          const snapshot = waitInvocation.command;
          if (snapshot.status === 'running') {
            continue;
          }
          // Flush any output the watcher hasn't delivered yet, then exit.
          watcher?.finish(snapshot);
          fireExit(snapshot.exitCode ?? null, snapshot.signal ?? null);
          return {
            stdout: snapshot.stdout ?? '',
            stderr: snapshot.stderr ?? '',
            exitCode: snapshot.exitCode ?? -1,
            durationMs: Date.now() - startedAt,
            signal: snapshot.signal ?? null,
          };
        }
      },
      async kill(signal: string = 'SIGTERM'): Promise<void> {
        await self.daemonJobRequest(
          { kill: jobId, signal },
          'process kill',
          { cwd: options.cwd, env: options.env }
        );
      },
    };
  }

  /**
   * Delivers a started process's output to its callbacks. The daemon's
   * buffered `status` snapshot is the single source of truth — the SSE stream,
   * when the port is routable, only wakes the shared refresh. Fires `onExit`
   * exactly once via the shared `fireExit`.
   */
  private watchProcessOutput(
    jobId: string,
    options: StartProcessOptions,
    getStatus: () => Promise<SeedCommandResult>,
    fireExit: (exitCode: number | null, signal: string | null) => void
  ): { finish: (snapshot: SeedCommandResult) => void } {
    const seenStdout = { bytes: 0 };
    const seenStderr = { bytes: 0 };
    let stopped = false;
    let inFlight = false;
    let dirty = false;
    let polling = false;
    let failures = 0;
    const streamController = new AbortController();

    // Exactly one status request at a time: a refresh triggered while one is
    // still running (provider runCommand can take seconds) just marks dirty
    // and re-runs after it finishes, so diffs are never emitted out of order.
    const refresh = async (): Promise<void> => {
      if (stopped) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      try {
        const status = await getStatus();
        // A finish() may have landed while this refresh was in flight — its
        // snapshot is authoritative and already flushed, so emit nothing.
        if (stopped) return;
        failures = 0;
        emitProcessDiff(seenStdout, status.stdout ?? '', status.stdoutBytes, options.onStdout);
        emitProcessDiff(seenStderr, status.stderr ?? '', status.stderrBytes, options.onStderr);
        if (status.status === 'exited') {
          stopped = true;
          streamController.abort();
          fireExit(status.exitCode ?? null, status.signal ?? null);
        }
      } catch {
        // The daemon (or the job) may be gone; give up after a few misses.
        failures += 1;
        if (failures >= 3) {
          stopped = true;
          streamController.abort();
        }
      } finally {
        inFlight = false;
        if (dirty) {
          dirty = false;
          void refresh();
        }
      }
    };

    const sleep = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        (timer as unknown as { unref?: () => void }).unref?.();
      });

    // Sequential poll loop — never two status calls in flight.
    const startPolling = (): void => {
      if (polling || stopped) return;
      polling = true;
      const interval = options.pollIntervalMs ?? 500;
      void (async () => {
        while (!stopped) {
          await refresh();
          if (!stopped) await sleep(interval);
        }
      })();
    };

    /**
     * Delivers whatever the watcher hasn't emitted yet from the final
     * (exited) snapshot, then stops the watcher — call before `fireExit`
     * so callbacks see all output before `onExit`.
     */
    const finish = (snapshot: SeedCommandResult): void => {
      if (stopped) return;
      stopped = true;
      streamController.abort();
      emitProcessDiff(seenStdout, snapshot.stdout ?? '', snapshot.stdoutBytes, options.onStdout);
      emitProcessDiff(seenStderr, snapshot.stderr ?? '', snapshot.stderrBytes, options.onStderr);
    };

    const state = this.daemonStreamState;
    if (!state?.rawSseUrl) {
      startPolling();
      return { finish };
    }

    // SSE is best-effort: any failure (or a connect that hangs — an unroutable
    // port can hang instead of failing) falls back to polling. Once polling
    // starts, SSE events never trigger refreshes again.
    let opened = false;
    const openTimer = setTimeout(() => {
      if (!opened) streamController.abort();
    }, 5000);
    (openTimer as unknown as { unref?: () => void }).unref?.();

    const streamPromise = this.resolveDaemonSseUrl(state.rawSseUrl, state.token).then((sseUrl) =>
      streamDaemonEvents(
        sseUrl,
        { jobId },
        {
          onOpen: () => {
            opened = true;
            // Flush whatever the job printed before the stream connected.
            void refresh();
          },
          onEvent: (event) => {
            if (polling) return;
            if (
              event.type === 'command.stdout' ||
              event.type === 'command.stderr' ||
              event.type === 'command.exit'
            ) {
              void refresh();
            }
          },
          markStdout: () => {},
          markStderr: () => {},
        },
        streamController.signal
      )
    );

    streamPromise.then(
      () => {
        clearTimeout(openTimer);
        // The stream ended or errored while the job may still run — poll.
        if (!stopped) startPolling();
      },
      () => {
        clearTimeout(openTimer);
        if (!stopped) startPolling();
      }
    );

    return { finish };
  }

  async getInfo(): Promise<InstanceInfo> {
    return await this.methods.getInfo(this.instance);
  }

  async getUrl(options: { port: number; protocol?: string; public?: boolean; label?: string; newToken?: boolean }): Promise<string> {
    if (options.newToken && !this.methods.replacesUrlTokens) {
      throw new Error(`Provider '${this.provider}' can't replace a port URL's token`);
    }
    return await this.methods.getUrl(this.instance, options);
  }

  getProvider(): Provider<TInstance> {
    return this.providerInstance;
  }

  async destroy(): Promise<void> {
    // Destroy via the provider's destroy method using our sandboxId
    await this.destroyMethod(this.config, this.instanceId);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeAbortError();
  }
}

function makeAbortError(): Error {
  const error = new Error('The operation was aborted.');
  (error as any).name = 'AbortError';
  return error;
}

function abortPromise(signal?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    signal?.addEventListener('abort', () => reject(makeAbortError()), { once: true });
  });
}

/**
 * Auto-generated Instance Manager implementation
 */
class GeneratedInstanceManager<TInstance, TConfig> implements ProviderInstanceManager<TInstance> {
  readonly pause?: PauseCapabilities;
  readonly lifetime?: LifetimeCapabilities;
  readonly commandLimit?: DeclaredCommandLimit;
  readonly concurrentCommands?: true;
  readonly ociImages?: true;
  readonly docker?: DockerCapabilities;
  readonly plan?: (options?: CreateInstanceOptions) => Promise<SandboxPlan>;
  readonly createGroup?: (options: CreateInstanceOptions & SandboxGroupOptions) => Promise<{ group: SandboxGroupView; instances: ProviderInstance<TInstance>[] }>;
  readonly releaseGroup?: (groupId: string) => Promise<SandboxGroupView>;
  constructor(
    private config: TConfig,
    private providerName: string,
    private methods: InstanceMethods<TInstance, TConfig>,
    private providerInstance: Provider & { readonly sizes: InstanceSizeManager; readonly regions: RegionManager; readonly gpus: InstanceGpuManager; readonly os: InstanceOsManager },
    private runtimeMode: 'shell' | 'daemond' = 'shell'
  ) {
    if (methods.pause && methods.resume) {
      this.pause = methods.pauseCapabilities ?? { memory: false };
    }
    if (methods.lifetime?.unbounded && methods.lifetime.maxMs !== undefined) {
      throw new Error(`${providerName}: lifetime declares both maxMs and unbounded; a provider has a limit or it doesn't`);
    }
    if (methods.extendLifetime && !methods.getExpiresAt) {
      throw new Error(`${providerName}: extendLifetime needs getExpiresAt, so callers can tell how far to extend`);
    }
    if (methods.lifetime?.routed && (methods.lifetime.maxMs !== undefined || methods.lifetime.unbounded)) {
      throw new Error(`${providerName}: a routed lifetime declares no maxMs or unbounded of its own`);
    }
    if (methods.commandLimit) {
      const kinds = ['maxMs', 'unbounded', 'routed', 'unknown'].filter((k) => (methods.commandLimit as Record<string, unknown>)[k] !== undefined);
      if (kinds.length !== 1) throw new Error(`${providerName}: commandLimit declares exactly one of maxMs / unbounded / routed / unknown`);
      this.commandLimit = methods.commandLimit;
    }
    if (methods.lifetime || methods.extendLifetime) {
      this.lifetime = { ...(methods.lifetime as Omit<LifetimeCapabilities, 'extendable'> | undefined), extendable: !!methods.extendLifetime };
    }
    if (methods.concurrentCommands) this.concurrentCommands = true;
    if (methods.ociImages) this.ociImages = true;
    if (methods.docker) this.docker = methods.docker;
    const plan = methods.plan;
    if (plan) {
      this.plan = async (options?: CreateInstanceOptions) => {
        return plan(this.config, this.prepareCreate(options).options);
      };
    }
    const createGroup = methods.createGroup;
    if (createGroup) {
      this.createGroup = async (options: CreateInstanceOptions & SandboxGroupOptions) => {
        // The members are ordinary creates: the same size and region resolution.
        const prepared = this.prepareCreate(options).options as CreateInstanceOptions & SandboxGroupOptions;
        const { group, instances } = await createGroup(this.config, prepared);
        return { group, instances: instances.map((result) => this.wrap(result)) };
      };
    }
    const releaseGroup = methods.releaseGroup;
    if (releaseGroup) this.releaseGroup = (groupId: string) => releaseGroup(this.config, groupId);
  }

  private wrap(result: InstanceLifecycleResult<TInstance>): GeneratedInstance<TInstance> {
    const { instance, instanceId } = normalizeInstanceResult(result);
    return new GeneratedInstance<TInstance>(
      instance,
      instanceId,
      this.providerName,
      this.methods,
      this.config,
      this.methods.destroy,
      this.providerInstance,
      this.runtimeMode
    );
  }

  /** Size, GPU and region resolution shared by `create` and `plan`, so a plan sees the options create would send. */
  private prepareCreate(options?: CreateInstanceOptions): {
    options?: CreateInstanceOptions;
    sizing?: InstanceSizeMetadata;
    gpuPlacement?: InstanceGpuMetadata;
    regionPlacement?: RegionPlacement;
  } {
    const standardRequest = hasInstanceSizeRequest(options);
    if (standardRequest) {
      const profile = validateInstanceSizeOptions(options!);
      // Either spelling (`large` or `lg`): resolvers and adapters only see the size class.
      if (options!.sizeClass !== profile.sizeClass) options = { ...options!, sizeClass: profile.sizeClass };
    }
    const gpuRequest = getGpuRequest(options);
    throwIfAborted(options?.signal);
    options = resolveLifetimeOptions(this.providerName, this.lifetime, options);
    // OS first: its native options (Tuist's `platform: 'darwin'`) decide which shapes the size resolver offers.
    if (options?.os !== undefined && !this.providerInstance.os.routed) {
      const resolution = this.providerInstance.os.resolve(getInstanceOs(options.os));
      if (resolution.status !== 'supported') throw new InstanceOsError('unsupported', resolution.reason, resolution);
      const { os: _os, ...nativeRequest } = options;
      options = applyOsPatch(nativeRequest, resolution.nativeOptions);
    }
    const rawSizeClass = options?.sizeClass;
    let sizing: InstanceSizeMetadata | undefined;
    if (standardRequest && options) {
      const resolution = this.providerInstance.sizes!.resolve(options.sizeClass!, options);
      if (resolution.status !== 'supported') {
        throw new InstanceSizeError(resolution.status, resolution.reason, resolution);
      }
      sizing = Object.freeze({
        requested: resolution.requested, resolved: resolution.resolved, provenance: resolution.provenance,
        ...(resolution.belowStandard === undefined ? {} : {
          belowStandard: resolution.belowStandard,
          ...(resolution.memoryShortfallMiB === undefined ? {} : { memoryShortfallMiB: resolution.memoryShortfallMiB }),
        }),
      });
      const { sizeClass: _sizeClass, ...legacyOptions } = options;
      options = applyInstanceSizePatch(legacyOptions, resolution.nativeOptions);
      // sizeClass is SDK-only, even if a custom resolver accidentally includes it.
      delete options.sizeClass;
    }
    let gpuPlacement: InstanceGpuMetadata | undefined;
    if (gpuRequest && options) {
      // Resolved with the caller's sizeClass in view (host CPU/RAM caps), after the size patch.
      const resolution = this.providerInstance.gpus.resolve(options.gpuClass!, { ...options, ...(standardRequest && rawSizeClass !== undefined ? { sizeClass: rawSizeClass } : {}) });
      if (resolution.status !== 'supported') throw new InstanceGpuError(resolution.status, resolution.reason, resolution);
      gpuPlacement = Object.freeze({
        requested: resolution.requested, model: resolution.model, count: resolution.count,
        memoryGB: resolution.memoryGB, preemptible: resolution.preemptible, provenance: resolution.provenance,
      });
      const { gpuClass: _gpuClass, ...nativeRequest } = options;
      options = applyGpuPatch(nativeRequest as Record<string, unknown>, resolution.nativeOptions) as CreateInstanceOptions;
    }
    let regionPlacement: RegionPlacement | undefined;
    const regionRequest = getRegionRequest(options);
    if (regionRequest && !this.providerInstance.regions.routed) {
      const resolved = resolveRegionRequest(this.providerInstance.regions, regionRequest, options);
      regionPlacement = resolved.placement;
      const { regionClass: _regionClass, regionMode: _regionMode, ...nativeRequest } = options!;
      options = applyRegionPatch(nativeRequest, resolved.nativeOptions);
    }
    return { options, sizing, gpuPlacement, regionPlacement };
  }

  async create(rawOptions?: CreateInstanceOptions): Promise<ProviderInstance<TInstance>> {
    const { options, sizing, gpuPlacement, regionPlacement } = this.prepareCreate(rawOptions);
    const signal = options?.signal;
    const runCreate = () => this.methods.create(this.config, options).then(normalizeInstanceResult);
    // Create-time volume mounts hit the same detach-settle race as
    // attachVolume: mounting a just-detached volume 400s "already attached"
    // until the control plane finishes unmounting the destroyed sandbox.
    const createPromise = Array.isArray(options?.volumes) && options.volumes.length > 0
      ? withVolumeSettle(runCreate, { deadlineMs: 180_000 })
      : runCreate();

    // If the provider promise resolves after abort, clean up the orphaned instance
    createPromise.then(
      (result) => {
        if (signal?.aborted) {
          this.methods.destroy(this.config, result.instanceId).catch(() => {});
        }
      },
      () => {}
    );

    const result = await Promise.race([createPromise, abortPromise(signal)]);

    if (signal?.aborted) {
      throw makeAbortError();
    }

    const instance = this.wrap(result);
    if (sizing) Object.defineProperty(instance, 'sizing', { value: sizing, enumerable: true, writable: false });
    if (regionPlacement) Object.defineProperty(instance, 'regionPlacement', { value: regionPlacement, enumerable: true, writable: false });
    if (gpuPlacement) Object.defineProperty(instance, 'gpuPlacement', { value: gpuPlacement, enumerable: true, writable: false });

    if (options?.egress && typeof options.egress === 'object' && !Array.isArray(options.egress)) {
      throwIfAborted(signal);
      // Providers like archil treat an explicit instanceId as attach-to-existing;
      // destroying on failure would delete a VM the caller did not create.
      const attached = Boolean((options as { instanceId?: unknown; sandboxId?: unknown }).instanceId ?? (options as { sandboxId?: unknown }).sandboxId);
      const cleanup = async () => {
        if (!attached) await this.methods.destroy(this.config, result.instanceId).catch(() => {});
      };
      try {
        instance.egress = await setupInstanceEgress(
          { filesystem: instance.filesystem, startProcess: (command) => instance.startDaemondProcess(command) },
          options.egress,
          this.providerName
        );
      } catch (error) {
        // A failed router setup must not orphan the instance it was set up on.
        await cleanup();
        throw error;
      }
      if (signal?.aborted) {
        await cleanup();
        throw makeAbortError();
      }
    }

    return instance;
  }

  async getById(instanceId: string): Promise<ProviderInstance<TInstance> | null> {
    const result = await this.methods.getById(this.config, instanceId);
    if (!result) {
      return null;
    }

    const instance = this.wrap(result);
    // Reattach a running router's info; nothing to read if none ever ran.
    // Only via a native file API: the shell fallback would turn every getById
    // into command execs on the box. A provider that records no router was
    // requested skips the read entirely.
    if (
      this.methods.filesystem &&
      this.methods.egressRequested?.(normalizeInstanceResult(result).instance) !== false
    ) {
      instance.egress = await readInstanceEgress(instance).catch(() => undefined);
    }
    return instance;
  }

  async list(): Promise<ProviderInstance<TInstance>[]> {
    const results = await this.methods.list(this.config);

    // No egress reattach here: the pointer read costs one filesystem call per
    // instance, which multiplies badly on enumeration. getById reattaches.
    return results.map(result => this.wrap(result));
  }

  async destroy(instanceId: string): Promise<void> {
    await this.methods.destroy(this.config, instanceId);
  }
}

/**
 * Auto-generated Template Manager implementation
 */
class GeneratedTemplateManager<TTemplate, TConfig, TCreateOptions extends CreateTemplateOptions = CreateTemplateOptions> implements ProviderTemplateManager<TTemplate, TCreateOptions> {
  constructor(
    private config: TConfig,
    private methods: TemplateMethods<TTemplate, TConfig, TCreateOptions>
  ) {}

  async create(options: TCreateOptions): Promise<TTemplate> {
    return await this.methods.create(this.config, options);
  }

  async list(options?: ListTemplatesOptions): Promise<TTemplate[]> {
    return await this.methods.list(this.config, options);
  }

  async delete(templateId: string): Promise<void> {
    return await this.methods.delete(this.config, templateId);
  }
}

/**
 * Auto-generated Snapshot Manager implementation
 */
class GeneratedSnapshotManager<TSnapshot, TConfig> implements ProviderSnapshotManager<TSnapshot> {
  readonly capabilities?: SnapshotCapabilities;
  constructor(
    private config: TConfig,
    private methods: SnapshotMethods<TSnapshot, TConfig>
  ) {
    this.capabilities = methods.capabilities;
    if (methods.waitUntilReady) {
      const wait = methods.waitUntilReady.bind(methods);
      this.waitUntilReady = (snapshotId, options) => wait(this.config, snapshotId, options);
    }
  }

  readonly waitUntilReady?: (snapshotId: string, options?: { timeoutMs?: number }) => Promise<void>;

  async create(instanceId: string, options?: CreateSnapshotOptions): Promise<TSnapshot> {
    return await this.methods.create(this.config, instanceId, options);
  }

  async list(options?: ListSnapshotsOptions): Promise<TSnapshot[]> {
    // Legacy implementations still read `sandboxId`; keep both keys populated.
    const normalized = options
      ? { ...options, sandboxId: options.instanceId ?? options.sandboxId }
      : options;
    return await this.methods.list(this.config, normalized);
  }

  async delete(snapshotId: string): Promise<void> {
    return await this.methods.delete(this.config, snapshotId);
  }
}

/**
 * Auto-generated Volume Manager implementation
 */
class GeneratedVolumeManager<TVolume extends Volume, TConfig> implements ProviderVolumeManager<TVolume> {
  constructor(
    private config: TConfig,
    private methods: VolumeMethods<TVolume, TConfig>
  ) {}

  async create(options: CreateVolumeOptions): Promise<TVolume> {
    return await this.methods.create(this.config, options);
  }

  async get(volumeIdOrName: string): Promise<TVolume | null> {
    return await this.methods.get(this.config, volumeIdOrName);
  }

  async list(options?: ListVolumesOptions): Promise<TVolume[]> {
    if (!this.methods.list) {
      throw new Error('Provider does not support listing volumes');
    }
    return await this.methods.list(this.config, options);
  }

  async delete(volumeIdOrName: string): Promise<void> {
    return await this.methods.delete(this.config, volumeIdOrName);
  }
}

/**
 * Auto-generated Provider implementation
 */
class GeneratedProvider<TInstance, TConfig, TTemplate, TSnapshot, TVolume extends Volume = Volume> implements Provider<TInstance, TTemplate, TSnapshot, TVolume> {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly gpus: InstanceGpuManager;
  readonly os: InstanceOsManager;
  readonly instances: ProviderInstanceManager<TInstance>;
  /** @deprecated Use `instances`. Always the same manager object. */
  readonly sandbox: ProviderInstanceManager<TInstance>;
  readonly template?: ProviderTemplateManager<TTemplate>;
  readonly snapshot?: ProviderSnapshotManager<TSnapshot>;
  readonly volume?: ProviderVolumeManager<TVolume>;

  constructor(rawConfig: TConfig & ProcessRuntimeOptions, providerConfig: ProviderConfig<TInstance, TConfig, TTemplate, TSnapshot, TVolume>) {
    const { config, processRuntime } = splitProcessRuntime(rawConfig);
    this.name = providerConfig.name;
    this.sizes = createInstanceSizeManager(config, providerConfig.sizes);
    Object.defineProperty(this, 'sizes', { writable: false, configurable: false });
    this.regions = createRegionManager(config, providerConfig.regions);
    Object.defineProperty(this, 'regions', { writable: false, configurable: false });
    this.gpus = createInstanceGpuManager(config, providerConfig.gpus);
    Object.defineProperty(this, 'gpus', { writable: false, configurable: false });
    this.os = createOsManager(config, providerConfig.os);
    Object.defineProperty(this, 'os', { writable: false, configurable: false });

    const instanceMethods = providerConfig.methods.instances ?? providerConfig.methods.sandbox;
    if (!instanceMethods) {
      throw new Error(
        `Provider "${providerConfig.name}" must define methods.instances ` +
        `(methods.sandbox is still accepted but deprecated).`
      );
    }

    this.instances = new GeneratedInstanceManager(
      config,
      providerConfig.name,
      instanceMethods,
      this,
      processRuntime
    );
    this.sandbox = this.instances;

    // Initialize optional managers if methods are provided
    if (providerConfig.methods.template) {
      this.template = new GeneratedTemplateManager(config, providerConfig.methods.template);
    }

    if (providerConfig.methods.snapshot) {
      this.snapshot = new GeneratedSnapshotManager(config, providerConfig.methods.snapshot);
    }

    if (providerConfig.methods.volume) {
      this.volume = new GeneratedVolumeManager(config, providerConfig.methods.volume);
    }
  }
}

/**
 * Takes the framework's `processRuntime` option out of a provider config, so
 * provider methods only ever see their own fields.
 */
function splitProcessRuntime<TConfig>(rawConfig: TConfig & ProcessRuntimeOptions): { config: TConfig; processRuntime: 'shell' | 'daemond' } {
  if (!rawConfig || typeof rawConfig !== 'object' || !('processRuntime' in rawConfig)) {
    return { config: rawConfig, processRuntime: 'shell' };
  }
  const { processRuntime, ...rest } = rawConfig as ProcessRuntimeOptions & Record<string, unknown>;
  if (processRuntime !== undefined && processRuntime !== 'shell' && processRuntime !== 'daemond') {
    throw new Error(`processRuntime must be "shell" or "daemond" (got ${JSON.stringify(processRuntime)})`);
  }
  return { config: rest as TConfig, processRuntime: processRuntime ?? 'shell' };
}

/**
 * Create a provider from method definitions
 *
 * Auto-generates all boilerplate classes and provides feature detection
 * based on which methods are implemented.
 */
export function defineProvider<TInstance, TConfig = any, TTemplate = any, TSnapshot = any, TVolume extends Volume = Volume>(
  providerConfig: ProviderConfig<TInstance, TConfig, TTemplate, TSnapshot, TVolume>
): (config: TConfig & ProcessRuntimeOptions) => Provider<TInstance, TTemplate, TSnapshot, TVolume> & { readonly sizes: InstanceSizeManager; readonly regions: RegionManager; readonly gpus: InstanceGpuManager; readonly os: InstanceOsManager } {
  return (config: TConfig & ProcessRuntimeOptions) => {
    return new GeneratedProvider(config, providerConfig);
  };
}


