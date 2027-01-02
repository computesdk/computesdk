/**
 * What Beam declares — sizes, regions, GPUs, lifetime — without `@beamcloud/beam-js`.
 * `index.ts` passes these to `defineProvider`; `beamMetadata` is published as
 * `@computesdk/beam/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceGpuManager, createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { CreateInstanceOptions, GpuModel, InstanceGpuManager, InstanceGpuOffering, InstanceGpuResolver, InstanceSizeManager, InstanceSizeProfile, InstanceSizeResolver, InstanceSizeSupport, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, RegionResolver, SnapshotCapabilities, DockerCapabilities } from '@computesdk/provider';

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
  // A GPU box (a standard `gpuClass`, or native `gpu`/`gpuCount`) takes `cpu`
  // and `memory` like any other: Beam prices GPU-attached CPU and RAM apart
  // from the GPU and lists no per-GPU cap, so the exact profile applies.
  if (isSet(native.pool)) {
    return { status: 'unknown', reason: 'Beam does not list CPU/RAM limits for compute-pool placement.' };
  }
  if (native.cpuTier === 'shared' && (profile.vcpus > SHARED_TIER_MAX_VCPUS || profile.memoryMiB > SHARED_TIER_MAX_MEMORY_MIB)) {
    return { status: 'unsupported', reason: `Beam's Shared CPU tier is limited to ${SHARED_TIER_MAX_VCPUS} vCPU / ${SHARED_TIER_MAX_MEMORY_MIB} MiB.` };
  }
  return { status: 'supported', nativeOptions: { cpu: profile.vcpus, memory: profile.memoryMiB } };
};

/**
 * Beam's GPU names: the `GpuType` enum in @beamcloud/beam-js 1.1.7
 * (dist/lib/types/common.d.ts). beam-js sends the name as the stub's `gpu`
 * and `gpuCount` as the count. Beam's card is the AWS A10G, so it is `a10g`,
 * not Modal's `a10`. H200, B200 and B300 are on beam.cloud/pricing but not in
 * the enum, so they are not declared until a live create confirms them.
 */
const BEAM_GPU_TYPES: Readonly<Partial<Record<GpuModel, string>>> = {
  t4: 'T4',
  l4: 'L4',
  a10g: 'A10G',
  'a100-40': 'A100-40',
  'a100-80': 'A100-80',
  h100: 'H100',
  a6000: 'A6000',
  'rtx-4090': 'RTX4090',
  l40s: 'L40S',
};

/**
 * Beam GPU sandboxes (https://docs.beam.cloud/v2/sandbox/configuration): one
 * GPU per box (more GPUs are "enabled on request", and Beam VMs take at most
 * one). Beam sells no spot GPUs (spot is a CPU tier), so every offering is
 * on-demand. CPU and memory are requested apart from the GPU, with no
 * published per-GPU cap.
 *
 * `Sandbox.createFromSnapshot` takes no options, so a snapshot restore (or a
 * sandbox attach) would boot without the GPU: both are refused.
 */
export const beamGpus: InstanceGpuResolver<BeamConfig> = {
  support: (_config, options) => {
    const native = (options ?? {}) as Record<string, unknown>;
    if (isSet(native.snapshotId) || isSet(native.sandboxId)) {
      return { offerings: [], reason: 'A Beam snapshot restore or sandbox attach keeps the source machine and ignores a GPU request; drop snapshotId/sandboxId to boot a GPU.' };
    }
    return {
      offerings: (Object.keys(BEAM_GPU_TYPES) as GpuModel[]).map((model): InstanceGpuOffering => ({
        model,
        counts: [1],
        preemptible: false,
        host: { kind: 'independent' },
      })),
    };
  },
  nativeOptions: (offering, count) => ({ gpu: BEAM_GPU_TYPES[offering.model]!, gpuCount: count }),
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
 * `regions`, `gpus` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without `@beamcloud/beam-js`.
 */
export function beamMetadata(config: BeamConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly gpus: InstanceGpuManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly docker?: DockerCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'beam',
    sizes: createInstanceSizeManager(config, beamSizes),
    regions: createRegionManager(config, beamRegions),
    gpus: createInstanceGpuManager(config, beamGpus),
    sandbox: { lifetime: { ...beamLifetime, extendable: false }, commandLimit: beamCommandLimit, docker: beamDocker },
    snapshot: { capabilities: beamSnapshotCapabilities },
  };
}
