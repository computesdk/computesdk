/**
 * What BoxLite declares — sizes — without loading the REST adapter.
 * `index.ts` passes these to `defineProvider`; `boxliteMetadata` is published
 * as `@computesdk/boxlite/metadata` for callers that only need to price, size
 * or route. Keep runtime/SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  DeclaredLifetime,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
} from '@computesdk/provider';

/** BoxLite-specific configuration options. */
export interface BoxLiteConfig {
  /** BoxLite API key - if not provided, will fallback to BOXLITE_API_KEY environment variable */
  apiKey?: string;
  /** API base URL - if not provided, will fallback to BOXLITE_API_URL, then https://api.boxlite.ai */
  baseUrl?: string;
  /** Default vCPUs for created boxes (default 1; BoxLite accepts 0.125-16) */
  cpus?: number;
  /** Default memory in MiB for created boxes (default 512; BoxLite minimum is 128) */
  memoryMib?: number;
  /** Default image to boot (default 'node:22-alpine'; the image must contain a shell, and node for the TTI probe) */
  image?: string;
  /**
   * Default box lifetime in milliseconds. BoxLite has no lifetime field (boxes run until deleted;
   * see {@link boxliteLifetime}), so this is accepted and ignored: the platform enforces it.
   * It no longer sets a command timeout — pass `timeout` per `runCommand` instead.
   */
  timeout?: number;
}

export const boxliteSizes: InstanceSizeResolver<BoxLiteConfig> = (_config, profile) => {
  if (profile.sizeClass === '3xl') {
    return { status: 'unsupported', reason: 'BoxLite caps boxes at 16 vCPUs; there is no 3xl (32 vCPU / 64 GiB) shape.' };
  }
  return {
    status: 'supported',
    nativeOptions: { cpus: profile.vcpus, memory_mib: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  };
};

/**
 * BoxLite never ends a running box on its own: create takes only `auto_stop` (an idle timer,
 * default 900 s, with `auto_resume` true by default, so the box restarts on its next access) and
 * `auto_delete` (disabled by default). There is no lifetime/TTL field.
 * Source: github.com/boxlite-ai/boxlite apps/api/src/box/constants/box-lifecycle.constants.ts
 * (DEFAULT_AUTO_STOP_SECONDS = 900, AUTO_DELETE_DISABLED = 0, DEFAULT_AUTO_RESUME = true) and
 * apps/api/src/boxlite-rest/dto/create-box.dto.ts (auto_stop / auto_delete / auto_resume only).
 */
export const boxliteLifetime: DeclaredLifetime = { unbounded: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const boxlitePauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `boxlite(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them.
 */
export function boxliteMetadata(config: BoxLiteConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'boxlite',
    sizes: createInstanceSizeManager(config, boxliteSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...boxliteLifetime, extendable: false }, pause: boxlitePauseCapabilities },
  };
}
