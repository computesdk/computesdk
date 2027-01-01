/**
 * What MIOSA declares — sizes, regions, lifetime and pause — without the MIOSA SDK or its
 * runner. `index.ts` passes these to `defineProvider`; `miosaMetadata` is
 * published as `@computesdk/miosa/metadata` for callers that only need to
 * price, size or route (importing the full adapter loads the SDK and opens
 * connections). Keep SDK and runner imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from "@computesdk/provider";
import type { DeclaredCommandLimit, InstanceSizeClass, InstanceSizeResolver, RegionResolver, InstanceSizeManager, LifetimeCapabilities, RegionManager, PauseCapabilities, SnapshotCapabilities } from "@computesdk/provider";

export type MiosaRuntime = "firecracker" | "soma" | "auto";
export type MiosaRuntimeProfile = "standard" | "soma" | "auto";

export interface MiosaConfig {
  /** MIOSA API key (msk_*). Falls back to the MIOSA_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Defaults to https://api.miosa.ai/api/v1 (override for white-label control planes). */
  baseUrl?: string;
  /**
   * Default sandbox lifetime in milliseconds, used when a create passes no
   * `timeout`. Up to 24 h it is sent as MIOSA `timeout_sec`; longer as
   * `always_on` (see `miosaLifetime`).
   */
  timeout?: number;
  /**
   * Routes create/exec/destroy through MIOSA's regional sandbox endpoint
   * (`run-<region>.miosa.ai`) instead of the account API. Enabled by
   * default against MIOSA's own account API; off by default when `baseUrl`
   * (or `MIOSA_BASE_URL`) names a custom control plane, so that its key is
   * not sent to the public regional host, unless this is `true`,
   * `MIOSA_RUNNER_MODE=1` or `runnerBaseDomain` is set. Set `false` here or
   * `MIOSA_RUNNER_MODE=0` to send sandbox operations to the account API. Sandbox shapes the regional
   * endpoint does not serve (templates, snapshots, non-xs sizes) and an
   * unreachable endpoint both fall back to the account API per request.
   */
  runnerMode?: boolean;
  /** Overrides `miosa.ai` for the regional endpoint - self-hosted / test deployments only. */
  runnerBaseDomain?: string;
  /**
   * Defers `create()` until the sandbox is first used. `create()` returns a
   * handle without any network call; the first `runCommand()` sends one
   * request that creates the sandbox and runs the command, and any other
   * first call creates the sandbox before doing its own work. Errors from
   * the create surface on that first call. Only applies while the regional
   * endpoint is in use. Off by default; `MIOSA_LAZY_CREATE=1` turns it on
   * for every provider that does not set this explicitly.
   *
   * `sandboxId` is a client-side placeholder for the whole life of the handle,
   * before and after the sandbox exists; it is only meaningful inside this
   * process and for this API key. Read the real id from `getInfo().id`.
   */
  lazyCreate?: boolean;
  /**
   * Sandbox runtime, sent as MIOSA's `runtime_profile`. `soma` (the default
   * runtime) supports fast launches and instant XFS reflink COW snapshots on
   * the account API (`runnerMode: false`); `firecracker` (profile `standard`)
   * additionally supports in-place pause/resume, volumes, and fork. Unset
   * leaves the choice to MIOSA. `MIOSA_RUNTIME` sets it per process.
   */
  runtime?: MiosaRuntime;
  /**
   * Native MIOSA runtime profile (`standard`, `soma`, or `auto`). Equivalent
   * to `runtime` using MIOSA's wire profile names. `MIOSA_SANDBOX_RUNTIME_PROFILE`
   * sets it per process.
   */
  runtimeProfile?: MiosaRuntimeProfile;
}

export const DEFAULT_BASE_URL = "https://api.miosa.ai/api/v1";

/**
 * The base URL to use when the caller did not pass one: `MIOSA_BASE_URL` if set,
 * otherwise the public API. Read through process.env so a deployment can point
 * a build at a regional or self-hosted endpoint without changing call sites.
 */
export function baseUrlFromEnv(): string {
  return (
    (typeof process !== "undefined" ? process.env?.MIOSA_BASE_URL : undefined) ??
    DEFAULT_BASE_URL
  );
}

