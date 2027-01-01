/**
 * What MeDo declares — sizes, regions, lifetime, pause, command limit, and
 * capabilities — with zero runtime SDK dependencies.
 *
 * `index.ts` passes these to `defineProvider`; `medoMetadata` is published as
 * `@computesdk/medo/metadata` for callers that only need to price, size, or
 * route. Keep HTTP/client code out of this file.
 */

import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
} from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionClass,
  RegionManager,
  RegionResolver,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface MedoConfig {
  /**
   * MeDo API key (`X-API-Key`). Falls back to `MEDO_API_KEY`.
   */
  apiKey?: string;
  /**
   * Explicit control-plane base URL. Falls back to `MEDO_API_URL`, then
   * `https://api.<domain>` when `domain` / `MEDO_DOMAIN` is set, and finally
   * `MEDO_DEFAULT_API_URL` (`https://api.sandbox.dev.medo.dev`).
   */
  apiUrl?: string;
  /**
   * Public sandbox domain used for custom subdomain deployments
   * (`https://<sandboxId>-envd.<domain>/envd` and `https://api.<domain>`).
   * Falls back to `MEDO_DOMAIN`, then `MEDO_DEFAULT_DOMAIN`.
   */
  domain?: string;
  /**
   * Optional explicit data-plane (`sandbox-envd`) base URL or template for
   * path-based gateways or local testing. Supports `{sandboxId}` interpolation,
   * e.g. `https://gw.example.com/sandbox/internal/{sandboxId}/envd`.
   * Falls back to `MEDO_ENVD_URL`, then `MEDO_DEFAULT_ENVD_URL` on the default
   * public domain (`https://sandbox.dev.medo.dev/envd`).
   */
  envdUrl?: string;
  /**
   * Optional port prefix override for legacy port-subdomain routing
   * (`https://<envdPort>-<sandboxId>.<domain>`).
   */
  envdPort?: number;
  /**
   * Default template ID when neither `templateId`, `image`, nor `snapshotId` is passed.
   * Falls back to `MEDO_TEMPLATE_ID`, then `'base'`.
   */
  defaultTemplate?: string;
  /**
   * Default sandbox absolute lifetime in milliseconds when `create()` omits `timeout`.
   * Defaults to 300_000 (5 minutes).
   */
  timeout?: number;
  /**
   * Maximum sandbox lifetime in milliseconds for this deployment.
   * Defaults to 86_400_000 (24 hours).
   */
  maxLifetimeMs?: number;
  /**
   * Root/workspace disk allocation (MiB) reported for standard size shapes.
   * Defaults to 10240 (10 GiB).
   */
  diskMiB?: number;
  /**
   * Deployment region identifier (e.g. `'us-west-2'`). Falls back to
   * `MEDO_REGION`, then `'us-west-2'`.
   */
  region?: string;
  /**
   * Request per-sandbox `X-Access-Token` enforcement (`secure: true`) on create.
   * Defaults to `true`.
   */
  secure?: boolean;
  /**
   * Per-request HTTP timeout (ms) for control-plane calls (NOT sandbox lifetime).
   * Defaults to 60_000.
   */
  requestTimeoutMs?: number;
  /**
   * Maximum bytes buffered from a single file read or command/process output
   * stream via `sandbox-envd`. Defaults to 134_217_728 (128 MiB).
   */
  maxResponseBytes?: number;
}

/** Default public MeDo control-plane base URL. */
export const MEDO_DEFAULT_API_URL = 'https://api.sandbox.dev.medo.dev';

/** Default public MeDo data-plane (`sandbox-envd`) base URL (header-routed via `E2b-Sandbox-Id`). */
export const MEDO_DEFAULT_ENVD_URL = 'https://sandbox.dev.medo.dev/envd';

/** Default public MeDo sandbox domain. */
export const MEDO_DEFAULT_DOMAIN = 'sandbox.dev.medo.dev';

/** Default absolute sandbox lifetime (5 minutes). */
export const MEDO_DEFAULT_TIMEOUT_MS = 300_000;

/** Default maximum absolute sandbox lifetime (24 hours) for public MeDo deployments. */
export const MEDO_MAX_LIFETIME_MS = 86_400_000;

