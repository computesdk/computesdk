/**
 * BuildPulse Provider - Factory-based Implementation
 *
 * Private Linux microVMs on the BuildPulse sandbox API
 * (https://buildpulse.io/docs/sandboxes). The API is a small JSON surface, so
 * this package talks to it with `fetch` and has no SDK dependency.
 *
 * create() waits until the sandbox is ready (the API's `waitSeconds`, then a
 * long poll), so a sandbox whose host has to start counts against create, not
 * against the first command. `waitForReady: false` answers at once with the
 * sandbox `starting`; the first command then waits for it (the API holds an
 * exec on a starting sandbox). Commands run as root with `bash -lc`.
 *
 * Volumes (`provider.volume`) are disks that outlive a sandbox. One is mounted
 * when a sandbox is created (`volumes: [{ volume, mountPath }]`), on one
 * sandbox at a time; there is no attach to a running sandbox.
 */

import { randomUUID } from 'node:crypto';
import { defineProvider, escapeShellArg, InstanceSizeError, isUnifiedVolumeMounts, resolveVolumeRef } from '@computesdk/provider';

import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import type { CreateVolumeOptions, ListVolumesOptions, Snapshot, Volume } from 'computesdk';

export interface BuildPulseConfig {
  /** BuildPulse API token (bp_..., with the sandbox:write scope) - falls back to BUILDPULSE_API_KEY */
  apiKey?: string;
  /** API base URL - falls back to BUILDPULSE_API_URL, then https://platform.buildpulse.io */
  baseUrl?: string;
  /**
   * Region for sandboxes this config creates (us-west-2, us-east-1, eu-central-1) - falls back to
   * BUILDPULSE_SANDBOX_REGION, then the organization's default region, then us-west-2.
   * A `region` (or `regionClass`) on create wins.
   */
  region?: string;
  /** create() waits until the sandbox is ready (default true). false: answer at once with it `starting`. */
  waitForReady?: boolean;
  /**
   * How long create() waits for ready before it deletes the sandbox and throws (default 110 s, under
   * ComputeSDK's usual 120 s create timeout, so a caller that gives up never leaves a sandbox running).
   */
  readyTimeoutMs?: number;
}

/** A sandbox as the BuildPulse API returns it. */
export interface BuildPulseSandboxData {
  id: string;
  name?: string;
  size: string;
  arch?: string;
  state: 'starting' | 'ready' | 'pausing' | 'paused' | 'resuming' | 'deleting' | 'deleted' | 'failed' | string;
  createdAt: string;
  readyAt?: string;
  failure?: string;
  [key: string]: unknown;
}

export interface BuildPulseSandbox {
  id: string;
  data: BuildPulseSandboxData;
  apiKey: string;
  baseUrl: string;
  /** Environment variables from create, applied to every command (the API has none at create). */
  envs: Record<string, string>;
  /** Signed preview URLs this handle has made, by port, so getUrl hands the same one out again. */
  previewUrls: Map<number, { url: string; expiresAt: number }>;
}

/** A command as the BuildPulse API returns it. */
interface CommandView {
  id: number;
  state: 'pending' | 'delivered' | 'done' | 'failed' | string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
  durationMs?: number;
}

/** A snapshot as the BuildPulse API returns it. */
export interface BuildPulseSnapshotData {
  id: string;
  region?: string;
  name?: string;
  state: 'creating' | 'ready' | 'failed' | 'deleted' | string;
  sourceSandboxId: string;
  template?: string;
  size?: string;
  /** true: disk and memory (running processes resume); false: filesystem only. */
  memory?: boolean;
  bytes?: number;
  createdAt: string;
  readyAt?: string;
  expiresAt?: string;
  metadata?: Record<string, string>;
  failure?: string;
  [key: string]: unknown;
}

/** A volume as the BuildPulse API returns it. */
export interface BuildPulseVolumeData {
  id: string;
  region?: string;
  name: string;
  sizeGb: number;
  state: 'available' | 'attached' | 'detaching' | 'deleted' | string;
  /** The sandbox that has it mounted, when one does. */
  attachedTo?: string | null;
  mountPath?: string | null;
  storedBytes?: number;
  usedBytes?: number;
  createdAt: string;
  lastAttachedAt?: string | null;
  lastCheckpointAt?: string | null;
  lastDetach?: string | null;
  [key: string]: unknown;
}

/** A BuildPulse volume, as `provider.volume` returns it. */
export interface BuildPulseVolume extends Volume {
  id: string;
  name: string;
  sizeGb: number;
  sizeBytes: number;
  region?: string;
  state: BuildPulseVolumeData['state'];
  /** The sandbox that has it mounted, when one does. */
  attachedTo?: string;
  native: BuildPulseVolumeData;
}

/** A preview URL as the BuildPulse API returns it. */
interface PreviewUrlView {
  id: string;
  port: number;
  public: boolean;
  url?: string;
  token?: string;
}

