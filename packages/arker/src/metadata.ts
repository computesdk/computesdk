/**
 * What Arker declares — sizes, regions, lifetime — without `@arker-ai/sdk`.
 * `index.ts` passes these to `defineProvider`; `arkerMetadata` is published as
 * `@computesdk/arker/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, InstanceSizeResolver, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, PauseCapabilities, SnapshotCapabilities } from '@computesdk/provider';

/**
 * Catalog bounds of public ArkerHQ goldens (https://arker.ai/docs/vms). A fork
 * takes `resources` per create, but only within its source VM's bounds.
 */
export const GOLDEN_BOUNDS: Record<string, { maxVcpus: number; minMemoryMiB: number; maxMemoryMiB: number }> = {
  'ubuntu-coding': { maxVcpus: 4, minMemoryMiB: 1024, maxMemoryMiB: 15360 },
  'ubuntu-coding-8': { maxVcpus: 8, minMemoryMiB: 2560, maxMemoryMiB: 16384 },
  'ubuntu-coding-32': { maxVcpus: 32, minMemoryMiB: 2560, maxMemoryMiB: 32768 },
  'ubuntu-full-8': { maxVcpus: 8, minMemoryMiB: 2560, maxMemoryMiB: 16384 },
};

/** Same-toolchain goldens a sized create forks from when no source is pinned, smallest first. */
const SIZED_SOURCES = ['ubuntu-coding', 'ubuntu-coding-8', 'ubuntu-coding-32'];

const fitsGolden = (name: string, vcpus: number, memoryMiB: number): boolean => {
  const b = GOLDEN_BOUNDS[name];
  return !!b && vcpus <= b.maxVcpus && memoryMiB >= b.minMemoryMiB && memoryMiB <= b.maxMemoryMiB;
};

export interface ArkerConfig {
  /** Arker API key (starts with `ark_`). Falls back to the ARKER_API_KEY environment variable. */
  apiKey?: string;
  /** Region, e.g. `us-east-1`. Falls back to ARKER_REGION, then the us-east-1 default.
   *  A combined `"<provider>-<region>"` value (e.g. `aws-us-east-1`) is still accepted. */
  region?: string;
  /** Compute provider, e.g. `aws`. Falls back to ARKER_PROVIDER, then `aws`.
   *  The SDK requires provider and region together. */
  provider?: string;
  /** Golden source VM to fork on create(). Falls back to ARKER_SOURCE, then `ubuntu-small`. */
  source?: string;
  /** Compute platforms to fork onto, e.g. `['graviton4']`. Falls back to ARKER_PLATFORMS (comma-separated). */
  platforms?: string[];
  /**
   * Keep each sandbox running between commands for its `timeout`
   * (5 minutes when unset, `0` for no limit) or until it is
   * destroyed; a pause suspends it and resume carries on (default `true`).
   * With `false`, Arker pauses the VM whenever no command is running, which
   * also freezes anything a command left running in the background, and bills
   * only while commands run. The hold starts in the background once the
   * sandbox's first command returns, so it adds nothing to the time to that
   * command, and only in the process that created the sandbox: one commanded
   * only from another process (through `getById`) is not held. Until it
   * starts, or if the calling process exits first, the sandbox behaves as with
   * `false`.
   */
  keepAwake?: boolean;
}

export const env = (key: string): string | undefined => {
  const value = typeof process !== 'undefined' ? process.env?.[key] : undefined;
  return value && value.trim() ? value.trim() : undefined;
};

// Arker sizes per fork with `resources`, bounded by the source VM. Unpinned
// creates fork the smallest ubuntu-coding golden that holds the shape.
export const arkerSizes: InstanceSizeResolver<ArkerConfig> = (config, profile, options) => {
  // The SDK already rejects sizeClass combined with native `resources`.
  const { vcpus, memoryMiB } = profile;
  const sized = { resources: { vcpu: vcpus, memory_mib: memoryMiB } };
  if (options?.snapshotId) {
    return { status: 'unknown', reason: 'A snapshot fork keeps its source VM\'s resource bounds, which this adapter has not verified.' };
  }
  if (options?.image) {
    return { status: 'unknown', reason: 'An OCI image fork does not use a golden source VM, so its resource bounds are not the golden bounds this adapter verifies.' };
  }
  const pinned = options?.templateId || config.source || env('ARKER_SOURCE');
  if (pinned) {
    if (GOLDEN_BOUNDS[pinned] && !fitsGolden(pinned, vcpus, memoryMiB)) {
      const b = GOLDEN_BOUNDS[pinned];
      return { status: 'unsupported', reason: `Arker golden ${pinned} forks at 1-${b.maxVcpus} vCPU / ${b.minMemoryMiB}-${b.maxMemoryMiB} MiB, not ${vcpus} vCPU / ${memoryMiB} MiB.` };
    }
    return { status: 'supported', nativeOptions: sized };
  }
  const golden = SIZED_SOURCES.find((g) => fitsGolden(g, vcpus, memoryMiB));
  if (!golden) {
    return { status: 'unsupported', reason: `No public Arker golden forks at ${vcpus} vCPU / ${memoryMiB} MiB.` };
  }
  return { status: 'supported', nativeOptions: { templateId: golden, ...sized } };
};

// Arker ends a VM only by a schedule rule the caller writes (`after_created`, "up to 30 days",
// https://arker.ai/docs/api/policies); the rule is optional, and "`sleep infinity`" keeps "a VM
// alive forever" (https://arker.ai/docs/api/vms). A `timeout` past 30 days gets no rule, so the
// VM lives until it is destroyed.
export const arkerLifetime = { unbounded: true } as const;

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const arkerPauseCapabilities: PauseCapabilities = { memory: true };

// Arker's run `timeout`: "Omitted means no limit; the run is killed only if you set a `timeout`"
// (@arker-ai/sdk RunRequest, dist/index.d.ts). The SDK's synchronous run() polls a backgrounded run
// with no deadline when untimed (VM._awaitRun in dist/chunk-Q23QPIG3.js).
export const arkerCommandLimit: DeclaredCommandLimit = { unbounded: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * The whole root disk (including /tmp, which is not a tmpfs) and running
 * processes; the source keeps running.
 */
export const arkerSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `arker(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without `@arker-ai/sdk`.
 */
export function arkerMetadata(config: ArkerConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'arker',
    sizes: createInstanceSizeManager(config, arkerSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...arkerLifetime, extendable: true }, commandLimit: arkerCommandLimit, pause: arkerPauseCapabilities },
    snapshot: { capabilities: arkerSnapshotCapabilities },
  };
}
