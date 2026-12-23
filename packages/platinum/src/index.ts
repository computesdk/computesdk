/**
 * Platinum Provider - Factory-based Implementation
 *
 * MicroVM sandboxes on Platinum (https://www.platinum.dev/docs) through the
 * `@platinum-dev/sdk` client. CPU and memory are set per create, so every
 * standard size boots from the same template.
 */

import {
  DEFAULT_API_URL, KNOWN_REGIONAL_HOSTS, NotFoundError, Platinum, PlatinumError, Sandbox as PlatinumSandbox,
  VolumeBusyError, VolumeMountSpec,
} from '@platinum-dev/sdk';
import type {
  SandboxSnapshotRow, SandboxSpec, SandboxState, SandboxUpdate, SnapshotResult, VolumeData, VolumeMountInput,
} from '@platinum-dev/sdk';
import { defineProvider, escapeShellArg, extendFromNowMs, InstanceSizeError, resolveVolumeRef, withVolumeSettle } from '@computesdk/provider';

import type {
  CommandResult, CreateInstanceOptions, CreateSnapshotOptions, CreateTemplateOptions, CreateVolumeOptions, FileEntry,
  InstanceInfo, ListSnapshotsOptions, ListTemplatesOptions, ListVolumesOptions, RunCommandOptions, VolumeMount,
} from '@computesdk/provider';

export interface PlatinumConfig {
  /** Platinum API key - if not provided, will fallback to PLATINUM_API_KEY, then PT_TOKEN environment variables */
  apiKey?: string;
  /** API base URL - if not provided, PLATINUM_API_URL / PT_API_URL, then https://api.platinum.dev */
  apiUrl?: string;
  /** Template to boot when a create names neither `templateId` nor `image`. Platinum's own default is `pt-base`. */
  template?: string;
  /** How long create waits for the sandbox to reach `running`, in ms (default 60000; 120000 from a snapshot) */
  timeout?: number;
  /**
   * The type of a volume `volume.create` makes when its options name none (default `block`). On a `block`
   * volume each mount is its own copy at disk speed, and changes move between mounts as commits (a mount
   * commits in the background). `sharedfs` is one live file system every mount sees at once, with locks across
   * sandboxes, at network file-system speed.
   */
  volumeType?: 'block' | 'sharedfs';
}

/** A disk snapshot, as `snapshot.create` and `snapshot.list` return it. */
export interface PlatinumSnapshot {
  id: string;
  provider: 'platinum';
  createdAt: Date;
  metadata: Record<string, unknown>;
}

/**
 * A template build from a Docker image (POST /v1/templates/from-image). Fields beyond these go to the API as given,
 * so a new build field needs no change here.
 */
export interface PlatinumCreateTemplateOptions extends CreateTemplateOptions {
  /** The image to build from; pin a tag, e.g. `node:22-slim`. Required. */
  image?: string;
  /** What runs at boot: `'none'` by default here (sandboxes run commands), or a command such as a server. */
  entrypoint?: string;
  version?: string;
  default_cpu?: number;
  default_ram_mb?: number;
  default_disk_gb?: number;
  size_mb?: number;
}

/** A template, as `template.create` and `template.list` return it. */
export interface PlatinumTemplate {
  id: string;
  name: string;
  provider: 'platinum';
  /** `ready`, `building` or `failed`. */
  state: string;
  version?: string;
  image?: string;
  region?: string;
  defaultCpu?: number;
  defaultRamMb?: number;
  defaultDiskGb?: number;
  /** A template every organization can use, such as `pt-base`. */
  global: boolean;
  createdAt?: Date;
}

/** A volume, as `volume.create`, `get` and `list` return it; `native` is the API's volume object. */
export interface PlatinumVolumeInfo {
  id: string;
  name: string;
  native: VolumeData;
}

/**
 * ComputeSDK's own create options (CreateInstanceOptions): mapped onto Platinum's spec below, or read by ComputeSDK
 * itself, and never sent as they are. Every other option is Platinum's own and goes to POST /v1/sandboxes untouched,
 * so a Platinum create field needs no change here. `runtime` is ComputeSDK's language runtime, not Platinum's
 * execution backend of the same name. Of the resource names, `cpu` is Platinum's and passes through; the rest are
 * other providers' (Platinum's are cpu, ram_mb and disk_gb).
 */
