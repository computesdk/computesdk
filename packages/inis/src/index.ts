/**
 * inis.run provider for ComputeSDK.
 *
 * Firecracker microVM sessions on inis.run (https://inis.run), driven through
 * the official `@inis-run/sdk`. `create()` resolves once the VM accepts
 * commands; a session runs until it is destroyed.
 */

import { randomUUID } from 'node:crypto';
import { Client, Session } from '@inis-run/sdk';
import type { SessionInfo, TemplateInfo } from '@inis-run/sdk';
import { defineProvider, InstanceSizeError, runCommandViaShell, ShellFileSystem, TIMEOUT_EXIT_CODE, withVolumeSettle } from '@computesdk/provider';
import type { InstanceSizeManager, Provider, ProviderSnapshotManager, ProviderTemplateManager, ProviderVolumeManager, RegionManager } from '@computesdk/provider';
import type {
  CommandResult,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  CreateVolumeOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  ListSnapshotsOptions,
  RunCommandOptions,
  Volume,
} from 'computesdk';
import {
  bindScript,
  buildScript,
  clientOf,
  createOptionsOf,
  decode,
  fail,
  importError,
  inWorkspace,
  JSON_WRITE_LIMIT_BYTES,
  message,
  notServedByFileApi,
  permissionDenied,
  readFileStream,
  resolvePath,
  writeFileStream,
  commandTimeoutOf,
  execEvents,
  REQUEST_TIMEOUT_MARGIN_MS,
  MAX_COMMAND_TIMEOUT_MS,
  MAX_LIFETIME_MS,
  TRIAL_MAX_LIFETIME_MS,
  longHandle,
  timeoutOf,
  statusOf,
  volumeIdOf,
  volumePlanOf,
  waitForImport,
  waitUntilReady,
  withCause,
} from './internal';
import type { InisConfig } from './internal';

export type { InisConfig, EgressPolicy } from './internal';

/** A session handle plus the client that made it. */
export interface InisInstance {
  session: Session;
  client: Client;
  info?: SessionInfo;
  /** Timeout for a command run without one (`InisConfig.commandTimeoutMs`); unset, it runs until it finishes. */
  commandTimeoutMs?: number;
  /** Commands run as root through sudo (`InisConfig.runAsRoot`). */
  runAsRoot?: boolean;
}

/** A checkpoint: a retained save-point of a live session, memory included. */
export interface InisSnapshot {
  id: string;
  provider: 'inis';
  createdAt: Date;
  metadata: { name?: string; sourceInstanceId?: string; sizeBytes: number; labels?: Record<string, string> };
}

/** An inis.run template, addressed by name. */
export interface InisTemplate {
  id: string;
  name: string;
  kind?: 'official' | 'user';
  status?: 'queued' | 'building' | 'ready' | 'failed';
  description?: string;
  sourceImage?: string;
  createdAt?: Date;
}

/**
 * `template.create` options: save a session as a template (`instanceId`), or
 * import a public OCI image (`image`). Exactly one of the two.
 */
export interface InisTemplateOptions extends CreateTemplateOptions {
  instanceId?: string;
  image?: string;
  /** For `image`: wait until the import is ready (default true, up to 15 minutes). `false` returns it queued. */
  wait?: boolean;
}

type CheckpointInfo = Awaited<ReturnType<Session['checkpoint']>>;
/** `@inis-run/sdk` does not export it by name. */
type VolumeInfo = Awaited<ReturnType<Client['volumes']['get']>>;

/** A persistent volume. inis.run volumes have no names: address one by `id`. */
export interface InisVolume extends Volume {
  id: string;
  sizeGb: number;
  createdAt: Date;
  attached: boolean;
  /** The live or paused session holding it, when attached. */
  sessionId?: string;
  /** When its durable copy was last written (on session destroy); absent until then. */
  lastSavedAt?: Date;
  native: VolumeInfo;
}

