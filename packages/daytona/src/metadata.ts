/**
 * What Daytona (v2 and v0) declares — sizes, regions, lifetime — without
 * `@daytona/sdk`. `index.ts` and `v0.ts` pass these to `defineProvider`;
 * `daytonaMetadata` and `daytonaV0Metadata` are published as
 * `@computesdk/daytona/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
} from '@computesdk/provider';

/**
 * Daytona-specific configuration options
 */
export interface DaytonaConfig {
  /** Daytona API key - if not provided, will fallback to DAYTONA_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'python', 'node'); unused on Daytona v2, which boots images */
  runtime?: string;
  /** Sandbox lifetime in milliseconds (v2 `lifecyclePolicy.timeoutSeconds`) */
  timeout?: number;
  /** Registry image (e.g. 'node:22') built and booted for a `sizeClass` create without an `image`; defaults to the Daytona platform image */
  sizeImage?: string;
}

export interface DaytonaV0Config {
  /** Daytona API key - if not provided, will fallback to DAYTONA_API_KEY environment variable */
  apiKey?: string;
  /** Default runtime environment (e.g. 'python', 'node') */
  runtime?: string;
  /** Sandbox lifetime in milliseconds (v0 `ttlMinutes`, rounded up to whole minutes) */
  timeout?: number;
  /** Image booted for a `sizeClass` create without an `image`; defaults to `node:22` */
  sizeImage?: string;
}

/** daytona.io/docs/en/sandboxes: a sandbox created without `resources.disk` gets 3 GiB. */
export const DAYTONA_DEFAULT_DISK_GIB = 3;

/** Disk (GiB) the ComputeSDK platform requests for each Daytona size: 5× the size's RAM. */
export const DAYTONA_SIZE_DISK_GIB: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
  xs: 5,
  sm: 10,
  md: 20,
  lg: 40,
  xl: 80,
  '2xl': 160,
  '3xl': 320,
});

/**
 * Disk (GiB) the ComputeSDK platform requests for each Daytona v0 size (20 GB is
 * the most v0 has accepted). xl and larger send no disk and get Daytona's default,
 * so a disk request never fails a create the org's CPU/RAM limits allow.
 */
export const DAYTONA_V0_SIZE_DISK_GIB: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
  xs: 5,
  sm: 10,
  md: 20,
  lg: 20,
});

/**
 * v2's default and maximum sandbox lifetime (`lifecyclePolicy.timeoutSeconds`).
 * https://www.daytona.com/docs/lifecycle: default "the project's lifecycle
 * default ... otherwise 300"; maximum "86400, unless the organization or its plan
 * sets a different maximum", and the plans' "Session length" is 24 hours on
 * Starter, 48 on Team, custom on Enterprise (https://www.daytona.com/docs/limits),
 * so 24h holds on every plan. The timeout can't be disabled (SDK v2/types.d.ts
 * `DISABLED`). When it fires, `onTimeout` deletes the sandbox, or pauses a
 * persistent Linux one; a resume or `updateLifecyclePolicy` re-arms the full
 * budget. A pause still ends the running stretch, so 24h is the cap on one
 * continuous run. The adapter always sends `timeoutSeconds` (300s when the
 * caller and config set none), so a project lifecycle default is not inherited.
 * The idle timeout is the other timer, and a background command doesn't count as
 * activity "once the request that started it returns" (docs/lifecycle, Activity
 * table), so a project idle default could fire on a busy sandbox. Every create
 * therefore sends `idleExpirySeconds: DISABLED` unless the caller arms one with
 * `autoStopInterval` ("Pass `DISABLED` as `idleExpirySeconds` to opt out of an
 * inherited idle timeout", SDK v2/types.d.ts `LifecyclePolicyOptions`).
 */
export const DEFAULT_LIFETIME_S = 300;
export const MAX_LIFETIME_S = 86_400;

// https://www.daytona.io/docs/en/regions: shared regions are `us` and `eu`.
export const daytonaRegions: RegionResolver<DaytonaConfig> = {
  support: () => ({ placement: 'selectable', regions: { us: ['us'], eu: ['eu'] } }),
  nativeOptions: region => ({ region }),
};

export const daytonaSizes: InstanceSizeResolver<DaytonaConfig> = (config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  if (native?.disk !== undefined || native?.gpu !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona disk/gpu resources');
  }
  if (options?.snapshotId !== undefined || native?.snapshot !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A Daytona snapshot fixes CPU, memory and disk; drop snapshotId/snapshot to boot the standard size from an image.',
    };
  }
  const memoryGiB = profile.memoryMiB / 1024;
  const disk = DAYTONA_SIZE_DISK_GIB[profile.sizeClass];
  return {
    status: 'supported',
    nativeOptions: {
      ...(native?.image === undefined && options?.templateId === undefined && config.sizeImage !== undefined && { image: config.sizeImage }),
      resources: { cpu: profile.vcpus, memory: memoryGiB, ...(disk !== undefined && { disk }) },
    },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: (disk ?? DAYTONA_DEFAULT_DISK_GIB) * 1024 },
  };
};

