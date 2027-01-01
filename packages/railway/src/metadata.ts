/**
 * What Railway declares — sizes, regions, lifetime — without `railway`.
 * `index.ts` passes these to `defineProvider`; `railwayMetadata` is published as
 * `@computesdk/railway/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  SnapshotCapabilities,
} from '@computesdk/provider';

/**
 * Railway-specific configuration options
 */
export interface RailwayConfig {
  /** Railway API token - falls back to the RAILWAY_API_TOKEN environment variable */
  token?: string;
  /** Railway environment ID - falls back to the RAILWAY_ENVIRONMENT_ID environment variable */
  environmentId?: string;
}

// Railway caps sandbox size per plan (Pro 24 vCPU / 24 GB, Hobby 8 / 8) and sets
// Enterprise maxima per agreement (https://docs.railway.com/sandboxes#sandbox-size),
// so every standard size is sent and a workspace below it gets Railway's error.

/** MiB to the decimal GB `resources.memoryGB` takes. */
export function mibToDecimalGB(mib: number): number {
  return (mib * 1024 * 1024) / 1e9;
}

export const railwayRegions: RegionResolver<RailwayConfig> = {
  support: (_config, options) => options?.snapshotId
    ? { placement: 'unknown', regions: {}, reason: 'Railway checkpoint restores run in their source region.' }
    : { placement: 'selectable', regions: { 'us-west': ['us-west2'], 'us-east': ['us-east4-eqdc4a'], 'eu-west': ['europe-west4-drams3a'], 'ap-southeast': ['asia-southeast1-eqsg3a'] } },
  nativeOptions: region => ({ region }),
};

// `resources` takes arbitrary vCPU / decimal-GB values on fresh and checkpoint
// creates alike, up to the workspace's plan maximum, so each size maps to its exact profile.
export const railwaySizes: InstanceSizeResolver<RailwayConfig> = (_config, profile, options) => {
  if (options?.resources !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Railway resources');
  }
  const memoryGB = mibToDecimalGB(profile.memoryMiB);
  return { status: 'supported', nativeOptions: { resources: { cpu: profile.vcpus, memoryGB } } };
};

// Unbounded: a sandbox has no lifetime field, only an idle timer, and "On Hobby
// and Pro, set `idleTimeoutMinutes: 0` for an infinite TTL"
// (https://docs.railway.com/sandboxes#disable-the-idle-timeout). The idle timer
// itself does not count as a maximum timeout.
export const railwayLifetime = { unbounded: true } as const;

// Unknown: commands stream over the SDK's exec WebSocket (`sandbox.exec`, no
// `timeoutSec` sent; railway 3.23.1 dist/index.js) and the docs state no limit on
// one command (https://docs.railway.com/sandboxes). Only `execHttp`, which this
// adapter doesn't use, documents one (2 min default, 10 max).
export const railwayCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A checkpoint copies the sandbox's whole disk while the source keeps
 * running; a sandbox booted from it starts fresh, so processes are not kept.
 */
export const railwaySnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * The provider's declarations for a config, matching `railway(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function railwayMetadata(config: RailwayConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'railway',
    sizes: createInstanceSizeManager(config, railwaySizes),
    regions: createRegionManager(config, railwayRegions),
    sandbox: { lifetime: { ...railwayLifetime, extendable: false }, commandLimit: railwayCommandLimit },
    snapshot: { capabilities: railwaySnapshotCapabilities },
  };
}
