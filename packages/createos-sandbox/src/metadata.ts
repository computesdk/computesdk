/**
 * What CreateOS Sandbox declares — sizes — without `@nodeops-createos/sandbox`.
 * `index.ts` passes these to `defineProvider`; `createosSandboxMetadata` is
 * published as `@computesdk/createos-sandbox/metadata` for callers that only
 * need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from "@computesdk/provider";
import type {
  CreateInstanceOptions,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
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
  /** Reported `getInfo().timeout` in ms. Informational only. */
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
 * The provider's declarations for a config, matching `createosSandbox(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function createosSandboxMetadata(config: CreateosConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: PROVIDER_NAME,
    sizes: createInstanceSizeManager(config, createosSandboxSizes),
    regions: createRegionManager(config),
    sandbox: { pause: createosSandboxPauseCapabilities },
  };
}
