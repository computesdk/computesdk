/**
 * What Run Cloud declares — sizes, regions, lifetime — without `@run-cloud/sdk`.
 * `index.ts` passes these to `defineProvider`; `runCloudMetadata` is published as
 * `@computesdk/run-cloud/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, PauseCapabilities } from '@computesdk/provider';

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

// Unknown. `timeoutSeconds` is "Max lifetime of a run in seconds (Modal-style),
// ceiling 24h ... 0 disables the timer (persistent workloads)", and `setTimeout`
// "restart[s] its window from now ... `0` removes the limit" (@run-cloud/sdk
// dist/index.d.ts `SandboxCreateOptions.timeoutSeconds`, `sandboxes.setTimeout`);
// a timeout past the 24h ceiling is sent as 0. But "Idle sandboxes pause
// themselves after `idlePauseSeconds`" (`sandboxes.pause`), whose default and
// notion of idle Run Cloud does not document, and this adapter sends it only when
// configured; a host short of memory "can pause a sandbox that is above its
// reservation" (SDK README, `memoryLimit`). So a busy sandbox may be paused.
export const RUN_CLOUD_MAX_TIMEOUT_SECONDS = 86_400;
export const runCloudLifetime = { unknown: true, defaultMs: DEFAULT_LIFETIME_MS } as const;

// Unknown: the caller's timeout goes to the exec stream as `timeout_seconds`
// (@run-cloud/sdk dist/index.js `sandboxes.exec`, a WebSocket) with no documented
// maximum. Untimed commands get the adapter's `DEFAULT_COMMAND_TIMEOUT_MS`
// (300 s, index.ts; `commandTimeout` in config changes it).
export const runCloudCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 300_000 };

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
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'run-cloud',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...runCloudLifetime, extendable: true }, commandLimit: runCloudCommandLimit, pause: runCloudPauseCapabilities },
  };
}
