/**
 * MIOSA Provider for ComputeSDK
 *
 * Wraps the MIOSA public sandbox API (https://api.miosa.ai/api/v1) behind
 * ComputeSDK's `defineProvider` framework. Sandboxes are Firecracker microVMs
 * that can graduate to persistent desktops, custom domains, and off-host
 * backups under your own brand.
 *
 * Auth: MIOSA API keys (`msk_*`) via `Authorization: Bearer <key>`.
 */

import { createHash } from "node:crypto";
import {
  defineProvider,
  escapeShellArg,
  InstanceSizeError,
  isUnifiedVolumeMounts,
  lifetimeSeconds,
  resolveVolumeRef,
  withVolumeSettle,
} from "@computesdk/provider";
import { RunnerClient } from "./runner-entry";
import type { RunnerRequestInit, RunnerTransport } from "@miosa/sdk";
import { miosaCommandLimit, miosaLifetime, MIOSA_MAX_TIMEOUT_MS, baseUrlFromEnv, DEFAULT_BASE_URL, miosaRegions, miosaSizes, usesDefaultAccountApi, miosaPauseCapabilities, miosaSnapshotCapabilities } from "./metadata";
import type { MiosaConfig, MiosaRuntime, MiosaRuntimeProfile } from "./metadata";

export { DEFAULT_BASE_URL, MIOSA_SIZE_CONTRACTS, miosaMetadata } from "./metadata";
export type { MiosaConfig, MiosaRuntime, MiosaRuntimeProfile } from "./metadata";

import {
  LAZY_CREATE_ENV,
  LazyCreate,
  RunRefused,
  canRunInCreate,
  isPlaceholderId,
  isRunRefusal,
  placeholderId,
  readRun,
  withRun,
  withoutRun,
} from "./lazy-create";
import type { RunOutcome, RunSpec } from "./lazy-create";

import type {
  CommandResult,
  InstanceInfo,
  InstanceSizeClass,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateVolumeOptions,
  FileEntry,
  ListVolumesOptions,
  ProviderInstance,
  ProviderInstanceManager,
  ProviderVolumeManager,
  RunCommandOptions,
  Volume,
} from "@computesdk/provider";

// ── Config ──────────────────────────────────────────────────────────────────
// MiosaConfig, MiosaRuntime, and MiosaRuntimeProfile live in ./metadata so
// @computesdk/miosa/metadata keeps its .d.ts free of ./index and SDK types.

const RUNTIME_PROFILE: Record<string, MiosaRuntimeProfile> = {
  firecracker: "standard",
  standard: "standard",
  soma: "soma",
  auto: "auto",
};

function parseStrictRuntimeProfile(raw: unknown): MiosaRuntimeProfile {
  if (typeof raw !== "string") {
    throw new Error("Invalid MIOSA sandbox runtime profile");
  }
  const resolved = RUNTIME_PROFILE[raw.trim().toLowerCase()];
  if (resolved === undefined) {
    throw new Error("Invalid MIOSA sandbox runtime profile");
  }
  return resolved;
}

function runtimeProfile(
  config: MiosaConfig,
  options?: CreateInstanceOptions,
): MiosaRuntimeProfile | undefined {
  const opts = options as
    | {
        runtime?: unknown;
        runtimeProfile?: unknown;
        runtime_profile?: unknown;
      }
    | undefined;
  const explicitOptionProfile = opts?.runtimeProfile ?? opts?.runtime_profile;
  if (explicitOptionProfile !== undefined) {
    return parseStrictRuntimeProfile(explicitOptionProfile);
  }
  if (typeof opts?.runtime === "string") {
    return RUNTIME_PROFILE[opts.runtime.trim().toLowerCase()];
  }
  if (config.runtimeProfile !== undefined) {
    return parseStrictRuntimeProfile(config.runtimeProfile);
  }
  if (config.runtime !== undefined) {
    return RUNTIME_PROFILE[config.runtime.trim().toLowerCase()];
  }
  if (typeof process !== "undefined") {
    const envRuntime =
      process.env?.MIOSA_RUNTIME ?? process.env?.MIOSA_SANDBOX_RUNTIME_PROFILE;
    if (envRuntime !== undefined && envRuntime.trim() !== "") {
      return RUNTIME_PROFILE[envRuntime.trim().toLowerCase()];
    }
  }
  return undefined;
}

// ── MIOSA API response shapes (subset the adapter consumes) ────────────────

/** Sandbox record as rendered by MIOSA's SandboxView. */
export interface MiosaSandboxRecord {
  id: string;
  slug: string;
  name: string | null;
  state: string;
  template_id: string | null;
  cpu_count: number | null;
  memory_mb: number | null;
  timeout_sec: number | null;
  metadata: Record<string, unknown> | null;
  preview_url: string | null;
  preview_domain: string | null;
  created_at: string;
  [key: string]: unknown;
}

interface MiosaExecResult {
  stdout?: string;
  stderr?: string;
  exit_code?: number;
  [key: string]: unknown;
}

interface MiosaFileListEntry {
  name: string;
  type: string;
  size_bytes?: number;
  modified_at?: string | null;
}

/**
 * Snapshot-id -> sandbox-id resolution cache. MIOSA scopes snapshot routes
 * under the owning sandbox, but ComputeSDK's snapshot.delete only carries the
 * snapshot id. Every snapshot that passes through create()/list() is
 * remembered here; delete() falls back to a bounded scan of the caller's
 * sandboxes when the id was minted by another process.
 *
 * Entries are keyed by the resolved API credential so a shared Node.js
 * process serving multiple tenants can never resolve (or time-observe) a
 * mapping cached by a different tenant.
 */
const snapshotSandboxIndex = new Map<string, string>();

function snapshotIndexKey(auth: { apiKey: string }, snapshotId: string): string {
  return `${auth.apiKey}:${snapshotId}`;
}

/**
 * Which transport created a sandbox. destroy only receives the id, never the
 * create-time handle, so it needs this to address the endpoint that actually
 * owns the sandbox.
 */
const sandboxTransport = new Map<string, "regional" | "account">();

/**
 * Per-sandbox regional runner origin (e.g. `https://3.run-us.miosa.ai`),
 * learned from create responses and 421 misdirects so streaming file uploads
 * and downloads address the owning runner host directly.
 */
const sandboxRunnerUrl = new Map<string, string>();

const STREAMING_THRESHOLD_BYTES = 1024 * 1024;
const RUNNER_STREAMED_PATHS_LIMIT = 512;

/** Upper bound on sandboxes examined by the delete() fallback scan. */
const SNAPSHOT_SCAN_LIMIT = 25;

export interface MiosaSnapshotRecord {
  id: string;
  sandbox_id: string;
  status: string;
  comment: string | null;
  created_at: string;
  [key: string]: unknown;
}

export interface MiosaVolumeRecord {
  id: string;
  name: string;
  size_bytes: number;
  used_bytes?: number | null;
  backend: string;
  status: string;
  metadata?: Record<string, unknown> | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface MiosaVolumeAttachmentRecord {
  id: string;
  volume_id: string;
  computer_id: string | null;
  service_id?: string | null;
  mount_path: string;
  read_only: boolean;
  status: string;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface MiosaVolume extends Volume {
  id: string;
  name: string;
  sizeBytes?: number;
  status?: string;
  backend?: string;
  native: MiosaVolumeRecord;
}

export interface MiosaAttachVolumeOptions {
  readOnly?: boolean;
}

/**
 * The native sandbox handle carried through ComputeSDK: the MIOSA sandbox
 * record plus the resolved client settings needed for instance operations.
 */
export interface MiosaSandbox {
  record: MiosaSandboxRecord;
  apiKey: string;
  baseUrl: string;
  /**
   * Set when this handle routes create/exec/destroy through the regional
   * sandbox endpoint (see "Regional sandbox endpoint" below). Carried on the
   * handle, not re-derived per call, because runCommand/filesystem/getInfo
   * only ever receive the handle - never the original MiosaConfig - so the
   * routing decision made at create()/getById()/list() time has to travel
   * with it.
   */
  runner?: RunnerRouting;
  /**
   * Direct origin of the regional runner host owning this sandbox
   * (e.g. `https://3.run-us.miosa.ai`), populated from create or a 421
   * misdirect response for streaming `/fs/upload` and `/fs/download` calls.
   */
  runnerUrl?: string;
  /**
   * Paths written to this regional sandbox via streaming `/fs/upload` (>1 MiB),
   * so subsequent `readFile` calls stream `/fs/download` on the first request
   * instead of hitting the 4 MiB JSON envelope ceiling first.
   */
  streamedPaths?: Set<string>;
  /**
   * Set while the sandbox is created lazily (see `MiosaConfig.lazyCreate`).
   * Until the create has run, `record` is a placeholder; the create fills in
   * `record`, `runner` and the credentials' routing in place, so every
   * holder of this handle sees the real sandbox.
   */
  lazy?: LazyHandle;
}

/** A sandbox whose create has not happened yet, or is happening now. */
export interface LazyHandle {
  readonly id: string;
  readonly create: LazyCreate<CreatedSandbox>;
}

/** What a create produced, and where the sandbox now lives. */
export interface CreatedSandbox {
  readonly record: MiosaSandboxRecord;
  /** True when the account API, not the regional endpoint, holds the sandbox. */
  readonly servedByAccountApi: boolean;
  /** Owning regional runner origin when served by a regional endpoint. */
  readonly runnerUrl?: string;
  /** The first command's outcome, when the create ran it. */
  readonly run?: RunOutcome;
}

// ── HTTP client ─────────────────────────────────────────────────────────────


const DEFAULT_TIMEOUT_MS = 300_000;

export interface MiosaHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly location?: string;
  readonly retryAfter?: string;
  text(): Promise<string>;
}

// A bounded HTTP/2 pool prevents 100 independent TLS handshakes without
// serializing the complete burst behind one connection. Every handshake a cold
// client opens is paid for before its first dispatch, so the pool has to be no
// larger than the burst can use before its first request is answered: measured
// from a fresh process, 4 sessions beat 8, 16 and 32 for a 100-request first
// burst, and 16 sessions cost a single request noticeably more than a small
// pool. Keep the override private to the transport so operators can reproduce
// runner-specific measurements without changing the ComputeSDK create
// contract.
const HTTP2_SESSION_COUNT = (() => {
  const configured = Number.parseInt(
    (typeof process !== "undefined"
      ? process.env.MIOSA_HTTP2_SESSION_COUNT
      : undefined) ?? "4",
    10,
  );

  return Number.isFinite(configured)
    ? Math.min(64, Math.max(1, configured))
    : 4;
})();

// A connect that neither succeeds nor fails - a blackholed route drops the
// SYN silently - never emits an event for the OS to time out on, and
// `http2.connect(origin, { timeout })` is ignored for TLS sockets (verified
// against Node 20/22). A session stuck in that state keeps its slot in the
// pool, so a request dispatched onto it waits out the OS connect timeout
// (over a minute) instead of failing fast, and the empty-pool rejection in
// selectSession is never reached because the session is never discarded.
// Bound the connect phase here instead. Keep the override private to the
// transport, like MIOSA_HTTP2_SESSION_COUNT, so operators can reproduce
// runner-specific measurements without changing the ComputeSDK contract.
const DEFAULT_HTTP2_CONNECT_TIMEOUT_MS = 10_000;

// Widen HTTP/2 receive flow-control windows from Node's 64 KiB RFC 7540
// default so large file transfers are not RTT-throttled: 16 MiB per-stream
// initial window, 256 KiB max frame size, and 32 MiB session window (matching
// SOMA runner's 16 MiB / 32 MiB H2 windows).
const HTTP2_INITIAL_WINDOW_SIZE = 16 * 1024 * 1024;
const HTTP2_MAX_FRAME_SIZE = 256 * 1024;
const HTTP2_LOCAL_WINDOW_SIZE = 32 * 1024 * 1024;
const HTTP2_BINARY_WRITE_CHUNK_BYTES = 256 * 1024;

// Compress runner PUT /fs/raw uploads >= 256 KiB with native node:zlib zstd-1
// when available (Node 22.15+ / 24+) so small files (e.g. 40 KiB) pay zero
// compression overhead while large transfers get streaming zstd speedups.
const ZSTD_COMPRESS_MIN_BYTES = 256 * 1024;
const ZSTD_COMPRESSION_LEVEL = 1;
const ZSTD_COMPRESSION_LEVEL_FALLBACK_PARAM = 100;
const RUNNER_CAPABILITY_CACHE_LIMIT = 128;
const RUNNER_FS_MAX_MISDIRECT_FOLLOWS = 2;

export interface MiosaZstdCodec {
  readonly compress: (data: Uint8Array, level?: number) => Promise<Buffer>;
  readonly decompress: (data: Uint8Array) => Promise<Buffer>;
  readonly createDecompressStream?: () => import("node:stream").Transform;
}

type NodeZstdCallback = (err: Error | null, result: Buffer) => void;
interface NodeZlibWithZstd {
  readonly zstdCompress?: (
    buf: Uint8Array,
    options: { params?: Record<number, number> },
    callback: NodeZstdCallback,
  ) => void;
  readonly zstdDecompress?: (
    buf: Uint8Array,
    callback: NodeZstdCallback,
  ) => void;
  readonly createZstdDecompress?: () => import("node:stream").Transform;
  readonly constants?: { readonly ZSTD_c_compressionLevel?: number };
}

let cachedNodeZstdCodec: Promise<MiosaZstdCodec | undefined> | undefined;

/**
 * Lazily feature-detects Node's built-in `node:zlib` zstd APIs (Node 22.15+ /
 * Node 24+) with zero npm dependencies. Returns `undefined` on older Node
 * versions and non-Node runtimes so transfers degrade cleanly to plain HTTP/2.
 */
export function getNodeZstdCodec(): Promise<MiosaZstdCodec | undefined> {
  if (cachedNodeZstdCodec === undefined) {
    cachedNodeZstdCodec = (async () => {
      if (typeof process === "undefined" || !process.versions?.node) {
        return undefined;
      }
      try {
        const zlib = (await import("node:zlib")) as unknown as NodeZlibWithZstd;
        const compressFn = zlib.zstdCompress;
        const decompressFn = zlib.zstdDecompress;
        if (
          typeof compressFn !== "function" ||
          typeof decompressFn !== "function"
        ) {
          return undefined;
        }
        const levelParam =
          typeof zlib.constants?.ZSTD_c_compressionLevel === "number"
            ? zlib.constants.ZSTD_c_compressionLevel
            : ZSTD_COMPRESSION_LEVEL_FALLBACK_PARAM;
        const createStreamFn =
          typeof zlib.createZstdDecompress === "function"
            ? zlib.createZstdDecompress
            : undefined;
        return {
          compress: (
            data: Uint8Array,
            level = ZSTD_COMPRESSION_LEVEL,
          ): Promise<Buffer> =>
            new Promise((resolve, reject) => {
              compressFn(
                data,
                { params: { [levelParam]: level } },
                (err, out) => {
                  if (err) reject(err);
                  else resolve(out);
                },
              );
            }),
          decompress: (data: Uint8Array): Promise<Buffer> =>
            new Promise((resolve, reject) => {
              decompressFn(data, (err, out) => {
                if (err) reject(err);
                else resolve(out);
              });
            }),
          ...(createStreamFn !== undefined
            ? { createDecompressStream: () => createStreamFn() }
            : {}),
        };
      } catch {
        return undefined;
      }
    })();
  }
  return cachedNodeZstdCodec;
}

const runnerBinaryHttp2Origins = new Set<string>();
const runnerZstdUploadUnsupported = new Set<string>();
const runnerRawUploadUnsupported = new Set<string>();

function rememberBounded(set: Set<string>, key: string): void {
  if (set.has(key)) return;
  if (set.size >= RUNNER_CAPABILITY_CACHE_LIMIT) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function hasZstdContentEncoding(value: string | undefined): boolean {
  if (!value) return false;
  return value
    .split(",")
    .some((token) => token.trim().toLowerCase() === "zstd");
}

// Node stores a timer delay as a signed 32-bit integer, so a larger value does
// not buy a longer wait: it warns and fires after about a millisecond, which
// would destroy every session the moment it connects. Keep the override inside
// a range a timer can actually represent, and well below an interval that
// would make the bound meaningless.
const MAX_HTTP2_CONNECT_TIMEOUT_MS = 120_000;

function http2ConnectTimeoutMs(): number {
  const configured = Number.parseInt(
    (typeof process !== "undefined"
      ? process.env.MIOSA_HTTP2_CONNECT_TIMEOUT_MS
      : undefined) ?? "",
    10,
  );

  return Number.isFinite(configured) && configured > 0
    ? Math.min(configured, MAX_HTTP2_CONNECT_TIMEOUT_MS)
    : DEFAULT_HTTP2_CONNECT_TIMEOUT_MS;
}

// How long a cold client waits for the rest of its pool to connect before the
// first dispatch on an origin. Once any session is ready the wait is skipped
// entirely, so this is spent at most once per process per origin. It is
// bounded so an endpoint that never connects still reaches the fail-fast path
// below instead of stalling here.
const COLD_START_WARMUP_MS = 50;

/**
 * Resolves once every session in the pool is ready, or the pool is empty, or
 * `timeoutMs` elapses - whichever happens first.
 */
function waitForPoolWarm(
  pool: Http2SessionPool,
  timeoutMs: number,
): Promise<void> {
  const target = () => Math.min(HTTP2_SESSION_COUNT, pool.sessions.length);
  const warm = () => pool.sessions.length === 0 || pool.ready.size >= target();
  if (warm()) return Promise.resolve();

  return new Promise((resolve) => {
    let warmTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (warmTimer !== undefined) clearTimeout(warmTimer);
      warmTimer = undefined;
      pool.capacityEvents.off("change", onChange);
      resolve();
    };
    const onChange = () => {
      if (warm()) finish();
    };
    warmTimer = setTimeout(finish, timeoutMs);
    pool.capacityEvents.on("change", onChange);
  });
}

interface Http2SessionPool {
  sessions: import("node:http2").ClientHttp2Session[];
  // Sessions whose TLS + HTTP/2 handshake has completed. Dispatching onto a
  // session that has not connected yet makes the request pay that session's
  // full handshake as first-byte latency - at burst start that is every
  // request in the burst, serialized behind 16 cold connects.
  ready: Set<import("node:http2").ClientHttp2Session>;
  firstReady: Promise<void>;
  resolveFirstReady: () => void;
  // Round-robin cursor used only while no session has connected yet (see
  // selectSession): once at least one session is ready, dispatch picks the
  // least-loaded ready session instead of rotating blindly.
  next: number;
  inFlight: number;
  // Open streams per session, used to find the least-loaded ready session and
  // to tell whether a session still has room under its own advertised
  // concurrent-stream limit. Cleared as streams finish or a session closes.
  inFlightBySession: Map<import("node:http2").ClientHttp2Session, number>;
  // Fires whenever dispatch-relevant state changes: a session joins `ready`,
  // a stream finishes, or a session is discarded. selectSession races a short
  // wait on this against a bound, so it is never worse than polling but never
  // sleeps the full bound when capacity frees up early.
  capacityEvents: import("node:events").EventEmitter;
  // Most recent connection failure, kept so selectSession can reject with a
  // real cause when every session has failed. Cleared on a successful connect.
  lastError: Error | undefined;
  // Set once a request has been dispatched on this pool.
  used?: boolean;
}

interface EnsureOptions {
  // Returns true when the caller no longer wants the pool, checked after the
  // module imports resolve and before any session is opened.
  abandoned?: () => boolean;
}

class PreconnectAbandoned extends Error {}

// Bumped by every closeMiosaConnections() call. A preconnect still loading its
// modules when the close happens compares against this and opens nothing.
let closeEpoch = 0;

// The pool opened by the import-time preconnect, before any provider config
// exists. `claimed` is set once a provider resolves to the same origin;
// `cancelled` stops a preconnect that is still loading from opening anything.
const importPreconnect: {
  origin?: string;
  claimed: boolean;
  cancelled: boolean;
} = { claimed: false, cancelled: false };

// A provider given an explicit baseUrl on a different origin never uses the
// default-origin pool the import opened, so release it unless something has.
function releaseUnusedImportPool(origin: string): void {
  if (importPreconnect.origin === undefined) return;
  if (origin === importPreconnect.origin) {
    importPreconnect.claimed = true;
    return;
  }
  if (importPreconnect.claimed) return;
  importPreconnect.cancelled = true;
  const pool = http2SessionPools.get(importPreconnect.origin);
  if (pool && !pool.used) closePool(importPreconnect.origin, pool);
}

function closePool(origin: string, pool: Http2SessionPool): void {
  for (const session of pool.sessions) {
    try {
      session.close();
    } catch {
      // Session already closed.
    }
  }
  pool.sessions = [];
  pool.inFlight = 0;
  if (http2SessionPools.get(origin) === pool) http2SessionPools.delete(origin);
}

// A pooled HTTP/2 session holds a ref'd socket handle, which keeps the Node
// event loop alive. Idle sessions are therefore unref'd so a finished script
// exits on its own, and re-ref'd only while a request is actually in flight so
// the process cannot exit out from under a pending response.
function setPoolRef(pool: Http2SessionPool, referenced: boolean): void {
  for (const session of pool.sessions) {
    try {
      if (referenced) session.ref();
      else session.unref();
    } catch {
      // Session already closed; nothing to (un)reference.
    }
  }
}

const http2SessionPools = new Map<string, Http2SessionPool>();

class MiosaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "MiosaApiError";
  }
}

function canUseNodeHttp2(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    typeof process !== "undefined" &&
    Boolean(process.versions?.node) &&
    process.env?.NODE_ENV !== "test"
  );
}

// Loaded once per process. A fresh `import()` on every request pays the module
// loader's resolve and load hooks each time, which is measurable when a
// TypeScript loader such as tsx is registered: at 100 concurrent requests it
// adds tens of milliseconds to every first request. Awaiting a cached promise
// is a microtask. The import stays dynamic so environments without
// `node:http2` never evaluate it (see canUseNodeHttp2).
function importNodeHttp2Modules() {
  return Promise.all([import("node:http2"), import("node:events")]);
}

let nodeHttp2Modules: ReturnType<typeof importNodeHttp2Modules> | undefined;

function loadNodeHttp2Modules(): ReturnType<typeof importNodeHttp2Modules> {
  if (nodeHttp2Modules === undefined) {
    nodeHttp2Modules = importNodeHttp2Modules();
  }
  return nodeHttp2Modules;
}

async function ensureHttp2Sessions(
  origin: string,
  options: EnsureOptions = {},
): Promise<Http2SessionPool> {
  const [http2, { EventEmitter }] = await loadNodeHttp2Modules();
  if (options.abandoned?.()) throw new PreconnectAbandoned();
  let resolveFirstReady: () => void = () => {};
  const firstReady = new Promise<void>((resolve) => {
    resolveFirstReady = resolve;
  });
  const pool = http2SessionPools.get(origin) ?? {
    sessions: [],
    ready: new Set<import("node:http2").ClientHttp2Session>(),
    firstReady,
    resolveFirstReady,
    next: 0,
    inFlight: 0,
    inFlightBySession: new Map<
      import("node:http2").ClientHttp2Session,
      number
    >(),
    // Every concurrent request parks a listener here; the count is unbounded.
    capacityEvents: new EventEmitter().setMaxListeners(0),
    lastError: undefined,
  };
  // A fully-recycled pool (every session discarded) must re-arm the
  // cold-start gate: the original firstReady stays resolved forever, so a
  // later refill would otherwise skip the wait and land on cold sessions.
  if (pool.sessions.length === 0 && pool.ready.size === 0) {
    pool.firstReady = firstReady;
    pool.resolveFirstReady = resolveFirstReady;
  }
  pool.sessions = pool.sessions.filter(
    (candidate) => !candidate.closed && !candidate.destroyed,
  );
  http2SessionPools.set(origin, pool);

  while (pool.sessions.length < HTTP2_SESSION_COUNT) {
    const session = http2.connect(origin, {
      settings: {
        initialWindowSize: HTTP2_INITIAL_WINDOW_SIZE,
        maxFrameSize: HTTP2_MAX_FRAME_SIZE,
      },
    });
    // Preconnected sessions start idle, so they must not hold the event loop.
    if (pool.inFlight === 0) {
      try {
        session.unref();
      } catch {
        // Session already closed.
      }
    }
    pool.sessions.push(session);

    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const stopConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };

    session.once("connect", () => {
      stopConnectTimer();
      if (typeof session.setLocalWindowSize === "function") {
        try {
          session.setLocalWindowSize(HTTP2_LOCAL_WINDOW_SIZE);
        } catch {
          // Session already closed.
        }
      }
      pool.ready.add(session);
      pool.lastError = undefined;
      pool.resolveFirstReady();
      pool.capacityEvents.emit("change");
    });

    const discard = (cause?: unknown) => {
      stopConnectTimer();
      if (cause instanceof Error) pool.lastError = cause;
      pool.ready.delete(session);
      pool.sessions = pool.sessions.filter(
        (candidate) => candidate !== session,
      );
      pool.inFlightBySession.delete(session);
      pool.capacityEvents.emit("change");
    };
    session.once("close", discard);
    session.once("error", discard);
    session.once("goaway", discard);

    // Give up on a connect that has produced no event of its own, drop it from
    // the pool, and record why: the pooled session is the only thing keeping a
    // dispatched request pending, so this is what turns a silent blackhole into
    // a connection error the caller can see.
    const connectTimeoutMs = http2ConnectTimeoutMs();
    connectTimer = setTimeout(() => {
      connectTimer = undefined;
      discard(
        new Error(
          `MIOSA HTTP/2 connect to ${origin} timed out after ${connectTimeoutMs} ms`,
        ),
      );
      try {
        session.destroy();
      } catch {
        // Session already closed.
      }
    }, connectTimeoutMs);
    // A pending connect must not hold the process open by itself; a request
    // already waiting on this session keeps the loop alive anyway.
    connectTimer.unref?.();
  }

  return pool;
}

