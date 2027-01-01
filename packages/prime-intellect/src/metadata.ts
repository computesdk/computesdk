/**
 * What Prime Intellect Sandboxes declare (sizes, GPUs, placement, lifetime, pause,
 * command limit) without the adapter's HTTP and ConnectRPC transport. `index.ts`
 * passes these to `defineProvider`; `primeIntellectMetadata` is published as
 * `@computesdk/prime-intellect/metadata` for callers that only need to price, size
 * or route. Keep transport imports out of this file.
 *
 * Sources (fetched 2027-01-01):
 * - OpenAPI: https://api.primeintellect.ai/api/v1/sandbox/openapi.json
 * - https://docs.primeintellect.ai/sandboxes/overview.md, lifecycle.md, gpus.md,
 *   pause-resume.md, networks.md, files.md
 * - Official SDK `prime-sandboxes` 0.5.30 (github.com/PrimeIntellect-ai/prime,
 *   packages/prime-sandboxes)
 */

import { createInstanceGpuManager, createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  GpuCount,
  GpuModel,
  InstanceGpuManager,
  InstanceGpuOffering,
  InstanceGpuResolver,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
} from '@computesdk/provider';

export interface PrimeIntellectConfig {
  /** Prime Intellect API key with the `sandbox` scope. Falls back to `PRIME_API_KEY`. */
  apiKey?: string;
  /**
   * Team to create and list sandboxes in (`team_id`). Falls back to `PRIME_TEAM_ID`;
   * unset (or empty) uses the key owner's personal account.
   */
  teamId?: string;
  /** Control-plane origin. Falls back to `PRIME_API_BASE_URL`, then `https://api.primeintellect.ai`. */
  baseUrl?: string;
  /** Image booted when a create passes no `image` (default `node:22`). Any public OCI image works. */
  image?: string;
  /** Default sandbox lifetime in ms when a create passes no `timeout` (default 60 minutes, Prime's own default). */
  timeout?: number;
  /** Root disk in GB when a create passes no `disk_size_gb` (default 32, Prime's documented API default). */
  diskSizeGb?: number;
  /**
   * Outbound internet. Prime blocks all egress by default; the adapter opens it
   * (`network_denylist: []`) unless this is `false` or the create passes its own
   * `network_allowlist` / `network_denylist`. Default `true`.
   */
  internet?: boolean;
  /**
   * The account's (or key's) cap on active GPUs. Prime's account default is 2
   * (https://docs.primeintellect.ai/sandboxes/gpus.md, Resource limits); set it so
   * only GPU counts the account can boot are declared. Default: every count Prime
   * offers per sandbox (1, 2, 4, 8).
   */
  gpuLimit?: number;
  /** How long `create`/`resume` wait for `RUNNING`, in ms (default 600000). */
  readyTimeoutMs?: number;
  /** Timeout for a foreground command that passes none, in ms (default 300000, the official SDK's default). */
  commandTimeoutMs?: number;
}

export const PRIME_INTELLECT_DEFAULT_BASE_URL = 'https://api.primeintellect.ai';
export const PRIME_INTELLECT_DEFAULT_IMAGE = 'node:22';

/** `timeout_minutes` "Defaults to 60. Use any negative value for no lifetime deadline." (OpenAPI CreateSandboxRequest). */
export const PRIME_INTELLECT_DEFAULT_LIFETIME_MS = 60 * 60_000;

/** `disk_size_gb` "Defaults to 32. At most 512 without GPUs and 1024 with GPUs." (OpenAPI CreateSandboxRequest). */
export const PRIME_INTELLECT_DEFAULT_DISK_GB = 32;

/** `cpu_cores` 0.1–48 and `memory_gb` "at most 128, or 196 per GPU" (OpenAPI CreateSandboxRequest). */
export const PRIME_INTELLECT_MAX_VCPUS = 48;
export const PRIME_INTELLECT_MAX_CPU_MEMORY_GB = 128;
export const PRIME_INTELLECT_MAX_MEMORY_GB_PER_GPU = 196;

