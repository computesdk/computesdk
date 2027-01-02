/**
 * Sandbox wire types — mirror the response shapes of
 * benchmarks-platform `lib/sandboxes` (the `/api/v1/sandboxes` routes).
 * The API is the contract; keep in sync by hand.
 */

export interface SandboxCost {
  rate: { usd: number; unit: string } | null;
  runtimeSeconds: number;
  costUsd: number | null;
  settled: boolean;
}

/** `toSummary` — one row of GET /api/v1/sandboxes. */
export interface SandboxSummary {
  id: string;
  label: string | null;
  provider: string | null;
  providerSandboxId: string | null;
  status: 'creating' | 'running' | 'paused' | 'destroyed' | string;
  placementAttempts: unknown[];
  commandCount: number;
  secrets: string[];
  /** The `boot.image` asked for, and what the provider actually booted. */
  requestedImage: string | null;
  image: string | null;
  /**
   * The provider region the sandbox was placed in, when the platform knows
   * it. Absent from servers that predate it; `attach.region` carries it
   * there for your own-key sandboxes.
   */
  region?: string | null;
  createdAt: string;
  lastCommandAt: string | null;
  destroyedAt: string | null;
  destroyError: string | null;
  /** The sandbox's configured timeout, when one was set at create. */
  timeoutMs: number | null;
  /**
   * The OS the box boots: `macos` or `windows` when the create (or the org's
   * Sandboxes OS rule) asked for one, else `linux`. Absent from servers that predate it,
   * which boot Linux unless the create named `os: 'macos'`.
   */
  os?: import('../os').InstanceOs;
  /** When the current pause began; null unless paused. Absent from older servers. */
  pausedAt?: string | null;
  /** Time spent in completed pauses, in ms. Paused time is billed as storage,
   * not compute, and doesn't count toward `timeoutMs`. */
  pausedMs?: number;
  /** Disk storage charged for completed pauses (managed-account sandboxes only). */
  pausedStorageUsd?: number;
  /** How the sandbox was placed — source (`house`: a ComputeSDK managed
   * account, billed from credit; `own-key`: the org's BYOK key), the
   * requested platform `size`, and the rate. */
  placement: {
    source: 'house' | 'own-key' | 'market';
    size?: string | null;
    box?: {
      provider: string;
      sizeName: string | null;
      resources?: { cpus: number | null; memoryMb: number | null; ephemeralDiskMb: number | null };
    };
    orderType?: 'market' | 'limit';
    rate: { usd: number; per: string };
    maxPrice?: { usd: number; per: string };
  } | null;
  cost: SandboxCost;
}

/** `toDetail` — POST /sandboxes and GET /sandboxes/{id}. */
export interface SandboxDetail extends SandboxSummary {
  /** BYOK direct-attach descriptor — null on managed accounts and ambient providers. */
  attach: { provider: string; providerSandboxId: string; region: string | null } | null;
  /**
   * Whether the create asked for the SDK's egress router. `null` or absent:
   * unknown (an older sandbox or platform), so `getById` still probes.
   */
  egress?: boolean | null;
}

export interface SandboxProcess {
  id: string;
  jobId: string;
  pid: number | null;
  command: string;
  cwd: string | null;
  envNames: string[];
  /** Whether the job's stdin pipe is open (spawn `--stdin`). */
  stdin: boolean;
  status: string;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  exitedAt: string | null;
}

export interface SandboxProcessStatus extends SandboxProcess {
  stdout: string;
  stderr: string;
  /** True when `stdout`/`stderr` are only the tail of the job's output. */
  truncated?: boolean;
  stdoutBytes?: number | null;
  stderrBytes?: number | null;
}

/** The commands route's JSON (non-SSE) result. */
export interface CommandResult {
  commandId: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** Each stream is cut to its last 1 MiB; true when either was. Absent from older servers. */
  truncated?: boolean;
  /** Bytes each stream held before any cut. */
  stdoutBytes?: number;
  stderrBytes?: number;
  /** The command was killed at its timeout (exit code 124). Absent from older servers. */
  timedOut?: boolean;
}

export interface FileEntry {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  modified?: string;
}

export type PathView =
  | { path: string; type: 'file'; content: string }
  | { path: string; type: 'directory'; entries: FileEntry[] };

/** `snapshotView` — one row of GET /sandboxes/{id}/snapshots. */
export interface SandboxSnapshot {
  id: string;
  sandboxId: string;
  provider: string;
  region: string | null;
  providerSnapshotId: string;
  label: string | null;
  expiresAt: string | null;
  createdAt: string;
  deletedAt: string | null;
}

/** The `{ usd, per }` price unit the platform quotes rates in. */
export interface SandboxPlanRate {
  usd: number;
  per: 'second' | 'minute' | 'hour';
}

/** One router walk entry in a dry-run plan, with what the router decided for it. */
export interface SandboxPlanWalkEntry {
  entry: string;
  provider: string;
  region: string | null;
  account: 'own-key' | 'house' | 'market';
  verdict: 'places' | 'fallback' | 'skipped';
  reason?: string;
}

/**
 * `plan` — POST /api/v1/sandboxes with `dryRun: true`: every create check
 * ran, nothing was created.
 */
