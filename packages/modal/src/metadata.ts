/**
 * What Modal declares — sizes and regions — without the `modal` SDK.
 * `index.ts` passes these to `defineProvider`; `modalMetadata` is published as
 * `@computesdk/modal/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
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

const DEFAULT_MODAL_CPU_REQUEST = 0.125;
// The gVisor CPU quota uses physical cores, with two vCPUs per core.
const GVISOR_VCPUS_PER_CORE = 2;
/** Sandbox disk cannot be resized: the VM rootfs is a fixed 512 GiB (gVisor's default quota is the same). */
const MODAL_SANDBOX_DISK_MIB = 512 * 1024;

export function resolveSandboxRuntime<T extends string = 'vm' | 'gvisor'>(
  options: { runtime?: T; gpu?: unknown },
): T | 'vm' | 'gvisor' {
  return options.runtime ?? (options.gpu ? 'gvisor' : 'vm');
}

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
 * The provider's declarations for a config, matching `modal(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function modalMetadata(config: ModalConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'modal',
    sizes: createInstanceSizeManager(config, modalSizes),
    regions: createRegionManager(config, modalRegions),
    sandbox: {},
  };
}
