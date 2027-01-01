/**
 * What Archil declares — sizes and regions — without `disk`. `index.ts` passes
 * these to `defineProvider`; `archilMetadata` is published as
 * `@computesdk/archil/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type { InstanceSizeManager, InstanceSizeResolver, DeclaredCommandLimit, LifetimeCapabilities, RegionClass, RegionManager, RegionResolver, PauseCapabilities, SnapshotCapabilities } from '@computesdk/provider';

// Persistent sandbox limits: vcpu_count 1-32, mem_size_mib 256-65536 (integers).
export const ARCHIL_MAX_VCPUS = 32;
export const ARCHIL_MAX_MEMORY_MIB = 65_536;

/** https://docs.archil.com: Archil's US regions by standard area. */
export const ARCHIL_US_REGIONS: Readonly<Record<string, RegionClass>> = {
  'aws-us-east-1': 'us-east',
  'aws-us-west-2': 'us-west',
  'gcp-us-central1': 'us-central',
};

const REGION_COLORS: Record<string, string> = {
  'gcp-us-central1': 'blue',
};

export function regionToBaseUrl(region: string): string {
  const dash = region.indexOf('-');
  if (dash <= 0 || dash === region.length - 1) {
    throw new Error(
      `Invalid Archil region "${region}". Expected "{cloud}-{suffix}", e.g. "aws-us-east-1".`,
    );
  }
  const cloud = region.slice(0, dash);
  const suffix = region.slice(dash + 1);
  const color = REGION_COLORS[region] ?? 'green';
  return `https://control.${color}.${suffix}.${cloud}.prod.archil.com`;
}

/**
 * Archil execution mode:
 * - "persistent" (default): a persistent sandbox VM run through the process API.
 * - "exec": serverless per-command containers on an existing disk (opt-in).
 */
export type ArchilExecutionMode = 'exec' | 'persistent';

export interface ArchilConfig {
  /** Archil API key. Falls back to ARCHIL_API_KEY env var. */
  apiKey?: string;
  /** Archil region (e.g. "aws-us-east-1"). Falls back to ARCHIL_REGION env var. */
  region?: string;
  /** Override the control-plane base URL (useful for testing). */
  baseUrl?: string;
  /**
   * Which Archil compute surface to use. Falls back to ARCHIL_EXECUTION, then
   * "persistent": create() provisions a persistent sandbox VM. "exec"
   * resolves create({ diskId }) to a disk exec handle instead. Per-sandbox
   * override: `ephemeral` on create() options (true -> exec handle, false ->
   * persistent VM).
   */
  execution?: ArchilExecutionMode;
  /**
   * The account's plan, for the declared lifetime limit (`maxMs`). Without it the Free
   * plan's 30 minutes are declared. Timeouts are sent as given either way.
   */
  lifetimePlan?: ArchilLifetimePlan;
}

/** Plans with a published session length (see archilLifetime). */
export type ArchilLifetimePlan = 'free' | 'developer' | 'team';

export function resolveExecution(config: ArchilConfig): ArchilExecutionMode {
  if (config.execution) return config.execution;
  const fromEnv = process.env.ARCHIL_EXECUTION?.trim().toLowerCase();
  if (!fromEnv) return 'persistent';
  if (fromEnv === 'exec' || fromEnv === 'persistent') return fromEnv;
  throw new Error(
    `Invalid ARCHIL_EXECUTION "${process.env.ARCHIL_EXECUTION}". Expected "persistent" (default) or "exec".`,
  );
}

function resolveSizingExecution(
  config: ArchilConfig,
  options?: { ephemeral?: boolean },
): ArchilExecutionMode {
  if (options?.ephemeral !== undefined) return options.ephemeral ? 'exec' : 'persistent';
  return resolveExecution(config);
}

// Each Archil key works in one region, so the config's region is where every sandbox runs.
export const archilRegions: RegionResolver<ArchilConfig> = {
  support: (config) => {
    const region = config.region ?? process.env.ARCHIL_REGION;
    const area = region ? ARCHIL_US_REGIONS[region] : undefined;
    if (area && config.baseUrl && config.baseUrl.replace(/\/+$/, '') !== regionToBaseUrl(region!)) {
      return { placement: 'unknown', regions: {}, reason: 'An Archil baseUrl override does not say which region it serves.' };
    }
    return area
      ? { placement: 'per-account', regions: { [area]: [region!] } }
      : { placement: 'per-account', regions: {}, ...(region ? {} : { reason: 'No Archil region is configured.' }) };
  },
  catalog: () => {
    const regions: Partial<Record<RegionClass, string[]>> = {};
    for (const [id, area] of Object.entries(ARCHIL_US_REGIONS)) {
      regions[area] = [...(regions[area] ?? []), id];
    }
    return { placement: 'per-account', regions };
  },
};

