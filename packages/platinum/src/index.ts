/**
 * Platinum Provider - Factory-based Implementation
 *
 * MicroVM sandboxes on Platinum (https://www.platinum.dev/docs) through the
 * `@platinum-dev/sdk` client. CPU and memory are set per create, so every
 * standard size boots from the same template.
 */

import {
  KNOWN_REGIONAL_HOSTS, MAX_EXEC_TIMEOUT_MS, NotFoundError, Platinum, Sandbox as PlatinumSandbox, VolumeMountSpec,
} from '@platinum-dev/sdk';
import type { SandboxSnapshotRow, SandboxSpec, SandboxState, SandboxUpdate, Volume as PlatinumVolume, VolumeMountInput } from '@platinum-dev/sdk';
import { defineProvider, escapeShellArg, InstanceSizeError, resolveVolumeRef, withVolumeSettle } from '@computesdk/provider';

import type {
  CommandResult, CreateInstanceOptions, CreateSnapshotOptions, CreateVolumeOptions, FileEntry, InstanceInfo,
  ListSnapshotsOptions, ListVolumesOptions, RunCommandOptions, VolumeMount,
} from '@computesdk/provider';

export interface PlatinumConfig {
  /** Platinum API key - if not provided, will fallback to PLATINUM_API_KEY, then PT_TOKEN environment variables */
  apiKey?: string;
  /** API base URL - if not provided, the SDK reads PLATINUM_API_URL / PT_API_URL, then uses https://api.platinum.dev */
  apiUrl?: string;
  /** Template to boot when a create names neither `templateId` nor `image`. Platinum's own default is `pt-base`. */
  template?: string;
  /** How long create waits for the sandbox to reach `running`, in milliseconds (SDK default 60000) */
  timeout?: number;
}

/** A disk snapshot, as `snapshot.create` and `snapshot.list` return it. */
export interface PlatinumSnapshot {
  id: string;
  provider: 'platinum';
  createdAt: Date;
  metadata: Record<string, unknown>;
}

/** A volume, as `volume.create`, `get` and `list` return it; `native` is the SDK's `Volume` handle. */
export interface PlatinumVolumeInfo {
  id: string;
  name: string;
  native: PlatinumVolume;
}

/** Platinum create fields passed through to `POST /v1/sandboxes` unchanged. */
const NATIVE_FIELDS = [
  'cpu', 'ram_mb', 'disk_gb', 'region', 'pool', 'pool_fallback',
  'auto_stop_minutes', 'auto_archive_days', 'auto_delete_days', 'backup_interval_min',
] as const;

/** Create options a sandbox from a snapshot cannot take: it boots the snapshot's disk, at its source's size, on the host that holds it. */
const NOT_FROM_SNAPSHOT = ['templateId', 'image', 'envs', 'metadata', 'volumes', ...NATIVE_FIELDS] as const;

const SIZE_CLASSES = new Set(['sm', 'md', 'lg', 'xl']);

/** A ranged read's window, and one part of a split write. */
const FILE_CHUNK_BYTES = 16 * 1024 * 1024;
/** Windows or parts of one file in flight at once. */
const FILE_CHUNKS_IN_FLIGHT = 8;
/** Joins a split write's parts into the file named first, then removes them; exits with cat's status. */
const JOIN_PARTS = 'out=$1; shift; cat -- "$@" > "$out"; rc=$?; rm -f -- "$@"; exit $rc';

/** `ttl_seconds` bounds the API accepts. */
const TTL_MIN_S = 60;
const TTL_MAX_S = 86_400;
/** The most slack a lifetime gets on top of the timeout it comes from. */
const TTL_SLACK_MAX_S = 7_200;

/** How long pause and resume wait for `stopped` / `running` (the API holds each call up to 60 s, then the SDK polls). */
const LIFECYCLE_WAIT_MS = 120_000;

/** How long snapshot.create polls for a snapshot the API answered still `in_progress`. */
const SNAPSHOT_READY_TIMEOUT_MS = 10 * 60_000;
const SNAPSHOT_READY_POLL_MS = 2_000;

/*
 * Snapshot rows are regional: each region's control plane keeps the rows of its own sandboxes. The calls that name
 * a snapshot by id alone (POST /v1/sandboxes/from-snapshot, GET and DELETE /v1/sandboxes/snapshots/:id) are served
 * by whichever control plane receives them; unlike /v1/sandboxes/:id/*, nothing forwards them to the owner, and the
 * SDK's regional routing learns where sandbox ids live, not snapshot ids. A snapshot of a us-east sandbox sent to the
 * default host is a 404. So this process remembers the API origin of each sandbox it sees (a snapshot lives where
 * its sandbox does) and of each snapshot it takes or lists, and asks each known regional host about one it has not
 * seen (snapshotClient).
 */
