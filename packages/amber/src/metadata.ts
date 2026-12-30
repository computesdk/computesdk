/**
 * What Amber declares — sizes, regions, lifetime — without the Door transport
 * client. `index.ts` passes these to `defineProvider`; `amberMetadata` is
 * published as `@computesdk/amber/metadata` for callers that only need to
 * price, size or route.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  DeclaredLifetime,
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit, LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider';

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

/** The lease a sandbox gets when neither the create's `timeout` nor the config's `ttlSeconds` sets one. */
export const AMBER_DEFAULT_LEASE_MS = 3_600_000;
/**
 * Longest single lease Amber takes: `ttl_seconds` is 1 to 604800, or null for no end
 * (https://sandbox.agent.cloud/guide.md, "Leases and TTL"; client.ts `extendLease`). Longer lifetimes
 * create a sandbox with no lease.
 */
export const AMBER_MAX_LEASE_MS = 604_800_000;

/**
 * Amber never has to end a sandbox: "Pass `ttlSeconds: null` for a box that stays until you delete it", and a
 * lease can be renewed without limit (https://sandbox.agent.cloud/guide.md, "Leases and TTL"). So the lifetime is
 * unbounded; a `timeout` up to 7 days becomes the box's lease, and a longer one a box with no lease, which the
 * platform ends. `defaultMs` follows the config's `ttlSeconds` (one hour when unset, none when null).
 */
export function amberLifetimeFor(config: AmberConfig = {}): DeclaredLifetime {
  const ttl = config.ttlSeconds;
  if (ttl === null) return { unbounded: true };
  return { unbounded: true, defaultMs: typeof ttl === 'number' && ttl > 0 ? ttl * 1_000 : AMBER_DEFAULT_LEASE_MS };
}

/** The lifetime of a provider built with the default config. */
export const amberLifetime: DeclaredLifetime = amberLifetimeFor();

/**
 * What survives `pause`/`resume`: a paused (suspended) box "keeps its memory and files, and the next command wakes
 * it as it was" (https://sandbox.agent.cloud). `index.ts` declares the same.
 */
export const amberPauseCapabilities: PauseCapabilities = { memory: true };

/** A `timeout` (ms) as an Amber lease: whole seconds rounded up, or null (no end) beyond the longest lease. */
export function amberLeaseSeconds(ms: number): number | null {
  return ms > AMBER_MAX_LEASE_MS ? null : Math.max(1, Math.ceil(ms / 1_000));
}

// A command with no timeout runs until it ends: exec streams frames and sets no stream deadline
// when untimed (AmberClient.exec in client.ts, `timeoutMs: null`); only 90 s of silence drops it,
// and the host sends a keepalive every 30 s (README.md "A command with no timeout runs until it ends").
export const amberCommandLimit: DeclaredCommandLimit = { unbounded: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A fork clones the source's disk while the source pauses briefly, and boots the copy: files survive a restore,
 * running processes do not, and neither do the RAM-backed mounts.
 */
export const amberSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp', '/run', '/dev/shm'],
  fork: true,
  readiness: 'immediate',
};

/**
 * The provider's declarations for a config, matching `amber(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the transport client.
 */
export function amberMetadata(config: AmberConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'amber',
    sizes: createInstanceSizeManager(config, amberSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...amberLifetimeFor(config), extendable: true }, commandLimit: amberCommandLimit, pause: amberPauseCapabilities },
    snapshot: { capabilities: amberSnapshotCapabilities },
  };
}
