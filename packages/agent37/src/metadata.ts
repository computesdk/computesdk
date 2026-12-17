/**
 * What Agent37 declares — sizes, regions, lifetime — without the runtime
 * adapter. `index.ts` passes these to `defineProvider`; `agent37Metadata` is
 * published as `@computesdk/agent37/metadata` for callers that only need to
 * price, size or route.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { InstanceSizeManager, InstanceSizeResolver, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, RegionResolver } from '@computesdk/provider';

export interface Agent37Config {
  /** Agent37 API key - if not provided, will fallback to AGENT37_API_KEY environment variable */
  apiKey?: string;
  /** API base URL - if not provided, will fallback to AGENT37_BASE_URL, then https://api.agent37.com */
  baseUrl?: string;
  /** Exec base URL - if not provided, will fallback to AGENT37_EXEC_URL, then https://sandbox.agent37.app */
  execUrl?: string;
  /** Run commands as root (default true). Set false to run as the image's default user. */
  runAsRoot?: boolean;
}

export function megabytesToGb(mb: unknown): number | undefined {
  return typeof mb === 'number' && mb > 0 ? Math.ceil(mb / 1024) : undefined;
}

// Agent37 offers four create shapes (vCPU / GB RAM): 2/4, 4/8, 4/16 and 4/32. 4 vCPU is the ceiling on
// every type, and a request for more cores is quietly capped, so only exact shapes are claimed.
// https://www.agent37.com/docs/agents-api/instance-sizing
const SHAPES = new Set(['2/4096', '4/8192', '4/16384', '4/32768']);
/** Default disk (GB) by shape when `resources.disk` is omitted; agent37-ubuntu and agent37-android default to 12. */
const SHAPE_DEFAULT_DISK_GB: Partial<Record<string, number>> = { '2/4096': 4, '4/8192': 6, '4/16384': 12, '4/32768': 24 };
const NATIVE_SIZE_FIELDS = ['cpu', 'vcpus', 'cpus', 'memory', 'memoryMiB', 'memoryMb', 'memMiB'] as const;

// Agent37's US region is `us`, with no area within it.
export const agent37Regions: RegionResolver<Agent37Config> = {
  support: () => ({ placement: 'selectable', regions: { us: ['us'] } }),
  nativeOptions: (region) => ({ region }),
};

export const agent37Sizes: InstanceSizeResolver<Agent37Config> = (_config, profile, options) => {
  if (NATIVE_SIZE_FIELDS.some((field) => options?.[field] !== undefined)) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Agent37 cpu/memory fields');
  }
  const type = options?.type ?? 'default';
  if (type !== 'default' && type !== 'performance' && type !== 'vm') {
    return { status: 'unknown', reason: `Agent37 shapes are published for the default, performance and vm types, not ${JSON.stringify(type)}.` };
  }
  if (!SHAPES.has(`${profile.vcpus}/${profile.memoryMiB}`)) {
    return {
      status: 'unsupported',
      reason: `Agent37 has no ${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GB shape; it offers 2/4, 4/8, 4/16 and 4/32 (4 vCPU ceiling).`,
    };
  }
  const diskGb = megabytesToGb(options?.diskMb ?? options?.diskMiB) ?? SHAPE_DEFAULT_DISK_GB[`${profile.vcpus}/${profile.memoryMiB}`]!;
  return {
    status: 'supported',
    nativeOptions: { cpu: profile.vcpus, memoryMiB: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: Math.floor((diskGb * 1e9) / 2 ** 20) },
  };
};

// Agent37 has no lifetime field: "A running instance is never deleted", and `auto_delete_seconds`
// "`null`, the default, keeps the instance until you delete it"
// (https://www.agent37.com/docs/agents-api/instance-auto-delete.md).
export const agent37Lifetime = { unbounded: true } as const;

// Exec is one non-streaming POST answered when the command ends (exec() in index.ts), so Node's
// fetch gives up after 300 s waiting for the response headers; Agent37's exec itself answers 504
// at 900 s (https://www.agent37.com/docs/agents-api/exec.md). A longer `timeout` is not sent to Agent37.
export const agent37CommandLimit: DeclaredCommandLimit = { maxMs: 300_000 };

/**
 * The provider's declarations for a config, matching `agent37(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the runtime adapter.
 */
export function agent37Metadata(config: Agent37Config = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'agent37',
    sizes: createInstanceSizeManager(config, agent37Sizes),
    regions: createRegionManager(config, agent37Regions),
    sandbox: { lifetime: { ...agent37Lifetime, extendable: false }, commandLimit: agent37CommandLimit },
  };
}
