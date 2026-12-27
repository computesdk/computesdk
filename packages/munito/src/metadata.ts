/**
 * What Munito AI declares (sizes, regions, lifetime, pause, command limit) without the
 * adapter's HTTP transport and runtime logic. `index.ts` passes these to `defineProvider`;
 * `munitoMetadata` is published as `@computesdk/munito/metadata` for callers that only
 * need to price, size, or route. Keep client/runtime imports out of this file.
 */

import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
  lifetimeForPlan,
} from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
} from '@computesdk/provider';

/** Munito CPU classes: shared `eco` (lowest cost), `standard`, and `performance` (builds/CI). */
export type MunitoCpuKind = 'eco' | 'standard' | 'performance';

/** Built-in Munito preset names accepted by `POST /sandboxes/v1/sandboxes` as `size`. */
export type MunitoPresetSize = 'tiny' | 'small' | 'default' | 'large';

/** Built-in Munito sandbox templates. Custom workspace templates can also be passed by name or ID. */
export const MUNITO_BUILTIN_TEMPLATES = ['base', 'ubuntu', 'agent', 'desktop', 'ci'] as const;
export type MunitoBuiltinTemplate = (typeof MUNITO_BUILTIN_TEMPLATES)[number];

/** Plan tier used to report the account's maximum sandbox lifetime (`trial`: 2 h, `paid`: 30 d). */
export type MunitoLifetimePlan = 'trial' | 'paid';

export interface MunitoConfig {
  /** Munito API key (`mto_...`). Falls back to `MUNITO_API_KEY`. */
  apiKey?: string;
  /**
   * Munito API base URL. Falls back to `MUNITO_BASE_URL`, then `https://api.munito.ai`.
   * Use `https://api.eu.munito.ai` to pin requests to the EU endpoint.
   */
  baseUrl?: string;
  /** Default template for `create()` (default `'base'`). Built-ins: `base`, `ubuntu`, `agent`, `desktop`, `ci`. */
  template?: string;
  /** Default CPU class (`'eco'`, `'standard'`, or `'performance'`; server default `'eco'`). */
  cpuKind?: MunitoCpuKind;
  /**
   * Whether newly created sandboxes have outbound internet access (default `true` in this adapter;
   * pass `false` for air-gapped sandboxes). Ignored for GPU sandboxes unless explicitly set.
   */
  internet?: boolean;
  /**
   * Default `persistent` flag on `create()` (default `false` for fastest direct-path start;
   * automatically set to `true` when `timeout` exceeds 24 h unless `persistent: false` is explicit).
   * Persistent sandboxes support memory-preserving `pause()`/`resume()` and up to 30-day lifetimes.
   */
  persistent?: boolean;
  /** Default sandbox lifetime in ms when `create()` receives no `timeout` (server default 3,600,000 = 1 h). */
  timeout?: number;
  /**
   * Your Munito billing tier, so the declared maximum lifetime matches your account
   * (`'trial'`: 2 h; `'paid'`: 30 d with persistent sandboxes). Omit to report the conservative trial cap with `maxMsByPlan`.
   */
  lifetimePlan?: MunitoLifetimePlan;
  /** Default expiry in seconds for signed private port URLs when `getUrl({ public: false })` is called (default 3600). */
  signedUrlExpiresInSeconds?: number;
  /** How long `create()` waits if a sandbox reports `pending` before failing, in ms (default 120000). */
  readyTimeoutMs?: number;
  /**
   * Maximum bytes read from one file download or command response (default 64 MiB).
   * A larger response is aborted with an error instead of buffered in memory.
   */
  maxResponseBytes?: number;
}

/** Default API origin. */
export const MUNITO_DEFAULT_BASE_URL = 'https://api.munito.ai';

/** Default root disk of every Munito sandbox template: 10 GiB (customizable up to 100 GiB via `disk_gib`). */
export const MUNITO_DEFAULT_DISK_GIB = 10;
export const MUNITO_DEFAULT_DISK_MIB = MUNITO_DEFAULT_DISK_GIB * 1024;
export const MUNITO_MAX_DISK_GIB = 100;

