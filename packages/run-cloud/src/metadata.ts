/**
 * What Run Cloud declares — sizes, regions, lifetime — without `@run-cloud/sdk`.
 * `index.ts` passes these to `defineProvider`; `runCloudMetadata` is published as
 * `@computesdk/run-cloud/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, LifetimeCapabilities, RegionManager, PauseCapabilities } from '@computesdk/provider';

/** Run Cloud's lifetime when `timeoutSeconds` is unset (`CreateSandboxOptions.timeoutSeconds`: "Defaults to 300"). */
export const DEFAULT_LIFETIME_MS = 300_000;

export interface RunCloudConfig {
  /** API key. Falls back to RUN_CLOUD_API_KEY, then RUN_CLOUD_API_TOKEN. */
  apiKey?: string;
  /** API origin. Falls back to RUN_CLOUD_API_URL, then https://api.run.cloud. */
  apiUrl?: string;
  /** Custom fetch implementation, useful in proxies and tests. */
  fetch?: typeof fetch;
  /** Default OCI image registered with Run Cloud. */
  image?: string;
  /** Default vCPU allocation. Fractional values are supported. */
  cpu?: number;
  /** Default memory allocation in MiB. */
  memory?: number;
  /** Default writable disk quota in GiB. */
  disk?: number;
  /** Default automatic idle-pause delay in seconds. Set 0 to disable. */
  idlePauseSeconds?: number;
  /** Default sandbox lifetime in milliseconds. Set 0 to disable. */
  timeout?: number;
  /** Destroy at the lifetime deadline instead of keeping a resumable sandbox. */
  onTimeout?: 'destroy';
  /** Default region. */
  region?: string;
  /** Default organization ID. */
  orgId?: string;
  /** Default command timeout in milliseconds. */
  commandTimeout?: number;
  /** Lifetime of public port URLs in seconds. Defaults to one hour. */
  tunnelTtlSeconds?: number;
}

// No maxMs: each window is at most 24h, but setTimeout restarts it from
// now and 0 removes the timer, so nothing caps the total.
export const runCloudLifetime = { defaultMs: DEFAULT_LIFETIME_MS } as const;

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const runCloudPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `runCloud(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function runCloudMetadata(config: RunCloudConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'run-cloud',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...runCloudLifetime, extendable: true }, pause: runCloudPauseCapabilities },
  };
}
