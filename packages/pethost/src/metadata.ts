/**
 * What Pethost declares — sizes, regions, lifetime — without `pethost`.
 * `index.ts` passes these to `defineProvider`; `pethostMetadata` is published as
 * `@computesdk/pethost/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

/** Subset of `PethostConfig` without `pethost` SDK types. */
export interface PethostMetadataConfig {
  /** API token. Falls back to PETHOST_TOKEN. */
  token?: string;
  /** The workspace of sandboxes, by id or name. Falls back to PETHOST_WORKSPACE. */
  workspace?: string;
  /** API address. Falls back to PETHOST_URL, then https://console.pethost.dev. */
  baseUrl?: string;
  /** Template a sandbox starts from when create names none. Default: Pethost's `base`. */
  template?: string;
  /** Size of new sandboxes: SMALL, DEFAULT, LARGE or XLARGE. */
  size?: unknown;
  /** Lifetime in milliseconds: deletes a sandbox this long after its create (lifecycle.deleteAfterSeconds). */
  timeout?: number;
  /** Idle timeout in milliseconds (lifecycle.deleteAfterIdleSeconds). */
  idleTimeout?: number;
  /** Deletes a sandbox this many seconds after its create; `timeout` wins when both are set. */
  deleteAfterSeconds?: number;
  /** Who commands run as when a command names none. */
  user?: string;
  /** Native settings for every create. */
  settings?: unknown;
}

/** Each size as Pethost runs it (SMALL to XLARGE), by the standard size it serves. */
export const PETHOST_SIZES: Partial<Record<string, { size: 'SMALL' | 'DEFAULT' | 'LARGE' | 'XLARGE'; vcpus: number; memoryMiB: number; diskMiB: number }>> = {
  md: { size: 'SMALL', vcpus: 2, memoryMiB: 4096, diskMiB: 10240 },
  lg: { size: 'DEFAULT', vcpus: 4, memoryMiB: 8192, diskMiB: 20480 },
  xl: { size: 'LARGE', vcpus: 8, memoryMiB: 16384, diskMiB: 40960 },
  '2xl': { size: 'XLARGE', vcpus: 16, memoryMiB: 32768, diskMiB: 81920 },
};

// https://pethost.dev/sandboxes/ (FAQ, "Where do sandboxes run?"): one region, in the EU.
export const pethostRegions: RegionResolver<PethostMetadataConfig> = {
  support: () => ({ placement: 'fixed', regions: { eu: ['eu'] } }),
};

export const pethostSizes: InstanceSizeResolver<PethostMetadataConfig> = (_config, profile) => {
  const size = PETHOST_SIZES[profile.sizeClass];
  if (!size) {
    return { status: 'unsupported', reason: `Pethost sizes are SMALL (2 vCPU / 4 GiB), DEFAULT (4/8), LARGE (8/16) and XLARGE (16/32); ${profile.sizeClass} matches none.` };
  }
  return {
    status: 'supported',
    nativeOptions: { size: size.size },
    resolved: { vcpus: size.vcpus, memoryMiB: size.memoryMiB, diskMiB: size.diskMiB },
  };
};

/**
 * No cap: lifecycle.deleteAfterSeconds is "Absent = never in createSandbox" and "0 = never"
 * (pethost SDK 0.11.1, dist/sandboxes/index.d.ts `LifecycleInput.deleteAfterSeconds`; a uint32 of
 * seconds when set). `timeout` maps to it; without one the sandbox runs until deleted, unless its
 * template sets one. No default applied here.
 */
export const pethostLifetime = { unbounded: true } as const;

/**
 * One foreground command: `timeoutSeconds` "Kills it after this long. Absent = never" (pethost SDK
 * 0.11.1, dist/sandboxes/index.d.ts `RunCommandRequest.timeoutSeconds`), and run() in commands.ts
 * follows a long command over `watchCommand`'s stream rather than one buffered request. But that stream
 * fails after five minutes with nothing received (dist/transport/exchange.js `quietMs = 300_000`), and
 * run() then stops the command; Pethost does not say whether it sends anything while a command is
 * silent. So the limit is unknown.
 */
export const pethostCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const pethostPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Snapshots and templates are both Pethost templates: a sandbox's disk and settings saved as a
 * version, `name@version`, which any number of sandboxes start from on any server. The source
 * runs on; memory and processes are not kept (pause keeps those).
 */
export const pethostSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  // A new version is SAVING until it is uploaded; create starts only from a READY one.
  readiness: 'eventual',
};

/**
 * The provider's declarations for a config, matching `pethost(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.pause` and `snapshot.capabilities`, built the same
 * way `defineProvider` builds them, without the SDK.
 */
export function pethostMetadata(config: PethostMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'pethost',
    sizes: createInstanceSizeManager(config, pethostSizes),
    regions: createRegionManager(config, pethostRegions),
    sandbox: { lifetime: { ...pethostLifetime, extendable: true }, pause: pethostPauseCapabilities, commandLimit: pethostCommandLimit },
    snapshot: { capabilities: pethostSnapshotCapabilities },
  };
}
