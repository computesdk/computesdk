/**
 * What OpenComputer declares — sizes, regions, lifetime, pause — without `@opencomputer/sdk`.
 * `opencomputerMetadata` is published as `@computesdk/opencomputer/metadata` for
 * callers that only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { DeclaredCommandLimit, InstanceSizeManager, LifetimeCapabilities, PauseCapabilities, RegionManager, SnapshotCapabilities } from '@computesdk/provider';

export interface OpenComputerConfig {
  /** OpenComputer API key - falls back to OPENCOMPUTER_API_KEY. */
  apiKey?: string;
  /** OpenComputer API URL - falls back to OPENCOMPUTER_API_URL, then production. */
  apiUrl?: string;
  /** Default template for new sandboxes. Defaults to OpenComputer's `base` template. */
  template?: string;
  /**
   * Default sandbox lifetime in milliseconds. OpenComputer sandboxes have no
   * lifetime field, so this is not sent (the platform enforces deadlines); it
   * used to be sent as the idle auto-hibernate timer, which is now `idleTimeout`.
   */
  timeout?: number;
  /**
   * Idle time in milliseconds after which OpenComputer auto-hibernates the
   * sandbox (sent as seconds). Omit or 0 to never auto-hibernate (the default).
   */
  idleTimeout?: number;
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
 * OpenComputer's create `timeout` is an idle auto-hibernate timer, "Default: `0`
 * (persistent — never auto-hibernate)" (@opencomputer/sdk dist/sandbox.d.ts
 * SandboxOpts.timeout), so it is sent as `idleTimeout`, not the lifetime. But some
 * runtimes do end a sandbox: `Sandbox.endAt` is the "instant at which the provider
 * destroys this sandbox's host, or `undefined` when the runtime imposes no
 * lifetime ... only some runtimes have one" (same file). The SDK gives no value
 * for that deadline, so the limit is unknown. `setTimeout` changes only the idle
 * timer, so there is no extend.
 */
export const opencomputerLifetime = { unknown: true } as const;

/**
 * One foreground command: `exec.run` POSTs /exec/run-async and polls /exec/:id/result with short
 * requests, so no HTTP timeout caps it (@opencomputer/sdk 2.3.1 dist/exec.js `Exec.run`). The
 * server-side `timeout` is "in seconds (default 60)" (dist/exec.d.ts `RunOpts.timeout`), and runCommand
 * sends one only when the caller passes `timeout`. OpenComputer documents no maximum, so it is unknown.
 */
export const opencomputerCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 60_000 };

/**
 * Pause = `hibernate()`, resume = `wake()` (@opencomputer/sdk dist/sandbox.d.ts).
 * The SDK does not say whether running processes and memory survive (mounts do
 * not: dist/mounts.d.ts "Returns empty after hibernate/wake"), so memory is
 * declared false.
 */
export const opencomputerPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `createCheckpoint` saves a `disk_only` checkpoint by default (no memory; `metadata: { kind:
 * 'full' }` asks for one with memory) and the adapter waits until it is `ready`;
 * `create({ snapshotId })` forks it through `Sandbox.createFromCheckpoint`, retrying while
 * OpenComputer's checkpoint index catches up. The source keeps running.
 */
export const opencomputerSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * The provider's declarations for a config, matching `opencomputer(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without the SDK.
 */
export function opencomputerMetadata(config: OpenComputerConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'opencomputer',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...opencomputerLifetime, extendable: false }, pause: opencomputerPauseCapabilities, commandLimit: opencomputerCommandLimit },
    snapshot: { capabilities: opencomputerSnapshotCapabilities },
  };
}
