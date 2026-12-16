/**
 * What Briq declares — sizes — without `@briq-cloud/sdk`.
 * `index.ts` passes these to `defineProvider`; `briqMetadata` is published as
 * `@computesdk/briq/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface BriqConfig {
  /** Briq API key. Falls back to the `BRIQ_API_KEY` environment variable. */
  apiKey?: string;
  /** API address. Falls back to `BRIQ_API_URL`, then `https://api.briq.cloud`. */
  baseUrl?: string;
  /** Custom HTTP transport must honor AbortSignal. Redirects remain forbidden. */
  fetch?: typeof fetch;
}

export type BriqSandboxSize = 'small' | 'medium' | 'large' | 'xlarge';

/** Briq's size for each standard size class. `xs` and `2xl` have no Briq size. */
export const BRIQ_SIZES: Readonly<Record<string, BriqSandboxSize>> = {
  sm: 'small',
  md: 'medium',
  lg: 'large',
  xl: 'xlarge',
};

export const briqSizes: InstanceSizeResolver<BriqConfig> = (_config, profile, options) => {
  if (options?.size !== undefined)
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the size option');
  const size = BRIQ_SIZES[profile.sizeClass];
  if (!size)
    return {
      status: 'unsupported',
      reason: `Briq has no size for ${profile.sizeClass}. Use sm, md, lg or xl.`,
    };
  return { status: 'supported', nativeOptions: { size } };
};

/** Briq's longest finite sleep window, 7 days; `"never"` (always on) goes beyond it. */
export const BRIQ_MAX_SLEEP_MS = 7 * 24 * 60 * 60_000;

/**
 * No fixed runtime cap: "Only a `ttl`, which you set, ends a briq at a given
 * time", and this adapter sets none. A briq unused for its `sleep` window (1 h
 * by default) sleeps with its disk kept and wakes from a memory snapshot on the
 * next call; a detached background process doesn't count as use, so it is
 * frozen while the briq sleeps. A create `timeout` therefore sets the window to
 * at least the lifetime (`briqSleep`): up to 7 days, `"never"` (always on)
 * beyond. `"never"` needs the Pro plan or above; on a lower plan Briq refuses it
 * (`policy_violation`). A key's daily spend cap or the team's credits can also
 * stop a briq; those are account limits, reported by Briq.
 * https://briq.cloud/docs/concepts/lifecycle-and-sleep.md ("Sleep", "Limits",
 * "Other stops"), https://briq.cloud/docs/concepts/keys-and-policy.md (`maxSleep`)
 */
export const briqLifetime = { unbounded: true } as const;

/**
 * `pause` is Briq's stop: "Machine stopped, disk kept"; `resume` starts it and
 * its process begins again, so memory and processes do not survive.
 * https://briq.cloud/docs/concepts/lifecycle-and-sleep.md ("States").
 */
export const briqPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `briq(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function briqMetadata(config: BriqConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'briq',
    sizes: createInstanceSizeManager(config, briqSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...briqLifetime, extendable: false }, pause: briqPauseCapabilities },
  };
}
