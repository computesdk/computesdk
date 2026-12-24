/**
 * Pure metadata declarations for Mabox (sizes, lifetime, command limit, pause)
 * without any network or Node I/O imports. Published as `@computesdk/mabox/metadata`
 * for callers that only need capability inspection or size resolution.
 */

import { createInstanceSizeManager, InstanceSizeError } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
} from '@computesdk/provider'

export interface MaboxConfig {
  /** Bearer API token. Falls back to `MABOX_API_KEY`, then `MABOX_CONTROL_API_TOKEN`. */
  apiKey?: string
  /** Control plane / unified HTTPS front-door URL. Falls back to `MABOX_API_URL`, `MABOX_CONTROL_URL`, or `https://api.mabox.dev`. */
  apiUrl?: string
  /**
   * Optional explicit Edge Data-Plane URL for `/_mabox/agent/*` exec and raw file streaming.
   * Defaults to `apiUrl` for HTTPS endpoints not on `:8443` unless `MABOX_DISABLE_EDGE=true`.
   */
  edgeUrl?: string
  /** Optional wildcard preview domain (for example `preview.mabox.dev`) for `<port>-<sandbox>.<domain>` URLs. */
  previewDomain?: string
  /** Tenant namespace for sandboxes, templates, checkpoints, and volumes. Falls back to `MABOX_TENANT`, then `default`. */
  tenant?: string
  /** Default rootfs image ref when neither `image` nor `templateId` is provided. Falls back to `MABOX_IMAGE_REF`. */
  imageRef?: string
  /** Default Golden Snapshot profile name (default: `default` when shape matches defaults; set `""` to disable). */
  profile?: string
  /** Optional explicit 8 vCPU / 16 GiB Golden Snapshot profile name (falls back to `MABOX_DAX_PROFILE`). */
  daxProfile?: string
  /** Optional JSON profile catalog overlay or `{"2x2048":"default"}` shape map (falls back to `MABOX_PROFILES_JSON`). */
  profilesJson?: string
  /** Optional explicit shape-to-profile map (for example `{ '2x2048': 'default', '8x16384': 'ci-runner' }`). */
  profileMap?: Record<string, string>
  /** OCI boot strategy: `'template'` (direct cold boot + async Golden Snapshot bake, default) or `'direct'`. */
  ociMode?: 'template' | 'direct'
  /** Optional explicit worker node IDs for round-robin placement (falls back to `MABOX_NODE_IDS`). */
  nodeIds?: string[]
  /** Default vCPU count when no size or resource override is given (default: `2`). */
  defaultVcpu?: number
  /** Default memory in MiB when no size or resource override is given (default: `2048`). */
  defaultMemMib?: number
  /** Optional Burstable CPU ceiling in vCPUs (falls back to `MABOX_CPU_BURST_VCPUS`). */
  cpuBurstVcpus?: number
  /** Wait for remote object-store durability during `snapshot.create()` (falls back to `MABOX_WAIT_SNAPSHOT_DURABLE`). */
  waitSnapshotDurable?: boolean
  /** Optional custom CA PEM file path for private PKI / IP-TLS deployments (falls back to `MABOX_TLS_CA_FILE`). */
  caFile?: string
  /** Optional mTLS client certificate PEM path (falls back to `MABOX_TLS_CLIENT_CERT_FILE`). */
  clientCertFile?: string
  /** Optional mTLS client private key PEM path (falls back to `MABOX_TLS_CLIENT_KEY_FILE`). */
  clientKeyFile?: string
  /**
   * Optional maximum response size in bytes accepted from Control Plane / Edge endpoints
   * before aborting the stream (defaults to 64 MiB for JSON RPCs and 250 MiB for raw file downloads).
   */
  maxResponseBytes?: number
}

/** Maximum configurable Firecracker microVM vCPUs per sandbox. */
export const MABOX_MAX_VCPUS = 32
/** Maximum configurable Firecracker microVM memory in MiB per sandbox (64 GiB). */
export const MABOX_MAX_MEMORY_MIB = 65_536
/** Default hard TTL in ms when `timeout` is not provided (1 hour). */
export const MABOX_DEFAULT_LIFETIME_MS = 3_600_000
/** Maximum hard TTL in ms (24 hours). */
export const MABOX_MAX_LIFETIME_MS = 24 * 3_600_000
/** Default command execution timeout in ms (5 minutes). */
export const MABOX_DEFAULT_COMMAND_TIMEOUT_MS = 300_000
/** Maximum single foreground command timeout in ms (1 hour). */
export const MABOX_MAX_COMMAND_TIMEOUT_MS = 3_600_000

/**
 * Mabox Firecracker microVMs accept arbitrary integer vCPU/memory shapes up to
 * 32 vCPUs and 64 GiB RAM, matching every standard ComputeSDK size class (`xs`–`3xl`).
 */
export const maboxSizes: InstanceSizeResolver<MaboxConfig> = (_config, profile, options) => {
  const raw = options as Record<string, unknown> | undefined
  if (
    raw?.cpus !== undefined ||
    raw?.vcpus !== undefined ||
    raw?.memoryMb !== undefined ||
    raw?.memoryMiB !== undefined
  ) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Mabox cpus/memoryMb')
  }
  if (raw?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason:
        'Mabox forks inherit the source snapshot shape; sizeClass cannot be applied with snapshotId.',
    }
  }
  if (profile.vcpus > MABOX_MAX_VCPUS || profile.memoryMiB > MABOX_MAX_MEMORY_MIB) {
    return {
      status: 'unsupported',
      reason: `Mabox sandboxes support at most ${MABOX_MAX_VCPUS} vCPUs and ${MABOX_MAX_MEMORY_MIB} MiB RAM.`,
    }
  }
  return {
    status: 'supported',
    nativeOptions: { cpus: profile.vcpus, memoryMb: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  }
}

/**
 * Sandboxes default to a 1-hour hard TTL (`hard_ttl_ms`) and can be created with
 * `timeout` up to 24 hours.
 */
export const maboxLifetime = {
  maxMs: MABOX_MAX_LIFETIME_MS,
  defaultMs: MABOX_DEFAULT_LIFETIME_MS,
} as const

/** Foreground exec commands default to 5 minutes and allow up to 1 hour. */
export const maboxCommandLimit: DeclaredCommandLimit = {
  maxMs: MABOX_MAX_COMMAND_TIMEOUT_MS,
  defaultMs: MABOX_DEFAULT_COMMAND_TIMEOUT_MS,
}

/** Firecracker pause checkpoints both guest memory and disk state; resume restores running processes. */
export const maboxPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * Mabox's capability declarations for a config, matching `mabox(config)`,
 * without loading any HTTP or Node TLS modules.
 */
export function maboxMetadata(config: MaboxConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities
    readonly pause?: PauseCapabilities
    readonly commandLimit?: DeclaredCommandLimit
  }
} {
  return {
    name: 'mabox',
    sizes: createInstanceSizeManager(config, maboxSizes),
    sandbox: {
      lifetime: { ...maboxLifetime, extendable: false },
      pause: maboxPauseCapabilities,
      commandLimit: maboxCommandLimit,
    },
  }
}
