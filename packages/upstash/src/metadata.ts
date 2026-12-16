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
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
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

// Unbounded with `keepAlive: true` on a paid plan: "the box stays on between
// sessions instead of auto-pausing when idle" (Idle behavior: "Stays on";
// node_modules/@upstash/box/docs/overall/keep-alive.mdx,
// https://upstash.com/docs/box/overall/keep-alive). Keep-alive needs a paid
// plan ("On the free plan, creating a box with `keepAlive: true` fails with a
// `403`"). Without it a box with no active commands auto-pauses "after 1 hour
// on the free plan and 6 hours on paid plans" (files kept, processes not;
// docs/overall/how-it-works.mdx), so `create` turns keep-alive on when the
// requested timeout is longer than that 6 h idle window. An ephemeral box
// (`ephemeral: true`) is capped at its `ttl`, "Max 259200 (3 days)"
// (EphemeralBoxConfig.ttl); a longer ephemeral request is refused.
export const upstashLifetime = { unbounded: true } as const;

/**
 * The provider's declarations for a config, matching `upstash(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function upstashMetadata(config: UpstashConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'upstash',
    sizes: createInstanceSizeManager(config, upstashSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...upstashLifetime, extendable: false }, pause: upstashPauseCapabilities },
  };
}
