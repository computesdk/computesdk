/**
 * What OpenComputer declares — sizes, regions, lifetime, pause — without `@opencomputer/sdk`.
 * `opencomputerMetadata` is published as `@computesdk/opencomputer/metadata` for
 * callers that only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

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
 * No lifetime cap: OpenComputer's only create timer is an idle auto-hibernate
 * timeout, "Default: `0` (persistent — never auto-hibernate)" (@opencomputer/sdk
 * 2.3.1 dist/sandbox.d.ts SandboxOpts.timeout; dist/sandbox.js create sends
 * `timeout: opts.timeout ?? 0`, "Callers who want auto-hibernate must opt in").
 * The adapter sends 0 unless `idleTimeout` is configured, so a sandbox runs
 * until killed; the caller's `timeout` is enforced by the platform. With
 * `idleTimeout` set, an idle sandbox hibernates (resumable with `wake`).
 * `setTimeout` changes only that idle timer, so there is no extend.
 */
export const opencomputerLifetime = { unbounded: true } as const;

/**
 * Pause = `hibernate()`, resume = `wake()` (@opencomputer/sdk dist/sandbox.d.ts).
 * The SDK does not say whether running processes and memory survive (mounts do
 * not: dist/mounts.d.ts "Returns empty after hibernate/wake"), so memory is
 * declared false.
 */
export const opencomputerPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `opencomputer(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without the SDK.
 */
export function opencomputerMetadata(config: OpenComputerConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'opencomputer',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...opencomputerLifetime, extendable: false }, pause: opencomputerPauseCapabilities },
  };
}
