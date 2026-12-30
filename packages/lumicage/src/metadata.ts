/**
 * What LumiCage declares — sizes, regions, lifetime, pause, command limit, and snapshots — without `e2b`.
 * `index.ts` passes these to `defineProvider`; `lumicageMetadata` is published as
 * `@computesdk/lumicage/metadata` for callers that only need to price, size, or route.
 * Keep SDK imports out of this file.
 */

import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
  lifetimeForPlan,
} from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  RegionResolver,
  SnapshotCapabilities,
} from '@computesdk/provider';

/** The domain used when none is configured. */
export const LUMICAGE_DOMAIN = 'lumicage.dev';

/** Lifetime when neither the create nor the config sets `timeout` (the e2b SDK default). */
export const LUMICAGE_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * "Longest run": 1 hour on Base, 24 hours on Pro - https://lumicage.com/pricing.md (Plans),
 * https://lumicage.com/docs/limits-and-billing.md. Pause/resume starts a new run, as on E2B.
 * Without `lifetimePlan`, maxMs is Base's hour; Pro's 24 h is in maxMsByPlan.
 * `timeoutMs` is sent on every create (fresh, template, snapshot).
 */
export const LUMICAGE_BASE_MAX_LIFETIME_MS = 3_600_000;
export const LUMICAGE_MAX_LIFETIME_MS = 24 * 3_600_000;

export const lumicageLifetime = {
  maxMs: LUMICAGE_BASE_MAX_LIFETIME_MS,
  defaultMs: LUMICAGE_DEFAULT_TIMEOUT_MS,
  maxMsByPlan: { base: LUMICAGE_BASE_MAX_LIFETIME_MS, pro: LUMICAGE_MAX_LIFETIME_MS },
} as const;

/**
 * One foreground command: `runE2BCommand` (./process.ts) starts it with `timeoutMs: 0`, which turns
 * off the e2b SDK's 60 s default (e2b 2.64.0), and streams its output from envd, so no HTTP timeout
 * caps it; a `timeout` is enforced by the adapter alone. LumiCage publishes no command limit
 * (https://lumicage.com/docs/limits-and-billing.md lists only the run length, declared as the
 * lifetime). So the command limit is unknown.
 */
export const lumicageCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const lumicagePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A memory + rootfs snapshot (`sandbox.createSnapshot()`, served by LumiCage's
 * E2B API); the source is paused while it is taken, then keeps running.
 * `create({ snapshotId })` boots it like a template (`Sandbox.create(snapshotId)`).
 */
export const lumicageSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

export interface LumiCageConfig {
  /** LumiCage API key (`e2b_…`). If not provided, falls back to LUMICAGE_API_KEY. */
  apiKey?: string;
  /** LumiCage domain. If not provided, falls back to LUMICAGE_DOMAIN, then `lumicage.dev`. */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000; at most 1 h on Base, 24 h on Pro). */
  timeout?: number;
  /** Template to boot per standard `sizeClass`; defaults to {@link LUMICAGE_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Your LumiCage plan, so the declared maximum lifetime is that plan's (default: Base's hour). */
  lifetimePlan?: keyof typeof lumicageLifetime.maxMsByPlan;
}

/**
 * LumiCage fixes CPU and memory when a template is built, so each standard size
 * boots its own platform-provided public `base-*` template (`xs`–`lg` on Base
 * and Pro; `xl` on Pro). Override any tier with `config.sizeTemplates`.
 */
export const LUMICAGE_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'base-xs',
  sm: 'base-sm',
  md: 'base-md',
  lg: 'base-lg',
  xl: 'base-xl',
});

export function sizeTemplateOf(config: LumiCageConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? LUMICAGE_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

export const lumicageSizes: InstanceSizeResolver<LumiCageConfig> = (config, profile, options) => {
  if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpuCount/memoryMB');
  }
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A LumiCage template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.',
    };
  }
  const templateId = sizeTemplateOf(config, profile.sizeClass);
  if (!templateId) {
    return {
      status: 'unknown',
      reason: 'No LumiCage size template is set up for this standard shape.',
    };
  }
  return { status: 'supported', nativeOptions: { templateId } };
};

/** LumiCage runs one region, Singapore (README), and takes no region option. */
export const lumicageRegions: RegionResolver<LumiCageConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'ap-southeast': ['singapore'] } }),
};

/**
 * The provider's declarations for a config, matching `lumicage(config)`:
 * `sizes`, `regions`, `sandbox.lifetime`, `sandbox.pause`, `sandbox.commandLimit`,
 * and `snapshot.capabilities`, built the same way `defineProvider` builds them,
 * without the `e2b` SDK.
 */
export function lumicageMetadata(config: LumiCageConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly pause?: PauseCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
  };
  readonly snapshot: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'lumicage',
    sizes: createInstanceSizeManager(config, lumicageSizes),
    regions: createRegionManager(config, lumicageRegions),
    sandbox: {
      lifetime: { ...lifetimeForPlan('lumicage', lumicageLifetime, config.lifetimePlan), extendable: true },
      pause: lumicagePauseCapabilities,
      commandLimit: lumicageCommandLimit,
    },
    snapshot: { capabilities: lumicageSnapshotCapabilities },
  };
}
