/**
 * Cathedral provider declarations — sizes, regions, lifetime, command limits,
 * and pause capabilities — without the runtime adapter.
 *
 * Published as `@computesdk/cathedral/metadata` so routers and planners can
 * inspect Cathedral's capabilities without importing runtime code.
 */

import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
} from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
} from '@computesdk/provider';

export type CathedralNetworkMode = 'deny_all' | 'internet' | 'allowlist';

export type CathedralTemplateSize =
  | 'sealed-1x2'
  | 'sealed-2x4'
  | 'sealed-4x8'
  | 'sealed-6x12'
  | 'sealed-8x16'
  | 'sealed-12x24';

export interface CathedralConfig {
  /** Cathedral API key; falls back to CATHEDRAL_API_KEY. */
  apiKey?: string;
  /** Cathedral API base URL; falls back to CATHEDRAL_API_BASE / CATHEDRAL_BASE_URL / https://cathedral.computer. */
  baseUrl?: string;
  /** Optional team UUID sent as X-Cathedral-Team; falls back to CATHEDRAL_TEAM_ID. */
  teamId?: string;
  /** Default sealed size template (default: 'sealed-2x4'). */
  template?: string;
  /** Optional default OCI container image (e.g. 'node:22'). */
  image?: string;
  /** Default outbound network mode (default: 'internet'). */
  network?: CathedralNetworkMode;
  /** Allowed hostnames/CIDRs when network is 'allowlist'. */
  egressAllowlist?: string[];
  /** Default sandbox lifetime in ms. Omit for no stop timer (runs until destroyed). */
  timeout?: number;
  /**
   * Explicit per-sandbox spend cap in USD. When `timeout` is set without `maxSpendUsd`,
   * defaults to covering at least 24 hours at the template rate (with 25% headroom) so
   * `extendLifetime()` can extend short-timeout sandboxes (Cathedral's `/lifetime` API
   * cannot raise `max_spend_usd` after creation). Omitted when `timeout` is omitted.
   */
  maxSpendUsd?: string | number;
  /** Restrict placement to Cathedral-operated sealed hosts. */
  ownHostsOnly?: boolean;
  /** Hardware requirement sent on create (default: 'amd_sev_snp'). */
  requiredHardware?: 'amd_sev_snp';
}

export interface CathedralSizeSpec {
  readonly template: CathedralTemplateSize;
  readonly vcpus: number;
  readonly memoryGiB: number;
  readonly memoryMiB: number;
  readonly defaultDiskGiB: number;
  readonly hourlyRateUsd: number;
}

/**
 * Cathedral sealed pool shapes published by GET /v1/sandboxes/catalog
 * (https://cathedral.computer/openapi.json). Every size includes 50 GiB disk.
 */
export const CATHEDRAL_SIZES: readonly CathedralSizeSpec[] = [
  { template: 'sealed-1x2', vcpus: 1, memoryGiB: 2, memoryMiB: 2048, defaultDiskGiB: 50, hourlyRateUsd: 0.005 },
  { template: 'sealed-2x4', vcpus: 2, memoryGiB: 4, memoryMiB: 4096, defaultDiskGiB: 50, hourlyRateUsd: 0.01 },
  { template: 'sealed-4x8', vcpus: 4, memoryGiB: 8, memoryMiB: 8192, defaultDiskGiB: 50, hourlyRateUsd: 0.02 },
  { template: 'sealed-6x12', vcpus: 6, memoryGiB: 12, memoryMiB: 12288, defaultDiskGiB: 50, hourlyRateUsd: 0.03 },
  { template: 'sealed-8x16', vcpus: 8, memoryGiB: 16, memoryMiB: 16384, defaultDiskGiB: 50, hourlyRateUsd: 0.04 },
  { template: 'sealed-12x24', vcpus: 12, memoryGiB: 24, memoryMiB: 24576, defaultDiskGiB: 50, hourlyRateUsd: 0.06 },
] as const;

export const CATHEDRAL_DEFAULT_TEMPLATE: CathedralTemplateSize = 'sealed-2x4';
export const CATHEDRAL_DEFAULT_DISK_GIB = 50;
export const CATHEDRAL_DISK_GIB_OPTIONS = [10, 20, 50, 100] as const;