function volumeOf(info: VolumeInfo): InisVolume {
  return {
    id: info.id,
    sizeGb: info.sizeGb,
    createdAt: new Date(info.createdAt),
    attached: info.attached,
    ...(info.sessionId && { sessionId: info.sessionId }),
    ...(info.lastSavedAt && { lastSavedAt: new Date(info.lastSavedAt) }),
    native: info,
  };
}

const GIB = 1024 * 1024 * 1024;

/**
 * The error for a create that named a volume another session holds. When a
 * live or paused session still has it attached, waiting will not help, so the
 * error carries `volumeHeld` and core does not retry it.
 */
async function volumeError(client: Client, volumeId: string, error: unknown): Promise<Error> {
  const out: Error & { volumeHeld?: boolean } = withCause(`Failed to create inis.run session: ${message(error)}`, error);
  if (statusOf(error) === 409) {
    const info = await client.volumes.get(volumeId).catch(() => undefined);
    if (info?.attached) out.volumeHeld = true;
  }
  return out;
}

/** Checkpoint ids carry this prefix. */
const CHECKPOINT_PREFIX = 'ckpt_';

/** Standard sizes as exact vCPU / memory requests (inis.run takes 1, 2, 4 or 8 vCPUs). */
const SIZES: Readonly<Partial<Record<InstanceSizeClass, { vcpus: number; memMb: number }>>> = Object.freeze({
  xs: { vcpus: 1, memMb: 1024 },
  sm: { vcpus: 1, memMb: 2048 },
  md: { vcpus: 2, memMb: 4096 },
  lg: { vcpus: 4, memMb: 8192 },
  xl: { vcpus: 8, memMb: 16384 },
});

/** A session that still exists (an ended or failed one is not an instance). */
function isActive(state: string | undefined): boolean {
  return state === 'live' || state === 'creating' || state === 'paused';
}

/** A command's own timeout, if it has one. */
function ownTimeout(options?: RunCommandOptions): number | undefined {
  const timeout = options?.timeout;
  return timeout !== undefined && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
}

/**
 * One exec stops at 1 hour (`MAX_COMMAND_TIMEOUT_MS`), so a foreground command
 * with a longer timeout, or with none and no `commandTimeoutMs`, runs as a shell
 * job: only the caller's timeout kills it (exit 124).
 */
function longerThanOneExec(instance: InisInstance, options?: RunCommandOptions): boolean {
  if (options?.background) return false;
  const timeout = ownTimeout(options) ?? instance.commandTimeoutMs;
  return timeout === undefined || timeout > MAX_COMMAND_TIMEOUT_MS;
}

/** A handle whose HTTP timeout outlives the command's own timeout. */
function handleFor(instance: InisInstance, timeout: number): Session {
  const { client, session } = instance;
  if (timeout + REQUEST_TIMEOUT_MARGIN_MS <= client.timeoutMs) return session;
  return longHandle(client, session.sessionId, timeout);
}

/**
 * The platform stops a command after `timeout` (`commandTimeoutMs` when
 * unset or not positive), and the HTTP request is held open past that, so the
 * client never gives up on a command that is still running.
 */
