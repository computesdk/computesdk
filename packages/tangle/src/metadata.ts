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
  PauseCapabilities,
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

// No fixed runtime cap: `maxLifetimeSeconds` takes any positive integer.
// - The limits page says plan-dependent limits are concurrency, CPU/memory/disk
//   and the API rate limit, and "Others are the same for every account and are
//   listed here"; its "Sandbox lifetimes" table lists no maxLifetimeSeconds or
//   idleTimeoutSeconds ceiling (https://docs.tangle.tools/sandbox/limits).
// - The SDK validates it as `z.number().int().positive()` with no `.max()`
//   (@tangle-network/sandbox@1.0.1131 dist/index.js:1131), whereas capped
//   fields carry one, e.g. GPU lease `maxLifetimeSeconds` `.max(1440 * 60)` (:424).
// - `SubscriptionInfo.limits` (the per-plan limits API) has no lifetime field.
// The adapter sends the requested timeout as both `maxLifetimeSeconds` and
// `idleTimeoutSeconds`, so neither expiry (which stops the box, workspace kept)
// nor idle suspension cuts in before it. With no timeout neither is sent and
// Tangle's unpublished platform default applies.
export const tangleLifetime = { unbounded: true } as const;
// https://docs.tangle.tools/sandbox/lifecycle
export const tanglePauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `tangle(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function tangleMetadata(config: TangleMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'tangle',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...tangleLifetime, extendable: false }, pause: tanglePauseCapabilities },
  };
}