/** The official SDK's foreground command timeout when none is passed (prime-sandboxes `execute_command`, 300 s). */
export const PRIME_INTELLECT_COMMAND_DEFAULT_MS = 300_000;

/** Prime's default cap on active GPUs per account (gpus.md, Resource limits). */
export const PRIME_INTELLECT_DEFAULT_ACCOUNT_GPU_LIMIT = 2;

/**
 * GPU types Prime offers on sandboxes (gpus.md, "Supported GPUs & pricing"): the
 * value sent as `gpu_type` on create, and the canonical enum that responses and
 * `GET /api/v1/sandbox/gpu-availability` use. The docs say to pass `RTX_PRO_6000`
 * on create; responses report `RTX_PRO_6000B_96GB`.
 */
export const PRIME_INTELLECT_GPU_TYPES: Readonly<Partial<Record<GpuModel, { readonly create: string; readonly canonical: string }>>> = Object.freeze({
  'a100-80': Object.freeze({ create: 'A100_80GB', canonical: 'A100_80GB' }),
  h100: Object.freeze({ create: 'H100_80GB', canonical: 'H100_80GB' }),
  'rtx-pro-6000': Object.freeze({ create: 'RTX_PRO_6000', canonical: 'RTX_PRO_6000B_96GB' }),
  h200: Object.freeze({ create: 'H200_141GB', canonical: 'H200_141GB' }),
});

/** Create aliases Prime documents per GPU type (gpus.md), upper-cased with `_` for `-` and spaces. */
const PRIME_INTELLECT_GPU_ALIASES: Readonly<Record<string, GpuModel>> = Object.freeze({
  A100: 'a100-80', A100_80GB: 'a100-80',
  H100: 'h100', H100_80GB: 'h100',
  H200: 'h200', H200_141GB: 'h200',
  RTX_PRO_6000: 'rtx-pro-6000', RTX_PRO_6000B_96GB: 'rtx-pro-6000',
});

/** The standard GPU model for a Prime `gpu_type`, accepting create aliases and canonical names. */
export function primeIntellectGpuModel(gpuType: string | null | undefined): GpuModel | undefined {
  if (!gpuType) return undefined;
  return PRIME_INTELLECT_GPU_ALIASES[gpuType.toUpperCase().replace(/[-\s]/g, '_')];
}

/**
 * List prices per GPU-hour in USD (gpus.md and overview.md, "Pricing"; the
 * overview notes its rates were "valid through December 22, 2026"). GPU time is
 * billed on top of CPU ($0.02/vCPU-h), memory ($0.0125/GiB-h) and disk
 * ($0.0002/GiB-h); spot discounts only the GPU part.
 */
export const PRIME_INTELLECT_GPU_PRICES_USD_PER_HOUR: Readonly<Partial<Record<GpuModel, { readonly onDemand: number; readonly spot: number }>>> = Object.freeze({
  h200: Object.freeze({ onDemand: 4.88, spot: 2.44 }),
  h100: Object.freeze({ onDemand: 4.29, spot: 2.145 }),
  'rtx-pro-6000': Object.freeze({ onDemand: 3.03, spot: 1.515 }),
  'a100-80': Object.freeze({ onDemand: 2.5, spot: 1.25 }),
});

export const PRIME_INTELLECT_HOST_PRICES_USD_PER_HOUR = Object.freeze({ vcpu: 0.02, memoryGiB: 0.0125, diskGiB: 0.0002 });

/** Native resource fields that conflict with `sizeClass`. */
const SIZE_CONFLICT_FIELDS = ['cpu_cores', 'memory_gb', 'cpuCores', 'memoryGb', 'cpu', 'memory', 'vcpus', 'memoryMiB'] as const;

function nativeDiskGb(config: PrimeIntellectConfig, options?: CreateInstanceOptions): number {
  const disk = (options as Record<string, unknown> | undefined)?.disk_size_gb;
  return typeof disk === 'number' && disk > 0 ? disk : (config.diskSizeGb ?? PRIME_INTELLECT_DEFAULT_DISK_GB);
}

