/**
 * What Sandbox0 declares — sizes, regions, lifetime — without `sandbox0`.
 * `index.ts` passes these to `defineProvider`; `sandbox0Metadata` is published as
 * `@computesdk/sandbox0/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities, PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface Sandbox0Config {
  /** Team API key, or an access token when teamId is set. */
  token?: string;
  /** Team ID for access-token authentication. Falls back to SANDBOX0_TEAM_ID. */
  teamId?: string;
  /** API endpoint. Falls back to SANDBOX0_BASE_URL, then the SDK default. */
  baseUrl?: string;
  /** Default template for new sandboxes. Falls back to SANDBOX0_TEMPLATE, then `coding-agent`. */
  templateId?: string;
  /** Default soft runtime TTL in seconds. */
  ttl?: number;
  /** Default hard sandbox TTL in seconds. */
  hardTtl?: number;
  /** Default memory limit as MiB or a Kubernetes quantity such as `1Gi`. */
  memory?: number | string;
  /** Default environment variables for new sandboxes. */
  envs?: Record<string, string>;
  /** Default command timeout in milliseconds. */
  commandTimeout?: number;
}

export const sandbox0Sizes: InstanceSizeResolver<Sandbox0Config> = (_config, profile) => {
  // Cloud pricing shows 2 vCPU / 4 GiB. Claims set memory only; Sandbox0
  // derives CPU from its memory-per-CPU policy.
  if (profile.memoryMiB > 16 * 1024) {
    return {
      status: 'unsupported',
      reason: 'Sandbox0 documents a 16 GiB platform memory limit and lists no larger public shape.',
    };
  }
  // CPU follows memory at 2 GiB per vCPU (1 GiB gets 0.5 vCPU), so xs claims
  // 2 GiB for a whole vCPU; vCPU picks the class and the extra RAM is recorded.
  const memoryMiB = Math.max(profile.memoryMiB, profile.vcpus * 2048);
  return {
    status: 'supported',
    nativeOptions: { memory: memoryMiB },
    ...(memoryMiB === profile.memoryMiB ? {} : { resolved: { vcpus: profile.vcpus, memoryMiB } }),
  };
};

// Unbounded: `ttl` is "Time to live in seconds (soft limit, triggers
// auto-pause; default: `0`, disabled)" and `hard_ttl` is "Hard sandbox lifetime
// in seconds (deletes identity and durable state; default: `0`, disabled)";
// "Either limit can independently be disabled with `0`"
// (https://sandbox0.ai/docs/sandbox#sandbox-configuration, #ttl-vs-hard-ttl).
// No plan caps a sandbox's runtime (https://sandbox0.ai/pricing: "No monthly
// plan fee"). With no `timeout` the adapter sends neither TTL (unless
// config.ttl/hardTtl does); with one, both are set to it on every claim
// (fresh, template and snapshot), so nothing pauses the sandbox earlier.
export const sandbox0Lifetime = { unbounded: true } as const;

// Unknown: a command starts as a context (`ttlSec` = the caller's timeout, none
// when untimed) and is followed over a WebSocket with a polling fallback
// (index.ts `observeCommandCompletion`); sandbox0 0.9.5 documents no maximum.
export const sandbox0CommandLimit: DeclaredCommandLimit = { unknown: true };

// https://sandbox0.ai/docs/sandbox/pause-resume#default-filesystem-only-behavior
export const sandbox0PauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `sandbox0(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function sandbox0Metadata(config: Sandbox0Config = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'sandbox0',
    sizes: createInstanceSizeManager(config, sandbox0Sizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...sandbox0Lifetime, extendable: false }, commandLimit: sandbox0CommandLimit, pause: sandbox0PauseCapabilities },
  };
}
