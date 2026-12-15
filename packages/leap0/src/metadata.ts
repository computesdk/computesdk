/**
 * What Leap0 declares — sizes — without the `leap0` SDK.
 * `index.ts` passes these to `defineProvider`; `leap0Metadata` is published as
 * `@computesdk/leap0/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface Leap0Config {
  /** Leap0 API key - if not provided, will use LEAP0_API_KEY environment variable */
  apiKey?: string;
  /** Base URL for the Leap0 API (default: https://api.leap0.dev) */
  baseUrl?: string;
  /** Sandbox domain for URL generation (default: sandbox.leap0.dev) */
  sandboxDomain?: string;
  /** Client timeout in seconds */
  timeout?: number;
  /** Default template name to use when creating sandboxes (e.g. 'system/debian:bookworm') */
  template?: string;
}

/** Per-sandbox limits from https://leap0.dev/docs/limits (also enforced by the leap0 SDK). */
export const LEAP0_LIMITS = Object.freeze({ maxVcpu: 8, maxMemoryMiB: 8192, diskMiB: 10240 });

export const leap0Sizes: InstanceSizeResolver<Leap0Config> = (_config, profile, options) => {
  if (options?.vcpu !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Leap0 vcpu/memory');
  }
  if (options?.snapshotId !== undefined) {
    return { status: 'unsupported', reason: 'Leap0 snapshot restores take vCPU/memory from the snapshot, not the request.' };
  }
  if (profile.vcpus > LEAP0_LIMITS.maxVcpu || profile.memoryMiB > LEAP0_LIMITS.maxMemoryMiB) {
    return {
      status: 'unsupported',
      reason: `Leap0 sandboxes allow at most ${LEAP0_LIMITS.maxVcpu} vCPU and ${LEAP0_LIMITS.maxMemoryMiB} MiB memory; ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { vcpu: profile.vcpus, memory: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: LEAP0_LIMITS.diskMiB },
  };
};

/**
 * The provider's declarations for a config, matching `leap0(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function leap0Metadata(config: Leap0Config = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'leap0',
    sizes: createInstanceSizeManager(config, leap0Sizes),
    regions: createRegionManager(config),
    sandbox: {},
  };
}