/**
 * Whether the account API in use is MIOSA's own. A custom base URL, from the
 * config or MIOSA_BASE_URL, names a different control plane (white-label or
 * self-hosted), whose API key the public regional endpoint must not see.
 */
export function usesDefaultAccountApi(config: MiosaConfig): boolean {
  const baseUrl = (config.baseUrl ?? baseUrlFromEnv()).replace(/\/+$/, "");
  return baseUrl === DEFAULT_BASE_URL;
}

/**
 * MIOSA sandboxes run on named resource contracts (Engine.ComputeCatalog:
 * xs 1/2048/10240, small 2/4096/10240, medium 4/8192/20480,
 * large 8/16384/40960, xl 16/32768/81920). vCPU picks the class and each
 * class takes the smallest contract in it; the contract also fixes the disk.
 * Standard `xs` takes MIOSA's `xs` contract (1 vCPU / 2 GiB, extra RAM), like
 * `sm`; `3xl` is past the 16 vCPU / 32 GiB ceiling.
 */
export const MIOSA_SIZE_CONTRACTS: Readonly<
  Partial<Record<InstanceSizeClass, { size: string; vcpus: number; memoryMiB: number; diskMiB: number }>>
> = Object.freeze({
  xs: Object.freeze({ size: "xs", vcpus: 1, memoryMiB: 2048, diskMiB: 10240 }),
  sm: Object.freeze({ size: "xs", vcpus: 1, memoryMiB: 2048, diskMiB: 10240 }),
  md: Object.freeze({ size: "small", vcpus: 2, memoryMiB: 4096, diskMiB: 10240 }),
  lg: Object.freeze({ size: "medium", vcpus: 4, memoryMiB: 8192, diskMiB: 20480 }),
  xl: Object.freeze({ size: "large", vcpus: 8, memoryMiB: 16384, diskMiB: 40960 }),
  "2xl": Object.freeze({ size: "xl", vcpus: 16, memoryMiB: 32768, diskMiB: 81920 }),
});

/** MIOSA's own resource fields, which would compete with the named contract. */
const MIOSA_RESOURCE_FIELDS = [
  "cpu_count",
  "cpuCount",
  "memory_mb",
  "disk_size_mb",
  "diskSizeMb",
  "disk_mb",
  "diskMb",
  "diskMiB",
  "disk",
] as const;

export const miosaRegions: RegionResolver<MiosaConfig> = {
  support: (config, options) => !usesDefaultAccountApi(config) || options?.snapshotId
    ? { placement: "unknown", regions: {}, reason: "This MIOSA deployment or snapshot has its own placement." }
    : { placement: "selectable", regions: { "us-west": ["us-west"], "us-east": ["us-east", "us-mia"] } },
  nativeOptions: region => ({ region }),
};

export const miosaSizes: InstanceSizeResolver<MiosaConfig> = (_config, profile, options) => {
  const field = MIOSA_RESOURCE_FIELDS.find(
    (key) => (options as Record<string, unknown> | undefined)?.[key] !== undefined,
  );
  if (field)
    throw new InstanceSizeError("conflict", `cannot combine sizeClass with MIOSA ${field}`);
  if (options?.snapshotId !== undefined)
    return {
      status: "unsupported",
      reason: "A MIOSA snapshot restore keeps the source sandbox's resources; drop snapshotId to create a standard size.",
    };
  const contract = MIOSA_SIZE_CONTRACTS[profile.sizeClass];
  if (!contract)
    return {
      status: "unsupported",
      reason: `MIOSA's largest sandbox size is xl (16 vCPU / 32 GiB); it has no ${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GiB size.`,
    };
  return {
    status: "supported",
    nativeOptions: { size: contract.size },
    resolved: { vcpus: contract.vcpus, memoryMiB: contract.memoryMiB, diskMiB: contract.diskMiB },
  };
};

