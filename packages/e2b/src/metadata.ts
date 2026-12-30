/**
 * What E2B declares — sizes, regions, lifetime — without `e2b`.
 * `index.ts` passes these to `defineProvider`; `e2bMetadata` is published as
 * `@computesdk/e2b/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionClass,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface E2BConfig {
  /** E2B API key - if not provided, will fallback to E2B_API_KEY environment variable */
  apiKey?: string;
  /** Deployment domain used for both create and subsequent operations. */
  domain?: string;
  /** Explicit control-plane URL; takes precedence over the URL derived from domain. */
  apiUrl?: string;
  /**
   * Default sandbox lifetime in milliseconds (E2B `timeoutMs`) when a create
   * passes no `timeout`. Sent as given; E2B rejects one above the account's limit.
   */
  timeout?: number;
  /** Known account plan for documented public limits. */
  lifetimePlan?: 'hobby' | 'pro';
  /** Verified account limit for Enterprise or a custom deployment, in ms. */
  maxLifetimeMs?: number;
  /** Team template to boot per standard `sizeClass`; defaults to {@link E2B_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /**
   * Disk (MiB) every sandbox on this team gets, reported for every size. E2B sets
   * disk by plan, not by template CPU/RAM: 10 GiB free on Hobby, 20 GiB on Pro
   * and Enterprise (https://docs.e2b.dev/template/quickstart). Defaults to
   * {@link E2B_DEFAULT_DISK_MIB}, the Hobby amount every team gets at least.
   */
  diskMiB?: number;
}

/** Sandbox lifetime when neither the create options nor the config set `timeout`. */
export const E2B_DEFAULT_TIMEOUT_MS = 300_000;
/**
 * Longest an E2B sandbox can be kept alive: "Maximum time a sandbox can be kept alive is 24 hours
 * (86_400_000 milliseconds) for Pro users and 1 hour (3_600_000 milliseconds) for Hobby users"
 * (e2b SDK dist/index.d.ts, `SandboxOpts.timeoutMs` and `Sandbox.setTimeout`). This is the Pro limit.
 */
export const E2B_MAX_LIFETIME_MS = 86_400_000;
/** The Hobby limit (see E2B_MAX_LIFETIME_MS), the guarantee when the config doesn't name the plan. */
export const E2B_HOBBY_MAX_LIFETIME_MS = 3_600_000;

/** The disk every E2B team gets at least (Hobby's 10 GiB), declared when `diskMiB` isn't set. */
export const E2B_DEFAULT_DISK_MIB = 10240;

/** E2B deployments by E2B_DOMAIN. Only the default (us-west-1) is listed; other regions need E2B to enable them. */
const E2B_DOMAIN_REGIONS: Readonly<Record<string, { id: string; area: RegionClass }>> = {
  'e2b.app': { id: 'us-west-1', area: 'us-west' },
};

/**
 * E2B fixes CPU and memory when a template is built, so each standard size
 * boots its own team template. `scripts/provider-setup.mjs e2b` builds these
 * (node:22, same names as the other template-sized providers).
 */
export const E2B_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  sm: 'csdk-node22-1cpu-2gb',
  md: 'csdk-node22-2cpu-4gb',
  lg: 'csdk-node22-4cpu-8gb',
  xl: 'csdk-node22-8cpu-16gb',
});

export function sizeTemplateOf(config: E2BConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? E2B_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() ? name : undefined;
}

// Each E2B region is its own deployment with its own key, picked by the domain (E2B_DOMAIN or a native `domain`).
export const e2bRegions: RegionResolver<E2BConfig> = {
  support: (config, options) => {
    const native = options as { domain?: unknown; apiUrl?: unknown } | undefined;
    if (native?.apiUrl || config.apiUrl || (!config.domain && !native?.domain && process.env.E2B_API_URL)) {
      return { placement: 'unknown', regions: {}, reason: 'An E2B apiUrl override does not say which region it serves.' };
    }
    const domain = (typeof native?.domain === 'string' && native.domain) || config.domain || process.env.E2B_DOMAIN || 'e2b.app';
    const region = E2B_DOMAIN_REGIONS[domain];
    return region
      ? { placement: 'per-account', regions: { [region.area]: [region.id] } }
      : { placement: 'unknown', regions: {}, reason: `E2B domain ${domain} is not a known region.` };
  },
  catalog: () => {
    const regions: Partial<Record<RegionClass, string[]>> = {};
    for (const { id, area } of Object.values(E2B_DOMAIN_REGIONS)) {
      regions[area] = [...(regions[area] ?? []), id];
    }
    return { placement: 'per-account', regions };
  },
};

