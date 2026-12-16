/**
 * What OpenComputer declares — sizes, regions, lifetime — without `@opencomputer/sdk`.
 * `opencomputerMetadata` is published as `@computesdk/opencomputer/metadata` for
 * callers that only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, LifetimeCapabilities, RegionManager } from '@computesdk/provider';

export interface OpenComputerConfig {
  /** OpenComputer API key - falls back to OPENCOMPUTER_API_KEY. */
  apiKey?: string;
  /** OpenComputer API URL - falls back to OPENCOMPUTER_API_URL, then production. */
  apiUrl?: string;
  /** Default template for new sandboxes. Defaults to OpenComputer's `base` template. */
  template?: string;
  /** Default idle timeout in milliseconds. OpenComputer receives this as seconds. */
  timeout?: number;
  /** Default environment variables for new sandboxes. */
  envs?: Record<string, string>;
  /** Default metadata for new sandboxes. */
  metadata?: Record<string, string>;
  /** OpenComputer CPU count for new sandboxes. */
  cpuCount?: number;
  /** OpenComputer memory size in MB for new sandboxes. */
  memoryMB?: number;
  /** OpenComputer workspace disk size in MB for new sandboxes. */
  diskMB?: number;
  /** Secret store to attach to new sandboxes. */
  secretStore?: string;
  /** Create Burst sandboxes by default. */
  burst?: boolean;
  /** Require bearer auth on preview URLs. */
  previewAuth?: { scheme?: 'bearer'; token?: 'auto' | string };
}

/**
 * The provider's declarations for a config, matching `opencomputer(config)`:
 * `sizes`, `regions` and `sandbox.lifetime`, built the same way `defineProvider`
 * builds them, without the SDK.
 */
export function opencomputerMetadata(config: OpenComputerConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'opencomputer',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: {},
  };
}