/** Default disk size reported for standard MeDo Firecracker microVMs (10 GiB). */
export const MEDO_DEFAULT_DISK_MIB = 10_240;

/** Default region where the public MeDo Firecracker fleet runs. */
export const MEDO_DEFAULT_REGION = 'us-west-2';

/** Default maximum bytes buffered from a single `sandbox-envd` file read (128 MiB). */
export const MEDO_DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

/** Standard size classes natively supported by MeDo Firecracker microVMs via dynamic `cpuCount`/`memoryMB`. */
export const MEDO_SUPPORTED_SIZES: Readonly<
  Partial<Record<InstanceSizeClass, { readonly vcpus: number; readonly memoryMiB: number }>>
> = Object.freeze({
  xs: Object.freeze({ vcpus: 1, memoryMiB: 1024 }),
  sm: Object.freeze({ vcpus: 1, memoryMiB: 2048 }),
  md: Object.freeze({ vcpus: 2, memoryMiB: 4096 }),
  lg: Object.freeze({ vcpus: 4, memoryMiB: 8192 }),
  xl: Object.freeze({ vcpus: 8, memoryMiB: 16384 }),
});

const REGION_PREFIXES: ReadonlyArray<readonly [string, RegionClass]> = [
  ['us-west', 'us-west'],
  ['us-east', 'us-east'],
  ['us-central', 'us-central'],
  ['us-south', 'us-south'],
  ['ca-east', 'ca-east'],
  ['ca-central', 'ca-central'],
  ['ca-west', 'ca-west'],
  ['eu-west', 'eu-west'],
  ['eu-central', 'eu-central'],
  ['eu-north', 'eu-north'],
  ['eu-south', 'eu-south'],
  ['ap-southeast', 'ap-southeast'],
  ['ap-northeast', 'ap-northeast'],
  ['ap-east', 'ap-east'],
  ['ap-south', 'ap-south'],
  ['sa-east', 'sa-east'],
  ['me-central', 'me-central'],
  ['me-south', 'me-south'],
  ['af-south', 'af-south'],
];

function regionAreaFor(regionId: string): RegionClass | undefined {
  const r = regionId.trim().toLowerCase();
  for (const [prefix, area] of REGION_PREFIXES) {
    if (r === prefix || r.startsWith(`${prefix}-`)) return area;
  }
  return undefined;
}

function explicitRegion(config: MedoConfig): string {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  return (config.region || env?.MEDO_REGION || '').trim();
}

function hasCustomEndpoint(config: MedoConfig): boolean {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiUrl = (config.apiUrl || env?.MEDO_API_URL || '').trim().replace(/\/+$/, '');
  if (apiUrl && apiUrl.toLowerCase() !== MEDO_DEFAULT_API_URL.toLowerCase()) {
    return true;
  }
  const domain = (config.domain || env?.MEDO_DOMAIN || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (domain && domain.toLowerCase() !== MEDO_DEFAULT_DOMAIN.toLowerCase()) {
    return true;
  }
  return false;
}

/**
 * Region declarations for MeDo deployments. The hosted public endpoint serves
 * `us-west-2`; custom `apiUrl`/`domain` overrides report `unknown` unless
 * `region` or `MEDO_REGION` is explicitly configured.
 */
export const medoRegions: RegionResolver<MedoConfig> = {
  support: (config) => {
    const explicit = explicitRegion(config);
    if (!explicit && hasCustomEndpoint(config)) {
      return {
        placement: 'unknown',
        regions: {},
        reason:
          'A custom MeDo apiUrl or domain override does not identify its region; set region or MEDO_REGION explicitly.',
      };
    }
    const regionId = explicit || MEDO_DEFAULT_REGION;
    const area = regionAreaFor(regionId);
    if (!area) {
      return {
        placement: 'unknown',
        regions: {},
        reason: `MeDo region "${regionId}" is outside the standard ComputeSDK region classes.`,
      };
    }
    return { placement: 'per-account', regions: { [area]: [regionId] } };
  },
  catalog: () => ({
    placement: 'per-account',
    regions: { 'us-west': [MEDO_DEFAULT_REGION] },
  }),
};

/**
 * Standard size class resolver for MeDo Firecracker microVMs.
 *
 * Unlike template-baked providers, MeDo accepts `cpuCount` and `memoryMB`
 * directly on `POST /sandboxes` (including fresh templates, OCI images, and
 * snapshot restores), so standard sizes (`xs` through `xl`, up to 8 vCPU /
 * 16 GiB) work without building per-size templates.
 */
export const medoSizes: InstanceSizeResolver<MedoConfig> = (config, profile, options) => {
  if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native MeDo cpuCount/memoryMB');
  }
  const shape = MEDO_SUPPORTED_SIZES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `MeDo standard sandboxes support xs through xl (up to 8 vCPU / 16 GiB); ${profile.sizeClass} is not available.`,
    };
  }
  const diskMiB = config.diskMiB ?? MEDO_DEFAULT_DISK_MIB;
  if (!Number.isSafeInteger(diskMiB) || diskMiB <= 0) {
    throw new InstanceSizeError(
      'invalid',
      `MeDo diskMiB must be a positive whole number of MiB (got ${String(config.diskMiB)})`
    );
  }
  return {
    status: 'supported',
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB },
    nativeOptions: {
      cpuCount: shape.vcpus,
      memoryMB: shape.memoryMiB,
    },
  };
};