const COMPUTESDK_OPTIONS = new Set([
  'timeout', 'templateId', 'snapshotId', 'metadata', 'envs', 'name', 'image', 'volumes', 'signal',
  'sizeClass', 'regionClass', 'regionMode', 'ephemeral', 'runtime', 'egress', 'namespace', 'directory',
  'sandboxId', 'instanceId', 'provider', 'kind',
  'cpuLimit', 'cpus', 'vcpus', 'memory', 'memoryMiB', 'memMiB', 'memoryMb', 'diskMiB', 'diskMb',
  'resources', 'launch_parameters', 'deploymentPlan', 'size', 'vmTier',
]);

/** Platinum's own create options, as given. */
function platinumOptionsOf(options: CreateInstanceOptions): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).filter(([key, value]) => !COMPUTESDK_OPTIONS.has(key) && value !== undefined));
}

/** ComputeSDK options a sandbox from a snapshot cannot take: it boots the snapshot's disk, at its source's size, on the host that holds it. */
const NOT_FROM_SNAPSHOT = ['templateId', 'image', 'envs', 'metadata', 'volumes'] as const;
/** Platinum options a sandbox from a snapshot takes: the ones PATCH /v1/sandboxes/:id sets. Any other is refused. */
const PATCHED_FROM_SNAPSHOT = new Set(['ttl_seconds', 'auto_resume']);

const SIZE_CLASSES = new Set(['sm', 'md', 'lg', 'xl']);

/** A ranged read's window. */
const FILE_WINDOW_BYTES = 16 * 1024 * 1024;
/** Windows of one file, or sandboxes of one snapshot listing, in flight at once. */
const IN_FLIGHT = 8;
/** Reads of a file that changes while it is read, before readFile gives up. */
const FILE_READ_ATTEMPTS = 3;

/** `ttl_seconds` bounds the API accepts: a hard lifetime is "60..86400" s (@platinum-dev/sdk index.d.ts `ttl_seconds`). */
const TTL_MIN_S = 60;
const TTL_MAX_S = 86_400;

/**
 * One foreground command is one buffered POST /v1/sandboxes/:id/exec (@platinum-dev/sdk 0.13.7
 * dist/index.js `PlatinumSandbox.exec`): `timeoutMs` defaults to 30 000, and the API clamps a longer one
 * to `MAX_EXEC_TIMEOUT_MS = 85000` (dist/index.d.ts), past which the result comes back timed out.
 */
const PLATINUM_COMMAND_LIMIT = { maxMs: 85_000, defaultMs: 30_000 } as const;

/** How long create waits for a sandbox from a snapshot to reach `running`, unless `config.timeout` says otherwise. */
const RESTORE_WAIT_MS = 120_000;
/** The longest the API holds a create, pause or resume for its `wait_for_state`. */
const SERVER_WAIT_MAX_MS = 60_000;
/** How long pause and resume wait for `stopped` / `running` (the API holds each call up to 60 s, then the SDK polls). */
const LIFECYCLE_WAIT_MS = 120_000;

/**
 * POST /v1/sandboxes/:id/snapshot answers once the host is done, holding the request up to 180 s. The request must
 * outlast that hold: it is not retried, since a resend would take a second snapshot.
 */
const SNAPSHOT_REQUEST_TIMEOUT_MS = 210_000;
/** A snapshot that outlasts the hold is the host's to finish within its command's 15 min limit. */
const SNAPSHOT_COMMAND_LIMIT_MS = 15 * 60_000;
const SNAPSHOT_POLL_MS = 3_000;

/** How long template.create waits for a build to end `ready` or `failed`. */
const TEMPLATE_BUILD_WAIT_MS = 15 * 60_000;
const TEMPLATE_POLL_MS = 2_000;

