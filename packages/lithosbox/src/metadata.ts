/**
 * What LithosBox declares — sizes — without the HTTP runtime or Node agents.
 * `index.ts` passes these to `defineProvider`; `lithosboxMetadata` is published
 * as `@computesdk/lithosbox/metadata` for callers that only need to price, size
 * or route. Keep SDK and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider'
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
} from '@computesdk/provider'

export interface LithosBoxConfig {
  /** API key. Falls back to `LITHOSBOX_API_KEY`, then `LITHOSBOX_TOKEN`. */
  apiKey?: string
  /** API base URL. Falls back to `LITHOSBOX_API_URL`, then the public API. */
  apiUrl?: string
  /** Default image for creates that name none. Omit to use the default sandbox. */
  image?: string
  /**
   * Default sandbox lifetime in milliseconds: the platform deletes the sandbox
   * once this long has passed since creation, even if `destroy()` never runs.
   * A create's own `timeout` wins. 0 = no lifetime.
   */
  timeout?: number
  /** How long a create waits for a first-time image build, in milliseconds (default 15 minutes). */
  templateWaitMs?: number
  /**
   * How long a create keeps retrying LithosBox's "no capacity" answer
   * (503 `capacity`), in milliseconds (default 60 seconds). 0 = give up on the
   * first one, for a caller that would rather place the sandbox elsewhere at
   * once (a router with other providers). The create was refused, so nothing
   * was allocated.
   */
  capacityRetryMs?: number
}

/** Per-sandbox limits for every plan: 1-4 vCPU, 128-8192 MiB - https://docs.sandbox.lithosai.cloud/reference/limits */
const LITHOSBOX_MAX_VCPUS = 4
const LITHOSBOX_MAX_MEMORY_MIB = 8192

export const lithosboxSizes: InstanceSizeResolver<LithosBoxConfig> = (_config, profile, options) => {
  const native = options as Record<string, unknown> | undefined
  if (native?.cpus !== undefined || native?.memoryMb !== undefined || native?.memory_mb !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native LithosBox cpus/memoryMb')
  }
  if (options?.snapshotId !== undefined || options?.templateId !== undefined) {
    return { status: 'unsupported', reason: 'A LithosBox snapshot or template restore keeps its own shape; drop snapshotId/templateId to boot a standard size.' }
  }
  // LithosBox takes any vCPU count and memory size, but the account's plan caps
  // standard shapes at 4 vCPU / 8192 MiB; the API refuses a larger shape with a
  // message naming the maximum, so xl / 2xl / 3xl cannot be requested.
  if (profile.vcpus > LITHOSBOX_MAX_VCPUS || profile.memoryMiB > LITHOSBOX_MAX_MEMORY_MIB) {
    return { status: 'unsupported', reason: 'LithosBox sandboxes are at most 4 vCPUs / 8192 MiB' }
  }
  return {
    status: 'supported',
    nativeOptions: { cpus: profile.vcpus, memoryMb: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  }
}

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const lithosboxPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * Largest `timeout_s`: 3,153,600,000 s (100 years), fixed at creation -
 * https://docs.sandbox.lithosai.cloud/reference/limits ("Lifetime (`timeout_s`)").
 */
export const LITHOSBOX_MAX_TIMEOUT_MS = 3_153_600_000_000

/**
 * No fixed cap: "Omit `timeout_s` for the platform default, which is no
 * lifetime" - https://docs.sandbox.lithosai.cloud/guides/lifecycle#set-a-lifetime,
 * https://docs.sandbox.lithosai.cloud/reference/http-api (POST /vms). A
 * requested `timeout` becomes `timeout_s` (deleted that long after creation);
 * none (or one past the 100-year `timeout_s` ceiling) sends no lifetime. Idle:
 * a sandbox sleeps ~60 s after its last activity, but "Servers and background
 * jobs keep a sandbox awake while they are active", and a sleeping one keeps
 * memory and processes and wakes on the next command, file call or port
 * request (same docs, "Leave a sandbox idle"). The lifetime cannot be moved
 * after creation, so no extend.
 */
export const lithosboxLifetime = { unbounded: true } as const;

// With no `timeout` (and no output callbacks), runCommand (index.ts) uses the synchronous exec, which
// stops a command after "about 110 seconds" (https://docs.sandbox.lithosai.cloud/reference/limits,
// "Synchronous command"). With a `timeout` it uses the streamed exec, read by long poll, which has no
// time limit and kills the command when `timeout_s` passes (README "Commands", streamedExec).
export const lithosboxCommandLimit: DeclaredCommandLimit = { unbounded: true, defaultMs: 110_000 }

/**
 * The provider's declarations for a config, matching `lithosbox(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without loading the full adapter.
 */
export function lithosboxMetadata(config: LithosBoxConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit }
} {
  return {
    name: 'lithosbox',
    sizes: createInstanceSizeManager(config, lithosboxSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...lithosboxLifetime, extendable: false }, pause: lithosboxPauseCapabilities, commandLimit: lithosboxCommandLimit },
  }
}
