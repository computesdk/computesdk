/**
 * What Boat declares — sizes, regions, lifetime — without `@boatdev/sdk`.
 * `index.ts` passes these to `defineProvider`; `boatMetadata` is published as
 * `@computesdk/boat/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { DeclaredLifetime, InstanceSizeManager, InstanceSizeResolver, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, PauseCapabilities } from '@computesdk/provider';

export interface BoatPreviewDefaults {
  public?: boolean;
  localhost?: boolean;
  title?: string;
}

/** Subset of `BoatConfig` without `@boatdev/sdk` types. */
export interface BoatMetadataConfig {
  /** Falls back to BOAT_API_KEY. */
  apiKey?: string;
  /** Falls back to BOAT_API_BASE, then https://boat.dev/api/v1. */
  baseURL?: string;
  /** Default sandbox lifetime in milliseconds. Boat defaults to one hour. */
  timeout?: number;
  /** Provisioning deadline in milliseconds (default: 300000). */
  readyTimeout?: number;
  /** Native defaults, including type, environment, noEnv, and from. */
  createOptions?: { from?: unknown };
  /** Named snapshot save deadline in milliseconds (default: 600000). */
  snapshotTimeout?: number;
  /** Default HTTPS preview settings. */
  preview?: BoatPreviewDefaults;
}

/**
 * Auto-stop the adapter sets when neither the create nor the config gives a lifetime: Boat's own
 * one-hour default (@boatdev/sdk 1.17.0 src/models/ForkRequest.ts:85 "Omit for the 1 hour default").
 */
export const DEFAULT_LIFETIME_MS = 3_600_000;

/** docs.boat.dev/machines: vCPU / GB and GB of disk for your files per machine type. xlarge needs Boat's $100/month plan. */
const BOAT_SIZE_TYPES: Partial<Record<string, { type: string; diskGb: number }>> = {
  md: { type: 'small', diskGb: 51 },
  lg: { type: 'default', diskGb: 51 },
  xl: { type: 'large', diskGb: 111 },
  '2xl': { type: 'xlarge', diskGb: 251 },
};

export const boatSizes: InstanceSizeResolver<BoatMetadataConfig> = (config, profile, options) => {
  if ((options as { type?: unknown } | undefined)?.type !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Boat type');
  }
  const from = options?.snapshotId ?? options?.templateId ?? (options as { from?: unknown } | undefined)?.from ?? config.createOptions?.from;
  if (from !== undefined) {
    return { status: 'unsupported', reason: 'A Boat fork or template keeps its source machine type; drop snapshotId/templateId/from (including createOptions.from) to create a standard size.' };
  }
  const machine = BOAT_SIZE_TYPES[profile.sizeClass];
  if (!machine) {
    return { status: 'unsupported', reason: `Boat machine types are small (2/4), default (4/8), large (8/16) and xlarge (16/32 GB); ${profile.sizeClass} matches none.` };
  }
  return {
    status: 'supported',
    nativeOptions: { type: machine.type },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: Math.floor((machine.diskGb * 1e9) / 2 ** 20) },
  };
};

/**
 * Boat's auto-stop (`ttlSeconds`) archives the sandbox, but it is optional and has no published cap:
 * `null` disables it (@boatdev/sdk 1.17.0 src/models/CreateSandboxRequest.ts:51 "`null` disables
 * auto-stop"; UpdateSandboxRequest.ts:35 sets the deadline to now + ttlSeconds with no maximum). Only
 * gifted fair-use accounts carry a `maxTtlSeconds` (LimitsFieldsGiftLimit.ts:33), and CI sandboxes
 * (`ci: true`, CreateSandboxRequest.ts:87) cap it at 6 hours. Any requested `timeout` maps to that
 * TTL, so a standard sandbox can run as long as asked.
 */
export const boatLifetime: DeclaredLifetime = { unbounded: true, defaultMs: DEFAULT_LIFETIME_MS };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const boatPauseCapabilities: PauseCapabilities = { memory: false };

// Foreground commands start detached (no `timeoutSeconds`) and follow the output stream, reconnecting
// every 10 min (@boatdev/sdk runCommand/followCommand, src/boat-helpers.ts). Boat caps synchronous
// commands at 600 s (docs/BoatApi.md `command`) but states no limit for detached ones.
export const boatCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * The provider's declarations for a config, matching `boat(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without `@boatdev/sdk`.
 */
export function boatMetadata(config: BoatMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'boat',
    sizes: createInstanceSizeManager(config, boatSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...boatLifetime, extendable: true }, commandLimit: boatCommandLimit, pause: boatPauseCapabilities },
  };
}
