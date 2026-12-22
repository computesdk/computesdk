/**
 * What Everstack declares (sizes, regions, lifetime, pause) without the adapter's
 * transport and runtime logic. `index.ts` passes these to `defineProvider`;
 * `everstackMetadata` is published as `@computesdk/everstack/metadata` for callers
 * that only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { DeclaredCommandLimit, InstanceSizeManager, InstanceSizeResolver, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

export interface EverstackConfig {
  /** Everstack API key (`sk-mf-...`) - if not provided, will fallback to EVERSTACK_API_KEY environment variable */
  apiKey?: string;
  /**
   * Your Everstack instance URL, e.g. `https://<instance>.eu-gra-1.everstack.ai` - if not provided, will fallback to
   * EVERSTACK_BASE_URL. Everstack serves each organization's API on its own instance host, so there is no shared default.
   */
  baseUrl?: string;
  /**
   * Minutes without activity before Everstack stops an idle sandbox (its disk under /workspace is kept and the next
   * `resume()` starts it again). Omit for the plan default (15 minutes); 0 turns idle stops off.
   */
  autoStopMinutes?: number;
  /** How long to wait for a new sandbox to report it has started, in ms (default 120000). */
  readyTimeoutMs?: number;
  /**
   * The most bytes the adapter reads from one command result or file download (default 64 MiB). A larger response is
   * cut off with an error instead of being held in memory. Everstack keeps at most 1 MiB each of a command's stdout and
   * stderr, so this mainly bounds `filesystem.readFile`.
   */
  maxResponseBytes?: number;
}

/** Default for `maxResponseBytes`: 64 MiB. */
export const EVERSTACK_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * Everstack's managed machine profiles (vCPU / MiB, each with a 20 GiB root disk).
 * Managed Everstack accepts only these exact shapes; custom sizes are self-hosted only.
 * Source: everstack `internal/sandbox/machine_profiles.go` (ManagedMachineProfiles).
 */
export const EVERSTACK_DISK_MIB = 20480;

export type EverstackMachineSize = 'nano' | 'small' | 'medium' | 'large' | 'xlarge';

export const EVERSTACK_MACHINES: Readonly<Record<EverstackMachineSize, { cpu: number; memoryMiB: number }>> = Object.freeze({
  nano: { cpu: 0.5, memoryMiB: 512 },
  small: { cpu: 1, memoryMiB: 1024 },
  medium: { cpu: 2, memoryMiB: 2048 },
  large: { cpu: 4, memoryMiB: 4096 },
  xlarge: { cpu: 8, memoryMiB: 8192 },
});

/**
 * Standard sizes Everstack's profiles satisfy. Profiles carry 1 GiB per vCPU, so only `xs` (1 vCPU / 1 GiB) has a
 * qualifying shape: `small`. The 2, 4 and 8 vCPU profiles fall below the 4, 8 and 16 GiB floors of md, lg and xl.
 */
export const EVERSTACK_SIZES: Readonly<Partial<Record<string, { size: EverstackMachineSize; vcpus: number; memoryMiB: number }>>> = Object.freeze({
  xs: { size: 'small', vcpus: 1, memoryMiB: 1024 },
});

export const everstackSizes: InstanceSizeResolver<EverstackConfig> = (_config, profile, options) => {
  if (options?.size !== undefined) throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Everstack size field');
  const shape = EVERSTACK_SIZES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `Everstack has no ${profile.sizeClass} shape; its machines are nano 0.5/0.5, small 1/1, medium 2/2, large 4/4 and xlarge 8/8 (vCPU / GiB). Pass the native size to use one.`,
    };
  }
  return { status: 'supported', nativeOptions: { size: shape.size }, resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB: EVERSTACK_DISK_MIB } };
};

/**
 * A sandbox runs until it is deleted: auto-delete defaults to never and create takes no absolute lifetime field
 * (everstack `agents_sandbox_connect.go`, auto_delete_interval -1). Idle sandboxes stop after the auto-stop window and
 * keep their /workspace disk, which is an idle stop, not a lifetime cap. `timeout` sets nothing here.
 */
export const everstackLifetime = { unbounded: true } as const;

/**
 * `runCommand` is answered in one HTTP response once the command ends. In Node the adapter sends it over `node:https`,
 * waiting for the command's timeout plus a minute (Node's `fetch` gives up after 300 s of silence), and caps a command
 * at 59 minutes, a minute under the one-hour read timeout of Everstack's ingress, so the exit frame arrives before the
 * ingress closes the connection. A running command counts as activity, so the idle auto-stop does not cut it off.
 * A command with no `timeout` is stopped after 5 minutes (Everstack's own default is 30 s, which the adapter raises).
 */
export const EVERSTACK_COMMAND_MAX_MS = 3_540_000;
export const EVERSTACK_COMMAND_DEFAULT_MS = 300_000;
export const everstackCommandLimit: DeclaredCommandLimit = { maxMs: EVERSTACK_COMMAND_MAX_MS, defaultMs: EVERSTACK_COMMAND_DEFAULT_MS };

/** Stop keeps the /workspace disk but not memory or running processes; resume boots the sandbox again. */
export const everstackPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `everstack(config)`: `sizes`, `regions`, `sandbox.lifetime`,
 * `sandbox.pause` and `sandbox.commandLimit`, built the same way `defineProvider` builds them, without the SDK.
 */
export function everstackMetadata(config: EverstackConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'everstack',
    sizes: createInstanceSizeManager(config, everstackSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...everstackLifetime, extendable: false }, pause: everstackPauseCapabilities, commandLimit: everstackCommandLimit },
  };
}