type Auth = { apiKey: string; baseUrl: string };
type Resolved = Auth & { region?: string; waitForReady: boolean; readyTimeoutMs: number };
type FsRunCommand = (sandbox: BuildPulseSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

// The API's limits: one command runs at most 600 s; one call waits at most 45 s.
const MAX_EXEC_SECONDS = 600;
const MAX_WAIT_SECONDS = 45;
// A create that finds no free capacity answers 503 with Retry-After while a host starts,
// and one over the organization's create rate answers 429 with Retry-After. Both are retried
// (same Idempotency-Key) until this deadline.
const CREATE_RETRY_MS = 3 * 60 * 1000;
// How long a 409 retry waits for a starting sandbox, and pause/resume for their state.
const READY_WAIT_MS = 5 * 60 * 1000;
// How long create() waits for ready by default, counted from the first create call.
const CREATE_READY_MS = 110 * 1000;
// Any other call answered 429 (the per-token request rate) is retried this long.
const RATE_LIMIT_RETRY_MS = 60 * 1000;
// The default size: 2 vCPU / 4 GiB / 20 GiB disk.
const DEFAULT_SIZE = 'x64-2x';
// The regions sandboxes run in (GET /api/v1/sandboxes/regions), by standard region class.
const REGIONS = { 'us-west': ['us-west-2'], 'us-east': ['us-east-1'], 'eu-central': ['eu-central-1'] } as const;
const REGION_IDS: readonly string[] = Object.values(REGIONS).flat();
// Sizes are x64-Nx: N vCPUs and 2 GiB memory a vCPU, 1 to 32 vCPUs. Each standard class maps to the
// size with its vCPUs; xs (1 vCPU / 1 GiB) gets x64-1x, which has more memory.
const SIZE_BY_CLASS: Record<string, { size: string; vcpus: number; memoryMiB: number }> = {
  xs: { size: 'x64-1x', vcpus: 1, memoryMiB: 2048 },
  sm: { size: 'x64-1x', vcpus: 1, memoryMiB: 2048 },
  md: { size: 'x64-2x', vcpus: 2, memoryMiB: 4096 },
  lg: { size: 'x64-4x', vcpus: 4, memoryMiB: 8192 },
  xl: { size: 'x64-8x', vcpus: 8, memoryMiB: 16384 },
  '2xl': { size: 'x64-16x', vcpus: 16, memoryMiB: 32768 },
  '3xl': { size: 'x64-32x', vcpus: 32, memoryMiB: 65536 },
};
// How long waitUntilReady waits for a snapshot by default.
const SNAPSHOT_READY_MS = 5 * 60 * 1000;
// getUrl hands out a signed URL it made before while at least this much of its life is left.
const PREVIEW_REUSE_MS = 60 * 60 * 1000;
// A volume delete right after its sandbox's delete is refused (409 volume_detaching) while the sandbox's
// data is still being saved. It is retried this long, 500 ms to 2 s apart.
const VOLUME_DELETE_RETRY_MS = 60 * 1000;
// A sandbox mounts at most this many volumes.
const MAX_VOLUMES_PER_SANDBOX = 4;
// A volume id (a UUID) names its region; a volume name does not. The API refuses a name that reads as a UUID.
const VOLUME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NATIVE_SIZE_FIELDS = ['cpu', 'vcpus', 'cpus', 'memory', 'memoryMiB', 'memoryMb', 'memMiB', 'size'] as const;

function resolveConfig(config: BuildPulseConfig): Resolved {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.BUILDPULSE_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing BuildPulse API key. Provide 'apiKey' in config or set BUILDPULSE_API_KEY environment variable. ` +
        `Create a token with the sandbox:write scope in your organization's settings at https://buildpulse.io`,
    );
  }
  const baseUrl = (config.baseUrl || env?.BUILDPULSE_API_URL || 'https://platform.buildpulse.io').replace(/\/+$/, '');
  const region = config.region || env?.BUILDPULSE_SANDBOX_REGION || undefined;
  const readyTimeoutMs = config.readyTimeoutMs && config.readyTimeoutMs > 0 ? config.readyTimeoutMs : CREATE_READY_MS;
  return { apiKey, baseUrl, region, waitForReady: config.waitForReady !== false, readyTimeoutMs };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How long to wait before retry number `attempt` (0-based): the server's Retry-After when it sent one,
 * else exponential from 500 ms, capped at 10 s, plus up to 50% jitter (at most 2 s) so a burst of
 * refused calls does not come back in lockstep. Never past `deadline`.
 */
function backoffMs(attempt: number, retryAfterMs: number, deadline: number): number {
  const base = retryAfterMs > 0 ? retryAfterMs : Math.min(10_000, 500 * 2 ** attempt);
  const jitter = Math.random() * Math.min(2_000, base / 2);
  return Math.max(0, Math.min(base + jitter, deadline - Date.now()));
}

class BuildPulseApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly retryAfterMs: number,
    message: string,
  ) {
    super(message);
  }
}

// --- regional API entries ------------------------------------------------------
//
// A region may have its own API entry (GET /api/v1/sandboxes/regions, `apiUrl`; us-east-1 has one).
// It serves that region's sandboxes in-region, so a client near it skips a cross-country round trip.
// A call on a sandbox whose id names such a region, or a create that names the region (or a snapshot
// there), goes to the entry; everything else goes to the API. The entries are read once per process
// and key, only when such a region comes up; an entry is followed only if it is https on the API's own
// site, and one that does not answer is left out for a minute (a call that is safe to repeat goes to
// the API at once). BUILDPULSE_REGION_ROUTING=off turns it off.

// The id code table is the API's: a version 8 UUID carries its region's code in byte 7; versions 4
// and 5 are from before regions and live in us-west-2.
const REGION_CODES: Record<number, string> = {
  1: 'us-west-2', 2: 'us-east-1', 3: 'eu-central-1', 4: 'us-east-2', 5: 'us-west-1', 6: 'eu-west-1', 7: 'eu-west-2',
  8: 'eu-north-1', 9: 'ca-central-1', 10: 'ap-southeast-1', 11: 'ap-southeast-2', 12: 'ap-northeast-1', 13: 'ap-south-1',
  14: 'sa-east-1',
};

/** The region a sandbox or snapshot id names, or undefined. */
export function regionOfId(id: string): string | undefined {
  if (!VOLUME_ID.test(id)) return undefined;
  const v = id[14];
  if (v === '4' || v === '5') return 'us-west-2';
  return v === '8' ? REGION_CODES[parseInt(id.slice(16, 18), 16)] : undefined;
}

/** The region a call concerns: its sandbox, or a create's named region or snapshot. */
export function regionOfCall(method: string, path: string, body?: unknown): string | undefined {
  const p = path.split('?')[0];
  const m = /^\/sandboxes\/([^/]+)/.exec(p);
  if (m) return regionOfId(m[1]);
  if (method === 'POST' && p === '/sandboxes' && body && typeof body === 'object') {
    const b = body as { region?: unknown; snapshotId?: unknown };
    if (typeof b.snapshotId === 'string') return regionOfId(b.snapshotId);
    if (typeof b.region === 'string') return b.region;
  }
  return undefined;
}