async function runCommand(instance: InisInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  if (longerThanOneExec(instance, options)) return runCommandViaShell((c, o) => runCommand(instance, c, o), command, options ?? {});
  const started = Date.now();
  const script = buildScript(command, options, instance.runAsRoot);
  const timeout = timeoutOf(options?.timeout, instance.commandTimeoutMs ?? MAX_COMMAND_TIMEOUT_MS);
  try {
    const result = await handleFor(instance, timeout).exec(script, { timeoutMs: timeout });
    return {
      stdout: decode(result.stdout, result.stdoutEncoding),
      stderr: decode(result.stderr, result.stderrEncoding),
      exitCode: result.timedOut ? TIMEOUT_EXIT_CODE : result.exitCode,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    fail('inis.run command failed', error);
  }
}

/** Live output over the exec API's server-sent events. */
async function streamCommand(instance: InisInstance, command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.background || longerThanOneExec(instance, options)) return runCommand(instance, command, options);
  const started = Date.now();
  const script = buildScript(command, options, instance.runAsRoot);
  const timeout = timeoutOf(options.timeout, instance.commandTimeoutMs ?? MAX_COMMAND_TIMEOUT_MS);
  const limit = timeout + REQUEST_TIMEOUT_MARGIN_MS;
  let stdout = '';
  let stderr = '';
  // The stream has no HTTP timeout of its own. Give up a margin after the
  // platform should have ended the command, and abort the request, which
  // closes the connection (the server then kills the command).
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => { expired = true; controller.abort(); }, limit);
  try {
    for await (const event of execEvents(instance.client, instance.session.sessionId, script, timeout, controller.signal)) {
      if (event.stream === 'stdout') {
        stdout += event.data;
        options.onStdout?.(event.data);
      } else if (event.stream === 'stderr') {
        stderr += event.data;
        options.onStderr?.(event.data);
      } else if (event.stream === 'exit') {
        // An exit with no code is not a success.
        const exitCode = event.timedOut ? TIMEOUT_EXIT_CODE : event.exitCode ?? -1;
        return { stdout, stderr, exitCode, durationMs: Date.now() - started };
      } else {
        throw new Error(event.data);
      }
    }
  } catch (error) {
    // Aborting closes the connection, which ends the command in the session: a timeout, not a failure.
    if (expired) return { stdout, stderr, exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - started };
    fail('inis.run command failed', error);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  throw new Error('inis.run command stream ended without an exit status');
}