// Node reports this as a session's maxConcurrentStreams before its SETTINGS
// frame has arrived (verified against Node 20/22's http2 implementation): a
// placeholder, not "unlimited". Treating it as the cap for a session we
// haven't heard from yet is exactly as conservative as Node's own client
// already is, so it adds no new risk - it only stops us from reading
// "unlimited" into a session that may turn out to allow far fewer streams.
const DEFAULT_SESSION_STREAM_CAP = 100;

function sessionStreamCapacity(
  session: import("node:http2").ClientHttp2Session,
): number {
  const advertised = session.remoteSettings?.maxConcurrentStreams;
  return typeof advertised === "number" && advertised >= 0
    ? advertised
    : DEFAULT_SESSION_STREAM_CAP;
}

// Among the ready sessions, the one with the most spare capacity under its
// own advertised stream limit - undefined only when `ready` is empty.
function leastLoadedReady(pool: Http2SessionPool):
  | {
      session: import("node:http2").ClientHttp2Session;
      spare: number;
    }
  | undefined {
  let best: import("node:http2").ClientHttp2Session | undefined;
  let bestSpare = -Infinity;
  for (const session of pool.ready) {
    const spare =
      sessionStreamCapacity(session) -
      (pool.inFlightBySession.get(session) ?? 0);
    if (spare > bestSpare) {
      bestSpare = spare;
      best = session;
    }
  }
  return best === undefined ? undefined : { session: best, spare: bestSpare };
}

function waitForCapacityChange(
  pool: Http2SessionPool,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const onChange = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      pool.capacityEvents.off("change", onChange);
      resolve();
    }, timeoutMs);
    pool.capacityEvents.once("change", onChange);
  });
}

// How long to wait, in total, for a ready session to free up a stream slot
// before dispatching onto whichever session is least bad anyway. This only
// ever triggers when every ready session is already at its own advertised
// cap - the common case (one ready session with room) returns immediately.
const CAPACITY_WAIT_STEP_MS = 20;
const CAPACITY_WAIT_BUDGET_MS = 200;

// Picks a session to dispatch onto and reserves a stream slot on it: the
// least-loaded ready session with room under its own stream cap, waiting
// briefly only while every ready session is saturated (or none is ready yet),
// and otherwise falling back to the connecting pool so a request is never
// stalled indefinitely. Selection and reservation happen in one synchronous
// step (no await between them), so a burst of concurrent callers each sees the
// load the previous one just added instead of all picking the same session.
// The caller releases the slot in its finally block. Rejects with the last
// connection error once the wait budget is spent and no session remains.
async function selectSession(
  pool: Http2SessionPool,
  waitBudgetMs: number,
): Promise<import("node:http2").ClientHttp2Session> {
  const reserve = (session: import("node:http2").ClientHttp2Session) => {
    pool.inFlightBySession.set(
      session,
      (pool.inFlightBySession.get(session) ?? 0) + 1,
    );
    return session;
  };
  const deadline = Date.now() + waitBudgetMs;
  for (;;) {
    const pick = leastLoadedReady(pool);
    if (pick !== undefined && (pick.spare > 0 || Date.now() >= deadline)) {
      return reserve(pick.session);
    }
    if (pick === undefined && Date.now() >= deadline) {
      if (pool.sessions.length > 0) {
        const candidate = pool.sessions[pool.next % pool.sessions.length]!;
        pool.next = (pool.next + 1) % pool.sessions.length;
        return reserve(candidate);
      }
      throw (
        pool.lastError ?? new Error("MIOSA HTTP/2 connection failed")
      );
    }
    await waitForCapacityChange(pool, CAPACITY_WAIT_STEP_MS);
  }
}

function hasUsableCredentials(config: MiosaConfig): boolean {
  const apiKey =
    config.apiKey ??
    (typeof process !== "undefined" ? process.env?.MIOSA_API_KEY : undefined) ??
    "";
  return apiKey.startsWith("msk_");
}

function preconnectMiosa(
  config: MiosaConfig,
  options: { onImport?: boolean } = {},
): void {
  // Preconnect runs before resolveAuth, so check credentials here too: a
  // misconfigured provider must not open a pool of TLS connections it can
  // never use. resolveAuth still raises the descriptive error on first call.
  if (!hasUsableCredentials(config)) return;

  // With the regional endpoint in use, create/exec/destroy never touch the
  // account API, so only the runner client is warmed. The account API pool
  // (list, getById, getUrl, filesystem, snapshots, fallback creates) opens
  // when a call first goes there: warming it here would put its TLS
  // handshakes on the thread ahead of the runner connections.
  const runner = resolveRunnerRouting(config);
  if (runner) {
    // resolveAuth cannot throw here: the credentials were checked above. It
    // also keys the warmed client exactly as the first create will look it up.
    void getRunnerClient(resolveAuth(config)).catch(() => undefined);
    return;
  }

  const baseUrl = (config.baseUrl ?? baseUrlFromEnv()).replace(/\/+$/, "");
  const url = new URL(baseUrl);

  if (canUseNodeHttp2(url)) {
    const epoch = closeEpoch;
    if (options.onImport) {
      importPreconnect.origin = url.origin;
    } else if (config.baseUrl !== undefined) {
      releaseUnusedImportPool(url.origin);
    } else if (url.origin === importPreconnect.origin) {
      importPreconnect.claimed = true;
    }
    void ensureHttp2Sessions(url.origin, {
      abandoned: () =>
        epoch !== closeEpoch ||
        (options.onImport === true && importPreconnect.cancelled),
    }).catch(() => undefined);
  }
}

/**
 * Close every pooled HTTP/2 session.
 *
 * Sessions are unref'd while idle, so this is not required for a process to
 * exit. It is here for callers that want to release sockets deterministically,
 * such as long-lived hosts creating providers for many different origins.
 */
export function closeMiosaConnections(): void {
  closeEpoch += 1;
  for (const [origin, pool] of [...http2SessionPools]) closePool(origin, pool);
  http2SessionPools.clear();
  runnerBinaryHttp2Origins.clear();
  runnerZstdUploadUnsupported.clear();
  runnerRawUploadUnsupported.clear();
}

export interface MiosaHttp2BinaryResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
  readonly decompressed: boolean;
}

function waitForHttp2StreamDrain(
  stream: import("node:http2").ClientHttp2Stream,
): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      stream.off("drain", done);
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.once("drain", done);
    stream.once("close", done);
    stream.once("error", done);
  });
}

/**
 * Pooled HTTP/2 binary transfer supporting chunked backpressure uploads
 * (256 KiB slices so 64-128 MiB bodies never trigger NGHTTP2_ENHANCE_YOUR_CALM)
 * and optional streaming zstd decompression on 2xx responses.
 */
export async function nodeHttp2BinaryRequest(
  url: URL,
  method: "GET" | "PUT",
  headers: Record<string, string>,
  options: {
    body?: Uint8Array;
    zstdCodec?: MiosaZstdCodec;
    trackRunnerOrigin?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<MiosaHttp2BinaryResponse> {
  const [http2] = await loadNodeHttp2Modules();
  const origin = url.origin;
  const pool = await ensureHttp2Sessions(origin);
  pool.used = true;
  if (options.trackRunnerOrigin) runnerBinaryHttp2Origins.add(origin);

  if (pool.inFlight === 0) setPoolRef(pool, true);
  pool.inFlight += 1;

  if (pool.ready.size === 0) {
    let firstReadyTimer: ReturnType<typeof setTimeout> | undefined;
    let onChange: (() => void) | undefined;
    await Promise.race([
      pool.firstReady,
      new Promise<void>((resolve) => {
        firstReadyTimer = setTimeout(resolve, 1000);
      }),
      new Promise<void>((resolve) => {
        onChange = () => {
          if (pool.sessions.length === 0) resolve();
        };
        pool.capacityEvents.on("change", onChange);
      }),
    ]);
    if (firstReadyTimer !== undefined) clearTimeout(firstReadyTimer);
    if (onChange !== undefined) pool.capacityEvents.off("change", onChange);

    await waitForPoolWarm(pool, COLD_START_WARMUP_MS);
  }

  let session: import("node:http2").ClientHttp2Session | undefined;
  try {
    session = await selectSession(
      pool,
      pool.ready.size === 0 ? 0 : CAPACITY_WAIT_BUDGET_MS,
    );
    const reserved = session;
    const bodyBytes = options.body;
    const timeoutMs = options.timeoutMs ?? RUNNER_HOST_REQUEST_TIMEOUT_MS;
    return await new Promise<MiosaHttp2BinaryResponse>((resolve, reject) => {
      let status = 0;
      let settled = false;
      let stopWriting = false;
      let responseReceived = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let decompressStream: import("node:stream").Transform | undefined;
      const responseHeaders: Record<string, string> = {};
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const request = reserved.request(
        {
          ":method": method,
          ":path": `${url.pathname}${url.search}`,
          ...headers,
          ...(bodyBytes === undefined
            ? {}
            : { "content-length": String(bodyBytes.byteLength) }),
        },
        bodyBytes === undefined ? { endStream: true } : undefined,
      );

      const clearDeadline = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };

      const closeRequestQuietly = (code?: number) => {
        if (request.closed || request.destroyed) return;
        try {
          if (code !== undefined) request.close(code);
          else request.close();
        } catch {
          // Stream already closed.
        }
      };

      const finishResolve = (res: MiosaHttp2BinaryResponse) => {
        if (settled) return;
        settled = true;
        stopWriting = true;
        clearDeadline();
        closeRequestQuietly();
        resolve(res);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        stopWriting = true;
        clearDeadline();
        if (decompressStream && !decompressStream.destroyed) {
          decompressStream.destroy();
        }
        closeRequestQuietly(http2.constants.NGHTTP2_CANCEL);
        reject(err);
      };

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timeoutTimer = setTimeout(() => {
          finishReject(
            Object.assign(
              new Error(
                `MIOSA HTTP/2 binary request ${method} ${url.pathname} timed out after ${timeoutMs}ms`,
              ),
              { code: "ERR_HTTP2_STREAM_CANCEL" },
            ),
          );
        }, timeoutMs);
      }

      request.on("response", (rawHeaders) => {
        responseReceived = true;
        status = Number(rawHeaders[":status"] ?? 0);
        if (status >= 400) stopWriting = true;
        for (const [key, value] of Object.entries(rawHeaders)) {
          if (key.startsWith(":") || value === undefined) continue;
          responseHeaders[key.toLowerCase()] = Array.isArray(value)
            ? value.join(", ")
            : String(value);
        }

        const isZstd = hasZstdContentEncoding(
          responseHeaders["content-encoding"],
        );
        if (
          isZstd &&
          status >= 200 &&
          status < 300 &&
          options.zstdCodec?.createDecompressStream
        ) {
          decompressStream = options.zstdCodec.createDecompressStream();
          decompressStream.on("data", (chunk: Buffer | Uint8Array) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(buf);
            totalBytes += buf.byteLength;
          });
          decompressStream.once("error", (err) => {
            finishReject(err);
          });
          decompressStream.once("end", () => {
            finishResolve({
              ok: status >= 200 && status < 300,
              status,
              headers: responseHeaders,
              body: Buffer.concat(chunks, totalBytes),
              decompressed: true,
            });
          });
          request.pipe(decompressStream);
          return;
        }

        request.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf);
          totalBytes += buf.byteLength;
        });
        request.once("end", () => {
          finishResolve({
            ok: status >= 200 && status < 300,
            status,
            headers: responseHeaders,
            body: Buffer.concat(chunks, totalBytes),
            decompressed: false,
          });
        });
      });

      request.once("error", (err) => {
        finishReject(err);
      });
      request.once("close", () => {
        const rstCode = request.rstCode ?? 0;
        if (!settled && (!responseReceived || !decompressStream || rstCode !== 0)) {
          const closeErr = Object.assign(
            new Error(
              `MIOSA HTTP/2 stream closed before response completed (rstCode=${String(rstCode)})`,
            ),
            { code: "ERR_HTTP2_STREAM_ERROR", rstCode },
          );
          finishReject(closeErr);
        }
      });

      if (bodyBytes !== undefined) {
        void (async () => {
          try {
            for (
              let offset = 0;
              offset < bodyBytes.byteLength;
              offset += HTTP2_BINARY_WRITE_CHUNK_BYTES
            ) {
              if (stopWriting || request.closed || request.destroyed) return;
              const end = Math.min(
                offset + HTTP2_BINARY_WRITE_CHUNK_BYTES,
                bodyBytes.byteLength,
              );
              const slice = bodyBytes.subarray(offset, end);
              let ok: boolean;
              try {
                ok = request.write(slice);
              } catch {
                return;
              }
              if (!ok) {
                await waitForHttp2StreamDrain(request);
              }
            }
            if (!stopWriting && !request.closed && !request.destroyed) {
              request.end();
            }
          } catch (err) {
            finishReject(err);
          }
        })();
      }
    });
  } finally {
    pool.inFlight -= 1;
    if (pool.inFlight <= 0) {
      pool.inFlight = 0;
      setPoolRef(pool, false);
    }
    if (session !== undefined) {
      const remaining = (pool.inFlightBySession.get(session) ?? 1) - 1;
      if (remaining > 0) pool.inFlightBySession.set(session, remaining);
      else pool.inFlightBySession.delete(session);
    }
    pool.capacityEvents.emit("change");
  }
}

/**
 * The HTTP/2 pool transport used whenever `canUseNodeHttp2` allows it.
 *
 * Exported so the pool's dispatch and capacity handling can be covered
 * directly against a real `node:http2` server; other provider tests stub
 * `fetch` and never take this path (it is disabled under `NODE_ENV=test`).
 */
export async function nodeHttp2Request(
  url: URL,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  headers: Record<string, string>,
  body?: string,
): Promise<MiosaHttpResponse> {
  const origin = url.origin;
  const pool = await ensureHttp2Sessions(origin);
  pool.used = true;

  if (pool.inFlight === 0) setPoolRef(pool, true);
  pool.inFlight += 1;

  // Cold start: nothing on this origin has connected yet. Wait for the first
  // session, then for the rest of the pool. One ready session can answer a
  // single request, but a burst spreads only once its peers are ready too:
  // dispatched any earlier, the requests concentrate on whichever session
  // connected first and each pays a handshake on its critical path. Both waits
  // are bounded (1s, then COLD_START_WARMUP_MS): if no session ever connects
  // (unreachable or misconfigured endpoint), selectSession falls through to
  // the connecting pool below and the request itself surfaces the connection
  // error promptly. Once any session is ready this whole branch is skipped, so
  // a warm client pays none of it.
  if (pool.ready.size === 0) {
    let firstReadyTimer: ReturnType<typeof setTimeout> | undefined;
    let onChange: (() => void) | undefined;
    await Promise.race([
      pool.firstReady,
      new Promise<void>((resolve) => {
        firstReadyTimer = setTimeout(resolve, 1000);
      }),
      // Every connection failed: stop waiting and let selectSession reject.
      new Promise<void>((resolve) => {
        onChange = () => {
          if (pool.sessions.length === 0) resolve();
        };
        pool.capacityEvents.on("change", onChange);
      }),
    ]);
    if (firstReadyTimer !== undefined) clearTimeout(firstReadyTimer);
    if (onChange !== undefined) pool.capacityEvents.off("change", onChange);

    await waitForPoolWarm(pool, COLD_START_WARMUP_MS);
  }

  // Dispatch to the least-loaded ready session, respecting its own advertised
  // stream cap, rather than a quorum wait at burst start: a single ready
  // session already has room for its whole cap's worth of concurrent
  // requests, so holding the burst for more sessions to connect only adds
  // latency without avoiding anything. The wait above may have already used
  // its budget finding this session, so give it none left to spend here.
  let session: import("node:http2").ClientHttp2Session | undefined;
  try {
    session = await selectSession(
      pool,
      pool.ready.size === 0 ? 0 : CAPACITY_WAIT_BUDGET_MS,
    );
    const reserved = session;
    return await new Promise<MiosaHttpResponse>((resolve, reject) => {
      let status = 0;
      let location: string | undefined;
      let retryAfter: string | undefined;
      const chunks: Buffer[] = [];
      const request = reserved.request({
        ":method": method,
        ":path": `${url.pathname}${url.search}`,
        ...headers,
        ...(body === undefined
          ? {}
          : { "content-length": Buffer.byteLength(body).toString() }),
      });

      request.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"] ?? 0);
        const rawLocation = responseHeaders["location"];
        if (typeof rawLocation === "string" && rawLocation !== "") {
          location = rawLocation;
        } else if (Array.isArray(rawLocation) && rawLocation[0]) {
          location = rawLocation[0];
        }
        const rawRetryAfter = responseHeaders["retry-after"];
        if (typeof rawRetryAfter === "string" && rawRetryAfter !== "") {
          retryAfter = rawRetryAfter;
        } else if (Array.isArray(rawRetryAfter) && rawRetryAfter[0]) {
          retryAfter = rawRetryAfter[0];
        }
      });
      request.on("data", (chunk: Buffer | Uint8Array) => {
        chunks.push(Buffer.from(chunk));
      });
      request.once("error", reject);
      request.once("end", () => {
        const responseBody = Buffer.concat(chunks).toString("utf8");
        resolve({
          ok: status >= 200 && status < 300,
          status,
          ...(location !== undefined ? { location } : {}),
          ...(retryAfter !== undefined ? { retryAfter } : {}),
          text: async () => responseBody,
        });
      });
      request.end(body);
    });
  } finally {
    pool.inFlight -= 1;
    if (pool.inFlight <= 0) {
      pool.inFlight = 0;
      setPoolRef(pool, false);
    }
    if (session !== undefined) {
      const remaining = (pool.inFlightBySession.get(session) ?? 1) - 1;
      if (remaining > 0) pool.inFlightBySession.set(session, remaining);
      else pool.inFlightBySession.delete(session);
    }
    pool.capacityEvents.emit("change");
  }
}

async function sendMiosaRequest(
  url: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  headers: Record<string, string>,
  body?: string,
): Promise<MiosaHttpResponse> {
  const parsedUrl = new URL(url);
  if (canUseNodeHttp2(parsedUrl)) {
    return nodeHttp2Request(parsedUrl, method, headers, body);
  }

  return fetch(url, { method, headers, body });
}

// ── Regional sandbox endpoint ─────────────────────────────────────────
//
// MIOSA serves sandbox operations - create, exec, destroy - from regional
// endpoints at run-<region>.miosa.ai. api.miosa.ai remains the account API
// and still serves everything else. This is the default transport; turn it
// off per provider with `runnerMode: false`, or per process with
// MIOSA_RUNNER_MODE=0.
//
// Control-plane operations (list, getById, getInfo, getUrl/expose, snapshots)
// keep using the account API above: the regional endpoint does not expose
// them, and expose/snapshots stay on the account API regardless. Filesystem
// is the exception — the account API 404s the id of a sandbox it did not
// create, so a regional sandbox's fs ops ride the runner's own
// `filesystem.*` routes instead (see miosaFs).
//
// A create the regional endpoint does not serve - templates, images,
// snapshots, and shapes above the standard sandbox size - is handed to the
// account API rather than failing, so every shape keeps working. The region
// defaults to `us` unless `runnerBaseDomain` overrides the host entirely.

/**
 * The MIOSA_RUNNER_MODE switch. Only an explicit disable turns the regional
 * endpoint off, so an unset, empty or unrecognised value leaves the default
 * (enabled) in place.
 */
function readRunnerModeEnv(): boolean | undefined {
  const raw =
    typeof process !== "undefined" ? process.env?.MIOSA_RUNNER_MODE : undefined;
  if (raw === undefined) return undefined;
  const normalised = raw.trim().toLowerCase();
  if (normalised === "0" || normalised === "false") return false;
  if (normalised === "1" || normalised === "true") return true;
  return undefined;
}

export interface RunnerRouting {
  /** Overrides `miosa.ai` - for self-hosted / test deployments (RunnerClientOptions.baseDomain). */
  readonly baseDomain?: string;
}


/**
 * Regional routing is on by default only against MIOSA's own account API. A
 * provider pointed at a custom control plane stays on it unless the caller
 * asks for the regional endpoint, with `runnerMode: true`,
 * MIOSA_RUNNER_MODE=1, or a `runnerBaseDomain` of their own choosing.
 * `runnerMode: false` and MIOSA_RUNNER_MODE=0 always win.
 */
function resolveRunnerRouting(config: MiosaConfig): RunnerRouting | undefined {
  const explicit = config.runnerMode ?? readRunnerModeEnv();
  if (explicit === false) return undefined;
  const asked = explicit === true || config.runnerBaseDomain !== undefined;
  if (!asked && !usesDefaultAccountApi(config)) return undefined;
  return config.runnerBaseDomain ? { baseDomain: config.runnerBaseDomain } : {};
}

/** Resolved credentials plus the routing they were resolved for. */
interface MiosaAuth {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly runner?: RunnerRouting;
}

/**
 * Failures of an account-API create made on the regional endpoint's behalf.
 * Such a POST may have provisioned a sandbox before its response was lost,
 * so it must never be mistaken for a regional decline and sent again.
 */
const accountApiCreateFailures = new WeakSet<object>();

function markAccountApiCreateFailure(error: unknown): unknown {
  const marked =
    typeof error === "object" && error !== null
      ? error
      : new Error(String(error));
  accountApiCreateFailures.add(marked);
  return marked;
}

/** DNS failures that mean the regional hostname never resolved. */
const UNRESOLVED_HOST_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);

/**
 * True only when the regional endpoint provably refused a create before it
 * provisioned anything, so the account API can serve it without risking a
 * second sandbox:
 * - the request was never sent: the connection could not be opened
 *   (`RunnerConnectError`), the hostname did not resolve, or it resolved to
 *   no runner;
 * - every runner tried answered that it would not admit the create: 429
 *   (`rate_limited`, `runtime_busy`), `feed_stale`, or 401 for a key the
 *   runners have not learned yet. The SDK already moves on to the next
 *   runner address for these and throws once it runs out.
 *
 * Everything else is rethrown by the caller, including a timeout, a reset
 * connection and any 5xx. Those can follow a request the runner received and
 * acted on, and sending the create again could provision a second sandbox.
 */
function refusedBeforeProvisioning(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  // A failed account-API create made for the regional endpoint's sake may
  // have provisioned a sandbox; it is never a regional refusal.
  if (accountApiCreateFailures.has(error)) return false;
  const shaped = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    isRateLimited?: unknown;
    isBusy?: unknown;
    message?: unknown;
  };
  if (shaped.name === "RunnerConnectError") return true;
  if (shaped.name === "RunnerError") {
    if (shaped.isRateLimited === true || shaped.isBusy === true) return true;
    return shaped.status === 429 || shaped.status === 401;
  }
  if (typeof shaped.code === "string" && UNRESOLVED_HOST_CODES.has(shaped.code)) {
    return true;
  }
  return (
    typeof shaped.message === "string" &&
    shaped.message.startsWith("RunnerClient: no runner addresses")
  );
}

type MiosaRunnerClient = InstanceType<typeof RunnerClient>;

const runnerClients = new Map<string, Promise<MiosaRunnerClient>>();

function runnerClientCacheKey(auth: MiosaAuth): string {
  return `${auth.apiKey}:${auth.baseUrl}:${auth.runner?.baseDomain ?? ""}`;
}

/**
 * Served by the account API when the regional endpoint declines a create -
 * a shape it does not carry, or an address it cannot reach. Only ever called
 * for a create the regional endpoint did not provision, so it cannot
 * provision a second sandbox.
 */
async function createSandboxOnAccountApi(
  auth: MiosaAuth,
  params: Record<string, unknown>,
): Promise<MiosaSandboxRecord> {
  // The account API does not know the create-and-run fields.
  return unwrapSandbox(
    await miosaRequest<unknown>(auth, "POST", "/sandboxes", withoutRun(params)),
  );
}

async function getRunnerClient(auth: MiosaAuth): Promise<MiosaRunnerClient> {
  const routing = auth.runner;
  if (!routing) {
    throw new Error(
      "MIOSA regional endpoint requested without routing configured",
    );
  }
  const cacheKey = runnerClientCacheKey(auth);
  let pending = runnerClients.get(cacheKey);
  if (!pending) {
    // Static import: the SDK is loaded with this module, in the process's
    // initial module graph, so a burst of creates never pays for loading it.
    pending = Promise.resolve(
      new RunnerClient({
        apiKey: auth.apiKey,
        ...(routing.baseDomain ? { baseDomain: routing.baseDomain } : {}),
        // Hand creates the regional endpoint does not serve to the account
        // API instead of failing, so callers keep working for every shape.
        fallbackCreate: async (params: Record<string, unknown>) => {
          try {
            const record = await createSandboxOnAccountApi(auth, params);
            return { id: record.id ?? "", runnerUrl: "", data: record };
          } catch (error) {
            throw markAccountApiCreateFailure(error);
          }
        },
      }),
    );
    runnerClients.set(cacheKey, pending);
  }
  return pending;
}

