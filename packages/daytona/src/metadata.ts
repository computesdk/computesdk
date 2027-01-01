/**
 * What Daytona (v2 and v0) declares — sizes, regions, GPUs (v0), lifetime — without
 * `@daytona/sdk`. `index.ts` and `v0.ts` pass these to `defineProvider`;
 * `daytonaMetadata` and `daytonaV0Metadata` are published as
 * `@computesdk/daytona/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceGpuManager, createInstanceSizeManager, createOsManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  GpuModel,
  InstanceGpuManager,
  InstanceGpuOffering,
  InstanceGpuResolver,
  InstanceOsManager,
  InstanceOsResolver,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeSupport,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

/**
 * Daytona-specific configuration options
 */
export interface DaytonaConfig {
  /** Daytona API key - if not provided, will fallback to DAYTONA_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'python', 'node'); unused on Daytona v2, which boots images */
  runtime?: string;
  /** Sandbox lifetime in milliseconds (v2 `lifecyclePolicy.timeoutSeconds`) */
  timeout?: number;
  /** Registry image (e.g. 'node:22') built and booted for a `sizeClass` create without an `image`; defaults to the Daytona platform image */
  sizeImage?: string;
  /**
   * The organization's plan, for the declared lifetime limit (`maxMs`). Without it the
   * Starter limit is declared. Timeouts are sent as given either way.
   */
  lifetimePlan?: DaytonaLifetimePlan;
}

/** Plans with a published session length (see daytonaLifetime). */
export type DaytonaLifetimePlan = 'starter' | 'team';

export interface DaytonaV0Config {
  /** Daytona API key - if not provided, will fallback to DAYTONA_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'python', 'node') */
  runtime?: string;
  /** Sandbox lifetime in milliseconds (v0 `ttlMinutes`, rounded up to whole minutes) */
  timeout?: number;
  /** Image booted for a `sizeClass` create without an `image`; defaults to `node:22` */
  sizeImage?: string;
}

/** daytona.io/docs/en/sandboxes: a sandbox created without `resources.disk` gets 3 GiB. */
export const DAYTONA_DEFAULT_DISK_GIB = 3;

/** Disk (GiB) the ComputeSDK platform requests for each Daytona size: 5× the size's RAM. */
export const DAYTONA_SIZE_DISK_GIB: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
  xs: 5,
  sm: 10,
  md: 20,
  lg: 40,
  xl: 80,
  '2xl': 160,
  '3xl': 320,
});

/**
 * Disk (GiB) the ComputeSDK platform requests for each Daytona v0 size (20 GB is
 * the most v0 has accepted). xl and larger send no disk and get Daytona's default,
 * so a disk request never fails a create the org's CPU/RAM limits allow.
 */
export const DAYTONA_V0_SIZE_DISK_GIB: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
  xs: 5,
  sm: 10,
  md: 20,
  lg: 20,
});

/**
 * v2's default and maximum sandbox lifetime (`lifecyclePolicy.timeoutSeconds`).
 * https://www.daytona.com/docs/lifecycle: default "the project's lifecycle
 * default ... otherwise 300"; maximum "86400, unless the organization or its plan
 * sets a different maximum", and the plans' "Session length" is 24 hours on
 * Starter, 48 on Team, custom on Enterprise (https://www.daytona.com/docs/limits).
 * The timeout can't be disabled (SDK v2/types.d.ts
 * `DISABLED`). When it fires, `onTimeout` deletes the sandbox, or pauses a
 * persistent Linux one; a resume or `updateLifecyclePolicy` re-arms the full
 * budget. A pause still ends the running stretch, so 24h is the cap on one
 * continuous run. The adapter always sends `timeoutSeconds` (300s when the
 * caller and config set none), so a project lifecycle default is not inherited.
 * A `timeout` or extension is sent as given; Daytona rejects one above the
 * organization's maximum.
 */
export const DEFAULT_LIFETIME_S = 300;
export const MAX_LIFETIME_S = 86_400;

// https://www.daytona.io/docs/en/regions: shared regions are `us` and `eu`.
export const daytonaRegions: RegionResolver<DaytonaConfig> = {
  support: () => ({ placement: 'selectable', regions: { us: ['us'], eu: ['eu'] } }),
  nativeOptions: region => ({ region }),
};

/**
 * Daytona boots Macs only through `createMacos` (`POST /sandboxes/macos`); this
 * native marker (Daytona's own name for the sandbox class) sends a create there.
 */
export const DAYTONA_MACOS_CLASS = 'macos';

