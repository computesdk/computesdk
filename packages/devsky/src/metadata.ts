/**
 * What Devsky declares — sizes, lifetime and command limit — without the
 * adapter's transport logic. `index.ts` passes these to `defineProvider`;
 * `devskyMetadata` is published as `@computesdk/devsky/metadata` for callers
 * that only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
} from '@computesdk/provider';

export type DevskySize = 's' | 'm' | 'l' | 'xl' | 'small' | 'medium' | 'big' | 'huge';
export type DevskyEgress = 'open' | 'locked' | 'strict';

export interface DevskyConfig {
  /** Devsky Agent API key (`dv_sk_...`) - if not provided, falls back to DEVSKY_API_KEY. */
  apiKey?: string;
  /** Agent API base URL - if not provided, falls back to DEVSKY_BASE_URL, then https://devsky.cloud/api/agent. */
  baseUrl?: string;
  /** Default native Devsky VM size when neither `sizeClass` nor `size` is passed. */
  size?: DevskySize;
  /** Default outbound network mode for new VMs (`open` by default on the API). */
  egress?: DevskyEgress;
}

export const DEVSKY_DEFAULT_BASE_URL = 'https://devsky.cloud/api/agent';
export const DEVSKY_API_KEY_ENV = 'DEVSKY_API_KEY';
export const DEVSKY_BASE_URL_ENV = 'DEVSKY_BASE_URL';

export const DEVSKY_SIZE_VALUES = Object.freeze([
  's', 'm', 'l', 'xl', 'small', 'medium', 'big', 'huge',
] as const satisfies readonly DevskySize[]);

export const DEVSKY_EGRESS_VALUES = Object.freeze(['open', 'locked', 'strict'] as const satisfies readonly DevskyEgress[]);

export function isDevskySize(value: unknown): value is DevskySize {
  return typeof value === 'string' && (DEVSKY_SIZE_VALUES as readonly string[]).includes(value);
}

export function isDevskyEgress(value: unknown): value is DevskyEgress {
  return typeof value === 'string' && (DEVSKY_EGRESS_VALUES as readonly string[]).includes(value);
}

/**
 * Devsky's four fixed VM sizes, from https://devsky.cloud/pricing and the Agent
 * API's `startSandbox` schema: 4 vCPU / 8 GiB / 30 GB SSD (`small`),
 * 8 / 16 / 60 (`medium`), 16 / 32 / 120 (`big`) and 32 / 64 / 240 (`huge`).
 * They match ComputeSDK size classes `lg`, `xl`, `2xl` and `3xl` exactly.
 */
export const DEVSKY_SIZES: Readonly<
  Partial<Record<InstanceSizeClass, { size: DevskySize; vcpus: number; memoryMiB: number; diskMiB: number }>>
> = Object.freeze({
  lg: Object.freeze({ size: 'small' as const, vcpus: 4, memoryMiB: 8_192, diskMiB: 30_720 }),
  xl: Object.freeze({ size: 'medium' as const, vcpus: 8, memoryMiB: 16_384, diskMiB: 61_440 }),
  '2xl': Object.freeze({ size: 'big' as const, vcpus: 16, memoryMiB: 32_768, diskMiB: 122_880 }),
  '3xl': Object.freeze({ size: 'huge' as const, vcpus: 32, memoryMiB: 65_536, diskMiB: 245_760 }),
});

const NATIVE_SIZE_FIELDS = [
  'cpu', 'cpuLimit', 'cpus', 'vcpus', 'memory', 'memoryMiB', 'memMiB', 'memoryMb',
  'disk', 'diskMb', 'diskMiB', 'resources', 'launch_parameters', 'deploymentPlan', 'vmTier', 'size',
] as const;

export const devskySizes: InstanceSizeResolver<DevskyConfig> = (_config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  const conflict = NATIVE_SIZE_FIELDS.find((field) => native?.[field] !== undefined);
  if (conflict) {
    throw new InstanceSizeError('conflict', `cannot combine sizeClass with native Devsky ${conflict}`);
  }
  if (native?.snapshotId !== undefined || native?.templateId !== undefined || native?.image !== undefined) {
    return {
      status: 'unsupported',
      reason: 'Devsky boots only its Debian 13 image and does not expose snapshots, templates or image selection through the Agent API.',
    };
  }
  const shape = DEVSKY_SIZES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `Devsky has no ${profile.sizeClass} shape; its four fixed sizes are lg 4 vCPU / 8 GiB, xl 8 / 16, 2xl 16 / 32 and 3xl 32 / 64.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { size: shape.size },
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB: shape.diskMiB },
  };
};

/**
 * A VM runs until it is stopped or deleted. The Agent API has no lifetime or
 * deadline field on `POST /sandboxes`; billing in 30-minute blocks is not a
 * maximum runtime. https://devsky.cloud/agent-openapi.json
 */
export const devskyLifetime = { unbounded: true } as const;

/** `POST /sandboxes/{name}/exec`: commands time out after 300 seconds and output is capped at 256 KiB. */
export const DEVSKY_COMMAND_MAX_MS = 300_000;
export const DEVSKY_OUTPUT_CAP_BYTES = 256 * 1024;
export const DEVSKY_UPLOAD_MAX_BYTES = 16 * 1024 * 1024;
export const DEVSKY_COMMAND_MAX_CHARS = 7_800;

export const devskyCommandLimit: DeclaredCommandLimit = { maxMs: DEVSKY_COMMAND_MAX_MS };

/**
 * The provider's declarations for a config, matching `devsky(config): sizes`,
 * `sandbox.lifetime` and `sandbox.commandLimit`, without the transport adapter.
 */
export function devskyMetadata(config: DevskyConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
  };
} {
  return {
    name: 'devsky',
    sizes: createInstanceSizeManager(config, devskySizes),
    sandbox: {
      lifetime: { ...devskyLifetime, extendable: false },
      commandLimit: devskyCommandLimit,
    },
  };
}
