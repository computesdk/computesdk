import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, InstanceSizeResolver, RegionManager } from '@computesdk/provider';

const shapes = {
  'free-1x1': { vcpus: 1, memoryMiB: 1024, diskMiB: 10240 },
  's-1x2': { vcpus: 1, memoryMiB: 2048, diskMiB: 20480 },
  's-2x4': { vcpus: 2, memoryMiB: 4096, diskMiB: 40960 },
  's-2x8': { vcpus: 2, memoryMiB: 8192, diskMiB: 81920 },
  's-4x16': { vcpus: 4, memoryMiB: 16384, diskMiB: 163840 },
} as const;

export type CanterSize = keyof typeof shapes;

export interface CanterConfig {
  /** A Canter bearer key. Defaults to CANTER_API_KEY. */
  apiKey?: string;
  /** The workspace to use for every operation. Defaults to CANTER_WORKSPACE_ID. */
  workspaceId?: string;
  /** Defaults to free-1x1. All other shapes require active billing. */
  size?: CanterSize;
  /** Provisioning deadline in milliseconds, independent of command timeouts. */
  readyTimeoutMs?: number;
}

export function configuredSize(config: CanterConfig): CanterSize {
  const size = config.size ?? 'free-1x1';
  if (!Object.prototype.hasOwnProperty.call(shapes, size)) throw new Error('Invalid Canter sandbox size.');
  return size;
}

// Pin each provider to its configured shape. A standard request must never
// turn a free provider into a paid allocation.
export const canterSizes: InstanceSizeResolver<CanterConfig> = (config, profile) => {
  const size = configuredSize(config);
  const shape = shapes[size];
  if (shape.vcpus !== profile.vcpus || shape.memoryMiB !== profile.memoryMiB) {
    return { status: 'unsupported', reason: `Canter is configured for ${size}.` };
  }
  return { status: 'supported', resolved: { ...shape }, nativeOptions: {} };
};

export function canterMetadata(config: CanterConfig = {}): {
  name: string;
  sizes: InstanceSizeManager;
  regions: RegionManager;
  sandbox: Record<string, never>;
} {
  return {
    name: 'canter',
    sizes: createInstanceSizeManager(config, canterSizes),
    regions: createRegionManager(config),
    sandbox: {},
  };
}