/** The macOS image a Mac create boots unless it names a captured one (https://www.daytona.com/docs/images.md). */
export const DAYTONA_MACOS_IMAGE = 'base-macos';

/**
 * Mac sizes, in Mac CPU cores and MiB ("a macOS core is one Mac CPU"). A sandbox
 * needs at least 4 cores and 4 GiB, and the largest Mac model has 18 cores
 * (https://www.daytona.com/docs/macos-sandboxes/mac-models.md), so lg, xl and 2xl
 * fit and nothing else does. Disk is left to the model's default, which is at
 * least the 80 GiB minimum; a reservation too small for a size refuses the create.
 */
const DAYTONA_MAC_MIN_CORES = 4;
const DAYTONA_MAC_MAX_CORES = 18;

/** Daytona boots Linux and, through `createMacos`, macOS on Macs the organization reserves. */
export const daytonaOs: InstanceOsResolver<DaytonaConfig> = {
  supported: () => ['linux', 'macos'],
  nativeOptions: (os) => (os === 'macos' ? { sandboxClass: DAYTONA_MACOS_CLASS } : {}),
};

/** Whether a create (or a metadata caller's `os`) asks for a Mac. */
export function isDaytonaMacRequest(options?: { os?: unknown; sandboxClass?: unknown }): boolean {
  return options?.os === 'macos' || options?.sandboxClass === DAYTONA_MACOS_CLASS;
}

