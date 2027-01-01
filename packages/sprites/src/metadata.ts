/**
 * What Sprites declares — sizes and lifetime — without runtime or HTTP code.
 * `index.ts` passes these to `defineProvider`; `spritesMetadata` is published
 * as `@computesdk/sprites/metadata` for callers that only need to price, size
 * or route. Keep SDK and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface SpritesConfig {
  /** Sprites API token - if not provided, will fallback to SPRITES_TOKEN environment variable */
  apiKey?: string;
  /** Base URL for the Sprites API */
  baseUrl?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /**
   * Sprites 2 only: the account every command and file call runs as, such as
   * `root`, a uid, or `user:group`. Unset or empty keeps the image's default
   * user (`sprite` in the base image). A Sprites 1 sprite rejects the call
   * rather than ignore the option.
   */
  user?: string;
  /**
   * How long a create keeps retrying Sprites' rate limit (429), in
   * milliseconds. Default 180000 (3 minutes). `0` gives up on the first 429,
   * for a caller with somewhere else to place the sandbox.
   */
  rateLimitRetryMs?: number;
}

/** S2 accepts 1-16 vCPUs and up to 32 GiB. */
const S2_MAX_CPUS = 16;
const S2_MAX_RAM_GB = 32;

// S2 sizes per create with `config.max_cpus` / `config.max_ram_gb`. (v1 orgs
// ignore these fields and run their fixed 8 vCPU / 16 GB shape.)
export const spritesSizes: InstanceSizeResolver<SpritesConfig> = (_config, profile, options) => {
  if (options?.snapshotId) {
    return { status: 'unknown', reason: 'A Sprites restore forks its snapshot and keeps the source sprite\'s size.' };
  }
  const { vcpus, memoryMiB } = profile;
  const ramGb = memoryMiB / 1024;
  if (vcpus > S2_MAX_CPUS || ramGb > S2_MAX_RAM_GB) {
    return { status: 'unsupported', reason: `Sprites size at most ${S2_MAX_CPUS} vCPUs / ${S2_MAX_RAM_GB} GiB, not ${vcpus} vCPU / ${ramGb} GiB.` };
  }
  return { status: 'supported', nativeOptions: { config: { max_cpus: vcpus, max_ram_gb: ramGb } } };
};

// Unbounded: a sprite is "a persistent Linux environment that sleeps when
// nothing is using it", has no lifetime setting, and its limits table lists no
// run-time limit; always-on sprites keep "running until you stop it"
// (https://docs.fly.io/sprites/sprites-2/overview.md). Sleep keeps the filesystem.
export const spritesLifetime = { unbounded: true } as const;

// 600 s: S2 caps exec at 600 s and v1/HTTP exec is sent `timeout_ms` of at most
// that (`S2_MAX_EXEC_TIMEOUT_MS`, index.ts `execTimeoutMs`). v1's streamed HTTP exec
// also loses a command silent for 300 s (Node fetch), and S2's WebSocket exec sends
// no `timeout_ms`, so the 600 s cap there is the documented S2 limit, not a sent one.
export const spritesCommandLimit: DeclaredCommandLimit = { maxMs: 600_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const spritesPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 */
export const spritesSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'eventual',
  excludes: ['/dev/shm'],
};

/**
 * The provider's declarations for a config, matching `sprites(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them.
 */
export function spritesMetadata(config: SpritesConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'sprites',
    sizes: createInstanceSizeManager(config, spritesSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...spritesLifetime, extendable: false }, commandLimit: spritesCommandLimit, pause: spritesPauseCapabilities },
    snapshot: { capabilities: spritesSnapshotCapabilities },
  };
}