// ── Reaching a runner by its own hostname ───────────────────────────────────
//
// The pooled RunnerClient sends a sandbox's requests to one of the region's
// addresses, picked by the tag -> address map this process has learned: from
// the create that landed there, which only the creating process saw, or from
// each address's own /healthz. A tag it cannot map goes to address 0, and so
// do both of its 421 follows (address 0 is the SDK's last resort for a tag no
// address claims), so a process that never learned where the owner is gets
// `421 misdirected` naming the owner three times and gives up without the
// request ever reaching it - a sandbox created by one process and first used
// by another, as a gateway does.
//
// The owner's own name, `<tag>.run-<region>.<domain>`, resolves to exactly
// that host - it exists so any plain HTTP client can reach a sandbox - so a
// request sent to it by an ordinary fetch reaches the owner whatever this
// process knows of the pool. runnerHostTransport does only that, for a
// RunnerClient used only once the pooled one has been refused with a 421.

/** One DNS label: the host tag in front of the region hostname. */
const RUNNER_HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// The pooled transport's deadline for a buffered request. A streamed one has
// none there unless the caller sets one, and none here either.
const RUNNER_HOST_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The https URL of `path` on `authority`, which must be one host's own name
 * under the region hostname. These requests carry the API key, so nothing a
 * runner's answer names can send them anywhere else.
 */
function runnerHostUrl(
  regionHostname: string,
  authority: string,
  path: string,
): URL {
  const host = authority.toLowerCase();
  const suffix = `.${regionHostname.toLowerCase()}`;
  const label = host.endsWith(suffix) ? host.slice(0, -suffix.length) : "";
  if (RUNNER_HOST_LABEL.test(label) && path.startsWith("/")) {
    const url = new URL(`https://${host}${path}`);
    if (url.host === host && `${url.pathname}${url.search}` === path) return url;
  }
  throw new Error(
    `MIOSA runner request refused: ${JSON.stringify(`${authority}${path}`)} is not a path on a host of ${regionHostname}`,
  );
}

function runnerHostHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

/**
 * One request's fetch options and what ends it: the caller's signal, joined
 * by hand (Node 18 has no AbortSignal.any), and a deadline of its own when it
 * has one. `failure` says how it ended.
 */
function runnerHostCall(
  url: URL,
  init: RunnerRequestInit,
  timeoutMs: number | undefined,
) {
  const controller = new AbortController();
  const callerSignal = init.signal;
  const onAbort = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener("abort", onAbort, { once: true });
  let timedOut = false;
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
  const stopDeadline = () => {
    if (timer !== undefined) clearTimeout(timer);
  };
  const target = `${url.host}${url.pathname}`;
  const request: RequestInit = {
    method: init.method,
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    signal: controller.signal,
    // A runner does not redirect these routes, and the API key must not
    // follow a redirect off the owner's host.
    redirect: "error",
  };
  return {
    request,
    stopDeadline,
    release: () => {
      stopDeadline();
      callerSignal?.removeEventListener("abort", onAbort);
    },
    failure: (error: unknown): Error => {
      if (timedOut) {
        return new Error(`runner request to ${target} timed out after ${timeoutMs}ms`);
      }
      if (callerSignal?.aborted) {
        return new DOMException("runner request aborted", "AbortError");
      }
      const cause = (error as { cause?: unknown } | null)?.cause ?? error;
      const detail = cause instanceof Error ? cause.message : String(cause);
      return Object.assign(
        new Error(`runner request to ${target} failed: ${detail}`),
        { cause: error },
      );
    },
  };
}

/**
 * A streamed response's body as text, decoded across chunk boundaries. The
 * body is cancelled however reading stops, so a stream left early does not
 * hold its connection open.
 */
async function* runnerHostChunks(
  body: ReadableStream<Uint8Array> | null,
  call: ReturnType<typeof runnerHostCall>,
): AsyncIterableIterator<string> {
  if (!body) {
    call.release();
    return;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch (error) {
        throw call.failure(error);
      }
      if (read.done) break;
      const text = decoder.decode(read.value, { stream: true });
      if (text) yield text;
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    call.release();
    reader.cancel().catch(() => undefined);
  }
}

/**
 * A RunnerTransport that sends each request to the host its `:authority`
 * names, by that name, over fetch. It lists no addresses, so a RunnerClient
 * on it probes nothing, and its 421 follow re-aims at the named host by name
 * too. It never retries: a failure surfaces as is, since the request may
 * already have reached the runner.
 */
function runnerHostTransport(): RunnerTransport {
  return {
    // Read back by RunnerClient.protocol only; nothing branches on it.
    protocol: "h2",
    prewarm: () => undefined,
    addressCount: async () => 0,
    ready: async () => undefined,
    request: async (regionHostname, _addressIndex, authority, path, init) => {
      const url = runnerHostUrl(regionHostname, authority, path);
      const call = runnerHostCall(
        url,
        init,
        init.timeoutMs ?? RUNNER_HOST_REQUEST_TIMEOUT_MS,
      );
      try {
        const response = await fetch(url.href, call.request);
        const body = await response.text();
        return { status: response.status, headers: runnerHostHeaders(response), body };
      } catch (error) {
        throw call.failure(error);
      } finally {
        call.release();
      }
    },
    streamRequest: async (regionHostname, _addressIndex, authority, path, init) => {
      const url = runnerHostUrl(regionHostname, authority, path);
      const call = runnerHostCall(url, init, init.timeoutMs);
      let response: Response;
      try {
        response = await fetch(url.href, call.request);
      } catch (error) {
        call.release();
        throw call.failure(error);
      }
      // As on the pooled transport, a deadline bounds the wait for headers.
      call.stopDeadline();
      return {
        status: response.status,
        headers: runnerHostHeaders(response),
        chunks: runnerHostChunks(response.body, call),
      };
    },
    close: async () => undefined,
  };
}

const runnerHostClients = new Map<string, MiosaRunnerClient>();

/**
 * A RunnerClient on runnerHostTransport: the pooled client's requests,
 * responses and errors, each sent to its sandbox's own host by name.
 */
function getRunnerHostClient(auth: MiosaAuth): MiosaRunnerClient {
  const cacheKey = runnerClientCacheKey(auth);
  let client = runnerHostClients.get(cacheKey);
  if (!client) {
    client = new RunnerClient({
      apiKey: auth.apiKey,
      ...(auth.runner?.baseDomain ? { baseDomain: auth.runner.baseDomain } : {}),
      transport: runnerHostTransport(),
    });
    runnerHostClients.set(cacheKey, client);
  }
  return client;
}

/**
 * Closes every cached RunnerClient and forgets it. Mirrors
 * closeMiosaConnections() for the control-plane pool; mainly for tests and
 * long-lived hosts that want deterministic socket teardown.
 */
export async function closeMiosaRunnerConnections(): Promise<void> {
  const pending = [...runnerClients.values()];
  runnerClients.clear();
  // These hold no connections of their own: fetch pools and closes them.
  runnerHostClients.clear();
  runnerReadySandboxes.clear();
  for (const origin of [...runnerBinaryHttp2Origins]) {
    const pool = http2SessionPools.get(origin);
    if (pool) closePool(origin, pool);
  }
  runnerBinaryHttp2Origins.clear();
  runnerZstdUploadUnsupported.clear();
  runnerRawUploadUnsupported.clear();
  await Promise.all(
    pending.map(async (clientPromise) => {
      try {
        const client = await clientPromise;
        await client.close();
      } catch {
        // Construction itself failed - nothing to close.
      }
    }),
  );
}

/** The runner's exec response body is the same shape as the control
 * plane's (C2): either `{ data: {...} }` or a flat result. */
function unwrapExecResult(raw: Record<string, unknown>): MiosaExecResult {
  const data = raw["data"];
  return data && typeof data === "object"
    ? (data as MiosaExecResult)
    : (raw as MiosaExecResult);
}

// Headroom past the command's own server-side timeout for the exec call
// to finish: the runner enforces `timeout` seconds on the command itself,
// so a request still open this long after it must be wedged - readiness
// queueing and final drain ride inside the slack.
const RUNNER_EXEC_DRAIN_SLACK_MS = 120_000;

/**
 * Bounded LRU map of regional sandbox IDs already observed as ready (from
 * create_and_wait returning state "running"/"ready", a completed readiness
 * poll, or a recent successful runner call) to an expiry timestamp,
 * eliminating redundant GET /api/v1/sandboxes/:id round trips during active
 * use while re-validating after idle periods so out-of-band stops (idle
 * timeout, dashboard, another process) still fail fast on GET.
 */
const RUNNER_READY_CACHE_LIMIT = 2_048;
const RUNNER_READY_CACHE_TTL_MS = 5_000;
const runnerReadySandboxes = new Map<string, number>();

function isRunnerRecordReady(state: unknown): boolean {
  return state === "running" || state === "ready";
}

function isRunnerReadyCached(sandboxId: string): boolean {
  const expiresAt = runnerReadySandboxes.get(sandboxId);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    runnerReadySandboxes.delete(sandboxId);
    return false;
  }
  return true;
}

function markRunnerReady(sandboxId: string): void {
  if (!sandboxId) return;
  if (runnerReadySandboxes.has(sandboxId)) {
    runnerReadySandboxes.delete(sandboxId);
  } else if (runnerReadySandboxes.size >= RUNNER_READY_CACHE_LIMIT) {
    const oldest = runnerReadySandboxes.keys().next().value;
    if (oldest !== undefined) runnerReadySandboxes.delete(oldest);
  }
  runnerReadySandboxes.set(sandboxId, Date.now() + RUNNER_READY_CACHE_TTL_MS);
}

function clearRunnerReady(sandboxId: string): void {
  runnerReadySandboxes.delete(sandboxId);
}

// How long exec and fs operations wait for a launching runner sandbox.
// Sandboxes created with wait_ready already settle in state "running" and skip
// this poll via runnerReadySandboxes; when polling is needed, exponential
// backoff checks quickly before settling at 500ms.
const RUNNER_READY_WAIT_MS = 180_000;
const RUNNER_READY_POLL_SCHEDULE_MS = [25, 50, 100, 250, 500] as const;

// While a fresh sandbox attaches, the per-sandbox GET answers 404 - a
// keep-waiting signal, but only inside this window. A 404 that outlives it
// means the runner never owned the sandbox (its create went to the account
// API), and the error must surface so exec's catch can route around the
// endpoint instead of stalling here for the whole launch budget.
const RUNNER_NOT_FOUND_GRACE_MS = 30_000;

/**
 * Waits until the runner reports the sandbox ready to exec. Returns
 * immediately when `sandboxId` has a non-expired readiness cache entry. While
 * launching, the per-sandbox GET may answer 404 until the host attaches the
 * sandbox - a keep-waiting signal only until the attach window expires, when
 * the 404 means "not mine" and rethrows. `stopping`/`stopped` sandboxes throw.
 */
async function waitForRunnerReady(
  client: MiosaRunnerClient,
  sandboxId: string,
  budgetMs: number,
): Promise<void> {
  if (isRunnerReadyCached(sandboxId)) return;
  const deadline = Date.now() + budgetMs;
  let lastState: string | undefined;
  let notFoundSince: number | undefined;
  let attempt = 0;
  for (;;) {
    try {
      const record = await client.get(sandboxId);
      const state: string = record.state;
      notFoundSince = undefined;
      lastState = state;
      if (isRunnerRecordReady(state)) {
        markRunnerReady(sandboxId);
        return;
      }
      if (state === "stopping" || state === "stopped") {
        clearRunnerReady(sandboxId);
        throw new Error(
          `miosa runner sandbox ${sandboxId} is ${state} - not running the command`,
        );
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      lastState = undefined;
      notFoundSince ??= Date.now();
      if (Date.now() - notFoundSince >= RUNNER_NOT_FOUND_GRACE_MS) throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `miosa runner sandbox ${sandboxId} still ${lastState ?? "not provisioned"} after ${Math.round(budgetMs / 1000)}s - never became ready`,
      );
    }
    const pollDelay =
      RUNNER_READY_POLL_SCHEDULE_MS[
        Math.min(attempt, RUNNER_READY_POLL_SCHEDULE_MS.length - 1)
      ]!;
    attempt += 1;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollDelay, Math.max(0, deadline - Date.now()))),
    );
  }
}

/**
 * Runs a command on the runner. Uses warm buffered `client.exec` with
 * `timeoutMs` when no streaming callbacks are requested, and `client.execStream`
 * when `onStdout`/`onStderr` callbacks are provided. `signal`, when given, ends
 * the request or stream.
 */
async function execOnRunner(
  client: MiosaRunnerClient,
  sandboxId: string,
  command: string,
  options?: RunCommandOptions,
  signal?: AbortSignal,
): Promise<MiosaExecResult> {
  await waitForRunnerReady(client, sandboxId, RUNNER_READY_WAIT_MS);

  // Server-side exec timeout defaults to 30s when the caller sends none.
  const commandBudgetMs = options?.timeout ?? 30_000;
  const baseExecOpts: import("@miosa/sdk").RunnerExecOptions = {
    ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.timeout !== undefined
      ? { timeout: Math.ceil(options.timeout / 1000) }
      : {}),
    ...(signal !== undefined ? { signal } : {}),
  };

  const wantsStreaming =
    typeof options?.onStdout === "function" ||
    typeof options?.onStderr === "function";

  if (!wantsStreaming) {
    try {
      const raw = await client.exec(sandboxId, command, {
        ...baseExecOpts,
        timeoutMs: commandBudgetMs + RUNNER_EXEC_DRAIN_SLACK_MS,
      });
      markRunnerReady(sandboxId);
      return unwrapExecResult(raw);
    } catch (error) {
      if (isRunnerReadinessInvalidatingError(error)) {
        clearRunnerReady(sandboxId);
      }
      throw error;
    }
  }

  let events: AsyncIterable<import("@miosa/sdk").RunnerExecStreamEvent>;
  try {
    events = await client.execStream(sandboxId, command, baseExecOpts);
  } catch (error) {
    if (isRunnerReadinessInvalidatingError(error)) {
      clearRunnerReady(sandboxId);
    }
    throw error;
  }

  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode: number | undefined;

  const deadline = Date.now() + commandBudgetMs + RUNNER_EXEC_DRAIN_SLACK_MS;
  const iterator = events[Symbol.asyncIterator]();
  const STALLED = Symbol("stalled");
  let stalled = false;
  let eventsSeen = 0;
  let firstUnrecognized: unknown;
  let lastUnrecognized: unknown;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        stalled = true;
        break;
      }
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      // Cleared on a refusal too: the first `next()` sends the request and
      // throws the runner's refusal, which would leave the timer running for
      // the command's whole budget.
      let raced: Awaited<ReturnType<typeof iterator.next>> | typeof STALLED;
      try {
        raced = await Promise.race([
          iterator.next(),
          new Promise<typeof STALLED>((resolve) => {
            stallTimer = setTimeout(() => resolve(STALLED), remaining);
          }),
        ]);
      } finally {
        if (stallTimer !== undefined) clearTimeout(stallTimer);
      }
      if (raced === STALLED) {
        stalled = true;
        break;
      }
      if (raced.done) break;
      const event = raced.value;
      eventsSeen += 1;
      // Terminal-event shape follows the SDK's normalizeExecEvent: `exit` is
      // the documented type, but a frame carrying an exit code under any
      // other event name, or a bare numeric payload, is the same signal.
      // The runner's real wire shape is flatter than its type declaration:
      // output frames arrive as `{"text": "<chunk>"}` with no channel field
      // (stdout and stderr are merged), so text frames fold into stdout.
      const raw = event as Record<string, unknown>;
      if (typeof raw?.["text"] === "string") {
        stdout.push(raw["text"]);
        options?.onStdout?.(raw["text"]);
      } else if (event.type === "stdout") {
        stdout.push(event.line);
        options?.onStdout?.(event.line);
      } else if (event.type === "stderr") {
        stderr.push(event.line);
        options?.onStderr?.(event.line);
      } else {
        const code =
          raw?.["exit_code"] ?? raw?.["exitCode"] ?? (typeof raw === "number" ? raw : undefined);
        if (typeof code === "number" && Number.isFinite(code)) {
          exitCode = code;
        } else {
          if (firstUnrecognized === undefined) firstUnrecognized = raw;
          lastUnrecognized = raw;
        }
      }
    }
  } catch (error) {
    if (isRunnerReadinessInvalidatingError(error)) {
      clearRunnerReady(sandboxId);
    }
    throw error;
  }

  if (stalled) {
    clearRunnerReady(sandboxId);
    stderr.push(
      `runner exec stream did not finish within ${Math.ceil(commandBudgetMs / 1000)}s + drain slack\n`,
    );
  } else if (exitCode === undefined) {
    clearRunnerReady(sandboxId);
    // The stream closed without an exit event - the server dropped the
    // command mid-run, so it cannot report success.
    const tail =
      lastUnrecognized === undefined
        ? ""
        : ` last event: ${JSON.stringify(lastUnrecognized).slice(0, 300)}`;
    stderr.push(
      `runner exec stream ended without an exit event after ${eventsSeen} event(s)${tail}\n`,
    );
  } else {
    markRunnerReady(sandboxId);
    if (exitCode !== 0 && firstUnrecognized !== undefined) {
      // A failed command whose output frames arrived in a shape the fold
      // does not recognize - surface the wire shape for diagnosis.
      stderr.push(
        `runner stream events unrecognized: first=${JSON.stringify(firstUnrecognized).slice(0, 200)} last=${JSON.stringify(lastUnrecognized).slice(0, 200)}\n`,
      );
    }
  }
  // `line` is a raw output chunk (it carries its own newline), so the fold
  // is plain concatenation - the same fold the SDK's own client uses.
  return {
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    exit_code: exitCode ?? 127,
  };
}

/** True for both MiosaApiError (control plane) and the runner's own error
 * class - both carry a numeric `.status`, so this needs no instanceof
 * against a class loaded via dynamic import. */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { status?: unknown }).status === 404
  );
}

/** True when the regional runner rejects a sandbox id it does not own:
 * either 404 or 421 misdirected with no runnerUrl (when no runner tag owns
 * the id). A 421 that still carries runnerUrl means a runner owns it and
 * redirects were exhausted. Excludes MiosaApiError 421 USE_HOST_TRANSFER_URL
 * from the control plane's /fs/* routes. */
function isRunnerNotOwnedError(error: unknown): boolean {
  if (isNotFoundError(error)) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    !(error instanceof MiosaApiError) &&
    (error as { status?: unknown }).status === 421 &&
    !(error as { runnerUrl?: unknown }).runnerUrl
  );
}

/** A runner's own 421 misdirected, not the account API's 421 USE_HOST_TRANSFER_URL. */
function isRunnerMisdirect(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    !(error instanceof MiosaApiError) &&
    (error as { status?: unknown }).status === 421
  );
}

/**
 * True for a runner's 421 that the pooled client's own follows could not
 * place, for a sandbox that does live on a runner: the 421 named the runner
 * that owns it, or this process recorded the sandbox as regional. A runner
 * answers 421 when it refuses a request before acting on it - which is why
 * the SDK re-sends even exec after one, and why RFC 9110 (15.5.20) lets a
 * client retry it, non-idempotent or not, over another connection - so the
 * request can go again, to the owner's own hostname. A 421 that names no
 * owner, for a sandbox not known to be regional, keeps its meaning: not on a
 * runner (isRunnerNotOwnedError).
 */
function isUnplacedRunnerMisdirect(error: unknown, sandboxId: string): boolean {
  return (
    isRunnerMisdirect(error) &&
    (Boolean((error as { runnerUrl?: unknown }).runnerUrl) ||
      sandboxTransport.get(sandboxId) === "regional")
  );
}

// How many times a request the pooled client could not place goes to the
// owner's own hostname, the pause growing by RUNNER_HOST_RETRY_MS each time.
// Only another 421 - a refusal before anything ran - sends it again.
const RUNNER_HOST_ATTEMPTS = 3;
const RUNNER_HOST_RETRY_MS = 250;

/**
 * Sends a request the pooled client could not place to the owning runner by
 * its own hostname. `send` gets a signal that ends with its attempt, so a
 * stream it stopped reading is closed rather than left open.
 */
async function viaRunnerHost<T>(
  auth: MiosaAuth,
  send: (client: MiosaRunnerClient, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const client = getRunnerHostClient(auth);
  for (let attempt = 1; ; attempt++) {
    const attemptDone = new AbortController();
    try {
      return await send(client, attemptDone.signal);
    } catch (error) {
      if (!isRunnerMisdirect(error) || attempt >= RUNNER_HOST_ATTEMPTS) throw error;
    } finally {
      attemptDone.abort();
    }
    await new Promise((resolve) => setTimeout(resolve, RUNNER_HOST_RETRY_MS * attempt));
  }
}

/**
 * Runs a command the pooled runner refused, when the refusal came before
 * anything ran: a 404, or a 421 misdirect.
 *
 * A handle from getById/list for a sandbox created in another process carries
 * no recorded origin, so it defaults to the regional endpoint. A refusal there
 * means that endpoint does not own the sandbox, so the account API - which
 * serves every sandbox the regional endpoint declined - takes the command. A
 * 421 names a runner even for an id no runner owns: the account API's ids
 * start with any character, and only a real runner's `<tag>.run-<region>`
 * hostname resolves. So a 421 alone doesn't prove the sandbox lives on a
 * runner. The account API answering is what proves it owns the sandbox, and
 * the origin is learned so later calls on this handle and id go there
 * directly. If the account API answers 404 as well, nothing is learned: the
 * handle stays on the runner, and a later command can succeed once a regional
 * sandbox still attaching is attached.
 *
 * A 421 that names the sandbox's runner, or any 421 for a sandbox recorded as
 * regional, then goes to that runner by its own hostname (`onRunnerHost`).
 * Anything else is thrown as it came: it may have run.
 */
async function execAfterRunnerRefusal(
  sandbox: MiosaSandbox,
  refusal: unknown,
  body: Record<string, unknown>,
  onRunnerHost: () => Promise<MiosaExecResult>,
): Promise<MiosaExecResult> {
  const sandboxId = sandbox.record.id;
  const notOwned = isRunnerNotOwnedError(refusal) || isRunnerMisdirect(refusal);
  if (notOwned && sandboxTransport.get(sandboxId) !== "regional") {
    try {
      const response = await miosaRequest<{ data: MiosaExecResult }>(
        sandbox,
        "POST",
        `/sandboxes/${sandboxId}/exec`,
        body,
      );
      sandboxTransport.set(sandboxId, "account");
      sandbox.runner = undefined;
      clearRunnerReady(sandboxId);
      return response.data ?? {};
    } catch (accountError) {
      if (!isNotFoundError(accountError) || !isUnplacedRunnerMisdirect(refusal, sandboxId)) {
        throw accountError;
      }
    }
  } else if (!isUnplacedRunnerMisdirect(refusal, sandboxId)) {
    throw refusal;
  }
  return onRunnerHost();
}

/** True when a runner answered that a route has not been rolled out yet
 * (RunnerRouteUnsupportedError, 405, 501, 400 RUNNER_UNSUPPORTED_REQUEST, or
 * a router-level 404 with lowercase `not_found` / `http_404`). */
function isRunnerRouteUnsupportedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const shaped = error as {
    name?: unknown;
    status?: unknown;
    code?: unknown;
    isRouteUnsupported?: unknown;
  };
  if (shaped.name === "RunnerRouteUnsupportedError") return true;
  if (shaped.isRouteUnsupported === true) return true;
  if (shaped.status === 405 || shaped.status === 501) return true;
  if (shaped.code === "RUNNER_UNSUPPORTED_REQUEST") return true;
  if (
    shaped.status === 404 &&
    (shaped.code === "not_found" || shaped.code === "http_404")
  ) {
    return true;
  }
  return false;
}

function isRunnerReadinessInvalidatingError(error: unknown): boolean {
  if (isRunnerNotOwnedError(error)) return true;
  if (isExecBusyRefusal(error)) return false;
  if (typeof error !== "object" || error === null) return false;
  const status = (error as { status?: unknown }).status;
  return status === 409 || status === 410;
}

/** The control plane and the runner both refuse a destroy while another
 * lifecycle operation (create, exec, stop, snapshot) is still running on
 * the sandbox. The refusal comes back as code/message `SANDBOX_BUSY` on
 * either error class - distinct from the runner's admission `runtime_busy`
 * (see RunnerError.isBusy), which is about capacity, not this sandbox. */
function isSandboxBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const shaped = error as { code?: unknown; message?: unknown };
  return (
    (typeof shaped.code === "string" &&
      shaped.code.startsWith("SANDBOX_BUSY")) ||
    (typeof shaped.message === "string" &&
      shaped.message.includes("SANDBOX_BUSY"))
  );
}

// How long destroy waits for an in-flight lifecycle operation or burst rate
// limit to clear before reporting the refusal. SANDBOX_BUSY and HTTP 429
// (rate_limited / runtime_busy) both mean the destroy was refused before
// taking effect: SANDBOX_BUSY polls quickly while a command drains, whereas
// 429 honors server Retry-After up to the remaining budget and falls back to
// a gentler backoff so burst teardowns drain without hammering rate limits.
const DESTROY_BUSY_BUDGET_MS = 60_000;
const DESTROY_BUSY_RETRY_SCHEDULE_MS = [50, 100, 250, 500] as const;
const DESTROY_RATE_LIMIT_RETRY_SCHEDULE_MS = [500, 1_000, 2_000] as const;

function parseRetryAfterMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1_000);
  }
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) {
    return Math.max(0, at - Date.now());
  }
  return undefined;
}

