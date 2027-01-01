/**
 * What Orble declares — sizes, regions, lifetime — without the adapter's
 * transport and runtime logic. `index.ts` passes these to `defineProvider`;
 * `orbleMetadata` is published as `@computesdk/orble/metadata` for callers
 * that only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { DeclaredCommandLimit, InstanceSizeManager, InstanceSizeResolver, LifetimeCapabilities, RegionManager, PauseCapabilities, SnapshotCapabilities } from '@computesdk/provider';

export interface OrbleConfig {
  /** Orble API key - if not provided, will fallback to ORBLE_API_KEY environment variable */
  apiKey?: string;
  /** API base URL - if not provided, will fallback to ORBLE_API_URL, then https://orble.tech */
  baseUrl?: string;
  /**
   * Who commands and file operations run as: `root` (the default, as on Daytona and Modal; relative paths start at
   * /root) or `agent`, the box's own user (relative paths start at /home/agent, where SSH logins and agents work).
   * Falls back to ORBLE_USER. A command's own `user` option overrides it.
   */
  user?: OrbleUser;
}

export type OrbleUser = 'agent' | 'root';

// Orble's box sizes (vCPU / MiB): micro 1/2048, s 2/4096, m 4/8192, l 8/16384, each with a 64 GiB disk.
// https://orble.tech/pricing
export const ORBLE_DISK_MIB = 65536;

export const ORBLE_SIZES: Readonly<Record<string, { size: 'micro' | 's' | 'm' | 'l'; vcpus: number; memoryMiB: number }>> = Object.freeze({
  xs: { size: 'micro', vcpus: 1, memoryMiB: 2048 }, // memory is a floor, so the 1 vCPU / 2 GiB shape is also an xs
  sm: { size: 'micro', vcpus: 1, memoryMiB: 2048 },
  md: { size: 's', vcpus: 2, memoryMiB: 4096 },
  lg: { size: 'm', vcpus: 4, memoryMiB: 8192 },
  xl: { size: 'l', vcpus: 8, memoryMiB: 16384 },
});

export const orbleSizes: InstanceSizeResolver<OrbleConfig> = (_config, profile, options) => {
  if (options?.size !== undefined) throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Orble size field');
  const shape = ORBLE_SIZES[profile.sizeClass];
  if (!shape) {
    return { status: 'unsupported', reason: `Orble has no ${profile.sizeClass} shape; it offers 1/2, 2/4, 4/8 and 8/16 (vCPU / GiB).` };
  }
  return { status: 'supported', nativeOptions: { size: shape.size }, resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB: ORBLE_DISK_MIB } };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const orblePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * POST /v1/boxes takes no TTL or expiry field, and Orble publishes no lifetime limit
 * (https://orble.tech/docs/limits lists none) but also no statement that a box runs until deleted
 * (https://orble.tech/llms.txt: "Compute is billed per second while the box is running"), so the
 * limit is unknown. `timeout` sets nothing here.
 * Idle boxes suspend with memory kept and resume on use (llms.txt); that is not a lifetime cap.
 * Note: Orble has announced it shuts down on 2027-01-14 (banner on https://orble.tech/docs).
 */
export const orbleLifetime = { unknown: true } as const;

/**
 * "Up to 600 seconds per command" (https://orble.tech/docs/limits; docs.md: "Maximum timeout: 600
 * seconds; exit code on timeout: 124"). exec() in index.ts clamps `timeout_s` to 600 and long-polls a
 * job, so no HTTP timeout is reached first. Orble does not document the default without `timeout_s`.
 */
export const orbleCommandLimit: DeclaredCommandLimit = { maxMs: 600_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A snapshot keeps the box's disk, memory and running programs. A running box pauses briefly while it is taken,
 * then keeps running. A box started from it at the snapshot's size resumes where the snapshot was taken; at a
 * larger size it boots from the snapshot's disk. The API answers once the snapshot is ready.
 */
export const orbleSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true };

/**
 * The provider's declarations for a config, matching `orble(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function orbleMetadata(config: OrbleConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'orble',
    sizes: createInstanceSizeManager(config, orbleSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...orbleLifetime, extendable: false }, pause: orblePauseCapabilities, commandLimit: orbleCommandLimit },
    snapshot: { capabilities: orbleSnapshotCapabilities },
  };
}