function parentDomain(base: string): string {
  try {
    return new URL(base).hostname.split('.').slice(1).join('.');
  } catch {
    return '';
  }
}

/** An entry is followed only if it is https on the API's own site (same parent domain). */
export function sameSite(entry: string, base: string): boolean {
  try {
    const e = new URL(entry);
    const parent = parentDomain(base);
    return e.protocol === 'https:' && parent.includes('.') && (e.hostname === parent || e.hostname.endsWith('.' + parent));
  } catch {
    return false;
  }
}

const entryLookups = new Map<string, { failedAt?: number; urls: Promise<Map<string, string>> }>();
const entryDownUntil = new Map<string, number>();

function regionEntries(auth: Auth): Promise<Map<string, string>> {
  const key = auth.baseUrl + '|' + auth.apiKey;
  const hit = entryLookups.get(key);
  if (hit && (hit.failedAt === undefined || Date.now() - hit.failedAt < 60_000)) return hit.urls;
  const rec: { failedAt?: number; urls: Promise<Map<string, string>> } = { urls: Promise.resolve(new Map()) };
  rec.urls = (async () => {
    const res = await fetch(`${auth.baseUrl}/api/v1/sandboxes/regions`, { headers: { Authorization: `Bearer ${auth.apiKey}` } });
    if (!res.ok) throw new Error(`regions: ${res.status}`);
    const data = (await res.json()) as { regions?: { name: string; apiUrl?: string }[] };
    const out = new Map<string, string>();
    for (const r of data.regions ?? []) if (r.apiUrl) out.set(r.name, r.apiUrl.replace(/\/+$/, ''));
    return out;
  })().catch(() => {
    rec.failedAt = Date.now();
    return new Map<string, string>();
  });
  entryLookups.set(key, rec);
  return rec.urls;
}

/** Where a call goes: its region's entry when there is one, else the API. */
async function baseFor(auth: Auth, method: string, path: string, body?: unknown): Promise<string> {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  if (env?.BUILDPULSE_REGION_ROUTING === 'off') return auth.baseUrl;
  const region = regionOfCall(method, path, body);
  if (!region || region === 'us-west-2' || !sameSite('https://x.' + parentDomain(auth.baseUrl), auth.baseUrl)) return auth.baseUrl;
  const url = (await regionEntries(auth)).get(region);
  return url && sameSite(url, auth.baseUrl) && (entryDownUntil.get(url) ?? 0) <= Date.now() ? url : auth.baseUrl;
}

/** Tests: forget the entries read so far. */
export function resetRegionEntries(): void {
  entryLookups.clear();
  entryDownUntil.clear();
}