export const daytonaLifetime = {
  defaultMs: DEFAULT_LIFETIME_S * 1000,
  maxMs: MAX_LIFETIME_S * 1000,
} as const;

/**
 * v2 `sandbox.exec` starts the process and waits for it in long-poll rounds of
 * at most 30 s (@daytona/sdk 2.15.0 dist/esm/v2/Process.js `run`), so no HTTP
 * timeout caps it. `executionTimeoutSeconds` is sent only with a `timeout`, and
 * the SDK states "Omitted or `0` means no deadline" and `timeoutSeconds`
 * "omitted or 0 waits unbounded" (v2/Process.js `run`). A command still ends with
 * its sandbox, whose lifetime is declared above.
 */
export const daytonaCommandLimit: DeclaredCommandLimit = { unbounded: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const daytonaPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `daytona(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function daytonaMetadata(config: DaytonaConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'daytona',
    sizes: createInstanceSizeManager(config, daytonaSizes),
    regions: createRegionManager(config, daytonaRegions),
    sandbox: { lifetime: { ...daytonaLifetime, extendable: true }, pause: daytonaPauseCapabilities, commandLimit: daytonaCommandLimit },
  };
}

// https://www.daytona.io/docs/en/regions: shared regions are `us` and `eu`.
export const daytonaV0Regions: RegionResolver<DaytonaV0Config> = {
  support: () => ({ placement: 'selectable', regions: { us: ['us'], eu: ['eu'] } }),
  nativeOptions: region => ({ target: region }),
};

export const daytonaV0Sizes: InstanceSizeResolver<DaytonaV0Config> = (config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  if (native?.disk !== undefined || native?.gpu !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Daytona disk/gpu resources');
  }
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || native?.snapshot !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A Daytona snapshot fixes CPU, memory and disk; drop templateId/snapshotId/snapshot to boot the standard size from an image.',
    };
  }
  const memoryGiB = profile.memoryMiB / 1024;
  const disk = DAYTONA_V0_SIZE_DISK_GIB[profile.sizeClass];
  // v0 applies `resources` only to image-based creates; without an image it
  // boots the default snapshot at 1 vCPU / 1 GiB.
  return {
    status: 'supported',
    nativeOptions: {
      ...(native?.image === undefined && { image: config.sizeImage ?? 'node:22' }),
      resources: { cpu: profile.vcpus, memory: memoryGiB, ...(disk !== undefined && { disk }) },
    },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: (disk ?? DAYTONA_DEFAULT_DISK_GIB) * 1024 },
  };
};

/**
 * Unknown. v0 has no default wall-clock deadline (`ttlMinutes` "0 means disabled"), but
 * its idle timers are on by default and the adapter doesn't turn them off:
 * `autoStopInterval` "Default is 15 minutes (for sandbox classes that support pausing,
 * auto-pause defaults to 60 minutes instead and auto-stop is disabled)" (@daytona/sdk
 * 2.15.0 dist/cjs/v0/Daytona.d.ts `CreateSandboxBaseParams`). The v0 API documents no
 * activity rule that keeps a sandbox running a background job from stopping, and no
 * maximum `ttlMinutes`.
 */
export const daytonaV0Lifetime = { unknown: true } as const;

/**
 * v0 `process.executeCommand` is one buffered toolbox request over axios's Node
 * http adapter, whose client-wide timeout is 24 h when no `requestTimeoutMs` is
 * configured (@daytona/sdk 2.15.0 dist/esm/v0/Daytona.js `DEFAULT_REQUEST_TIMEOUT_MS`;
 * v0/Process.js `execRequestOptions` lifts it only when one is). The adapter sends
 * no `timeout` when the caller passes none, and the toolbox then stops the
 * command after 10 s ("Timeout in seconds, defaults to 10 seconds",
 * @daytona/toolbox-api-client `ExecuteRequest`; "The default timeout is 10
 * seconds when not specified", https://www.daytona.io/docs/en/process-code-execution).
 */
export const daytonaV0CommandLimit: DeclaredCommandLimit = { maxMs: 86_400_000, defaultMs: 10_000 };

/** What survives `pause`/`resume` on v0 (`provider.sandbox.pause`); `v0.ts` declares the same. */
export const daytonaV0PauseCapabilities: PauseCapabilities = { memory: false };

/**
 * The provider's declarations for a config, matching `daytonaV0(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function daytonaV0Metadata(config: DaytonaV0Config = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'daytona-v0',
    sizes: createInstanceSizeManager(config, daytonaV0Sizes),
    regions: createRegionManager(config, daytonaV0Regions),
    sandbox: { lifetime: { ...daytonaV0Lifetime, extendable: true }, pause: daytonaV0PauseCapabilities, commandLimit: daytonaV0CommandLimit },
  };
}
