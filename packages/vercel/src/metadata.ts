/**
 * What Vercel Sandbox declares — sizes, regions, lifetime, pause and
 * snapshots — without `@vercel/sandbox`. `index.ts` passes these to
 * `defineProvider`; `vercelMetadata` is published as
 * `@computesdk/vercel/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface VercelConfig {
  token?: string;
  teamId?: string;
  projectId?: string;
  timeout?: number;
  ports?: number[];
  daemonSsePort?: number | false;
  /** Your Vercel plan, so the declared maximum lifetime is that plan's (default: Hobby's 45 minutes). */
  lifetimePlan?: 'hobby' | 'pro' | 'enterprise';
}

/** Session timeout when the caller sets none (the adapter sends this). */
export const DEFAULT_TIMEOUT_MS = 300_000;
/**
 * Longest a session may run, extensions included. The @vercel/sandbox README
 * states "a maximum duration of 24 hours for Pro/Enterprise and 45 minutes
 * for Hobby"; this is the highest plan cap, the API enforces the lower one.
 */
export const MAX_LIFETIME_MS = 24 * 3_600_000;

// Vercel Sandbox takes 1 or an even 2-32 vCPUs at 2048 MiB per vCPU. Disk is a
// fixed 64 GB.
const VERCEL_MAX_VCPUS = 32;
const VERCEL_MEMORY_MIB_PER_VCPU = 2048;
const VERCEL_DISK_MIB = 64 * 1024;

export const resolveVercelSize: InstanceSizeResolver<VercelConfig> = (_config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  if (native?.resources !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Vercel resources');
  }
  // vCPU picks the class; RAM follows at 2048 MiB per vCPU, so xs boots 1 vCPU / 2048 MiB (extra RAM).
  const vcpus = profile.vcpus;
  const allowed = vcpus === 1 || (vcpus % 2 === 0 && vcpus <= VERCEL_MAX_VCPUS);
  const memoryMiB = vcpus * VERCEL_MEMORY_MIB_PER_VCPU;
  if (!allowed || memoryMiB < profile.memoryMiB) {
    const max = VERCEL_MAX_VCPUS * VERCEL_MEMORY_MIB_PER_VCPU;
    return { status: 'unsupported', reason: `Vercel Sandbox takes 1 or an even 2-${VERCEL_MAX_VCPUS} vCPU at 2048 MiB per vCPU (max ${VERCEL_MAX_VCPUS} vCPU / ${max} MiB); it has no ${profile.sizeClass} shape (${profile.vcpus} vCPU / ${profile.memoryMiB} MiB).` };
  }
  return { status: 'supported', nativeOptions: { resources: { vcpus } }, resolved: { vcpus, memoryMiB, diskMiB: VERCEL_DISK_MIB } };
};

const hasFailover = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined;

// https://vercel.com/docs/regions; iad1 is the SDK's DEFAULT_SANDBOX_REGION.
export const vercelRegions: RegionResolver<VercelConfig> = {
  support: (_config, options) => hasFailover((options as { failoverRegions?: unknown } | undefined)?.failoverRegions)
    ? { placement: 'unknown', regions: {}, reason: 'Vercel failoverRegions can move the sandbox outside the requested area; drop failoverRegions to place by regionClass.' }
    : {
        placement: 'selectable',
        regions: {
          'us-east': ['iad1', 'cle1'],
          'us-west': ['sfo1', 'pdx1'],
          'ca-central': ['yul1'],
          'eu-west': ['dub1', 'lhr1', 'cdg1'],
          'eu-central': ['fra1'],
          'eu-north': ['arn1'],
          'ap-south': ['bom1'],
          'ap-east': ['hkg1'],
          'ap-northeast': ['hnd1', 'icn1', 'kix1'],
          'ap-southeast': ['sin1', 'syd1'],
          'sa-east': ['gru1'],
          'af-south': ['cpt1'],
        },
      },
  nativeOptions: region => ({ region }),
};

/**
 * "Max Session Duration | 45 minutes | 24 hours | 24 hours" for Hobby / Pro / Enterprise
 * (https://vercel.com/docs/vercel-sandbox/pricing#runtime-limits). Without `lifetimePlan`,
 * `maxMs` is the Hobby limit; `timeout` is sent as the absolute session timeout on every create path.
 */
export const HOBBY_MAX_LIFETIME_MS = 45 * 60_000;
export const vercelLifetime = {
  defaultMs: DEFAULT_TIMEOUT_MS,
  maxMs: HOBBY_MAX_LIFETIME_MS,
  maxMsByPlan: { hobby: HOBBY_MAX_LIFETIME_MS, pro: MAX_LIFETIME_MS, enterprise: MAX_LIFETIME_MS },
} as const;

/** {@link vercelLifetime} for a config: the stated `lifetimePlan`'s maximum when one is set. */
export function vercelLifetimeFor(config: VercelConfig = {}) {
  return lifetimeForPlan('vercel', vercelLifetime, config.lifetimePlan);
}

// Unknown: `sandbox.runCommand` streams NDJSON through an undici Agent with
// `bodyTimeout: 0` (@vercel/sandbox 4.1.0 dist/api-client/base-client.js), and
// Vercel documents no limit on one command apart from the sandbox's own timeout.
export const vercelCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const vercelPauseCapabilities: PauseCapabilities = { memory: false, createOptions: { persistent: true } };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`). `sandbox.snapshot()`
 * captures the whole rootfs (/tmp, $HOME, /etc, ...) but no processes, and
 * stops the source: it still exists and needs destroying, and its next call
 * starts a new session from the snapshot. `create({ snapshotId })` boots it
 * through `source: { type: 'snapshot' }`.
 */
export const vercelSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: true, source: 'stopped' };

/**
 * Overlapping `runCommand` calls run side by side (`provider.sandbox.concurrentCommands`):
 * each is its own Vercel Sandbox command, with its own command id.
 */
export const vercelConcurrentCommands = true;

/**
 * The provider's declarations for a config, matching `vercel(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.pause` and `snapshot.capabilities`,
 * built the same way `defineProvider` builds them, without the SDK.
 */
export function vercelMetadata(config: VercelConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities; readonly concurrentCommands?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'vercel',
    sizes: createInstanceSizeManager(config, resolveVercelSize),
    regions: createRegionManager(config, vercelRegions),
    sandbox: { lifetime: { ...vercelLifetimeFor(config), extendable: true }, commandLimit: vercelCommandLimit, pause: vercelPauseCapabilities, concurrentCommands: vercelConcurrentCommands },
    snapshot: { capabilities: vercelSnapshotCapabilities },
  };
}