async function call(
  auth: Auth,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; res: Response }> {
  // A 429 means the API did nothing with the call, so it is safe to send again.
  const deadline = Date.now() + RATE_LIMIT_RETRY_MS;
  let res: Response;
  // Safe to send again after a network failure: a read, a delete, or a create with its key.
  const repeatable = method === 'GET' || method === 'DELETE' || 'Idempotency-Key' in extraHeaders;
  for (let attempt = 0; ; attempt++) {
    const base = await baseFor(auth, method, path, body);
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${auth.apiKey}`,
        ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      // A string body is sent as is (a file's content, as UTF-8); anything else as JSON.
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    };
    try {
      res = await fetch(`${base}/api/v1${path}`, init);
    } catch (err) {
      if (base === auth.baseUrl) throw err;
      // The region's entry did not answer: the API serves every region too.
      entryDownUntil.set(base, Date.now() + 60_000);
      if (!repeatable) throw err;
      res = await fetch(`${auth.baseUrl}/api/v1${path}`, init);
    }
    if (res.status !== 429 || Date.now() >= deadline) break;
    const retry = Number(res.headers.get('Retry-After'));
    await res.body?.cancel();
    await sleep(backoffMs(attempt, Number.isFinite(retry) && retry > 0 ? retry * 1000 : 0, deadline));
  }
  if (!res.ok && res.status !== 404) {
    const text = await res.text();
    let reason = '';
    try {
      reason = (JSON.parse(text) as { reason?: string }).reason ?? '';
    } catch {
      // not JSON
    }
    const retry = Number(res.headers.get('Retry-After'));
    throw new BuildPulseApiError(
      res.status,
      reason,
      Number.isFinite(retry) && retry > 0 ? retry * 1000 : 0,
      `BuildPulse API error (${res.status}) on ${method} /api/v1${path}: ${text.trim()}`,
    );
  }
  return { status: res.status, res };
}

/** A JSON call; null on 404. A long exec sends newlines first, which JSON.parse skips. */
async function request<T>(auth: Auth, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; data: T | null }> {
  const { status, res } = await call(auth, method, path, body, headers);
  if (status === 404) {
    await res.body?.cancel();
    return { status, data: null };
  }
  const text = await res.text();
  return { status, data: (text.trim() ? JSON.parse(text) : null) as T };
}

function toSandbox(auth: Auth, data: BuildPulseSandboxData, envs: Record<string, string> = {}): BuildPulseSandbox {
  return { id: data.id, data, envs, previewUrls: new Map(), apiKey: auth.apiKey, baseUrl: auth.baseUrl };
}

/** The API takes up to 16 string labels of up to 256 characters each. */
function labels(metadata: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata).slice(0, 16)) {
    out[key] = (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 256);
  }
  return out;
}

/** "Longest run: 24 hours of continuous running, then the sandbox is paused" (https://buildpulse.io/docs/sandboxes, "Limits"). */
const MAX_RUN_SECONDS = 86_400;

/**
 * Maps `volumes: [{ volume, mountPath }]` onto the API's `[{ volumeId, mountPath }]`. `volume` is a
 * handle from `provider.volume`, or a volume id or name. A list in the API's own shape passes through.
 */
function volumeMounts(volumes: unknown): { mounts: unknown; byId: boolean } {
  if (!isUnifiedVolumeMounts(volumes)) {
    const native = Array.isArray(volumes) ? (volumes as Array<{ volumeId?: unknown } | null>) : [];
    return { mounts: volumes, byId: native.some((m) => typeof m?.volumeId === 'string' && VOLUME_ID.test(m.volumeId)) };
  }
  if (volumes.length > MAX_VOLUMES_PER_SANDBOX) {
    throw new Error(`A BuildPulse sandbox mounts at most ${MAX_VOLUMES_PER_SANDBOX} volumes (got ${volumes.length})`);
  }
  let byId = false;
  const mounts = volumes.map((mount) => {
    if (mount.readOnly) {
      throw new Error('BuildPulse volumes mount read-write only: readOnly is not supported. Drop readOnly from the volume mount.');
    }
    const ref = resolveVolumeRef(mount.volume);
    const volumeId = ref.id ?? ref.name;
    if (!volumeId) throw new Error('A BuildPulse volume mount needs the volume id or name');
    if (typeof mount.mountPath !== 'string' || !mount.mountPath.startsWith('/')) {
      throw new Error(`A BuildPulse volume mount needs an absolute mountPath (got ${JSON.stringify(mount.mountPath)})`);
    }
    if (VOLUME_ID.test(volumeId)) byId = true;
    return { volumeId, mountPath: mount.mountPath };
  });
  return { mounts, byId };
}

/** Maps ComputeSDK's create options onto the body of POST /api/v1/sandboxes. */
function createBody(options: CreateInstanceOptions = {}, defaultRegion?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const { size, region } = options as { size?: unknown; region?: unknown };
  const volumes = options.volumes === undefined ? undefined : volumeMounts(options.volumes);
  const { image } = options as { image?: unknown };
  if (image !== undefined && (typeof image !== 'string' || !image)) {
    throw new Error('A BuildPulse image is a public image reference such as "ubuntu:24.04", or a sandbox image id');
  }
  if (image && options.snapshotId) throw new Error('BuildPulse create takes image or snapshotId, not both');
  if (options.snapshotId) {
    // The snapshot sets the template and size (and the region its id names); naming others is a 400.
    body.snapshotId = options.snapshotId;
    if (typeof size === 'string') body.size = size;
    if (typeof region === 'string') body.region = region;
  } else {
    body.size = typeof size === 'string' ? size : DEFAULT_SIZE;
    // An image brings its own disk, so the template is not named with one. A reference is built into
    // an image of the organization the first time it is used, then reused.
    if (image) body.image = image;
    else if (options.templateId) body.template = options.templateId;
    // A volume id names its region and the sandbox runs there, so the default region is not sent with
    // one. A volume given by name is looked up in the region the sandbox is created in.
    const where = typeof region === 'string' ? region : volumes?.byId ? undefined : defaultRegion;
    if (where) body.region = where;
  }
  if (volumes) body.volumes = volumes.mounts;
  if (options.name) body.name = options.name.slice(0, 64);
  if (typeof options.timeout === 'number' && options.timeout > 0) {
    body.timeoutSeconds = Math.ceil(options.timeout / 1000);
  }
  if (options.metadata) body.metadata = labels(options.metadata);
  return body;
}

function toSnapshot(data: BuildPulseSnapshotData): Snapshot {
  return {
    id: data.id,
    provider: 'buildpulse',
    createdAt: new Date(data.createdAt),
    metadata: {
      state: data.state,
      name: data.name,
      sourceSandboxId: data.sourceSandboxId,
      memory: data.memory,
      bytes: data.bytes,
      region: data.region,
      template: data.template,
      size: data.size,
      readyAt: data.readyAt,
      expiresAt: data.expiresAt,
      labels: data.metadata,
      failure: data.failure,
    },
  };
}

function toVolume(data: BuildPulseVolumeData): BuildPulseVolume {
  return {
    id: data.id,
    name: data.name,
    sizeGb: data.sizeGb,
    sizeBytes: data.sizeGb * 2 ** 30,
    ...(data.region ? { region: data.region } : {}),
    state: data.state,
    ...(data.attachedTo ? { attachedTo: data.attachedTo } : {}),
    native: data,
  };
}

/** Waits until a snapshot can start sandboxes, long-polling 45 s at a time. */
async function waitForSnapshot(auth: Auth, snapshotId: string, timeoutMs = SNAPSHOT_READY_MS): Promise<BuildPulseSnapshotData> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const wait = Math.max(1, Math.min(MAX_WAIT_SECONDS, Math.ceil((deadline - Date.now()) / 1000)));
    const { data } = await request<BuildPulseSnapshotData>(auth, 'GET', `/snapshots/${encodeURIComponent(snapshotId)}?waitFor=ready&timeout=${wait}`);
    if (!data || data.state === 'deleted') throw new Error(`BuildPulse snapshot ${snapshotId} not found`);
    if (data.state === 'ready') return data;
    if (data.state !== 'creating') throw new Error(`BuildPulse snapshot ${snapshotId} is ${data.state}${data.failure ? `: ${data.failure}` : ''}`);
    if (Date.now() >= deadline) throw new Error(`BuildPulse snapshot ${snapshotId} is not ready after ${Math.round(timeoutMs / 1000)} s`);
  }
}

/**
 * Waits until a sandbox is ready, long-polling 45 s at a time. A failed or deleted sandbox throws.
 */
async function waitForSandbox(auth: Auth, sandboxId: string, timeoutMs = READY_WAIT_MS): Promise<BuildPulseSandboxData> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const wait = Math.max(1, Math.min(MAX_WAIT_SECONDS, Math.ceil((deadline - Date.now()) / 1000)));
    const { data } = await request<BuildPulseSandboxData>(auth, 'GET', `/sandboxes/${encodeURIComponent(sandboxId)}?waitFor=ready&timeout=${wait}`);
    if (!data || data.state === 'deleted') throw new Error(`BuildPulse sandbox ${sandboxId} not found`);
    if (data.state === 'ready') return data;
    if (data.state !== 'starting' && data.state !== 'resuming') {
      throw new Error(`BuildPulse sandbox ${sandboxId} is ${data.state}${data.failure ? `: ${data.failure}` : ''}`);
    }
    if (Date.now() >= deadline) throw new Error(`BuildPulse sandbox ${sandboxId} is not ready after ${Math.round(timeoutMs / 1000)} s`);
  }
}

/** Polls a sandbox until it reaches `state` (pausing takes about 30 s: memory is written to disk). */
async function waitForState(auth: Auth, sandboxId: string, state: string, timeoutMs = READY_WAIT_MS): Promise<BuildPulseSandboxData> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const { data } = await request<BuildPulseSandboxData>(auth, 'GET', `/sandboxes/${encodeURIComponent(sandboxId)}`);
    if (!data || data.state === 'deleted') throw new Error(`BuildPulse sandbox ${sandboxId} not found`);
    if (data.state === state) return data;
    if (data.state === 'failed') throw new Error(`BuildPulse sandbox ${sandboxId} failed${data.failure ? `: ${data.failure}` : ''}`);
    if (Date.now() >= deadline) throw new Error(`BuildPulse sandbox ${sandboxId} is ${data.state}, not ${state}, after ${Math.round(timeoutMs / 1000)} s`);
    await sleep(Math.min(2_000, 250 * 2 ** attempt));
  }
}

function wrapCommand(command: string, options?: RunCommandOptions): string {
  if (options?.background) return `nohup bash -lc "${escapeShellArg(command)}" >/dev/null 2>&1 &`;
  return command;
}

function infoStatus(state: string): InstanceInfo['status'] {
  if (state === 'failed') return 'error';
  if (state === 'paused' || state === 'pausing' || state === 'deleting' || state === 'deleted') return 'stopped';
  return 'running';
}

// A leading dash would be read as an option by find, mkdir and rm.
function shellPath(path: string): string {
  return `"${escapeShellArg(path.startsWith('-') ? `./${path}` : path)}"`;
}

async function mustSucceed(run: FsRunCommand, sandbox: BuildPulseSandbox, command: string, what: string): Promise<CommandResult> {
  const result = await run(sandbox, command);
  if (result.exitCode !== 0) throw new Error(`Failed to ${what}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  return result;
}

/**
 * Runs fn; a 409 (the sandbox is not ready yet, e.g. its host is still
 * starting) waits for the sandbox to be ready and runs fn again. Exec holds a
 * call to a starting sandbox itself; the files endpoints do not.
 */
async function whenReady<T>(
  auth: Auth,
  sandboxId: string,
  fn: () => Promise<T>,
  retry: (error: BuildPulseApiError) => boolean = () => true,
): Promise<T> {
  const deadline = Date.now() + READY_WAIT_MS;
  let sawReady = false;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof BuildPulseApiError) || error.status !== 409 || !retry(error) || Date.now() > deadline) throw error;
      const { data } = await request<BuildPulseSandboxData>(
        auth,
        'GET',
        `/sandboxes/${encodeURIComponent(sandboxId)}?waitFor=ready&timeout=${MAX_WAIT_SECONDS}`,
      );
      // Still starting after the wait (a cold host can take longer): wait again, up to the deadline.
      if (!data || (data.state !== 'ready' && data.state !== 'starting' && data.state !== 'resuming')) throw error;
      // Ready and still refused: this 409 is not about readiness. Retry once
      // (the sandbox may have become ready between the two calls), then surface it.
      if (data.state === 'ready') {
        if (sawReady) throw error;
        sawReady = true;
      }
    }
  }
}

