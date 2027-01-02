import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  DeclaredLifetime,
  InstanceSizeManager,
  InstanceSizeResolver,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
} from '@computesdk/provider'

export interface ChronoVMConfig {
  /** ChronoVM API key (`CHRONOVM_API_KEY`). */
  apiKey?: string
  /** Base URL (defaults to `CHRONOVM_BASE_URL` or `https://chronovm.com`). */
  baseUrl?: string
  /** Default template/checkpoint (`smp-4vcpu`, `base`, `debian-glibc`, `coding-agent`). */
  template?: string
  /** Default vCPU count (1..8). */
  vcpus?: number
  /** Default memory in MiB (256..16384). */
  memMib?: number
  /** Per-HTTP-request timeout in ms (default 120_000). */
  requestTimeoutMs?: number
}

export const chronovmRegions: RegionResolver<ChronoVMConfig> = {
  support: () => ({
    placement: 'selectable',
    regions: { us: ['us-east'] },
  }),
  nativeOptions: (region) => ({ region }),
}

export const chronovmSizes: InstanceSizeResolver<ChronoVMConfig> = (_config, profile) => {
  const vcpus = Math.max(1, Math.min(8, Math.ceil(profile.vcpus)))
  const memoryMiB = Math.max(256, Math.min(16384, profile.memoryMiB))
  return {
    status: 'supported',
    nativeOptions: { vcpus, memMib: memoryMiB },
    resolved: { vcpus, memoryMiB, diskMiB: 40960 },
  }
}

export const chronovmPauseCapabilities: PauseCapabilities = {
  memory: true,
}

export const chronovmLifetime: DeclaredLifetime = {
  unbounded: true,
}

export const chronovmCommandLimit: DeclaredCommandLimit = {
  maxMs: 600_000,
  defaultMs: 120_000,
}

export const chronovmMetadata = {
  name: 'chronovm',
  regions: createRegionManager({}, chronovmRegions) as RegionManager,
  sizes: createInstanceSizeManager({}, chronovmSizes) as InstanceSizeManager,
  pause: chronovmPauseCapabilities,
  lifetime: chronovmLifetime,
  commandLimit: chronovmCommandLimit,
}