export const archilSizes: InstanceSizeResolver<ArchilConfig> = (config, profile, options) => {
  if (options?.sandbox !== undefined && (options.sandbox === null || typeof options.sandbox !== 'object' || Array.isArray(options.sandbox))) {
    throw new InstanceSizeError('invalid', 'sandbox must be an object when requesting sizeClass');
  }
  if (options?.vcpuCount !== undefined || options?.memSizeMiB !== undefined ||
      options?.vcpu_count !== undefined || options?.mem_size_mib !== undefined ||
      options?.sandbox?.vcpu_count !== undefined || options?.sandbox?.mem_size_mib !== undefined ||
      options?.sandbox?.vcpuCount !== undefined || options?.sandbox?.memSizeMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Archil CPU/memory fields');
  }
  if (options?.snapshotId !== undefined || options?.sandboxId !== undefined || options?.instanceId !== undefined) {
    return { status: 'unsupported', reason: 'Archil attach/fork does not apply CPU/RAM overrides; create a new persistent VM to request a standard size.' };
  }
  if (resolveSizingExecution(config, options) !== 'persistent') {
    return { status: 'unavailable', reason: 'Archil exec containers do not expose VM sizing. Drop execution: "exec" (persistent VMs are the default) or set ephemeral: false.' };
  }
  if (profile.vcpus > ARCHIL_MAX_VCPUS || profile.memoryMiB > ARCHIL_MAX_MEMORY_MIB) {
    return {
      status: 'unsupported',
      reason: `Archil sandboxes allow at most ${ARCHIL_MAX_VCPUS} vCPU and ${ARCHIL_MAX_MEMORY_MIB} MiB (64 GiB) of memory; ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.`,
    };
  }
  return { status: 'supported', nativeOptions: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB } };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const archilPauseCapabilities: PauseCapabilities = { memory: true, createOptions: { ephemeral: false } };

// `maxTtlSeconds` is "60–86,400 seconds" (a session pauses after at most 24 hours), and "On the Free
// plan, a session lasts at most 30 minutes ... a longer `maxTtlSeconds` ... is refused with `403`"
// (https://docs.archil.com/compute/sandboxes/introduction, "Setting a time to live";
// https://docs.archil.com/reference/limits, "Max session length"). No `defaultMs`: Archil's own
// default (24 h, 30 min on Free) applies when no `timeout` is sent, and it depends on the plan.
export const archilLifetime: { readonly maxMs: number; readonly maxMsByPlan: Readonly<Record<ArchilLifetimePlan, number>> } = {
  maxMs: 1_800_000,
  maxMsByPlan: { free: 1_800_000, developer: 86_400_000, team: 86_400_000 },
};

/** The lifetime for a config: with `lifetimePlan`, that plan's limit is `maxMs`. */
export function archilLifetimeFor(config: ArchilConfig = {}): { readonly maxMs: number; readonly maxMsByPlan?: Readonly<Record<string, number>> } {
  return lifetimeForPlan('Archil', archilLifetime, config.lifetimePlan);
}

// Persistent VMs (the default) run commands over Archil's process WebSocket (`disk` SDK
// vm.processes.start), with no client deadline unless `timeout` is given; Archil documents no
// per-command maximum. Opt-in exec mode is one HTTP request (disks.exec) on the SDK's undici agent.
export const archilCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A fork copies the VM's memory and whole disk, so restores keep the
 * rootfs (including /tmp) and running processes; the source keeps running.
 */
export const archilSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: true,
  destroysSource: false,
  createOptions: { ephemeral: false },
};

/**
 * Overlapping `runCommand` calls run side by side (`provider.sandbox.concurrentCommands`):
 * each is its own process on the VM (a disk-mode command is its own exec request), and
 * calls share no session.
 */
export const archilConcurrentCommands = true;

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`): it becomes
 * the persistent VM's `baseImage`, a real image ref (`ubuntu`, `node:24-bookworm`,
 * `ghcr.io/…`, a digest pin), not a registered artifact.
 */
export const archilOciImages = true;

/**
 * The provider's declarations for a config, matching `archil(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without `disk`.
 */
export function archilMetadata(config: ArchilConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities; readonly concurrentCommands?: true; readonly ociImages?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'archil',
    sizes: createInstanceSizeManager(config, archilSizes),
    regions: createRegionManager(config, archilRegions),
    sandbox: { lifetime: { ...archilLifetimeFor(config), extendable: false }, commandLimit: archilCommandLimit, pause: archilPauseCapabilities, concurrentCommands: archilConcurrentCommands, ociImages: archilOciImages },
    snapshot: { capabilities: archilSnapshotCapabilities },
  };
}
