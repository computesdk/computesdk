/**
 * What Upstash Box declares — sizes — without `@upstash/box`.
 * `index.ts` passes these to `defineProvider`; `upstashMetadata` is published
 * as `@computesdk/upstash/metadata` for callers that only need to price, size
 * or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeResources,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

/**
 * Upstash-specific configuration options
 */
export interface UpstashConfig {
  /** Upstash Box API key - if not provided, will fallback to UPSTASH_BOX_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'node', 'python') */
  runtime?: string;
  /** Upstash Box SDK request timeout in milliseconds (the SDK defaults to 600000) */
  timeout?: number;
}

export type UpstashBoxSize = 'small' | 'medium' | 'large';

/**
 * Upstash Box `size` per standard size class, with the tier's listed shape
 * (https://upstash.com/pricing/box): small 2 vCPU / 4 GB / 10 GB disk,
 * medium 4 / 8 / 20, large 8 / 16 / 30.
 */
export const UPSTASH_BOX_SIZES: Readonly<Partial<Record<InstanceSizeClass, { size: UpstashBoxSize; resolved: InstanceSizeResources }>>> = {
  md: { size: 'small', resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 10240 } },
  lg: { size: 'medium', resolved: { vcpus: 4, memoryMiB: 8192, diskMiB: 20480 } },
  xl: { size: 'large', resolved: { vcpus: 8, memoryMiB: 16384, diskMiB: 30720 } },
};

export const upstashSizes: InstanceSizeResolver<UpstashConfig> = (_config, profile) => {
  const tier = UPSTASH_BOX_SIZES[profile.sizeClass];
  if (!tier) {
    const why = profile.vcpus < 2
      ? 'its smallest size is small (2 vCPU / 4 GB)'
      : 'its largest size is large (8 vCPU / 16 GB)';
    return {
      status: 'unsupported',
      reason: `Upstash Box has no ${profile.sizeClass} size (${profile.vcpus} vCPU / ${profile.memoryMiB} MiB): ${why}. Use md, lg or xl.`,
    };
  }
  return { status: 'supported', nativeOptions: { size: tier.size }, resolved: tier.resolved };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const upstashPauseCapabilities: PauseCapabilities = { memory: false, createOptions: { ephemeral: false } };

// Unbounded: a full box (the default) has no lifetime setting; its states are
// creating, idle, running, paused, error and deleted, an idle one only pauses
// (files kept) and "can be resumed days or even weeks later"
// (https://upstash.com/docs/box/overall/how-it-works). An ephemeral box
// (`ephemeral: true`) ends at its `ttl`, "Max 259200 (3 days)"
// (EphemeralBoxConfig.ttl in @upstash/box).
export const upstashLifetime = { unbounded: true } as const;

// `box.exec.command` is one buffered POST /v2/box/{id}/exec through Node fetch
// (@upstash/box 0.8.3 dist/client.js `_execCommand`, `_request`), aborted at the
// SDK `timeout` (600 s default) but cut first by Node fetch's 300 s. The adapter
// sends no per-command timeout.
export const upstashCommandLimit: DeclaredCommandLimit = { maxMs: 300_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Restores keep the root filesystem, except tmpfs mounts (/var/tmp, /var/cache, /var/log, /root, /run, /dev/shm).
 */
export const upstashSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * The provider's declarations for a config, matching `upstash(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function upstashMetadata(config: UpstashConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'upstash',
    sizes: createInstanceSizeManager(config, upstashSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...upstashLifetime, extendable: false }, commandLimit: upstashCommandLimit, pause: upstashPauseCapabilities },
    snapshot: { capabilities: upstashSnapshotCapabilities },
  };
}
