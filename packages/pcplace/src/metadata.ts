/**
 * What PC Place declares (sizes, lifetime, pause, command limit) without the HTTP client.
 * `index.ts` passes these to `defineProvider`; `pcplaceMetadata` is published as
 * `@computesdk/pcplace/metadata` for callers that only need to price, size or route.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeResources,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface PcplaceConfig {
  /** PC Place API token (`pcp_...`). Falls back to the PCPLACE_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Falls back to PCPLACE_API_URL, then https://api.pc.place. */
  apiUrl?: string;
  /** Size for a new PC when `create` gets no `sizeClass` or `size`: `1gb` ... `32gb` (the API's default is `8gb`). */
  size?: string;
  /** How long `create` (and `resume`) wait for the PC to be running, in ms. Default 300000. */
  readyTimeoutMs?: number;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
}

/**
 * PC Place sizes from https://pc.place/docs/agents.md (the price table) and https://pc.place/llms.txt:
 * 1gb 1 vCPU / 1 GB, 2gb 1 vCPU / 2 GB, 4gb 2 vCPU / 4 GB, 8gb 2 vCPU / 8 GB, 16gb 4 vCPU / 16 GB, 32gb 8 vCPU / 32 GB.
 * vCPU picks the class, and each class takes the smallest size in it. There is no 16 or 32 vCPU size on the API
 * (64 GB and up are arranged by mail), so 2xl and 3xl are refused.
 */
export const PCPLACE_SIZE_TYPES: Readonly<Partial<Record<InstanceSizeClass, { size: string; resolved: InstanceSizeResources }>>> = Object.freeze({
  xs: { size: '1gb', resolved: { vcpus: 1, memoryMiB: 1024, diskMiB: 10240 } },
  sm: { size: '2gb', resolved: { vcpus: 1, memoryMiB: 2048, diskMiB: 20480 } },
  md: { size: '4gb', resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 30720 } },
  lg: { size: '16gb', resolved: { vcpus: 4, memoryMiB: 16384, diskMiB: 102400 } },
  xl: { size: '32gb', resolved: { vcpus: 8, memoryMiB: 32768, diskMiB: 204800 } },
});

export const pcplaceSizes: InstanceSizeResolver<PcplaceConfig> = (_config, profile, options) => {
  if ((options as { size?: unknown } | undefined)?.size !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native PC Place size field');
  }
  const type = PCPLACE_SIZE_TYPES[profile.sizeClass];
  if (!type) {
    return {
      status: 'unsupported',
      reason: `PC Place has no ${profile.sizeClass} size on its API; the largest is 32gb (8 vCPU / 32 GB). Bigger PCs: support@pc.place.`,
    };
  }
  return { status: 'supported', nativeOptions: { size: type.size }, resolved: type.resolved };
};

/**
 * A PC has no lifetime cap: "no idle timeout: it runs until it's paused, and a paused PC keeps its memory and
 * disk" (https://pc.place/docs/agents.md). It runs, and is billed, until it is paused or deleted; the create call
 * has no lifetime field.
 */
export const pcplaceLifetime = { unbounded: true } as const;

/**
 * One foreground command: `POST /v1/pcs/{name}/exec` takes `"timeout"` in seconds, "up to 600" (the API's own
 * error text), 60 by default, and answers only when the command ends. Node's fetch gives up after 300 s waiting
 * for that answer, so the adapter sends at most 270 s (leaving the API its grace time) and declares that.
 */
export const pcplaceCommandLimit: DeclaredCommandLimit = { maxMs: 270_000, defaultMs: 60_000 };

/**
 * Pause keeps memory and disk: "POST /v1/pcs/{name}/pause  memory and disk kept; pays for storage only" and
 * "POST /v1/pcs/{name}/start  resumes in seconds, right where it was" (https://pc.place/docs/agents.md).
 */
export const pcplacePauseCapabilities: PauseCapabilities = { memory: true };

/** The provider's declarations for a config, matching `pcplace(config)`, built without the HTTP client. */
export function pcplaceMetadata(config: PcplaceConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'pcplace',
    sizes: createInstanceSizeManager(config, pcplaceSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...pcplaceLifetime, extendable: false }, pause: pcplacePauseCapabilities, commandLimit: pcplaceCommandLimit },
  };
}
