/**
 * Daytona Provider - Factory-based Implementation (Daytona v2 platform)
 */

import { Daytona } from '@daytona/sdk';
import type { DaytonaV2Client } from '@daytona/sdk';
import {
  AuthenticationError, ConflictError, FeatureNotEnabledError, ImageBuilder, LimitExceededError, NotFoundError, Sandbox as DaytonaSandbox,
} from '@daytona/sdk/v2';
import type { CreateSandboxOptions, MacReservation } from '@daytona/sdk/v2';
import { resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, errorText } from '@computesdk/provider';
import { defineProvider, escapeShellArg, extendFromNowMs, lifetimeSeconds, TIMEOUT_EXIT_CODE } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, ProcessRuntimeOptions, RunCommandOptions,
} from '@computesdk/provider';
import {
  DAYTONA_MACOS_IMAGE,
  DEFAULT_LIFETIME_S,
  daytonaOs,
  isDaytonaMacRequest,
  daytonaCommandLimit,
  daytonaLifetimeFor,
  daytonaMetadata,
  daytonaRegions,
  daytonaSizes,
  daytonaV0Metadata,
  daytonaPauseCapabilities,
  daytonaSnapshotCapabilities,
  daytonaOciImages,
} from './metadata';
import type { DaytonaConfig, DaytonaLifetimePlan } from './metadata';

export { daytonaMetadata, daytonaV0Metadata };
export type { DaytonaConfig, DaytonaLifetimePlan };

/** Pause/resume can outlast the SDK's default wait. */
const LIFECYCLE_TIMEOUT_S = 300;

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

/** `lifecyclePolicy.timeoutAt`, read fresh; null when the sandbox reports no deadline. */
async function daytonaTimeoutAt(sandbox: DaytonaSandbox): Promise<Date | null> {
  await sandbox.refreshData();
  const timeoutAt = sandbox.lifecyclePolicy?.timeoutAt;
  if (!timeoutAt) return null;
  const deadline = Date.parse(timeoutAt);
  if (Number.isNaN(deadline)) throw new Error(`Daytona reported an unreadable timeoutAt (${timeoutAt})`);
  return new Date(deadline);
}

/**
 * A create refused because no Mac the organization reserved has room, as
 * opposed to a broken request (https://www.daytona.com/docs/troubleshooting.md,
 * "macOS reservations"). Routing treats it like any provider out of capacity.
 */
const MAC_CAPACITY_CODES = new Set([
  'NO_ACTIVE_RESERVATION', 'NO_FREE_SLOT', 'NO_MAC_AVAILABLE', 'MAC_DISK_FULL',
  'AUTO_RESERVE_LIMIT_REACHED', 'RESERVATION_UNAVAILABLE', 'PLACEMENT_UNAVAILABLE',
]);

// The most pages of the organization's reservations read before a Mac create,
// at the largest page Daytona serves. Ended and released reservations stay
// listed, and auto-reserve buys a new one each time, so an active one can sit
// past the first page.
const MAC_RESERVATION_PAGES = 5;
const MAC_RESERVATION_PAGE_SIZE = 200;

/**
 * The region for a Mac create that names none. Daytona refuses a Mac create
 * without a region when the organization can use Macs in several regions (400
 * "region is required: several Mac regions are available (…)"), so name the
 * region of one of the organization's own Mac reservations: the one the caller
 * named (read by its id), else the first active one with room for the size,
 * else the first active one (Daytona then answers NO_FREE_SLOT, read as no Mac
 * capacity). With no active reservation, name none and let Daytona answer: a
 * region could make the organization's auto-reserve buy a 24-hour Mac, and
 * whether auto-reserve is on can't be read. A failed lookup also leaves the
 * create to Daytona, with what was read before it.
 */
