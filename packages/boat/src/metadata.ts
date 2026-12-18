/**
 * What Boat declares — sizes, regions, lifetime — without `@boatdev/sdk`.
 * `index.ts` passes these to `defineProvider`; `boatMetadata` is published as
 * `@computesdk/boat/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type { InstanceSizeManager, InstanceSizeResolver, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, PauseCapabilities } from '@computesdk/provider';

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
  /**
   * The account's plan, for the declared lifetime limit (`maxMs`). Without it the trial's
   * limit is declared. Timeouts are sent as given either way.
   */
  lifetimePlan?: BoatLifetimePlan;
}

/** Plans with a published auto-stop limit (see boatLifetime). */
export type BoatLifetimePlan = 'trial' | 'paid';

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
 * Every `timeout` maps to Boat's auto-stop (`ttlSeconds`): "Auto-stop | Default 1 hour. Maximum 30
 * days, or off. Trial: 2 hours maximum" (https://docs.boat.dev/limits).
 */
export const boatLifetime: { readonly maxMs: number; readonly defaultMs: number; readonly maxMsByPlan: Readonly<Record<BoatLifetimePlan, number>> } = {
  maxMs: 7_200_000,
  defaultMs: DEFAULT_LIFETIME_MS,
  maxMsByPlan: { trial: 7_200_000, paid: 2_592_000_000 },
};

/** The lifetime for a config: with `lifetimePlan`, that plan's limit is `maxMs`. */
export function boatLifetimeFor(config: Pick<BoatMetadataConfig, 'lifetimePlan'> = {}): { readonly maxMs: number; readonly defaultMs: number; readonly maxMsByPlan?: Readonly<Record<string, number>> } {
  return lifetimeForPlan('Boat', boatLifetime, config.lifetimePlan);
}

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
    sandbox: { lifetime: { ...boatLifetimeFor(config), extendable: true }, commandLimit: boatCommandLimit, pause: boatPauseCapabilities },
  };
}
