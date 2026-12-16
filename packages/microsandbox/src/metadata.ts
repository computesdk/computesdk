/**
 * What microsandbox declares — sizes, lifetime, pause — without the `microsandbox` SDK.
 * `index.ts` passes these to `defineProvider`; `microsandboxMetadata` is
 * published as `@computesdk/microsandbox/metadata` for callers that only need
 * to price or size (the SDK carries a ~45 MiB native binding). Keep SDK imports
 * out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { InstanceSizeResolver, InstanceSizeManager, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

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

/**
 * Sandbox lifetime the adapter sends (`maxDurationSeconds`) when neither the
 * create options nor the config set `timeout`.
 */
export const MICROSANDBOX_DEFAULT_LIFETIME_MS = 900_000;

/**
 * microsandbox never ends a sandbox on its own: the lifetime is whatever the
 * caller sets with `maxDurationSeconds` ("Auto-stop after `secs` seconds",
 * microsandbox/native/index.d.ts `SandboxBuilder.maxDurationSeconds`), and
 * "Cloud sandboxes keep running until stopped or removed, subject to their
 * lifetime limits" (https://docs.microsandbox.dev/sandboxes/lifecycle.md). The
 * runtime's default policy has no max duration (`microsandbox-runtime`
 * policy.rs: `max_duration_secs: None` = run forever). There is no API to
 * move a running sandbox's deadline, so it isn't extendable.
 */
export const microsandboxLifetime = { unbounded: true, defaultMs: MICROSANDBOX_DEFAULT_LIFETIME_MS } as const;

/**
 * Local-only: "Pause freezes a local sandbox in memory … The local VM and its
 * RAM remain resident"; "Pause and resume are not supported on cloud"
 * (https://docs.microsandbox.dev/sandboxes/lifecycle.md).
 */
export const microsandboxLocalPauseCapabilities: PauseCapabilities = { memory: true };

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
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'microsandbox',
    sizes: createInstanceSizeManager(config, microsandboxSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...microsandboxLifetime, extendable: false },
      ...(config.backend === 'local' ? { pause: microsandboxLocalPauseCapabilities } : {}),
    },
  };
}
