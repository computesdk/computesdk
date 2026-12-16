/**
 * What Heaven declares — sizes, regions, lifetime — without HTTP client or
 * operational modules. `index.ts` passes these to `defineProvider`;
 * `heavenMetadata` is published as `@computesdk/heaven/metadata` for callers
 * that only need to price, size or route. Keep SDK and runtime imports out of
 * this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
} from '@computesdk/provider';

export interface HeavenConfig {
  /** Heaven API key; falls back to the HEAVEN_API_KEY environment variable. */
  apiKey?: string;
  /** Heaven's domain; falls back to HEAVEN_DOMAIN, then `heaven.dev`. */
  domain?: string;
  /** Pool new Computers are created in; falls back to HEAVEN_POOL. Needed when the key reaches several pools. */
  pool?: string;
  /** Organization, for a credential that belongs to several; falls back to HEAVEN_ORGANIZATION. An API key has one and needs none. */
  organization?: string;
  /** How long `create` waits for a Computer to be running, in ms (default 300000). */
  createTimeoutMs?: number;
}

// https://heaven.dev/docs/performance#latency: one region, Montreal, Canada.
export const heavenRegions: RegionResolver<HeavenConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'ca-central': ['montreal'] } }),
};

// A Computer takes any whole vCPUs and memory up to its pool's, so every standard size is exact.
export const heavenSizes: InstanceSizeResolver<HeavenConfig> = (_config, profile, options) => {
  if (options?.cpu !== undefined || options?.memoryMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Heaven cpu/memoryMiB');
  }
  return { status: 'supported', nativeOptions: { cpu: profile.vcpus, memoryMiB: profile.memoryMiB } };
};

/**
 * Unverified, because the service is closing: Heaven Computers and pools "are scheduled to close at
 * 00:00 UTC on December 24, 2026 ... Computers, disks, snapshots and websites will be deleted"
 * (https://heaven.dev/docs/pools). Until then there is no cap on a Computer's life: "Installed software and files stay across restarts, and the
 * Computer runs until you stop it" (https://pools.heaven.dev/docs, Overview; Computers are
 * "persistent Linux virtual machines", https://pools.heaven.dev/docs/reference/computers).
 * `/v1/computer/create` takes no lifetime field, so `create` ignores `timeout`; the platform
 * enforces its own deadline. There is no idle stop.
 *
 * Heaven Runtime's sandbox API (`POST /v1/sandboxes`,
 * a `seconds` time limit up to a per-project limit) is a different API this adapter does
 * not speak.
 */
export const heavenLifetime = { unknown: true } as const;

/**
 * One command runs through Heaven's streamed exec (`Accept: application/x-ndjson`, commands.ts):
 * "The streamed API allows an hour with unlimited output" (https://pools.heaven.dev/docs/reference/exec/run;
 * inline exec allows 30 s, SSH has no limit). An untimed command gets the same hour.
 */
export const heavenCommandLimit: DeclaredCommandLimit = { maxMs: 3_600_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const heavenPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `heaven(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.pause` and `sandbox.commandLimit`, built the same way `defineProvider` builds
 * them, without operational modules.
 */
export function heavenMetadata(config: HeavenConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'heaven',
    sizes: createInstanceSizeManager(config, heavenSizes),
    regions: createRegionManager(config, heavenRegions),
    sandbox: { lifetime: { ...heavenLifetime, extendable: false }, pause: heavenPauseCapabilities, commandLimit: heavenCommandLimit },
  };
}
