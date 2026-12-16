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
  DeclaredCommandLimit, LifetimeCapabilities,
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
  /** Default command timeout in milliseconds (default 30000; sync exec accepts 0.1-300 s) */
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
 * BoxLite's create takes no lifetime/TTL field, only `auto_stop` (an idle timer, default 900 s,
 * auto-resumed on access) and `auto_delete` (disabled by default)
 * (github.com/boxlite-ai/boxlite apps/api/src/box/constants/box-lifecycle.constants.ts,
 * apps/api/src/boxlite-rest/dto/create-box.dto.ts). Idle stop is not a lifetime cap. The hosted
 * service documents no maximum lifetime and no statement that boxes run until deleted: unknown.
 */
export const boxliteLifetime: DeclaredLifetime = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const boxlitePauseCapabilities: PauseCapabilities = { memory: false };

// Sync exec takes `timeout_seconds` 0.1-300 s (MAX_EXEC_TIMEOUT_S in index.ts); a longer `timeout`
// is clamped to 300 s. Untimed commands use the config `timeout`, 30 s by default (DEFAULT_TIMEOUT_MS).
export const boxliteCommandLimit: DeclaredCommandLimit = { maxMs: 300_000, defaultMs: 30_000 };

/**
 * The provider's declarations for a config, matching `boxlite(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them.
 */
export function boxliteMetadata(config: BoxLiteConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'boxlite',
    sizes: createInstanceSizeManager(config, boxliteSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...boxliteLifetime, extendable: false }, commandLimit: boxliteCommandLimit, pause: boxlitePauseCapabilities },
  };
}