const ORIGINS_REMEMBERED = 10_000;
const sandboxOrigins = new Map<string, string>();
const snapshotOrigins = new Map<string, string>();

function remember(origins: Map<string, string>, id: string, origin: string): void {
  origins.delete(id);
  // Oldest first: a Map iterates in insertion order.
  for (const oldest of origins.keys()) {
    if (origins.size < ORIGINS_REMEMBERED) break;
    origins.delete(oldest);
  }
  origins.set(id, origin);
}

function clientOf(config: PlatinumConfig): Platinum {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const token = config.apiKey || env?.PLATINUM_API_KEY || env?.PT_TOKEN;
  if (!token) {
    throw new Error(
      `Missing Platinum API key. Provide 'apiKey' in config or set PLATINUM_API_KEY environment variable. ` +
        `Create one at https://platinum.dev/dashboard#apikeys`,
    );
  }
  return new Platinum({ token, apiUrl: config.apiUrl });
}

/**
 * ComputeSDK's `timeout` (ms) as Platinum's hard lifetime, `ttl_seconds`: the sandbox is deleted that long after it
 * is created. A quarter more, at most 2 h more, so a caller that checks on the sandbox when its timeout is up still
 * finds it, while a short timeout is still enforced soon after it passes. The longest lifetime is 24 h: a timeout
 * whose lifetime would pass it sets none (Platinum's default), rather than cutting the sandbox at 24 h.
 */
function ttlOf(timeoutMs: unknown): number | undefined {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  const seconds = Math.ceil(timeoutMs / 1000);
  const ttl = seconds + Math.min(Math.ceil(seconds / 4), TTL_SLACK_MAX_S);
  return ttl <= TTL_MAX_S ? Math.max(TTL_MIN_S, ttl) : undefined;
}

/** ComputeSDK mounts as Platinum's `volumes` map, keyed by mount path. A non-array value is Platinum's own map, passed through. */
function volumesOf(volumes: unknown): SandboxSpec['volumes'] {
  if (volumes === undefined || volumes === null) return undefined;
  if (!Array.isArray(volumes)) return volumes as SandboxSpec['volumes'];
  if (volumes.length === 0) return undefined;
  // Validation errors must not read as busy-volume errors (`attached`, `mounted`, `in use`): create retries those.
  const mounts: Record<string, VolumeMountInput> = {};
  for (const mount of volumes as VolumeMount[]) {
    // A volume.create() result carries both; Platinum takes either.
    const ref = resolveVolumeRef(mount.volume);
    const volume = ref.id ?? ref.name;
    if (!volume) throw new Error(`The volume for ${mount.mountPath} names no volume id or name.`);
    if (mount.mountPath in mounts) throw new Error(`Two volumes have the mount path ${mount.mountPath}; give each its own.`);
    mounts[mount.mountPath] = mount.readOnly ? new VolumeMountSpec(volume).readOnly() : volume;
  }
  return mounts;
}

/** Maps ComputeSDK's create options onto Platinum's sandbox spec. */
function specOf(config: PlatinumConfig, options: CreateInstanceOptions = {}): SandboxSpec {
  const spec: Record<string, unknown> = {};
  if (typeof options.image === 'string') spec.image = { base_image: options.image };
  // Sending both lets the API refuse the pair (400) rather than one being dropped silently.
  const template = options.templateId ?? (spec.image ? undefined : config.template);
  if (template) spec.template = template;
  if (options.name) spec.name = options.name;
  if (options.envs && Object.keys(options.envs).length > 0) spec.env = options.envs;
  if (options.metadata) spec.metadata = options.metadata;
  for (const field of NATIVE_FIELDS) {
    if (options[field] !== undefined) spec[field] = options[field];
  }
  const volumes = volumesOf(options.volumes);
  if (volumes) spec.volumes = volumes;
  const ttl = ttlOf(options.timeout);
  if (ttl !== undefined) spec.ttl_seconds = ttl;
  return spec as SandboxSpec;
}

function isGiven(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== 'object' || Object.keys(value).length > 0;
}

