/**
 * What Modal declares — sizes, regions, GPUs, lifetime — without the `modal` SDK.
 * `index.ts` passes these to `defineProvider`; `modalMetadata` is published as
 * `@computesdk/modal/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceGpuManager, createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  GpuModel,
  InstanceGpuManager,
  InstanceGpuOffering,
  InstanceGpuResolver,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface ModalConfig {
  tokenId?: string;
  tokenSecret?: string;
  timeout?: number;
  environment?: string;
  ports?: number[];
  daemonSsePort?: number | false;
  appName?: string;
}

/**
 * Sandbox lifetime when neither the create options nor the config set
 * `timeout`: Modal's own default, sent explicitly. "Sandboxes have a default
 * maximum lifetime of 5 minutes" (https://modal.com/docs/guide/sandboxes;
 * `SandboxCreateParams.timeoutMs` in modal/dist/index.d.ts: "Defaults to 5 minutes").
 */
export const MODAL_DEFAULT_LIFETIME_MS = 300_000;
/**
 * Longest a Modal Sandbox can run: "passing a `timeout` of up to 24 hours to
 * the `Sandbox.create(...)` function" (https://modal.com/docs/guide/sandboxes).
 * Same on every plan. Expiry terminates the Sandbox. There is no API to move
 * a running Sandbox's deadline, and pause/resume (`experimentalPause`) is an
 * experimental preview for persistent Sandboxes only, so neither is declared.
 */
export const MODAL_MAX_LIFETIME_MS = 86_400_000;
export const modalLifetime = { maxMs: MODAL_MAX_LIFETIME_MS, defaultMs: MODAL_DEFAULT_LIFETIME_MS } as const;

/**
 * One foreground command: `Sandbox.exec` streams over gRPC and its result is long-polled
 * (`modal` SDK `ContainerProcess.wait`), so no HTTP timeout caps it, and the adapter sends
 * `timeoutMs` only when the caller passes one. Modal states no exec time limit of its own
 * (https://modal.com/docs/guide/sandboxes); a command ends with its sandbox, whose lifetime is
 * declared above. So the command limit is unknown.
 */
export const modalCommandLimit = { unknown: true } as const;

const DEFAULT_MODAL_CPU_REQUEST = 0.125;
// The gVisor CPU quota uses physical cores, with two vCPUs per core.
const GVISOR_VCPUS_PER_CORE = 2;
/** Sandbox disk cannot be resized: the VM rootfs is a fixed 512 GiB (gVisor's default quota is the same). */
const MODAL_SANDBOX_DISK_MIB = 512 * 1024;

export function resolveSandboxRuntime<T extends string = 'vm' | 'gvisor'>(
  options: { runtime?: T; gpu?: unknown; gpuClass?: unknown },
): T | 'vm' | 'gvisor' {
  return options.runtime ?? (options.gpu || options.gpuClass ? 'gvisor' : 'vm');
}

/**
 * Modal's GPU names (https://modal.com/docs/guide/gpu), pinned: a plain `H100`
 * "may be automatically upgraded to an H200" and a plain `A100` may run on an
 * 80 GB card, so those use `H100!` and `A100-40GB`. The JS SDK sends the name
 * upper-cased as the GPU type, with `:n` as the count (modal 0.12 `parseGpuConfig`).
 */
const MODAL_GPU_NAMES: Readonly<Partial<Record<GpuModel, string>>> = {
  t4: 'T4',
  l4: 'L4',
  a10: 'A10',
  l40s: 'L40S',
  'a100-40': 'A100-40GB',
  'a100-80': 'A100-80GB',
  'rtx-pro-6000': 'RTX-PRO-6000',
  h100: 'H100!',
  h200: 'H200',
  b200: 'B200',
  b300: 'B300',
};

/**
 * Every Modal GPU Sandbox can be preempted: "Modal Sandboxes are not subject to
 * preemption, except in the case where a gpu requirement is specified", and
 * `nonpreemptible` "is not supported for GPU Functions"
 * (https://modal.com/docs/guide/preemption). So every offering is spot-only.
 * Up to 8 GPUs per Sandbox, 4 for A10 (https://modal.com/docs/guide/gpu). CPU and
 * memory are requested apart from the GPU.
 */
