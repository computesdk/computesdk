/**
 * What Promigence declares — sizes, regions, lifetime — without `@promigence/sdk`.
 * `index.ts` passes these to `defineProvider`; `promigenceMetadata` is published as
 * `@computesdk/promigence/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeResources,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

/** Subset of `PromigenceConfig` without `@promigence/sdk` types. */
export interface PromigenceMetadataConfig {
  /** Promigence API key. Falls back to `PROMIGENCE_API_KEY`, then to the key `promigence login` stored. */
  apiKey?: string;
  /** Promigence API URL. Falls back to `PROMIGENCE_API_URL`, then to the default Promigence API. */
  apiUrl?: string;
  /** The most one sandbox may spend, in US dollars. */
  spendCap?: number;
  /** The snapshot `create()` starts from when it names none. */
  snapshot?: string;
  /** Sandbox lifetime in milliseconds when `create()` sets none. */
  timeout?: number;
  /** Size of a sandbox created from an `image`. */
  tier?: unknown;
  /** `'start'` or `'compute'`. */
  optimizeFor?: unknown;
  /** A Promigence SDK client to use instead of one built from `apiKey` and `apiUrl`. */
  client?: unknown;
  /** Snapshot (id or alias) to boot per standard `sizeClass`; defaults to {@link PROMIGENCE_SIZE_SNAPSHOTS}. */
  sizeSnapshots?: Partial<Record<InstanceSizeClass, string>>;
  /** Your Promigence plan, so the declared maximum lifetime is that plan's (default: the hour every account gets). */
  lifetimePlan?: PromigenceLifetimePlan;
}

export type PromigenceSizeTier = 'xsmall' | 'small' | 'medium' | 'large-16' | 'xlarge' | '2xlarge';

export const PROVIDER = 'promigence';

export function show(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * The Promigence tier each standard size boots (www.promigence.ai/pricing lists eight shapes, and
 * www.promigence.ai/templates.json each tier's disk): the smallest tier that is that size. sm (1 vCPU / 2 GiB) has none, since the only 1-vCPU tier has 1 GiB.
 * `small-6` (2 vCPU / 6 GiB) and `large` (8 vCPU / 32 GiB) are larger shapes of md and xl, reachable
 * with the native `tier` option.
 */
export const PROMIGENCE_SIZE_TIERS: Readonly<Partial<Record<InstanceSizeClass, { tier: PromigenceSizeTier; shape: InstanceSizeResources }>>> =
  Object.freeze({
    xs: Object.freeze({ tier: 'xsmall', shape: Object.freeze({ vcpus: 1, memoryMiB: 1024, diskMiB: 10240 }) }),
    md: Object.freeze({ tier: 'small', shape: Object.freeze({ vcpus: 2, memoryMiB: 4096, diskMiB: 10240 }) }),
    lg: Object.freeze({ tier: 'medium', shape: Object.freeze({ vcpus: 4, memoryMiB: 16384, diskMiB: 20480 }) }),
    xl: Object.freeze({ tier: 'large-16', shape: Object.freeze({ vcpus: 8, memoryMiB: 16384, diskMiB: 40960 }) }),
    '2xl': Object.freeze({ tier: 'xlarge', shape: Object.freeze({ vcpus: 16, memoryMiB: 32768, diskMiB: 81920 }) }),
    '3xl': Object.freeze({ tier: '2xlarge', shape: Object.freeze({ vcpus: 32, memoryMiB: 65536, diskMiB: 163840 }) }),
  });

/**
 * The snapshot alias each standard size boots when `create()` names no image or snapshot. A snapshot
 * is an organization's own, so `scripts/provider-setup.mjs promigence` builds these (node:22, same
 * names as the other template-sized providers) in each account. md boots the built-in base, which is
 * small (2 vCPU / 4 GiB) in every account.
 */
export const PROMIGENCE_SIZE_SNAPSHOTS: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'csdk-node22-1cpu-1gb',
  lg: 'csdk-node22-4cpu-16gb',
  xl: 'csdk-node22-8cpu-16gb',
  '2xl': 'csdk-node22-16cpu-32gb',
  '3xl': 'csdk-node22-32cpu-64gb',
});

export function sizeSnapshotOf(config: PromigenceMetadataConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeSnapshots?.[sizeClass] ?? PROMIGENCE_SIZE_SNAPSHOTS[sizeClass];
  return typeof name === 'string' && name.trim() ? name : undefined;
}

/** The tier of the built-in `base` snapshot a create with no image and no snapshot starts from. */
const BASE_TIER: PromigenceSizeTier = 'small';

export const promigenceRegions: RegionResolver<PromigenceMetadataConfig> = {
  support: () => ({ placement: 'provider-placed', regions: {} }),
};

