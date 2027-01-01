/** InstaBox declarations shared by the adapter and metadata-only consumers. */
import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type { InstanceSizeResolver, SnapshotCapabilities } from '@computesdk/provider';

export interface InstaboxConfig {
  /** InstaBox API key, defaulting to INSTABOX_API_KEY. */
  apiKey?: string;
  /** API base URL, defaulting to INSTABOX_API_URL or https://api.instabox.sh. */
  apiUrl?: string;
  /** The Free plan has the shortest continuous run limit. */
  lifetimePlan?: 'free';
}

export function instaboxLifetime(config: InstaboxConfig) {
  return { ...lifetimeForPlan('instabox', { maxMs: 7_200_000, maxMsByPlan: { free: 7_200_000 } }, config.lifetimePlan), extendable: false };
}

export const instaboxPause = { memory: true } as const;
export const instaboxCommandLimit = { maxMs: 600_000, defaultMs: 60_000 } as const;

// Standard hosted CPU / MiB pairs. Workspace allowedSpecs determines eligibility.
export const INSTABOX_SIZES: Readonly<Record<string, Readonly<{ vcpus: number; memMiB: number }>>> = Object.freeze({
  md: Object.freeze({ vcpus: 2, memMiB: 4096 }),
  lg: Object.freeze({ vcpus: 4, memMiB: 8192 }),
  xl: Object.freeze({ vcpus: 8, memMiB: 16384 }),
  '2xl': Object.freeze({ vcpus: 16, memMiB: 32768 }),
  '3xl': Object.freeze({ vcpus: 32, memMiB: 65536 }),
});

export const instaboxSizes: InstanceSizeResolver<InstaboxConfig> = (_config, profile, options) => {
  if (options?.vcpus !== undefined || options?.memMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native InstaBox vcpus/memMiB fields');
  }
  const shape = INSTABOX_SIZES[profile.sizeClass];
  return shape
    ? { status: 'supported', nativeOptions: { ...shape }, resolved: { vcpus: shape.vcpus, memoryMiB: shape.memMiB } }
    : { status: 'unsupported', reason: `InstaBox has no ${profile.sizeClass} size; its smallest standard shape is 2 vCPU / 4 GiB.` };
};

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A snapshot keeps the machine's system disk and /data, not its memory or running programs. A running machine
 * is saved live and keeps running; the snapshot is `pending` until saved, so wait with waitUntilReady().
 */
export const instaboxSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' };

export function instaboxMetadata(config: InstaboxConfig = {}) {
  return {
    name: 'instabox',
    sizes: createInstanceSizeManager(config, instaboxSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: instaboxLifetime(config), commandLimit: instaboxCommandLimit, pause: instaboxPause },
    snapshot: { capabilities: instaboxSnapshotCapabilities },
  };
}
