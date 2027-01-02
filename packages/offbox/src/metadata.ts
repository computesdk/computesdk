/**
 * What Offbox declares (sizes, lifetime, command limit, pause) without any
 * network code. `index.ts` passes these to `defineProvider`; `offboxMetadata`
 * is published as `@computesdk/offbox/metadata` for callers that only need to
 * size or route.
 */

import { createInstanceSizeManager, InstanceSizeError } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider'

export interface OffboxConfig {
  /** API token (`htt_...`). Falls back to `OFFBOX_API_KEY`, then `OFFBOX_TOKEN`. */
  apiKey?: string
  /** Control plane URL. Falls back to `OFFBOX_API_URL`, then https://app.offbox.sh. */
  apiUrl?: string
  /** The Offbox project sandboxes are created in and listed from. Falls back to `OFFBOX_PROJECT`, then `computesdk`. */
  project?: string
  /** Host pool for new sandboxes: `shared` or one of the organisation's own. Default: the token owner's default pool. */
  pool?: string
  /** Image for new sandboxes when a create names none. Default: Offbox's workspace image (Ubuntu with git, Node and Python). */
  image?: string
  /** A sandbox sleeps (memory kept) after this long idle and wakes on its next command. Default: Offbox's 15 minutes. */
  idleTimeoutMs?: number
  /** How long a create or resume waits for the machine to be ready, in ms. Default 180000. */
  readyTimeoutMs?: number
}

/** Offbox's named machine shapes (`spec.size` in its API): each has a 40 GB disk. */
export const OFFBOX_SIZES = Object.freeze({
  small: Object.freeze({ cpus: 1, memoryMb: 4096 }),
  standard: Object.freeze({ cpus: 2, memoryMb: 8192 }),
  large: Object.freeze({ cpus: 4, memoryMb: 16384 }),
  xlarge: Object.freeze({ cpus: 8, memoryMb: 32768 }),
})

export type OffboxSize = keyof typeof OFFBOX_SIZES

/** The largest custom shape Offbox's API takes (`spec.resources`: cpus 1-16, memory_mb 256-65536). */
export const OFFBOX_MAX_CPUS = 16

/**
 * Offbox takes any shape up to 16 vCPUs and 64 GiB (`spec.resources`), so each
 * standard size is its exact profile; `3xl` (32 vCPUs) is over the limit. A
 * snapshot restore takes the snapshot's CPUs and memory unless the create names
 * a shape, so a size works there too.
 */
export const offboxSizes: InstanceSizeResolver<OffboxConfig> = (_config, profile, options) => {
  if (options?.size !== undefined || options?.cpus !== undefined || options?.memoryMb !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Offbox size/cpus/memoryMb')
  }
  if (profile.vcpus > OFFBOX_MAX_CPUS) {
    return { status: 'unsupported', reason: `Offbox machines have at most ${OFFBOX_MAX_CPUS} vCPUs.` }
  }
  return {
    status: 'supported',
    nativeOptions: { cpus: profile.vcpus, memoryMb: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  }
}

/**
 * No maximum: without a `timeout` an Offbox machine runs until it is
 * destroyed. With one, Offbox removes it that long after it was created
 * (`ttl_seconds`), asleep or not. An idle machine sleeps with its memory and
 * wakes on the next command, which is not an end of its lifetime
 * (https://offbox.sh/docs/sleep).
 */
export const offboxLifetime = { unbounded: true } as const

/** The longest `ttl_seconds` Offbox takes: 30 days. A longer `timeout` asks for no limit. */
export const OFFBOX_MAX_TTL_SECONDS = 30 * 24 * 60 * 60

/** The most `timeout_ms` of `POST /v1/workspaces/{id}/exec` takes. */
export const EXEC_MAX_TIMEOUT_MS = 3_600_000
/** A command with no `timeout` is stopped after this long (the adapter always sends one). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 300_000

/**
 * One command is one streamed exec request, stopped by Offbox at `timeout_ms`
 * (at most one hour; the adapter sends 300 s when the caller sets none). The answer streams, with
 * a line every 15 s of silence, so no HTTP timeout cuts it shorter.
 */
export const offboxCommandLimit: DeclaredCommandLimit = { maxMs: EXEC_MAX_TIMEOUT_MS, defaultMs: DEFAULT_COMMAND_TIMEOUT_MS }

/** Sleep saves the machine's memory and disk; a wake brings its programs back running. */
export const offboxPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A snapshot is the machine's disk at one instant, taken while it runs on. Memory is not saved: a
 * sandbox made from it boots cold, with the files there and no programs running. One snapshot starts
 * any number of sandboxes. A copy that takes over a minute is `pending` first: wait with waitUntilReady().
 */
export const offboxSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' }

/**
 * The provider's declarations for a config, matching `offbox(config)`, built
 * the same way `defineProvider` builds them.
 */
export function offboxMetadata(config: OffboxConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: 'offbox',
    sizes: createInstanceSizeManager(config, offboxSizes),
    sandbox: { lifetime: { ...offboxLifetime, extendable: false }, pause: offboxPauseCapabilities, commandLimit: offboxCommandLimit },
    snapshot: { capabilities: offboxSnapshotCapabilities },
  }
}