/** Default `maxResponseBytes`: 64 MiB. */
export const MUNITO_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** Default timeout: 1 hour (https://docs.munito.ai/sandboxes). */
export const MUNITO_DEFAULT_LIFETIME_MS = 3_600_000;
/** Trial maximum timeout: 2 hours (https://docs.munito.ai/sandboxes). */
export const MUNITO_TRIAL_MAX_LIFETIME_MS = 7_200_000;
/** Non-persistent maximum timeout on paid plans: 24 hours (86,400 s). */
export const MUNITO_EPHEMERAL_MAX_LIFETIME_MS = 86_400_000;
export const MUNITO_EPHEMERAL_MAX_LIFETIME_S = 86_400;
/** Persistent maximum timeout on paid plans: 30 days (2,592,000 s). */
export const MUNITO_PERSISTENT_MAX_LIFETIME_MS = 30 * 86_400_000;

/** Foreground command timeout limits: server max 1,800 s (30 min), adapter default 300 s (5 min). */
export const MUNITO_COMMAND_MAX_MS = 1_800_000;
export const MUNITO_COMMAND_DEFAULT_MS = 300_000;

/** Built-in Munito presets (vCPU and memory MiB; all include 10 GiB root disk). */
export const MUNITO_PRESETS: Readonly<Record<MunitoPresetSize, { vcpus: number; memoryMiB: number }>> = Object.freeze({
  tiny: Object.freeze({ vcpus: 1, memoryMiB: 128 }),
  small: Object.freeze({ vcpus: 1, memoryMiB: 1024 }),
  default: Object.freeze({ vcpus: 2, memoryMiB: 4096 }),
  large: Object.freeze({ vcpus: 4, memoryMiB: 8192 }),
});

/** Templates whose minimum shape is 2 vCPU / 4096 MiB (`desktop` and `ci`). */
const TWO_VCPU_TEMPLATES = new Set(['desktop', 'ci']);

export interface MunitoSizeMapping {
  readonly nativeOptions: Readonly<{ size?: MunitoPresetSize; vcpus?: number; memory_mib?: number }>;
  readonly vcpus: number;
  readonly memoryMiB: number;
  readonly diskMiB: number;
}

/**
 * Standard ComputeSDK size mappings for Munito Sandboxes (https://docs.munito.ai/sandboxes).
 * - `xs`, `md`, and `lg` map to pre-baked snapshot presets (`small`, `default`, `large`) for sub-second boot.
 * - `sm`, `xl`, and `2xl` map to exact custom shapes (`vcpus` 1-16, `memory_mib` 512-32768 in 256 MiB steps).
 * - `3xl` (32 vCPU / 64 GiB) exceeds Munito's 16 vCPU / 32 GiB ceiling and is `unsupported`.
 */
export const MUNITO_SIZES: Readonly<Partial<Record<InstanceSizeClass, MunitoSizeMapping>>> = Object.freeze({
  xs: Object.freeze({ nativeOptions: Object.freeze({ size: 'small' }), vcpus: 1, memoryMiB: 1024, diskMiB: MUNITO_DEFAULT_DISK_MIB }),
  sm: Object.freeze({ nativeOptions: Object.freeze({ vcpus: 1, memory_mib: 2048 }), vcpus: 1, memoryMiB: 2048, diskMiB: MUNITO_DEFAULT_DISK_MIB }),
  md: Object.freeze({ nativeOptions: Object.freeze({ size: 'default' }), vcpus: 2, memoryMiB: 4096, diskMiB: MUNITO_DEFAULT_DISK_MIB }),
  lg: Object.freeze({ nativeOptions: Object.freeze({ size: 'large' }), vcpus: 4, memoryMiB: 8192, diskMiB: MUNITO_DEFAULT_DISK_MIB }),
  xl: Object.freeze({ nativeOptions: Object.freeze({ vcpus: 8, memory_mib: 16384 }), vcpus: 8, memoryMiB: 16384, diskMiB: MUNITO_DEFAULT_DISK_MIB }),
  '2xl': Object.freeze({ nativeOptions: Object.freeze({ vcpus: 16, memory_mib: 32768 }), vcpus: 16, memoryMiB: 32768, diskMiB: MUNITO_DEFAULT_DISK_MIB }),
});

/** Native resource fields that conflict with `sizeClass`. */
const CONFLICT_SIZE_FIELDS = ['size', 'vcpus', 'cpus', 'cpu', 'memory_mib', 'memoryMiB', 'memMiB', 'memoryMb', 'memory'] as const;

function conflictingSizeFields(options: CreateInstanceOptions = {}): string[] {
  const rec = options as Record<string, unknown>;
  return CONFLICT_SIZE_FIELDS.filter((key) => rec[key] !== undefined);
}

function diskMiBFromOptions(options?: CreateInstanceOptions): number {
  const rec = options as Record<string, unknown> | undefined;
  const gib = (rec?.disk_gib ?? rec?.diskGib) as number | undefined;
  if (typeof gib === 'number' && Number.isInteger(gib) && gib >= MUNITO_DEFAULT_DISK_GIB && gib <= MUNITO_MAX_DISK_GIB) {
    return gib * 1024;
  }
  return MUNITO_DEFAULT_DISK_MIB;
}

export const munitoSizes: InstanceSizeResolver<MunitoConfig> = (config, profile, options) => {
  const conflicts = conflictingSizeFields(options);
  if (conflicts.length > 0) {
    throw new InstanceSizeError('conflict', `cannot combine sizeClass with ${conflicts.join(', ')}`);
  }
  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'Munito does not support creating sandboxes from standalone snapshotId; omit snapshotId to use sizeClass.',
    };
  }
  if (options?.image !== undefined) {
    return {
      status: 'unsupported',
      reason: 'Munito boots templates rather than ad-hoc OCI images; deploy a custom template first and pass templateId.',
    };
  }
  const shape = MUNITO_SIZES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `Munito supports up to 16 vCPUs and 32 GiB RAM (2xl); ${profile.sizeClass} is above the maximum size.`,
    };
  }
  const rec = options as Record<string, unknown> | undefined;
  const template = (options?.templateId ?? rec?.template ?? config.template) as string | undefined;
  if (template && TWO_VCPU_TEMPLATES.has(template) && (shape.vcpus < 2 || shape.memoryMiB < 4096)) {
    return {
      status: 'unsupported',
      reason: `The Munito '${template}' template requires at least 2 vCPUs and 4096 MiB RAM (md or larger).`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { ...shape.nativeOptions },
    resolved: {
      vcpus: shape.vcpus,
      memoryMiB: shape.memoryMiB,
      diskMiB: diskMiBFromOptions(options),
    },
  };
};