/** Sandbox lifetime when neither the create options nor the config set `timeout`. */
export const MIOSA_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * Largest MIOSA `timeout_sec` (create, extend) and exec `timeout`: 86400 s.
 * https://miosa.ai/docs/develop/sandboxes/timeouts.md ("accepts values from
 * 1 through 86400"), https://miosa.ai/docs/api-reference/sandboxes/manage.md
 * (extend), https://miosa.ai/docs/develop/sandboxes/long-running-tasks.md
 * (exec "timeout of 1 to 86,400 seconds"); @miosa/sdk dist/index.js
 * ("Exec timeout must be ... at most 86400 seconds").
 */
export const MIOSA_MAX_TIMEOUT_MS = 86_400_000;

/**
 * MIOSA has no absolute lifetime. `timeout_sec` is idle-anchored ("counts
 * from the last activity, not from when the session started"; at expiry a
 * non-persistent sandbox is destroyed, a persistent one stopped), and
 * `always_on: true` "disables timeout and idle-timeout enforcement until an
 * explicit lifecycle action" - https://miosa.ai/docs/develop/sandboxes/timeouts.md,
 * https://miosa.ai/docs/develop/sandboxes/long-running-tasks.md. So a sandbox
 * can run until deleted: a create `timeout` up to 24 h is sent as
 * `timeout_sec` (an idle timer of T cannot fire before T has passed, so the
 * sandbox lives at least T), and a longer one as `always_on` with the
 * deadline left to the caller / platform. `always_on` is "subject to tenant
 * policy" (long-running-tasks.md); a tenant that forbids it gets MIOSA's error.
 * Idle stop: accounts created on or after 2026-10-11 stop a *persistent*
 * sandbox after 30 min idle unless `idle_timeout_sec` is set
 * (https://miosa.ai/docs/develop/sandboxes/sizing.md); `always_on` disables
 * that too, and the adapter's sandboxes are non-persistent by default. The
 * regional endpoint accepts `always_on` as well (sizing.md, "Regional runner").
 */
export const miosaLifetime = { unbounded: true, defaultMs: MIOSA_DEFAULT_TIMEOUT_MS } as const;


/**
 * One foreground command. Both exec paths take the caller's `timeout` as the server-side
 * command timeout, which defaults to 30 s when none is sent (`@miosa/sdk`
 * runner-client.d.ts `RunnerExecOptions.timeout`: "Defaults to 30 on the runner if omitted";
 * index.ts `execOnRunner`). The runner path streams (exec/stream) and the account-API path
 * goes over HTTP/2 with no request timeout, so no HTTP cap applies; MIOSA publishes no maximum
 * exec timeout, so the maximum is unknown.
 */
export const miosaCommandLimit = { unknown: true, defaultMs: 30_000 } as const;

/**
 * What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same.
 * Firecracker only: "A paused sandbox stays resident for at most 30 minutes,
 * with memory and processes intact" (https://miosa.ai/docs/develop/sandboxes/lifecycle.md).
 */
export const miosaPauseCapabilities: PauseCapabilities = { memory: true, createOptions: { runtime: "firecracker" } };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Native SOMA XFS reflink COW snapshots (and Firecracker checkpoints)
 * on the account API (runnerMode: false): POST /sandboxes/:id/snapshots.
 * Declaring createOptions: { runnerMode: false } ensures callers that
 * apply snapshot.capabilities.createOptions create snapshotable sandboxes
 * on the account API without overriding runtime (so SOMA remains default
 * and explicit Firecracker callers keep runtime: "firecracker").
 */
export const miosaSnapshotCapabilities: SnapshotCapabilities = {
  scope: "rootfs",
  memory: true,
  destroysSource: false,
  source: "kept",
  fork: true,
  readiness: "immediate",
  createOptions: { runnerMode: false },
};

/**
 * The provider's declarations for a config, matching `miosa(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function miosaMetadata(config: MiosaConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: "miosa",
    sizes: createInstanceSizeManager(config, miosaSizes),
    regions: createRegionManager(config, miosaRegions),
    sandbox: { lifetime: { ...miosaLifetime, extendable: false }, pause: miosaPauseCapabilities, commandLimit: miosaCommandLimit },
    snapshot: { capabilities: miosaSnapshotCapabilities },
  };
}