/** Run one command and wait for it, polling past the API's per-call wait. */
async function exec(sandbox: BuildPulseSandbox, command: string, options?: RunCommandOptions): Promise<CommandView> {
  const env = { ...sandbox.envs, ...(options?.env ?? {}) };
  const timeoutSeconds = Math.min(MAX_EXEC_SECONDS, Math.max(1, Math.ceil((options?.timeout ?? 300_000) / 1000)));
  const body = {
    command,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    timeoutSeconds,
    waitSeconds: MAX_WAIT_SECONDS,
  };
  const path = `/sandboxes/${encodeURIComponent(sandbox.id)}`;
  // A sandbox whose host is still starting can outlast one exec's wait (409).
  const view = (await whenReady(sandbox, sandbox.id, () => request<CommandView>(sandbox, 'POST', `${path}/exec`, body))).data;
  if (!view) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
  let current: CommandView = view;
  const until = Date.now() + timeoutSeconds * 1000 + 60_000;
  while (current.state !== 'done' && current.state !== 'failed') {
    if (Date.now() > until) throw new Error(`BuildPulse command ${current.id} in sandbox ${sandbox.id} did not finish`);
    const { data } = await request<CommandView>(sandbox, 'GET', `${path}/commands/${current.id}?waitSeconds=${MAX_WAIT_SECONDS}`);
    if (!data) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
    current = data;
  }
  if (current.state === 'failed') throw new Error(`BuildPulse command could not run in sandbox ${sandbox.id}: ${current.error ?? 'failed'}`);
  return current;
}