function retryAfterMsFromError(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const shaped = error as {
    retryAfterMs?: unknown;
    retryAfter?: unknown;
    headers?: unknown;
  };
  const direct = parseRetryAfterMs(shaped.retryAfterMs);
  if (direct !== undefined) return direct;
  const rawRetryAfter = parseRetryAfterMs(shaped.retryAfter);
  if (rawRetryAfter !== undefined) return rawRetryAfter;
  const headers = shaped.headers;
  if (headers && typeof headers === "object") {
    const maybeHeaders = headers as { get?: (name: string) => string | null } & Record<string, unknown>;
    const headerValue =
      typeof maybeHeaders.get === "function"
        ? maybeHeaders.get("retry-after")
        : (maybeHeaders["retry-after"] ?? maybeHeaders["Retry-After"]);
    return parseRetryAfterMs(headerValue);
  }
  return undefined;
}

function isRateLimitedDestroyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const shaped = error as {
    status?: unknown;
    code?: unknown;
    isRateLimited?: unknown;
  };
  if (shaped.status === 429 || shaped.isRateLimited === true) return true;
  return shaped.code === "rate_limited" || shaped.code === "runtime_busy";
}

function isRetryableDestroyError(error: unknown): boolean {
  return isSandboxBusyError(error) || isRateLimitedDestroyError(error);
}

/** MIOSA refuses an exec that arrives while another command still holds the
 * sandbox: "another command is executing in this sandbox; retry shortly",
 * with no documented code, or SANDBOX_BUSY. It happens most in a sandbox's
 * first moments, while a client's own setup command is still running. Both
 * endpoints send the refusal before the command starts (the runner as the
 * exec stream's HTTP status, the account API as the exec's), so the command
 * can be sent again. */
function isExecBusyRefusal(error: unknown): boolean {
  if (isSandboxBusyError(error)) return true;
  const message =
    typeof error === "object" && error !== null
      ? (error as { message?: unknown }).message
      : undefined;
  return (
    typeof message === "string" && /another command is executing/i.test(message)
  );
}

// How long an exec keeps sending a command MIOSA refused as busy, and the
// waits between tries: 250ms, then twice as long each time, at most 2s.
// Never longer than the command's own timeout: a caller who gives a command
// 5s doesn't wait 30s for it to start.
const EXEC_BUSY_BUDGET_MS = 30_000;
const EXEC_BUSY_FIRST_WAIT_MS = 250;
const EXEC_BUSY_MAX_WAIT_MS = 2_000;

/** Runs `attempt`, and runs it again while MIOSA refuses it as busy, until
 * `budgetMs` has passed. Any other failure, and the last refusal, is thrown
 * as it came. */
async function sendWhileBusy<T>(
  attempt: () => Promise<T>,
  budgetMs: number,
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  let wait = EXEC_BUSY_FIRST_WAIT_MS;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const remaining = deadline - Date.now();
      if (!isExecBusyRefusal(error) || remaining <= 0) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(wait, remaining)),
      );
      wait = Math.min(wait * 2, EXEC_BUSY_MAX_WAIT_MS);
    }
  }
}

function resolveAuth(config: MiosaConfig): MiosaAuth {
  const apiKey =
    config.apiKey ??
    (typeof process !== "undefined" ? process.env?.MIOSA_API_KEY : undefined) ??
    "";

  if (!apiKey) {
    throw new Error(
      `Missing MIOSA API key. Provide 'apiKey' in config or set MIOSA_API_KEY environment variable.`,
    );
  }
  if (!apiKey.startsWith("msk_")) {
    throw new Error(
      `Invalid MIOSA API key format. MIOSA API keys start with 'msk_'.`,
    );
  }

  const runner = resolveRunnerRouting(config);

  return {
    apiKey,
    baseUrl: (config.baseUrl ?? baseUrlFromEnv()).replace(/\/+$/, ""),
    ...(runner ? { runner } : {}),
  };
}

/**
 * Routing for a handle built from a sandbox id alone. `getById` and `list`
 * never see the handle a create returned, so they have to consult the origin
 * recorded when that sandbox was created; handing back routing that
 * contradicts it sends exec to an endpoint that does not own the sandbox.
 * An id this process never created keeps the configured default (the regional
 * endpoint when runnerMode is on), because guessing "account" for it would
 * strand a regionally-created sandbox on an API that cannot serve it.
 */
function handleAuthFor(
  config: MiosaConfig,
  auth: MiosaAuth,
  sandboxId: string,
): MiosaAuth {
  const known = sandboxTransport.get(sandboxId);
  if (known === "account") return { apiKey: auth.apiKey, baseUrl: auth.baseUrl };
  if (
    known === "regional" &&
    (auth.runner !== undefined || usesDefaultAccountApi(config))
  ) {
    return regionalAuth(config, auth);
  }
  return auth;
}

/**
 * Sends one filesystem operation to the endpoint that owns this sandbox —
 * the runner for a regional sandbox (the account API does not serve the id
 * of a sandbox it did not create, so `/sandboxes/:id/fs/*` there answers
 * 404), the account API otherwise. Mirrors execInSandbox's routing: a
 * handle whose origin was never recorded defaults to the runner and learns
 * "account" from a not-found there. A refusal inside a runner result is an
 * fs-level answer to surface, not a routing signal.
 */
async function fsOnRunner<T>(
  sandbox: MiosaSandbox,
  run: (client: MiosaRunnerClient) => Promise<T>,
  account: () => Promise<T>,
): Promise<T> {
  const client = await getRunnerClient(sandbox);
  try {
    // Skip the GET readiness poll when the sandbox is already cached ready;
    // launching sandboxes still poll quickly before hitting fs routes.
    await waitForRunnerReady(client, sandbox.record.id, RUNNER_READY_WAIT_MS);
    const result = await run(client);
    markRunnerReady(sandbox.record.id);
    return result;
  } catch (error) {
    if (isRunnerReadinessInvalidatingError(error)) {
      clearRunnerReady(sandbox.record.id);
    }
    // A handle from getById/list for a sandbox created elsewhere carries no
    // recorded origin and defaults to the runner; a not-found there means
    // that endpoint does not own the sandbox, so the account API can take
    // the op. As with exec: only the account API answering proves
    // ownership - a regional sandbox still attaching 404s on both
    // endpoints - so "account" is learned only when that call succeeds.
    if (
      !isRunnerNotOwnedError(error) ||
      sandboxTransport.get(sandbox.record.id) === "regional"
    ) {
      throw error;
    }
    const result = await account();
    sandboxTransport.set(sandbox.record.id, "account");
    sandbox.runner = undefined;
    return result;
  }
}

/**
 * A fs 404 on a young sandbox can mean a still-booting VM or a missing
 * sandbox - `/fs/*` answers 404 for both while the control plane's create
 * returns before the VM has finished booting. `wait` on exec is the API's
 * own readiness wait: it blocks until the VM has attached, which is what
 * the fs routes need to serve. A 404 that survives it names a missing path
 * (or a gone sandbox), so only a brief post-attach grace is replayed before
 * the miss surfaces.
 */
const ACCOUNT_FS_BOOT_WINDOW_MS = 120_000;
const ACCOUNT_FS_POST_ATTACH_GRACE_MS = 10_000;
const ACCOUNT_FS_POLL_MS = 1_000;

/** Waits for an account-API sandbox to attach by exercising exec's `wait`. */
async function waitForAccountAttach(
  sandbox: MiosaSandbox,
  budgetMs: number,
): Promise<void> {
  await miosaRequest<unknown>(sandbox, "POST", `/sandboxes/${sandbox.record.id}/exec`, {
    command: "true",
    wait: true,
    wait_timeout_ms: Math.max(0, Math.ceil(budgetMs)),
  });
}

/**
 * Normalizes a regional runner URL to its bare `scheme://host[:port]` origin,
 * rejecting non-HTTP(S) or unparseable values.
 */
function normalizeRunnerOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function rememberStreamedPath(sandbox: MiosaSandbox, path: string): void {
  const paths = (sandbox.streamedPaths ??= new Set<string>());
  if (paths.has(path)) {
    paths.delete(path);
  } else if (paths.size >= RUNNER_STREAMED_PATHS_LIMIT) {
    const oldest = paths.values().next().value;
    if (oldest !== undefined) paths.delete(oldest);
  }
  paths.add(path);
}

function parseRunnerMisdirectUrl(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const errObj =
      parsed["error"] && typeof parsed["error"] === "object"
        ? (parsed["error"] as Record<string, unknown>)
        : undefined;
    const candidate =
      parsed["runner_url"] ??
      parsed["runnerUrl"] ??
      errObj?.["runner_url"] ??
      errObj?.["runnerUrl"];
    return typeof candidate === "string" && candidate.trim() !== ""
      ? candidate.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveValidatedMisdirectOrigin(
  rawUrl: string | undefined,
  regionHostname: string | undefined,
  path: string,
): URL | undefined {
  if (!rawUrl || !regionHostname) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return undefined;
    const validated = runnerHostUrl(regionHostname, parsed.host, path);
    return new URL(validated.origin);
  } catch {
    return undefined;
  }
}

function isRunnerRawRouteMissing(status: number, bodyText: string): boolean {
  if (status === 405) return true;
  if (status !== 404) return false;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const errObj =
      parsed["error"] && typeof parsed["error"] === "object"
        ? (parsed["error"] as Record<string, unknown>)
        : undefined;
    const code =
      typeof errObj?.["code"] === "string"
        ? errObj["code"]
        : typeof parsed["code"] === "string"
          ? parsed["code"]
          : undefined;
    return code === "not_found" || code === "http_404";
  } catch {
    return false;
  }
}

function resolveRunnerFsTarget(
  sandbox: MiosaSandbox,
  client: MiosaRunnerClient,
): { origin: URL; regionHostname: string } | undefined {
  if (!sandbox.runner) return undefined;
  const baseDomain = sandbox.runner.baseDomain ?? "miosa.ai";
  const regionHostname = `run-us.${baseDomain}`;
  const suffix = `.${regionHostname.toLowerCase()}`;

  let tag: string | undefined;
  const corrected = client.correctedTagFor?.(sandbox.record.id);
  if (corrected && RUNNER_HOST_LABEL.test(corrected.toLowerCase())) {
    tag = corrected.toLowerCase();
  }
  if (!tag) {
    const knownUrl =
      sandbox.runnerUrl ?? sandboxRunnerUrl.get(sandbox.record.id);
    if (knownUrl) {
      try {
        const host = new URL(knownUrl).hostname.toLowerCase();
        if (host.endsWith(suffix)) {
          const label = host.slice(0, -suffix.length);
          if (RUNNER_HOST_LABEL.test(label)) tag = label;
        }
      } catch {
        // Fall through to sandboxId prefix.
      }
    }
  }
  if (!tag) {
    const prefix = sandbox.record.id.charAt(0).toLowerCase();
    if (RUNNER_HOST_LABEL.test(prefix)) tag = prefix;
  }
  if (!tag) return undefined;

  try {
    const validated = runnerHostUrl(
      regionHostname,
      `${tag}.${regionHostname}`,
      "/",
    );
    if (!canUseNodeHttp2(validated)) return undefined;
    return { origin: new URL(validated.origin), regionHostname };
  } catch {
    return undefined;
  }
}

/**
 * Uploads raw file bytes to a SOMA runner's `PUT /api/v1/sandboxes/:id/fs/raw`
 * over the widened pooled HTTP/2 transport, compressing payloads >= 256 KiB
 * with built-in Node `zstd` level 1 when available and falling back cleanly to
 * uncompressed bytes on `415 Unsupported Media Type` or older Node versions.
 */
export async function uploadRunnerRawWithZstd(params: {
  origin: URL;
  apiKey: string;
  sandboxId: string;
  path: string;
  content: string | Uint8Array;
  regionHostname?: string;
  zstdCodec?: MiosaZstdCodec | null;
  onRedirectOrigin?: (origin: string) => void;
}): Promise<
  { status: number; route: "raw" } | { status: number; route: "unsupported" }
> {
  const rawBytes =
    typeof params.content === "string"
      ? Buffer.from(params.content, "utf8")
      : params.content;
  const codec =
    params.zstdCodec === undefined
      ? await getNodeZstdCodec()
      : (params.zstdCodec ?? undefined);
  const rawPath = `/api/v1/sandboxes/${encodeURIComponent(params.sandboxId)}/fs/raw?path=${encodeURIComponent(params.path)}`;

  let activeOrigin = params.origin;
  let allowZstd = true;
  let compressedCandidate: Buffer | undefined;
  let compressionTried = false;

  for (let follows = 0; ; ) {
    let bodyToSend: Uint8Array = rawBytes;
    let sentZstd = false;

    if (
      allowZstd &&
      codec !== undefined &&
      rawBytes.byteLength >= ZSTD_COMPRESS_MIN_BYTES &&
      !runnerZstdUploadUnsupported.has(activeOrigin.origin)
    ) {
      if (!compressionTried) {
        compressionTried = true;
        const compressed = await codec.compress(
          rawBytes,
          ZSTD_COMPRESSION_LEVEL,
        );
        if (compressed.byteLength < rawBytes.byteLength) {
          compressedCandidate = compressed;
        }
      }
      if (compressedCandidate !== undefined) {
        bodyToSend = compressedCandidate;
        sentZstd = true;
      }
    }

    const requestUrl = new URL(rawPath, activeOrigin);
    const res = await nodeHttp2BinaryRequest(
      requestUrl,
      "PUT",
      {
        authorization: `Bearer ${params.apiKey}`,
        "content-type": "application/octet-stream",
        accept: "application/json",
        ...(sentZstd ? { "content-encoding": "zstd" } : {}),
      },
      { body: bodyToSend, trackRunnerOrigin: true },
    );

    if (res.ok) {
      return { status: res.status, route: "raw" };
    }

    if (res.status === 415 && sentZstd) {
      rememberBounded(runnerZstdUploadUnsupported, activeOrigin.origin);
      allowZstd = false;
      continue;
    }

    const bodyText = res.body.toString("utf8");
    if (res.status === 421) {
      const redirectedRaw = parseRunnerMisdirectUrl(bodyText);
      const redirectedOrigin =
        follows < RUNNER_FS_MAX_MISDIRECT_FOLLOWS
          ? resolveValidatedMisdirectOrigin(
              redirectedRaw,
              params.regionHostname,
              rawPath,
            )
          : undefined;
      if (redirectedOrigin) {
        activeOrigin = redirectedOrigin;
        params.onRedirectOrigin?.(redirectedOrigin.origin);
        follows += 1;
        continue;
      }
      throw Object.assign(
        new Error(
          `runner request failed with 421 misdirected on PUT ${rawPath}`,
        ),
        {
          status: 421,
          code: "misdirected",
          ...(redirectedRaw ? { runnerUrl: redirectedRaw } : {}),
        },
      );
    }

    if (res.status === 404 || res.status === 405) {
      if (isRunnerRawRouteMissing(res.status, bodyText)) {
        rememberBounded(runnerRawUploadUnsupported, activeOrigin.origin);
      }
      return { status: res.status, route: "unsupported" };
    }

    throw buildMiosaApiError("PUT", rawPath, res.status, bodyText);
  }
}

/**
 * Downloads a file from a SOMA runner's `GET /api/v1/sandboxes/:id/fs/download`
 * over the widened pooled HTTP/2 transport, advertising `Accept-Encoding: zstd`
 * when built-in Node `zstd` is available and decompressing `content-encoding:
 * zstd` responses transparently.
 */
export async function downloadRunnerWithZstd(params: {
  origin: URL;
  apiKey: string;
  sandboxId: string;
  path: string;
  regionHostname?: string;
  zstdCodec?: MiosaZstdCodec | null;
  onRedirectOrigin?: (origin: string) => void;
}): Promise<string | undefined> {
  const codec =
    params.zstdCodec === undefined
      ? await getNodeZstdCodec()
      : (params.zstdCodec ?? undefined);
  const downloadPath = `/api/v1/sandboxes/${encodeURIComponent(params.sandboxId)}/fs/download?path=${encodeURIComponent(params.path)}`;

  let activeOrigin = params.origin;
  for (let follows = 0; ; ) {
    const requestUrl = new URL(downloadPath, activeOrigin);
    const res = await nodeHttp2BinaryRequest(
      requestUrl,
      "GET",
      {
        authorization: `Bearer ${params.apiKey}`,
        accept: "application/octet-stream, application/json",
        ...(codec !== undefined ? { "accept-encoding": "zstd" } : {}),
      },
      { zstdCodec: codec, trackRunnerOrigin: true },
    );

    if (res.ok) {
      const encodedZstd = hasZstdContentEncoding(
        res.headers["content-encoding"],
      );
      if (encodedZstd && !res.decompressed) {
        if (!codec) {
          throw new Error(
            "MIOSA runner returned content-encoding: zstd, but node:zlib zstdDecompress is unavailable",
          );
        }
        const decompressed = await codec.decompress(res.body);
        return decompressed.toString("utf8");
      }
      return res.body.toString("utf8");
    }

    if (res.status === 404 || res.status === 405) {
      return undefined;
    }

    const bodyText = res.body.toString("utf8");
    if (res.status === 421) {
      const redirectedRaw = parseRunnerMisdirectUrl(bodyText);
      const redirectedOrigin =
        follows < RUNNER_FS_MAX_MISDIRECT_FOLLOWS
          ? resolveValidatedMisdirectOrigin(
              redirectedRaw,
              params.regionHostname,
              downloadPath,
            )
          : undefined;
      if (redirectedOrigin) {
        activeOrigin = redirectedOrigin;
        params.onRedirectOrigin?.(redirectedOrigin.origin);
        follows += 1;
        continue;
      }
      throw Object.assign(
        new Error(
          `runner request failed with 421 misdirected on GET ${downloadPath}`,
        ),
        {
          status: 421,
          code: "misdirected",
          ...(redirectedRaw ? { runnerUrl: redirectedRaw } : {}),
        },
      );
    }

    throw buildMiosaApiError("GET", downloadPath, res.status, bodyText);
  }
}

async function downloadFromRunner(
  sandbox: MiosaSandbox,
  client: MiosaRunnerClient,
  path: string,
): Promise<string | undefined> {
  const directTarget = resolveRunnerFsTarget(sandbox, client);
  if (directTarget) {
    try {
      return await downloadRunnerWithZstd({
        origin: directTarget.origin,
        regionHostname: directTarget.regionHostname,
        apiKey: sandbox.apiKey,
        sandboxId: sandbox.record.id,
        path,
        onRedirectOrigin: (newOrigin) => {
          sandbox.runnerUrl = newOrigin;
          sandboxRunnerUrl.set(sandbox.record.id, newOrigin);
        },
      });
    } catch (error) {
      if (!isHttp2TransportError(error)) throw error;
    }
  }
  try {
    const bytes = await client.filesystem.download(sandbox.record.id, path);
    return new TextDecoder().decode(bytes);
  } catch (error) {
    const status =
      typeof error === "object" && error !== null
        ? (error as { status?: unknown }).status
        : undefined;
    if (
      status === 404 ||
      status === 405 ||
      isRunnerRouteUnsupportedError(error)
    ) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Account-API host-edge write fallback: when `machine_files_host_edge` is enabled
 * on the control plane, `/fs/upload` and `/fs/write` answer `421 USE_HOST_TRANSFER_URL`
 * instructing the client to mint a signed host transfer URL and PUT raw bytes directly.
 */
async function uploadViaAccountHostTransfer(
  sandbox: MiosaSandbox,
  path: string,
  content: string,
): Promise<void> {
  const bytes = Buffer.byteLength(content, "utf8");
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
  const transfer = unwrapData<{
    url: string;
    method?: string;
    headers?: Record<string, string>;
  }>(
    await miosaRequest<unknown>(
      sandbox,
      "POST",
      `/sandboxes/${encodeURIComponent(sandbox.record.id)}/files/transfer-url`,
      { path, bytes, sha256 },
    ),
  );
  if (!transfer?.url) {
    throw new Error(
      `MIOSA transfer-url returned no URL for ${path} on sandbox ${sandbox.record.id}`,
    );
  }
  const method = transfer.method ?? "PUT";
  const response = await fetch(transfer.url, {
    method,
    headers: transfer.headers ?? {},
    body: content,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw buildMiosaApiError(method, transfer.url, response.status, text);
  }
}

function isHostTransferRequiredError(error: unknown): boolean {
  return (
    error instanceof MiosaApiError &&
    error.status === 421 &&
    error.code === "USE_HOST_TRANSFER_URL"
  );
}

const HTTP2_TRANSPORT_ERROR_CODES = new Set([
  "ERR_HTTP2_STREAM_ERROR",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_INVALID_SESSION",
  "ERR_HTTP2_STREAM_CANCEL",
]);

/**
 * True when a pooled HTTP/2 request failed at the HTTP/2 stream/session layer
 * (e.g. `ERR_HTTP2_STREAM_ERROR` / `NGHTTP2_INTERNAL_ERROR` from an edge proxy
 * resetting a large streaming download), so an idempotent GET can cleanly retry
 * over HTTP/1.1 `fetch`.
 */
function isHttp2TransportError(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 3 && typeof current === "object" && current !== null;
    depth += 1
  ) {
    const shaped = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      typeof shaped.code === "string" &&
      HTTP2_TRANSPORT_ERROR_CODES.has(shaped.code)
    ) {
      return true;
    }
    if (
      typeof shaped.message === "string" &&
      /ERR_HTTP2_(?:STREAM|SESSION)_ERROR|NGHTTP2_INTERNAL_ERROR/i.test(
        shaped.message,
      )
    ) {
      return true;
    }
    current = shaped.cause;
  }
  return false;
}

/**
 * True when a 404 explicitly reports a missing guest file or path (for example
 * `{"error":"file not found","code":"NOT_FOUND","retryable":false}` from
 * `/fs/download` or `/fs/read`) rather than a missing route or a still-booting
 * sandbox. Letting `/fs/download` and `accountFs` fail fast on definitive
 * missing-file answers eliminates the redundant `/fs/read` probe and avoids
 * stalling `getById`'s egress-pointer probe in the 10s boot grace loop.
 */
function isMissingFileError(error: unknown): boolean {
  if (!isNotFoundError(error)) return false;
  if (typeof error !== "object" || error === null) return false;
  const shaped = error as { code?: unknown; message?: unknown };
  if (
    typeof shaped.code === "string" &&
    (shaped.code === "FILE_NOT_FOUND" || shaped.code === "ENOENT")
  ) {
    return true;
  }
  return (
    typeof shaped.message === "string" &&
    /\b(?:file|path)\s+not\s+found\b|no such file or directory|\bENOENT\b/i.test(
      shaped.message,
    )
  );
}

/**
 * True for a transient boot/restore state on the account API's `/fs/*` routes:
 * a freshly created or snapshot-restored sandbox answers 404 or 409
 * `RESOURCE_NOT_RUNNING` until the guest attaches and reports ready.
 * Definitive missing-file 404s from an already-running guest are excluded.
 */
function isAccountFsBootTransientError(error: unknown): boolean {
  if (isMissingFileError(error)) return false;
  if (isNotFoundError(error)) return true;
  return (
    error instanceof MiosaApiError &&
    error.status === 409 &&
    error.code === "RESOURCE_NOT_RUNNING"
  );
}

/** Runs one account-API fs op, waiting out a young sandbox's boot on a 404 or 409 RESOURCE_NOT_RUNNING. */
async function accountFs<T>(
  sandbox: MiosaSandbox,
  account: () => Promise<T>,
): Promise<T> {
  const createdAt = Date.parse(sandbox.record.created_at ?? "");
  const windowEnd = Number.isNaN(createdAt)
    ? Date.now()
    : createdAt + ACCOUNT_FS_BOOT_WINDOW_MS;
  for (;;) {
    try {
      return await account();
    } catch (error) {
      if (!isAccountFsBootTransientError(error)) throw error;
      const remaining = windowEnd - Date.now();
      // No boot window left to wait out: the miss is genuine.
      if (remaining <= 0) throw error;
      const attached = await waitForAccountAttach(sandbox, remaining).then(
        () => true,
        (waitError: unknown) =>
          // exec 404s on a sandbox that is gone rather than booting; the
          // caller's fs error describes that best. Anything else is
          // transient and the loop waits out the rest of the window.
          isNotFoundError(waitError) ? undefined : false,
      );
      if (attached === undefined) throw error;
      if (attached) {
        // Attached: replay a fading attach-lag 404/409 briefly, then surface it.
        const deadline = Date.now() + ACCOUNT_FS_POST_ATTACH_GRACE_MS;
        for (;;) {
          try {
            return await account();
          } catch (retryError) {
            if (
              !isAccountFsBootTransientError(retryError) ||
              Date.now() >= deadline
            ) {
              throw retryError;
            }
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.min(ACCOUNT_FS_POLL_MS, deadline - Date.now()),
              ),
            );
          }
        }
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(ACCOUNT_FS_POLL_MS, remaining)),
      );
    }
  }
}

/** Runs one filesystem op on the right endpoint (see fsOnRunner). */
function miosaFs<T>(
  sandbox: MiosaSandbox,
  runner: (client: MiosaRunnerClient) => Promise<T>,
  account: () => Promise<T>,
): Promise<T> {
  if (sandbox.runner) return fsOnRunner(sandbox, runner, account);
  return accountFs(sandbox, account);
}

/**
 * A runner filesystem op answers with a `refusal` field rather than an HTTP
 * error — map it to a thrown error so callers see the same contract the
 * account-API path produces.
 */
function runnerFsCheck(
  op: string,
  path: string,
  result: { refusal?: string },
): void {
  if (!result.refusal) return;
  throw new Error(
    `MIOSA runner fs.${op} ${path} refused: ${result.refusal}`,
  );
}

/**
 * Routing to the regional endpoint for a sandbox known to live there, even
 * when runnerMode has since been turned off: only that endpoint can serve
 * it, and the account API would answer 404 for it.
 */