const SIZE_BY_SHAPE = new Map<string, CathedralSizeSpec>(
  CATHEDRAL_SIZES.map((spec) => [`${spec.vcpus}/${spec.memoryMiB}`, spec]),
);

const NATIVE_SIZE_FIELDS = ['cpu', 'vcpus', 'cpus', 'memory', 'memoryMiB', 'memoryMb', 'memMiB', 'resources'] as const;

export function megabytesToGiB(mb: unknown): number | undefined {
  return typeof mb === 'number' && Number.isFinite(mb) && mb > 0 ? Math.ceil(mb / 1024) : undefined;
}

export function findCathedralSize(template?: string, cpu?: number, memoryGiB?: number): CathedralSizeSpec | undefined {
  if (template) {
    const exact = CATHEDRAL_SIZES.find((s) => s.template === template);
    if (exact) return exact;
  }
  if (cpu !== undefined || memoryGiB !== undefined) {
    return CATHEDRAL_SIZES.find(
      (s) => (cpu === undefined || s.vcpus >= cpu) && (memoryGiB === undefined || s.memoryGiB >= memoryGiB),
    );
  }
  return CATHEDRAL_SIZES.find((s) => s.template === CATHEDRAL_DEFAULT_TEMPLATE);
}

/**
 * Cathedral's shared sealed pool places rooms automatically across sealed hosts.
 */
export const cathedralRegions: RegionResolver<CathedralConfig> = {
  support: () => ({
    placement: 'provider-placed',
    regions: {},
    reason: 'Cathedral places sealed pool sandboxes automatically across available AMD SEV-SNP hosts.',
  }),
};

export const cathedralSizes: InstanceSizeResolver<CathedralConfig> = (_config, profile, options) => {
  if (NATIVE_SIZE_FIELDS.some((field) => options?.[field] !== undefined)) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Cathedral cpu/memory/resources fields');
  }
  const match = SIZE_BY_SHAPE.get(`${profile.vcpus}/${profile.memoryMiB}`);
  if (!match) {
    return {
      status: 'unsupported',
      reason: `Cathedral has no ${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GiB sealed shape; available shapes are 1/2 (sealed-1x2), 2/4 (sealed-2x4), 4/8 (sealed-4x8), 6/12 (sealed-6x12), 8/16 (sealed-8x16), and 12/24 (sealed-12x24).`,
    };
  }
  const requestedDiskGiB = megabytesToGiB(options?.diskMb ?? options?.diskMiB);
  const diskGiB = requestedDiskGiB ?? match.defaultDiskGiB;
  return {
    status: 'supported',
    nativeOptions: { templateId: match.template },
    resolved: {
      vcpus: match.vcpus,
      memoryMiB: match.memoryMiB,
      diskMiB: diskGiB * 1024,
    },
  };
};

/**
 * Metered Cathedral sealed pool sandboxes created without `lifetime_seconds`
 * stay alive until destroyed (auto-renewed via keep-alive). Free-credit
 * accounts are capped at 24h (86400s).
 * https://cathedral.computer/openapi.json
 */
export const cathedralLifetime = { unbounded: true } as const;

/**
 * Sync exec (`POST /v1/sandboxes/{id}/exec`) runs up to 45 s; longer commands
 * automatically use background exec (`POST /v1/sandboxes/{id}/execs`) and
 * long-poll up to 14,400 s (4 hours).
 * https://cathedral.computer/openapi.json
 */
export const cathedralCommandLimit: DeclaredCommandLimit = {
  maxMs: 14_400_000,
  defaultMs: 45_000,
};

/**
 * Sealed pool pause/resume (`POST .../pause`, `POST .../resume`) freezes
 * processes in place and preserves RAM and filesystem state.
 */
export const cathedralPauseCapabilities: PauseCapabilities = {
  memory: true,
};

export function cathedralMetadata(config: CathedralConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime: LifetimeCapabilities;
    readonly commandLimit: DeclaredCommandLimit;
    readonly pause: PauseCapabilities;
  };
} {
  return {
    name: 'cathedral',
    sizes: createInstanceSizeManager(config, cathedralSizes),
    regions: createRegionManager(config, cathedralRegions),
    sandbox: {
      lifetime: { ...cathedralLifetime, extendable: true },
      commandLimit: cathedralCommandLimit,
      pause: cathedralPauseCapabilities,
    },
  };
}
