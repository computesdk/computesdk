/**
 * What Lightning AI declares — sizes, lifetime and pause — without `@lightningai/sdk`.
 * `index.ts` passes these to `defineProvider`; `lightningMetadata` is published
 * as `@computesdk/lightning/metadata` for callers that only need to price, size
 * or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface LightningConfig {
  /** Lightning AI API key - falls back to LIGHTNING_SANDBOX_API_KEY, then LIGHTNING_API_KEY env vars. */
  apiKey?: string;
  /** Lightning Cloud base URL - falls back to LIGHTNING_CLOUD_URL, then production. */
  baseUrl?: string;
  /** Instance type for new sandboxes (e.g. "cpu-1", "cpu-2", ... "cpu-16"). Defaults to "cpu-1". */
  instanceType?: string;
  /** Curated runtime image for new sandboxes (e.g. "node24", "python313"). */
  runtime?: string;
  /** Whether new sandboxes persist filesystem state across stops via auto-snapshots. */
  persistent?: boolean;
  /** Request spot capacity for new sandboxes. */
  spot?: boolean;
  /** Ports to expose on new sandboxes when none are supplied per-create. */
  ports?: number[];
  /** Maximum sandbox lifetime in milliseconds before auto-stop. */
  timeout?: number;
}

/**
 * Lightning's listed CPU instance types (docs: platform/build/sandbox#instance-types) and their
 * default writable disk (SDK `CreateSandboxParams.storageGb`). RAM and disk are listed in GB,
 * read as GiB. Each standard size takes the smallest type whose vCPU and RAM put it in that size.
 */
export const LIGHTNING_SIZE_INSTANCE_TYPES: Readonly<Partial<Record<InstanceSizeClass, {
  readonly instanceType: string; readonly vcpus: number; readonly memoryMiB: number; readonly diskMiB?: number;
}>>> = Object.freeze({
  // cpu-1's default disk is listed only as "≈5 GB", so no exact diskMiB is declared.
  xs: Object.freeze({ instanceType: 'cpu-1', vcpus: 1, memoryMiB: 1024 }),
  md: Object.freeze({ instanceType: 'cpu-2', vcpus: 2, memoryMiB: 8192, diskMiB: 10240 }),
  lg: Object.freeze({ instanceType: 'cpu-4', vcpus: 4, memoryMiB: 16384, diskMiB: 40960 }),
  xl: Object.freeze({ instanceType: 'cpu-8', vcpus: 8, memoryMiB: 32768, diskMiB: 61440 }),
  '2xl': Object.freeze({ instanceType: 'cpu-16', vcpus: 16, memoryMiB: 65536, diskMiB: 81920 }),
});

const UNSUPPORTED_SIZE_REASONS: Partial<Record<InstanceSizeClass, string>> = {
  sm: 'Lightning has no 1-vCPU instance type with 2 GiB RAM: cpu-1 has 1 GB, and cpu-2 (2 vCPU / 8 GB) is the md size.',
  '3xl': 'Lightning\'s largest instance type is cpu-16 (16 vCPU / 64 GB); it has no 32-vCPU type.',
};

export const lightningSizes: InstanceSizeResolver<LightningConfig> = (_config, profile, options) => {
  if (options?.instanceType !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Lightning instanceType');
  }
  const storageGb = options?.storageGb;
  if (storageGb !== undefined && (typeof storageGb !== 'number' || !Number.isSafeInteger(storageGb) || storageGb < 0)) {
    throw new InstanceSizeError('invalid', 'storageGb must be a non-negative integer number of GB');
  }
  const shape = LIGHTNING_SIZE_INSTANCE_TYPES[profile.sizeClass];
  if (!shape) {
    return { status: 'unsupported', reason: UNSUPPORTED_SIZE_REASONS[profile.sizeClass] ?? `Lightning has no instance type for ${profile.sizeClass}.` };
  }
  // A storageGb override replaces the instance type's default disk; 0 inherits it.
  const diskMiB = storageGb ? storageGb * 1024 : shape.diskMiB;
  return {
    status: 'supported',
    nativeOptions: { instanceType: shape.instanceType },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, ...(diskMiB === undefined ? {} : { diskMiB }) },
  };
};

/**
 * Lightning sets no lifetime unless asked: a sandbox "keeps running until you
 * delete it or its `timeout` stops it", and `timeout` is optional with no
 * default and no published maximum ("The maximum lifetime in milliseconds")
 * - https://lightning.ai/docs/platform/build/sandbox.md,
 * https://lightning.ai/docs/platform/developers/reference/cli/sandbox.md#lightning-sandbox-create.
 * The adapter forwards a requested `timeout` as-is and sends none otherwise,
 * on every create path (fresh and snapshot). Spot interruption (`spot: true`)
 * is not a timeout, so it does not change the declaration.
 */
export const lightningLifetime = { unbounded: true } as const;

// runCommand (index.ts) ignores `timeout` and makes one buffered POST /v1/core/sandboxes/{id}/commands
// (@lightningai/sdk 2026.12.16 dist/sandbox.js _runCommandRaw), whose transport destroys a request
// that waits longer than readTimeoutMs for its response: 30 s by default (dist/runtime/config.js,
// LIGHTNING_CLOUD_READ_TIMEOUT overrides it; dist/runtime/transport.js send()).
export const lightningCommandLimit: DeclaredCommandLimit = { maxMs: 30_000 };

/**
 * Pause = `stop()` + `resume()`. Only a persistent sandbox can be resumed
 * (its files come back from an auto-snapshot; processes and memory do not);
 * stopping any other sandbox deletes it - https://lightning.ai/docs/platform/developers/sandbox.md#stop.
 */
export const lightningPauseCapabilities: PauseCapabilities = { memory: false, createOptions: { persistent: true } };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `Sandbox.createSnapshot()` captures a running sandbox's filesystem (no memory) and waits
 * until the snapshot is `ready`; `create({ snapshotId })` boots it through `Sandbox.create`'s
 * `snapshotId`. /tmp (and other platform defaults) are not kept, so data that must survive a
 * restore lives under $HOME.
 */
export const lightningSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false, excludes: ['/tmp'] };

/**
 * The provider's declarations for a config, matching `lightning(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function lightningMetadata(config: LightningConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'lightning',
    sizes: createInstanceSizeManager(config, lightningSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...lightningLifetime, extendable: true }, pause: lightningPauseCapabilities, commandLimit: lightningCommandLimit },
    snapshot: { capabilities: lightningSnapshotCapabilities },
  };
}
