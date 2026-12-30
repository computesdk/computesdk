/**
 * What Phron declares (sizes, lifetime, pause and command limit) without `e2b`.
 * `index.ts` passes these to `defineProvider`; `phronMetadata` is published as
 * `@computesdk/phron/metadata` for callers that only need to price, size or route.
 * Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

/** The domain used when none is configured (https://phron.net/docs/sandboxes/e2b/). */
export const PHRON_DOMAIN = 'phronsandbox.com';

/** Lifetime when neither the create nor the config sets `timeout` (what the e2b libraries set). */
export const PHRON_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * "A maximum lifetime is optional. It counts from creation, and it is between 1 minute and 365 days."
 * https://phron.net/docs/sandboxes/pause-and-timeouts/
 */
export const PHRON_MAX_LIFETIME_MS = 365 * 24 * 3_600_000;

export const phronLifetime = {
  maxMs: PHRON_MAX_LIFETIME_MS,
  defaultMs: PHRON_DEFAULT_TIMEOUT_MS,
} as const;

/**
 * "An HTTP request to a Sandbox's address ... ends after 30 minutes at the latest. A command keeps running."
 * https://phron.net/docs/sandboxes/pause-and-timeouts/ A foreground `runCommand` is one such request, so 30 minutes is
 * as long as it can be waited for; use `startProcess` or a background command for longer work.
 */
export const phronCommandLimit: DeclaredCommandLimit = { maxMs: 30 * 60_000 };

/** A pause keeps memory, processes and files (https://phron.net/docs/sandboxes/pause-and-timeouts/). */
export const phronPauseCapabilities: PauseCapabilities = { memory: true };

export interface PhronConfig {
  /** Phron API key. If not provided, falls back to PHRON_API_KEY. */
  apiKey?: string;
  /** Sandbox domain. If not provided, falls back to PHRON_DOMAIN, then `phronsandbox.com`. */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000, at least 60000). Also the new lifetime a resume sets. */
  timeout?: number;
}

/**
 * The template name chooses the type (https://phron.net/docs/sandboxes/types/): `computer` is the Standard Devbox and
 * `computer@cpu=performance` the Performance Devbox.
 */
function isStandardDevbox(templateId: unknown): boolean {
  if (typeof templateId !== 'string') return false;
  const [template, options = ''] = templateId.split('@');
  return template === 'computer' && !options.split(',').includes('cpu=performance');
}

/**
 * Phron takes vCPUs and memory on each create, with 2 GiB or more per vCPU and at most 24 vCPUs
 * (https://phron.net/pricing/sandboxes/, https://phron.net/pricing/devbox/), so a size works with any template.
 */
export const phronSizes: InstanceSizeResolver<PhronConfig> = (_config, profile, options) => {
  if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpuCount/memoryMB');
  }
  if (options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
    return { status: 'unsupported', reason: 'A Phron Sandbox keeps the size it was created with.' };
  }
  if (profile.sizeClass === '3xl') {
    return { status: 'unsupported', reason: 'Phron offers at most 24 vCPUs in one Sandbox.' };
  }
  if (profile.sizeClass === '2xl' && isStandardDevbox(options?.templateId)) {
    return {
      status: 'unsupported',
      reason: 'The Standard Devbox has no 16 vCPU size; use computer@cpu=performance.',
    };
  }
  // The smallest Phron shape is 1 vCPU / 2 GiB.
  const memoryMiB = Math.max(profile.memoryMiB, 2048);
  return {
    status: 'supported',
    resolved: { vcpus: profile.vcpus, memoryMiB },
    nativeOptions: { cpuCount: profile.vcpus, memoryMB: memoryMiB },
  };
};

/**
 * The provider's declarations for a config, matching `phron(config)`:
 * `sizes`, `regions`, `sandbox.lifetime`, `sandbox.pause` and `sandbox.commandLimit`,
 * built the same way `defineProvider` builds them, without the `e2b` SDK.
 */
export function phronMetadata(config: PhronConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly pause?: PauseCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
  };
} {
  return {
    name: 'phron',
    sizes: createInstanceSizeManager(config, phronSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...phronLifetime, extendable: true },
      pause: phronPauseCapabilities,
      commandLimit: phronCommandLimit,
    },
  };
}
