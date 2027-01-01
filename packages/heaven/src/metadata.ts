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
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface HeavenConfig {
  /** Project keys select sandboxes automatically. Set explicitly to use a saved hvn login. */
  api?: 'sandboxes' | 'computers';
  /** Heaven API key; falls back to the HEAVEN_API_KEY environment variable. */
  apiKey?: string;
  /** Heaven's domain; falls back to HEAVEN_DOMAIN, then `heaven.dev`. */
  domain?: string;
  /** Pool new Computers are created in; falls back to HEAVEN_POOL. Needed when the key reaches several pools. */
  pool?: string;
  /** Organization, for a credential that belongs to several; falls back to HEAVEN_ORGANIZATION. An API key has one and needs none. */
  organization?: string;
  /** How long `create` waits for readiness, in ms (default 300000). */
  createTimeoutMs?: number;
}

// Resolve this once per provider. Never retry a change on another API.
export function usesSandboxes(config: HeavenConfig): boolean {
  const key = config.apiKey || (typeof process !== 'undefined' && process.env?.HEAVEN_API_KEY);
  return config.api ? config.api === 'sandboxes' : !!key && key.startsWith('hprj_');
}

export const projectRegions: RegionResolver<HeavenConfig> = {
  support: () => ({ placement: 'unknown', regions: {}, reason: 'Heaven schedules sandboxes on available nodes.' }),
};

export const projectSizes: InstanceSizeResolver<HeavenConfig> = (_config, profile, options) => {
  if (options?.size !== undefined || options?.cpu !== undefined || options?.memoryMiB !== undefined || options?.diskGiB !== undefined) {
    throw new InstanceSizeError('conflict', 'Choose either sizeClass or a native Heaven size.');
  }
  if (options?.snapshotId !== undefined) {
    return { status: 'unsupported', reason: 'A snapshot keeps its original size.' };
  }
  const size = ({ md: 'small', lg: 'medium', xl: 'large' } as Record<string, string>)[profile.sizeClass];
  if (!size) return { status: 'unsupported', reason: 'Heaven offers md, lg and xl sandboxes.' };
  return { status: 'supported', nativeOptions: { size } };
};

// The pool API has its own placement and sizes.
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
 * No cap on a Computer's life: "Installed software and files stay across restarts, and the
 * Computer runs until you stop it" (https://pools.heaven.dev/docs, Overview; Computers are
 * "persistent Linux virtual machines", https://pools.heaven.dev/docs/reference/computers).
 * `/v1/computer/create` takes no lifetime field, so `create` ignores `timeout`.
 *
 * Unknown anyway: Heaven Computers and pools "are scheduled to close at 00:00 UTC on December 24,
 * 2026" (https://heaven.dev/docs/pools), which ends every Computer on that date.
 * The sandbox API has a separate project-specific maximum.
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
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * The whole disk, taken while the Computer keeps running. A snapshot is kept with its Computer,
 * and any number of Computers can be created from it. `scope: 'full'` on create saves memory too.
 */
export const heavenSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true };

/**
 * The provider's declarations for a config, matching `heaven(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.pause`, `sandbox.commandLimit` and (on
 * the Computers API) `snapshot.capabilities`, built the same way `defineProvider`
 * builds them, without operational modules.
 */
export function heavenMetadata(config: HeavenConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  const project = usesSandboxes(config);
  return {
    name: 'heaven',
    sizes: createInstanceSizeManager(config, project ? projectSizes : heavenSizes),
    regions: createRegionManager(config, project ? projectRegions : heavenRegions),
    sandbox: { lifetime: { ...heavenLifetime, extendable: false }, pause: heavenPauseCapabilities, commandLimit: project ? { unknown: true } : heavenCommandLimit },
    // The Sandboxes API (`api: 'sandboxes'`, `hprj_` keys) has no snapshot manager.
    ...(project ? {} : { snapshot: { capabilities: heavenSnapshotCapabilities } }),
  };
}