function daytonaMacSize(profile: Parameters<InstanceSizeResolver<DaytonaConfig>>[1]): InstanceSizeSupport {
  if (profile.vcpus < DAYTONA_MAC_MIN_CORES || profile.vcpus > DAYTONA_MAC_MAX_CORES) {
    return {
      status: 'unsupported',
      reason: `Daytona macOS sandboxes take ${DAYTONA_MAC_MIN_CORES} to ${DAYTONA_MAC_MAX_CORES} Mac cores, so ${profile.sizeClass} (${profile.vcpus} vCPU) doesn't fit.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { sandboxClass: DAYTONA_MACOS_CLASS, resources: { cpu: profile.vcpus, memoryMib: profile.memoryMiB } },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  };
}

export const daytonaSizes: InstanceSizeResolver<DaytonaConfig> = (config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  if (isDaytonaMacRequest(native)) {
    if (native?.resources !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona macOS resources');
    }
    return daytonaMacSize(profile);
  }
  if (native?.disk !== undefined || native?.gpu !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona disk/gpu resources');
  }
  if (options?.snapshotId !== undefined || native?.snapshot !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A Daytona snapshot fixes CPU, memory and disk; drop snapshotId/snapshot to boot the standard size from an image.',
    };
  }
  const memoryGiB = profile.memoryMiB / 1024;
  const disk = DAYTONA_SIZE_DISK_GIB[profile.sizeClass];
  return {
    status: 'supported',
    nativeOptions: {
      ...(native?.image === undefined && options?.templateId === undefined && config.sizeImage !== undefined && { image: config.sizeImage }),
      resources: { cpu: profile.vcpus, memory: memoryGiB, ...(disk !== undefined && { disk }) },
    },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: (disk ?? DAYTONA_DEFAULT_DISK_GIB) * 1024 },
  };
};

export const daytonaLifetime: { readonly defaultMs: number; readonly maxMs: number; readonly maxMsByPlan: Readonly<Record<DaytonaLifetimePlan, number>> } = {
  defaultMs: DEFAULT_LIFETIME_S * 1000,
  maxMs: MAX_LIFETIME_S * 1000,
  maxMsByPlan: { starter: MAX_LIFETIME_S * 1000, team: 2 * MAX_LIFETIME_S * 1000 },
};

/** The v2 lifetime for a config: with `lifetimePlan`, that plan's limit is `maxMs`. */
export function daytonaLifetimeFor(config: DaytonaConfig = {}): { readonly defaultMs: number; readonly maxMs: number; readonly maxMsByPlan?: Readonly<Record<string, number>> } {
  return lifetimeForPlan('Daytona', daytonaLifetime, config.lifetimePlan);
}

/**
 * v2 `sandbox.exec` starts the process and waits for it in long-poll rounds of
 * at most 30 s (@daytona/sdk 2.15.0 dist/esm/v2/Process.js `run`), so no HTTP
 * timeout caps it. `executionTimeoutSeconds` is sent only with a `timeout`, and
 * the SDK states "Omitted or `0` means no deadline" and `timeoutSeconds`
 * "omitted or 0 waits unbounded" (v2/Process.js `run`). A command still ends with
 * its sandbox, whose lifetime is declared above.
 */
export const daytonaCommandLimit: DeclaredCommandLimit = { unbounded: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const daytonaPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one. v2 snapshots capture memory and disk of a
 * running sandbox.
 */
export const daytonaSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`): a registry
 * ref (`debian:12.9`, `ghcr.io/…`) boots through an `ImageBuilder.fromRegistry` build.
 */
export const daytonaOciImages = true;

/**
 * The provider's declarations for a config, matching `daytona(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function daytonaMetadata(config: DaytonaConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly os: InstanceOsManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly ociImages?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'daytona',
    sizes: createInstanceSizeManager(config, daytonaSizes),
    regions: createRegionManager(config, daytonaRegions),
    os: createOsManager(config, daytonaOs),
    sandbox: { lifetime: { ...daytonaLifetimeFor(config), extendable: true }, pause: daytonaPauseCapabilities, commandLimit: daytonaCommandLimit, ociImages: daytonaOciImages },
    snapshot: { capabilities: daytonaSnapshotCapabilities },
  };
}

/** Whether a v0 create asks for a GPU, as the standard request or the native `resources.gpu`. */
function requestsV0Gpu(options: unknown): boolean {
  const native = options as { gpuClass?: unknown; resources?: { gpu?: unknown } } | undefined;
  return native?.gpuClass !== undefined || (native?.resources?.gpu !== undefined && native.resources.gpu !== 0);
}

// https://www.daytona.io/docs/en/regions: shared regions are `us` and `eu`.
// GPU sandboxes on shared regions run in Daytona's `earth` region: "Daytona selects
// the shared region, ignores the requested target, and reports earth as the
// sandbox target" (https://www.daytona.io/docs/en/sandboxes, GPU sandboxes).
export const daytonaV0Regions: RegionResolver<DaytonaV0Config> = {
  support: (_config, options) => requestsV0Gpu(options)
    ? { placement: 'provider-placed', regions: {}, reason: 'Daytona runs GPU sandboxes in its shared earth region and ignores the requested target.' }
    : { placement: 'selectable', regions: { us: ['us'], eu: ['eu'] } },
  nativeOptions: region => ({ target: region }),
};

/** v0 GPU type names (`GpuType` in @daytona/api-client 2.18). */
const DAYTONA_V0_GPU_TYPES: Readonly<Partial<Record<GpuModel, string>>> = {
  h100: 'H100',
  h200: 'H200',
  b200: 'B200',
  b300: 'B300',
  'rtx-pro-6000': 'RTX-PRO-6000',
  'rtx-4090': 'RTX-4090',
  'rtx-5090': 'RTX-5090',
  l40s: 'L40S',
  mi355x: 'MI355X',
};

/**
 * v0 GPU sandboxes (https://www.daytona.io/docs/en/sandboxes, GPU sandboxes): up
 * to 8 GPUs; "each GPU adds up to 16 vCPUs, 192GB RAM, and 512GB disk"; CPU and
 * memory are set apart from the GPU. On-demand boxes wait for capacity and are
 * not taken back. Spot boxes "can be terminated at any time without notice when
 * an on-demand GPU sandbox needs the capacity", fail at once when no spot GPU is
 * free, and need Tier 2 or higher (an account limit, left to Daytona's error).
 * `resources` applies only to image-based creates, so a snapshot or template
 * can't take a GPU request, and a create with no image boots `sizeImage`.
 * Daytona runs GPU sandboxes only as ephemeral: its API answers 400 "GPU
 * sandboxes must be ephemeral; set autoDeleteInterval to 0" otherwise, so every
 * GPU create sends `autoDeleteInterval: 0` and the sandbox is deleted when it stops.
 */
export const daytonaV0Gpus: InstanceGpuResolver<DaytonaV0Config> = {
  support: (_config, options) => {
    const native = options as Record<string, unknown> | undefined;
    if (options?.templateId !== undefined || options?.snapshotId !== undefined || native?.snapshot !== undefined) {
      return { offerings: [], reason: 'A Daytona snapshot fixes its resources; drop templateId/snapshotId/snapshot to boot a GPU from an image.' };
    }
    if (native?.ephemeral === false) {
      return { offerings: [], reason: 'Daytona runs GPU sandboxes only as ephemeral (deleted when they stop); drop ephemeral: false.' };
    }
    const host = { kind: 'independent', maxVcpusPerGpu: 16, maxMemoryMiBPerGpu: 192 * 1024 } as const;
    return {
      offerings: (Object.keys(DAYTONA_V0_GPU_TYPES) as GpuModel[]).flatMap((model): InstanceGpuOffering[] => [
        { model, counts: [1, 2, 4, 8], preemptible: false, host },
        { model, counts: [1, 2, 4, 8], preemptible: true, host },
      ]),
    };
  },
  nativeOptions: (offering, count, config, options) => ({
    ...((options as Record<string, unknown> | undefined)?.image === undefined && { image: config.sizeImage ?? 'node:22' }),
    resources: { gpu: count, gpuType: DAYTONA_V0_GPU_TYPES[offering.model]! },
    // Daytona refuses a GPU sandbox that isn't ephemeral (400 "GPU sandboxes must be
    // ephemeral; set autoDeleteInterval to 0"). A caller's non-zero interval conflicts.
    autoDeleteInterval: 0,
    ...(offering.preemptible === true && { spot: true }),
  }),
};

export const daytonaV0Sizes: InstanceSizeResolver<DaytonaV0Config> = (config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  if (native?.disk !== undefined || native?.gpu !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona disk/gpu resources');
  }
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || native?.snapshot !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A Daytona snapshot fixes CPU, memory and disk; drop templateId/snapshotId/snapshot to boot the standard size from an image.',
    };
  }
  const memoryGiB = profile.memoryMiB / 1024;
  const disk = DAYTONA_V0_SIZE_DISK_GIB[profile.sizeClass];
  // v0 applies `resources` only to image-based creates; without an image it
  // boots the default snapshot at 1 vCPU / 1 GiB.
  return {
    status: 'supported',
    nativeOptions: {
      ...(native?.image === undefined && { image: config.sizeImage ?? 'node:22' }),
      resources: { cpu: profile.vcpus, memory: memoryGiB, ...(disk !== undefined && { disk }) },
    },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: (disk ?? DAYTONA_DEFAULT_DISK_GIB) * 1024 },
  };
};

