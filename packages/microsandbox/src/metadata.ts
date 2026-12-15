/**
 * What microsandbox declares — sizes — without the `microsandbox` SDK.
 * `index.ts` passes these to `defineProvider`; `microsandboxMetadata` is
 * published as `@computesdk/microsandbox/metadata` for callers that only need
 * to price or size (the SDK carries a ~45 MiB native binding). Keep SDK imports
 * out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { InstanceSizeResolver, InstanceSizeManager, LifetimeCapabilities, RegionManager } from '@computesdk/provider';

export interface MicrosandboxPort {
  /** Host TCP port. Local backend only. */
  host: number;
  /** Guest TCP port. */
  guest: number;
  /** Optional local bind address. */
  bind?: string;
}

/** Subset of `MicrosandboxConfig` without `microsandbox` SDK types. */
export interface MicrosandboxMetadataConfig {
  backend?: 'cloud' | 'local';
  apiKey?: string;
  apiUrl?: string;
  profile?: string;
  computeType?: unknown;
  requestTimeoutMs?: number;
  home?: string;
  configPath?: string;
  image?: string;
  cpus?: number;
  memoryMib?: number;
  rootDiskMib?: number;
  ephemeral?: boolean;
  workdir?: string;
  namePrefix?: string;
  ports?: Array<number | MicrosandboxPort>;
  timeout?: number;
  pullPolicy?: 'always' | 'if-missing' | 'never';
  networkEnabled?: boolean;
}

/** The same for the cloud and local backends. */
export const microsandboxSizes: InstanceSizeResolver<MicrosandboxMetadataConfig> = (_config, profile, options) => {
  if ((options as { memoryMib?: unknown } | undefined)?.memoryMib !== undefined) {
    throw new InstanceSizeError(
      'conflict',
      'cannot combine sizeClass with native microsandbox memoryMib',
    );
  }
  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason:
        'A microsandbox snapshot restore keeps its captured shape; drop snapshotId to create a standard size.',
    };
  }
  return {
    status: 'supported',
    nativeOptions: { cpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  };
};

/**
 * The provider's declarations for a config, matching `microsandbox(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function microsandboxMetadata(config: MicrosandboxMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'microsandbox',
    sizes: createInstanceSizeManager(config, microsandboxSizes),
    regions: createRegionManager(config),
    sandbox: {},
  };
}
