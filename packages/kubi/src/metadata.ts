/**
 * What Kubi declares — sizes, regions, lifetime — without the provider runtime.
 * `index.ts` passes these to `defineProvider`; `kubiMetadata` is published as
 * `@computesdk/kubi/metadata` for callers that only need to price, size or
 * route. Keep SDK and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface KubiConfig {
  /** Kubi API key - if not provided, will fallback to KUBI_API_KEY environment variable */
  apiKey?: string;
  /** API base URL - defaults to KUBI_API_URL or https://api.trykubi.com */
  baseUrl?: string;
  /** Sandbox lifetime in milliseconds: the screen is deleted this long after it is created. Default 5 minutes. */
  timeout?: number;
}

export const DEFAULT_TIMEOUT_MS = 300_000;
export const MAX_LIFETIME_S = 2_592_000;

// Screens run in the EU only (France).
export const kubiRegions: RegionResolver<KubiConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'eu-west': ['fr'] } }),
};

// One size: 4 vCPU, 8 GiB, a 50 GB disk.
export const kubiSizes: InstanceSizeResolver<KubiConfig> = (_config, profile) =>
  profile.vcpus === 4 && profile.memoryMiB === 8192
    ? { status: 'supported', nativeOptions: {}, resolved: { vcpus: 4, memoryMiB: 8192, diskMiB: 47_683 } }
    : { status: 'unsupported', reason: 'Kubi has one size: 4 vCPU, 8 GiB, a 50 GB disk.' };

// A disposable screen ends at its end time, set from `timeout` at create; it can be moved later.
// No maximum: `ends_in_s` is "minimum 60, maximum 2592000 ... Default: no end time", and PATCH
// `ends_at` can "set, move or (null) clear the end time" with no maximum stated
// (https://docs.trykubi.com/api/2026-10-22/openapi.json, CreateScreen / UpdateScreen). A create
// `timeout` past 30 days is sent as no end time.
export const kubiLifetime = { defaultMs: DEFAULT_TIMEOUT_MS, unbounded: true } as const;

// Kubi stops a command at `timeout_s`, which runCommand (index.ts) clamps to 86,400 s, so a longer `timeout`
// still ends at 24 h. With no `timeout` it sends `timeout_s: 0`, which runs "until you kill it"
// (https://docs.trykubi.com/guides/commands-and-files); output is polled (`wait_s` 25 s), so no HTTP timeout applies.
export const kubiCommandLimit: DeclaredCommandLimit = { maxMs: 86_400_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const kubiPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 */
export const kubiSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'immediate' };

/**
 * The provider's declarations for a config, matching `kubi(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without loading the full adapter.
 */
export function kubiMetadata(config: KubiConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'kubi',
    sizes: createInstanceSizeManager(config, kubiSizes),
    regions: createRegionManager(config, kubiRegions),
    sandbox: { lifetime: { ...kubiLifetime, extendable: true }, pause: kubiPauseCapabilities, commandLimit: kubiCommandLimit },
    snapshot: { capabilities: kubiSnapshotCapabilities },
  };
}