/**
 * Absolute sandbox lifetime for a config. `timeout` maps to `POST /sandboxes`
 * `timeout` (seconds, absolute-timeout release strategy) and can be extended via
 * `POST /sandboxes/{id}/timeout`.
 */
export function medoLifetimeFor(config: MedoConfig = {}): { defaultMs: number; maxMs: number } {
  const defaultMs = config.timeout ?? MEDO_DEFAULT_TIMEOUT_MS;
  const maxMs = config.maxLifetimeMs ?? MEDO_MAX_LIFETIME_MS;
  if (!Number.isSafeInteger(defaultMs) || defaultMs <= 0) {
    throw new Error('MeDo timeout must be a positive integer (milliseconds)');
  }
  if (!Number.isSafeInteger(maxMs) || maxMs <= 0) {
    throw new Error('MeDo maxLifetimeMs must be a positive integer (milliseconds)');
  }
  return { defaultMs, maxMs };
}

/**
 * Firecracker VM pause (`POST /sandboxes/{id}/pause`) checkpoints full guest memory
 * and filesystem state; `resume` restores running processes intact.
 */
export const medoPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * Foreground commands stream over Connect-RPC (`process.Process/Start`) with no
 * fixed server-side execution cap beyond the sandbox lifetime; caller `timeout`
 * terminates the command's process group and reports exit code 124.
 */
export const medoCommandLimit: DeclaredCommandLimit = { unbounded: true };

/**
 * Full memory + rootfs snapshots keep the source VM running and support instant
 * multi-VM fanout restores; `scope: 'disk'` selects fast disk-only FS snapshots.
 */
export const medoSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: true,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'immediate',
};

/**
 * Overlapping `runCommand()` calls each spawn an independent process stream on
 * `sandbox-envd` and execute concurrently (verified by ComputeSDK CI capabilities).
 */
export const medoConcurrentCommands = true as const;

/**
 * `instances.create({ image })` pulls and boots any public OCI image directly
 * inside a Firecracker microVM (verified by ComputeSDK OCI Boot TTI).
 */
export const medoOciImages = true as const;

/**
 * Provider declarations for a config, matching `medo(config)`, with zero
 * runtime HTTP dependencies.
 */
export function medoMetadata(config: MedoConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime: LifetimeCapabilities;
    readonly pause: PauseCapabilities;
    readonly commandLimit: DeclaredCommandLimit;
    readonly concurrentCommands: true;
    readonly ociImages: true;
  };
  readonly snapshot: {
    readonly capabilities: SnapshotCapabilities;
  };
} {
  return {
    name: 'medo',
    sizes: createInstanceSizeManager(config, medoSizes),
    regions: createRegionManager(config, medoRegions),
    sandbox: {
      lifetime: { ...medoLifetimeFor(config), extendable: true },
      pause: medoPauseCapabilities,
      commandLimit: medoCommandLimit,
      concurrentCommands: medoConcurrentCommands,
      ociImages: medoOciImages,
    },
    snapshot: {
      capabilities: medoSnapshotCapabilities,
    },
  };
}
