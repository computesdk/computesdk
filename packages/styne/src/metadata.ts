/**
 * What Styne declares — sizes, regions and lifetime — without HTTP/2 client
 * code. `provider.ts` passes these to `defineProvider`; `styneMetadata` is
 * published as `@computesdk/styne/metadata` for callers that only need to
 * price, size or route. Keep client and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface StyneConfig {
  /** Styne API key - falls back to the STYNE_API_KEY environment variable */
  apiKey?: string;
  /** API base URL - falls back to STYNE_API_URL, then https://api.styne.ai */
  apiUrl?: string;
  /** Default sandbox lifetime in milliseconds when `create` gets no `timeout` (the API default is 300000) */
  timeout?: number;
  /** Your Styne plan, so the declared maximum lifetime is that plan's (default: the free tier's hour) */
  lifetimePlan?: 'free' | 'paid';
}

export const DEFAULT_LIFETIME_MS = 300_000;
export const MAX_LIFETIME_MS = 86_400_000;

/** The sandbox sizes `POST /sandboxes` takes as `size`, smallest first. */
export const STYNE_SIZES = ['xsmall', 'small', 'default', 'large', 'xlarge'] as const;
export type StyneSize = (typeof STYNE_SIZES)[number];

/**
 * The shape of each size (https://docs.styne.ai/limits#sandbox-sizes), and the standard size it is. `xs` and `sm` are
 * both `xsmall` (1 vCPU / 2 GiB); sizes end at 16 vCPU, so `3xl` has no Styne size.
 */
export const STYNE_SIZE_SHAPES: Readonly<Partial<Record<InstanceSizeClass, { size: StyneSize; vcpus: number; memoryMiB: number; diskMiB: number }>>> = Object.freeze({
  xs: Object.freeze({ size: 'xsmall', vcpus: 1, memoryMiB: 2048, diskMiB: 52224 }),
  sm: Object.freeze({ size: 'xsmall', vcpus: 1, memoryMiB: 2048, diskMiB: 52224 }),
  md: Object.freeze({ size: 'small', vcpus: 2, memoryMiB: 4096, diskMiB: 52224 }),
  lg: Object.freeze({ size: 'default', vcpus: 4, memoryMiB: 8192, diskMiB: 52224 }),
  xl: Object.freeze({ size: 'large', vcpus: 8, memoryMiB: 16384, diskMiB: 113664 }),
  '2xl': Object.freeze({ size: 'xlarge', vcpus: 16, memoryMiB: 32768, diskMiB: 257024 }),
});

export type SizeUnit = 'vcpus' | 'memoryMiB' | 'diskMiB';

/**
 * The universal CPU, memory and disk fields of `CreateInstanceOptions` that Styne reads, and what each counts. Other
 * providers' fields are left to them, as the options contract asks.
 */
export const SIZE_FIELDS: Readonly<Record<string, SizeUnit>> = Object.freeze({
  vcpus: 'vcpus',
  cpus: 'vcpus',
  memoryMiB: 'memoryMiB',
  memMiB: 'memoryMiB',
  memoryMb: 'memoryMiB',
  diskMiB: 'diskMiB',
  diskMb: 'diskMiB',
});

/** The create options that size a sandbox other than `sizeClass` and `size`, by name. */
export function sizeFieldsIn(options: CreateInstanceOptions = {}): string[] {
  return Object.keys(SIZE_FIELDS).filter((key) => (options as Record<string, unknown>)[key] !== undefined);
}

// Styne's only serving region is `ash` (Ashburn, US East); `ams` is accepted but served in Ashburn.
export const styneRegions: RegionResolver<StyneConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'us-east': ['ash'] } }),
};

// A sandbox is a clone of its template, so it has the template's size: `size` picks one of the five standard
// templates, and a snapshot, an image or another template keeps the size it was made with.
export const styneSizes: InstanceSizeResolver<StyneConfig> = (_config, profile, options) => {
  if (options?.size !== undefined) throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Styne size');
  const raw = sizeFieldsIn(options);
  if (raw.length > 0) throw new InstanceSizeError('conflict', `cannot combine sizeClass with ${raw.join(', ')}`);
  const fixed = options?.snapshotId !== undefined ? 'snapshotId' : options?.image !== undefined ? 'image' : options?.templateId !== undefined ? 'templateId' : undefined;
  if (fixed) {
    return {
      status: 'unsupported',
      reason: `A Styne sandbox started from a ${fixed} keeps the size it was made with; drop ${fixed} to create a standard size.`,
    };
  }
  const shape = STYNE_SIZE_SHAPES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: profile.vcpus > 16
        ? 'The largest Styne size is xlarge, 16 vCPU / 32 GiB.'
        : 'The smallest Styne size is xsmall, 1 vCPU / 2 GiB.',
    };
  }
  return {
    status: 'supported',
    nativeOptions: { size: shape.size },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB: shape.diskMiB },
  };
};

/**
 * The create `timeout` is the sandbox's absolute lifetime, "1 to 86,400 seconds on every plan and trial ... **300
 * seconds when a create leaves it out**", but "An account still on the free tier is held to 3,600 seconds"
 * (https://docs.styne.ai/limits). Without `lifetimePlan`, `maxMs` is the free tier's limit.
 */
export const styneLifetime = {
  maxMs: 3_600_000,
  defaultMs: DEFAULT_LIFETIME_MS,
  maxMsByPlan: { free: 3_600_000, paid: MAX_LIFETIME_MS },
} as const;

/** {@link styneLifetime} for a config: the stated `lifetimePlan`'s maximum when one is set. */
export function styneLifetimeFor(config: StyneConfig = {}) {
  return lifetimeForPlan('styne', styneLifetime, config.lifetimePlan);
}

/**
 * One foreground command streams NDJSON frames over the adapter's own HTTP/2 client
 * (provider.ts `runCommand`), which sets no request limit when the command is untimed (client.ts
 * `timeoutMs` 0); a caller's `timeout` is sent to the API as `timeoutMs` (provider.ts
 * `execRequest`). Styne documents no exec maximum (https://docs.styne.ai/limits), and silence is
 * no evidence of none, so: unknown.
 */
export const styneCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `provider.ts` declares the same. */
export const stynePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Snapshots keep memory, processes and the root filesystem; the source keeps running.
 */
export const styneSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false, fork: true };

/**
 * The provider's declarations for a config, matching `styne(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them.
 */
export function styneMetadata(config: StyneConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'styne',
    sizes: createInstanceSizeManager(config, styneSizes),
    regions: createRegionManager(config, styneRegions),
    sandbox: { lifetime: { ...styneLifetimeFor(config), extendable: true }, pause: stynePauseCapabilities, commandLimit: styneCommandLimit },
    snapshot: { capabilities: styneSnapshotCapabilities },
  };
}
