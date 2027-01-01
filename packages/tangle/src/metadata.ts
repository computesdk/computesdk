/**
 * What Tangle declares — sizes, regions and lifetime — without
 * `@tangle-network/sandbox`. `tangleMetadata` is published as
 * `@computesdk/tangle/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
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
  /** Set `'root'` to run every command as root inside the sandbox. */
  user?: 'root';
  /** Default CPU cores. */
  cpu?: number;
  /** Default memory in MB. */
  memory?: number;
  /** Default disk in GB. */
  disk?: number;
  /** Default maximum sandbox lifetime in milliseconds. */
  timeout?: number;
}

// Unknown: `maxLifetimeSeconds` ("The sandbox stops when the interval ends")
// has no documented default or maximum, and the docs never say a sandbox runs
// until deleted (https://docs.tangle.tools/sandbox/lifecycle,
// https://docs.tangle.tools/sandbox/limits). An SDK field with no `.max()` is
// not evidence of no cap. Idle: `idleTimeoutSeconds` stops it (workspace kept).
export const tangleLifetime = { unknown: true } as const;

// `sandbox.exec` accepts `timeoutMs` 100..3600000 and rejects more
// (@tangle-network/sandbox 1.0.1131 dist/sandbox-*.js `exec`); it is admitted
// async and polled, so no single request bounds it. Untimed commands are sent
// `EXEC_TIMEOUT_MS` (600 s, index.ts).
export const tangleCommandLimit: DeclaredCommandLimit = { maxMs: 3_600_000, defaultMs: 600_000 };
// https://docs.tangle.tools/sandbox/lifecycle
export const tanglePauseCapabilities: PauseCapabilities = { memory: false };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A workspace snapshot (`sandbox.snapshot()`) keeps the files under
 * `/home/agent`, not the rest of the root filesystem or memory, and leaves the
 * source running; `create({ snapshotId })` boots a new sandbox with that
 * workspace, any number of times. The capture can answer before its remote
 * copy is synced, so restore after `snapshot.waitUntilReady` (README, Snapshots).
 */
export const tangleSnapshotCapabilities: SnapshotCapabilities = { scope: 'volume', path: '/home/agent', memory: false, destroysSource: false, fork: true, readiness: 'eventual' };

/**
 * The provider's declarations for a config, matching `tangle(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function tangleMetadata(config: TangleMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'tangle',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...tangleLifetime, extendable: false }, commandLimit: tangleCommandLimit, pause: tanglePauseCapabilities },
    snapshot: { capabilities: tangleSnapshotCapabilities },
  };
}
