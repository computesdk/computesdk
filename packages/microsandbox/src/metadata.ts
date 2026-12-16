/**
 * What microsandbox declares — sizes, lifetime, pause — without the `microsandbox` SDK.
 * `index.ts` passes these to `defineProvider`; `microsandboxMetadata` is
 * published as `@computesdk/microsandbox/metadata` for callers that only need
 * to price or size (the SDK carries a ~45 MiB native binding). Keep SDK imports
 * out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type { DeclaredCommandLimit, InstanceSizeResolver, InstanceSizeManager, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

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
 * Cloud: `runMicrosandboxCommand` launches the command detached and polls it with short execs
 * (process.ts `runCloudRelaySafeCommand`, no deadline without a caller `timeout`), so the relay's
 * ~2 min session drop doesn't end it, and microsandbox states no exec limit, so it is unknown.
 * (`streamCommand`, used when output callbacks are passed, holds one exec stream open, which the
 * cloud relay drops at about 2 min, observed.)
 */
export function microsandboxCommandLimit(backend: 'local' | 'cloud' | undefined) {
  return backend === 'local' ? ({ unbounded: true } as const) : ({ unknown: true } as const);
}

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
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'microsandbox',
    sizes: createInstanceSizeManager(config, microsandboxSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...microsandboxLifetime, extendable: false },
      commandLimit: microsandboxCommandLimit(config.backend),
      ...(config.backend === 'local' ? { pause: microsandboxLocalPauseCapabilities } : {}),
    },
  };
}
