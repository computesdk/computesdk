/**
 * What CreateOS Sandbox declares — sizes — without `@nodeops-createos/sandbox`.
 * `index.ts` passes these to `defineProvider`; `createosSandboxMetadata` is
 * published as `@computesdk/createos-sandbox/metadata` for callers that only
 * need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from "@computesdk/provider";
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from "@computesdk/provider";

export const PROVIDER_NAME = "createos-sandbox";

export const SHAPE_DEFAULT_DISK_MIB = 10240;

export interface CreateosConfig {
  /** createos-sandbox API key. Falls back to the CREATEOS_SANDBOX_API_KEY env var. */
  apiKey?: string;
  /** Control-plane base URL. Falls back to the CREATEOS_SANDBOX_BASE_URL env
   *  var, then the production control plane. */
  baseUrl?: string;
  /** Default shape when create options pin neither `shape` nor cpus/memoryMb. */
  shape?: string;
  /** Default rootfs catalog name or template id. Empty = host default. */
  rootfs?: string;
  /** Default sandbox lifetime in ms when create passes no `timeout` (see
   *  `createosSandboxLifetime`). Omit for no lifetime (runs until destroyed). */
  timeout?: number;
}

/** ComputeSDK create options plus the createos-specific fields this provider
 *  reads off the (otherwise open) options bag. Declaring them turns the cast-
 *  heavy decode into a typed contract and makes unsupported fields obvious. */
export interface CreateosCreateOptions extends CreateInstanceOptions {
  /** Explicit shape id. Overrides cpus/memoryMb selection and skips the catalog fetch. */
  shape?: string;
  /** Rootfs catalog name or template id (alias of `runtime`). */
  image?: string;
  /** Rootfs catalog name or template id (alias of `image`). */
  runtime?: string;
  /** Requested RAM; mapped onto the smallest fitting shape. */
  memoryMb?: number;
  /** Requested vCPUs; mapped onto the smallest fitting shape. */
  cpus?: number;
  /** Overlay disk size (MiB). 0 / omitted = the shape's default disk. */
  ephemeralDiskMb?: number;
  /** Enable public ingress at create. Defaults to false; `getUrl` enables it on demand. */
  ingressEnabled?: boolean;
  /** SSH public keys to inject at boot. */
  sshPubkeys?: string[];
  /** Egress allow-list. */
  egress?: string[];
  /** Env vars set at sandbox creation. */
  envs?: Record<string, string>;
  /** Explicit sandbox name (control mints one if omitted). */
  name?: string;
  /** Reusable snapshot id (or a legacy paused-fork id) to restore. */
  snapshotId?: string;
}

/**
 * Standard size → the smallest listed CreateOS shape that meets the profile
 * (createos.sh/docs/Sandbox/Limits). `diskMiB` is the overlay disk the
 * benchmarks platform sizes each class with; undefined keeps the shape's
 * 10 GiB default. No listed shape reaches 16 vCPU / 32 GiB, so 2xl/3xl are
 * absent; the 25%/50%-quota shapes fall below xs's full vCPU.
 */
export const CREATEOS_SIZE_SHAPES: Readonly<Partial<Record<InstanceSizeClass, {
  readonly id: string;
  readonly vcpus: number;
  readonly memoryMiB: number;
  readonly diskMiB?: number;
}>>> = Object.freeze({
  xs: { id: "s-1vcpu-1gb", vcpus: 1, memoryMiB: 1024 },
  sm: { id: "s-1vcpu-2gb", vcpus: 1, memoryMiB: 2048, diskMiB: 10240 },
  md: { id: "s-2vcpu-4gb", vcpus: 2, memoryMiB: 4096, diskMiB: 20480 },
  lg: { id: "s-4vcpu-8gb", vcpus: 4, memoryMiB: 8192, diskMiB: 40960 },
  xl: { id: "s-8vcpu-16gb", vcpus: 8, memoryMiB: 16384, diskMiB: 61440 },
});

