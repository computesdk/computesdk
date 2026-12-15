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

/**
 * The provider's declarations for a config, matching `briq(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function briqMetadata(config: BriqConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'briq',
    sizes: createInstanceSizeManager(config, briqSizes),
    regions: createRegionManager(config),
    sandbox: {},
  };
}
