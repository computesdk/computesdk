/**
 * What BlinkVM declares (sizes, lifetime, command limit, pause) without
 * `@blinkdotnew/blinkvm`. `index.ts` passes these to `defineProvider`;
 * `blinkvmMetadata` is published as `@computesdk/blinkvm/metadata` for callers
 * that only need to size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
} from '@computesdk/provider';

export const PROVIDER = 'blinkvm' as const;

export interface BlinkVMConfig {
  /** API key (starts with `odr_`). Falls back to `BLINK_SANDBOX_API_KEY`, then `BLINKVM_API_KEY`. */
  apiKey?: string;
  /** API base URL. Defaults to the hosted API, https://api.blinkvm.dev. */
  apiUrl?: string;
  /** Template every create boots from unless `templateId` is given. Defaults to BlinkVM's `default` image. */
  template?: string;
  /** Default sandbox lifetime in ms when a create passes no `timeout`. */
  timeout?: number;
  /** User that commands and file operations run as. Defaults to the template's user (`user` on the default image). */
  user?: string;
}

/** A BlinkVM size name, as listed by `GET /v1/sizes`. */
export interface BlinkVMSize {
  readonly name: string;
  readonly vcpus: number;
  readonly memoryMiB: number;
}

/**
 * Smallest listed BlinkVM size whose vCPU puts it in each standard size
 * (`GET /v1/sizes`: small 2 vCPU / 2 GiB, medium 2 vCPU / 8 GiB, large 4 vCPU / 16 GiB).
 * `small` is below `md`'s 4096 MiB, so `md` takes `medium`. BlinkVM has no
 * 1-vCPU size and nothing above 4 vCPU. The `-x64` names keep the x86_64
 * microVM of the default sandbox; the unsuffixed names run on arm64.
 */
export const BLINKVM_SIZES: Readonly<Partial<Record<InstanceSizeClass, BlinkVMSize>>> = Object.freeze({
  md: Object.freeze({ name: 'medium-x64', vcpus: 2, memoryMiB: 8192 }),
  lg: Object.freeze({ name: 'large-x64', vcpus: 4, memoryMiB: 16384 }),
});

/** Native options that pick a size and so can't be combined with `sizeClass`. */
const NATIVE_SIZE_OPTIONS = ['size', 'cpuCount', 'memoryMB'] as const;

export const blinkvmSizes: InstanceSizeResolver<BlinkVMConfig> = (_config, profile, options) => {
  if (options?.snapshotId) {
    throw new InstanceSizeError('conflict', 'a restore from a snapshot keeps the source sandbox size. Omit sizeClass.');
  }
  const competing = NATIVE_SIZE_OPTIONS.find(key => (options as Record<string, unknown> | undefined)?.[key] !== undefined);
  if (competing) {
    throw new InstanceSizeError('conflict', `cannot combine sizeClass with ${competing}`);
  }
  const size = BLINKVM_SIZES[profile.sizeClass];
  if (!size) {
    return {
      status: 'unsupported',
      reason: `BlinkVM sizes are 2 vCPU / 2 GiB, 2 vCPU / 8 GiB and 4 vCPU / 16 GiB; none is ${profile.sizeClass} (${profile.vcpus} vCPU / ${profile.memoryMiB} MiB).`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { size: size.name },
    resolved: { vcpus: size.vcpus, memoryMiB: size.memoryMiB },
  };
};

/**
 * Sandbox lifetime (`ttlSeconds`): default 5 minutes from the SDK
 * (`DEFAULT_SANDBOX_TIMEOUT_MS`), capped at 24 hours by the SDK
 * (`MAX_SANDBOX_TIMEOUT_MS`) and on the free plan
 * (https://blinkvm.dev/docs/concepts/sandboxes/#timeouts). Paused time doesn't count.
 */
export const BLINKVM_DEFAULT_TIMEOUT_MS = 300_000;
export const blinkvmLifetime = { maxMs: 86_400_000, defaultMs: BLINKVM_DEFAULT_TIMEOUT_MS } as const;

/**
 * `runCommand` sends the caller's `timeout` and otherwise no command deadline
 * (`timeoutMs: 0`); BlinkVM documents no cap on one command, so this stays unknown.
 */
export const blinkvmCommandLimit: DeclaredCommandLimit = { unknown: true };

/** A paused microVM keeps its memory and running processes (https://blinkvm.dev/docs/sandboxes/pause-resume/). */
export const blinkvmPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `blinkvm(config)`: `sizes`,
 * `sandbox.lifetime`, `sandbox.commandLimit` and `sandbox.pause`, built the way
 * `defineProvider` builds them, without the SDK.
 */
export function blinkvmMetadata(config: BlinkVMConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config, blinkvmSizes),
    sandbox: {
      lifetime: { ...blinkvmLifetime, extendable: true },
      commandLimit: blinkvmCommandLimit,
      pause: blinkvmPauseCapabilities,
    },
  };
}