/** A sandbox handle pinned to the control plane that owns it, as `sandboxes.connect` builds one. */
function handleOf(client: Platinum, row: SandboxState): PlatinumSandbox {
  const handle = new PlatinumSandbox(client.forOrigin(row.api_url), row.id, {
    state: row.state, name: row.name, hostId: row.hostId, placedPool: row.placedPool ?? null,
  });
  remember(sandboxOrigins, row.id, handle.client.apiUrl);
  return handle;
}

/** A handle on the control plane that owns the sandbox and its snapshots; one GET when this process has not seen it. */
async function ownerHandle(client: Platinum, sandboxId: string): Promise<PlatinumSandbox> {
  const origin = sandboxOrigins.get(sandboxId);
  return origin ? new PlatinumSandbox(client.forOrigin(origin), sandboxId) : handleOf(client, await client.sandboxes.get(sandboxId));
}

/** The client for the control plane that holds a snapshot (see the note on snapshotOrigins). */
async function snapshotClient(client: Platinum, snapshotId: string): Promise<Platinum> {
  const known = snapshotOrigins.get(snapshotId);
  if (known) return client.forOrigin(known);
  // forOrigin returns one client per origin, and `client` itself for an origin it does not pin (another deployment).
  const candidates = new Set([client, ...Object.values(KNOWN_REGIONAL_HOSTS).map((origin) => client.forOrigin(origin))]);
  for (const candidate of candidates) {
    try {
      await candidate.snapshots.get(snapshotId);
      remember(snapshotOrigins, snapshotId, candidate.apiUrl);
      return candidate;
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  return client;
}

/** A snapshot the API answered `in_progress` (its own wait ran out) can be restored once its row exists. */
async function waitForSnapshot(client: Platinum, snapshotId: string): Promise<void> {
  const deadline = Date.now() + SNAPSHOT_READY_TIMEOUT_MS;
  for (;;) {
    try {
      await client.snapshots.get(snapshotId);
      return;
    } catch (error) {
      if (!(error instanceof NotFoundError) || Date.now() >= deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_READY_POLL_MS));
  }
}

function snapshotOf(row: SandboxSnapshotRow): PlatinumSnapshot {
  return {
    id: row.id,
    provider: 'platinum',
    createdAt: new Date(row.createdAt ?? Date.now()),
    metadata: { sandboxId: row.sandboxId, sizeBytes: row.sizeBytes, durable: row.durable },
  };
}

async function createFromSnapshot(config: PlatinumConfig, client: Platinum, options: CreateInstanceOptions): Promise<PlatinumSandbox> {
  const refused = NOT_FROM_SNAPSHOT.filter((key) => isGiven(options[key]));
  if (refused.length > 0) {
    throw new Error(
      `Platinum creates a sandbox from a snapshot with the snapshot's disk and its source's size, on the host that holds it; ` +
        `${refused.join(', ')} cannot be combined with snapshotId.`,
    );
  }
  const snapshotId = options.snapshotId as string;
  const from = await snapshotClient(client, snapshotId);
  const sandbox = await from.sandboxes.fromSnapshot(snapshotId, {
    waitForRunning: true,
    waitTimeoutMs: config.timeout,
    signal: options.signal,
  });
  // POST /v1/sandboxes/from-snapshot takes only the snapshot id: the name and lifetime are set on the new sandbox.
  const patch: SandboxUpdate = {};
  if (options.name) patch.name = options.name;
  const ttl = ttlOf(options.timeout);
  if (ttl !== undefined) patch.ttl_seconds = ttl;
  if (Object.keys(patch).length > 0) {
    try {
      await sandbox.client.sandboxes.update(sandbox.id, patch);
    } catch (error) {
      // A sandbox without the name or lifetime it was asked for is not what create promised.
      await sandbox.client.sandboxes.delete(sandbox.id).catch(() => undefined);
      throw error;
    }
  }
  return sandbox;
}

/** Runs `task` over `items`, FILE_CHUNKS_IN_FLIGHT at a time; throws the first failure once every started task has settled. */
async function inFlight<T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  let failure: unknown;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++];
      try {
        await task(item);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FILE_CHUNKS_IN_FLIGHT, items.length) }, worker));
  if (failed) throw failure;
}

/**
 * A whole file. One request answers a small file; a bigger one is read in parallel windows, since one request is one
 * stream, and the API refuses a whole-file download past its size limit (413) but serves any file in ranges.
 */