async function macReservationRegion(
  d: DaytonaV2Client, reservationId: unknown, resources: { cpu?: number; memoryMib?: number; diskMib?: number } | undefined,
): Promise<string | undefined> {
  if (typeof reservationId === 'string' && reservationId !== 'new') {
    try {
      return (await d.reservations.get(reservationId)).region;
    } catch {
      return undefined;
    }
  }
  const hasRoom = ({ capacity, resourcesUsed: used }: MacReservation) => capacity === undefined || (
    capacity.cores - used.cores >= (resources?.cpu ?? 1)
    && capacity.memoryMib - used.memoryMib >= (resources?.memoryMib ?? 1)
    && capacity.diskMib - used.diskMib >= (resources?.diskMib ?? 1)
  );
  let firstActive: MacReservation | undefined;
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAC_RESERVATION_PAGES; page++) {
      const { items, nextCursor } = await d.reservations.list({
        limit: MAC_RESERVATION_PAGE_SIZE, ...(cursor !== undefined && { cursor }),
      });
      for (const reservation of items) {
        if (reservation.status !== 'active') continue;
        if (hasRoom(reservation)) return reservation.region;
        firstActive ??= reservation;
      }
      if (nextCursor === undefined) break;
      cursor = nextCursor;
    }
  } catch {
    // A failed page: go with what was read.
  }
  return firstActive?.region;
}

/**
 * A Mac: `createMacos` from `base-macos` (or a captured macOS image named as the
 * template), sized in Mac cores and MiB. Daytona's lifetime timeout can't be
 * turned off and defaults to 300 s, so the requested lifetime is always sent, and
 * a non-persistent Mac is deleted when it ends, freeing its slot on the Mac.
 * Reservations stay the organization's own: an omitted `reservation` uses any
 * fitting one, or lets the organization's auto-reserve setting buy one.
 */
