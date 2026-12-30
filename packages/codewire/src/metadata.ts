/**
 * What Codewire declares — sizes, regions, lifetime — without `@codewire/sdk`.
 * `index.ts` passes these to `defineProvider`; `codewireMetadata` is published
 * as `@computesdk/codewire/metadata` for callers that only need to price, size
 * or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export type CodewireIsolationTier = 'standard' | 'gvisor' | 'confidential';

export interface CodewireConfig {
  /** Codewire API key (`cw_...`). Falls back to `CODEWIRE_API_KEY`. */
  apiKey?: string;
  /** Codewire organization ID. Falls back to `CODEWIRE_ORGANIZATION_ID` / `CODEWIRE_ORG_ID`, or auto-discovered from the API key. */
  organizationId?: string;
  /** Codewire API base URL. Falls back to `CODEWIRE_API_URL` / `CODEWIRE_SERVER_URL` / `https://codewire.sh`. */
  apiUrl?: string;
  /** Default isolation tier (`standard` Cloud Hypervisor VM or `gvisor`). Defaults to `standard`. */
  isolationTier?: CodewireIsolationTier;
  /** Default sandbox TTL in seconds. Defaults to `3600`. */
  defaultTtlSeconds?: number;
  /** Default workspace CPU millicores when not overridden per-create. Omit to use platform warm-pool defaults. */
  cpuMillicores?: number;
  /** Default workspace memory in MiB when not overridden per-create. Omit to use platform warm-pool defaults. */
  memoryMiB?: number;
  /** Default workspace disk in GiB when not overridden per-create. Omit to use platform warm-pool defaults. */
  diskGiB?: number;
  /** Per-request HTTP timeout in milliseconds (not a sandbox lifetime; use `defaultTtlSeconds`). Defaults to `120_000`. */
  timeout?: number;
  /** How long `create` waits for a new sandbox to report `running` in milliseconds. Defaults to `300_000` (`600_000` for snapshot restores). */
  readyTimeoutMs?: number;
}

export const DEFAULT_TTL_SECONDS = 3600;

export const CODEWIRE_SIZE_SHAPES: Readonly<
  Partial<Record<InstanceSizeClass, { vcpus: number; memoryMiB: number; diskGiB: number }>>
> = Object.freeze({
  xs: Object.freeze({ vcpus: 1, memoryMiB: 1024, diskGiB: 120 }),
  sm: Object.freeze({ vcpus: 1, memoryMiB: 2048, diskGiB: 120 }),
  md: Object.freeze({ vcpus: 2, memoryMiB: 4096, diskGiB: 120 }),
  lg: Object.freeze({ vcpus: 4, memoryMiB: 8192, diskGiB: 120 }),
  xl: Object.freeze({ vcpus: 8, memoryMiB: 16384, diskGiB: 120 }),
  '2xl': Object.freeze({ vcpus: 16, memoryMiB: 32768, diskGiB: 120 }),
});

export const codewireRegions: RegionResolver<CodewireConfig> = {
  // Codewire hosted runtime clusters currently run in Europe (ams3, fra).
  support: () => ({ placement: 'fixed', regions: { eu: ['eu'] } }),
};

export const codewireSizes: InstanceSizeResolver<CodewireConfig> = (_config, profile, options) => {
  const raw = options as Record<string, unknown> | undefined;
  if (raw?.cpuMillicores !== undefined || raw?.diskGiB !== undefined) {
    throw new InstanceSizeError(
      'conflict',
      'cannot combine sizeClass with native Codewire cpuMillicores/diskGiB'
    );
  }
  const shape = CODEWIRE_SIZE_SHAPES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: 'Codewire standard sizes span xs (1/1 GiB) through 2xl (16/32 GiB).',
    };
  }
  return {
    status: 'supported',
    nativeOptions: {
      cpuMillicores: shape.vcpus * 1000,
      memoryMiB: shape.memoryMiB,
      diskGiB: shape.diskGiB,
    },
    resolved: {
      vcpus: shape.vcpus,
      memoryMiB: shape.memoryMiB,
      diskMiB: shape.diskGiB * 1024,
    },
  };
};

/**
 * Unbounded, with the adapter's one-hour TTL default. Codewire docs
 * (https://codewire.sh/docs/environments/resources, "Defaults" table): a cloud sandbox
 * "Runs until stopped or `--ttl` expires", and the TTL is optional
 * (`ttl_seconds?: number | null`, @codewire/sdk dist/esm/types.d.ts `CreateEnvironmentRequest`)
 * with no documented maximum, so any `timeout` becomes the TTL as is.
 */
export const codewireLifetime = { unbounded: true, defaultMs: DEFAULT_TTL_SECONDS * 1000 } as const;

/**
 * Unknown, with a 60-second default. `runCodewireCommand` (process.ts) sends the caller's
 * `timeout`, or DEFAULT_EXEC_TIMEOUT_MS (60 s) when there is none, as the command's server
 * deadline. Deadlines <= 60 s use fast unary `Exec`; deadlines over 60 s automatically route
 * through `StreamExec` with periodic keepalives past the 100 s edge proxy limit.
 */
export const codewireCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 60_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const codewirePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Codewire SnapshotService captures a running standard VM live via
 * Cloud Hypervisor vm.snapshot (memory, processes, tmpfs, rootfs, and
 * /workspace) without stopping the source VM, and restores copies into
 * new environments via source_snapshot_id.
 */
export const codewireSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: true,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'eventual',
};

/**
 * The provider's declarations for a config, matching `codewire(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function codewireMetadata(config: CodewireConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'codewire',
    sizes: createInstanceSizeManager(config, codewireSizes),
    regions: createRegionManager(config, codewireRegions),
    sandbox: { lifetime: { ...codewireLifetime, extendable: true }, pause: codewirePauseCapabilities, commandLimit: codewireCommandLimit },
    snapshot: { capabilities: codewireSnapshotCapabilities },
  };
}