export const buildpulse = defineProvider<BuildPulseSandbox, BuildPulseConfig, any, any, BuildPulseVolume>({
  name: 'buildpulse',
  // Sizes x64-1x to x64-32x: N vCPUs, 2 GiB a vCPU (https://buildpulse.io/docs/sandboxes).
  sizes: (_config, profile, options) => {
    if (NATIVE_SIZE_FIELDS.some((field) => (options as Record<string, unknown> | undefined)?.[field] !== undefined)) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native BuildPulse size field');
    }
    if (options?.snapshotId !== undefined) {
      return { status: 'unsupported', reason: 'A BuildPulse snapshot fixes the size; drop snapshotId to create a sized sandbox.' };
    }
    const match = SIZE_BY_CLASS[profile.sizeClass];
    if (!match) return { status: 'unknown', reason: `No BuildPulse size is mapped to ${profile.sizeClass}.` };
    const resolved = { vcpus: match.vcpus, memoryMiB: match.memoryMiB };
    return { status: 'supported', nativeOptions: { size: match.size }, ...(resolved.memoryMiB !== profile.memoryMiB ? { resolved } : {}) };
  },
  // Each create picks its region (`region`); a snapshot starts sandboxes in its own region.
  regions: {
    support: (_config, options) =>
      options?.snapshotId !== undefined
        ? { placement: 'unknown', regions: {}, reason: 'A BuildPulse snapshot starts sandboxes in its own region; drop snapshotId to place by regionClass.' }
        : { placement: 'selectable', regions: REGIONS },
    nativeOptions: (region) => ({ region }),
  },
  methods: {
    instances: {
      // `timeoutSeconds` deletes the sandbox that long after create; a sandbox runs at most
      // 24 hours continuously (MAX_RUN_SECONDS). The API has no call to lengthen it.
      lifetime: { maxMs: MAX_RUN_SECONDS * 1000 },
      // One command runs at most 600 s (MAX_EXEC_SECONDS, the API's limit); an untimed command is
      // sent with 300 s (runCommand's `options?.timeout ?? 300_000`).
      commandLimit: { maxMs: MAX_EXEC_SECONDS * 1000, defaultMs: 300_000 },
      create: async (config: BuildPulseConfig, options?: CreateInstanceOptions) => {
        const resolved = resolveConfig(config);
        const { region: _region, waitForReady: _wait, readyTimeoutMs: _ready, ...auth } = resolved;
        const started = Date.now();
        const body = createBody(options, resolved.region);
        // The API holds the create until the sandbox is ready, up to 45 s; past that the poll below waits.
        if (resolved.waitForReady) body.waitSeconds = MAX_WAIT_SECONDS;
        // One key for every retry of this create, so a retried request never makes a second sandbox.
        const headers = { 'Idempotency-Key': randomUUID() };
        // A caller that waits for ready gives up after readyTimeoutMs, so retries stop there too.
        const deadline = started + (resolved.waitForReady ? resolved.readyTimeoutMs : CREATE_RETRY_MS);
        let data: BuildPulseSandboxData | null = null;
        for (let attempt = 0; !data; attempt++) {
          try {
            ({ data } = await request<BuildPulseSandboxData>(auth, 'POST', '/sandboxes', body, headers));
            if (!data) throw new Error('BuildPulse API returned no sandbox on create');
          } catch (error) {
            if (!(error instanceof BuildPulseApiError) || Date.now() > deadline) throw error;
            if (error.status === 409 && error.reason === 'volume_in_use') {
              // Another sandbox has the volume mounted (one sandbox at a time). Waiting does not
              // help, so the SDK's volume retry is told not to try again.
              throw Object.assign(error, { volumeHeld: true });
            }
            if (error.status === 409 && (error.reason === 'snapshot_not_ready' || error.reason === 'image_not_ready')) {
              // The snapshot is still being made, or the image is still being built from its
              // reference. Nothing was created, and the API keeps this answer under the key, so the
              // retry takes a new one.
              headers['Idempotency-Key'] = randomUUID();
            } else if (!(error.status === 503 || error.status === 429 || (error.status === 409 && error.reason === 'idempotency_in_progress'))) {
              // 503: no free capacity yet (a host is starting). 429: over the organization's create
              // rate. 409 idempotency_in_progress: an earlier try of this create is still running.
              // None of them made a sandbox. Anything else is the caller's to see.
              throw error;
            }
            await sleep(backoffMs(attempt, Math.max(error.retryAfterMs, 1000), deadline));
          }
        }
        if (resolved.waitForReady && Date.now() - started >= resolved.readyTimeoutMs) {
          // The retries ran past readyTimeoutMs, so the caller has likely given up: do not hand back a
          // sandbox nobody will delete, even one that came back ready.
          await request(auth, 'DELETE', `/sandboxes/${encodeURIComponent(data.id)}`).catch(() => {});
          throw new Error(`BuildPulse sandbox ${data.id} was not ready within ${Math.round(resolved.readyTimeoutMs / 1000)} s`);
        }
        if (resolved.waitForReady && data.state !== 'ready') {
          try {
            data = await waitForSandbox(auth, data.id, Math.max(1_000, resolved.readyTimeoutMs - (Date.now() - started)));
          } catch (error) {
            // The caller never gets this sandbox, so do not leave it running.
            await request(auth, 'DELETE', `/sandboxes/${encodeURIComponent(data.id)}`).catch(() => {});
            throw error;
          }
        }
        return { instance: toSandbox(auth, data, options?.envs ?? {}), instanceId: data.id };
      },

      getById: async (config: BuildPulseConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        const { data } = await request<BuildPulseSandboxData>(auth, 'GET', `/sandboxes/${encodeURIComponent(instanceId)}`);
        return data && data.state !== 'deleted' ? { instance: toSandbox(auth, data), instanceId: data.id } : null;
      },

      list: async (config: BuildPulseConfig) => {
        const auth = resolveConfig(config);
        const { data } = await request<{ sandboxes: BuildPulseSandboxData[] }>(auth, 'GET', '/sandboxes');
        return (data?.sandboxes ?? []).map((row) => ({ instance: toSandbox(auth, row), instanceId: row.id }));
      },

      destroy: async (config: BuildPulseConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        await request(auth, 'DELETE', `/sandboxes/${encodeURIComponent(instanceId)}`);
      },

      runCommand: async (sandbox: BuildPulseSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const start = Date.now();
        const view = await exec(sandbox, wrapCommand(command, options), options);
        return { stdout: view.stdout ?? '', stderr: view.stderr ?? '', exitCode: view.exitCode ?? 0, durationMs: Date.now() - start };
      },

      // Pause keeps memory and disk and stops billing; resume carries on where it stopped.
      pause: async (sandbox: BuildPulseSandbox): Promise<void> => {
        const path = `/sandboxes/${encodeURIComponent(sandbox.id)}`;
        const { data } = await whenReady(
          sandbox,
          sandbox.id,
          () => request<BuildPulseSandboxData>(sandbox, 'POST', `${path}/pause`, {}),
          (error) => error.reason === 'starting' || error.reason === 'resuming',
        );
        if (!data) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
        sandbox.data = data.state === 'paused' ? data : await waitForState(sandbox, sandbox.id, 'paused');
      },
      resume: async (sandbox: BuildPulseSandbox): Promise<void> => {
        const { data } = await request<BuildPulseSandboxData>(sandbox, 'POST', `/sandboxes/${encodeURIComponent(sandbox.id)}/resume`, {});
        if (!data) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
        sandbox.data = data.state === 'ready' ? data : await waitForSandbox(sandbox, sandbox.id);
      },
      pauseCapabilities: { memory: true },

      getInfo: async (sandbox: BuildPulseSandbox): Promise<InstanceInfo> => {
        const { data } = await request<BuildPulseSandboxData>(sandbox, 'GET', `/sandboxes/${encodeURIComponent(sandbox.id)}`);
        const current = data ?? { ...sandbox.data, state: 'deleted' };
        return {
          id: sandbox.id,
          provider: 'buildpulse',
          status: infoStatus(current.state),
          createdAt: new Date(current.createdAt),
          timeout: 0,
          metadata: { state: current.state, size: current.size, arch: current.arch, name: current.name, failure: current.failure },
        };
      },

      replacesUrlTokens: true,

      // A signed URL by default: it carries its token as `?bp_preview=`, so it opens for whoever holds it, in a
      // browser (which gets a cookie and a redirect that drops the token) or from a program. `public: true` asks
      // for a URL with no token instead. A signed URL lasts 24 hours; this handle hands the same one out again
      // while at least an hour of it is left (the API keeps at most 50 live URLs per sandbox). `newToken: true`
      // makes a new signed URL and revokes the port's earlier ones.
      getUrl: async (
        sandbox: BuildPulseSandbox,
        options: { port: number; protocol?: string; public?: boolean; newToken?: boolean },
      ): Promise<string> => {
        const { port } = options;
        if (options.newToken && options.public) throw new Error('A public BuildPulse preview URL has no token to replace');
        const scheme = options.protocol === 'ws' || options.protocol === 'wss' ? 'wss' : 'https';
        const withScheme = (url: string) => url.replace(/^https:/, `${scheme}:`);
        const cached = sandbox.previewUrls.get(port);
        if (!options.public && !options.newToken && cached && cached.expiresAt - Date.now() > PREVIEW_REUSE_MS) {
          return withScheme(cached.url);
        }
        const path = `/sandboxes/${encodeURIComponent(sandbox.id)}/ports/${port}/url`;
        const { data } = await request<PreviewUrlView & { expiresAt: string }>(sandbox, 'POST', path, { public: options.public === true });
        if (!data?.url) throw new Error(`BuildPulse sandbox ${sandbox.id} not found`);
        if (!options.public) {
          sandbox.previewUrls.set(port, { url: data.url, expiresAt: Date.parse(data.expiresAt) || 0 });
          if (options.newToken) {
            const listed = await request<{ urls: PreviewUrlView[] }>(sandbox, 'GET', `/sandboxes/${encodeURIComponent(sandbox.id)}/urls`);
            for (const old of listed.data?.urls ?? []) {
              if (old.port === port && !old.public && old.id !== data.id) {
                await request(sandbox, 'DELETE', `${path}?id=${encodeURIComponent(old.id)}`);
              }
            }
          }
        }
        return withScheme(data.url);
      },

      getInstance: (sandbox: BuildPulseSandbox): BuildPulseSandbox => sandbox,

      filesystem: {
        // Files move through the API directly (up to 100 MB), not through a command.
        readFile: async (sandbox: BuildPulseSandbox, path: string): Promise<string> => {
          const { status, res } = await whenReady(sandbox, sandbox.id, () =>
            call(sandbox, 'GET', `/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(path)}`),
          );
          if (status === 404) {
            const text = await res.text();
            throw new Error(`Failed to read ${path}: ${text.trim() || 'not found'}`);
          }
          return res.text();
        },
        writeFile: async (sandbox: BuildPulseSandbox, path: string, content: string): Promise<void> => {
          const { status, res } = await whenReady(sandbox, sandbox.id, () =>
            call(sandbox, 'PUT', `/sandboxes/${encodeURIComponent(sandbox.id)}/files?path=${encodeURIComponent(path)}`, content, {
              'Content-Type': 'application/octet-stream',
            }),
          );
          const text = await res.text();
          if (status === 404) throw new Error(`Failed to write ${path}: ${text.trim() || 'sandbox not found'}`);
          const view = (text.trim() ? JSON.parse(text) : {}) as CommandView;
          if (view.state === 'failed') throw new Error(`Failed to write ${path}: ${view.error ?? 'failed'}`);
        },
        mkdir: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `mkdir -p ${shellPath(path)}`, `create ${path}`);
        },
        readdir: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<FileEntry[]> => {
          const result = await mustSucceed(
            run,
            sandbox,
            // find lists nothing for a plain file, so reject non-directories first; the trailing slash follows a symlinked directory.
            `test -d ${shellPath(path)} || { echo "Not a directory" >&2; exit 1; }; find ${shellPath(`${path}/`)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'`,
            `list ${path}`,
          );
          return result.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [kind, size, modified, ...name] = line.split('\t');
              return {
                name: name.join('\t'),
                type: kind === 'd' ? ('directory' as const) : ('file' as const),
                size: Number(size),
                modified: new Date(Number(modified) * 1000),
              };
            });
        },
        exists: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<boolean> => {
          const result = await run(sandbox, `test -e ${shellPath(path)}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: BuildPulseSandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `rm -rf ${shellPath(path)}`, `remove ${path}`);
        },
      },
    },

    snapshot: {
      // A snapshot keeps the root disk and, by default, memory: a sandbox started from it (`snapshotId` on create)
      // resumes its running processes. `scope: 'disk'` keeps the disk alone, and sandboxes boot fresh from it. The
      // source pauses while it is taken (about 30 s with memory, about 1 s without) and then carries on.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' },

      // Waits up to 45 s for the snapshot; one still `creating` after that needs waitUntilReady().
      create: async (config: BuildPulseConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<Snapshot> => {
        const auth = resolveConfig(config);
        const body: Record<string, unknown> = { waitSeconds: MAX_WAIT_SECONDS };
        if (options?.name) body.name = options.name.slice(0, 64);
        if (options?.metadata) body.metadata = labels(options.metadata);
        if (options?.scope === 'disk') body.memory = false;
        // A sandbox that is still starting (or resuming) is waited for; any other 409 is the caller's to see.
        const { data } = await whenReady(
          auth,
          instanceId,
          () => request<BuildPulseSnapshotData>(auth, 'POST', `/sandboxes/${encodeURIComponent(instanceId)}/snapshots`, body),
          (error) => error.reason === 'starting' || error.reason === 'resuming',
        );
        if (!data) throw new Error(`BuildPulse sandbox ${instanceId} not found`);
        if (data.state === 'failed') {
          // The caller never gets its id, so do not leave it behind.
          await request(auth, 'DELETE', `/snapshots/${encodeURIComponent(data.id)}`).catch(() => {});
          throw new Error(`BuildPulse snapshot of sandbox ${instanceId} failed: ${data.failure ?? 'unknown error'}`);
        }
        return toSnapshot(data);
      },

      list: async (config: BuildPulseConfig, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const auth = resolveConfig(config);
        const source = options?.instanceId ?? options?.sandboxId;
        const { data } = await request<{ snapshots: BuildPulseSnapshotData[] }>(
          auth,
          'GET',
          `/snapshots${source ? `?sandboxId=${encodeURIComponent(source)}` : ''}`,
        );
        const rows = data?.snapshots ?? [];
        return rows.slice(0, options?.limit ?? rows.length).map(toSnapshot);
      },

      // A snapshot that is already gone (404) counts as deleted.
      delete: async (config: BuildPulseConfig, snapshotId: string): Promise<void> => {
        await request(resolveConfig(config), 'DELETE', `/snapshots/${encodeURIComponent(snapshotId)}`);
      },

      waitUntilReady: async (config: BuildPulseConfig, snapshotId: string, options?: { timeoutMs?: number }): Promise<void> => {
        await waitForSnapshot(resolveConfig(config), snapshotId, options?.timeoutMs);
      },
    },

    // A volume is a disk (ext4) that outlives its sandbox. It is mounted when a sandbox is created
    // (`volumes: [{ volume, mountPath }]`), read-write, on one sandbox at a time, in the volume's region.
    volume: {
      // `sizeBytes` is rounded up to whole GiB (`sizeGb` is taken as is); with neither the API's default
      // (10 GiB) applies. The volume is kept in `region`, else where this config creates its sandboxes.
      create: async (config: BuildPulseConfig, options: CreateVolumeOptions): Promise<BuildPulseVolume> => {
        const { region: defaultRegion, ...auth } = resolveConfig(config);
        const body: Record<string, unknown> = { name: options.name };
        const sizeGb = options.sizeGb ?? (options.sizeBytes === undefined ? undefined : Math.max(1, Math.ceil(options.sizeBytes / 2 ** 30)));
        if (sizeGb !== undefined) {
          if (typeof sizeGb !== 'number' || !Number.isFinite(sizeGb) || sizeGb <= 0) {
            throw new Error('A BuildPulse volume size is a positive number: pass sizeBytes (rounded up to whole GiB) or sizeGb');
          }
          body.sizeGb = Math.ceil(sizeGb);
        }
        const region = typeof options.region === 'string' && options.region ? options.region : defaultRegion;
        if (region) body.region = region;
        const { data } = await request<BuildPulseVolumeData>(auth, 'POST', '/volumes', body);
        if (!data) throw new Error('BuildPulse API returned no volume on create');
        return toVolume(data);
      },

      // By id or name. null for a volume that does not exist or is deleted.
      get: async (config: BuildPulseConfig, volumeIdOrName: string): Promise<BuildPulseVolume | null> => {
        const { data } = await request<BuildPulseVolumeData>(resolveConfig(config), 'GET', `/volumes/${encodeURIComponent(volumeIdOrName)}`);
        return data && data.state !== 'deleted' ? toVolume(data) : null;
      },

      list: async (config: BuildPulseConfig, options?: ListVolumesOptions): Promise<BuildPulseVolume[]> => {
        const { data } = await request<{ volumes: BuildPulseVolumeData[] }>(resolveConfig(config), 'GET', '/volumes');
        const rows = (data?.volumes ?? []).filter((row) => row.state !== 'deleted');
        return rows.slice(0, options?.limit ?? rows.length).map(toVolume);
      },

      // A volume that is already gone (404) counts as deleted. A sandbox delete returns before its volume
      // is free, so a delete sent right after one can be refused (409 volume_detaching) while the sandbox's
      // data is saved: that is retried for up to a minute. A volume a sandbox still holds (409
      // volume_in_use) stays refused.
      delete: async (config: BuildPulseConfig, volumeIdOrName: string): Promise<void> => {
        const auth = resolveConfig(config);
        const deadline = Date.now() + VOLUME_DELETE_RETRY_MS;
        for (let attempt = 0; ; attempt++) {
          try {
            await request(auth, 'DELETE', `/volumes/${encodeURIComponent(volumeIdOrName)}`);
            return;
          } catch (error) {
            if (!(error instanceof BuildPulseApiError) || error.status !== 409 || error.reason !== 'volume_detaching' || Date.now() >= deadline) throw error;
            await sleep(Math.max(0, Math.min(2_000, 500 * 2 ** attempt, deadline - Date.now())));
          }
        }
      },
    },
  },
});

export default buildpulse;
