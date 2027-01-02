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
  /** Default image to boot (default 'ghcr.io/boxlite-ai/boxlite-agent-node@sha256:ce1a08fae99992a985507ca7f8407aea02129c5b75374aa0c7458ce58866b30d', the digest-pinned v0.1.0; the image must contain a shell, and node for the TTI probe) */
  image?: string;
  /** Default command timeout in milliseconds (default 30000; sync exec accepts 0.1-300 s) */
  timeout?: number;
  /** Warm the HTTP/2 session pool at import and per instance (default true; set false, or BOXLITE_PRECONNECT=0, to skip) */
  preconnect?: boolean;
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
 * No maximum: BoxLite has no lifetime/TTL field. The controls that "decide when a Cloud box stops
 * ... and when it is deleted" are `auto_stop` (an idle timer, which does not count), `auto_resume`
 * and `auto_delete` ("Time spent stopped before the box is deleted", default `Never`)
 * (https://docs.boxlite.ai/cloud/box-lifecycle.md). Self-hosted runtimes set no deadline either.
 */
export const boxliteLifetime: DeclaredLifetime = { unbounded: true };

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