async function createMacosSandbox(config: DaytonaConfig, options: CreateInstanceOptions & Record<string, any>, timeoutMs: number) {
  const {
    timeout: _timeout, envs, name, metadata, templateId, snapshotId, sandboxId: _sandboxId, namespace: _namespace,
    directory: _directory, ports, runtime: _runtime, language: _language, image: nativeImage, entrypoint, snapshot: nativeSnapshot,
    signal: _signal, ephemeral: _ephemeral, autoStopInterval, autoDeleteInterval: _autoDeleteInterval, autoArchiveInterval: _autoArchiveInterval,
    lifecyclePolicy, sandboxClass: _sandboxClass, ...providerOptions
  } = options;
  if (nativeImage !== undefined || entrypoint !== undefined) {
    throw new Error('Daytona macOS sandboxes boot a Daytona macOS image (base-macos, or one captured from a Mac), not a registry image');
  }
  if (snapshotId !== undefined || nativeSnapshot !== undefined) {
    throw new Error('Daytona macOS sandboxes cannot restore a Linux snapshot; name a captured macOS image as the template instead');
  }
  const createOptions: Record<string, any> = { ...providerOptions };
  if (Array.isArray(ports) && ports.length > 0) {
    createOptions.ports = ports.map((port: number | { port: number }) => typeof port === 'number' ? { port } : port);
  }
  if (envs && Object.keys(envs).length > 0) createOptions.env = envs;
  if (name) createOptions.name = name;
  if (metadata && typeof metadata === 'object') {
    createOptions.labels = Object.fromEntries(Object.entries(metadata).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  }
  // A persistent Mac stops at its lifetime, keeping its disk; any other Mac is
  // deleted. Idling out ends it the same way, so idle never deletes a persistent Mac.
  const onTimeout = createOptions.persistent === true ? 'stop' : 'delete';
  createOptions.lifecyclePolicy = {
    timeoutSeconds: lifetimeSeconds(timeoutMs),
    onTimeout,
    ...(typeof autoStopInterval === 'number' && autoStopInterval > 0 && { idleExpirySeconds: autoStopInterval * 60, onIdleTimeout: onTimeout }),
    ...lifecyclePolicy,
  };
  const d = client(config);
  if (createOptions.region === undefined) {
    const region = await macReservationRegion(d, createOptions.reservation, createOptions.resources);
    if (region !== undefined) createOptions.region = region;
  }
  let session: DaytonaSandbox;
  try {
    session = await d.createMacos(templateId || DAYTONA_MACOS_IMAGE, createOptions as any);
  } catch (error) {
    const code = String((error as { code?: unknown }).code ?? '');
    if (MAC_CAPACITY_CODES.has(code)) {
      throw Object.assign(new Error(`Daytona has no reserved Mac with room for this sandbox (${code}): ${errorText(error)}`), { cause: error });
    }
    if (error instanceof FeatureNotEnabledError || code === 'FEATURE_NOT_ENABLED') {
      throw Object.assign(new Error(`macOS sandboxes are not enabled for this Daytona organization: ${errorText(error)}`), { cause: error });
    }
    throw error;
  }
  const mayExist = Boolean(createOptions.name || createOptions.idempotencyKey);
  const usable = () => session.state === 'started' || (mayExist && (session.state === 'paused' || session.state === 'stopped'));
  if (createOptions.waitSeconds !== 0 && !usable()) {
    await session.refreshData().catch(() => {});
    if (!usable()) {
      if (!mayExist) await d.delete(session.id).catch(() => {});
      throw new Error(`macOS sandbox ${session.id} was still ${session.state} when the create wait ended`);
    }
  }
  return { instance: session, instanceId: session.id };
}

/**
 * Create a Daytona provider instance using the factory pattern
 */
export const daytona = (config: DaytonaConfig & ProcessRuntimeOptions) => defineProvider<DaytonaSandbox, DaytonaConfig>({
  name: 'daytona',
  regions: daytonaRegions,
  sizes: daytonaSizes,
  os: daytonaOs,
  methods: {
    instances: {
      create: async (config: DaytonaConfig, options?: CreateInstanceOptions) => {
        const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.DAYTONA_API_KEY) || '';

        if (!apiKey) {
          throw new Error(
            `Missing Daytona API key. Provide 'apiKey' in config or set DAYTONA_API_KEY environment variable. Get your API key from https://daytona.io/`
          );
        }

        // Absolute lifetime (`lifecyclePolicy.timeoutSeconds`) on every create path,
        // snapshot restore included, sent as given.
        const timeout = options?.timeout
          ?? (config.timeout !== undefined && config.timeout > 0 ? config.timeout : DEFAULT_LIFETIME_S * 1000);

        try {
          // A Mac boots through createMacos, never the Linux create (`os: 'macos'` → `sandboxClass`).
          if (isDaytonaMacRequest(options as { sandboxClass?: unknown })) {
            return await createMacosSandbox({ ...config, apiKey }, (options || {}) as CreateInstanceOptions & Record<string, any>, timeout);
          }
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

          // The lifetime fires `onTimeout`: delete, or pause for a persistent Linux
          // sandbox (the server's class default). A resume re-arms the full budget.
          // v0 auto-stop kept the disk; a persistent sandbox pauses (resumable via resume()) unless v0 auto-delete was 0.
          const idleAction = createOptions.persistent && autoDeleteInterval !== 0 ? 'pause' : 'delete';
          const policy: Record<string, unknown> = {
            timeoutSeconds: lifetimeSeconds(timeout),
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
            ...(options?.timeout !== undefined && { executionTimeoutSeconds: lifetimeSeconds(options.timeout) }),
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
          createdAt: sandbox.createdAt ? new Date(sandbox.createdAt) : new Date(),
          // The lifetime budget the sandbox runs under (re-armed on extend and resume).
          timeout: (sandbox.lifecyclePolicy?.timeoutSeconds ?? 0) * 1000,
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
      pauseCapabilities: daytonaPauseCapabilities,

      lifetime: daytonaLifetimeFor(config),
      commandLimit: daytonaCommandLimit,
      ociImages: daytonaOciImages,
      // `timeoutSeconds` re-anchors the deadline from now (SDK v2/Sandbox.d.ts updateLifecyclePolicy),
      // so it gets what's left until `lifecyclePolicy.timeoutAt` (read fresh; v2/types.d.ts
      // SandboxLifecycle) plus `ms`. A sandbox reporting no deadline is left as it is.
      extendLifetime: async (sandbox: DaytonaSandbox, ms: number): Promise<void> => {
        const deadline = await daytonaTimeoutAt(sandbox);
        if (!deadline) return;
        await sandbox.updateLifecyclePolicy({ timeoutSeconds: lifetimeSeconds(extendFromNowMs(deadline.getTime(), ms)) });
      },
      getExpiresAt: (sandbox: DaytonaSandbox) => daytonaTimeoutAt(sandbox),
    },

    // v2 snapshots capture memory and disk of a running sandbox.
    snapshot: {
      capabilities: daytonaSnapshotCapabilities,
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
})(config);

export { daytonaV0 } from './v0';
export type { DaytonaV0Config } from './v0';