function regionalAuth(config: MiosaConfig, auth: MiosaAuth): MiosaAuth {
  if (auth.runner) return auth;
  return {
    ...auth,
    runner: config.runnerBaseDomain ? { baseDomain: config.runnerBaseDomain } : {},
  };
}

/**
 * Snapshots live on the account API alone: the regional endpoint exposes no
 * snapshot routes, and the account API does not own the id of a sandbox it
 * did not create. A snapshot call aimed at a regional sandbox is dead on
 * arrival, so name the cause and the remedy instead of surfacing the bare
 * 404.
 */
const SNAPSHOT_READY_TIMEOUT_MS = 10 * 60_000;
const SNAPSHOT_POLL_MS = 2_000;
const SNAPSHOT_PENDING_STATES = new Set([
  "creating",
  "pending",
  "queued",
  "snapshotting",
  "in_progress",
  "uploading",
]);

/**
 * MIOSA checkpoints asynchronously: POST /sandboxes/:id/snapshots answers
 * `creating`, and restoring from it 409s SNAPSHOT_NOT_READY until it is
 * ready. Polls the sandbox's snapshot list so snapshot.create() hands back
 * an id that create({ snapshotId }) can use straight away.
 */
async function waitForSnapshotReady(
  auth: MiosaAuth,
  sandboxId: string,
  initial: MiosaSnapshotRecord,
): Promise<MiosaSnapshotRecord> {
  let record = initial;
  const deadline = Date.now() + SNAPSHOT_READY_TIMEOUT_MS;
  while (SNAPSHOT_PENDING_STATES.has(String(record.status).toLowerCase())) {
    if (Date.now() > deadline) {
      throw new Error(
        `MIOSA snapshot ${record.id} of sandbox ${sandboxId} was still ` +
          `${record.status} after ${SNAPSHOT_READY_TIMEOUT_MS / 1000}s`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_POLL_MS));
    const listed = await miosaRequest<{ data?: MiosaSnapshotRecord[] }>(
      auth,
      "GET",
      `/sandboxes/${sandboxId}/snapshots`,
    );
    const current = (listed.data ?? []).find((snap) => snap.id === record.id);
    if (!current) {
      throw new Error(
        `MIOSA snapshot ${record.id} disappeared from sandbox ${sandboxId} before it was ready`,
      );
    }
    record = current;
  }
  const status = String(record.status).toLowerCase();
  if (status === "failed" || status === "error") {
    throw new Error(
      `MIOSA snapshot ${record.id} of sandbox ${sandboxId} failed` +
        (record.error ? `: ${String(record.error)}` : ""),
    );
  }
  return record;
}

function regionalSnapshotError(sandboxId: string): Error {
  return new Error(
    `MIOSA cannot snapshot sandbox ${sandboxId}: this regional runner does ` +
      `not support that snapshot operation yet - recreate the sandbox with ` +
      `runnerMode: false (or MIOSA_RUNNER_MODE=0) to use account-API snapshots.`,
  );
}

const RUNNER_SNAPSHOT_PREFIX = "rcp:";
const RUNNER_SNAPSHOT_PART = /^[a-zA-Z0-9_-]{1,128}$/;

export interface ParsedRunnerSnapshotId {
  readonly tag: string;
  readonly sandboxId: string;
  readonly checkpointId: string;
}

/**
 * Deterministically encodes a regional runner checkpoint reference as
 * `rcp:<tag>:<sandboxId>:<checkpointId>` so any fresh `miosa()` instance can
 * fork or delete it directly on the owning runner host without shared
 * in-memory state. Guaranteed distinct from `sandboxId`, URL-safe, and
 * JSON-safe.
 */
export function encodeRunnerSnapshotId(
  tag: string,
  sandboxId: string,
  checkpointId: string,
): string {
  const normalizedTag = tag.trim().toLowerCase();
  if (!RUNNER_HOST_LABEL.test(normalizedTag)) {
    throw new Error(
      `Invalid MIOSA runner tag for snapshot id: ${JSON.stringify(tag)}`,
    );
  }
  if (
    !RUNNER_SNAPSHOT_PART.test(sandboxId) ||
    !RUNNER_SNAPSHOT_PART.test(checkpointId)
  ) {
    throw new Error(
      `Invalid MIOSA runner checkpoint identifiers: sandbox=${JSON.stringify(sandboxId)} checkpoint=${JSON.stringify(checkpointId)}`,
    );
  }
  return `${RUNNER_SNAPSHOT_PREFIX}${normalizedTag}:${sandboxId}:${checkpointId}`;
}

/**
 * Parses a stateless runner snapshot ID produced by `encodeRunnerSnapshotId`.
 * Returns `undefined` for account-API snapshot IDs or malformed values.
 */
export function parseRunnerSnapshotId(
  snapshotId: string,
): ParsedRunnerSnapshotId | undefined {
  if (!snapshotId.startsWith(RUNNER_SNAPSHOT_PREFIX)) return undefined;
  const parts = snapshotId.slice(RUNNER_SNAPSHOT_PREFIX.length).split(":");
  if (parts.length !== 3) return undefined;
  const [tag, sandboxId, checkpointId] = parts as [string, string, string];
  if (
    !RUNNER_HOST_LABEL.test(tag) ||
    !RUNNER_SNAPSHOT_PART.test(sandboxId) ||
    !RUNNER_SNAPSHOT_PART.test(checkpointId)
  ) {
    return undefined;
  }
  return { tag, sandboxId, checkpointId };
}

function resolveRunnerTag(
  sandboxId: string,
  client?: MiosaRunnerClient,
): string {
  const corrected = client?.correctedTagFor?.(sandboxId);
  if (corrected && RUNNER_HOST_LABEL.test(corrected.toLowerCase())) {
    return corrected.toLowerCase();
  }
  const knownUrl = sandboxRunnerUrl.get(sandboxId);
  if (knownUrl) {
    try {
      const label = new URL(knownUrl).hostname.split(".")[0]?.toLowerCase();
      if (label && RUNNER_HOST_LABEL.test(label)) return label;
    } catch {
      // Fall through to sandboxId prefix.
    }
  }
  return sandboxId.charAt(0).toLowerCase();
}

// An unrecorded id's 404 is ambiguous: the account API does not own a
// regionally-created sandbox, but it does not own a deleted one either.
// Keep the NOT_FOUND status and code so callers can still branch on a plain
// miss, and add the regional reading as context rather than a verdict.
function snapshotNotFoundError(error: unknown, sandboxId: string): MiosaApiError {
  const status = error instanceof MiosaApiError ? error.status : 404;
  const code = error instanceof MiosaApiError ? error.code : undefined;
  return new MiosaApiError(
    `${(error as Error).message} If ${sandboxId} was created on the regional ` +
      `endpoint (runnerMode), ensure the runner supports checkpoints or ` +
      `recreate it with runnerMode: false (or MIOSA_RUNNER_MODE=0).`,
    status,
    code,
  );
}

