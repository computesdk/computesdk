/**
 * What Freestyle declares — sizes and lifetime — without `freestyle`.
 * `index.ts` passes these to `defineProvider`; `freestyleMetadata` is published
 * as `@computesdk/freestyle/metadata` for callers that only need to price, size
 * or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeSupport,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
} from '@computesdk/provider';

/** Subset of `FreestyleConfig` without `freestyle` SDK types. */
export interface FreestyleMetadataConfig {
  /** Freestyle API key. Falls back to the `FREESTYLE_API_KEY` environment variable. */
  apiKey?: string;
  /**
   * Snapshot every sandbox boots from — an `sh-…` id or one of your slugs.
   * Falls back to `FREESTYLE_SNAPSHOT_ID`. When unset, the provider bakes a
   * Node + Python snapshot once per account and reuses it.
   */
  snapshotId?: string;
  /** API base URL. Falls back to `FREESTYLE_API_URL`, then the SDK default. */
  baseUrl?: string;
  /** Idle seconds before Freestyle stops the VM (default 300). */
  idleTimeoutSeconds?: number;
  /** Default wall-clock limit for a single command, in milliseconds (default 300000). */
  timeout?: number;
  /**
   * Keep the VM (and its disk) after it stops instead of deleting it. By default
   * a stopped or paused VM is kept for five minutes, so it can be resumed, then
   * deleted; the shared `ephemeral: true` create option deletes it on stop.
   */
  persistent?: boolean;
  /**
   * Outbound network policy. A Freestyle VM reaches nothing unless a rule says
   * so; the default allows all outbound so `npm`/`pip` work. Pass `{ rules: [] }`
   * for a sealed sandbox.
   */
  firewall?: unknown;
}

/** What the runtime snapshot boots with; `resize` can only grow from here. */
export const RUNTIME_VCPUS = 4;
export const RUNTIME_MEMORY_MIB = 8192;
/** The runtime snapshot is baked from the platform default, whose disk is 32 GB (the API counts storage in 1000s). */
export const RUNTIME_DISK_MIB = 32_000;
/**
 * Freestyle's smallest public Ubuntu snapshot, booted as-is for `md` because
 * resize cannot shrink the runtime snapshot. Same image as the default, with
 * Node.js and Python preinstalled.
 */
export const SM_BASE_SNAPSHOT = { slug: 'freestyle/ubuntu-sm', vcpus: 2, memoryMiB: 4096, diskMiB: 16_000 } as const;

export const freestyleSizes: InstanceSizeResolver<FreestyleMetadataConfig> = (config, profile, options): InstanceSizeSupport => {
  if (options?.cpu !== undefined || options?.memory !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Freestyle cpu/memory fields');
  }
  if (options?.sandboxId || options?.snapshotId || options?.templateId || config.snapshotId ||
    (typeof process !== 'undefined' && process.env?.FREESTYLE_SNAPSHOT_ID)) {
    return { status: 'unsupported', reason: 'The snapshot sets the base size of a Freestyle VM; standard sizes apply to the default runtime snapshot only.' };
  }
  if (profile.vcpus === SM_BASE_SNAPSHOT.vcpus && profile.memoryMiB === SM_BASE_SNAPSHOT.memoryMiB) {
    return {
      status: 'supported',
      nativeOptions: { snapshotId: SM_BASE_SNAPSHOT.slug, cpu: profile.vcpus, memory: profile.memoryMiB },
      resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: SM_BASE_SNAPSHOT.diskMiB },
    };
  }
  if (profile.vcpus < RUNTIME_VCPUS || profile.memoryMiB < RUNTIME_MEMORY_MIB) {
    return {
      status: 'unsupported',
      reason: `Freestyle resize is grow-only and its smallest Ubuntu snapshot is ${SM_BASE_SNAPSHOT.vcpus} vCPU / ${SM_BASE_SNAPSHOT.memoryMiB} MiB; it lists no ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB shape.`,
    };
  }
  // Grown from the runtime snapshot, whose disk is not resized.
  return {
    status: 'supported',
    nativeOptions: { cpu: profile.vcpus, memory: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: RUNTIME_DISK_MIB },
  };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const freestylePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * No fixed runtime cap. Every Freestyle deadline is optional: `ttlSeconds`
 * ("Delete the VM this many seconds after it is created ... -1 (or omitting
 * this) means no deadline"), `maxRunSeconds` and `maxRunTotalSeconds` ("-1 (or
 * omitting this) means no cap") — freestyle SDK dist/vms/types.d.ts:281-299
 * (`CreateVmOptions`); https://www.freestyle.sh/docs/vms/lifecycle and
 * /docs/vms/pricing-and-limits list no run-time limit on any plan. A `timeout`
 * becomes `ttlSeconds` (no documented maximum; `extendLifetime` moves it), and
 * none sets no deadline. Idle behaviour: with no `timeout`, `idleTimeoutSeconds`
 * (adapter default 300) pauses a VM with no network activity, memory kept,
 * resumed on the next start or traffic; while paused, `autoDeleteSeconds`
 * (adapter default 300 s, plan-capped on some plans) deletes it unless
 * `persistent`/`ephemeral: false`. A `timeout` turns the idle pause off (-1)
 * unless `config.idleTimeoutSeconds` is set, so the VM runs for its lifetime.
 */
export const freestyleLifetime = { unbounded: true } as const;

/**
 * The provider's declarations for a config, matching `freestyle(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function freestyleMetadata(config: FreestyleMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'freestyle',
    sizes: createInstanceSizeManager(config, freestyleSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...freestyleLifetime, extendable: true }, pause: freestylePauseCapabilities },
  };
}