export const createosSandboxSizes: InstanceSizeResolver<CreateosConfig> = (_config, profile, options) => {
  const opts = (options ?? {}) as CreateosCreateOptions;
  if (opts.shape !== undefined) {
    throw new InstanceSizeError("conflict", "cannot combine sizeClass with the CreateOS shape option");
  }
  if (opts.snapshotId !== undefined) {
    return {
      status: "unsupported",
      reason: "A CreateOS snapshot restore keeps the original shape; drop snapshotId to boot a standard size.",
    };
  }
  const shape = CREATEOS_SIZE_SHAPES[profile.sizeClass];
  if (!shape) {
    return {
      status: "unsupported",
      reason: `CreateOS lists no shape with ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB; its largest is s-8vcpu-16gb (8 vCPU / 16 GiB).`,
    };
  }
  // An explicit caller disk wins; 0 or a non-positive value means the shape default.
  const callerDisk = opts.ephemeralDiskMb;
  const diskMiB = callerDisk !== undefined
    ? (typeof callerDisk === "number" && callerDisk > 0 ? callerDisk : SHAPE_DEFAULT_DISK_MIB)
    : shape.diskMiB ?? SHAPE_DEFAULT_DISK_MIB;
  return {
    status: "supported",
    nativeOptions: {
      shape: shape.id,
      ...(callerDisk === undefined && shape.diskMiB !== undefined ? { ephemeralDiskMb: shape.diskMiB } : {}),
    },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB },
  };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const createosSandboxPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * `timeout_minutes` bounds: "Absolute lifetime in whole minutes from first
 * reaching running. Valid range: 2–1440. Activity and pause/resume do not
 * extend it." (`@nodeops-createos/sandbox` dist/types.d.ts:173-175, `CreateSandboxRequest`).
 */
export const CREATEOS_MIN_TIMEOUT_MINUTES = 2;
export const CREATEOS_MAX_TIMEOUT_MINUTES = 1440;

/**
 * Unbounded: `timeout_minutes` is optional and `expires_at` is set only "when a
 * lifetime was requested" (@nodeops-createos/sandbox dist/types.d.ts
 * `CreateSandboxRequest`, `Sandbox`), so a create without one has no lifetime.
 * A `timeout` up to 24 h becomes `timeout_minutes`; a longer one creates a sandbox
 * with no lifetime, which runs at least as long. There is no extend endpoint (`PatchSandboxRequest` has no
 * lifetime field). Idle auto-pause (`auto_pause_after_seconds`, 60–86400 s) is
 * off unless set ("Omit to disable", dist/types.d.ts:202-205); this adapter
 * never sets it.
 */
export const createosSandboxLifetime = { unbounded: true } as const;

/**
 * One foreground command is one buffered `POST /v1/sandboxes/:id/exec`
 * (`Sandbox.runCommand`, @nodeops-createos/sandbox 0.8.5 dist/sandbox.js), sent
 * over the SDK's own node:http2 session (dist/http.js `h2Fetch`), so Node's
 * fetch timeouts don't apply. A command without a `timeout` is abandoned at the
 * SDK's default per-request timeout of 60 s (dist/config.js `DEFAULT_TIMEOUT_MS`,
 * "Per-request timeout in ms. Default 60000", dist/types.d.ts); with one, the
 * request is bounded by it. CreateOS documents no exec time limit of its own.
 */
export const createosSandboxCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 60_000 };

/** The `timeout_minutes` a lifetime maps to: whole minutes rounded up (at least 2),
 *  or none when unset or past the 24 h field maximum (no lifetime). */
export function createosTimeoutMinutes(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  const minutes = Math.max(CREATEOS_MIN_TIMEOUT_MINUTES, Math.ceil(ms / 60_000));
  return minutes > CREATEOS_MAX_TIMEOUT_MINUTES ? undefined : minutes;
}

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `snapshot.create` takes a full snapshot (memory and disk) of a running
 * sandbox, or forks a paused one into a paused copy; `create({ snapshotId })`
 * forks either. The source keeps running.
 */
export const createosSandboxSnapshotCapabilities: SnapshotCapabilities = { scope: "rootfs", memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `createosSandbox(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function createosSandboxMetadata(config: CreateosConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: PROVIDER_NAME,
    sizes: createInstanceSizeManager(config, createosSandboxSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...createosSandboxLifetime, extendable: false }, pause: createosSandboxPauseCapabilities, commandLimit: createosSandboxCommandLimit },
    snapshot: { capabilities: createosSandboxSnapshotCapabilities },
  };
}