/**
 * Munito Sandboxes run in France (Paris and Strasbourg / Gravelines), in the `eu-west` region
 * (which also satisfies broad `eu` requests). Source: https://docs.munito.ai/sandboxes.
 */
export const munitoRegions: RegionResolver<MunitoConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'eu-west': ['eu-fr'] } }),
};

/**
 * Sandbox lifetime declaration (https://docs.munito.ai/sandboxes):
 * - Default timeout is 1 hour (`3,600 s`).
 * - Trial accounts (card on file, no paid plan) cap at 2 hours (`7,200 s`).
 * - Paid plans allow up to 24 hours on ephemeral sandboxes and 30 days (`2,592,000 s`) on
 *   persistent sandboxes; the adapter automatically enables `persistent: true` for timeouts over 24 h
 *   unless `persistent: false` is explicitly passed.
 */
export const munitoLifetime = {
  maxMs: MUNITO_TRIAL_MAX_LIFETIME_MS,
  defaultMs: MUNITO_DEFAULT_LIFETIME_MS,
  maxMsByPlan: {
    trial: MUNITO_TRIAL_MAX_LIFETIME_MS,
    paid: MUNITO_PERSISTENT_MAX_LIFETIME_MS,
  },
} as const;

/** {@link munitoLifetime} resolved for a config's `lifetimePlan`, `persistent`, and `timeout` settings. */
export function munitoLifetimeFor(config: MunitoConfig = {}) {
  const defaultMs = config.timeout ?? MUNITO_DEFAULT_LIFETIME_MS;
  if (typeof defaultMs !== 'number' || !Number.isFinite(defaultMs) || defaultMs <= 0) {
    throw new Error(`Munito timeout must be a positive number of milliseconds, got ${String(config.timeout)}`);
  }
  const base = config.persistent === false
    ? {
        maxMs: MUNITO_TRIAL_MAX_LIFETIME_MS,
        defaultMs,
        maxMsByPlan: {
          trial: MUNITO_TRIAL_MAX_LIFETIME_MS,
          paid: MUNITO_EPHEMERAL_MAX_LIFETIME_MS,
        },
      }
    : { ...munitoLifetime, defaultMs };
  return lifetimeForPlan('munito', base, config.lifetimePlan);
}

/**
 * Foreground `runCommand` runs via `POST /sandboxes/v1/sandboxes/{id}/exec`, whose edge cap is
 * 1,800 s (30 minutes). Untimed commands use the adapter default of 300 s (5 minutes; server
 * default is 60 s). Background commands (`background: true`) use `/commands` and are not capped here.
 * Source: https://docs.munito.ai/sandboxes.
 */
export const munitoCommandLimit: DeclaredCommandLimit = {
  maxMs: MUNITO_COMMAND_MAX_MS,
  defaultMs: MUNITO_COMMAND_DEFAULT_MS,
};

/**
 * Persistent Munito sandboxes checkpoint both filesystem and memory/running processes across
 * `pause()` and `resume()` (https://docs.munito.ai/sandboxes). Pass `persistent: true` when creating
 * a sandbox you intend to pause and resume.
 */
export const munitoPauseCapabilities: PauseCapabilities = {
  memory: true,
  createOptions: { persistent: true },
};

/**
 * Provider declarations for a config, matching `munito(config)`: `sizes`, `regions`,
 * `sandbox.lifetime`, `sandbox.pause`, and `sandbox.commandLimit`, without runtime transport imports.
 */
export function munitoMetadata(config: MunitoConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly pause?: PauseCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
  };
} {
  return {
    name: 'munito',
    sizes: createInstanceSizeManager(config, munitoSizes),
    regions: createRegionManager(config, munitoRegions),
    sandbox: {
      lifetime: { ...munitoLifetimeFor(config), extendable: true },
      pause: munitoPauseCapabilities,
      commandLimit: munitoCommandLimit,
    },
  };
}
