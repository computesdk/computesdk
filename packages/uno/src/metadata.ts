/**
 * What Uno declares — sizes and regions — without the HTTP client.
 * `index.ts` passes these to `defineProvider`; `unoMetadata` is published as
 * `@computesdk/uno/metadata` for callers that only need to price, size or
 * route. Keep client and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider'
import type {
  CreateInstanceOptions,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider'

export interface UnoClientOptions {
  /** Account API key or a token with `boxes:read`, `boxes:write` and `infra:purchase`. Falls back to `UNO_API_KEY`. */
  apiKey?: string
  /** API base URL. Falls back to `UNO_API_URL`, then `https://console.uno4.dev`. */
  baseUrl?: string
  /** Per-request timeout for plain API calls, in ms. Default 30 000. */
  requestTimeoutMs?: number
  /**
   * How long `pause()` keeps a machine paused in memory before it goes to
   * sleep on disk on its own, in seconds (1–3600). Default 300. A paused
   * machine resumes in milliseconds and counts as running while it waits;
   * `0` pauses straight to disk.
   */
  pauseInMemoryS?: number
}

export interface UnoConfig extends UnoClientOptions {
  /**
   * Region for new machines: `'us'` (High-end) or `'nl'`. Falls back to
   * `UNO_REGION`; omitted means the account's default region.
   */
  region?: string
  /** OS template slug (see `GET /api/v1/box-templates`). Default `'ubuntu-24.04'`. */
  template?: string
  /**
   * User that commands and file operations run as: `'uno'` (default) or
   * `'root'`. Root runs through the machine's passwordless `sudo` and keeps the
   * environment: `HOME` and the working directory stay `/home/uno`.
   */
  user?: 'uno' | 'root'
  /** Default vCPUs when `create` does not say. Default 2. */
  vcpu?: number
  /** Default memory in MiB when `create` does not say. Default 2048. */
  ramMb?: number
  /** Default disk in GB when `create` does not say. Default 10. */
  diskGb?: number
  /** How long `create` waits for the machine to boot, in ms. Default 120 000. */
  readyTimeoutMs?: number
  /** Size of a new volume in GB when `volume.create` does not say. Default 4. */
  volumeGb?: number
}

export function pickDiskGb(options: CreateInstanceOptions | undefined, fallback: number): number {
  const mib = options?.diskMiB ?? options?.diskMb
  return Math.max(4, mib ? Math.ceil(mib / 1024) : fallback)
}

/**
 * Disk for the standard sizes the ComputeSDK platform also sells on Uno (its
 * `providerSizePresets`), in MiB. Other sizes keep the configured disk.
 */
const STANDARD_DISK_MIB: Partial<Record<InstanceSizeClass, number>> = { sm: 10240, md: 20480, lg: 40960, xl: 81920 }

/** Create options that set CPU, memory or disk directly, besides the ones the core already refuses. */
const NATIVE_SHAPE_FIELDS = ['vcpu', 'ram_mb', 'ramMb', 'disk_gb', 'diskGb'] as const
const DISK_FIELDS = ['diskMiB', 'diskMb'] as const

export const unoRegions: RegionResolver<UnoConfig> = {
  support: (_config, options) => options?.snapshotId
    ? { placement: 'unknown', regions: {}, reason: 'An Uno clone from a snapshot does not accept a region.' }
    : { placement: 'selectable', regions: { us: ['us'], 'eu-west': ['nl'] } },
  nativeOptions: region => ({ region }),
}

// POST /api/v1/boxes takes vcpu / ram_mb / disk_gb as plain integers, so every
// standard size is its exact profile. Plan quotas (one machine: Small 1 vCPU /
// 1 GiB … Max 32 vCPU / 48 GiB; Enterprise: any) are the account's, not the API's.
export const unoSizes: InstanceSizeResolver<UnoConfig> = (config, profile, options) => {
  const native = NATIVE_SHAPE_FIELDS.find(key => options?.[key] !== undefined)
  if (native) throw new InstanceSizeError('conflict', `cannot combine sizeClass with ${native}`)
  const diskMiB = STANDARD_DISK_MIB[profile.sizeClass]
  const disk = diskMiB === undefined ? undefined : DISK_FIELDS.find(key => options?.[key] !== undefined)
  if (disk) throw new InstanceSizeError('conflict', `cannot combine sizeClass ${profile.sizeClass} (disk ${diskMiB} MiB) with ${disk}`)
  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'An Uno machine made from a snapshot keeps the source machine\'s vCPU, memory and disk (the clone call takes no shape); drop snapshotId to create a standard size.',
    }
  }
  const shape = { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB }
  if (diskMiB === undefined) {
    return { status: 'supported', nativeOptions: shape, resolved: { ...shape, diskMiB: pickDiskGb(options, config.diskGb ?? 10) * 1024 } }
  }
  return { status: 'supported', nativeOptions: { ...shape, diskMiB }, resolved: { ...shape, diskMiB } }
}

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const unoPauseCapabilities: PauseCapabilities = { memory: true };

// Unbounded: a box from `POST /api/v1/boxes` is `lifecycle: user_managed`,
// "only an explicit sleep/stop puts it down"; hard expiry (PATCH
// /boxes/{id}/expiry, "the platform deletes the machine") applies only to
// run-managed boxes, which this adapter never creates. `max_lifetime_s`
// (default 86400, "0 = no ceiling") only sleeps the box, memory kept (OpenAPI
// https://console.uno4.dev/api/v1/openapi.json, Box).
export const unoLifetime = { unbounded: true } as const;

// `timeout_s` is clamped to 3600 (index.ts `runCommand`; the API's per-run max),
// and untimed commands get `DEFAULT_COMMAND_TIMEOUT_MS` (300 s). The run is
// waited on and polled (client.ts `runNow`), so no single request bounds it.
export const unoCommandLimit: DeclaredCommandLimit = { maxMs: 3_600_000, defaultMs: 300_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 */
export const unoSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp'],
  fork: true,
  readiness: 'immediate',
}

/**
 * The provider's declarations for a config, matching `uno(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them.
 */
export function unoMetadata(config: UnoConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: 'uno',
    sizes: createInstanceSizeManager(config, unoSizes),
    regions: createRegionManager(config, unoRegions),
    sandbox: { lifetime: { ...unoLifetime, extendable: false }, commandLimit: unoCommandLimit, pause: unoPauseCapabilities },
    snapshot: { capabilities: unoSnapshotCapabilities },
  }
}
