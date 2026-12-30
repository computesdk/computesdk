/**
 * What Cubicle declares — sizes, lifetime, pause and command limits — without
 * loading `@cubicle-hq/sdk`. `index.ts` passes these to `defineProvider`;
 * `cubicleMetadata` is published as `@computesdk/cubicle/metadata` for callers
 * that only need to price, size or route. Keep SDK imports out of this file.
 */

import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
} from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider'

/** Cubicle Box size presets (`GET /v1/box-sizes`). */
export type CubicleBoxSize = 'small' | 'default' | 'large' | 'xlarge'

/** Curated Cubicle base images (`GET /v1/base-images`). */
export type CubicleBaseImage =
  | 'debian-desktop'
  | 'debian-cloud'
  | 'omarchy-desktop'
  | 'ubuntu-ci'

export interface CubicleConfig {
  /** Cubicle API key (`cbk_...`). Falls back to `CUBICLE_API_KEY`, then `CB_SDK_API_KEY`. */
  apiKey?: string
  /** Cubicle API base URL. Falls back to `CUBICLE_API_URL`, then `CB_SDK_API_URL`, then `https://api.cubicle.sh`. */
  apiUrl?: string
  /** Default organization slug or UUID when an account spans multiple orgs. */
  org?: string
  /** Default Box size when neither `sizeClass` nor native `size` is set (default: `'small'`, 2 vCPU / 4 GiB). */
  size?: CubicleBoxSize
  /** Default base image when `baseImage` is omitted (default: `'debian-desktop'`). */
  baseImage?: CubicleBaseImage
  /** Default idle auto-pause timeout in seconds (`null` disables idle auto-pause). */
  pauseOnIdleSeconds?: number | null
}

/**
 * Cubicle sells four fixed QEMU/KVM Box sizes (https://cubicle.sh/docs/concepts/boxes):
 * `small` (2 vCPU / 4 GiB / 40 GiB), `default` (4 vCPU / 8 GiB / 40 GiB),
 * `large` (8 vCPU / 16 GiB / 80 GiB), and `xlarge` (16 vCPU / 32 GiB / 160 GiB).
 */
export const CUBICLE_SIZE_SHAPES: Readonly<
  Partial<Record<InstanceSizeClass, { size: CubicleBoxSize; vcpus: number; memoryMiB: number; diskMiB: number }>>
> = Object.freeze({
  md: Object.freeze({ size: 'small', vcpus: 2, memoryMiB: 4096, diskMiB: 40_960 }),
  lg: Object.freeze({ size: 'default', vcpus: 4, memoryMiB: 8192, diskMiB: 40_960 }),
  xl: Object.freeze({ size: 'large', vcpus: 8, memoryMiB: 16_384, diskMiB: 81_920 }),
  '2xl': Object.freeze({ size: 'xlarge', vcpus: 16, memoryMiB: 32_768, diskMiB: 163_840 }),
})

export const cubicleSizes: InstanceSizeResolver<CubicleConfig> = (_config, profile, options) => {
  if ((options as { size?: unknown } | undefined)?.size !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Cubicle size')
  }
  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason:
        'A Cubicle snapshot restore inherits its captured Box size; drop snapshotId to boot a standard size.',
    }
  }
  const shape = CUBICLE_SIZE_SHAPES[profile.sizeClass]
  if (!shape) {
    return {
      status: 'unsupported',
      reason:
        profile.vcpus > 16
          ? "Cubicle's largest Box size is xlarge (16 vCPU / 32 GiB)."
          : "Cubicle's smallest Box size is small (2 vCPU / 4 GiB); no 1 vCPU shape is offered.",
    }
  }
  return {
    status: 'supported',
    nativeOptions: { size: shape.size },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB: shape.diskMiB },
  }
}

/** What survives `pause()`/`resume()`: QEMU memory-pause preserves processes and RAM. */
export const cubiclePauseCapabilities: PauseCapabilities = { memory: true }

/**
 * Paid Cubicle Boxes have no fixed maximum runtime — they stay running until deleted
 * or idle-paused (`pauseOnIdleSeconds: null` disables idle auto-pause).
 * https://cubicle.sh/docs/guides/pausing
 */
export const cubicleLifetime = { unbounded: true } as const

/**
 * Foreground commands default to 60 s (`EXEC_DEFAULT_TIMEOUT_SECONDS = 60`) and allow
 * timeouts up to 7 days (`EXEC_MAX_TIMEOUT_SECONDS = 604_800` in `@cubicle-hq/sdk`).
 */
export const cubicleCommandLimit = {
  maxMs: 7 * 24 * 60 * 60 * 1000,
  defaultMs: 60_000,
} as const satisfies DeclaredCommandLimit

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Captures rootfs + memory (processes survive), keeps the source Box running,
 * and survives deletion of the source Box.
 */
export const cubicleSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false }

/**
 * Cubicle's declarations for a config, matching `cubicle(config)`:
 * `sizes`, `regions`, `sandbox.lifetime`, `sandbox.pause`, and `sandbox.commandLimit`,
 * without loading `@cubicle-hq/sdk`.
 */
export function cubicleMetadata(config: CubicleConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities
    readonly pause?: PauseCapabilities
    readonly commandLimit?: DeclaredCommandLimit
  }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: 'cubicle',
    sizes: createInstanceSizeManager(config, cubicleSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...cubicleLifetime, extendable: false },
      pause: cubiclePauseCapabilities,
      commandLimit: cubicleCommandLimit,
    },
    snapshot: { capabilities: cubicleSnapshotCapabilities },
  }
}