// https://modal.com/docs/guide/vm-sandboxes: VM Sandboxes are CPU-only; GPU
// Sandboxes run on gVisor, which a GPU create picks unless `runtime` says otherwise.
export const modalGpus: InstanceGpuResolver<ModalConfig> = {
  support: (_config, options) => (options as { runtime?: unknown } | undefined)?.runtime === 'vm' ? {
    offerings: [],
    reason: 'Modal runs GPU Sandboxes only on gVisor; runtime "vm" is CPU-only. Leave runtime unset or use "gvisor".',
  } : ({
    offerings: (Object.keys(MODAL_GPU_NAMES) as GpuModel[]).map((model): InstanceGpuOffering => ({
      model,
      counts: model === 'a10' ? [1, 2, 4] : [1, 2, 4, 8],
      preemptible: true,
      host: { kind: 'independent' },
    })),
  }),
  nativeOptions: (offering, count) => {
    const name = MODAL_GPU_NAMES[offering.model]!;
    return { gpu: count === 1 ? name : `${name}:${count}` };
  },
};

// https://modal.com/docs/guide/region-selection: Modal's own names are the standard areas.
export const modalRegions: RegionResolver<ModalConfig> = {
  support: () => ({
    placement: 'selectable',
    regions: {
      us: ['us'],
      'us-east': ['us-east'],
      'us-central': ['us-central'],
      'us-south': ['us-south'],
      'us-west': ['us-west'],
      ca: ['ca'],
      eu: ['eu'],
      'eu-west': ['eu-west', 'uk'],
      'eu-north': ['eu-north'],
      'eu-south': ['eu-south'],
      ap: ['ap'],
      'ap-northeast': ['ap-northeast', 'jp', 'kr'],
      'ap-southeast': ['ap-southeast', 'au'],
      'ap-south': ['ap-south', 'in'],
      sa: ['sa'],
      me: ['me'],
      af: ['af'],
    },
  }),
  nativeOptions: region => ({ regions: [region] }),
};

// Request and limit both equal the profile, so the Sandbox neither gets less
// nor bursts past it (Modal's default CPU limit is the request + 16 cores).
export const modalSizes: InstanceSizeResolver<ModalConfig> = (_config, profile, options) => {
  const native = (options ?? {}) as {
    memoryLimitMiB?: unknown;
    experimentalOptions?: { vm_sidecar_memory_reserve_mib?: unknown } | null;
    runtime?: string;
    gpu?: unknown;
  };
  if (native.memoryLimitMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with Modal memoryLimitMiB');
  }
  const experimental = native.experimentalOptions;
  if (experimental !== null && typeof experimental === 'object' &&
      experimental.vm_sidecar_memory_reserve_mib !== undefined) {
    return { status: 'unsupported', reason: 'A VM sidecar memory reserve is carved out of the Sandbox memory, leaving the main VM below the standard size.' };
  }
  const isVm = resolveSandboxRuntime(native) === 'vm';
  // The guest VM gets one vCPU per whole core of the CPU limit. Keep the
  // default request so CPU usage can burst up to that limit.
  const cpuLimit = isVm ? profile.vcpus : profile.vcpus / GVISOR_VCPUS_PER_CORE;
  const cpu = isVm ? DEFAULT_MODAL_CPU_REQUEST : cpuLimit;
  return {
    status: 'supported',
    nativeOptions: { cpu, cpuLimit, memoryMiB: profile.memoryMiB, memoryLimitMiB: profile.memoryMiB },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: MODAL_SANDBOX_DISK_MIB },
  };
};

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `snapshotFilesystem` images the whole container rootfs (incl. /tmp and
 * $HOME, not mounted volumes); processes don't carry over and the source
 * keeps running.
 */
export const modalSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: false, destroysSource: false };

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`):
 * `client.images.fromRegistry(ref)` resolves the ref before `sandboxes.create`.
 */
export const modalOciImages = true;

/**
 * The provider's declarations for a config, matching `modal(config)`: `sizes`,
 * `regions`, `gpus` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function modalMetadata(config: ModalConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly gpus: InstanceGpuManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly ociImages?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'modal',
    sizes: createInstanceSizeManager(config, modalSizes),
    regions: createRegionManager(config, modalRegions),
    gpus: createInstanceGpuManager(config, modalGpus),
    sandbox: { lifetime: { ...modalLifetime, extendable: false }, commandLimit: modalCommandLimit, ociImages: modalOciImages },
    snapshot: { capabilities: modalSnapshotCapabilities },
  };
}