// A tier is chosen only when a sandbox is created from an image; a snapshot keeps the tier it
// was built at, and the built-in base is small.
export const promigenceSizes: InstanceSizeResolver<PromigenceMetadataConfig> = (config, profile, options) => {
  const o = (options ?? {}) as CreateInstanceOptions & { tier?: unknown };
  if (o.tier !== undefined) throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the Promigence tier option');
  const entry = PROMIGENCE_SIZE_TIERS[profile.sizeClass];
  if (!entry) {
    return {
      status: 'unsupported',
      reason: `Promigence has no ${profile.sizeClass} tier (${profile.vcpus} vCPU / ${profile.memoryMiB} MiB): ` +
        'its only 1-vCPU tier is xsmall (1 vCPU, 1 GiB), which is xs.',
    };
  }
  const resolved = entry.shape;
  if (o.image !== undefined) {
    return { status: 'supported', nativeOptions: { tier: entry.tier }, resolved };
  }
  const snapshot = o.templateId ?? o.snapshotId ?? config.snapshot;
  if (snapshot !== undefined) {
    return {
      status: 'unsupported',
      reason: `A Promigence snapshot (${show(snapshot)}) keeps the tier it was built at, which is not known here. ` +
        `Pass image to build at tier ${entry.tier}, or create from the snapshot without sizeClass.`,
    };
  }
  if (config.tier !== undefined) {
    return {
      status: 'unsupported',
      reason: `The configured Promigence tier (${show(config.tier)}) applies only to image builds, and a snapshot keeps its own tier. ` +
        `Pass image to build at tier ${entry.tier}, or remove tier from the config.`,
    };
  }
  const sizeSnapshot = sizeSnapshotOf(config, profile.sizeClass);
  if (sizeSnapshot !== undefined) {
    return { status: 'supported', nativeOptions: { snapshotId: sizeSnapshot }, resolved };
  }
  if (entry.tier === BASE_TIER) {
    return { status: 'supported', nativeOptions: {} as Record<string, string>, resolved };
  }
  return {
    status: 'requires-build',
    reason: `The built-in Promigence base snapshot is small (2 vCPU, 4 GiB). Pass image to build at tier ${entry.tier}, ` +
      `or build a snapshot with promigence snapshot create --tier ${entry.tier} and name it in sizeSnapshots.`,
  };
};

/** Longest session on Promigence's best plan (Dedicated): "Sessions that run up to 24 hours" (https://www.promigence.ai/pricing). */
export const PROMIGENCE_MAX_LIFETIME_MS = 86_400_000;

/**
 * A sandbox's timeout is a total of running time; paused time does not count (@promigence/sdk
 * 0.1.0-beta.27, client.d.ts `SandboxRecord.timeout_ms`). The cap is the account's session limit
 * (`me().limits.max_session_s`, "The longest a sandbox may live, extensions included"): "A new
 * account runs 20 sandboxes at once, each for up to an hour (15 minutes unless `--timeout` asks for
 * more)" (https://www.promigence.ai/docs/limits); Dedicated "Sessions that run up to 24 hours"
 * (https://www.promigence.ai/pricing). Without `lifetimePlan`, maxMs is the hour every
 * account gets. Idle pause is opt-in ("Auto-pause on idle is opt-in", pricing FAQ), and the default
 * spend cap is the run's quote, priced "as if every sandbox ran for its whole timeout" (pricing FAQ;
 * client.d.ts `default_spend_cap`: "`0` names none (the run is capped at its quote)"). Default when
 * none is asked for: an account setting (default_timeout_s, 15 minutes unless changed), so not
 * declared as `defaultMs`.
 */
export const promigenceLifetime = {
  maxMs: 3_600_000,
  maxMsByPlan: { 'pay-as-you-go': 3_600_000, dedicated: PROMIGENCE_MAX_LIFETIME_MS },
} as const;

/** A Promigence plan named in `lifetimePlan`. */
export type PromigenceLifetimePlan = keyof typeof promigenceLifetime.maxMsByPlan;

/** {@link promigenceLifetime} for a config: the stated `lifetimePlan`'s maximum when one is set. */
export function promigenceLifetimeFor(config: { lifetimePlan?: PromigenceLifetimePlan } = {}) {
  return lifetimeForPlan(PROVIDER, promigenceLifetime, config.lifetimePlan);
}

/**
 * One foreground command: `Sandbox.commands.run` (@promigence/sdk 0.1.0-beta.27, sandbox.js) sends
 * its bound as `timeout_ms`: the caller's `timeout`, else the config's `timeout`, else the timeout
 * the sandbox was created with, else 15 minutes (client.js `exec`, `?? 15 * 60_000`). Untimed, the
 * command therefore stops at a bound that depends on how the sandbox was created, so no single
 * `defaultMs` holds. With a timeout the SDK widens Node's fetch timeouts to it (dispatcher.js
 * `longRequestDispatcher`), so no HTTP limit caps it, and Promigence documents no exec maximum of
 * its own; a command ends with its sandbox, whose lifetime is declared above. So: unknown.
 */
export const promigenceCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const promigencePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * The whole sandbox, memory included: a restored sandbox has the files and running processes
 * the source had. Only background execs are ended to take it.
 */
export const promigenceSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`): the API
 * builds a sandbox snapshot from the ref on first use and reuses it after.
 */
export const promigenceOciImages = true;

/**
 * The provider's declarations for a config, matching `promigence(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without the SDK.
 */
export function promigenceMetadata(config: PromigenceMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly ociImages?: true };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config, promigenceSizes),
    regions: createRegionManager(config, promigenceRegions),
    sandbox: { lifetime: { ...promigenceLifetimeFor(config), extendable: true }, pause: promigencePauseCapabilities, commandLimit: promigenceCommandLimit, ociImages: promigenceOciImages },
    snapshot: { capabilities: promigenceSnapshotCapabilities },
  };
}