async function readBytes(sandbox: PlatinumSandbox, path: string): Promise<Uint8Array> {
  const first = await sandbox.files.readRange(path, { offset: 0, length: FILE_CHUNK_BYTES });
  if (first.eof || first.data.byteLength >= first.totalBytes) return first.data;
  const bytes = new Uint8Array(first.totalBytes);
  bytes.set(first.data);
  const offsets: number[] = [];
  for (let offset = first.data.byteLength; offset < first.totalBytes; offset += FILE_CHUNK_BYTES) offsets.push(offset);
  await inFlight(offsets, async (offset) => {
    const length = Math.min(FILE_CHUNK_BYTES, first.totalBytes - offset);
    const window = await sandbox.files.readRange(path, { offset, length });
    // A short window means the file shrank while it was read: the gap would come back as zeros.
    if (window.data.byteLength !== length) throw new Error(`${path} changed while it was being read`);
    bytes.set(window.data, offset);
  });
  return bytes;
}

/** A whole file. A big one goes up in parallel parts, hidden siblings of `path`, joined in the guest by one exec. */
async function writeBytes(sandbox: PlatinumSandbox, path: string, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength <= 2 * FILE_CHUNK_BYTES) {
    await sandbox.files.write(path, bytes);
    return;
  }
  const dir = path.slice(0, path.lastIndexOf('/') + 1);
  const tag = Math.random().toString(36).slice(2, 10);
  const parts: Array<{ path: string; bytes: Uint8Array }> = [];
  for (let offset = 0; offset < bytes.byteLength; offset += FILE_CHUNK_BYTES) {
    parts.push({ path: `${dir}.ptpart-${tag}-${parts.length}`, bytes: bytes.subarray(offset, offset + FILE_CHUNK_BYTES) });
  }
  const partPaths = parts.map((part) => part.path);
  try {
    await inFlight(parts, (part) => sandbox.files.write(part.path, part.bytes));
  } catch (error) {
    await sandbox.exec(['rm', '-f', '--', ...partPaths]).catch(() => undefined);
    throw error;
  }
  const joined = await sandbox.exec(['sh', '-c', JOIN_PARTS, 'sh', path, ...partPaths], { timeoutMs: MAX_EXEC_TIMEOUT_MS });
  if (joined.exit_code !== 0) {
    throw new Error(`Joining ${parts.length} parts of ${path} failed (exit ${joined.exit_code}): ${joined.stderr || joined.error || ''}`.trim());
  }
}

function wrapCommand(command: string, options?: RunCommandOptions): string {
  let cmd = command;
  if (options?.env && Object.keys(options.env).length > 0) {
    const exports = Object.entries(options.env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `export ${key}="${escapeShellArg(value)}"`;
    });
    cmd = `${exports.join(' && ')} && ${cmd}`;
  }
  if (options?.cwd) cmd = `cd "${escapeShellArg(options.cwd)}" && ${cmd}`;
  // A plain `&` job ends with the exec call; setsid and closed stdio keep it running.
  if (options?.background) cmd = `setsid nohup sh -c "${escapeShellArg(cmd)}" >/dev/null 2>&1 </dev/null &`;
  return cmd;
}

function infoStatus(state: SandboxState['state']): InstanceInfo['status'] {
  if (state === 'failed-provision' || state === 'failed-start' || state === 'lost') return 'error';
  if (state === 'stopping' || state === 'stopped' || state === 'archiving' || state === 'archived' || state === 'deleted') return 'stopped';
  return 'running';
}

function volumeInfo(volume: PlatinumVolume): PlatinumVolumeInfo {
  return { id: volume.id, name: volume.name, native: volume };
}

