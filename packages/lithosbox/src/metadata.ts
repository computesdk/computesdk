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
}

export const lithosboxSizes: InstanceSizeResolver<LithosBoxConfig> = (_config, profile, options) => {
  const native = options as Record<string, unknown> | undefined
  if (native?.cpus !== undefined || native?.memoryMb !== undefined || native?.memory_mb !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native LithosBox cpus/memoryMb')
  }
  if (options?.snapshotId !== undefined || options?.templateId !== undefined) {
    return { status: 'unsupported', reason: 'A LithosBox snapshot or template restore keeps its own shape; drop snapshotId/templateId to boot a standard size.' }
  }
  // LithosBox takes any vCPU count and memory size, so every standard size is
  // its exact shape. The account's plan may cap the largest shape; the API
  // refuses a shape above that cap with a message naming the maximum.
  return {
    status: 'supported',
    nativeOptions: { cpus: profile.vcpus, memoryMb: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  }
}

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const lithosboxPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * The provider's declarations for a config, matching `lithosbox(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without loading the full adapter.
 */
export function lithosboxMetadata(config: LithosBoxConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities }
} {
  return {
    name: 'lithosbox',
    sizes: createInstanceSizeManager(config, lithosboxSizes),
    regions: createRegionManager(config),
    sandbox: { pause: lithosboxPauseCapabilities },
  }
}