/*
 * Snapshot rows are regional: each region's control plane keeps the rows of its own sandboxes. The calls that name
 * a snapshot by id alone (POST /v1/sandboxes/from-snapshot, GET and DELETE /v1/sandboxes/snapshots/:id) are served
 * by whichever control plane receives them; unlike /v1/sandboxes/:id/*, nothing forwards them to the owner, and the
 * SDK's regional routing learns where sandbox ids live, not snapshot ids. A snapshot of a us-east sandbox sent to the
 * default host is a 404. So, with the hosted API, this process remembers the API origin of each sandbox it sees (a
 * snapshot lives where its sandbox does) and of each snapshot it takes or lists, and asks each regional host about
 * one it has not seen (snapshotClient).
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
  const apiUrl = (config.apiUrl || env?.PLATINUM_API_URL || env?.PT_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
  // Regional routing is for the hosted API alone. Set here, so PLATINUM_REGIONAL_ROUTING cannot turn it on for another
  // deployment (it can still turn it off for the hosted API; so can PLATINUM_REGIONAL_CREATES for creates).
  return new Platinum({ token, apiUrl, regionalRouting: apiUrl === DEFAULT_API_URL });
}

/** Only the hosted API has regional hosts. Any other deployment gets every call at its own apiUrl, so its key never leaves it. */
function isHosted(client: Platinum): boolean {
  return client.apiUrl === DEFAULT_API_URL;
}

/** `client` addressed at a sandbox's or snapshot's own control plane, with the hosted API. */
function at(client: Platinum, origin: string | null | undefined): Platinum {
  return isHosted(client) ? client.forOrigin(origin) : client;
}

/**
 * ComputeSDK's `timeout` (ms) as Platinum's hard lifetime, `ttl_seconds`: the sandbox is deleted that long after it
 * is created, never sooner than asked (whole seconds, rounded up; at least Platinum's documented 60 s). A ttl past Platinum's
 * 24 h is sent as is, for the API to judge.
 */
function ttlOf(timeoutMs: unknown): number | undefined {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  return Math.max(TTL_MIN_S, Math.ceil(timeoutMs / 1000));
}

/**
 * The sandbox's hard deadline, `expires_at` ("When a sandbox with a hard lifetime (`ttl_seconds`) is deleted;
 * null or absent without one", @platinum-dev/sdk index.d.ts), read fresh, as epoch ms; null without one.
 */