function buildMiosaApiError(
  method: string,
  path: string,
  status: number,
  text: string,
  parsed?: unknown,
  retryAfter?: string,
): MiosaApiError {
  let body = parsed;
  if (body === undefined && text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  const errorBody = body as
    | {
        code?: string;
        message?: string;
        error?: string | { code?: string; message?: string; details?: unknown };
      }
    | undefined;
  const nestedError =
    typeof errorBody?.error === "object" ? errorBody.error : undefined;
  const code = nestedError?.code ?? errorBody?.code;
  const message =
    nestedError?.message ??
    errorBody?.message ??
    (typeof errorBody?.error === "string" ? errorBody.error : undefined) ??
    (body === undefined && text ? text : undefined);
  const details = nestedError?.details;
  const retryAfterMs = parseRetryAfterMs(retryAfter);
  return new MiosaApiError(
    `MIOSA API ${method} ${path} failed with ${status}${code ? ` (${code})` : ""}${
      message ? `: ${message}` : ""
    }${details === undefined ? "" : `: ${JSON.stringify(details)}`}`,
    status,
    code,
    retryAfterMs,
  );
}

/**
 * Validates a caller-supplied snapshot identifier before interpolating it into
 * an authenticated account-API path. Rejects empty strings, path separators,
 * query/fragment/percent characters, dot segments, and whitespace so malformed
 * input cannot traverse or rewrite the target endpoint.
 */
function validateSnapshotId(snapshotId: string): string {
  if (
    !snapshotId ||
    snapshotId === "." ||
    snapshotId === ".." ||
    snapshotId.includes("..") ||
    /[/\\?#%\s]/.test(snapshotId)
  ) {
    throw new Error(
      `Invalid MIOSA snapshot id: ${JSON.stringify(snapshotId)}`,
    );
  }
  return snapshotId;
}

async function miosaRequest<T>(
  auth: { apiKey: string; baseUrl: string },
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const headers = {
    authorization: `Bearer ${auth.apiKey}`,
    "content-type": "application/json",
  };
  const requestBody = body === undefined ? undefined : JSON.stringify(body);
  const response = await sendMiosaRequest(
    `${auth.baseUrl}${path}`,
    method,
    headers,
    requestBody,
  );

  const text = await response.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const retryAfter =
      response.retryAfter ??
      (response as unknown as { headers?: Headers }).headers?.get?.(
        "retry-after",
      ) ??
      undefined;
    throw buildMiosaApiError(
      method,
      path,
      response.status,
      text,
      parsed,
      retryAfter,
    );
  }

  return parsed as T;
}

function unwrapSandbox(payload: unknown): MiosaSandboxRecord {
  const asRecord = payload as {
    data?: MiosaSandboxRecord;
  } & MiosaSandboxRecord;
  return asRecord.data &&
    typeof asRecord.data === "object" &&
    "id" in asRecord.data
    ? asRecord.data
    : asRecord;
}

function toCreatedAt(value: string | null | undefined): Date {
  const parsed = value ? new Date(value) : undefined;
  // A compact create response may omit created_at. Returning an Invalid Date
  // breaks every consumer that formats it, so fall back to now.
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
}

function toMs(timeoutSec: number | null | undefined): number {
  return typeof timeoutSec === "number"
    ? timeoutSec * 1000
    : DEFAULT_TIMEOUT_MS;
}

function toStatus(state: string | null | undefined): InstanceInfo["status"] {
  switch (state) {
    case "running":
    case "ready":
    case "starting":
    case "creating":
    case "pending":
      return "running";
    case "error":
      return "error";
    default:
      return "stopped";
  }
}

async function execInSandbox(
  sandbox: MiosaSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startTime = Date.now();

  // Errors from creating the sandbox are create errors, not command results:
  // they are thrown, as an eager create() would have thrown them.
  if (sandbox.lazy) {
    const first = await runFirstCommand(sandbox, command, options, startTime);
    if (first) return first;
  }

  let fullCommand = command;
  if (options?.background) {
    fullCommand = `nohup ${fullCommand} > /dev/null 2>&1 &`;
  }

  const body: Record<string, unknown> = { command: fullCommand };
  // The public API intentionally caps a single synchronous readiness wait at
  // 120 seconds. A sandbox lifetime can be much longer than that, so never use
  // the full lifetime as the wait parameter.
  const readinessTimeoutMs = Math.min(
    options?.timeout ?? toMs(sandbox.record.timeout_sec),
    120_000,
  );
  body.wait = true;
  body.wait_timeout_ms = readinessTimeoutMs;
  if (options?.cwd !== undefined) body.cwd = options.cwd;
  if (options?.env !== undefined) body.env = options.env;
  if (options?.timeout !== undefined)
    body.timeout = Math.ceil(options.timeout / 1000);

  // A refusal can move the handle to the account API (execAfterRunnerRefusal),
  // so each try picks its endpoint afresh.
  const execOnce = async (): Promise<MiosaExecResult> => {
    if (sandbox.runner) {
      // wait/wait_timeout_ms (body, above) are accepted from the caller but
      // intentionally dropped here, not forwarded: on the runner, create
      // only answers once the launch has completed (state "running", C2),
      // so by the time exec runs there is nothing left to wait for - unlike
      // the control plane, where create/exec can return before the VM has
      // finished booting. RunnerClient.exec's typed options (runner-sdk.d.ts)
      // reflect that - they carry cwd/env/timeout only, no wait knob.
      // Everything else about the request (path, auth, response body) is
      // the same contract as the control plane (C2).
      const client = await getRunnerClient(sandbox);
      return execOnRunner(
        client,
        sandbox.record.id,
        fullCommand,
        options,
      ).catch((refusal: unknown) =>
        execAfterRunnerRefusal(sandbox, refusal, body, () =>
          viaRunnerHost(sandbox, (hostClient, signal) =>
            execOnRunner(hostClient, sandbox.record.id, fullCommand, options, signal),
          ),
        ),
      );
    }
    const response = await miosaRequest<{ data: MiosaExecResult }>(
      sandbox,
      "POST",
      `/sandboxes/${sandbox.record.id}/exec`,
      body,
    );
    return response.data ?? {};
  };

  const ownTimeout = options?.timeout;
  const busyBudgetMs =
    ownTimeout !== undefined && ownTimeout > 0
      ? Math.min(ownTimeout, EXEC_BUSY_BUDGET_MS)
      : EXEC_BUSY_BUDGET_MS;
  try {
    const result = await sendWhileBusy(execOnce, busyBudgetMs);
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      exitCode: result.exit_code ?? 0,
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    throw Object.assign(new Error(`MIOSA runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
}

// ── Creating a sandbox ──────────────────────────────────────────────────────

/**
 * Creates the sandbox on the regional endpoint, or on the account API when
 * the regional endpoint is off or provably refused it (see
 * refusedBeforeProvisioning). The one place a create is sent, so the eager
 * and lazy paths cannot diverge.
 */
async function createSandboxRecord(
  auth: MiosaAuth,
  body: Record<string, unknown>,
): Promise<CreatedSandbox> {
  if (auth.runner) {
    try {
      const created = await (await getRunnerClient(auth)).createSandbox(body);
      const run = readRun(created.data);
      const runnerUrl = normalizeRunnerOrigin(created.runnerUrl);
      return {
        record: withoutRun(unwrapSandbox(created.data)) as MiosaSandboxRecord,
        // The SDK reports an empty runnerUrl for a create it handed to the
        // account API.
        servedByAccountApi: !runnerUrl,
        ...(runnerUrl ? { runnerUrl } : {}),
        ...(run ? { run } : {}),
      };
    } catch (error) {
      // An unreachable regional endpoint, or one with no capacity for this
      // create, is not a create failure: nothing was provisioned, so the
      // account API can still serve it. Deliberately narrow - anything that
      // may follow an existing sandbox is rethrown, because retrying there
      // would provision a second one.
      if (!refusedBeforeProvisioning(error)) throw error;
    }
  }
  return {
    record: await createSandboxOnAccountApi(auth, body),
    servedByAccountApi: true,
  };
}

/**
 * Records where a created sandbox lives and returns the credentials its
 * handle must carry: a sandbox on the account API keeps using it, so its
 * exec and destroy never address the regional endpoint for a sandbox that
 * endpoint does not own.
 */
function settleCreated(auth: MiosaAuth, created: CreatedSandbox): MiosaAuth {
  if (!created.record.id) {
    throw new Error("MIOSA create sandbox returned a record without an id");
  }
  sandboxTransport.set(
    created.record.id,
    created.servedByAccountApi ? "account" : "regional",
  );
  if (!created.servedByAccountApi && created.runnerUrl) {
    sandboxRunnerUrl.set(created.record.id, created.runnerUrl);
  } else {
    sandboxRunnerUrl.delete(created.record.id);
  }
  if (!created.servedByAccountApi && isRunnerRecordReady(created.record.state)) {
    markRunnerReady(created.record.id);
  } else {
    clearRunnerReady(created.record.id);
  }
  return created.servedByAccountApi
    ? { apiKey: auth.apiKey, baseUrl: auth.baseUrl }
    : auth;
}

// ── Lazy creation ───────────────────────────────────────────────────────────
//
// With `lazyCreate` on, create() hands back a handle and sends nothing. The
// handle's create happens on first use (see lazy-create.ts for the wire
// contract). Handles are found again by their placeholder id, because the
// operations that only receive an id - getById, destroy, snapshots - have no
// handle to look at.

/**
 * Lazy handles by credential and placeholder id, kept for as long as the
 * framework may still call back with that id, which is until the sandbox is
 * destroyed. A handle that is created, used and never destroyed stays here,
 * as its sandbox stays on the server.
 *
 * The credential is part of the key, as it is for the snapshot index: a
 * process serving several tenants must never let one tenant's id reach
 * another tenant's handle, to create it, cancel it or snapshot it.
 */
const lazyHandles = new Map<string, MiosaSandbox>();

function lazyHandleKey(apiKey: string, placeholder: string): string {
  return `${apiKey}:${placeholder}`;
}

function readLazyCreateEnv(): boolean {
  const raw =
    typeof process !== "undefined" ? process.env?.[LAZY_CREATE_ENV] : undefined;
  if (raw === undefined) return false;
  const normalised = raw.trim().toLowerCase();
  return normalised === "1" || normalised === "true";
}

function lazyCreateEnabled(config: MiosaConfig, auth: MiosaAuth): boolean {
  // Create-and-run is a regional endpoint feature; without it a deferred
  // create would only move the same request later, so keep it eager.
  return auth.runner !== undefined && (config.lazyCreate ?? readLazyCreateEnv());
}

function placeholderRecord(id: string): MiosaSandboxRecord {
  return {
    id,
    slug: id,
    name: null,
    state: "pending",
    template_id: null,
    cpu_count: null,
    memory_mb: null,
    timeout_sec: null,
    metadata: null,
    preview_url: null,
    preview_domain: null,
    created_at: new Date().toISOString(),
  };
}

function newLazySandbox(
  auth: MiosaAuth,
  body: Record<string, unknown>,
): MiosaSandbox {
  const id = placeholderId();
  const sandbox: MiosaSandbox = {
    record: placeholderRecord(id),
    ...auth,
  };
  sandbox.lazy = {
    id,
    create: new LazyCreate<CreatedSandbox>(async (run) => {
      let created: CreatedSandbox;
      try {
        created = await createSandboxRecord(
          auth,
          run ? withRun(body, run) : body,
        );
      } catch (error) {
        // The runner refused the command and created nothing.
        if (run && isRunRefusal(error)) throw new RunRefused(error);
        throw error;
      }
      const handleAuth = settleCreated(auth, created);
      // Fill the handle in place: the framework and the caller hold this
      // object, and every later call must see the real sandbox.
      sandbox.record = created.record;
      sandbox.apiKey = handleAuth.apiKey;
      sandbox.baseUrl = handleAuth.baseUrl;
      if (handleAuth.runner) {
        sandbox.runner = handleAuth.runner;
        if (created.runnerUrl) sandbox.runnerUrl = created.runnerUrl;
        else delete sandbox.runnerUrl;
      } else {
        delete sandbox.runner;
        delete sandbox.runnerUrl;
      }
      return created;
    }),
  };
  lazyHandles.set(lazyHandleKey(auth.apiKey, id), sandbox);
  return sandbox;
}

/**
 * Makes sure the sandbox behind `sandbox` exists, creating it if this is
 * the first use. Rejects with the create's own error. A no-op for a handle
 * that was never lazy.
 */
async function ensureCreated(sandbox: MiosaSandbox): Promise<void> {
  if (sandbox.lazy) await sandbox.lazy.create.begin().result;
}

/** The real id behind an id the caller may have got from a lazy handle. */
async function resolveSandboxId(
  apiKey: string,
  sandboxId: string,
): Promise<string> {
  if (!isPlaceholderId(sandboxId)) return sandboxId;
  const sandbox = lazyHandles.get(lazyHandleKey(apiKey, sandboxId));
  if (!sandbox) return sandboxId;
  await ensureCreated(sandbox);
  return sandbox.record.id;
}

/**
 * The first command of a lazy sandbox. Returns its result when the create
 * request ran it, and undefined when the sandbox now exists but the command
 * still has to be sent the ordinary way: another call created it first, the
 * command needs options the create request cannot carry, or the endpoint
 * answered a plain create. Rejects with the create's own error.
 */
async function runFirstCommand(
  sandbox: MiosaSandbox,
  command: string,
  options: RunCommandOptions | undefined,
  startTime: number,
): Promise<CommandResult | undefined> {
  const lazy = sandbox.lazy;
  if (!lazy) return undefined;
  const run: RunSpec | undefined = canRunInCreate(options)
    ? {
        command,
        ...(options?.timeout !== undefined ? { timeoutMs: options.timeout } : {}),
      }
    : undefined;
  const { starter, result } = lazy.create.begin(run);
  let created: CreatedSandbox;
  try {
    created = await result;
  } catch (error) {
    // The runner refused the command and created nothing. Report it as an
    // exec refusal is reported: a failed command, not a create error. The
    // handle is untouched and a later call creates the sandbox as usual.
    if (error instanceof RunRefused) {
      return {
        stdout: "",
        stderr: error.message,
        exitCode: 127,
        durationMs: Date.now() - startTime,
      };
    }
    throw error;
  }
  // Only the call that started the create asked for its command to run in it.
  if (!starter || !created.run) return undefined;
  if (created.run.error !== undefined) {
    // The command produced no result (deadline, spawn failure). The sandbox
    // exists and the command has been tried; do not run it again.
    return {
      stdout: created.run.stdout,
      stderr: created.run.error,
      exitCode: 127,
      durationMs: created.run.durationMs ?? Date.now() - startTime,
    };
  }
  return {
    stdout: created.run.stdout,
    stderr: created.run.stderr,
    exitCode: created.run.exitCode ?? 0,
    durationMs: created.run.durationMs ?? Date.now() - startTime,
  };
}

// ── Provider ────────────────────────────────────────────────────────────────

/**
 * Same-box pause/resume on the native handle. Uses runner-native pause/resume
 * when available on regional sandboxes, falling back cleanly to the account API
 * when the route is not yet rolled out or the sandbox is owned by the account
 * API. Attached as non-enumerable methods so the handle still serialises as
 * plain data.
 */
async function lifecycleVerb(
  sandbox: MiosaSandbox,
  verb: "pause" | "resume",
): Promise<MiosaSandboxRecord> {
  const sandboxId = await resolveSandboxId(sandbox.apiKey, sandbox.record.id);
  const canUseRegional =
    sandbox.runner !== undefined || sandbox.baseUrl === DEFAULT_BASE_URL;
  const isRegional =
    canUseRegional &&
    (sandbox.runner !== undefined ||
      sandboxTransport.get(sandboxId) === "regional");

  const runOnAccountApi = async (): Promise<MiosaSandboxRecord> => {
    const payload = await miosaRequest<unknown>(
      { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl },
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/${verb}`,
    );
    const result = unwrapData<Partial<MiosaSandboxRecord>>(payload);
    if (typeof result?.state === "string") sandbox.record.state = result.state;
    return sandbox.record;
  };

  const regionalUnavailableError = (): Error =>
    new Error(
      `MIOSA cannot ${verb} sandbox ${sandboxId}: sandboxes on the regional ` +
        `endpoint have no pause/resume - recreate it with runnerMode: false ` +
        `(or MIOSA_RUNNER_MODE=0) to ${verb} it.`,
    );

  if (isRegional) {
    const knownRegional = sandboxTransport.get(sandboxId) === "regional";
    const runnerAuth: MiosaAuth = sandbox.runner
      ? sandbox
      : { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl, runner: {} };
    const client = await getRunnerClient(runnerAuth);

    try {
      const result = await (
        verb === "pause"
          ? client.pause(sandboxId)
          : client.resume(sandboxId)
      ).catch((error: unknown) => {
        if (!knownRegional || !isUnplacedRunnerMisdirect(error, sandboxId)) {
          throw error;
        }
        return viaRunnerHost(runnerAuth, (hostClient, signal) =>
          verb === "pause"
            ? hostClient.pause(sandboxId, { signal })
            : hostClient.resume(sandboxId, { signal }),
        );
      });
      if (verb === "pause") {
        clearRunnerReady(sandboxId);
        sandbox.record.state =
          typeof result?.state === "string" ? result.state : "paused";
      } else {
        const rawState =
          typeof result?.state === "string" ? result.state : "running";
        sandbox.record.state = rawState === "ready" ? "running" : rawState;
        if (isRunnerRecordReady(rawState)) {
          markRunnerReady(sandboxId);
        }
      }
      return sandbox.record;
    } catch (error) {
      const status =
        typeof error === "object" && error !== null
          ? (error as { status?: unknown }).status
          : undefined;
      const code =
        typeof error === "object" && error !== null
          ? (error as { code?: unknown }).code
          : undefined;
      const routeUnsupported =
        isRunnerRouteUnsupportedError(error) ||
        ((status === 404 || status === 405) && code !== "NOT_FOUND");
      if (
        !knownRegional &&
        (isRunnerNotOwnedError(error) ||
          isRunnerMisdirect(error) ||
          routeUnsupported)
      ) {
        try {
          const record = await runOnAccountApi();
          sandboxTransport.set(sandboxId, "account");
          sandbox.runner = undefined;
          clearRunnerReady(sandboxId);
          return record;
        } catch (accountError) {
          if (
            isNotFoundError(accountError) &&
            isUnplacedRunnerMisdirect(error, sandboxId)
          ) {
            const result = await viaRunnerHost(
              runnerAuth,
              (hostClient, signal) =>
                verb === "pause"
                  ? hostClient.pause(sandboxId, { signal })
                  : hostClient.resume(sandboxId, { signal }),
            );
            sandboxTransport.set(sandboxId, "regional");
            if (verb === "pause") {
              clearRunnerReady(sandboxId);
              sandbox.record.state =
                typeof result?.state === "string" ? result.state : "paused";
            } else {
              const rawState =
                typeof result?.state === "string" ? result.state : "running";
              sandbox.record.state =
                rawState === "ready" ? "running" : rawState;
              if (isRunnerRecordReady(rawState)) {
                markRunnerReady(sandboxId);
              }
            }
            return sandbox.record;
          }
          throw accountError;
        }
      }
      if (knownRegional && routeUnsupported) {
        try {
          clearRunnerReady(sandboxId);
          const record = await runOnAccountApi();
          if (verb === "resume" && isRunnerRecordReady(record.state)) {
            markRunnerReady(sandboxId);
          }
          return record;
        } catch (accountError) {
          if (isNotFoundError(accountError)) {
            throw regionalUnavailableError();
          }
          throw accountError;
        }
      }
      if (isRunnerReadinessInvalidatingError(error)) {
        clearRunnerReady(sandboxId);
      }
      throw error;
    }
  }

  return runOnAccountApi();
}

export type MiosaSandboxHandle = MiosaSandbox & {
  pause(): Promise<MiosaSandboxRecord>;
  resume(): Promise<MiosaSandboxRecord>;
  listVolumes(): Promise<MiosaVolumeAttachmentRecord[]>;
};

function withLifecycle(sandbox: MiosaSandbox): MiosaSandboxHandle {
  if (typeof (sandbox as Partial<MiosaSandboxHandle>).pause !== "function") {
    Object.defineProperties(sandbox, {
      pause: { value: () => lifecycleVerb(sandbox, "pause"), configurable: true },
      resume: { value: () => lifecycleVerb(sandbox, "resume"), configurable: true },
      listVolumes: {
        value: async (): Promise<MiosaVolumeAttachmentRecord[]> => {
          await ensureCreated(sandbox);
          return listSandboxVolumes(
            { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl },
            sandbox.record.id,
          );
        },
        configurable: true,
      },
    });
  }
  return sandbox as MiosaSandboxHandle;
}

const DEFAULT_VOLUME_SIZE_BYTES = 1_073_741_824;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NON_RETRYABLE_VOLUME_ERROR_CODES = new Set([
  "SOMA_VOLUME_ATTACH_UNSUPPORTED",
  "VOLUME_ON_ANOTHER_HOST",
  "VOLUME_UNAVAILABLE",
]);

/**
 * Credential-scoped cache from (apiKey, sandboxId, volumeId, mountPath) to
 * MIOSA attachment id. DELETE /sandboxes/:id/volumes/:aid takes the attachment
 * id rather than the volume id; caching avoids a list round-trip when detach
 * follows attach in the same process.
 */
const volumeAttachmentIndex = new Map<string, string>();

function attachmentIndexKey(
  auth: { apiKey: string },
  sandboxId: string,
  volumeId: string,
  mountPath: string,
): string {
  return `${auth.apiKey}:${sandboxId}:${volumeId}:${mountPath}`;
}

function clearSandboxAttachmentIndex(
  apiKey: string,
  sandboxId: string,
  volumeId?: string,
): void {
  const prefix =
    volumeId === undefined
      ? `${apiKey}:${sandboxId}:`
      : `${apiKey}:${sandboxId}:${volumeId}:`;
  for (const key of volumeAttachmentIndex.keys()) {
    if (key.startsWith(prefix)) volumeAttachmentIndex.delete(key);
  }
}

function unwrapData<T>(payload: unknown): T {
  if (
    payload !== null &&
    typeof payload === "object" &&
    "data" in payload &&
    (payload as { data?: unknown }).data !== undefined
  ) {
    return (payload as { data: T }).data;
  }
  return payload as T;
}

function unwrapVolumeRecord(payload: unknown): MiosaVolumeRecord | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  const shaped = payload as {
    data?: MiosaVolumeRecord;
    volume?: MiosaVolumeRecord;
  } & MiosaVolumeRecord;
  if (shaped.data && typeof shaped.data === "object") return shaped.data;
  if (shaped.volume && typeof shaped.volume === "object") return shaped.volume;
  return shaped;
}

function unwrapVolumeRecords(payload: unknown): MiosaVolumeRecord[] {
  if (Array.isArray(payload)) return payload as MiosaVolumeRecord[];
  if (payload === null || typeof payload !== "object") return [];
  const shaped = payload as {
    data?: MiosaVolumeRecord[];
    volumes?: MiosaVolumeRecord[];
  };
  if (Array.isArray(shaped.data)) return shaped.data;
  if (Array.isArray(shaped.volumes)) return shaped.volumes;
  return [];
}

function toMiosaVolume(
  record: MiosaVolumeRecord,
  fallbackName?: string,
): MiosaVolume {
  return {
    id: record.id,
    name: record.name ?? fallbackName ?? "",
    ...(record.size_bytes !== undefined ? { sizeBytes: record.size_bytes } : {}),
    ...(record.status !== undefined ? { status: record.status } : {}),
    ...(record.backend !== undefined ? { backend: record.backend } : {}),
    native: record,
  };
}

function extractVolumeRef(volume: string | Volume): {
  id?: string;
  name?: string;
} {
  if (typeof volume === "string") {
    return UUID_PATTERN.test(volume) ? { id: volume } : { name: volume };
  }
  const ref = resolveVolumeRef(volume);
  return { id: ref.id, name: ref.name };
}

async function listAccountVolumes(
  auth: { apiKey: string; baseUrl: string },
): Promise<MiosaVolume[]> {
  const response = await miosaRequest<unknown>(auth, "GET", "/volumes");
  return unwrapVolumeRecords(response).map((record) => toMiosaVolume(record));
}

async function resolveMiosaVolumeId(
  auth: { apiKey: string; baseUrl: string },
  volume: string | Volume,
): Promise<string> {
  const ref = extractVolumeRef(volume);
  if (ref.id) return ref.id;
  if (!ref.name) {
    throw new Error("Volume reference must provide an id or name");
  }
  const volumes = await listAccountVolumes(auth);
  const match = volumes.find(
    (candidate) => candidate.id === ref.name || candidate.name === ref.name,
  );
  if (!match) {
    throw markNonRetryableVolumeError(
      new MiosaApiError(
        `MIOSA volume '${ref.name}' not found`,
        404,
        "NOT_FOUND",
      ),
    );
  }
  return match.id;
}

/**
 * Marks permanent MIOSA volume failures with `volumeHeld: true` so
 * ComputeSDK's `withVolumeSettle` fails fast instead of retrying for minutes
 * when an error message happens to contain words like "attached" (for example
 * SOMA's "a volume cannot be attached to a SOMA sandbox after it is created").
 */
function markNonRetryableVolumeError(error: unknown): unknown {
  if (error instanceof MiosaApiError) {
    const permanentCode =
      error.code !== undefined && NON_RETRYABLE_VOLUME_ERROR_CODES.has(error.code);
    const permanentStatus =
      error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 422;
    if (permanentCode || permanentStatus) {
      Object.assign(error, { volumeHeld: true });
    }
  }
  return error;
}

async function attachSandboxVolume(
  auth: { apiKey: string; baseUrl: string },
  sandboxId: string,
  volume: string | Volume,
  mountPath: string,
  options?: MiosaAttachVolumeOptions,
): Promise<MiosaVolumeAttachmentRecord> {
  const volumeId = await resolveMiosaVolumeId(auth, volume);
  const body: Record<string, unknown> = {
    volume_id: volumeId,
    mount_path: mountPath,
  };
  if (options?.readOnly !== undefined) body.read_only = options.readOnly;

  let response: unknown;
  try {
    response = await miosaRequest<unknown>(
      auth,
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/volumes`,
      body,
    );
  } catch (error) {
    throw markNonRetryableVolumeError(error);
  }

  const attachment = unwrapData<MiosaVolumeAttachmentRecord>(response);
  if (attachment?.id) {
    volumeAttachmentIndex.set(
      attachmentIndexKey(auth, sandboxId, volumeId, mountPath),
      attachment.id,
    );
  }
  return attachment;
}

interface ResolvedCreateVolumeMount {
  volumeId: string;
  mountPath: string;
  readOnly?: boolean;
}

function normalizeMountPath(mountPath: string): string {
  const trimmed = mountPath.trim();
  if (trimmed.length > 1 && trimmed.endsWith("/")) {
    return trimmed.replace(/\/+$/, "") || "/";
  }
  return trimmed;
}

function isActiveVolumeAttachment(
  candidate: unknown,
): candidate is Partial<MiosaVolumeAttachmentRecord> & {
  volume_id: string;
  mount_path: string;
} {
  if (candidate === null || typeof candidate !== "object") return false;
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.volume_id !== "string" ||
    record.volume_id.length === 0 ||
    typeof record.mount_path !== "string" ||
    record.mount_path.length === 0
  ) {
    return false;
  }
  if (typeof record.status === "string") {
    const status = record.status.toLowerCase();
    if (
      status === "detached" ||
      status === "detaching" ||
      status === "error" ||
      status === "failed"
    ) {
      return false;
    }
  }
  return true;
}

function extractRecordVolumeAttachments(
  record: MiosaSandboxRecord,
): Array<
  Partial<MiosaVolumeAttachmentRecord> & {
    volume_id: string;
    mount_path: string;
  }
> {
  const raw = Array.isArray(record.volume_attachments)
    ? record.volume_attachments
    : Array.isArray(record.volumes)
      ? record.volumes
      : undefined;
  if (!raw) return [];
  return raw.filter(isActiveVolumeAttachment);
}

function indexVolumeAttachments(
  auth: { apiKey: string },
  sandboxId: string,
  attachments: readonly Partial<MiosaVolumeAttachmentRecord>[],
): void {
  for (const attachment of attachments) {
    if (
      typeof attachment?.id === "string" &&
      attachment.id.length > 0 &&
      typeof attachment.volume_id === "string" &&
      attachment.volume_id.length > 0 &&
      typeof attachment.mount_path === "string" &&
      attachment.mount_path.length > 0
    ) {
      volumeAttachmentIndex.set(
        attachmentIndexKey(
          auth,
          sandboxId,
          attachment.volume_id,
          attachment.mount_path,
        ),
        attachment.id,
      );
    }
  }
}

function matchesRequestedMount(
  attachment: Partial<MiosaVolumeAttachmentRecord> & {
    volume_id: string;
    mount_path: string;
  },
  mount: ResolvedCreateVolumeMount,
): boolean {
  if (attachment.volume_id !== mount.volumeId) return false;
  if (
    normalizeMountPath(attachment.mount_path) !==
    normalizeMountPath(mount.mountPath)
  ) {
    return false;
  }
  if (
    mount.readOnly !== undefined &&
    typeof attachment.read_only === "boolean" &&
    attachment.read_only !== mount.readOnly
  ) {
    return false;
  }
  return true;
}

function findMissingVolumeMounts(
  requested: readonly ResolvedCreateVolumeMount[],
  confirmed: readonly (Partial<MiosaVolumeAttachmentRecord> & {
    volume_id: string;
    mount_path: string;
  })[],
): ResolvedCreateVolumeMount[] {
  return requested.filter(
    (mount) =>
      !confirmed.some((attachment) => matchesRequestedMount(attachment, mount)),
  );
}

async function listSandboxVolumes(
  auth: { apiKey: string; baseUrl: string },
  sandboxId: string,
): Promise<MiosaVolumeAttachmentRecord[]> {
  const response = await miosaRequest<unknown>(
    auth,
    "GET",
    `/sandboxes/${encodeURIComponent(sandboxId)}/volumes`,
  );
  const unwrapped = unwrapData<MiosaVolumeAttachmentRecord[]>(response);
  const attachments = Array.isArray(unwrapped) ? unwrapped : [];
  indexVolumeAttachments(auth, sandboxId, attachments);
  return attachments;
}

async function detachSandboxVolume(
  auth: { apiKey: string; baseUrl: string },
  sandboxId: string,
  volume: string | Volume,
  mountPath?: string,
): Promise<void> {
  const ref = extractVolumeRef(volume);
  let volumeId = ref.id;
  if (!volumeId && ref.name) {
    try {
      volumeId = await resolveMiosaVolumeId(auth, volume);
    } catch (error) {
      if (error instanceof MiosaApiError && error.status === 404) return;
      throw error;
    }
  }
  if (!volumeId) return;

  const cacheKey = mountPath
    ? attachmentIndexKey(auth, sandboxId, volumeId, mountPath)
    : undefined;

  if (cacheKey) {
    const cached = volumeAttachmentIndex.get(cacheKey);
    if (cached) {
      try {
        await miosaRequest<unknown>(
          auth,
          "DELETE",
          `/sandboxes/${encodeURIComponent(sandboxId)}/volumes/${encodeURIComponent(cached)}`,
        );
        volumeAttachmentIndex.delete(cacheKey);
        return;
      } catch (error) {
        if (!(error instanceof MiosaApiError && error.status === 404)) {
          throw error;
        }
        // A 404 on a cached attachment id means the cache entry is stale;
        // evict it and fall back to listing live attachments rather than
        // assuming the volume is already detached.
        volumeAttachmentIndex.delete(cacheKey);
      }
    }
  }

  const attachments = await listSandboxVolumes(auth, sandboxId);
  const attachmentIds = attachments
    .filter(
      (attachment) =>
        attachment.volume_id === volumeId &&
        (mountPath === undefined || attachment.mount_path === mountPath),
    )
    .map((attachment) => attachment.id);

  for (const attachmentId of attachmentIds) {
    try {
      await miosaRequest<unknown>(
        auth,
        "DELETE",
        `/sandboxes/${encodeURIComponent(sandboxId)}/volumes/${encodeURIComponent(attachmentId)}`,
      );
    } catch (error) {
      if (error instanceof MiosaApiError && error.status === 404) continue;
      throw error;
    }
  }

  if (cacheKey) {
    volumeAttachmentIndex.delete(cacheKey);
  } else {
    clearSandboxAttachmentIndex(auth.apiKey, sandboxId, volumeId);
  }
}

function parsePersistentOption(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "true";
  }
  return false;
}

/**
 * Canonical MIOSA sandbox resource tiers (verified against Engine.ComputeCatalog).
 * Used both by `MIOSA_SIZE_CONTRACTS` and by resource-hint fitting.
 */
const CANONICAL_MIOSA_SIZES = [
  { size: "xs", vcpus: 1, memoryMb: 2048, diskMb: 10240 },
  { size: "small", vcpus: 2, memoryMb: 4096, diskMb: 10240 },
  { size: "medium", vcpus: 4, memoryMb: 8192, diskMb: 20480 },
  { size: "large", vcpus: 8, memoryMb: 16384, diskMb: 40960 },
  { size: "xl", vcpus: 16, memoryMb: 32768, diskMb: 81920 },
] as const;

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function fitCanonicalMiosaSize(
  requestedVcpus: number | undefined,
  requestedMemoryMb: number | undefined,
): (typeof CANONICAL_MIOSA_SIZES)[number] {
  // Oversized hints clamp to MIOSA's largest named shape (xl: 16 vCPU / 32 GiB).
  return (
    CANONICAL_MIOSA_SIZES.find(
      (candidate) =>
        (requestedVcpus === undefined || candidate.vcpus >= requestedVcpus) &&
        (requestedMemoryMb === undefined ||
          candidate.memoryMb >= requestedMemoryMb),
    ) ?? CANONICAL_MIOSA_SIZES[CANONICAL_MIOSA_SIZES.length - 1]
  );
}

function applyCreateSizing(
  body: Record<string, unknown>,
  options: CreateInstanceOptions | undefined,
): void {
  const opts = options as Record<string, unknown> | undefined;
  const resources =
    opts?.resources !== null && typeof opts?.resources === "object"
      ? (opts.resources as Record<string, unknown>)
      : undefined;

  const explicitSize =
    typeof opts?.size === "string" && opts.size.trim() !== ""
      ? opts.size.trim()
      : undefined;

  const nativeCpuCount = positiveNumber(opts?.cpu_count);
  const nativeMemoryMb = positiveNumber(opts?.memory_mb);

  const requestedVcpus =
    nativeCpuCount ??
    positiveNumber(opts?.cpuCount) ??
    positiveNumber(opts?.vcpus) ??
    positiveNumber(opts?.cpus) ??
    positiveNumber(opts?.cpu) ??
    positiveNumber(resources?.cpu_count) ??
    positiveNumber(resources?.cpuCount) ??
    positiveNumber(resources?.vcpus) ??
    positiveNumber(resources?.cpus) ??
    positiveNumber(resources?.cpu);

  const requestedMemoryMb =
    nativeMemoryMb ??
    positiveNumber(opts?.memoryMb) ??
    positiveNumber(opts?.memoryMiB) ??
    positiveNumber(opts?.memMiB) ??
    positiveNumber(opts?.memory) ??
    positiveNumber(resources?.memory_mb) ??
    positiveNumber(resources?.memoryMb) ??
    positiveNumber(resources?.memoryMiB) ??
    positiveNumber(resources?.memMiB) ??
    positiveNumber(resources?.memory);

  const requestedDiskMb =
    positiveNumber(opts?.disk_size_mb) ??
    positiveNumber(opts?.diskSizeMb) ??
    positiveNumber(opts?.disk_mb) ??
    positiveNumber(opts?.diskMb) ??
    positiveNumber(opts?.diskMiB) ??
    positiveNumber(opts?.disk) ??
    positiveNumber(resources?.disk_size_mb) ??
    positiveNumber(resources?.diskSizeMb) ??
    positiveNumber(resources?.disk_mb) ??
    positiveNumber(resources?.diskMb) ??
    positiveNumber(resources?.diskMiB) ??
    positiveNumber(resources?.disk);

  // A named MIOSA size (including what sizeClass resolves to) wins over hints.
  if (explicitSize !== undefined) {
    body.size = explicitSize;
    if (requestedDiskMb !== undefined) body.disk_size_mb = requestedDiskMb;
    return;
  }

  // Full custom resource triple or explicit native (cpu_count, memory_mb) pair:
  // forward directly so MIOSA synthesizes the exact custom shape contract.
  if (
    (requestedVcpus !== undefined &&
      requestedMemoryMb !== undefined &&
      requestedDiskMb !== undefined) ||
    (nativeCpuCount !== undefined && nativeMemoryMb !== undefined)
  ) {
    body.cpu_count = requestedVcpus;
    body.memory_mb = requestedMemoryMb;
    if (requestedDiskMb !== undefined) body.disk_size_mb = requestedDiskMb;
    return;
  }

  // Provider-agnostic CPU/memory hints map onto the smallest fitting named tier.
  if (requestedVcpus !== undefined || requestedMemoryMb !== undefined) {
    const fit = fitCanonicalMiosaSize(requestedVcpus, requestedMemoryMb);
    body.size = fit.size;
    if (requestedDiskMb !== undefined) body.disk_size_mb = requestedDiskMb;
    return;
  }

  if (requestedDiskMb !== undefined) {
    body.disk_size_mb = requestedDiskMb;
  }
}

const createMiosaProvider = defineProvider<
  MiosaSandbox,
  MiosaConfig,
  never,
  MiosaSnapshotRecord,
  MiosaVolume
>({
  name: "miosa",
  regions: miosaRegions,
  sizes: miosaSizes,
  methods: {
    instances: {
      lifetime: miosaLifetime,
      // See metadata.ts: 30 s server default for an untimed command; no published maximum.
      commandLimit: miosaCommandLimit,
      create: async (config: MiosaConfig, options?: CreateInstanceOptions) => {
        const rawVolumes: unknown = options?.volumes;
        const hasVolumes =
          rawVolumes !== undefined &&
          !(Array.isArray(rawVolumes) && rawVolumes.length === 0);
        if (hasVolumes && !isUnifiedVolumeMounts(rawVolumes)) {
          throw new Error(
            "MIOSA create: each `volumes` entry must provide `volume` and `mountPath`",
          );
        }
        const createVolumes = isUnifiedVolumeMounts(rawVolumes)
          ? rawVolumes
          : [];
        for (const mount of createVolumes) {
          if (
            typeof mount.mountPath !== "string" ||
            mount.mountPath.trim() === ""
          ) {
            throw new Error(
              "MIOSA create: each `volumes` entry must provide a non-empty `mountPath`",
            );
          }
        }

        const timeoutMs =
          options?.timeout ??
          (config.timeout !== undefined && config.timeout > 0 ? config.timeout : DEFAULT_TIMEOUT_MS);
        const persistentOption = (
          options as { persistent?: unknown } | undefined
        )?.persistent;
        const explicitRunnerMode = (
          options as { runnerMode?: unknown } | undefined
        )?.runnerMode;

        const body: Record<string, unknown> = {
          // ComputeSDK defines create() as returning a command-ready sandbox.
          // Keep the readiness wait inside the create request so a 100-way
          // burst does not immediately create a second 100-way waiter burst.
          wait: true,
          response_format: "compact",
          // ComputeSDK sandboxes are ephemeral by contract: benchmark and SDK
          // callers create, execute, then destroy. Keeping MIOSA's product
          // default of persistent=true would checkpoint throwaway VMs and race
          // teardown, adding latency and leaving unnecessary storage behind.
          persistent: parsePersistentOption(persistentOption),
          // `timeout_sec` tops out at 86400 s; a longer lifetime runs as
          // `always_on` (no timeout enforcement until deleted) and the platform
          // enforces its own deadline. See `miosaLifetime`.
          ...(timeoutMs > MIOSA_MAX_TIMEOUT_MS
            ? { always_on: true }
            : { timeout_sec: lifetimeSeconds(timeoutMs) }),
        };
        const region = options?.region;
        if (region !== undefined) body.region = region;

        applyCreateSizing(body, options);

        const profile = runtimeProfile(config, options);
        if (profile !== undefined) body.runtime_profile = profile;
        if (options?.templateId !== undefined)
          body.template_id = options.templateId;
        if (typeof options?.image === "string" && options.image.trim() !== "") {
          body.image = options.image.trim();
        }
        const parsedRunnerSnapshot =
          typeof options?.snapshotId === "string"
            ? parseRunnerSnapshotId(options.snapshotId)
            : undefined;
        const baseAuth = resolveAuth(config);
        // Gate stateless runner snapshot restore on the same custom-baseUrl /
        // runnerMode check as regular runner creates so a custom control
        // plane's API key is never sent to MIOSA's public regional runner.
        const useRunnerSnapshotRestore =
          parsedRunnerSnapshot !== undefined &&
          baseAuth.runner !== undefined &&
          explicitRunnerMode !== false;
        if (options?.snapshotId !== undefined && !useRunnerSnapshotRestore) {
          body.snapshot_id = options.snapshotId;
        }
        if (options?.name !== undefined) body.name = options.name;
        if (options?.envs !== undefined) body.env = options.envs;
        if (options?.metadata !== undefined) body.metadata = options.metadata;

        // Stateless runner checkpoint restore: `rcp:<tag>:<srcId>:<ckptId>`
        // forks directly on the owning SOMA runner host, even after the source
        // sandbox has been destroyed or from a fresh provider instance.
        if (useRunnerSnapshotRestore) {
          const unsupportedForkOptions: string[] = [];
          if (createVolumes.length > 0) unsupportedForkOptions.push("volumes");
          if (options?.envs !== undefined) unsupportedForkOptions.push("envs");
          if (options?.name !== undefined) unsupportedForkOptions.push("name");
          if (options?.metadata !== undefined) {
            unsupportedForkOptions.push("metadata");
          }
          if (options?.timeout !== undefined) {
            unsupportedForkOptions.push("timeout");
          }
          if (persistentOption !== undefined) {
            unsupportedForkOptions.push("persistent");
          }
          if (region !== undefined) unsupportedForkOptions.push("region");
          if (options?.templateId !== undefined) {
            unsupportedForkOptions.push("templateId");
          }
          if (profile === "standard") unsupportedForkOptions.push("runtime");
          if (
            body.size !== undefined ||
            body.cpu_count !== undefined ||
            body.memory_mb !== undefined ||
            body.disk_mb !== undefined
          ) {
            unsupportedForkOptions.push("size/resources");
          }
          if (unsupportedForkOptions.length > 0) {
            throw new Error(
              `MIOSA create: runner snapshot restore does not support ${unsupportedForkOptions.join(", ")} - recreate the source sandbox with runnerMode: false to restore with those options on the account API`,
            );
          }

          const forkImage =
            typeof body.image === "string" ? body.image : undefined;
          const client = await getRunnerClient(baseAuth);
          const forked = await client
            .fork(parsedRunnerSnapshot.sandboxId, {
              checkpointId: parsedRunnerSnapshot.checkpointId,
              ...(forkImage !== undefined ? { image: forkImage } : {}),
            })
            .catch((error: unknown) => {
              if (!isRunnerMisdirect(error)) {
                throw error;
              }
              return viaRunnerHost(baseAuth, (hostClient, signal) =>
                hostClient.fork(parsedRunnerSnapshot.sandboxId, {
                  checkpointId: parsedRunnerSnapshot.checkpointId,
                  ...(forkImage !== undefined ? { image: forkImage } : {}),
                  signal,
                }),
              );
            });
          const forkId = forked.id || forked.sandbox_id;
          if (!forkId) {
            throw new Error(
              `MIOSA runner fork of snapshot ${options!.snapshotId} returned no sandbox id`,
            );
          }
          const fallbackRunnerUrl = `https://${parsedRunnerSnapshot.tag}.run-us.${baseAuth.runner?.baseDomain ?? "miosa.ai"}`;
          const runnerUrl =
            normalizeRunnerOrigin(forked.runnerUrl) ?? fallbackRunnerUrl;
          const rawState =
            typeof forked.state === "string"
              ? forked.state
              : typeof forked.data?.["state"] === "string"
                ? String(forked.data["state"])
                : "running";
          const effectiveShape = (
            forked.receipt as
              | {
                  effective_shape?: {
                    vcpu_count?: { value?: unknown };
                    memory_mib?: { value?: unknown };
                  };
                }
              | undefined
          )?.effective_shape;
          const observedCpu =
            typeof effectiveShape?.vcpu_count?.value === "number"
              ? effectiveShape.vcpu_count.value
              : null;
          const observedMemory =
            typeof effectiveShape?.memory_mib?.value === "number"
              ? effectiveShape.memory_mib.value
              : null;
          const record: MiosaSandboxRecord = {
            id: forkId,
            slug: forkId,
            name: null,
            state: rawState === "ready" ? "running" : rawState,
            template_id: null,
            cpu_count: observedCpu,
            memory_mb: observedMemory,
            timeout_sec: null,
            metadata: null,
            preview_url: null,
            preview_domain: null,
            created_at: new Date().toISOString(),
          };
          const handleAuth = settleCreated(baseAuth, {
            record,
            servedByAccountApi: false,
            runnerUrl,
          });
          return {
            instance: withLifecycle({
              record,
              ...handleAuth,
              runnerUrl,
            }),
            instanceId: forkId,
          };
        }

        // Route directly to the account API for explicit runnerMode opt-outs
        // (including snapshot.capabilities.createOptions) and options the
        // regional endpoint does not serve: region placement, create-time
        // volumes, Firecracker runtime_profile, snapshot restores, templates,
        // persistent sandboxes, and explicit custom dimensions. OCI images and
        // named sizes (xs/small/medium/large) attempt the regional runner first
        // and fall back automatically to the account API on 400
        // RUNNER_UNSUPPORTED_REQUEST.
        const needsAccountApi =
          explicitRunnerMode === false ||
          region !== undefined ||
          createVolumes.length > 0 ||
          profile === "standard" ||
          body.snapshot_id !== undefined ||
          body.template_id !== undefined ||
          body.persistent === true ||
          body.cpu_count !== undefined ||
          body.memory_mb !== undefined ||
          body.disk_size_mb !== undefined;
        const auth = resolveAuth(
          needsAccountApi ? { ...config, runnerMode: false } : config,
        );

        // Resolve volume references before provisioning so a missing volume
        // fails fast without creating a sandbox.
        const accountCreds = { apiKey: auth.apiKey, baseUrl: auth.baseUrl };
        const resolvedMounts = await Promise.all(
          createVolumes.map(async (mount) => ({
            volumeId: await resolveMiosaVolumeId(accountCreds, mount.volume),
            mountPath: mount.mountPath,
            readOnly: mount.readOnly,
          })),
        );

        // Pass create-time volumes inline in POST /sandboxes when not explicitly
        // targeting Firecracker (`standard`) so SOMA binds them during initial
        // boot (avoiding a post-create VM swap/double boot). After create we
        // verify every requested attachment (from the create response or
        // GET /sandboxes/:id/volumes) and fall back to explicit
        // POST /sandboxes/:id/volumes for any missing mount, which also protects
        // `auto` creates that land on Firecracker or older control planes that
        // ignore inline `volumes`.
        const attachVolumesInline =
          resolvedMounts.length > 0 && profile !== "standard";
        if (attachVolumesInline) {
          body.volumes = resolvedMounts.map((mount) => ({
            volume_id: mount.volumeId,
            mount_path: mount.mountPath,
            ...(mount.readOnly !== undefined
              ? { read_only: mount.readOnly }
              : {}),
          }));
        }

        if (lazyCreateEnabled(config, auth)) {
          const sandbox = withLifecycle(newLazySandbox(auth, body));
          return { instance: sandbox, instanceId: sandbox.record.id };
        }

        const created = await createSandboxRecord(auth, body);
        const handleAuth = settleCreated(auth, created);

        if (resolvedMounts.length > 0) {
          try {
            let mountsToAttach: ResolvedCreateVolumeMount[] = resolvedMounts;

            if (attachVolumesInline) {
              const inlineAttachments = extractRecordVolumeAttachments(
                created.record,
              );
              indexVolumeAttachments(
                accountCreds,
                created.record.id,
                inlineAttachments,
              );

              // Only trust inline create-response attachments to skip the live
              // GET check when every requested mount has a confirmed attachment
              // id, ensuring volumeAttachmentIndex is populated and echoed
              // request specs cannot mask dropped mounts.
              const inlineWithId = inlineAttachments.filter(
                (attachment) =>
                  typeof attachment.id === "string" && attachment.id.length > 0,
              );
              let confirmed: Array<
                Partial<MiosaVolumeAttachmentRecord> & {
                  volume_id: string;
                  mount_path: string;
                }
              > = inlineWithId;
              let missing = findMissingVolumeMounts(resolvedMounts, confirmed);

              if (missing.length > 0) {
                const liveAttachments = (
                  await listSandboxVolumes(accountCreds, created.record.id)
                ).filter(isActiveVolumeAttachment);
                confirmed = [...inlineWithId, ...liveAttachments];
                missing = findMissingVolumeMounts(resolvedMounts, confirmed);
              }

              for (const mount of resolvedMounts) {
                const match = confirmed.find(
                  (attachment) =>
                    typeof attachment.id === "string" &&
                    attachment.id.length > 0 &&
                    matchesRequestedMount(attachment, mount),
                );
                if (match?.id) {
                  volumeAttachmentIndex.set(
                    attachmentIndexKey(
                      accountCreds,
                      created.record.id,
                      mount.volumeId,
                      mount.mountPath,
                    ),
                    match.id,
                  );
                }
              }

              mountsToAttach = missing;
            }

            for (const mount of mountsToAttach) {
              await attachSandboxVolume(
                accountCreds,
                created.record.id,
                { id: mount.volumeId },
                mount.mountPath,
                mount.readOnly !== undefined
                  ? { readOnly: mount.readOnly }
                  : undefined,
              );
            }
          } catch (error) {
            await miosaRequest<unknown>(
              accountCreds,
              "DELETE",
              `/sandboxes/${encodeURIComponent(created.record.id)}`,
            ).catch(() => undefined);
            sandboxTransport.delete(created.record.id);
            sandboxRunnerUrl.delete(created.record.id);
            clearRunnerReady(created.record.id);
            clearSandboxAttachmentIndex(auth.apiKey, created.record.id);
            throw error;
          }
        }

        return {
          instance: withLifecycle({
            record: created.record,
            ...handleAuth,
            ...(handleAuth.runner && created.runnerUrl
              ? { runnerUrl: created.runnerUrl }
              : {}),
          }),
          instanceId: created.record.id,
        };
      },

      getById: async (config: MiosaConfig, requestedId: string) => {
        const auth = resolveAuth(config);
        // A lazy handle's placeholder id names no sandbox yet. Looking it up
        // creates the sandbox first, so the caller gets a real one. If it is
        // still a placeholder (e.g. another tenant's id), no remote sandbox
        // exists under that id on either endpoint.
        const sandboxId = await resolveSandboxId(auth.apiKey, requestedId);
        if (isPlaceholderId(sandboxId)) return null;
        const known = sandboxTransport.get(sandboxId);

        const getFromRegionalEndpoint = async () => {
          const rAuth = regionalAuth(config, auth);
          const client = await getRunnerClient(rAuth);
          try {
            const runnerRecord = await client
              .get(sandboxId)
              .catch((error: unknown) => {
                // As in execInSandbox: ask the owner by name.
                if (!isUnplacedRunnerMisdirect(error, sandboxId)) throw error;
                return viaRunnerHost(rAuth, (hostClient) => hostClient.get(sandboxId));
              });
            const id = runnerRecord.instance_id || sandboxId;
            sandboxTransport.set(id, "regional");
            if (isRunnerRecordReady(runnerRecord.state)) {
              markRunnerReady(id);
            } else {
              clearRunnerReady(id);
            }
            const record: MiosaSandboxRecord = {
              id,
              slug: id,
              name: null,
              state:
                runnerRecord.state === "ready" ? "running" : runnerRecord.state,
              template_id: null,
              cpu_count: null,
              memory_mb: null,
              timeout_sec: null,
              metadata: null,
              preview_url: null,
              preview_domain: null,
              created_at: new Date().toISOString(),
            };
            const knownRunnerUrl = sandboxRunnerUrl.get(id);
            return {
              instance: withLifecycle({
                record,
                ...rAuth,
                ...(knownRunnerUrl ? { runnerUrl: knownRunnerUrl } : {}),
              }),
              instanceId: id,
            };
          } catch (runnerError) {
            if (isRunnerNotOwnedError(runnerError)) return null;
            throw runnerError;
          }
        };

        const canUseRegional =
          auth.runner !== undefined || usesDefaultAccountApi(config);
        if (known === "regional" && canUseRegional) {
          return await getFromRegionalEndpoint();
        }

        try {
          const payload = await miosaRequest<unknown>(
            auth,
            "GET",
            `/sandboxes/${sandboxId}`,
          );
          const record = unwrapSandbox(payload);
          const handleAuth = handleAuthFor(config, auth, record.id);
          const knownRunnerUrl = handleAuth.runner
            ? sandboxRunnerUrl.get(record.id)
            : undefined;
          return {
            instance: withLifecycle({
              record,
              ...handleAuth,
              ...(knownRunnerUrl ? { runnerUrl: knownRunnerUrl } : {}),
            }),
            instanceId: record.id,
          };
        } catch (error) {
          if (error instanceof MiosaApiError && error.status === 404) {
            if (known !== "account" && auth.runner !== undefined) {
              return await getFromRegionalEndpoint();
            }
            return null;
          }
          throw error;
        }
      },

      list: async (config: MiosaConfig) => {
        const auth = resolveAuth(config);
        const payload = await miosaRequest<{ data: MiosaSandboxRecord[] }>(
          auth,
          "GET",
          "/sandboxes",
        );
        return (payload.data ?? []).map((record) => {
          const handleAuth = handleAuthFor(config, auth, record.id);
          const knownRunnerUrl = handleAuth.runner
            ? sandboxRunnerUrl.get(record.id)
            : undefined;
          return {
            instance: withLifecycle({
              record,
              ...handleAuth,
              ...(knownRunnerUrl ? { runnerUrl: knownRunnerUrl } : {}),
            }),
            instanceId: record.id,
          };
        });
      },

      destroy: async (config: MiosaConfig, requestedId: string) => {
        const auth = resolveAuth(config);

        // A lazy sandbox that was never used does not exist, so there is
        // nothing to destroy and no request to send. One whose create ran,
        // or is running, is destroyed by its real id.
        let sandboxId = requestedId;
        const lazyKey = lazyHandleKey(auth.apiKey, requestedId);
        const lazy = lazyHandles.get(lazyKey)?.lazy;
        if (lazy) {
          // Cancelled first, in the same synchronous step as the check below:
          // from here no call can start a create, including a call that was
          // waiting on a create the runner refused and would now start its
          // own. Whatever create is already running is the last one.
          lazy.create.cancel();
          if (!lazy.create.started) {
            lazyHandles.delete(lazyKey);
            return;
          }
          const created = await lazy.create.settled();
          // The create failed or was refused: nothing exists to destroy.
          if (!created) {
            lazyHandles.delete(lazyKey);
            return;
          }
          sandboxId = created.record.id;
        }
        const known = sandboxTransport.get(sandboxId);

        const destroyOnAccountApi = () =>
          miosaRequest<unknown>(auth, "DELETE", `/sandboxes/${sandboxId}`);
        const destroyOnRegionalEndpoint = async (): Promise<void> => {
          await (
            await getRunnerClient(regionalAuth(config, auth))
          ).destroySandbox(sandboxId);
        };
        // Resolves true only when the endpoint answered 404, meaning it never
        // had this sandbox - which says nothing about the other endpoint.
        // SANDBOX_BUSY uses fast exponential backoff (50 -> 100 -> 250 -> 500ms)
        // while a lifecycle op drains; HTTP 429 (rate_limited / runtime_busy)
        // honors Retry-After up to the remaining budget and otherwise uses a
        // gentler backoff (500 -> 1000 -> 2000ms) so burst teardowns drain
        // cleanly. The busy window is sandbox-scoped, not endpoint-scoped, so
        // the budget is wall-clock across whichever endpoints get tried.
        const busyDeadline = Date.now() + DESTROY_BUSY_BUDGET_MS;
        let busyAttempt = 0;
        let rateLimitAttempt = 0;
        const missing = async (run: () => Promise<unknown>): Promise<boolean> => {
          for (;;) {
            try {
              await run();
              return false;
            } catch (error) {
              if (
                isNotFoundError(error) ||
                (known !== "regional" && isRunnerNotOwnedError(error))
              ) {
                return true;
              }
              const remaining = busyDeadline - Date.now();
              if (!isRetryableDestroyError(error) || remaining <= 0) {
                throw error;
              }
              const rateLimited = isRateLimitedDestroyError(error);
              const baseDelay = rateLimited
                ? DESTROY_RATE_LIMIT_RETRY_SCHEDULE_MS[
                    Math.min(
                      rateLimitAttempt,
                      DESTROY_RATE_LIMIT_RETRY_SCHEDULE_MS.length - 1,
                    )
                  ]!
                : DESTROY_BUSY_RETRY_SCHEDULE_MS[
                    Math.min(
                      busyAttempt,
                      DESTROY_BUSY_RETRY_SCHEDULE_MS.length - 1,
                    )
                  ]!;
              if (rateLimited) rateLimitAttempt += 1;
              else busyAttempt += 1;
              const retryAfter = retryAfterMsFromError(error);
              const delayMs =
                retryAfter !== undefined && retryAfter > 0
                  ? retryAfter
                  : baseDelay;
              await new Promise((resolve) =>
                setTimeout(resolve, Math.min(delayMs, remaining)),
              );
            }
          }
        };

        // Address only the endpoint recorded at create time - a regional
        // sandbox stays on the regional endpoint even if runnerMode has been
        // turned off since, because the account API cannot delete it. An id
        // this process never created - one made in another process, or before
        // a restart - has no entry, so a 404 from either endpoint is not
        // conclusive on its own and both are tried; the account API goes
        // first because it is the registry.
        //
        // That holds with runnerMode off too: opting out stops new sandboxes
        // being created regionally, it does not make an older regional
        // sandbox disappear from the account API's 404. The one exception is a
        // custom control plane, whose key the public regional endpoint has no
        // business seeing.
        if (known === "regional") {
          await missing(destroyOnRegionalEndpoint);
        } else if (known === "account") {
          await missing(destroyOnAccountApi);
        } else if (await missing(destroyOnAccountApi)) {
          if (auth.runner !== undefined || auth.baseUrl === DEFAULT_BASE_URL) {
            await missing(destroyOnRegionalEndpoint);
          }
        }

        // Reaching here means the sandbox was deleted or is confirmed absent,
        // so its entry can go. A transient failure throws above and keeps it:
        // clearing it then would send the retry to the other endpoint, where
        // a 404 reads as "already destroyed" while the sandbox still runs.
        sandboxTransport.delete(sandboxId);
        sandboxRunnerUrl.delete(sandboxId);
        clearRunnerReady(sandboxId);
        lazyHandles.delete(lazyKey);
        clearSandboxAttachmentIndex(auth.apiKey, sandboxId);
      },

      runCommand: execInSandbox,

      getInfo: async (sandbox: MiosaSandbox): Promise<InstanceInfo> => {
        await ensureCreated(sandbox);
        // The handle's record is a snapshot from create/getById and goes stale
        // as soon as the sandbox stops or fails. Refetch so callers polling
        // status see live state, and refresh the handle for later reads. This
        // also repairs fields the compact create response may have omitted.
        let record = sandbox.record;
        let missing = false;
        if (sandbox.runner && sandboxTransport.get(record.id) === "regional") {
          try {
            const client = await getRunnerClient(sandbox);
            const runnerRecord = await client.get(record.id);
            if (isRunnerRecordReady(runnerRecord.state)) {
              markRunnerReady(record.id);
            } else {
              clearRunnerReady(record.id);
            }
            record = {
              ...record,
              state:
                runnerRecord.state === "ready" ? "running" : runnerRecord.state,
            };
            sandbox.record = record;
          } catch (error) {
            if (!isRunnerNotOwnedError(error)) throw error;
            clearRunnerReady(record.id);
            missing = true;
          }
        } else {
          try {
            const payload = await miosaRequest<unknown>(
              { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl },
              "GET",
              `/sandboxes/${record.id}`,
            );
            record = unwrapSandbox(payload);
            sandbox.record = record;
          } catch (error) {
            if (!(error instanceof MiosaApiError && error.status === 404))
              throw error;
            if (
              sandbox.runner &&
              sandboxTransport.get(record.id) !== "account"
            ) {
              try {
                const client = await getRunnerClient(sandbox);
                const runnerRecord = await client.get(record.id);
                sandboxTransport.set(record.id, "regional");
                if (isRunnerRecordReady(runnerRecord.state)) {
                  markRunnerReady(record.id);
                } else {
                  clearRunnerReady(record.id);
                }
                record = {
                  ...record,
                  state:
                    runnerRecord.state === "ready"
                      ? "running"
                      : runnerRecord.state,
                };
                sandbox.record = record;
              } catch (runnerError) {
                if (!isRunnerNotOwnedError(runnerError)) throw runnerError;
                clearRunnerReady(record.id);
                missing = true;
              }
            } else {
              // Already destroyed: report it as stopped rather than echoing the
              // last known running state back to the caller.
              missing = true;
            }
          }
        }

        return {
          id: record.id,
          provider: "miosa",
          status: missing ? "stopped" : toStatus(record.state),
          createdAt: toCreatedAt(record.created_at),
          // always_on sandboxes have no timeout: 0 means unbounded.
          timeout: record.always_on === true ? 0 : toMs(record.timeout_sec),
          metadata: {
            slug: record.slug,
            templateId: record.template_id,
            previewUrl: record.preview_url,
            previewDomain: record.preview_domain,
            ...(record.metadata ?? {}),
          },
        };
      },

      getUrl: async (
        sandbox: MiosaSandbox,
        options: { port: number; protocol?: string },
      ): Promise<string> => {
        await ensureCreated(sandbox);
        // POST /sandboxes/:id/expose provisions a per-port preview URL on the
        // tenant's (white-label aware) preview domain. Never build the domain
        // client-side because the server resolves it per tenant.
        const response = await miosaRequest<{ url: string }>(
          sandbox,
          "POST",
          `/sandboxes/${sandbox.record.id}/expose`,
          { port: options.port },
        );
        if (!response.url) {
          throw new Error(
            `MIOSA expose returned no URL for port ${options.port} on sandbox ${sandbox.record.id}`,
          );
        }
        if (options.protocol) {
          return response.url.replace(
            /^[a-z+]+:\/\//,
            `${options.protocol}://`,
          );
        }
        return response.url;
      },

      getInstance: (sandbox: MiosaSandbox): MiosaSandbox => sandbox,

      pause: async (sandbox: MiosaSandbox): Promise<void> => {
        await ensureCreated(sandbox);
        await lifecycleVerb(sandbox, "pause");
      },

      resume: async (sandbox: MiosaSandbox): Promise<void> => {
        await ensureCreated(sandbox);
        await lifecycleVerb(sandbox, "resume");
      },

      // Live-verified on both SOMA runner and Firecracker: memory, running
      // processes, `/tmp`, and rootfs files survive pause/resume.
      pauseCapabilities: miosaPauseCapabilities,

      attachVolume: async (sandbox, volume, mountPath) => {
        // Volume calls always go to the account API, never the regional
        // endpoint. A lazy handle has to exist before a volume can attach.
        await ensureCreated(sandbox);
        const auth = { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl };
        await attachSandboxVolume(auth, sandbox.record.id, volume, mountPath);
      },
      detachVolume: async (sandbox, volume, mountPath) => {
        // Volume calls always go to the account API, never the regional
        // endpoint. A lazy handle has to exist before a volume can detach.
        await ensureCreated(sandbox);
        const auth = { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl };
        await detachSandboxVolume(auth, sandbox.record.id, volume, mountPath);
      },

      filesystem: {
        // Streaming download: GET /sandboxes/:id/fs/download?path=... avoids JSON
        // string-escaping overhead and handles >1 MiB payloads directly.
        // On a regional sandbox, small reads use the warm pooled RunnerClient
        // envelope while large reads (paths uploaded via streaming /fs/upload or
        // files that exceed the 4 MiB envelope limit) stream directly from the
        // owning runner host's GET /api/v1/sandboxes/:id/fs/download.
        readFile: async (
          sandbox: MiosaSandbox,
          path: string,
        ): Promise<string> => {
          await ensureCreated(sandbox);
          return miosaFs(
            sandbox,
            async (client) => {
              const directTarget = resolveRunnerFsTarget(sandbox, client);
              const preferStreaming =
                sandbox.streamedPaths?.has(path) === true ||
                directTarget !== undefined;
              if (preferStreaming) {
                const downloaded = await downloadFromRunner(
                  sandbox,
                  client,
                  path,
                );
                if (downloaded !== undefined) return downloaded;
              }
              let r: Awaited<ReturnType<typeof client.filesystem.read>>;
              try {
                r = await client.filesystem.read(sandbox.record.id, path);
              } catch (error) {
                const status =
                  typeof error === "object" && error !== null
                    ? (error as { status?: unknown }).status
                    : undefined;
                if (!preferStreaming && status === 413) {
                  const downloaded = await downloadFromRunner(
                    sandbox,
                    client,
                    path,
                  );
                  if (downloaded !== undefined) return downloaded;
                }
                throw error;
              }
              if (!preferStreaming && r.refusal === "too_large") {
                const downloaded = await downloadFromRunner(
                  sandbox,
                  client,
                  path,
                );
                if (downloaded !== undefined) return downloaded;
              }
              runnerFsCheck("read", path, r);
              return new TextDecoder().decode(
                client.filesystem.decode(r.content!),
              );
            },
            async () => {
              const downloadPath = `/sandboxes/${sandbox.record.id}/fs/download?path=${encodeURIComponent(path)}`;
              const downloadUrl = `${sandbox.baseUrl}${downloadPath}`;
              const headers = { authorization: `Bearer ${sandbox.apiKey}` };
              const consumeDownloadResponse = async (
                response: MiosaHttpResponse,
              ): Promise<string> => {
                const redirectLocation =
                  response.location ??
                  (
                    response as unknown as { headers?: Headers }
                  ).headers?.get?.("location") ??
                  undefined;
                if (response.status === 307 && redirectLocation) {
                  const redirectUrl = new URL(
                    redirectLocation,
                    downloadUrl,
                  ).toString();
                  const redirected = await fetch(redirectUrl, {
                    method: "GET",
                  });
                  if (!redirected.ok) {
                    const text = await redirected.text().catch(() => "");
                    throw buildMiosaApiError(
                      "GET",
                      downloadPath,
                      redirected.status,
                      text,
                    );
                  }
                  return redirected.text();
                }
                if (!response.ok) {
                  const text = await response.text().catch(() => "");
                  const apiError = buildMiosaApiError(
                    "GET",
                    downloadPath,
                    response.status,
                    text,
                  );
                  if (
                    (response.status === 404 || response.status === 405) &&
                    !isMissingFileError(apiError)
                  ) {
                    // Fall back to legacy JSON GET /fs/read on older control planes
                    // that do not route /fs/download (and preserve 404 semantics for
                    // booting sandboxes).
                    const fallback = await miosaRequest<{ content: string }>(
                      sandbox,
                      "GET",
                      `/sandboxes/${sandbox.record.id}/fs/read?path=${encodeURIComponent(path)}`,
                    );
                    return fallback.content;
                  }
                  throw apiError;
                }
                return response.text();
              };

              try {
                const response = await sendMiosaRequest(
                  downloadUrl,
                  "GET",
                  headers,
                );
                return await consumeDownloadResponse(response);
              } catch (error) {
                if (!isHttp2TransportError(error)) throw error;
                // Large streaming downloads over pooled HTTP/2 sessions can be
                // reset by edge proxies (ERR_HTTP2_STREAM_ERROR /
                // NGHTTP2_INTERNAL_ERROR). Retry the idempotent GET over
                // HTTP/1.1 fetch with manual redirect handling so 307
                // host-transfer URLs still work without leaking Bearer auth.
                const fallbackResponse = await fetch(downloadUrl, {
                  method: "GET",
                  headers,
                  redirect: "manual",
                });
                return await consumeDownloadResponse(fallbackResponse);
              }
            },
          );
        },

        // Small writes (<=1 MiB) stay on pooled HTTP/2 or RunnerClient;
        // large writes (>1 MiB) stream raw bytes via multipart POST /fs/upload
        // directly to the owning runner host or account API (up to 500 MiB).
        writeFile: async (
          sandbox: MiosaSandbox,
          path: string,
          content: string,
        ): Promise<void> => {
          await ensureCreated(sandbox);
          const byteLength = Buffer.byteLength(content, "utf8");
          await miosaFs(
            sandbox,
            async (client) => {
              const directTarget = resolveRunnerFsTarget(sandbox, client);
              if (
                directTarget &&
                !runnerRawUploadUnsupported.has(directTarget.origin.origin)
              ) {
                try {
                  const direct = await uploadRunnerRawWithZstd({
                    origin: directTarget.origin,
                    regionHostname: directTarget.regionHostname,
                    apiKey: sandbox.apiKey,
                    sandboxId: sandbox.record.id,
                    path,
                    content,
                    onRedirectOrigin: (newOrigin) => {
                      sandbox.runnerUrl = newOrigin;
                      sandboxRunnerUrl.set(sandbox.record.id, newOrigin);
                    },
                  });
                  if (direct.route === "raw") {
                    rememberStreamedPath(sandbox, path);
                    return;
                  }
                } catch (error) {
                  if (!isHttp2TransportError(error)) throw error;
                }
              }
              if (byteLength > STREAMING_THRESHOLD_BYTES) {
                const filename = path.split("/").pop() || "upload.bin";
                try {
                  await client.filesystem.upload(
                    sandbox.record.id,
                    path,
                    content,
                    { filename, contentLength: byteLength },
                  );
                  rememberStreamedPath(sandbox, path);
                  return;
                } catch (error) {
                  const status =
                    typeof error === "object" && error !== null
                      ? (error as { status?: unknown }).status
                      : undefined;
                  if (
                    status !== 404 &&
                    status !== 405 &&
                    !isRunnerRouteUnsupportedError(error)
                  ) {
                    throw error;
                  }
                }
              }
              sandbox.streamedPaths?.delete(path);
              const r = await client.filesystem.write(
                sandbox.record.id,
                path,
                content,
              );
              runnerFsCheck("write", path, r);
            },
            async () => {
              if (byteLength > STREAMING_THRESHOLD_BYTES) {
                const uploadPath = `/sandboxes/${sandbox.record.id}/fs/upload`;
                const form = new FormData();
                const filename = path.split("/").pop() || "upload.bin";
                form.append("path", path);
                form.append("file", new Blob([content]), filename);
                const response = await fetch(
                  `${sandbox.baseUrl}${uploadPath}`,
                  {
                    method: "POST",
                    headers: { authorization: `Bearer ${sandbox.apiKey}` },
                    body: form,
                  },
                );
                if (response.ok) return;
                if (response.status !== 404 && response.status !== 405) {
                  const text = await response.text().catch(() => "");
                  const apiError = buildMiosaApiError(
                    "POST",
                    uploadPath,
                    response.status,
                    text,
                  );
                  if (isHostTransferRequiredError(apiError)) {
                    await uploadViaAccountHostTransfer(sandbox, path, content);
                    return;
                  }
                  throw apiError;
                }
                // Fall back to legacy JSON POST /fs/write on older control planes
                // without /fs/upload.
              }
              try {
                await miosaRequest<unknown>(
                  sandbox,
                  "POST",
                  `/sandboxes/${sandbox.record.id}/fs/write`,
                  {
                    path,
                    content,
                  },
                );
              } catch (error) {
                if (isHostTransferRequiredError(error)) {
                  await uploadViaAccountHostTransfer(sandbox, path, content);
                  return;
                }
                throw error;
              }
            },
          );
        },

        // Native: POST /sandboxes/:id/fs/mkdir  { path, recursive }
        mkdir: async (sandbox: MiosaSandbox, path: string): Promise<void> => {
          await ensureCreated(sandbox);
          await miosaFs(
            sandbox,
            async (client) => {
              const r = await client.filesystem.mkdir(sandbox.record.id, path);
              runnerFsCheck("mkdir", path, r);
            },
            async () => {
              await miosaRequest<unknown>(
                sandbox,
                "POST",
                `/sandboxes/${sandbox.record.id}/fs/mkdir`,
                {
                  path,
                  recursive: true,
                },
              );
            },
          );
        },

        // Native: GET /sandboxes/:id/fs?path=…  → { files: [{name, type, size_bytes, modified_at}] }
        readdir: async (
          sandbox: MiosaSandbox,
          path: string,
        ): Promise<FileEntry[]> => {
          await ensureCreated(sandbox);
          return miosaFs(
            sandbox,
            async (client) => {
              const r = await client.filesystem.list(sandbox.record.id, path);
              runnerFsCheck("list", path, r);
              return (r.entries ?? []).map((entry) => ({
                name: new TextDecoder().decode(
                  client.filesystem.decode(entry.name),
                ),
                type:
                  entry.kind === "directory"
                    ? ("directory" as const)
                    : ("file" as const),
                // The runner's list entry carries name+kind only — no
                // size/mtime — so those surface as zero like a short stat.
                size: 0,
                modified: new Date(0),
              }));
            },
            async () => {
              const response = await miosaRequest<{ files: MiosaFileListEntry[] }>(
                sandbox,
                "GET",
                `/sandboxes/${sandbox.record.id}/fs?path=${encodeURIComponent(path)}`,
              );
              return (response.files ?? []).map((entry) => ({
                name: entry.name,
                type:
                  entry.type === "directory"
                    ? ("directory" as const)
                    : ("file" as const),
                size: entry.size_bytes ?? 0,
                modified: entry.modified_at
                  ? new Date(entry.modified_at)
                  : new Date(0),
              }));
            },
          );
        },

        // On regional sandboxes, use native client.filesystem.exists() directly
        // instead of spawning a shell. Account-API sandboxes compose from exec
        // `test -e` (fs/stat 404s on miss, while 502/agent errors are ambiguous).
        exists: async (
          sandbox: MiosaSandbox,
          path: string,
          runCommand: (
            sandbox: MiosaSandbox,
            command: string,
            options?: RunCommandOptions,
          ) => Promise<CommandResult>,
        ): Promise<boolean> => {
          const runShellExists = async (): Promise<boolean> => {
            const result = await runCommand(
              sandbox,
              `test -e "${escapeShellArg(path)}"`,
            );
            return result.exitCode === 0;
          };
          if (!sandbox.runner) {
            return runShellExists();
          }
          await ensureCreated(sandbox);
          if (!sandbox.runner) {
            return runShellExists();
          }
          return miosaFs(
            sandbox,
            async (client) => {
              try {
                const r = await client.filesystem.exists(sandbox.record.id, path);
                if (r.refusal === "not_found") return false;
                runnerFsCheck("exists", path, r);
                return r.exists === true;
              } catch (error) {
                if (isRunnerRouteUnsupportedError(error)) {
                  return runShellExists();
                }
                throw error;
              }
            },
            async () => {
              const response = await miosaRequest<{ data: MiosaExecResult }>(
                { apiKey: sandbox.apiKey, baseUrl: sandbox.baseUrl },
                "POST",
                `/sandboxes/${sandbox.record.id}/exec`,
                {
                  command: `test -e "${escapeShellArg(path)}"`,
                  wait: true,
                  wait_timeout_ms: Math.min(
                    toMs(sandbox.record.timeout_sec),
                    120_000,
                  ),
                },
              );
              return (response.data?.exit_code ?? 0) === 0;
            },
          );
        },

        // Native: DELETE /sandboxes/:id/fs?path=... (recursive on the server side)
        remove: async (sandbox: MiosaSandbox, path: string): Promise<void> => {
          await ensureCreated(sandbox);
          await miosaFs(
            sandbox,
            async (client) => {
              const r = await client.filesystem.remove(
                sandbox.record.id,
                path,
                true,
              );
              runnerFsCheck("remove", path, r);
              sandbox.streamedPaths?.delete(path);
            },
            async () => {
              await miosaRequest<unknown>(
                sandbox,
                "DELETE",
                `/sandboxes/${sandbox.record.id}/fs?path=${encodeURIComponent(path)}`,
              );
            },
          );
        },
      },
    },

    // Regional runner sandboxes use native SOMA checkpoints
    // (`POST /sandboxes/:id/checkpoints`, forked via `POST /sandboxes/:id/fork`,
    // deleted via `DELETE /checkpoints/:id`) encoded as stateless
    // `rcp:<tag>:<srcId>:<ckptId>` IDs so any fresh provider instance can fork
    // or delete them directly on the owning host. Account-API sandboxes
    // (explicit `runnerMode: false`, Firecracker, volumes, etc.) continue to
    // use `POST /sandboxes/:id/snapshots` and `DELETE /snapshots/:id`.
    snapshot: {
      capabilities: miosaSnapshotCapabilities,
      create: async (
        config: MiosaConfig,
        sandboxId: string,
        options?: CreateSnapshotOptions,
      ): Promise<MiosaSnapshotRecord> => {
        const auth = resolveAuth(config);
        sandboxId = await resolveSandboxId(auth.apiKey, sandboxId);
        const known = sandboxTransport.get(sandboxId);

        const createOnAccountApi = async (): Promise<MiosaSnapshotRecord> => {
          const body: Record<string, unknown> = {};
          if (options?.name !== undefined) body.comment = options.name;
          let response: { data?: MiosaSnapshotRecord } & MiosaSnapshotRecord;
          try {
            response = await miosaRequest<
              { data?: MiosaSnapshotRecord } & MiosaSnapshotRecord
            >(
              { apiKey: auth.apiKey, baseUrl: auth.baseUrl },
              "POST",
              `/sandboxes/${sandboxId}/snapshots`,
              body,
            );
          } catch (error) {
            if (isNotFoundError(error)) {
              throw snapshotNotFoundError(error, sandboxId);
            }
            throw error;
          }
          const record = response.data ?? response;
          if (record?.id) {
            snapshotSandboxIndex.set(
              snapshotIndexKey(auth, record.id),
              sandboxId,
            );
          }
          return record?.id
            ? waitForSnapshotReady(auth, sandboxId, record)
            : record;
        };

        const formatRunnerCheckpoint = (
          checkpointId: string,
          client?: MiosaRunnerClient,
        ): MiosaSnapshotRecord => {
          const tag = resolveRunnerTag(sandboxId, client);
          const id = encodeRunnerSnapshotId(tag, sandboxId, checkpointId);
          return {
            id,
            sandbox_id: sandboxId,
            status: "ready",
            comment: options?.name ?? null,
            created_at: new Date().toISOString(),
            checkpoint_id: checkpointId,
            runner_tag: tag,
          };
        };

        const checkpointOnRunner = async (
          rAuth: MiosaAuth,
          waitReady: boolean,
        ): Promise<MiosaSnapshotRecord> => {
          const client = await getRunnerClient(rAuth);
          if (waitReady) {
            await waitForRunnerReady(client, sandboxId, RUNNER_READY_WAIT_MS);
          }
          // Omit `comment`: the SOMA runner checkpoint endpoint only accepts
          // `{ operation_id?, flush_timeout_ms? }`.
          let usedClient = client;
          const checkpoint = await client.checkpoint(sandboxId).catch(
            (error: unknown) => {
              if (!isUnplacedRunnerMisdirect(error, sandboxId)) throw error;
              return viaRunnerHost(rAuth, (hostClient, signal) => {
                usedClient = hostClient;
                return hostClient.checkpoint(sandboxId, { signal });
              });
            },
          );
          if (!checkpoint?.checkpoint_id) {
            throw new Error(
              `MIOSA runner checkpoint for sandbox ${sandboxId} returned no checkpoint_id`,
            );
          }
          markRunnerReady(sandboxId);
          return formatRunnerCheckpoint(checkpoint.checkpoint_id, usedClient);
        };

        const canUseRegional =
          auth.runner !== undefined || usesDefaultAccountApi(config);
        if (known === "regional" && canUseRegional) {
          const rAuth = regionalAuth(config, auth);
          try {
            return await checkpointOnRunner(rAuth, true);
          } catch (error) {
            if (isRunnerRouteUnsupportedError(error)) {
              throw regionalSnapshotError(sandboxId);
            }
            throw error;
          }
        }

        if (
          known === undefined &&
          auth.runner !== undefined &&
          !isPlaceholderId(sandboxId)
        ) {
          const client = await getRunnerClient(auth);
          try {
            const checkpoint = await client.checkpoint(sandboxId);
            if (!checkpoint?.checkpoint_id) {
              throw new Error(
                `MIOSA runner checkpoint for sandbox ${sandboxId} returned no checkpoint_id`,
              );
            }
            sandboxTransport.set(sandboxId, "regional");
            markRunnerReady(sandboxId);
            return formatRunnerCheckpoint(checkpoint.checkpoint_id, client);
          } catch (runnerError) {
            const fallbackToAccount =
              isRunnerNotOwnedError(runnerError) ||
              isRunnerMisdirect(runnerError) ||
              isRunnerRouteUnsupportedError(runnerError);
            if (!fallbackToAccount) throw runnerError;
            try {
              const record = await createOnAccountApi();
              sandboxTransport.set(sandboxId, "account");
              return record;
            } catch (accountError) {
              if (
                isNotFoundError(accountError) &&
                isUnplacedRunnerMisdirect(runnerError, sandboxId)
              ) {
                let usedClient = client;
                const checkpoint = await viaRunnerHost(
                  auth,
                  (hostClient, signal) => {
                    usedClient = hostClient;
                    return hostClient.checkpoint(sandboxId, { signal });
                  },
                );
                if (!checkpoint?.checkpoint_id) {
                  throw new Error(
                    `MIOSA runner checkpoint for sandbox ${sandboxId} returned no checkpoint_id`,
                  );
                }
                sandboxTransport.set(sandboxId, "regional");
                markRunnerReady(sandboxId);
                return formatRunnerCheckpoint(
                  checkpoint.checkpoint_id,
                  usedClient,
                );
              }
              throw accountError;
            }
          }
        }

        return createOnAccountApi();
      },

      list: async (
        config: MiosaConfig,
        options?: { sandboxId?: string },
      ): Promise<MiosaSnapshotRecord[]> => {
        const auth = resolveAuth(config);
        if (!options?.sandboxId) {
          throw new Error(
            "MIOSA snapshots are scoped per sandbox: pass { sandboxId } to list().",
          );
        }
        const ownerId = await resolveSandboxId(auth.apiKey, options.sandboxId);
        if (sandboxTransport.get(ownerId) === "regional")
          throw regionalSnapshotError(ownerId);
        let response: { data: MiosaSnapshotRecord[] };
        try {
          response = await miosaRequest<{ data: MiosaSnapshotRecord[] }>(
            auth,
            "GET",
            `/sandboxes/${ownerId}/snapshots`,
          );
        } catch (error) {
          if (isNotFoundError(error)) throw snapshotNotFoundError(error, ownerId);
          throw error;
        }
        const records = response.data ?? [];
        for (const record of records) {
          // The listing is already scoped to this sandbox, so that is the
          // owner even when the record itself omits sandbox_id. Recording it
          // unconditionally is what lets a later delete() skip the scan.
          const owner = record?.sandbox_id ?? ownerId;
          if (record?.id && owner)
            snapshotSandboxIndex.set(snapshotIndexKey(auth, record.id), owner);
        }
        return records;
      },

      delete: async (
        config: MiosaConfig,
        snapshotId: string,
      ): Promise<void> => {
        const validSnapshotId = validateSnapshotId(snapshotId);
        const encodedSnapshotId = encodeURIComponent(validSnapshotId);
        const auth = resolveAuth(config);
        const indexKey = snapshotIndexKey(auth, validSnapshotId);

        // Gate stateless runner checkpoint deletion on the same custom-baseUrl /
        // runnerMode check so a custom control plane's API key is never sent
        // to MIOSA's public regional runner.
        const parsedRunnerSnapshot =
          auth.runner !== undefined
            ? parseRunnerSnapshotId(validSnapshotId)
            : undefined;
        if (parsedRunnerSnapshot) {
          const client = await getRunnerClient(auth);
          try {
            await client
              .deleteCheckpoint(parsedRunnerSnapshot.checkpointId, {
                sandboxId: parsedRunnerSnapshot.sandboxId,
                tag: parsedRunnerSnapshot.tag,
              })
              .catch((error: unknown) => {
                if (!isRunnerMisdirect(error)) {
                  throw error;
                }
                return viaRunnerHost(auth, (hostClient, signal) =>
                  hostClient.deleteCheckpoint(
                    parsedRunnerSnapshot.checkpointId,
                    {
                      sandboxId: parsedRunnerSnapshot.sandboxId,
                      tag: parsedRunnerSnapshot.tag,
                      signal,
                    },
                  ),
                );
              });
          } catch (error) {
            if (!isNotFoundError(error) || isRunnerRouteUnsupportedError(error)) {
              throw error;
            }
          }
          snapshotSandboxIndex.delete(indexKey);
          return;
        }
        // Prefer the account-wide DELETE /snapshots/:id route (works even after
        // the source sandbox has been destroyed, and discards SOMA checkpoints).
        try {
          await miosaRequest(auth, "DELETE", `/snapshots/${encodedSnapshotId}`);
          snapshotSandboxIndex.delete(indexKey);
          return;
        } catch (error) {
          // A 404 is ambiguous (route missing on older control planes vs. snapshot
          // already gone); fall through on 404/405/501 so the legacy sandbox-scoped
          // path can resolve and delete it (or return idempotent success if absent).
          if (
            !(
              error instanceof MiosaApiError &&
              (error.status === 404 ||
                error.status === 405 ||
                error.status === 501)
            )
          ) {
            throw error;
          }
        }
        let sandboxId = snapshotSandboxIndex.get(indexKey);
        let scanCapped = false;
        if (!sandboxId) {
          // Snapshot minted outside this process: resolve the owning sandbox
          // by scanning the caller's sandboxes. The scan is sequential and
          // hard-capped at SNAPSHOT_SCAN_LIMIT sandboxes so a delete() with
          // an unknown id can never amplify into an unbounded request storm.
          const listing = await miosaRequest<{
            data?: Array<{ id: string }>;
          }>(auth, "GET", "/sandboxes");
          const all = listing.data ?? [];
          const candidates = all.slice(0, SNAPSHOT_SCAN_LIMIT);
          scanCapped = all.length > candidates.length;
          for (const candidate of candidates) {
            try {
              const snaps = await miosaRequest<{
                data?: MiosaSnapshotRecord[];
              }>(auth, "GET", `/sandboxes/${candidate.id}/snapshots`);
              if ((snaps.data ?? []).some((snap) => snap.id === snapshotId)) {
                sandboxId = candidate.id;
                break;
              }
            } catch (error) {
              if (error instanceof MiosaApiError && error.status === 404)
                continue;
              throw error;
            }
          }
        }
        if (!sandboxId) {
          if (scanCapped) {
            // The scan stopped at SNAPSHOT_SCAN_LIMIT before examining every
            // sandbox, so "not found" here does not mean "does not exist".
            // Reporting success would leave a live snapshot billing silently.
            throw new MiosaApiError(
              `MIOSA could not resolve the sandbox owning snapshot ${snapshotId} ` +
                `within the first ${SNAPSHOT_SCAN_LIMIT} sandboxes. Delete it via ` +
                `the owning sandbox (DELETE /sandboxes/:id/snapshots/${snapshotId}), ` +
                `or call snapshot.list({ sandboxId }) first so the provider learns ` +
                `the mapping.`,
              409,
              "SNAPSHOT_OWNER_UNRESOLVED",
            );
          }
          // Every sandbox was examined and none owns it: genuinely gone.
          // Deletion is idempotent, so report success.
          return;
        }
        try {
          await miosaRequest(
            auth,
            "DELETE",
            `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots/${encodedSnapshotId}`,
          );
          snapshotSandboxIndex.delete(indexKey);
        } catch (error) {
          if (error instanceof MiosaApiError && error.status === 404) {
            // Already gone server-side: the mapping is stale, drop it.
            snapshotSandboxIndex.delete(indexKey);
            return;
          }
          // Transient failure: keep the mapping so a retry can use the
          // shortcut instead of re-running the fallback scan.
          throw error;
        }
      },
    },

    volume: {
      create: async (
        config: MiosaConfig,
        options: CreateVolumeOptions,
      ): Promise<MiosaVolume> => {
        const auth = resolveAuth(config);
        const accountCreds = { apiKey: auth.apiKey, baseUrl: auth.baseUrl };
        const body: Record<string, unknown> = {
          name: options.name,
          backend: "local",
          // MIOSA 422s on a missing size_bytes; floor at 1 GiB when omitted.
          size_bytes: options.sizeBytes ?? DEFAULT_VOLUME_SIZE_BYTES,
        };
        if (options.metadata !== undefined) body.metadata = options.metadata;
        const created = await miosaRequest<unknown>(
          accountCreds,
          "POST",
          "/volumes",
          body,
        );
        const record = unwrapVolumeRecord(created);
        if (!record) {
          throw new Error("MIOSA create volume returned an empty response");
        }
        return toMiosaVolume(record, options.name);
      },

      get: async (
        config: MiosaConfig,
        volumeIdOrName: string,
      ): Promise<MiosaVolume | null> => {
        const auth = resolveAuth(config);
        const accountCreds = { apiKey: auth.apiKey, baseUrl: auth.baseUrl };
        if (UUID_PATTERN.test(volumeIdOrName)) {
          try {
            const response = await miosaRequest<unknown>(
              accountCreds,
              "GET",
              `/volumes/${encodeURIComponent(volumeIdOrName)}`,
            );
            const record = unwrapVolumeRecord(response);
            return record ? toMiosaVolume(record) : null;
          } catch (error) {
            if (error instanceof MiosaApiError && error.status === 404) {
              return null;
            }
            throw error;
          }
        }
        const volumes = await listAccountVolumes(accountCreds);
        return (
          volumes.find(
            (candidate) =>
              candidate.id === volumeIdOrName ||
              candidate.name === volumeIdOrName,
          ) ?? null
        );
      },

      list: async (
        config: MiosaConfig,
        options?: ListVolumesOptions,
      ): Promise<MiosaVolume[]> => {
        const auth = resolveAuth(config);
        if (options?.limit !== undefined && options.limit <= 0) return [];
        const volumes = await listAccountVolumes({
          apiKey: auth.apiKey,
          baseUrl: auth.baseUrl,
        });
        return options?.limit !== undefined
          ? volumes.slice(0, options.limit)
          : volumes;
      },

      delete: async (
        config: MiosaConfig,
        volumeIdOrName: string,
      ): Promise<void> => {
        const auth = resolveAuth(config);
        const accountCreds = { apiKey: auth.apiKey, baseUrl: auth.baseUrl };
        let volumeId: string;
        try {
          volumeId = await resolveMiosaVolumeId(accountCreds, volumeIdOrName);
        } catch (error) {
          if (error instanceof MiosaApiError && error.status === 404) return;
          throw error;
        }
        await withVolumeSettle(async () => {
          try {
            await miosaRequest<unknown>(
              accountCreds,
              "DELETE",
              `/volumes/${encodeURIComponent(volumeId)}`,
            );
          } catch (error) {
            if (error instanceof MiosaApiError && error.status === 404) return;
            throw error;
          }
        });
      },
    },
  },
});

