/**
 * What Tensorlake declares — sizes — without the `tensorlake` SDK. `index.ts`
 * passes these to `defineProvider`; `tensorlakeMetadata` is published as
 * `@computesdk/tensorlake/metadata` for callers that only need to price or size
 * (the SDK carries a 16 MiB native binding). Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, instanceSizeMemoryFloorMiB, lifetimeForPlan } from "@computesdk/provider";
import type { InstanceSizeResolver, InstanceSizeManager, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, PauseCapabilities, SnapshotCapabilities } from "@computesdk/provider";

export interface TensorlakeConfig {
  /** Tensorlake API key — falls back to TENSORLAKE_API_KEY environment variable */
  apiKey?: string;
  /** Override for the management API base URL */
  apiUrl?: string;
  /** Override for the sandbox proxy URL */
  proxyUrl?: string;
  /** Default container image for new sandboxes (default: ubuntu-minimal) */
  image?: string;
  /** Default timeout in milliseconds for sandboxes */
  timeout?: number;
  /** Your Tensorlake plan, so the declared maximum lifetime is that plan's (default: Free's 2 hours) */
  lifetimePlan?: "free" | "usage-credits";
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

// "Maximum session duration": Free "2 hours", Usage Credits "24 hours", Pro and
// Enterprise "Unlimited" (https://docs.tensorlake.ai/platform/billing.md#plans-and-limits).
// Without `lifetimePlan`, `maxMs` is Free's. Pro's "Unlimited" has no
// number to list in `maxMsByPlan`, so it is left out.
export const tensorlakeLifetime = {
  maxMs: 7_200_000,
  maxMsByPlan: { free: 7_200_000, 'usage-credits': 86_400_000 },
} as const;

/** {@link tensorlakeLifetime} for a config: the stated `lifetimePlan`'s maximum when one is set. */
export function tensorlakeLifetimeFor(config: TensorlakeConfig = {}) {
  return lifetimeForPlan("tensorlake", tensorlakeLifetime, config.lifetimePlan);
}

// Unknown: untimed commands run as one streaming `POST /api/v1/processes/run`
// through the SDK's native proxy client, created with no request timeout
// (tensorlake 0.5.165 dist/index.js `run`, `proxyRequestTimeoutSec`); timed ones
// start a process and follow it (streaming.ts). No documented maximum.
export const tensorlakeCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * checkpoint() defaults to a filesystem checkpoint: the whole disk
 * (/tmp and $HOME included) is restored, processes are not, and the
 * source keeps running.
 */
export const tensorlakeSnapshotCapabilities: SnapshotCapabilities = { scope: "rootfs", memory: false, destroysSource: false };

/**
 * Overlapping `runCommand` calls run side by side (`provider.sandbox.concurrentCommands`):
 * each is its own process, started through the management API.
 */
export const tensorlakeConcurrentCommands = true;

/**
 * The provider's declarations for a config, matching `tensorlake(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function tensorlakeMetadata(config: TensorlakeConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities; readonly concurrentCommands?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: "tensorlake",
    sizes: createInstanceSizeManager(config, tensorlakeSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...tensorlakeLifetimeFor(config), extendable: false }, commandLimit: tensorlakeCommandLimit, pause: tensorlakePauseCapabilities, concurrentCommands: tensorlakeConcurrentCommands },
    snapshot: { capabilities: tensorlakeSnapshotCapabilities },
  };
}
