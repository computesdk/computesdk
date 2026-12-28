import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
  type DeclaredCommandLimit,
  type InstanceSizeManager,
  type InstanceSizeResolver,
  type LifetimeCapabilities,
  type PauseCapabilities,
  type RegionManager,
} from '@computesdk/provider';

export type HouseSize = 'small' | 'default' | 'large' | 'xlarge';

export interface HouseMetadataConfig {
  createOptions?: { size?: HouseSize; from_snapshot?: string };
}

const HOUR_MS = 60 * 60 * 1000;

/** Sizes from https://docs.house.dev/houses#sizes. Disk is in GB. */
const SIZES: Record<string, { size: HouseSize; diskGb: number }> = {
  md: { size: 'small', diskGb: 55 },
  lg: { size: 'default', diskGb: 55 },
  xl: { size: 'large', diskGb: 115 },
  '2xl': { size: 'xlarge', diskGb: 255 },
};

export const houseSizes: InstanceSizeResolver<HouseMetadataConfig> = (config, profile, options) => {
  if (options?.size !== undefined) {
    throw new InstanceSizeError('conflict', 'Pass either sizeClass or size, not both.');
  }
  if (options?.snapshotId ?? config.createOptions?.from_snapshot) {
    return { status: 'unsupported', reason: 'A house started from a snapshot takes the size it was saved with. Pass size to get a bigger one.' };
  }
  const match = SIZES[profile.sizeClass];
  if (!match) {
    return { status: 'unsupported', reason: `House has no ${profile.vcpus} vCPU size. It has 2, 4, 8 and 16.` };
  }
  return {
    status: 'supported',
    nativeOptions: { size: match.size },
    resolved: {
      vcpus: profile.vcpus,
      memoryMiB: profile.memoryMiB,
      diskMiB: Math.floor((match.diskGb * 1e9) / 2 ** 20),
    },
  };
};

/**
 * A house stops an hour after it starts unless told otherwise. A timer can be 30 days at most.
 * https://docs.house.dev/houses#auto-stop
 */
export const houseLifetime = { maxMs: 30 * 24 * HOUR_MS, defaultMs: HOUR_MS } as const;

/** Stopping a house keeps its disk. Processes and memory are gone. https://docs.house.dev/cli/stop */
export const housePauseCapabilities: PauseCapabilities = { memory: false };

/** Commands have no time limit of their own: https://docs.house.dev/cli/exec (`--timeout`, default 0, no limit). */
export const houseCommandLimit: DeclaredCommandLimit = { unbounded: true };

/** What the provider declares, for callers that only need sizes and limits. */
export function houseMetadata(config: HouseMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime: LifetimeCapabilities;
    readonly commandLimit: DeclaredCommandLimit;
    readonly pause: PauseCapabilities;
  };
} {
  return {
    name: 'house',
    sizes: createInstanceSizeManager(config, houseSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...houseLifetime, extendable: true },
      commandLimit: houseCommandLimit,
      pause: housePauseCapabilities,
    },
  };
}