export type MiosaProviderInstance = ProviderInstance<MiosaSandbox> & {
  listVolumes(): Promise<MiosaVolumeAttachmentRecord[]>;
};

export type MiosaInstanceManager = Omit<
  ProviderInstanceManager<MiosaSandbox>,
  "create" | "getById" | "list"
> & {
  create(options?: CreateInstanceOptions): Promise<MiosaProviderInstance>;
  getById(instanceId: string): Promise<MiosaProviderInstance | null>;
  list(): Promise<MiosaProviderInstance[]>;
};

export type MiosaProvider = Omit<
  ReturnType<typeof createMiosaProvider>,
  "instances" | "sandbox" | "volume"
> & {
  readonly instances: MiosaInstanceManager;
  readonly sandbox: MiosaInstanceManager;
  readonly volume: ProviderVolumeManager<MiosaVolume>;
};

function withSandboxVolumeMethods(
  instance: ProviderInstance<MiosaSandbox>,
): MiosaProviderInstance {
  const native = instance.getInstance();
  Object.defineProperty(instance, "listVolumes", {
    value: async (): Promise<MiosaVolumeAttachmentRecord[]> => {
      await ensureCreated(native);
      return listSandboxVolumes(
        { apiKey: native.apiKey, baseUrl: native.baseUrl },
        native.record.id,
      );
    },
    enumerable: false,
    configurable: true,
  });
  return instance as MiosaProviderInstance;
}