async function expiresAtOf(sandbox: PlatinumSandbox): Promise<number | null> {
  const state = await sandbox.refresh();
  if (!state.expires_at) return null;
  const at = Date.parse(state.expires_at);
  if (!Number.isFinite(at)) throw new Error(`Platinum answered an unreadable expires_at for sandbox ${sandbox.id}: ${state.expires_at}`);
  return at;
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

/** Maps ComputeSDK's create options onto Platinum's sandbox spec, then adds Platinum's own options as given. */
function specOf(config: PlatinumConfig, options: CreateInstanceOptions = {}): SandboxSpec {
  const spec: Record<string, unknown> = {};
  // A string is an image ref; an object is Platinum's inline image spec, sent as it is.
  if (typeof options.image === 'string') spec.image = { base_image: options.image };
  else if (options.image && typeof options.image === 'object') spec.image = options.image;
  // Sending both lets the API refuse the pair (400) rather than one being dropped silently.
  const template = options.templateId ?? (spec.image ? undefined : config.template);
  if (template) spec.template = template;
  if (options.name) spec.name = options.name;
  if (options.envs && Object.keys(options.envs).length > 0) spec.env = options.envs;
  if (options.metadata) spec.metadata = options.metadata;
  const volumes = volumesOf(options.volumes);
  if (volumes) spec.volumes = volumes;
  const ttl = ttlOf(options.timeout);
  if (ttl !== undefined) spec.ttl_seconds = ttl;
  // After the mapped fields: a Platinum option of the same name (`ttl_seconds`, `env`) is the caller's last word.
  return { ...spec, ...platinumOptionsOf(options) } as SandboxSpec;
}

function isGiven(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== 'object' || Object.keys(value).length > 0;
}

/** A sandbox handle pinned to the control plane that owns it, as `sandboxes.connect` builds one. */
function handleOf(client: Platinum, row: SandboxState): PlatinumSandbox {
  const handle = new PlatinumSandbox(at(client, row.api_url), row.id, {
    state: row.state, name: row.name, hostId: row.hostId, placedPool: row.placedPool ?? null,
  });
  remember(sandboxOrigins, row.id, handle.client.apiUrl);
  return handle;
}

/** A handle on the control plane that owns the sandbox and its snapshots; one GET when this process has not seen it. */
async function ownerHandle(client: Platinum, sandboxId: string): Promise<PlatinumSandbox> {
  const origin = sandboxOrigins.get(sandboxId);
  return origin ? new PlatinumSandbox(at(client, origin), sandboxId) : handleOf(client, await client.sandboxes.get(sandboxId));
}

/** The hosted region an API origin serves, or undefined for any other host (a self-hosted API: not checked). */
function regionOfOrigin(origin: string): string | undefined {
  for (const [name, host] of Object.entries(KNOWN_REGIONAL_HOSTS)) if (host === origin) return name;
  return origin === DEFAULT_API_URL ? 'eu-west' : undefined;
}

/** The client for the control plane that holds a snapshot (see the note on snapshotOrigins). */
async function snapshotClient(client: Platinum, snapshotId: string): Promise<Platinum> {
  const known = snapshotOrigins.get(snapshotId);
  if (known) return at(client, known);
  if (!isHosted(client)) return client;
  // forOrigin returns one client per origin (the default host's is `client` itself).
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A snapshot the API answered `in_progress` (it outlasted the API's hold) can be restored once its row exists. The
 * API reports nothing about such a snapshot until then, so the source sandbox's state is the only early sign of a
 * failure: a snapshot of a sandbox that is gone or failed does not complete.
 */
async function waitForSnapshot(source: PlatinumSandbox, snapshotId: string, startedAt: number): Promise<void> {
  const deadline = startedAt + SNAPSHOT_COMMAND_LIMIT_MS;
  for (;;) {
    await sleep(SNAPSHOT_POLL_MS);
    try {
      await source.client.snapshots.get(snapshotId);
      return;
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    const state = await source.refresh().then((row) => row.state, (error) => {
      if (error instanceof NotFoundError) return 'deleted' as const;
      throw error;
    });
    if (state === 'deleted' || infoStatus(state) === 'error') {
      throw new Error(`Platinum snapshot ${snapshotId} of ${source.id} cannot complete: the sandbox is ${state}.`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Platinum snapshot ${snapshotId} of ${source.id} was not recorded ${SNAPSHOT_COMMAND_LIMIT_MS / 60_000} min after it was ` +
          'requested: its host did not finish it, and the API gives no reason for a snapshot past its 180 s hold.',
      );
    }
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

/**
 * A new sandbox from a snapshot, deleted again if anything after its POST fails, so no sandbox is left behind. With a
 * name or lifetime to set, the POST returns at once and the PATCH follows before the boot is awaited, so the sandbox
 * has its lifetime from the start. Without one, the API holds the POST until the sandbox runs: one round trip.
 */
async function createFromSnapshot(config: PlatinumConfig, client: Platinum, options: CreateInstanceOptions): Promise<PlatinumSandbox> {
  // `region` places a new sandbox, and a restore is placed where its snapshot is: one that names the snapshot's own
  // region is satisfied as is (a config that pins every create to a region restores its own snapshots), one that
  // names another is refused below, before anything is made.
  const { region, ...platinumOptions } = platinumOptionsOf(options);
  const refused = [
    ...NOT_FROM_SNAPSHOT.filter((key) => isGiven(options[key])),
    ...Object.keys(platinumOptions).filter((key) => !PATCHED_FROM_SNAPSHOT.has(key)),
  ];
  if (refused.length > 0) {
    throw new Error(
      `Platinum creates a sandbox from a snapshot with the snapshot's disk and its source's size, on the host that holds it; ` +
        `${refused.join(', ')} cannot be combined with snapshotId.`,
    );
  }
  // POST /v1/sandboxes/from-snapshot takes only the snapshot id: the name and lifetime are set on the new sandbox.
  const patch: SandboxUpdate = {};
  if (options.name) patch.name = options.name;
  const ttl = ttlOf(options.timeout);
  if (ttl !== undefined) patch.ttl_seconds = ttl;
  Object.assign(patch, platinumOptions);
  const patching = Object.keys(patch).length > 0;

  const snapshotId = options.snapshotId as string;
  const from = await snapshotClient(client, snapshotId);
  if (region !== undefined) {
    // Only a snapshot whose control plane was found has a region to compare. One no region has (a typo, a deleted
    // id) falls back to the default client, which says nothing about where it is: the restore's 404 answers it.
    const held = snapshotOrigins.has(snapshotId) ? regionOfOrigin(from.apiUrl) : undefined;
    if (typeof region !== 'string' || (held !== undefined && held !== region)) {
      throw new Error(
        `Platinum restores a snapshot where it is: snapshot ${snapshotId} is in ${held ?? 'another region'}, ` +
          `so region ${String(region)} cannot be combined with this snapshotId.`,
      );
    }
  }
  const waitMs = config.timeout ?? RESTORE_WAIT_MS;
  const serverWaitMs = Math.min(waitMs, SERVER_WAIT_MAX_MS);
  const startedAt = Date.now();
  const created = await from.request<{ id: string; state: SandboxState['state'] }>(
    'POST', '/v1/sandboxes/from-snapshot', { snapshot_id: snapshotId },
    patching
      ? { signal: options.signal }
      : { query: { wait_for_state: 'running', wait_timeout_ms: serverWaitMs }, timeoutMs: serverWaitMs + 30_000, signal: options.signal },
  );
  // The new sandbox is on the snapshot's host, so on `from`'s control plane.
  const sandbox = new PlatinumSandbox(from, created.id, { state: created.state });
  try {
    if (patching) await from.sandboxes.update(created.id, patch);
    if (created.state !== 'running') {
      await sandbox.waitState('running', { timeoutMs: Math.max(0, startedAt + waitMs - Date.now()), signal: options.signal });
    }
  } catch (error) {
    await from.sandboxes.delete(created.id).catch(() => undefined);
    throw error;
  }
  return sandbox;
}

/** Runs `task` over `items`, IN_FLIGHT at a time; throws the first failure once every started task has settled. */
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
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, items.length) }, worker));
  if (failed) throw failure;
}

/**
 * One read of a whole file, or null when it changed while being read. A small file is one request; a bigger one is
 * read in parallel windows, since one request is one stream, and the API refuses a whole-file download past its size
 * limit (413) but serves any file in ranges. Every window reports the file's size: one that differs from the first
 * (the file grew or shrank) or a short window means the windows do not add up to one version of the file.
 */
async function readOnce(sandbox: PlatinumSandbox, path: string): Promise<Uint8Array | null> {
  const first = await sandbox.files.readRange(path, { offset: 0, length: FILE_WINDOW_BYTES });
  if (first.eof || first.data.byteLength >= first.totalBytes) return first.data;
  const bytes = new Uint8Array(first.totalBytes);
  bytes.set(first.data);
  const offsets: number[] = [];
  for (let offset = first.data.byteLength; offset < first.totalBytes; offset += FILE_WINDOW_BYTES) offsets.push(offset);
  let changed = false;
  await inFlight(offsets, async (offset) => {
    if (changed) return;
    const length = Math.min(FILE_WINDOW_BYTES, first.totalBytes - offset);
    const window = await sandbox.files.readRange(path, { offset, length });
    if (window.totalBytes !== first.totalBytes || window.data.byteLength !== length) changed = true;
    else bytes.set(window.data, offset);
  });
  return changed ? null : bytes;
}

async function readBytes(sandbox: PlatinumSandbox, path: string): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    const bytes = await readOnce(sandbox, path);
    if (bytes) return bytes;
    if (attempt >= FILE_READ_ATTEMPTS) throw new Error(`${path} changed while it was read, ${FILE_READ_ATTEMPTS} times in a row.`);
  }
}

/**
 * Whether a refused volume delete waits on something that does not let go by itself. A volume that is a sandbox's
 * root or exclusive disk is freed only by deleting that sandbox; a mounted one (volume_busy) is released moments
 * after its sandbox is destroyed, which is worth waiting for, but stays mounted while its sandbox exists.
 */
async function volumeHeld(client: Platinum, error: unknown): Promise<boolean> {
  if (!(error instanceof PlatinumError)) return false;
  if (error.code === 'volume_in_use' || error.code === 'root_volume_in_use') return true;
  if (!(error instanceof VolumeBusyError)) return false;
  const sandboxIds = new Set(error.mounts.map((mount) => (mount as { sandbox_id?: unknown }).sandbox_id).filter((id): id is string => typeof id === 'string'));
  for (const sandboxId of sandboxIds) {
    try {
      if ((await client.sandboxes.get(sandboxId)).state !== 'deleted') return true;
    } catch (lookup) {
      if (!(lookup instanceof NotFoundError)) throw lookup;
    }
  }
  return false;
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

function templateOf(row: Record<string, unknown>): PlatinumTemplate {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const count = (value: unknown) => (typeof value === 'number' ? value : undefined);
  return {
    id: String(row.id),
    name: String(row.name),
    provider: 'platinum',
    state: String(row.state),
    version: text(row.version),
    image: text(row.image),
    region: text(row.region),
    defaultCpu: count(row.defaultCpu),
    defaultRamMb: count(row.defaultRamMb),
    defaultDiskGb: count(row.defaultDiskGb),
    global: typeof row.global === 'boolean' ? row.global : row.orgId === null,
    ...(text(row.createdAt) && { createdAt: new Date(text(row.createdAt) as string) }),
  };
}

type VolumeCreateOpts = NonNullable<Parameters<Platinum['volumes']['create']>[1]>;

/**
 * Platinum's options for `volume.create`. Its own `type`, `syncMode`, `retention` and `source` pass through. A create
 * that names no type gets `config.volumeType`, else `block`; one with `syncMode` or `retention` and no type is left to
 * the API, which makes it block (`sharedfs` with either is a 400), so `config.volumeType` does not apply to it.
 */
function volumeCreateOptions(config: PlatinumConfig, options: CreateVolumeOptions): VolumeCreateOpts {
  const { type, syncMode, retention, source } = options as Partial<VolumeCreateOpts>;
  const out: VolumeCreateOpts = {};
  if (syncMode) out.syncMode = syncMode;
  if (retention) out.retention = retention;
  if (source) out.source = source;
  const blockByItself = Boolean(syncMode || retention);
  const named = type || (blockByItself ? undefined : config.volumeType);
  if (named) {
    if (named !== 'block' && named !== 'sharedfs') throw new Error(`Unknown Platinum volume type "${String(named)}": use "block" or "sharedfs".`);
    out.type = named;
  } else if (!blockByItself) out.type = 'block';
  return out;
}

/**
 * How long a create that mounts a volume waits out 409 `volume_flushing`. That is the answer when a sandbox destroyed
 * just before (one DELETE, no wait) is still saving its last writes to the volume, after the API has already held the
 * create 15 s for them. The API refuses the mount before any sandbox exists, so the create is sent again after the
 * `retry_after` it names.
 */
const VOLUME_FLUSH_WAIT_MS = 60_000;

async function retryWhileFlushing<T>(create: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const end = Date.now() + VOLUME_FLUSH_WAIT_MS;
  for (;;) {
    try {
      return await create();
    } catch (error) {
      if (!(error instanceof PlatinumError) || error.code !== 'volume_flushing' || signal?.aborted) throw error;
      const asked = Number((error.body as { retry_after?: unknown } | null | undefined)?.retry_after);
      const wait = Math.min(Number.isFinite(asked) && asked > 0 ? asked * 1000 : 2_000, end - Date.now());
      if (wait <= 0) throw error;
      await sleep(wait);
    }
  }
}

/** Plain data: the SDK's `Volume` handle carries the client, and with it the API key. */
function volumeInfo(volume: { toJSON(): VolumeData }): PlatinumVolumeInfo {
  const native = volume.toJSON();
  return { id: native.id, name: native.name, native };
}

export const platinum = defineProvider<PlatinumSandbox, PlatinumConfig, PlatinumTemplate, PlatinumSnapshot, PlatinumVolumeInfo>({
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
        let sandbox: PlatinumSandbox;
        if (options?.snapshotId) {
          sandbox = await createFromSnapshot(config, client, options);
        } else {
          // One POST that the API holds until the sandbox runs (?wait_for_state=running).
          const spec = specOf(config, options);
          const created = await retryWhileFlushing(() => client.sandboxes.create(spec, {
            waitForRunning: true,
            waitTimeoutMs: config.timeout,
            signal: options?.signal,
          }), options?.signal);
          // The SDK pins the handle to the sandbox's own control plane; only the hosted API has others.
          sandbox = isHosted(client)
            ? created
            : new PlatinumSandbox(client, created.id, { state: 'running', name: created.name, hostId: created.hostId, placedPool: created.placedPool });
        }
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
        const client = clientOf(config);
        try {
          // Straight to the sandbox's own control plane when this process has seen it; one DELETE, no teardown wait.
          await at(client, sandboxOrigins.get(sandboxId)).sandboxes.delete(sandboxId);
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
        let stopped: { state: string; memory_saved?: boolean | null };
        try {
          stopped = await sandbox.stop({ waitTimeoutMs: LIFECYCLE_WAIT_MS });
        } catch (error) {
          if (error instanceof PlatinumError && error.code === 'sandbox_not_running') {
            const state = (error.body as { state?: unknown } | undefined)?.state;
            throw new Error(`Platinum sandbox ${sandbox.id} is ${typeof state === 'string' ? state : 'not running'}; only a running sandbox can be paused.`);
          }
          throw error;
        }
        // The capability below promises memory: a stop whose host kept only the disk did not deliver it.
        if (stopped.memory_saved === false) {
          throw new Error(`Platinum stopped sandbox ${sandbox.id}, but its host saved only the disk: its processes are gone, and resume cold-boots it.`);
        }
      },
      resume: async (sandbox: PlatinumSandbox): Promise<void> => {
        await sandbox.resume({ waitTimeoutMs: LIFECYCLE_WAIT_MS });
      },
      pauseCapabilities: { memory: true },

      // `ttl_seconds` is a hard lifetime of "60 to 86,400 (24 hours)" that "deletes a sandbox at a fixed time,
      // whatever it is doing"; none without `timeout`. The idle stop is off unless asked for:
      // "`auto_stop_minutes` | `0`: never" by default (https://www.platinum.dev/docs/sandboxes-auto-stop).
      // Fresh, template and snapshot creates all carry the ttl (specOf, createFromSnapshot).
      lifetime: { maxMs: TTL_MAX_S * 1000 },
      commandLimit: PLATINUM_COMMAND_LIMIT,
      // PATCH ttl_seconds makes `expires_at` "now + ttl_seconds" (@platinum-dev/sdk index.d.ts), so it gets the time
      // left on the current `expires_at`, read fresh, plus `ms`. A sandbox with no hard lifetime is left without one.
      getExpiresAt: async (sandbox: PlatinumSandbox): Promise<Date | null> => {
        const expiresAt = await expiresAtOf(sandbox);
        return expiresAt === null ? null : new Date(expiresAt);
      },
      extendLifetime: async (sandbox: PlatinumSandbox, ms: number): Promise<void> => {
        const expiresAt = await expiresAtOf(sandbox);
        if (expiresAt === null) return;
        const ttl = ttlOf(extendFromNowMs(expiresAt, ms));
        if (ttl === undefined) throw new RangeError(`extendLifetime needs a positive number of ms, not ${ms}.`);
        await sandbox.client.sandboxes.update(sandbox.id, { ttl_seconds: ttl });
      },

      // Platinum's files API: one request per file (or per window of a big one), instead of the shell fallback.
      filesystem: {
        readFile: async (sandbox: PlatinumSandbox, path: string): Promise<string> => {
          // ignoreBOM keeps a leading byte-order mark: the string is the file's content, all of it.
          return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readBytes(sandbox, path));
        },
        // The SDK writes a body over the API's per-request limit in parts, joined in the guest; its 413 names a lower
        // per-write limit, which the SDK then splits to.
        writeFile: async (sandbox: PlatinumSandbox, path: string, content: string): Promise<void> => {
          await sandbox.files.write(path, new TextEncoder().encode(content));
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

    template: {
      // Builds a template from an image and waits for the build to end. Templates are global: the default host serves them.
      create: async (config: PlatinumConfig, options: PlatinumCreateTemplateOptions): Promise<PlatinumTemplate> => {
        const { name, description, metadata, image, ...buildFields } = options;
        if (!name?.trim()) throw new Error('A Platinum template name is required.');
        if (!image) throw new Error('A Platinum template is built from an image: pass `image`, e.g. `node:22-slim`.');
        if (description !== undefined || metadata !== undefined) {
          throw new Error('Platinum templates have no description or metadata.');
        }
        const client = clientOf(config);
        const queued = await client.request<{ id: string }>('POST', '/v1/templates/from-image', {
          entrypoint: 'none', ...buildFields, name, image,
        });
        const deadline = Date.now() + TEMPLATE_BUILD_WAIT_MS;
        for (;;) {
          const row = await client.templates.get(queued.id).catch((error: unknown) => {
            // Just queued: a moment before the row is readable everywhere.
            if (error instanceof NotFoundError) return { state: 'building' } as Record<string, unknown>;
            throw error;
          });
          if (row.state === 'ready') return templateOf(row);
          if (row.state === 'failed') {
            const logs = typeof row.buildLogs === 'string' ? row.buildLogs.trim().slice(-2000) : '';
            throw new Error(`Platinum template ${name} (${queued.id}) failed to build${logs ? `:\n${logs}` : '.'}`);
          }
          if (Date.now() >= deadline) {
            throw new Error(
              `Platinum template ${name} (${queued.id}) is still building after ${TEMPLATE_BUILD_WAIT_MS / 60_000} min. ` +
                'The build goes on; template.list() shows it ready.',
            );
          }
          await sleep(TEMPLATE_POLL_MS);
        }
      },

      // The organization's templates and the global ones, such as `pt-base`.
      list: async (config: PlatinumConfig, options?: ListTemplatesOptions): Promise<PlatinumTemplate[]> => {
        const templates = (await clientOf(config).templates.list()).map((row) => templateOf(row));
        return options?.limit !== undefined ? templates.slice(0, options.limit) : templates;
      },

      // Refused (409) while a build is in flight or a live sandbox uses the template.
      delete: async (config: PlatinumConfig, templateId: string): Promise<void> => {
        try {
          await clientOf(config).templates.delete(templateId);
        } catch (error) {
          // Already gone is what delete asked for.
          if (!(error instanceof NotFoundError)) throw error;
        }
      },
    },

    snapshot: {
      // Disk snapshots: the root filesystem, not memory (a restore cold-boots, so tmpfs /tmp comes back empty, and a
      // sandbox from a snapshot carries none of the source's volume mounts). The source keeps running, and one
      // snapshot restores into any number of sandboxes. create returns once the snapshot's row exists, which is
      // when it can be restored.
      capabilities: {
        scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', excludes: ['/tmp'], fork: true, readiness: 'immediate',
      },

      create: async (config: PlatinumConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<PlatinumSnapshot> => {
        const source = await ownerHandle(clientOf(config), instanceId);
        const startedAt = Date.now();
        let snapshot: SnapshotResult;
        try {
          snapshot = await source.client.request<SnapshotResult>(
            'POST', `/v1/sandboxes/${encodeURIComponent(instanceId)}/snapshot`, {}, { timeoutMs: SNAPSHOT_REQUEST_TIMEOUT_MS },
          );
        } catch (error) {
          // A host's own reason (500 "snapshot failed") rides in `detail`, which the SDK's message leaves out.
          const detail = error instanceof PlatinumError ? (error.body as { detail?: unknown } | undefined)?.detail : undefined;
          if (error instanceof Error && typeof detail === 'string' && detail && !error.message.includes(detail)) error.message += ` (${detail})`;
          throw error;
        }
        if (snapshot.state === 'in_progress') await waitForSnapshot(source, snapshot.id, startedAt);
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
            // The rows a fork or clone leaves behind (kind null) are not snapshots one can create a sandbox from.
            if (row.kind !== 'user') continue;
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
        return volumeInfo(await clientOf(config).volumes.create(options.name, volumeCreateOptions(config, options)));
      },

      get: async (config: PlatinumConfig, volumeIdOrName: string): Promise<PlatinumVolumeInfo | null> => {
        try {
          return volumeInfo(await clientOf(config).volumes.get(volumeIdOrName));
        } catch (error) {
          // Not here: absent, or in another region (409 volume_in_other_region), which this API host cannot serve.
          if (error instanceof NotFoundError) return null;
          if (error instanceof PlatinumError && error.code === 'volume_in_other_region') return null;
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
        const client = clientOf(config);
        // Retried only while a destroyed sandbox's mount is released; a volume its sandbox still holds fails at once.
        await withVolumeSettle(async () => {
          try {
            await client.volumes.delete(volumeIdOrName, { missingOk: true });
          } catch (error) {
            if (await volumeHeld(client, error)) Object.assign(error as object, { volumeHeld: true });
            throw error;
          }
        });
      },
    },
  },
});

export type { PlatinumSandbox };
