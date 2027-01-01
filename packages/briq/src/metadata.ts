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
  DeclaredCommandLimit, LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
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
 * No maximum: "Only a `ttl`, which you set, ends a briq at a given time", and
 * "Without it, a briq lives until it is destroyed". This adapter sets none (a
 * create `timeout` is accepted and not sent).
 * https://briq.cloud/docs/concepts/lifecycle-and-sleep.md ("Maximum lifetime", "Other stops")
 */
export const briqLifetime = { unbounded: true } as const;

/**
 * `pause` is Briq's stop: "Machine stopped, disk kept"; `resume` starts it and
 * its process begins again, so memory and processes do not survive.
 * https://briq.cloud/docs/concepts/lifecycle-and-sleep.md ("States").
 */
export const briqPauseCapabilities: PauseCapabilities = { memory: false };

// @briq-cloud/sdk refuses a command `timeoutMs` above 3600000 (validate() in dist/index.js);
// untimed commands are sent with COMMAND_TIMEOUT, 30 s (index.ts).
export const briqCommandLimit: DeclaredCommandLimit = { maxMs: 3_600_000, defaultMs: 30_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 */
export const briqSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp', '/run', '/dev', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf'],
  fork: true,
  readiness: 'immediate',
  createOptions: { snapshotVolume: true },
};

/**
 * The provider's declarations for a config, matching `briq(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function briqMetadata(config: BriqConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'briq',
    sizes: createInstanceSizeManager(config, briqSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...briqLifetime, extendable: false }, commandLimit: briqCommandLimit, pause: briqPauseCapabilities },
    snapshot: { capabilities: briqSnapshotCapabilities },
  };
}
