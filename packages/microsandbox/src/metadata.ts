/**
 * What microsandbox declares — sizes, lifetime, pause — without the `microsandbox` SDK.
 * `index.ts` passes these to `defineProvider`; `microsandboxMetadata` is
 * published as `@computesdk/microsandbox/metadata` for callers that only need
 * to price or size (the SDK carries a ~45 MiB native binding). Keep SDK imports
 * out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { DeclaredCommandLimit, InstanceSizeResolver, InstanceSizeManager, LifetimeCapabilities, PauseCapabilities, RegionManager, SnapshotCapabilities } from '@computesdk/provider';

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
 * No maximum timeout. The lifetime is the caller's optional max duration: "Cap the
 * sandbox's total runtime ... Zero means unlimited" (https://docs.microsandbox.dev/sdk/go/sandbox,
 * `WithMaxDuration`; `SandboxBuilder.maxDurationSeconds` in microsandbox/native/index.d.ts),
 * and the "lifetime limits" cloud sandboxes are subject to are those caller-set policies
 * ("Cloud sandboxes keep running until stopped or removed, subject to their lifetime
 * limits", https://docs.microsandbox.dev/sandboxes/lifecycle.md#automatic-lifecycle-policies).
 * Local runs on the caller's machine, and the runtime's default policy has no max
 * duration (`microsandbox-runtime` policy.rs: `max_duration_secs: None`). The adapter
 * sends no max duration; its `timeout` goes to `idleTimeoutSeconds`, an idle stop that
 * the declaration ignores. No API moves a running sandbox's deadline, so neither backend
 * is extendable.
 */
export const microsandboxLifetime = { unbounded: true } as const;

/**
 * One foreground command.
 * Local: the runtime runs on the caller's machine, and `execWith` gets a timeout only when the
 * caller passes one (process.ts `configureExec`), so nothing caps a command.
 * Cloud: `runMicrosandboxCommand` runs directly through `execWith` over the cloud relay with
 * keepalive pings; no fixed command duration is declared, so it remains unknown.
 */
export function microsandboxCommandLimit(backend: 'local' | 'cloud' | undefined) {
  return backend === 'local' ? ({ unbounded: true } as const) : ({ unknown: true } as const);
}

/**
 * Local preserves VM RAM in memory; cloud pauses persistent (`ephemeral: false`)
 * sandboxes by stopping the VM while preserving its root disk.
 */
export const microsandboxLocalPauseCapabilities: PauseCapabilities = { memory: true };
export const microsandboxCloudPauseCapabilities: PauseCapabilities = { memory: false };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one. Local takes live full-memory fork snapshots.
 */
export const microsandboxLocalSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: true,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'immediate',
};

/**
 * Cloud takes live disk-only snapshots of running sandboxes (ephemeral or
 * persistent), falling back to stop-capture-restart for persistent sandboxes
 * on older cloud backends; `/tmp` is not kept.
 */
export const microsandboxCloudSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp'],
  fork: true,
  readiness: 'immediate',
};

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
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`):
 * `builder.image(...)` takes the ref itself (the default is `alpine:3.21`).
 */
export const microsandboxOciImages = true;

/**
 * The provider's declarations for a config, matching `microsandbox(config)`: `sizes`,
 * `regions`, `sandbox.lifetime`, `sandbox.pause`, `sandbox.commandLimit` and
 * `snapshot.capabilities`, built the same way `defineProvider` builds them,
 * without the SDK.
 */
export function microsandboxMetadata(config: MicrosandboxMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly ociImages?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'microsandbox',
    sizes: createInstanceSizeManager(config, microsandboxSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...microsandboxLifetime, extendable: false },
      commandLimit: microsandboxCommandLimit(config.backend),
      pause:
        config.backend === 'local'
          ? microsandboxLocalPauseCapabilities
          : microsandboxCloudPauseCapabilities,
      ociImages: microsandboxOciImages,
    },
    snapshot: {
      capabilities:
        config.backend === 'local'
          ? microsandboxLocalSnapshotCapabilities
          : microsandboxCloudSnapshotCapabilities,
    },
  };
}