/**
 * Prime takes any `cpu_cores` (0.1–48) and `memory_gb` (up to 128 without GPUs)
 * per create, so every standard size is sent exactly as its vCPU/RAM.
 */
export const primeIntellectSizes: InstanceSizeResolver<PrimeIntellectConfig> = (config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  const conflicts = SIZE_CONFLICT_FIELDS.filter(key => native?.[key] !== undefined);
  if (conflicts.length > 0) throw new InstanceSizeError('conflict', `cannot combine sizeClass with ${conflicts.join(', ')}`);
  const memoryGb = profile.memoryMiB / 1024;
  if (profile.vcpus > PRIME_INTELLECT_MAX_VCPUS || memoryGb > PRIME_INTELLECT_MAX_CPU_MEMORY_GB) {
    return { status: 'unsupported', reason: `Prime Intellect sandboxes take at most ${PRIME_INTELLECT_MAX_VCPUS} vCPUs and ${PRIME_INTELLECT_MAX_CPU_MEMORY_GB} GB RAM.` };
  }
  return {
    status: 'supported',
    nativeOptions: { cpu_cores: profile.vcpus, memory_gb: memoryGb },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: Math.round(nativeDiskGb(config, options) * 1024) },
  };
};

/** The GPU counts a config declares: 1, 2, 4, 8, capped by `gpuLimit`. */
function declaredCounts(config: PrimeIntellectConfig): GpuCount[] {
  const all: GpuCount[] = [1, 2, 4, 8];
  const limit = config.gpuLimit;
  return typeof limit === 'number' && Number.isFinite(limit) ? all.filter(count => count <= limit) : all;
}

/**
 * GPU sandboxes (https://docs.primeintellect.ai/sandboxes/gpus.md): 1–8 dedicated
 * NVIDIA GPUs per sandbox over PCIe passthrough, with `nvidia-smi` and CUDA in any
 * image. Two offerings per model:
 * - On-demand (`spot: false`, Prime's default): "Never preempted for other
 *   workloads". In beta: without access Prime answers
 *   `403 gpu_on_demand_beta_required`, surfaced as `PrimeIntellectGpuNotEnabledError`.
 * - Spot (`spot: true`): open to all accounts, "may be preempted with 5 minutes'
 *   notice": SIGTERM, a 5-minute grace period, then SIGKILL; the sandbox ends
 *   `TERMINATED` with `errorType: "PREEMPTED"` (reported as `terminationReason`
 *   in `getInfo().metadata`).
 *
 * CPU and memory are set apart from the GPU: `cpu_cores` up to 48 in total and
 * `memory_gb` up to 196 per GPU. The account default is 2 active GPUs in total;
 * `gpuLimit` narrows the declared counts to what the account allows.
 * GPU sandboxes can't be paused (pause-resume.md, Limitations).
 */
export const primeIntellectGpus: InstanceGpuResolver<PrimeIntellectConfig> = {
  support: (config) => {
    const counts = declaredCounts(config);
    if (counts.length === 0) {
      return { offerings: [], reason: `gpuLimit ${String(config.gpuLimit)} allows no GPUs on this Prime Intellect account.` };
    }
    const host = { kind: 'independent', maxVcpusPerGpu: PRIME_INTELLECT_MAX_VCPUS, maxMemoryMiBPerGpu: PRIME_INTELLECT_MAX_MEMORY_GB_PER_GPU * 1024 } as const;
    return {
      offerings: (Object.keys(PRIME_INTELLECT_GPU_TYPES) as GpuModel[]).flatMap((model): InstanceGpuOffering[] => [
        { model, counts, preemptible: false, host },
        { model, counts, preemptible: true, host },
      ]),
    };
  },
  nativeOptions: (offering, count) => ({
    gpu_count: count,
    gpu_type: PRIME_INTELLECT_GPU_TYPES[offering.model]!.create,
    spot: offering.preemptible === true,
  }),
};