/**
 * Unbounded. v0 has no default wall-clock deadline: `ttlMinutes` "0 means disabled"
 * and auto-delete is "disabled" by default (@daytona/sdk dist/cjs/v0/Daytona.d.ts
 * `CreateSandboxBaseParams`), and no maximum `ttlMinutes` is documented.
 */
export const daytonaV0Lifetime = { unbounded: true } as const;

/**
 * v0 `process.executeCommand` is one buffered toolbox request over axios's Node
 * http adapter, whose client-wide timeout is 24 h when no `requestTimeoutMs` is
 * configured (@daytona/sdk 2.15.0 dist/esm/v0/Daytona.js `DEFAULT_REQUEST_TIMEOUT_MS`;
 * v0/Process.js `execRequestOptions` lifts it only when one is). The adapter sends
 * no `timeout` when the caller passes none, and the toolbox then stops the
 * command after 10 s ("Timeout in seconds, defaults to 10 seconds",
 * @daytona/toolbox-api-client `ExecuteRequest`; "The default timeout is 10
 * seconds when not specified", https://www.daytona.io/docs/en/process-code-execution).
 */
export const daytonaV0CommandLimit: DeclaredCommandLimit = { maxMs: 86_400_000, defaultMs: 10_000 };

/** What survives `pause`/`resume` on v0 (`provider.sandbox.pause`); `v0.ts` declares the same. */
export const daytonaV0PauseCapabilities: PauseCapabilities = { memory: false };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * v0 `sandbox.createSnapshot()` captures the runtime filesystem, not memory,
 * and `create({ snapshotId })` boots it through `createParams.snapshot`; the
 * live conformance suite round-tripped it, 2026-12-07.
 */
export const daytonaV0SnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`): v0
 * `createParams.image` takes a Docker ref, built into a v0 snapshot on first use
 * (`node:22` booted live with the requested resources, 2026-12-07).
 */
export const daytonaV0OciImages = true;

/**
 * The provider's declarations for a config, matching `daytonaV0(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function daytonaV0Metadata(config: DaytonaV0Config = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly gpus: InstanceGpuManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly ociImages?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'daytona-v0',
    sizes: createInstanceSizeManager(config, daytonaV0Sizes),
    regions: createRegionManager(config, daytonaV0Regions),
    gpus: createInstanceGpuManager(config, daytonaV0Gpus),
    sandbox: { lifetime: { ...daytonaV0Lifetime, extendable: true }, pause: daytonaV0PauseCapabilities, commandLimit: daytonaV0CommandLimit, ociImages: daytonaV0OciImages },
    snapshot: { capabilities: daytonaV0SnapshotCapabilities },
  };
}