export interface SandboxPlan {
  ok: boolean;
  /** Typed refusal code when `ok` is false, e.g. `insufficient_credits`, `no_market_capacity`. */
  reason?: string;
  providerOrder: string[];
  orderType: 'market' | 'limit';
  placement?: {
    source: 'market' | 'own-key' | 'house';
    provider: string;
    region: string | null;
    size: string | null;
    box?: {
      provider: string;
      sizeName: string | null;
      resources?: { cpus: number | null; memoryMb: number | null; ephemeralDiskMb: number | null };
    };
  };
  rate?: SandboxPlanRate;
  estimatedCostUsd?: number;
  requiredHoldUsd?: number;
  creditBalanceUsd: number;
  topUpPath?: string;
  maxPrice?: SandboxPlanRate;
  walk: SandboxPlanWalkEntry[];
  /** Providers the router is currently cooling down after failures. */
  cooling: string[];
  pool: { eligible: boolean; banked: number };
  /**
   * Set when the router picks among managed (house) accounts by weight on
   * each create (`auto`, `cheapest`): `walk` and `placement` show the
   * ranking, `share` is each account's chance of being tried first, and
   * `rate` what it bills then (absent from servers that predate it).
   */
  houseSpread?: {
    strategy: 'auto' | 'cheapest';
    accounts: Array<{ provider: string; region: string | null; rate?: SandboxPlanRate; share: number }>;
  };
  /** Set when the request's idempotencyKey already names a sandbox. */
  replay?: { sandboxId: string; status: string };
}

/** The dry-run response body. */
export interface SandboxPlanResponse {
  dryRun: true;
  plan: SandboxPlan;
}

/**
 * A sandbox group — POST /api/v1/sandboxes/groups and GET/DELETE
 * /api/v1/sandboxes/groups/{id}: `count` sandboxes created together and
 * handed back once they are ready (benchmarks-platform
 * docs/2026-12-17-sandbox-groups.md).
 */
export interface SandboxGroupView {
  id: string;
  /** starting → ready (count ready) | partial (deadline, some ready) | failed (none, or a refusal no retry fixes) | released (DELETE). */
  state: 'starting' | 'ready' | 'partial' | 'failed' | 'released';
  count: number;
  spares: number;
  readyTimeoutMs: number;
  /** Stragglers and failed creates are replaced until the deadline. */
  replace: boolean;
  deadline: string;
  maxAttempts: number;
  /** Creates started so far, replacements included. */
  attempts: number;
  counts: { starting: number; ready: number; failed: number; released: number };
  /** A refusal no retry fixes (credit, routing rules, access, a size nothing sells): the group stopped. */
  failure: { status: number; message: string; code?: string } | null;
  /** Why member creates failed, most common first. */
  errors?: { message: string; count: number }[];
  /** The ready sandboxes the group keeps. */
  sandboxes: SandboxSummary[];
  createdAt: string;
  finishedAt: string | null;
}

/** The group fields `compute.instances.createMany` takes beside ordinary create options. */
export interface SandboxGroupOptions {
  /** Ready sandboxes to hand back (1–1000). */
  count: number;
  /** Extra sandboxes started alongside; the first `count` ready are kept, the rest destroyed. */
  spares?: number;
  /** How long one sandbox may take to be ready (ms, default 60000). */
  readyTimeoutMs?: number;
  /** Replace stragglers and failed creates until this (ms); then keep what's ready. */
  deadlineMs?: number;
  /** Most creates the group may start, replacements included. */
  maxAttempts?: number;
}

/** A model gateway connection reference attached to a sandbox or template. */
export interface SandboxConnectionEntry {
  id: string;
  model?: string;
}

/** Accepted input shape for a connection reference ("openrouter" or { id, model }). */
export type SandboxConnectionInput = string | SandboxConnectionEntry;

/** GET /api/v1/sandboxes/connections response shape. */
export interface SandboxConnectionCatalog {
  gateways: Array<{
    id: string;
    name: string;
    connected: boolean;
    plan: boolean;
    wires: Array<'chat' | 'responses' | 'anthropic'>;
    defaultModels: string[];
  }>;
  subscriptions: Array<{
    id: 'claude' | 'chatgpt';
    name: string;
    connected: boolean;
    account: string | null;
  }>;
  github: {
    connected: boolean;
    repoCount: number;
    repos: string[];
  };
}

/** A built-in starter or organization sandbox template (/api/v1/sandbox-templates). */
export interface SandboxTemplate {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  builtIn: boolean;
  baseImage: string | null;
  size: string | null;
  timeoutMs: number | null;
  modules: string[];
  setupScript: string | null;
  ports: number[];
  secretNames: string[];
  connections: SandboxConnectionEntry[];
  env: Record<string, string>;
  requiredCapabilities: string[];
  persistent: boolean;
  specHash: string;
  cachedSnapshotId: string | null;
  cachedSnapshotOwned: boolean;
  cacheReady: boolean;
  cacheStatus: 'none' | 'building' | 'ready' | 'failed';
  cacheError: string | null;
  warmPoolTarget: number;
  warmPoolMaxIdleMs: number;
  warmPoolMinBalanceMicroUsd: number | null;
  warmPoolBanked: number;
  createdAt: string | null;
  updatedAt: string | null;
}
