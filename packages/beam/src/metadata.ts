/**
 * What Beam declares — sizes, regions, lifetime — without `@beamcloud/beam-js`.
 * `index.ts` passes these to `defineProvider`; `beamMetadata` is published as
 * `@computesdk/beam/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { CreateInstanceOptions, InstanceSizeManager, InstanceSizeProfile, InstanceSizeResolver, InstanceSizeSupport, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, RegionResolver, SnapshotCapabilities, DockerCapabilities } from '@computesdk/provider';

export interface BeamConfig {
  token?: string;
  workspaceId?: string;
  gatewayUrl?: string;
  /**
   * Sandbox lifetime in ms when create sets no `timeout`, sent as Beam's
   * `keepWarmSeconds` (rounded up). Defaults to {@link DEFAULT_KEEP_WARM_SECONDS}.
   */
  timeout?: number;
  /** HTTP request timeout for Beam API calls, in ms. Defaults to {@link DEFAULT_REQUEST_TIMEOUT_MS}. */
  requestTimeout?: number;
  /**
   * Absolute path of an existing folder that commands start in and relative
   * file paths resolve against. Unset, that is Beam's `/mnt/code`, a mount
   * shared with the host; `/root` is on the sandbox's own disk, which is
   * faster and kept in snapshots.
   */
  workdir?: string;
}

/** The keep-warm this adapter sends when create sets no timeout, in seconds. */
export const DEFAULT_KEEP_WARM_SECONDS = 300;

/** Per-request HTTP timeout for the Beam API (beam-js's own default). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Memory for a sandbox created without `memory` or `sizeClass`: the same as the
 * `xs` size. beam-js defaults to 128 MiB, where Node workloads are killed for
 * memory.
 */
export const DEFAULT_MEMORY_MIB = 1024;

/** Beam's Shared CPU tier caps a workload at 8 vCPU / 16 GiB (docs.beam.cloud pricing-and-billing). */
const SHARED_TIER_MAX_VCPUS = 8;
const SHARED_TIER_MAX_MEMORY_MIB = 16384;

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

export const beamRegions: RegionResolver<BeamConfig> = {
  support: (_config, options) => options?.pool === undefined
    ? { placement: 'fixed', regions: { us: ['us'] } }
    : { placement: 'unknown', regions: {}, reason: 'A Beam compute pool has its own placement.' },
};

/**
 * Beam sandboxes take arbitrary `cpu` (cores; beam-js accepts 0.1–64) and
 * `memory` (MiB) on the default Performance tier, so each standard size maps
 * to its exact profile.
 */
export const beamSizes: InstanceSizeResolver<BeamConfig> = (
  _config: BeamConfig,
  profile: InstanceSizeProfile,
  options?: CreateInstanceOptions,
): InstanceSizeSupport => {
  const native = (options ?? {}) as Record<string, unknown>;
  if (native.cpu !== undefined || native.memory !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Beam cpu/memory fields');
  }
  if (native.snapshotId || native.sandboxId) {
    return { status: 'unsupported', reason: 'A Beam snapshot restore or sandbox attach keeps the source resources; standard sizes apply to new sandboxes only.' };
  }
  if (isSet(native.gpu) || isSet(native.gpuCount) || isSet(native.pool)) {
    return { status: 'unknown', reason: 'Beam does not list CPU/RAM limits for GPU or compute-pool placement.' };
  }
  if (native.cpuTier === 'shared' && (profile.vcpus > SHARED_TIER_MAX_VCPUS || profile.memoryMiB > SHARED_TIER_MAX_MEMORY_MIB)) {
    return { status: 'unsupported', reason: `Beam's Shared CPU tier is limited to ${SHARED_TIER_MAX_VCPUS} vCPU / ${SHARED_TIER_MAX_MEMORY_MIB} MiB.` };
  }
  return { status: 'supported', nativeOptions: { cpu: profile.vcpus, memory: profile.memoryMiB } };
};

/**
 * Beam ends a sandbox when its keep-warm (`keepWarmSeconds`) runs out; `-1` means it never times out and runs until
 * terminated. beam-js `Sandbox` doc ("Use -1 for sandboxes that never
 * timeout", dist/lib/resources/abstraction/sandbox.d.ts:35) and
 * https://docs.beam.cloud/v2/sandbox/overview publish no maximum, so any
 * lifetime can be requested: unbounded. `defaultMs` is the keep-warm this
 * adapter sends when neither create nor config sets `timeout` (a
 * `config.timeout` replaces it for that provider instance).
 */
export const beamLifetime = { unbounded: true, defaultMs: DEFAULT_KEEP_WARM_SECONDS * 1000 } as const;

// An untimed command is one exec call with `wait: true`, which the gateway holds until the command
// ends, on beam-js's axios client whose timeout is `requestTimeout` (DEFAULT_REQUEST_TIMEOUT_MS,
// 30 s): the call gives up there. A timed command launches with `wait: false` and polls, and Beam
// documents no per-command maximum.
export const beamCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: DEFAULT_REQUEST_TIMEOUT_MS };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * snapshot-memory checkpoints memory and filesystem; the checkpoint id
 * restores through `create({ snapshotId })`. Verified live: running
 * processes, /tmp, /root, /etc and /opt survive, the source keeps
 * running, but the /mnt/code mount (the default cwd) is not kept.
 */
export const beamSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', path: '/root', memory: true, destroysSource: false };

/**
 * A running Docker daemon (`provider.sandbox.docker`): `dockerEnabled` (beam-js 1.0.22+)
 * boots the sandbox with one. It cannot schedule on a plain image, so the default image
 * gets beam-js's `withDocker()` build steps.
 */
export const beamDocker: DockerCapabilities = { createOptions: { dockerEnabled: true } };

/**
 * The provider's declarations for a config, matching `beam(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without `@beamcloud/beam-js`.
 */
export function beamMetadata(config: BeamConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly docker?: DockerCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'beam',
    sizes: createInstanceSizeManager(config, beamSizes),
    regions: createRegionManager(config, beamRegions),
    sandbox: { lifetime: { ...beamLifetime, extendable: false }, commandLimit: beamCommandLimit, docker: beamDocker },
    snapshot: { capabilities: beamSnapshotCapabilities },
  };
}
