/**
 * What Isorun declares — sizes, regions, lifetime — without `isorun`.
 * `index.ts` passes these to `defineProvider`; `isorunMetadata` is published as
 * `@computesdk/isorun/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider'

export interface IsorunConfig {
  /** API key. Falls back to `ISORUN_API_KEY` env var. The runner endpoint is derived from the key. */
  apiKey?: string
  /** Sandbox lifetime (auto-destroy timer) in ms when a create sets no `timeout`. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeout?: number
}

/** Isorun's own `timeoutSec` default (README "CreateOptions": 300). */
export const DEFAULT_TIMEOUT_MS = 300_000

/**
 * Isorun sells fixed vcpus/memMiB pairings (docs.isorun.ai/getting-started/pricing:
 * 1/1 GiB, 2/4, 4/8, 8/16) and rejects other pairings, so each standard size is the
 * listed shape it equals. No 1 vCPU/2 GiB shape exists, and nothing above 8 vCPU/16 GiB.
 * Disk is a free scratch dimension; md-xl carry the benchmarks platform's disk for that size.
 */
export const ISORUN_SIZE_SHAPES: Readonly<Partial<Record<InstanceSizeClass, { vcpus: number; memMiB: number; diskMiB?: number }>>> = Object.freeze({
  xs: Object.freeze({ vcpus: 1, memMiB: 1024 }),
  md: Object.freeze({ vcpus: 2, memMiB: 4096, diskMiB: 16384 }),
  lg: Object.freeze({ vcpus: 4, memMiB: 8192, diskMiB: 32768 }),
  xl: Object.freeze({ vcpus: 8, memMiB: 16384, diskMiB: 65536 }),
})

export const isorunRegions: RegionResolver<IsorunConfig> = {
  support: config => {
    const key = config.apiKey ?? process.env.ISORUN_API_KEY
    if (key?.startsWith('isorun_live_us_')) return { placement: 'per-account', regions: { us: ['us'] } }
    if (key?.startsWith('isorun_live_eu_')) return { placement: 'per-account', regions: { eu: ['eu'] } }
    return { placement: 'per-account', regions: {} }
  },
  catalog: () => ({ placement: 'per-account', regions: { us: ['us'], eu: ['eu'] } }),
}

export const isorunSizes: InstanceSizeResolver<IsorunConfig> = (_config, profile, options) => {
  if (options?.vcpus !== undefined || options?.memMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Isorun vcpus/memMiB')
  }
  if (options?.snapshotId !== undefined) {
    return { status: 'unsupported', reason: 'An Isorun snapshot restore inherits the snapshot\'s resources; drop snapshotId to boot a standard size.' }
  }
  const shape = ISORUN_SIZE_SHAPES[profile.sizeClass]
  if (!shape) {
    return {
      status: 'unsupported',
      reason: profile.vcpus > 8
        ? 'Isorun\'s largest listed shape is 8 vCPU / 16 GiB.'
        : 'Isorun lists no 1 vCPU / 2 GiB shape (only 1/1, 2/4, 4/8 and 8/16 GiB).',
    }
  }
  const diskMiB = options?.diskMiB ?? shape.diskMiB
  if (diskMiB !== undefined && (!Number.isSafeInteger(diskMiB) || diskMiB <= 0)) {
    throw new InstanceSizeError('invalid', 'diskMiB must be a positive integer')
  }
  return {
    status: 'supported',
    nativeOptions: {
      vcpus: shape.vcpus,
      memMiB: shape.memMiB,
      ...(options?.diskMiB === undefined && shape.diskMiB !== undefined ? { diskMiB: shape.diskMiB } : {}),
    },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memMiB, ...(diskMiB === undefined ? {} : { diskMiB }) },
  }
}

/**
 * No maximum: the only expiry is the auto-destroy timer the caller sets (`timeoutSec`, default
 * 300 s), no maximum is documented for it, and "`sandbox.setTimeout(seconds)` ... 0 disables
 * auto-destroy" (https://docs.isorun.ai/sandboxes/lifecycle; isorun SDK README "Sandbox methods").
 */
export const isorunLifetime = { unbounded: true, defaultMs: DEFAULT_TIMEOUT_MS } as const

/**
 * One command: index.ts runs it detached in the guest and polls for its exit code in
 * EXEC_WINDOW_SEC (90 s) exec calls, so Isorun's ~120 s exec request cap and Node's 300 s
 * fetch limit don't bound it. An untimed command is killed at DEFAULT_TIMEOUT_MS (300 s,
 * index.ts `options?.timeout ?? DEFAULT_TIMEOUT_MS`). Isorun documents no limit on how
 * long a detached process may run, so the maximum is unknown.
 */
export const isorunCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: DEFAULT_TIMEOUT_MS }

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const isorunPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Snapshots capture the running VM (rootfs incl. /tmp, memory and
 * processes) and leave the source running; restores get a new id.
 */
export const isorunSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false }

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`): Isorun's
 * create takes the ref itself (its default is `node:22`).
 */
export const isorunOciImages = true;

/**
 * The provider's declarations for a config, matching `isorun(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.pause` and `sandbox.commandLimit`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function isorunMetadata(config: IsorunConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly ociImages?: true }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: 'isorun',
    sizes: createInstanceSizeManager(config, isorunSizes),
    regions: createRegionManager(config, isorunRegions),
    sandbox: { lifetime: { ...isorunLifetime, extendable: false }, pause: isorunPauseCapabilities, commandLimit: isorunCommandLimit, ociImages: isorunOciImages },
    snapshot: { capabilities: isorunSnapshotCapabilities },
  }
}