export const e2bSizes: InstanceSizeResolver<E2BConfig> = (config, profile, options) => {
  if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native E2B cpuCount/memoryMB');
  }
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
    return { status: 'unsupported', reason: 'An E2B template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.' };
  }
  const templateId = sizeTemplateOf(config, profile.sizeClass);
  if (!templateId) {
    return { status: 'unknown', reason: 'No E2B size template is set up for this standard shape.' };
  }
  const diskMiB = config.diskMiB ?? E2B_DEFAULT_DISK_MIB;
  if (!Number.isSafeInteger(diskMiB) || diskMiB <= 0) {
    throw new InstanceSizeError('invalid', `E2B diskMiB must be a positive whole number of MiB (got ${String(config.diskMiB)})`);
  }
  return {
    status: 'supported',
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB },
    nativeOptions: { templateId },
  };
};

/**
 * With no plan in the config, the guarantee is Hobby's hour and each plan's limit is
 * listed by plan. `timeoutMs` is the absolute lifetime on every create path (fresh,
 * template, snapshot).
 */
export const e2bLifetime = {
  defaultMs: E2B_DEFAULT_TIMEOUT_MS,
  maxMs: E2B_HOBBY_MAX_LIFETIME_MS,
  maxMsByPlan: { hobby: E2B_HOBBY_MAX_LIFETIME_MS, pro: E2B_MAX_LIFETIME_MS },
} as const;

/**
 * The lifetime for a config. A stated plan (`lifetimePlan`) or verified account limit
 * (`maxLifetimeMs`) is the guarantee itself, so no per-plan limits are listed then.
 * The config default is sent as given; E2B rejects one above the account's limit.
 */
export function e2bLifetimeFor(config: E2BConfig = {}): { defaultMs: number; maxMs: number; maxMsByPlan?: Readonly<Record<string, number>> } {
  const defaultMs = config.timeout ?? E2B_DEFAULT_TIMEOUT_MS;
  if (config.maxLifetimeMs !== undefined) {
    if (!Number.isSafeInteger(config.maxLifetimeMs) || config.maxLifetimeMs <= 0) {
      throw new Error('E2B maxLifetimeMs must be a positive integer');
    }
    return { defaultMs, maxMs: config.maxLifetimeMs };
  }
  const { maxMs, maxMsByPlan } = lifetimeForPlan('E2B', e2bLifetime, config.lifetimePlan);
  return maxMsByPlan ? { defaultMs, maxMs, maxMsByPlan } : { defaultMs, maxMs };
}

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const e2bPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * One foreground command streams over envd (`commands.run` in the background
 * with `timeoutMs: 0`, process.ts `launch`), which the e2b SDK documents as not
 * limiting the command connection time; the adapter enforces a caller `timeout`
 * itself and otherwise waits for the exit (process.ts `runE2BCommand`). E2B
 * states no exec time limit of its own beyond the sandbox lifetime declared
 * above, so the command limit is unknown.
 */
export const e2bCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A full memory + rootfs snapshot; the source is paused while it is taken, then keeps running.
 */
export const e2bSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `e2b(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function e2bMetadata(config: E2BConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'e2b',
    sizes: createInstanceSizeManager(config, e2bSizes),
    regions: createRegionManager(config, e2bRegions),
    sandbox: { lifetime: { ...e2bLifetimeFor(config), extendable: true }, pause: e2bPauseCapabilities, commandLimit: e2bCommandLimit },
    snapshot: { capabilities: e2bSnapshotCapabilities },
  };
}
