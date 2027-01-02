/**
 * What Groundbox declares — sizes and lifetime — without `@groundbox/sdk`.
 * `index.ts` passes these to `defineProvider`; `groundboxMetadata` is published
 * as `@computesdk/groundbox/metadata` for callers that only need to price, size
 * or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface GroundboxConfig {
  /** Groundbox API key (`gbx_...`). Falls back to the `GROUNDBOX_API_KEY` environment variable. */
  apiKey?: string;
  /** API base, ending in /v1. Falls back to `GROUNDBOX_API_URL`, then https://api.groundbox.dev/v1. */
  baseUrl?: string;
  /**
   * What `getUrl` makes. `private` (the default): a preview only the team can open, returned
   * as its share link, which carries a token that works for 24 hours. `public`: a preview
   * anyone with the URL can open, returned as the plain URL.
   */
  previews?: 'private' | 'public';
  /** Custom HTTP transport. */
  fetch?: typeof fetch;
  /** The WebSocket live output and `startProcess` use. Defaults to the runtime's own (Node 22 has one; on Node 20 pass one, such as the `ws` package's). */
  WebSocket?: typeof WebSocket;
  /**
   * Whether the team has a card on file, for the declared lifetime limit (`maxMs`). Without
   * it the no-card 60 minutes are declared. Timeouts are sent as given either way.
   */
  lifetimePlan?: GroundboxLifetimePlan;
}

/** Account states with a published lifetime limit (see groundboxLifetime). */
export type GroundboxLifetimePlan = 'no-card' | 'card-on-file';

/** Sandbox sizes Groundbox sells: 1 to 16 whole vCPUs, and whole GB of memory up to 4 GB per vCPU. */
export const MAX_VCPUS = 16;
/** The largest standard size that was booted and measured through this adapter (xl). */
export const VERIFIED_MAX_VCPUS = 8;
export const MAX_MEMORY_GB_PER_VCPU = 4;
/** Lifetimes: one hour unless a timeout is given, 30 days at most, renewable (@groundbox/sdk SANDBOX_DEFAULT_TIMEOUT_MINUTES, SANDBOX_MAX_TIMEOUT_MINUTES). */
export const DEFAULT_LIFETIME_MINUTES = 60;
export const MAX_LIFETIME_MINUTES = 30 * 24 * 60;

// Each standard size is asked for exactly, as cpus and memory_gb. Local: no API call is made.
export const groundboxSizes: InstanceSizeResolver<GroundboxConfig> = (_config, profile, options) => {
  if (options?.memory_gb !== undefined) throw new InstanceSizeError('conflict', 'cannot combine sizeClass with memory_gb');
  const memoryGb = profile.memoryMiB / 1024;
  if (profile.vcpus > MAX_VCPUS) {
    return { status: 'unsupported', reason: `Groundbox sandboxes have at most ${MAX_VCPUS} vCPUs; ${profile.sizeClass} has ${profile.vcpus}.` };
  }
  if (profile.vcpus > VERIFIED_MAX_VCPUS) {
    return {
      status: 'unknown',
      reason:
        `Groundbox takes up to ${MAX_VCPUS} vCPUs, but only sizes up to ${VERIFIED_MAX_VCPUS} vCPUs (xl) have been booted and checked through this adapter. ` +
        `For ${profile.sizeClass}, pass cpus and memory_gb instead of sizeClass.`,
    };
  }
  if (!Number.isInteger(memoryGb) || memoryGb > profile.vcpus * MAX_MEMORY_GB_PER_VCPU) {
    return {
      status: 'unsupported',
      reason: `Groundbox memory is a whole number of GB, at most ${MAX_MEMORY_GB_PER_VCPU} GB per vCPU; ${profile.sizeClass} does not fit.`,
    };
  }
  return { status: 'supported', nativeOptions: { cpus: profile.vcpus, memory_gb: memoryGb } };
};

/** Until a card is on file, "Each sandbox lives at most 60 minutes from its start" (https://groundbox.dev/docs/api#agent-trial). */
export const NO_CARD_MAX_LIFETIME_MS = 60 * 60_000;

/**
 * `timeout_minutes` is the sandbox's lifetime: "The longest timeout is 720 hours (43,200 minutes)"
 * (https://groundbox.dev/docs/sandboxes). A team with no card on file gets 60 minutes at most, and
 * the adapter can't tell which a key belongs to, so 60 minutes is all it guarantees. The idle pause
 * (`idle_timeout_seconds`) is opt-in and the adapter never sets it.
 */
export const groundboxLifetime: { readonly defaultMs: number; readonly maxMs: number; readonly maxMsByPlan: Readonly<Record<GroundboxLifetimePlan, number>> } = {
  defaultMs: DEFAULT_LIFETIME_MINUTES * 60_000,
  maxMs: NO_CARD_MAX_LIFETIME_MS,
  maxMsByPlan: { 'no-card': NO_CARD_MAX_LIFETIME_MS, 'card-on-file': MAX_LIFETIME_MINUTES * 60_000 },
};

/** The lifetime for a config: with `lifetimePlan`, that limit is `maxMs`. */
export function groundboxLifetimeFor(config: GroundboxConfig = {}): { readonly defaultMs: number; readonly maxMs: number; readonly maxMsByPlan?: Readonly<Record<string, number>> } {
  return lifetimeForPlan('Groundbox', groundboxLifetime, config.lifetimePlan);
}

/**
 * One foreground command: runCommand in index.ts calls `run_command` (@groundbox/sdk 0.6.44,
 * one buffered POST /sandboxes/{id}/exec through the global `fetch`), so Node's fetch (undici)
 * gives up after its 300 s headers timeout, short of the API's 3600 s `timeout_s` maximum
 * (SDK EXEC_MAX_TIMEOUT_S). A command with no `timeout` gets `timeout_s` 60 (the adapter's
 * DEFAULT_COMMAND_TIMEOUT_S, the SDK's EXEC_DEFAULT_TIMEOUT_S).
 */
export const groundboxCommandLimit: DeclaredCommandLimit = { maxMs: 300_000, defaultMs: 60_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const groundboxPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 */
export const groundboxSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' };

/**
 * The provider's declarations for a config, matching `groundbox(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without the SDK.
 */
export function groundboxMetadata(config: GroundboxConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'groundbox',
    sizes: createInstanceSizeManager(config, groundboxSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...groundboxLifetimeFor(config), extendable: true }, pause: groundboxPauseCapabilities, commandLimit: groundboxCommandLimit },
    snapshot: { capabilities: groundboxSnapshotCapabilities },
  };
}
