/**
 * What Tensorlake declares — sizes — without the `tensorlake` SDK. `index.ts`
 * passes these to `defineProvider`; `tensorlakeMetadata` is published as
 * `@computesdk/tensorlake/metadata` for callers that only need to price or size
 * (the SDK carries a 16 MiB native binding). Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, instanceSizeMemoryFloorMiB } from "@computesdk/provider";
import type { InstanceSizeResolver, InstanceSizeManager, LifetimeCapabilities, RegionManager, PauseCapabilities } from "@computesdk/provider";

export interface TensorlakeConfig {
  /** Tensorlake API key — falls back to TENSORLAKE_API_KEY environment variable */
  apiKey?: string;
  /** Override for the management API base URL */
  apiUrl?: string;
  /** Override for the sandbox proxy URL */
  proxyUrl?: string;
  /** Default container image for new sandboxes (default: ubuntu-minimal) */
  image?: string;
  /**
   * Default lifetime in milliseconds, sent as Tensorlake's idle `timeoutSecs`
   * (the sandbox times out after that long with no proxied traffic, so it
   * always lives at least this long). Unset: Tensorlake's 600 s idle default.
   */
  timeout?: number;
}

/** Root disk pinned for standard sizes: Tensorlake's default and minimum. */
const SIZE_DISK_MIB = 10240;
/** Per-sandbox RAM cap, as Tensorlake lists it; xl (16384 MiB) runs just below its profile. */
const MAX_MEMORY_MIB = 16000;
const RAM_CAP_NOTE = "Tensorlake caps sandbox RAM at 16000 MB";

// Tensorlake takes arbitrary whole-vCPU `cpus` and `memoryMb` (1024–8192
// MiB per vCPU, at most 16000 MB per sandbox) plus `diskMb`, so xs–lg boot
// their exact profile and xl boots 8 vCPU / 16000 MB, all with a 10240 MiB disk.
export const tensorlakeSizes: InstanceSizeResolver<TensorlakeConfig> = (_config, profile, options) => {
  for (const field of ["diskMb", "ephemeralDiskMb"] as const) {
    if (options?.[field] !== undefined) {
      throw new InstanceSizeError("conflict", `cannot combine sizeClass with ${field}`);
    }
  }
  if (options?.snapshotId) {
    return {
      status: "unsupported",
      reason: "A Tensorlake memory snapshot restore keeps the snapshot's CPU and memory; standard sizes apply to fresh creates only.",
    };
  }
  // The RAM cap applies to every class; a capped class is still offered while
  // its RAM stays within the standard 10% memory tolerance (xl: 16000 of 16384).
  if (Math.min(profile.memoryMiB, MAX_MEMORY_MIB) < instanceSizeMemoryFloorMiB(profile)) {
    return {
      status: "unsupported",
      reason: `${RAM_CAP_NOTE}; ${profile.sizeClass} needs ${profile.memoryMiB} MiB.`,
    };
  }
  const memoryMiB = Math.min(profile.memoryMiB, MAX_MEMORY_MIB);
  return {
    status: "supported",
    nativeOptions: { cpus: profile.vcpus, memoryMb: memoryMiB, diskMb: SIZE_DISK_MIB },
    resolved: { vcpus: profile.vcpus, memoryMiB, diskMiB: SIZE_DISK_MIB },
    ...(memoryMiB < profile.memoryMiB ? { belowStandard: RAM_CAP_NOTE } : {}),
  };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const tensorlakePauseCapabilities: PauseCapabilities = { memory: true, createOptions: { ephemeral: false } };

// Unbounded on the best generally available plan. "Maximum session duration":
// Free 2 hours, Usage Credits 24 hours, Pro and Enterprise "Unlimited"
// (https://docs.tensorlake.ai/platform/billing.md#plans-and-limits). The only
// timer is `timeout_secs`, an *idle* threshold, not a wall-clock lifetime: "A
// sandbox stays running as long as it is handling traffic through the sandbox
// proxy … Once no proxied traffic has been in flight for `timeout_secs`, the
// sandbox times out" (named: suspends; ephemeral: terminates). Default 600 s;
// "Setting `timeout_secs=0` requests the plan maximum"
// (https://docs.tensorlake.ai/sandboxes/lifecycle.md#timeout). The adapter
// sends the requested `timeout` as `timeoutSecs`, so an idle cutoff can never
// come before it; Free/Usage-Credits accounts get Tensorlake's own error for a
// timeout above their 2 h / 24 h plan cap.
export const tensorlakeLifetime = { unbounded: true } as const;

/**
 * The provider's declarations for a config, matching `tensorlake(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function tensorlakeMetadata(config: TensorlakeConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: "tensorlake",
    sizes: createInstanceSizeManager(config, tensorlakeSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...tensorlakeLifetime, extendable: false }, pause: tensorlakePauseCapabilities },
  };
}
