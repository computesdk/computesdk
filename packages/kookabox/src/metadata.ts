/**
 * What KookaBox declares: sizes, region, lifetime, pause, command limit, concurrent commands and snapshots.
 * `index.ts` passes these to `defineProvider`, and `@computesdk/kookabox/metadata` publishes them for callers
 * that only need to size or route. Keep the `kookabox` client out of this file.
 */
import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface KookaboxConfig {
  /** KookaBox API key. Default: KOOKABOX_API_KEY. */
  apiKey?: string;
  /** API address. Default: KOOKABOX_API_URL, then https://api.kookabox.dev. */
  apiUrl?: string;
  /** Lifetime in ms for boxes created without `timeout`. Default: no limit. */
  timeout?: number;
  /** What happens at the end of the lifetime. `stop` keeps the box and its files. Default: `delete`. */
  onTimeout?: 'delete' | 'stop';
}

/**
 * A box has no time limit unless one is set: https://docs.kookabox.dev/guides/pause-stop-and-delete
 * Sleep after a time without use is an idle stop, not a lifetime; the next command wakes the box.
 */
export const kookaboxLifetime = { unbounded: true } as const;

/** `timeout_seconds` is 1 to 900: https://docs.kookabox.dev/guides/run-commands */
export const KOOKABOX_MAX_COMMAND_MS = 900_000;
export const kookaboxCommandLimit: DeclaredCommandLimit = { maxMs: KOOKABOX_MAX_COMMAND_MS };

/** Pause saves the running programs: https://docs.kookabox.dev/guides/pause-stop-and-delete */
export const kookaboxPauseCapabilities: PauseCapabilities = { memory: true };

/** Each command is its own exec, up to 16 at a time in one box: https://docs.kookabox.dev/good-to-know/limits */
export const kookaboxConcurrentCommands = true as const;

/**
 * All files, `/tmp` included, but no memory. The source stands still while it is saved, then goes on. The API answers
 * with status `saving`, and any number of boxes can start from a ready one: https://docs.kookabox.dev/guides/snapshots
 */
export const kookaboxSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'eventual',
};

/** Every box runs in Sydney, and create takes no region: https://kookabox.dev/privacy/ */
export const kookaboxRegions: RegionResolver<KookaboxConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'ap-southeast': ['sydney'] } }),
};

/** The standard sizes up to KookaBox's largest self-serve box. The account's plan decides which of them it can create. */
export const KOOKABOX_SIZES: Readonly<Record<string, Readonly<{ cpu: number; memoryMb: number }>>> = Object.freeze({
  xs: Object.freeze({ cpu: 1, memoryMb: 1024 }),
  sm: Object.freeze({ cpu: 1, memoryMb: 2048 }),
  md: Object.freeze({ cpu: 2, memoryMb: 4096 }),
  lg: Object.freeze({ cpu: 4, memoryMb: 8192 }),
});

export const kookaboxSizes: InstanceSizeResolver<KookaboxConfig> = (_config, profile, options) => {
  if (options?.cpu !== undefined || options?.memoryMb !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpu/memoryMb');
  }
  const size = KOOKABOX_SIZES[profile.sizeClass];
  if (!size) return { status: 'unsupported', reason: `KookaBox has no ${profile.sizeClass} box; the largest has 4 vCPU and 8 GiB.` };
  return { status: 'supported', nativeOptions: { ...size }, resolved: { vcpus: size.cpu, memoryMiB: size.memoryMb } };
};

/** The declarations of `kookabox(config)`, without the KookaBox client. */
export function kookaboxMetadata(config: KookaboxConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime: LifetimeCapabilities;
    readonly pause: PauseCapabilities;
    readonly commandLimit: DeclaredCommandLimit;
    readonly concurrentCommands: true;
  };
  readonly snapshot: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'kookabox',
    sizes: createInstanceSizeManager(config, kookaboxSizes),
    regions: createRegionManager(config, kookaboxRegions),
    sandbox: {
      lifetime: { ...kookaboxLifetime, extendable: true },
      pause: kookaboxPauseCapabilities,
      commandLimit: kookaboxCommandLimit,
      concurrentCommands: kookaboxConcurrentCommands,
    },
    snapshot: { capabilities: kookaboxSnapshotCapabilities },
  };
}