/**
 * Prime has no region field on create and documents no locations, so placement
 * is Prime's (OpenAPI CreateSandboxRequest has `arch`, not a region).
 */
export const primeIntellectRegions: RegionResolver<PrimeIntellectConfig> = {
  support: () => ({ placement: 'provider-placed', regions: {}, reason: 'Prime Intellect places sandboxes itself; its create API has no region field.' }),
};

/**
 * `timeout_minutes` defaults to 60 and "any negative value" means no lifetime
 * deadline (OpenAPI CreateSandboxRequest; overview.md), so there is no cap. The
 * adapter sends `timeout` (or the config's) as whole minutes, rounded up.
 * `PUT /api/v1/sandbox/{id}/timeout` replaces the total lifetime, counted from
 * when the sandbox started, so it is extendable.
 */
export const primeIntellectLifetime = { unbounded: true, defaultMs: PRIME_INTELLECT_DEFAULT_LIFETIME_MS } as const;

export function primeIntellectLifetimeFor(config: PrimeIntellectConfig = {}): { readonly unbounded: true; readonly defaultMs: number } {
  const defaultMs = config.timeout ?? PRIME_INTELLECT_DEFAULT_LIFETIME_MS;
  if (typeof defaultMs !== 'number' || !Number.isFinite(defaultMs) || defaultMs <= 0) {
    throw new Error(`Prime Intellect timeout must be a positive number of milliseconds, got ${String(config.timeout)}`);
  }
  return { unbounded: true, defaultMs };
}

/**
 * A foreground command is one ConnectRPC `command_session.CommandSession/Start`
 * server stream on the sandbox gateway, sent over `node:https` (no fetch body
 * timeout), with its `timeout` as `Connect-Timeout-Ms`: "sandboxd kills a live
 * process when its Connect-Timeout-Ms expires" (prime-sandboxes sandbox.py). A
 * command with no timeout gets `commandTimeoutMs` (300 s, the SDK's default).
 * Prime documents no maximum, and the gateway's own limit on a long-lived stream
 * is not published, so the maximum is unknown.
 */
export const primeIntellectCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: PRIME_INTELLECT_COMMAND_DEFAULT_MS };

export function primeIntellectCommandLimitFor(config: PrimeIntellectConfig = {}): DeclaredCommandLimit {
  return { unknown: true, defaultMs: config.commandTimeoutMs ?? PRIME_INTELLECT_COMMAND_DEFAULT_MS };
}

/**
 * "Pausing a sandbox saves its memory and disk ... running processes, open files,
 * and in-memory state carry on" (pause-resume.md). GPU sandboxes and sandboxes
 * with volumes can't be paused; `pause` refuses a GPU sandbox before calling Prime.
 */
export const primeIntellectPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * create's `image` boots any public OCI image as `docker_image` (the first VM use of
 * an image builds its VM artifact while the sandbox is PENDING, OpenAPI
 * `pendingImageBuildId`). Commands run under `bash` when the image has it, else `sh`.
 */
export const primeIntellectOciImages = true;

/**
 * The provider's declarations for a config, matching `primeIntellect(config)`:
 * `sizes`, `regions`, `gpus`, `sandbox.lifetime`, `sandbox.pause`,
 * `sandbox.commandLimit` and `sandbox.ociImages`, without the transport.
 */
export function primeIntellectMetadata(config: PrimeIntellectConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly gpus: InstanceGpuManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly pause?: PauseCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
    readonly ociImages?: true;
  };
} {
  return {
    name: 'prime-intellect',
    sizes: createInstanceSizeManager(config, primeIntellectSizes),
    regions: createRegionManager(config, primeIntellectRegions),
    gpus: createInstanceGpuManager(config, primeIntellectGpus),
    sandbox: {
      lifetime: { ...primeIntellectLifetimeFor(config), extendable: true },
      pause: primeIntellectPauseCapabilities,
      commandLimit: primeIntellectCommandLimitFor(config),
      ociImages: primeIntellectOciImages,
    },
  };
}
