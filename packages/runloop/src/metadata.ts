/**
 * What Runloop declares — sizes, regions, lifetime — without `@runloop/api-client`.
 * `index.ts` passes these to `defineProvider`; `runloopMetadata` is published as
 * `@computesdk/runloop/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider';

/**
 * Runloop-specific configuration options
 */
export interface RunloopConfig {
  /** Runloop API key - if not provided, will fallback to RUNLOOP_API_KEY environment variable */
  apiKey?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
}

// Match the platform size presets and use Runloop's default custom disk for 2xl.
const STANDARD_DISK_GIB = { xs: 4, sm: 4, md: 8, lg: 16, xl: 16, '2xl': 16 } as const;
/** Runloop custom sizes need at least 2 GiB of RAM per vCPU. */
const MIN_MEMORY_MIB_PER_VCPU = 2048;

const NATIVE_SIZE_FIELDS = [
  'resource_size_request',
  'custom_cpu_cores',
  'custom_gb_memory',
  'custom_disk_size',
] as const;

export const runloopSizes: InstanceSizeResolver<RunloopConfig> = (_config, { sizeClass, vcpus, memoryMiB }, options) => {
  // Core rejects launch_parameters; the create path also forwards top-level options.
  const conflict = NATIVE_SIZE_FIELDS.find((field) => options?.[field] !== undefined);
  if (conflict) {
    throw new InstanceSizeError('conflict', `cannot combine sizeClass with Runloop ${conflict}`);
  }
  if (sizeClass === '3xl') {
    return {
      status: 'unsupported',
      reason: 'Runloop custom sizes are capped at 16 vCPUs and 64 GiB RAM.',
    };
  }

  const diskGiB = STANDARD_DISK_GIB[sizeClass];
  // vCPU picks the class; xs takes 1 vCPU / 2 GiB, the smallest custom size with a whole vCPU.
  const sizedMemoryMiB = Math.max(memoryMiB, vcpus * MIN_MEMORY_MIB_PER_VCPU);
  const launch_parameters = {
    resource_size_request: 'CUSTOM_SIZE' as const,
    custom_cpu_cores: vcpus,
    custom_gb_memory: sizedMemoryMiB / 1024,
    custom_disk_size: diskGiB,
  };

  return {
    status: 'supported',
    resolved: { vcpus, memoryMiB: sizedMemoryMiB, diskMiB: diskGiB * 1024 },
    nativeOptions: { launch_parameters },
  };
};

// keep_alive_time_seconds shuts the devbox down for good: "Use
// `keep_alive_time_seconds` when you want a fixed maximum lifetime for the
// Devbox", and "By default, Runloop will do nothing if your Devbox is idle"
// (https://docs.runloop.ai/docs/devboxes/start-stop). This adapter sends
// 1800 s unless told otherwise, on fresh, blueprint and snapshot creates, and
// Runloop allows "Maximum is 48 hours (172800 seconds)" (LaunchParameters in
// @runloop/api-client 1.30.0 resources/shared.d.ts). `keepAlive` only resets an
// idle timer; nothing lengthens the keep-alive.
export const runloopLifetime = { defaultMs: 1_800_000, maxMs: 172_800_000 } as const;

// Unknown: commands start an execution and long-poll it (`devbox.cmd.exec` /
// `execAsync` + `result()`, @runloop/api-client 1.30.0 sdk/devbox.js,
// lib/polling.js), so no single HTTP request bounds them, and the docs state no
// limit on one command.
export const runloopCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `devboxes.snapshotDisk` saves the devbox's disk (no memory) and answers once the snapshot
 * exists (`snapshotDiskAsync` is the background variant); `create({ snapshotId })` boots it
 * through `snapshot_id`. The devbox keeps running.
 */
export const runloopSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * Overlapping `runCommand` calls run side by side (`provider.sandbox.concurrentCommands`):
 * each is its own `devbox.cmd.execAsync` execution. Seen on a live act run: checkout, dockerd
 * and runtime install ran in parallel on one devbox.
 */
export const runloopConcurrentCommands = true;

/**
 * The provider's declarations for a config, matching `runloop(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function runloopMetadata(config: RunloopConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly concurrentCommands?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'runloop',
    sizes: createInstanceSizeManager(config, runloopSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...runloopLifetime, extendable: false }, commandLimit: runloopCommandLimit, concurrentCommands: runloopConcurrentCommands },
    snapshot: { capabilities: runloopSnapshotCapabilities },
  };
}