export const platinum = defineProvider<PlatinumSandbox, PlatinumConfig, never, PlatinumSnapshot, PlatinumVolumeInfo>({
  name: 'platinum',
  sizes: (_config, profile, options) => {
    if (options?.ram_mb !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Platinum ram_mb');
    }
    if (!SIZE_CLASSES.has(profile.sizeClass)) {
      return { status: 'unknown', reason: `No ${profile.sizeClass} mapping is declared for Platinum; pass cpu and ram_mb instead.` };
    }
    return { status: 'supported', nativeOptions: { cpu: profile.vcpus, ram_mb: profile.memoryMiB } };
  },
  methods: {
    instances: {
      create: async (config: PlatinumConfig, options?: CreateInstanceOptions) => {
        const client = clientOf(config);
        const sandbox = options?.snapshotId
          ? await createFromSnapshot(config, client, options)
          : await client.sandboxes.create(specOf(config, options), {
            waitForRunning: true,
            waitTimeoutMs: config.timeout,
            signal: options?.signal,
          });
        remember(sandboxOrigins, sandbox.id, sandbox.client.apiUrl);
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config: PlatinumConfig, sandboxId: string) => {
        const client = clientOf(config);
        try {
          const row = await client.sandboxes.get(sandboxId);
          return row.state === 'deleted' ? null : { instance: handleOf(client, row), instanceId: row.id };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },

      list: async (config: PlatinumConfig) => {
        const client = clientOf(config);
        const results: Array<{ instance: PlatinumSandbox; instanceId: string }> = [];
        for await (const row of client.sandboxes.iterate()) {
          if (row.state !== 'deleted') results.push({ instance: handleOf(client, row), instanceId: row.id });
        }
        return results;
      },

      destroy: async (config: PlatinumConfig, sandboxId: string) => {
        try {
          // Straight to the sandbox's own control plane when this process has seen it; one DELETE, no teardown wait.
          await clientOf(config).forOrigin(sandboxOrigins.get(sandboxId)).sandboxes.delete(sandboxId);
        } catch (error) {
          // Already gone is what destroy asked for.
          if (!(error instanceof NotFoundError)) throw error;
        }
        sandboxOrigins.delete(sandboxId);
      },

      runCommand: async (sandbox: PlatinumSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        const result = await sandbox.exec(wrapCommand(command, options), { timeoutMs: options?.timeout });
        return {
          stdout: result.stdout,
          stderr: result.stderr || result.error || '',
          exitCode: result.exit_code,
          durationMs: Date.now() - startTime,
        };
      },

      getInfo: async (sandbox: PlatinumSandbox): Promise<InstanceInfo> => {
        const state = await sandbox.refresh();
        const expiresAt = state.expires_at ? Date.parse(state.expires_at) : NaN;
        return {
          id: state.id,
          provider: 'platinum',
          status: infoStatus(state.state),
          createdAt: new Date(state.createdAt),
          // The hard lifetime (`ttl_seconds`) when one was set; otherwise none, and idle stop is `autoStopMinutes`.
          timeout: Number.isFinite(expiresAt) ? Math.max(0, expiresAt - Date.parse(state.createdAt)) : 0,
          metadata: {
            state: state.state,
            templateId: state.templateId,
            ...(state.templateName && { templateName: state.templateName }),
            region: state.region,
            cpu: state.cpu,
            ramMb: state.ramMb,
            diskGb: state.diskGb,
            ...(state.autoStopMinutes !== undefined && { autoStopMinutes: state.autoStopMinutes }),
            ...(state.expires_at && { expiresAt: state.expires_at }),
          },
        };
      },

      getUrl: async (sandbox: PlatinumSandbox, urlOptions: { port: number; protocol?: string }): Promise<string> => {
        // A private exposure's URL carries its own token, so it opens directly.
        const url = sandbox.exposedUrl(urlOptions.port) ?? (await sandbox.expose(urlOptions.port)).url;
        return urlOptions.protocol ? url.replace(/^https?:\/\//, `${urlOptions.protocol}://`) : url;
      },

      getInstance: (sandbox: PlatinumSandbox): PlatinumSandbox => sandbox,

      // Pause is Platinum's stop: memory, processes and disk are kept, and resume continues them. Each is one call
      // that the API holds until the sandbox is `stopped` / `running`.
      pause: async (sandbox: PlatinumSandbox): Promise<void> => {
        await sandbox.pause({ waitTimeoutMs: LIFECYCLE_WAIT_MS });
      },
      resume: async (sandbox: PlatinumSandbox): Promise<void> => {
        await sandbox.resume({ waitTimeoutMs: LIFECYCLE_WAIT_MS });
      },
      pauseCapabilities: { memory: true },

      // Platinum's files API: one request per file (or per window/part of a big one), instead of the shell fallback.
      filesystem: {
        readFile: async (sandbox: PlatinumSandbox, path: string): Promise<string> => new TextDecoder().decode(await readBytes(sandbox, path)),
        writeFile: async (sandbox: PlatinumSandbox, path: string, content: string): Promise<void> => {
          await writeBytes(sandbox, path, new TextEncoder().encode(content));
        },
        mkdir: async (sandbox: PlatinumSandbox, path: string): Promise<void> => { await sandbox.files.mkdir(path); },
        readdir: async (sandbox: PlatinumSandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(path);
          return entries.map((entry) => ({ name: entry.name, type: entry.is_dir ? 'directory' as const : 'file' as const, size: entry.size }));
        },
        exists: async (sandbox: PlatinumSandbox, path: string): Promise<boolean> => sandbox.files.exists(path),
        remove: async (sandbox: PlatinumSandbox, path: string): Promise<void> => {
          try {
            await sandbox.files.delete(path, { recurse: true });
          } catch (error) {
            if (!(error instanceof NotFoundError)) throw error;
          }
        },
      },
    },

    snapshot: {
      // Disk snapshots: the root filesystem, not memory (a restore cold-boots, so tmpfs /tmp comes back empty, and a
      // sandbox from a snapshot carries none of the source's volume mounts). The source keeps running, and one
      // snapshot restores into any number of sandboxes. create returns once the snapshot's row exists, which is
      // when it can be restored: the API answers when the host is done (or `in_progress`, which create waits out).
      capabilities: {
        scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', excludes: ['/tmp'], fork: true, readiness: 'immediate',
      },

      create: async (config: PlatinumConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<PlatinumSnapshot> => {
        const source = await ownerHandle(clientOf(config), instanceId);
        const snapshot = await source.snapshot();
        if (snapshot.state === 'in_progress') await waitForSnapshot(source.client, snapshot.id);
        remember(snapshotOrigins, snapshot.id, source.client.apiUrl);
        return {
          id: snapshot.id,
          provider: 'platinum',
          createdAt: new Date(),
          // Platinum snapshots have no name or metadata of their own: these are the caller's, echoed.
          metadata: {
            ...(options?.name && { name: options.name }),
            ...options?.metadata,
            sandboxId: instanceId,
            sizeBytes: snapshot.size_bytes,
            tookMs: snapshot.took_ms,
          },
        };
      },

      list: async (config: PlatinumConfig, options?: ListSnapshotsOptions): Promise<PlatinumSnapshot[]> => {
        const client = clientOf(config);
        const instanceId = options?.instanceId ?? options?.sandboxId;
        // The API lists snapshots per sandbox, so the organization's list walks its sandboxes.
        const sources: PlatinumSandbox[] = [];
        if (instanceId) {
          sources.push(await ownerHandle(client, instanceId));
        } else {
          for await (const row of client.sandboxes.iterate()) {
            if (row.state !== 'deleted') sources.push(handleOf(client, row));
          }
        }
        const snapshots: PlatinumSnapshot[] = [];
        await inFlight(sources, async (source) => {
          let rows: SandboxSnapshotRow[];
          try {
            rows = await source.listSnapshots();
          } catch (error) {
            // Deleted since it was listed.
            if (!instanceId && error instanceof NotFoundError) return;
            throw error;
          }
          for (const row of rows) {
            remember(snapshotOrigins, row.id, source.client.apiUrl);
            snapshots.push(snapshotOf(row));
          }
        });
        snapshots.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return options?.limit ? snapshots.slice(0, options.limit) : snapshots;
      },

      delete: async (config: PlatinumConfig, snapshotId: string): Promise<void> => {
        const client = await snapshotClient(clientOf(config), snapshotId);
        try {
          await client.snapshots.delete(snapshotId);
        } catch (error) {
          // Already gone is what delete asked for.
          if (!(error instanceof NotFoundError)) throw error;
        }
        snapshotOrigins.delete(snapshotId);
      },
    },

    volume: {
      create: async (config: PlatinumConfig, options: CreateVolumeOptions): Promise<PlatinumVolumeInfo> => {
        return volumeInfo(await clientOf(config).volumes.create(options.name));
      },

      get: async (config: PlatinumConfig, volumeIdOrName: string): Promise<PlatinumVolumeInfo | null> => {
        try {
          return volumeInfo(await clientOf(config).volumes.get(volumeIdOrName));
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },

      list: async (config: PlatinumConfig, options?: ListVolumesOptions): Promise<PlatinumVolumeInfo[]> => {
        const volumes: PlatinumVolumeInfo[] = [];
        for await (const volume of clientOf(config).volumes.list({ limit: options?.limit })) {
          volumes.push(volumeInfo(volume));
          if (options?.limit && volumes.length >= options.limit) break;
        }
        return volumes;
      },

      delete: async (config: PlatinumConfig, volumeIdOrName: string): Promise<void> => {
        // A destroyed sandbox's mount is released moments after destroy returns; until then the volume is busy (409).
        await withVolumeSettle(() => clientOf(config).volumes.delete(volumeIdOrName, { missingOk: true }));
      },
    },
  },
});

export type { PlatinumSandbox };