export function miosa(
  config: Parameters<typeof createMiosaProvider>[0],
): MiosaProvider {
  preconnectMiosa(config);
  const provider = createMiosaProvider(config);
  const origCreate = provider.instances.create.bind(provider.instances);
  const origGetById = provider.instances.getById.bind(provider.instances);
  const origList = provider.instances.list.bind(provider.instances);
  provider.instances.create = async (options?: CreateInstanceOptions) =>
    withSandboxVolumeMethods(await origCreate(options));
  provider.instances.getById = async (instanceId: string) => {
    const found = await origGetById(instanceId);
    return found ? withSandboxVolumeMethods(found) : null;
  };
  provider.instances.list = async () =>
    (await origList()).map(withSandboxVolumeMethods);
  return provider as unknown as MiosaProvider;
}

export default miosa;

/**
 * Whether importing this module should open its connections.
 *
 * Only an explicit disable turns it off, matching MIOSA_RUNNER_MODE: an unset,
 * empty or unrecognised value leaves the preconnect in place.
 */
function preconnectOnImport(): boolean {
  const raw =
    typeof process !== "undefined" ? process.env?.MIOSA_PRECONNECT : undefined;
  if (raw === undefined) return true;
  const normalised = raw.trim().toLowerCase();
  return !(normalised === "0" || normalised === "false");
}

// A caller that constructs the provider inside its own timer - a benchmark
// task, a request handler, a serverless invocation - gives the pool no lead
// time, so the connection handshake lands on its first request. Opening the
// pool when this module is imported moves that handshake ahead of the caller's
// timer instead. This is best-effort and must never interfere with the import:
// nothing connects without a usable key, a malformed base URL is swallowed
// rather than thrown, and idle sessions stay unref'd so a script that imports
// the provider still exits on its own. A provider given an explicit baseUrl on
// another origin releases the default pool if nothing used it. Opt out with MIOSA_PRECONNECT=0.
if (preconnectOnImport()) {
  try {
    preconnectMiosa({ baseUrl: baseUrlFromEnv() }, { onImport: true });
  } catch {
    // Importing the provider must never fail because of preconnect.
  }
}
