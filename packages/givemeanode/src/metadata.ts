/**
 * What givemeanode declares — sizes and regions — without `./client` or
 * `./operations`. `index.ts` passes these to `defineProvider`;
 * `givemeanodeMetadata` is published as `@computesdk/givemeanode/metadata` for
 * callers that only need to price, size or route (avoiding HTTP/2 warming).
 * Keep SDK and transport imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider'
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeResources,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  SnapshotCapabilities,
} from '@computesdk/provider'

/** Subset of `GivemeanodeConfig` without `./client` transport types. */
export interface GivemeanodeMetadataConfig {
  /** `gmnt_` org service token. Falls back to `GMN_TOKEN`. */
  apiKey?: string
  /** Base URL. Falls back to `GMN_API_HOST`, then the public endpoint. */
  baseUrl?: string
  /** Fast token mode. */
  fastToken?: unknown
  /** Per-request timeout in ms. Default 120000. */
  timeout?: number
  /** Injectable fetch for tests. */
  fetch?: unknown
  /** Transport mode. */
  transport?: unknown
  /** Warm mode. */
  warm?: unknown
  /** How long opening the HTTP/2 session may take, in ms. Default 10000. */
  connectTimeout?: number
  /** Guest memory in GiB. Defaults to 2. */
  ramGib?: number
  /** `open` or `none`. */
  egress?: 'open' | 'none'
  /** How many times to retry an exec whose host RPC did not complete. */
  execRetries?: number
}

/**
 * Standard sizes on givemeanode's listed instance types (docs: "Sizes").
 * vCPU picks the class and each class takes the smallest type in it (extra RAM
 * is recorded), so xs and sm share sandbox-sm. The door has no per-sandbox CPU
 * field, so classes with no type of their own (md: no 2 vCPU type; 3xl:
 * nothing past 16 vCPU / 64 GiB) are refused.
 */
export const GIVEMEANODE_SIZE_TYPES: Readonly<Partial<Record<InstanceSizeClass, { size: string; resolved: InstanceSizeResources }>>> = Object.freeze({
  xs: { size: 'sandbox-sm', resolved: { vcpus: 1, memoryMiB: 2048 } },
  sm: { size: 'sandbox-sm', resolved: { vcpus: 1, memoryMiB: 2048 } },
  lg: { size: 'sandbox-md', resolved: { vcpus: 4, memoryMiB: 8192 } },
  xl: { size: 'sandbox-lg', resolved: { vcpus: 8, memoryMiB: 32768 } },
  '2xl': { size: 'sandbox-xl', resolved: { vcpus: 16, memoryMiB: 65536 } },
})

const UNSIZED_REASONS: Readonly<Partial<Record<InstanceSizeClass, string>>> = {
  md: 'givemeanode has no 2 vCPU type; sandbox-sm is 1 vCPU / 2 GiB and sandbox-md (4 vCPU / 8 GiB) is the lg size.',
  '3xl': 'givemeanode tops out at sandbox-xl (16 vCPU / 64 GiB, the 64 GiB platform RAM cap); there is no 32 vCPU type.',
}

export const givemeanodeRegions: RegionResolver<GivemeanodeMetadataConfig> = {
  support: config => ({
    placement: 'per-account',
    regions: (config.baseUrl ?? process.env.GMN_API_HOST)?.replace(/\/+$/, '') === 'https://api.use1.givemeanode.com'
      ? { 'us-east': ['use1'] }
      : {},
  }),
  catalog: () => ({ placement: 'per-account', regions: { 'us-east': ['use1'] } }),
}

export const givemeanodeSizes: InstanceSizeResolver<GivemeanodeMetadataConfig> = (_config, profile, options) => {
  const native = options as (CreateInstanceOptions & { ramGib?: unknown; ram_gib?: unknown }) | undefined
  if (native?.ramGib !== undefined || native?.ram_gib !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native givemeanode ramGib/ram_gib')
  }
  // A fork inherits the size its snapshot was baked with; the door takes no size on a fork.
  const templateId = typeof options?.templateId === 'string' ? options.templateId : undefined
  if (options?.snapshotId !== undefined || templateId?.startsWith('env-')) {
    return {
      status: 'unsupported',
      reason: 'A givemeanode snapshot fixes its size at the bake and every fork inherits it; drop snapshotId (or the env- templateId) to boot a standard size.',
    }
  }
  const type = GIVEMEANODE_SIZE_TYPES[profile.sizeClass]
  if (!type) {
    return { status: 'unsupported', reason: UNSIZED_REASONS[profile.sizeClass] ?? `givemeanode has no type for ${profile.sizeClass}.` }
  }
  const exact = type.resolved.vcpus === profile.vcpus && type.resolved.memoryMiB === profile.memoryMiB
  return { status: 'supported', nativeOptions: { size: type.size }, ...(exact ? {} : { resolved: type.resolved }) }
}

/**
 * A sandbox has no runtime cap: "A sandbox is handed over running. It bills for its RAM
 * until you delete it", and the sandbox limits table lists no lifetime
 * (https://givemeanode.com/docs → https://autoresearch.sfcompute.com/docs#sandbox-quickstart,
 * #sandbox-limits). The create call has no lifetime field; the platform enforces its own
 * deadline. Idle sandboxes park, which hands back only spare memory: "Parking never costs
 * state. ... Processes, files, sockets and warm caches stay", and "A process that grows while
 * the sandbox is parked gets its memory back. The sandbox then wakes by itself, with no
 * command" (same page, sandbox billing), so parking does not stop a running job. A zero
 * credit balance parks sandboxes too ("Nothing is deleted for non-payment", #billing-credit).
 */
export const givemeanodeLifetime = { unbounded: true } as const;

/**
 * One foreground command: the exec door takes `deadline_ms` "60 seconds by default, 10 minutes
 * at most" (https://autoresearch.sfcompute.com/docs#sandbox-limits, "Command deadline"), and
 * runCommand in operations.ts sends `timeout ?? DEFAULT_TIMEOUT_MS` (60 000) as that deadline,
 * holding the HTTP/2 request open for the deadline plus 15 s.
 */
export const givemeanodeCommandLimit: DeclaredCommandLimit = { maxMs: 600_000, defaultMs: 60_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `snapshot_sandbox` captures a running sandbox without stopping it, and a
 * fork (`create({ snapshotId })`) resumes that exact state: the whole disk
 * (`/tmp` is on it), memory, and running processes.
 */
export const givemeanodeSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false }

/**
 * The provider's declarations for a config, matching `givemeanode(config)`:
 * `sizes`, `regions` and `sandbox.lifetime`, built the same way `defineProvider`
 * builds them, without opening a connection.
 */
export function givemeanodeMetadata(config: GivemeanodeMetadataConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: 'givemeanode',
    sizes: createInstanceSizeManager(config, givemeanodeSizes),
    regions: createRegionManager(config, givemeanodeRegions),
    sandbox: { lifetime: { ...givemeanodeLifetime, extendable: false }, commandLimit: givemeanodeCommandLimit },
    snapshot: { capabilities: givemeanodeSnapshotCapabilities },
  }
}
