/**
 * What Tuist declares (operating systems, sizes, lifetime, command limit,
 * pause and snapshots) without the API client. `index.ts` passes these to `defineProvider`; `tuistMetadata` is
 * published as `@computesdk/tuist/metadata` for callers that only need to
 * price, size or route. Keep SDK runtime imports out of this file.
 */

import { createInstanceSizeManager, createOsManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceOsManager,
  InstanceOsResolver,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeSupport,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider';

export type TuistPlatform = 'linux' | 'darwin';

export interface TuistConfig {
  /** Account token with the `account:sandboxes:write` scope. Defaults to `TUIST_TOKEN`. */
  token?: string;
  /** Handle of the account that owns the sandboxes. Defaults to `TUIST_ACCOUNT_HANDLE`. */
  accountHandle?: string;
  /** Tuist server. Defaults to `TUIST_URL`, then `https://tuist.dev`. */
  baseUrl?: string;
  /** Platform of new sandboxes when the create options don't pick one. Defaults to `linux`. */
  platform?: TuistPlatform;
  /**
   * Whether create and resume wait up to about 25 seconds in the server for
   * a host or the account's limit to free up. Defaults to `false`: a busy
   * fleet answers 503 and a limit 429 at once, so ComputeSDK can fall back
   * to another provider.
   */
  waitForCapacity?: boolean;
  /** Custom fetch implementation, for example for tests. */
  fetch?: typeof fetch;
}

export const MIN_LIFETIME_SECONDS = 300;
export const MAX_LIFETIME_SECONDS = 86_400;
export const DEFAULT_LIFETIME_SECONDS = 7_200;

/** Linux shapes by vCPU; the API takes 2, 4 and 8 vCPUs with 4, 8 and 16 GiB. */
const LINUX_SHAPES: Record<number, number> = { 2: 4096, 4: 8192, 8: 16384 };
/** macOS sandboxes hold a whole 8-core VM with 8, 16 or 24 GiB. */
const DARWIN_VCPUS = 8;
const LINUX_WORKSPACE_MIB = 10 * 1024;

/**
 * The platform a create boots: the standard `os` when given, then the native
 * `platform`, then options only macOS takes, then the config's default.
 */
export function platformOf(config: TuistConfig, options?: CreateInstanceOptions): TuistPlatform {
  if (options?.os === 'macos') return 'darwin';
  if (options?.os === 'linux') return 'linux';
  if (options?.platform === 'linux' || options?.platform === 'darwin') return options.platform;
  if (options?.xcodeVersion !== undefined || options?.osVersion !== undefined || options?.repository !== undefined) return 'darwin';
  return config.platform ?? 'linux';
}

/** Linux Firecracker microVMs and macOS VMs on Apple silicon, both selected with the native `platform`. */
export const tuistOs: InstanceOsResolver<TuistConfig> = {
  supported: (config) => (config.platform === 'darwin' ? ['macos', 'linux'] : ['linux', 'macos']),
  nativeOptions: (os) => ({ platform: os === 'macos' ? 'darwin' : 'linux' }),
};

export const tuistSizes: InstanceSizeResolver<TuistConfig> = (config, profile, options): InstanceSizeSupport => {
  const platform = platformOf(config, options);
  if (options?.vcpus !== undefined || options?.memoryMb !== undefined || options?.guaranteedVcpus !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Tuist vcpus/memoryMb/guaranteedVcpus');
  }
  if (platform === 'darwin') {
    if (profile.vcpus !== DARWIN_VCPUS) {
      return {
        status: 'unsupported',
        reason: `Tuist macOS sandboxes hold a whole ${DARWIN_VCPUS}-vCPU VM, so only xl fits; ${profile.sizeClass} needs ${profile.vcpus} vCPU.`,
      };
    }
    return {
      status: 'supported',
      nativeOptions: { vcpus: DARWIN_VCPUS, memoryMb: profile.memoryMiB },
      resolved: { vcpus: DARWIN_VCPUS, memoryMiB: profile.memoryMiB },
    };
  }
  const memoryMb = LINUX_SHAPES[profile.vcpus];
  if (memoryMb === undefined || memoryMb < profile.memoryMiB) {
    return {
      status: 'unsupported',
      reason: `Tuist Linux sandboxes come in 2, 4 and 8 vCPU with 4, 8 and 16 GiB; ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.`,
    };
  }
  // A Linux sandbox bursts into 16 vCPUs but is only guaranteed a vCPU per
  // 4 GiB unless asked for more, so the class's vCPUs are reserved here.
  return {
    status: 'supported',
    nativeOptions: { vcpus: profile.vcpus, memoryMb, guaranteedVcpus: profile.vcpus },
    resolved: { vcpus: profile.vcpus, memoryMiB: memoryMb, diskMiB: LINUX_WORKSPACE_MIB },
  };
};

/** A sandbox lives 5 minutes to 24 hours (2 hours by default) and can be extended. */
export const tuistLifetime = { defaultMs: DEFAULT_LIFETIME_SECONDS * 1000, maxMs: MAX_LIFETIME_SECONDS * 1000 } as const;

/**
 * One command: `exec` refuses timeouts above ten minutes and is what a command
 * without a timeout gets; a longer one goes through `POST .../commands`, which
 * allows six hours.
 */
export const tuistCommandLimit: DeclaredCommandLimit = { maxMs: 6 * 60 * 60 * 1000, defaultMs: 600_000 };

/** Pausing keeps memory. */
export const tuistPause: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Saving pauses a running sandbox, copies its disks and resumes it; memory and
 * processes are not kept, and a restore is a new sandbox. A snapshot is
 * `saving` until `snapshot.waitUntilReady` sees it `ready`.
 */
export const tuistSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'eventual',
};

export function tuistMetadata(config: TuistConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly os: InstanceOsManager;
  readonly sandbox: { readonly lifetime: LifetimeCapabilities; readonly commandLimit: DeclaredCommandLimit; readonly pause: PauseCapabilities };
  readonly snapshot: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'tuist',
    sizes: createInstanceSizeManager(config, tuistSizes),
    regions: createRegionManager(config),
    os: createOsManager(config, tuistOs),
    sandbox: { lifetime: { ...tuistLifetime, extendable: true }, commandLimit: tuistCommandLimit, pause: tuistPause },
    snapshot: { capabilities: tuistSnapshotCapabilities },
  };
}
