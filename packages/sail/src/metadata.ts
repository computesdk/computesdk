/**
 * What Sail declares — sizes, regions, lifetime — without `@sailresearch/sdk`.
 * `index.ts` passes these to `defineProvider`; `sailMetadata` is published as
 * `@computesdk/sail/metadata` for callers that only need to price, size or
 * route (the SDK carries a 24 MiB native binding). Keep SDK imports out of
 * this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { InstanceSizeClass, InstanceSizeResolver, RegionResolver, InstanceSizeManager, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, PauseCapabilities, SnapshotCapabilities } from '@computesdk/provider';

/** Subset of `SailConfig` without `@sailresearch/sdk` types. */
export interface SailMetadataConfig {
  /** Sail API key. Falls back to `SAIL_API_KEY`. */
  apiKey?: string;
  /** App that owns created Sailboxes. Falls back to `SAIL_APP`, then `computesdk`. */
  app?: string;
  /** Image used by created Sailboxes. Defaults to Sail's AMD64 Devbox builtin. */
  image?: unknown;
  /** Sail region for created Sailboxes, such as `us-east`. Defaults to Sail's default region, `us-west`. */
  region?: 'us-west' | 'us-east' | (string & {});
}

export const PROVIDER = 'sail';

/**
 * Per-create Sailbox limits for each standard size. Sail rounds `vcpuCount`
 * (1-64) and the memory limit (16-256 GiB) up to powers of two and raises any
 * memory limit below 16 GiB to 16 GiB, so every shape holds at least 16 GiB.
 * vCPU picks the class, so `xs` and `sm` both take 1 vCPU / 16 GiB (extra RAM).
 */
export const SAIL_SIZE_SHAPES: Readonly<Partial<Record<InstanceSizeClass, {
  readonly vcpuCount: number;
  readonly memoryGib: number;
}>>> = Object.freeze({
  xs: { vcpuCount: 1, memoryGib: 16 },
  sm: { vcpuCount: 1, memoryGib: 16 },
  md: { vcpuCount: 2, memoryGib: 16 },
  lg: { vcpuCount: 4, memoryGib: 16 },
  xl: { vcpuCount: 8, memoryGib: 16 },
  '2xl': { vcpuCount: 16, memoryGib: 32 },
  '3xl': { vcpuCount: 32, memoryGib: 64 },
});

export const sailRegions: RegionResolver<SailMetadataConfig> = {
  support: (_config, options) => options?.snapshotId
    ? { placement: 'unknown', regions: {}, reason: 'A Sail checkpoint restore does not accept a region.' }
    : { placement: 'selectable', regions: { 'us-west': ['us-west'], 'us-east': ['us-east'] } },
  nativeOptions: region => ({ region }),
};

export const sailSizes: InstanceSizeResolver<SailMetadataConfig> = (_config, profile, options) => {
  const field = ['vcpuCount', 'memoryGib', 'memoryLimitGib'].find((key) => options?.[key] !== undefined);
  if (field) throw new InstanceSizeError('conflict', `cannot combine sizeClass with ${field}`);
  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A Sail checkpoint restore keeps the checkpoint\'s vCPU and memory limits; drop snapshotId to boot a standard size.',
    };
  }
  const shape = SAIL_SIZE_SHAPES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `Sail has no ${profile.sizeClass} shape.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { vcpuCount: shape.vcpuCount, memoryGib: shape.memoryGib },
    resolved: { vcpus: shape.vcpuCount, memoryMiB: shape.memoryGib * 1024 },
  };
};

// Unbounded: `maxLifetimeSeconds` is sent only for a create `timeout` ("Omit for
// unlimited lifetime", @sailresearch/sdk native/index.d.ts `CreateSailboxRequest`;
// "Omit the option for no fixed lifetime. It also works when creating a Sailbox
// from a checkpoint", https://docs.sailresearch.com/sailboxes-lifecycle#limit-the-lifetime).
// Sailboxes have "infinite runtimes" on every plan (https://docs.sailresearch.com/sailboxes).
// Idle termination (`terminateAfterIdleSeconds`) is opt-in and never sent, and
// autosleep is turned off on every create path (`autoSleep: { automatic: false }`
// on a fresh create, `setAutoSleep` after a checkpoint restore); "`never` keeps
// the Sailbox running until you sleep, pause, or terminate it yourself"
// (https://docs.sailresearch.com/sailboxes-autosleep).
export const sailLifetime = { unbounded: true } as const;

// Unknown: `sandbox.run` streams the command through the native client and sends
// `timeoutSeconds` ("Wall-clock limit in seconds before the server kills the
// command", @sailresearch/sdk 0.18.2 native/index.d.ts `ExecStartOptions`) with no
// stated maximum, and nothing says an untimed command runs without limit.
export const sailCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const sailPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A checkpoint saves the Sailbox's memory and disk and leaves it
 * running; `create({ snapshotId })` starts a new Sailbox from it.
 * `/tmp` lives on the root disk, so the whole filesystem is kept.
 */
export const sailSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `sail(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function sailMetadata(config: SailMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config, sailSizes),
    regions: createRegionManager(config, sailRegions),
    sandbox: { lifetime: { ...sailLifetime, extendable: false }, commandLimit: sailCommandLimit, pause: sailPauseCapabilities },
    snapshot: { capabilities: sailSnapshotCapabilities },
  };
}