type Run = (instance: InisInstance, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

/**
 * Whether the shell should take a file call the API failed: a path the API
 * does not serve, or, with runAsRoot, a permission error the root shell gets past.
 */
function shellCanServe(instance: InisInstance, error: unknown): boolean {
  return notServedByFileApi(error) || (instance.runAsRoot === true && permissionDenied(error));
}

/** File commands are short: each runs as one exec (up to its 1-hour maximum), not a shell job. */
function shellFs(instance: InisInstance, run: Run): ShellFileSystem {
  return new ShellFileSystem((c, o) => run(instance, c, { ...o, timeout: o?.timeout ?? MAX_COMMAND_TIMEOUT_MS }));
}

/** Whether a failed create POST may still have made a session: a timeout, a network error or a 5xx, never a 4xx. */
function mayHaveCreated(error: unknown): boolean {
  const status = statusOf(error);
  return status === undefined || status >= 500;
}

function wrap(config: InisConfig, client: Client, session: Session, info?: SessionInfo) {
  const instance: InisInstance = { session, client, info, commandTimeoutMs: commandTimeoutOf(config), runAsRoot: config.runAsRoot === true };
  return { instance, instanceId: session.sessionId };
}

function snapshotOf(checkpoint: CheckpointInfo): InisSnapshot {
  return {
    id: checkpoint.checkpointId,
    provider: 'inis',
    createdAt: checkpoint.createdAt ? new Date(checkpoint.createdAt) : new Date(),
    metadata: {
      name: checkpoint.name,
      sourceInstanceId: checkpoint.parentSessionId,
      sizeBytes: checkpoint.sizeBytes,
      labels: checkpoint.labels,
    },
  };
}

function templateOf(template: TemplateInfo): InisTemplate {
  return {
    id: template.name,
    name: template.name,
    kind: template.kind,
    status: template.status,
    description: template.description,
    sourceImage: template.sourceImage,
    createdAt: template.createdAt ? new Date(template.createdAt) : undefined,
  };
}

/** Labels from string-valued metadata. */
function labelsOf(metadata?: Record<string, unknown>): Record<string, string> | undefined {
  if (!metadata) return undefined;
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
  return Object.keys(labels).length > 0 ? labels : undefined;
}

/** The inis.run provider, with its own template options (`instanceId`, `image`). */
export interface InisProvider extends Provider<InisInstance, InisTemplate, InisSnapshot, InisVolume> {
  snapshot: ProviderSnapshotManager<InisSnapshot>;
  volume: ProviderVolumeManager<InisVolume>;
  template: ProviderTemplateManager<InisTemplate, InisTemplateOptions>;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
}

const createInisProvider = defineProvider<InisInstance, InisConfig, InisTemplate, InisSnapshot, InisVolume>({
  name: 'inis',
  // inis.run runs in the EU only; it has no US placement.
  regions: {
    support: () => ({ placement: 'fixed', regions: {}, reason: 'inis.run sessions run in the EU; none runs in the US.' }),
    nativeOptions: () => ({}),
  },
  sizes: (_config, profile, options) => {
    const native = options as Record<string, unknown> | undefined;
    if (native?.size !== undefined || native?.vcpus !== undefined || native?.memMb !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native inis.run size/vcpus/memMb');
    }
    if (native?.snapshotId !== undefined || native?.volumes !== undefined) {
      return { status: 'unsupported', reason: 'A session from a checkpoint or on a volume keeps its source\'s size.' };
    }
    const size = SIZES[profile.sizeClass];
    if (!size) return { status: 'unsupported', reason: 'inis.run sessions top out at 8 vCPU / 16 GiB.' };
    return { status: 'supported', nativeOptions: { vcpus: size.vcpus, memMb: size.memMb } };
  },
  methods: {
    instances: {
      create: async (config, options) => {
        const client = clientOf(config);
        const snapshotId = options?.snapshotId;
        const volume = volumePlanOf(options?.volumes);
        if (snapshotId !== undefined) {
          if (volume) throw new Error('A session from an inis.run checkpoint keeps its source\'s disk; it cannot take a volume.');
          if (!snapshotId.startsWith(CHECKPOINT_PREFIX)) {
            throw new Error(`${snapshotId} is not an inis.run checkpoint id (${CHECKPOINT_PREFIX}...). A saved template is passed as templateId.`);
          }
          const native = createOptionsOf(config, options);
          // A checkpoint session takes only a name, labels and lifetimes. Anything else would be dropped silently.
          const ignored = [
            options?.envs && Object.keys(options.envs).length > 0 && 'envs',
            options?.templateId !== undefined && 'templateId',
            (native.size !== undefined || native.vcpus !== undefined || native.memMb !== undefined || native.diskGb !== undefined) && 'a size (sizeClass, vcpus, memMb, diskGb)',
            config.egressPolicy && 'egressPolicy',
          ].filter(Boolean);
          if (ignored.length > 0) {
            throw new Error(`A session from an inis.run checkpoint keeps its source's template, size, environment and network policy; it cannot take ${ignored.join(', ')}. Only name, metadata, timeout and idleTimeoutMs apply.`);
          }
          let session: Session;
          try {
            // Returns as soon as the session exists; readiness is checked below.
            session = await client.checkpoints.createSession(snapshotId, {
              ...(native.name && { name: native.name }),
              ...(native.labels && { labels: native.labels }),
              ...(native.maxLifetimeMs !== undefined && { maxLifetimeMs: native.maxLifetimeMs }),
              ...(native.idleTimeoutMs !== undefined && { idleTimeoutMs: native.idleTimeoutMs }),
            });
          } catch (error) {
            fail('Failed to create inis.run session', error);
          }
          try {
            return wrap(config, client, session, await waitUntilReady(session));
          } catch (error) {
            await session.destroy().catch(() => {});
            fail('Failed to create inis.run session', error);
          }
        }
        // The SDK waits for readiness itself. If the POST timed out, hit a 5xx,
        // or the session failed to come up, replaying the create with the same
        // idempotency key returns the session it made (or a new one, if the
        // first never arrived), so nothing is left running. A 4xx made nothing
        // and is not replayed. The happy path stays at one request.
        const native = createOptionsOf(config, options);
        const createOptions = { ...native, idempotencyKey: native.idempotencyKey ?? `csdk-${randomUUID()}` };
        let session: Session;
        try {
          session = await client.sessions.create(createOptions);
        } catch (error) {
          if (mayHaveCreated(error)) {
            await client.sessions.create({ ...createOptions, wait: false })
              .then((orphan) => orphan.destroy())
              .catch(() => {});
          }
          if (statusOf(error) === 401) fail('Failed to create inis.run session', error);
          if (volume) throw await volumeError(client, volume.volumeId, error);
          fail('Failed to create inis.run session', error);
        }
        // The volume is the session's /workspace disk; another mount path
        // is a bind mount of it.
        if (volume?.bindPath) {
          try {
            const result = await session.exec(bindScript(volume.bindPath));
            if (result.exitCode !== 0) {
              throw new Error(decode(result.stderr, result.stderrEncoding).trim() || `exit ${result.exitCode}`);
            }
          } catch (error) {
            await session.destroy().catch(() => {});
            fail(`Failed to mount the volume at ${volume.bindPath} (needs sudo)`, error);
          }
        }
        return wrap(config, client, session);
      },

      getById: async (config, sessionId) => {
        const client = clientOf(config);
        try {
          const info = await client.sessions.get(sessionId);
          return isActive(info.state) ? wrap(config, client, client.sessions.attach(sessionId), info) : null;
        } catch (error) {
          if (statusOf(error) === 404) return null;
          fail(`Failed to get inis.run session ${sessionId}`, error);
        }
      },

      list: async (config) => {
        const client = clientOf(config);
        const out: { instance: InisInstance; instanceId: string }[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.sessions.list({ cursor, limit: 100 });
          for (const info of page.sessions) {
            if (isActive(info.state)) out.push(wrap(config, client, client.sessions.attach(info.sessionId), info));
          }
          cursor = page.nextCursor;
        } while (cursor);
        return out;
      },

      destroy: async (config, sessionId) => {
        const client = clientOf(config);
        try {
          await client.sessions.attach(sessionId).destroy();
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to destroy inis.run session ${sessionId}`, error);
        }
      },

      runCommand,
      streamCommand,

      getInfo: async (instance): Promise<InstanceInfo> => {
        const info = await instance.session.get();
        instance.info = info;
        const status: InstanceInfo['status'] =
          info.state === 'live' || info.state === 'creating' ? 'running'
            : info.state === 'paused' ? 'stopped'
              : 'error';
        return {
          id: instance.session.sessionId,
          provider: 'inis',
          status,
          createdAt: info.createdAt ? new Date(info.createdAt) : new Date(0),
          // The lifetime set at create; 0 when there is none (it runs until destroyed).
          timeout: info.maxLifetimeMs && info.maxLifetimeMs > 0 ? info.maxLifetimeMs : 0,
          metadata: {
            state: info.state,
            name: info.name,
            template: info.template,
            size: info.size,
            vcpus: info.vcpus,
            memMb: info.memMb,
            volumeId: info.volumeId,
            labels: info.labels,
          },
        };
      },

      getUrl: async (instance, options) => {
        try {
          // `public: false` exposes a token port: the URL carries the session's
          // ingress token as `?t=`, so whoever holds the URL can open it.
          const token = options.public === false;
          const exposed = await instance.session.expose(options.port, token ? 'token' : 'public');
          const url = new URL(exposed.previewUrl);
          if (token && !url.searchParams.has('t')) {
            if (!exposed.ingressToken) throw new Error('inis.run returned no ingress token for a token port');
            url.searchParams.set('t', exposed.ingressToken);
          }
          if (options.protocol) url.protocol = `${options.protocol.replace(/:$/, '')}:`;
          return url.toString().replace(/\/$/, '');
        } catch (error) {
          fail(`Failed to expose port ${options.port}`, error);
        }
      },

      // Pause snapshots the whole VM, memory included; resume restores it.
      pause: async (instance) => {
        await instance.session.pause();
      },
      resume: async (instance) => {
        await instance.session.resume();
      },
      pauseCapabilities: { memory: true },

      // `timeout` on create sets `max_lifetime_ms` (at most 24 hours); without one a session has no
      // lifetime of its own, but every session pauses after 24 hours continuously live (6 hours on a new
      // trial account), so 24 hours is the longest continuous run. No idle pause unless `idleTimeoutMs`
      // is passed. https://inis.run/docs/session-lifecycle#limits
      lifetime: { maxMs: MAX_LIFETIME_MS, maxMsByPlan: { trial: TRIAL_MAX_LIFETIME_MS, verified: MAX_LIFETIME_MS } },

      // Paths resolve against /workspace. Under it, the native file API serves
      // them; elsewhere, or where the API refuses a path it does not serve
      // (a symlink), the shell does.
      filesystem: {
        readFile: async (instance, rawPath, run) => {
          const path = resolvePath(rawPath);
          const shell = () => shellFs(instance, run).readFile(path);
          if (!inWorkspace(path)) return shell();
          try {
            return await readFileStream(instance.client, instance.session.sessionId, path);
          } catch (error) {
            if (shellCanServe(instance, error)) return shell();
            if (statusOf(error) === 404) throw new Error(`File not found: ${path} (${message(error)})`);
            fail(`Failed to read ${path}`, error);
          }
        },
        writeFile: async (instance, rawPath, content, run) => {
          const path = resolvePath(rawPath);
          const shell = () => shellFs(instance, run).writeFile(path, content);
          if (!inWorkspace(path)) return shell();
          try {
            // Small files go as JSON. The size test is on the raw bytes: JSON
            // escaping at most sextuples them, and stringifying a large file
            // just to measure it cost seconds.
            if (Buffer.byteLength(content) * 6 + Buffer.byteLength(path) + 64 <= JSON_WRITE_LIMIT_BYTES) {
              await instance.session.writeFile(path, content);
            } else {
              await writeFileStream(instance.client, instance.session.sessionId, path, content, instance.runAsRoot);
            }
          } catch (error) {
            if (shellCanServe(instance, error)) return shell();
            fail(`Failed to write ${path}`, error);
          }
        },
        mkdir: async (instance, rawPath, run) => {
          const path = resolvePath(rawPath);
          const shell = () => shellFs(instance, run).mkdir(path);
          if (!inWorkspace(path)) return shell();
          try {
            await instance.session.mkdir(path);
          } catch (error) {
            if (shellCanServe(instance, error)) return shell();
            fail(`Failed to create ${path}`, error);
          }
        },
        readdir: async (instance, path, run): Promise<FileEntry[]> => {
          return shellFs(instance, run).readdir(resolvePath(path));
        },
        exists: async (instance, path, run) => {
          return shellFs(instance, run).exists(resolvePath(path));
        },
        remove: async (instance, rawPath, run) => {
          const path = resolvePath(rawPath);
          const shell = () => shellFs(instance, run).remove(path);
          if (!inWorkspace(path)) return shell();
          try {
            await instance.session.remove(path, { recursive: true });
          } catch (error) {
            if (statusOf(error) === 404) return;
            if (shellCanServe(instance, error)) return shell();
            fail(`Failed to remove ${path}`, error);
          }
        },
      },

      getInstance: (instance) => instance,
    },

    // Checkpoints: memory and disk, taken while the session keeps running.
    // One checkpoint starts any number of sessions, and outlives its source.
    snapshot: {
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true },
      create: async (config, instanceId, options?: CreateSnapshotOptions) => {
        const client = clientOf(config);
        try {
          const checkpoint = await client.sessions.attach(instanceId).checkpoint({
            ...(options?.name && { name: options.name }),
            ...(labelsOf(options?.metadata) && { labels: labelsOf(options?.metadata) }),
          });
          return snapshotOf(checkpoint);
        } catch (error) {
          fail(`Failed to checkpoint inis.run session ${instanceId}`, error);
        }
      },
      list: async (config, options?: ListSnapshotsOptions) => {
        const instanceId = options?.instanceId ?? options?.sandboxId;
        if (!instanceId) {
          throw new Error('inis.run lists checkpoints per session: pass { instanceId }.');
        }
        const client = clientOf(config);
        const checkpoints = (await client.sessions.attach(instanceId).checkpoints()).map(snapshotOf);
        return options?.limit !== undefined ? checkpoints.slice(0, options.limit) : checkpoints;
      },
      delete: async (config, snapshotId) => {
        const client = clientOf(config);
        try {
          await client.checkpoints.delete(snapshotId);
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to delete inis.run checkpoint ${snapshotId}`, error);
        }
      },
    },

    // Persistent volumes. A session takes one, as its /workspace disk; it
    // outlives the session and attaches to one live or paused session at a time.
    volume: {
      // inis.run volumes have ids only: `name` is ignored.
      create: async (config, options: CreateVolumeOptions) => {
        const sizeGb = options?.sizeGb ?? (options?.sizeBytes !== undefined ? Math.max(1, Math.ceil(options.sizeBytes / GIB)) : undefined);
        try {
          return volumeOf(await clientOf(config).volumes.create(sizeGb !== undefined ? { sizeGb } : {}));
        } catch (error) {
          fail('Failed to create inis.run volume', error);
        }
      },
      get: async (config, volumeId) => {
        const id = volumeIdOf(volumeId);
        try {
          return volumeOf(await clientOf(config).volumes.get(id));
        } catch (error) {
          if (statusOf(error) === 404) return null;
          fail(`Failed to get inis.run volume ${id}`, error);
        }
      },
      list: async (config, options) => {
        const volumes = (await clientOf(config).volumes.list()).map(volumeOf);
        return options?.limit !== undefined ? volumes.slice(0, options.limit) : volumes;
      },
      // Right after its session is destroyed, a volume can still read as
      // attached for a moment; the delete waits that out.
      delete: async (config, volumeId) => {
        const id = volumeIdOf(volumeId);
        const client = clientOf(config);
        try {
          await withVolumeSettle(() => client.volumes.delete(id), { deadlineMs: 60_000, intervalMs: 1_000 });
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to delete inis.run volume ${id}`, error);
        }
      },
    },

    template: {
      create: async (config, options: InisTemplateOptions) => {
        const client = clientOf(config);
        if ((options.instanceId === undefined) === (options.image === undefined)) {
          throw new Error('Pass instanceId (save a session as a template) or image (import an OCI image), not both or neither.');
        }
        if (options.instanceId !== undefined) {
          try {
            return templateOf(await client.sessions.attach(options.instanceId).saveAsTemplate(options.name, {
              ...(options.description && { description: options.description }),
            }));
          } catch (error) {
            fail(`Failed to create inis.run template ${options.name}`, error);
          }
        }
        // An import is queued, then built; it is usable once ready.
        let imported;
        try {
          imported = await client.templates.import(options.image!, options.name, {
            ...(options.description && { description: options.description }),
          });
        } catch (error) {
          if (statusOf(error) === 401) fail('Failed to create inis.run template', error);
          throw importError(options.name, error);
        }
        return templateOf(options.wait === false ? imported : await waitForImport(client, imported));
      },
      list: async (config, options) => {
        const templates = (await clientOf(config).templates.list()).map(templateOf);
        return options?.limit !== undefined ? templates.slice(0, options.limit) : templates;
      },
      delete: async (config, templateId) => {
        try {
          await clientOf(config).templates.delete(templateId);
        } catch (error) {
          if (statusOf(error) === 404) return;
          fail(`Failed to delete inis.run template ${templateId}`, error);
        }
      },
    },
  },
});

export function inis(config: InisConfig = {}): InisProvider {
  return createInisProvider(config) as InisProvider;
}
