/**
 * What Tangle declares — sizes, regions and lifetime — without
 * `@tangle-network/sandbox`. `tangleMetadata` is published as
 * `@computesdk/tangle/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  LifetimeCapabilities,
  RegionManager,
} from '@computesdk/provider';

/** Subset of `TangleConfig` without `@tangle-network/sandbox` types. */
export interface TangleMetadataConfig {
  /** API key; falls back to TANGLE_API_KEY. */
  apiKey?: string;
  /** Sandbox API endpoint; falls back to TANGLE_SANDBOX_BASE_URL, then https://sandbox.tangle.tools. */
  baseUrl?: string;
  /** Default environment ID or OCI image reference, e.g. `node:22`. */
  image?: string;
  /** Set false for command and file workloads that do not need a managed agent. */
  agent?: boolean;
  /** Tangle isolation runtime. Omit to let the platform place the sandbox. */
  runtimeBackend?: unknown;
  /** Default CPU cores. */
  cpu?: number;
  /** Default memory in MB. */
  memory?: number;
  /** Default disk in GB. */
  disk?: number;
  /** Default maximum sandbox lifetime in milliseconds. */
  timeout?: number;
}

/**
 * The provider's declarations for a config, matching `tangle(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function tangleMetadata(config: TangleMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'tangle',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: {},
  };
}
