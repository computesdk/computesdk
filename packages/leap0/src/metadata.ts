/**
 * What Leap0 declares — sizes — without the `leap0` SDK.
 * `index.ts` passes these to `defineProvider`; `leap0Metadata` is published as
 * `@computesdk/leap0/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface Leap0Config {
  /** Leap0 API key - if not provided, will use LEAP0_API_KEY environment variable */
  apiKey?: string;
  /** Base URL for the Leap0 API (default: https://api.leap0.dev) */
  baseUrl?: string;
  /** Sandbox domain for URL generation (default: sandbox.leap0.dev) */
  sandboxDomain?: string;
  /** Client timeout in seconds */
  timeout?: number;
  /** Default template name to use when creating sandboxes (e.g. 'system/debian:bookworm') */
  template?: string;
}

/** Per-sandbox limits from https://leap0.dev/docs/limits (also enforced by the leap0 SDK). */
export const LEAP0_LIMITS = Object.freeze({ maxVcpu: 8, maxMemoryMiB: 8192, diskMiB: 10240 });

export const leap0Sizes: InstanceSizeResolver<Leap0Config> = (_config, profile, options) => {
  if (options?.vcpu !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Leap0 vcpu/memory');
  }
  if (options?.snapshotId !== undefined) {
    return { status: 'unsupported', reason: 'Leap0 snapshot restores take vCPU/memory from the snapshot, not the request.' };
  }
  if (profile.vcpus > LEAP0_LIMITS.maxVcpu || profile.memoryMiB > LEAP0_LIMITS.maxMemoryMiB) {
    return {
      status: 'unsupported',
      reason: `Leap0 sandboxes allow at most ${LEAP0_LIMITS.maxVcpu} vCPU and ${LEAP0_LIMITS.maxMemoryMiB} MiB memory; ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { vcpu: profile.vcpus, memory: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: LEAP0_LIMITS.diskMiB },
  };
};

/**
 * Sandbox timeout "1 min - 8 hours (default 5 min)" (https://leap0.dev/docs/limits). The
 * create field is `timeout` in SECONDS: the leap0 SDK validates "timeout must be between 1
 * and 28800" and defaults it to 300 (node_modules/leap0/dist/models/sandbox.js,
 * config/constants.d.ts DEFAULT_TIMEOUT). At the timeout the sandbox ends, or pauses when
 * created with `autoPause` (https://leap0.dev/docs/sandboxes#create-a-sandbox); either way
 * 8 hours is the longest continuous run. No API moves a running sandbox's timeout.
 */
export const LEAP0_MAX_LIFETIME_MS = 8 * 60 * 60 * 1000;
/** The SDK's and API's default timeout (300 s), applied when `create` gets none. */
export const LEAP0_DEFAULT_LIFETIME_MS = 300_000;
/** The API's shortest timeout ("1 min", https://leap0.dev/docs/limits). */
export const LEAP0_MIN_LIFETIME_S = 60;

export const leap0Lifetime = { maxMs: LEAP0_MAX_LIFETIME_MS, defaultMs: LEAP0_DEFAULT_LIFETIME_MS } as const;

// runCommand (index.ts) is one buffered POST /v1/sandbox/{id}/process/execute (leap0 0.6.0
// dist/services/process.js), which the SDK's transport aborts after its client timeout (default
// DEFAULT_CLIENT_TIMEOUT = 300 s, dist/core/transport.js) and Node's fetch gives up on after 300 s
// waiting for the response, whatever `timeout` the command is given.
export const leap0CommandLimit: DeclaredCommandLimit = { maxMs: 300_000 };

/**
 * Pause saves "memory and disk state" and the sandbox "resumes automatically when it receives
 * a request" (https://leap0.dev/docs/sandboxes#lifecycle, #pause-a-sandbox).
 */
export const leap0PauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `leap0(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function leap0Metadata(config: Leap0Config = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'leap0',
    sizes: createInstanceSizeManager(config, leap0Sizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...leap0Lifetime, extendable: false }, pause: leap0PauseCapabilities, commandLimit: leap0CommandLimit },
  };
}
