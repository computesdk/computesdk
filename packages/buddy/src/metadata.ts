/**
 * What Buddy declares — sizes and regions — without `@buddy-works/sandbox-sdk`.
 * `index.ts` passes these to `defineProvider`; `buddyMetadata` is published as
 * `@computesdk/buddy/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit, LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export const PROVIDER = 'buddy' as const;

/**
 * Buddy installation, in the spelling its tunnel API uses. Each installation is
 * a separate deployment with its own API host, workspaces and tokens — `US` is
 * not a placement hint within one API.
 */
export type BuddyRegion = 'US' | 'EU';

/** Tunnel protocol. Only `HTTP` yields a public `endpoint_url`. */
export type BuddyTunnelType = 'HTTP' | 'TLS' | 'TCP' | 'SSH';

/**
 * Buddy resource preset, `"{vCPU}x{RAM in GB}"`. RAM is always 2 GB per vCPU.
 */
export type BuddyResources =
  | '1x2' | '2x4' | '3x6' | '4x8' | '5x10' | '6x12'
  | '7x14' | '8x16' | '9x18' | '10x20' | '11x22' | '12x24';

/** A port to expose publicly. A bare number means `{ port, type: 'HTTP' }`. */
export interface BuddyPort {
  port: number;
  /** Tunnel name. Becomes the first label of the public hostname. */
  name?: string;
  type?: BuddyTunnelType;
  region?: BuddyRegion;
}

export type BuddyPortInput = number | BuddyPort;

export interface BuddyConfig {
  /** API token with the `SANDBOX_MANAGE` scope. Falls back to `BUDDY_TOKEN`. */
  token?: string;
  /** Workspace domain. Falls back to `BUDDY_WORKSPACE`. */
  workspace?: string;
  /** Project the sandboxes belong to. Falls back to `BUDDY_PROJECT`. */
  project?: string;
  /** Base OS image — `'ubuntu:24.04'` (default) or `'ubuntu:22.04'`. */
  os?: string;
  /** Resource preset. Buddy's own default applies when omitted. */
  resources?: BuddyResources;
  /**
   * Buddy installation to use. Selects both the API host and where tunnels
   * terminate. Defaults to `'US'`. A token is only valid on its own
   * installation.
   */
  region?: BuddyRegion;
  /**
   * Inactivity in milliseconds after which Buddy stops a sandbox (disk kept;
   * endpoint traffic wakes it, a command does not). Default one hour.
   */
  idleTimeout?: number;
  /** @deprecated Buddy's timeout is an inactivity stop, not a lifetime: use `idleTimeout`. */
  timeout?: number;
  /** Ports to expose on every sandbox this provider creates. */
  ports?: BuddyPortInput[];
  /** API base URL. Overrides `region` — set it for on-premise installations. */
  apiUrl?: string;
}

/** Buddy API hosts per installation, matching `@buddy-works/sandbox-sdk`'s `API_URLS`. */
export const BUDDY_API_URLS: Readonly<Record<BuddyRegion, string>> = Object.freeze({
  US: 'https://api.buddy.works',
  EU: 'https://api.eu.buddy.works',
});

export function apiUrlForRegion(region: BuddyRegion): string {
  return BUDDY_API_URLS[region];
}

/** Buddy gives every sandbox a 50 GB disk; it is not configurable. */
export const BUDDY_DISK_MIB = 50 * 1024;

/**
 * Smallest `resources` preset (`{vCPU}x{RAM GB}`, 1x2 through 12x24) whose vCPU
 * puts it in each standard size. `xs` takes 1x2 (extra RAM); 12x24 has too few
 * vCPU for `2xl`.
 */
export const BUDDY_SIZE_PRESETS: Readonly<Partial<Record<InstanceSizeClass, BuddyResources>>> = Object.freeze({
  xs: '1x2',
  sm: '1x2',
  md: '2x4',
  lg: '4x8',
  xl: '8x16',
});

export const buddyRegions: RegionResolver<BuddyConfig> = {
  support: config => {
    const apiUrl = config.apiUrl?.replace(/\/+$/, '') ?? apiUrlForRegion(config.region ?? 'US');
    if (apiUrl === apiUrlForRegion('US')) return { placement: 'per-account', regions: { us: ['US'] } };
    if (apiUrl === apiUrlForRegion('EU')) return { placement: 'per-account', regions: { eu: ['EU'] } };
    return { placement: 'per-account', regions: {} };
  },
  catalog: () => ({ placement: 'per-account', regions: { us: ['US'], eu: ['EU'] } }),
};

export const buddySizes: InstanceSizeResolver<BuddyConfig> = (_config, profile) => {
  const preset = BUDDY_SIZE_PRESETS[profile.sizeClass];
  if (!preset) {
    return {
      status: 'unsupported',
      reason: `Buddy's largest preset is 12x24 (12 vCPU / 24 GB RAM), below ${profile.sizeClass} (${profile.vcpus} vCPU / ${profile.memoryMiB} MiB).`,
    };
  }
  const [vcpus, memoryGb] = preset.split('x').map(Number);
  return {
    status: 'supported',
    nativeOptions: { resources: preset },
    resolved: { vcpus, memoryMiB: memoryGb * 1024, diskMiB: BUDDY_DISK_MIB },
  };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const buddyPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * No fixed runtime cap: Buddy "does not delete Sandboxes on a fixed schedule";
 * its only automatic stop is `timeout`, "the number of seconds of inactivity
 * after which it stops automatically" (https://buddy.works/docs/sandboxes/lifecycle.md).
 * That idle stop (disk kept) is not a lifetime cap, so a create `timeout` is not sent.
 */
export const buddyLifetime = { unbounded: true } as const;

// Untimed foreground commands use `POST .../exec`, which stops waiting after 60 s; timed ones use
// `execs`, which Buddy stops after 90 minutes (commands.ts header, Buddy sandbox API docs).
export const buddyCommandLimit: DeclaredCommandLimit = { maxMs: 5_400_000, defaultMs: 60_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A restore boots a new sandbox from the whole root disk; processes and
 * the `/dev/shm` tmpfs are not kept. The source keeps running.
 */
export const buddySnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * The provider's declarations for a config, matching `buddy(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function buddyMetadata(config: BuddyConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config, buddySizes),
    regions: createRegionManager(config, buddyRegions),
    sandbox: { lifetime: { ...buddyLifetime, extendable: false }, commandLimit: buddyCommandLimit, pause: buddyPauseCapabilities },
    snapshot: { capabilities: buddySnapshotCapabilities },
  };
}
