/**
 * What Amber declares — sizes, regions, lifetime — without the Door transport
 * client. `index.ts` passes these to `defineProvider`; `amberMetadata` is
 * published as `@computesdk/amber/metadata` for callers that only need to
 * price, size or route.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, InstanceSizeResolver, LifetimeCapabilities, RegionManager } from '@computesdk/provider';

export interface AmberPerson {
  name: string;
  home: string;
}

export interface AmberConfig {
  /** API key. Falls back to AMBER_API_KEY, then ~/.amber/key. */
  apiKey?: string;
  /** Amber site URL. Falls back to AMBER_SITE_URL, ~/.amber/door, then production. */
  siteUrl?: string;
  /** Alias for siteUrl. */
  baseUrl?: string;
  /**
   * Default network posture. Omit for Amber's private model-gateway-only network. `none` gives the
   * sandbox no network at all, and `public` gives it the public internet.
   */
  network?: 'none' | 'default' | 'public';
  /** Default sandbox size. ComputeSDK create calls can override it. */
  size?: 'mu' | 's' | 'm' | 'l';
  /** Default sandbox lease in seconds. Null creates a persistent sandbox. */
  ttlSeconds?: number | null;
  /** Control-plane, Door, and command timeout in milliseconds. */
  timeout?: number;
  /** Background Door sessions per sandbox. Defaults to 1, or 0 when tracking more than 32 sandboxes. */
  prewarmSessions?: number;
  /**
   * Whether a new client dials its site at once, so the TCP and TLS handshake can overlap the work before its first
   * call. Defaults to true for the production site only: a lookup of any other name could hold Node open while it waits.
   */
  prewarmSite?: boolean;
  /**
   * Default provisioned Linux username, with home /home/<user>. `root` provisions no user of its own: it runs every
   * command that is not in the background as root (CRW-54), in the box's home directory unless the command names one.
   */
  user?: string;
  /** Default non-root user and home directory created inside new microVMs (`null` keeps `agent`). */
  person?: AmberPerson | null;
  /** Test and staging override for the pinned placement signing keys. */
  passPubkeys?: string;
}

const UNSUPPORTED_LARGE_SIZE = 'Amber Level 0 max discrete microVM size is l (8 vCPUs / 16 GiB).';
const SHAPES = {
  mu: { vcpus: 1, memoryMiB: 2_048 },
  s: { vcpus: 2, memoryMiB: 4_096 },
  m: { vcpus: 4, memoryMiB: 8_192 },
  l: { vcpus: 8, memoryMiB: 16_384 },
} as const;

export const amberSizes: InstanceSizeResolver<AmberConfig> = (_config, profile) => {
  const native = profile.sizeClass === 'xs' || profile.sizeClass === 'sm'
    ? 'mu'
    : profile.sizeClass === 'md'
      ? 's'
      : profile.sizeClass === 'lg'
        ? 'm'
        : profile.sizeClass === 'xl'
          ? 'l'
          : undefined;
  if (!native) return { status: 'unsupported', reason: UNSUPPORTED_LARGE_SIZE };
  return { status: 'supported', nativeOptions: { size: native }, resolved: SHAPES[native] };
};

export const amberLifetime = { defaultMs: 3_600_000, maxMs: 604_800_000 } as const;

/**
 * The provider's declarations for a config, matching `amber(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the transport client.
 */
export function amberMetadata(config: AmberConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'amber',
    sizes: createInstanceSizeManager(config, amberSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...amberLifetime, extendable: true } },
  };
}
