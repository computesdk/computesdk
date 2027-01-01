/**
 * What Superserve declares — sizes and regions — without `@superserve/sdk`.
 * `index.ts` passes these to `defineProvider`; `superserveMetadata` is
 * published as `@computesdk/superserve/metadata` for callers that only need
 * to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface SuperserveConfig {
  /** Superserve API key. Falls back to `SUPERSERVE_API_KEY` env var. */
  apiKey?: string;
  /** API base URL. Falls back to `SUPERSERVE_BASE_URL` env var, then the `@superserve/sdk` default. */
  baseUrl?: string;
  /**
   * Ignored. Superserve sandboxes have no runtime cap (lifetime is unbounded;
   * the platform enforces a timeout by calling `destroy()`). In ComputeSDK a
   * timeout ends (deletes) a sandbox, and Superserve has no delete-at-time timer: its `timeoutSeconds` and
   * `idleTimeoutSeconds` pause the sandbox, and `autoDeleteSeconds` arms on
   * every pause, user-initiated ones included. Enforce lifetime by calling
   * `destroy()`; pass Superserve's own pause timers as create options.
   */
  timeout?: number;
  /** Template to boot per standard `sizeClass`; defaults to {@link SUPERSERVE_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}

/**
 * Superserve fixes vCPU, memory and disk when a template is built, so each
 * standard size boots its own template. `superserve/base` (2 vCPU / 4 GiB /
 * 8 GiB disk) is built in to every team; the others are team templates
 * built by `scripts/provider-setup.mjs superserve`. The largest listed plan
 * (Pro) caps a sandbox at 16 vCPU / 64 GiB, so `3xl` has no default.
 */
export const SUPERSERVE_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'csdk-node22-1cpu-1gb',
  sm: 'csdk-node22-1cpu-2gb',
  md: 'superserve/base',
  lg: 'csdk-node22-4cpu-8gb',
  xl: 'csdk-node22-8cpu-16gb',
  '2xl': 'csdk-node22-16cpu-32gb',
});

/** Disk the built-in templates fix; team templates take theirs from the build. */
const BUILT_IN_TEMPLATE_DISK_MIB: Readonly<Record<string, number>> = Object.freeze({ 'superserve/base': 8192 });

/** Native selectors that pick or size the VM; `Sandbox.create` drops the sizing ones silently. */
const SOURCE_OPTIONS = ['templateId', 'snapshotId', 'sandboxId', 'fromTemplate', 'fromSnapshot'] as const;
const NATIVE_SIZE_OPTIONS = ['vcpu', 'vcpuCount', 'memoryMib', 'memoryMaxMib', 'diskMib'] as const;

export function sizeTemplateOf(config: SuperserveConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? SUPERSERVE_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() ? name : undefined;
}

export function resolveBaseUrl(config: SuperserveConfig): string | undefined {
  // Returns undefined when unset on purpose: the SDK then applies its own
  // resolution (SUPERSERVE_BASE_URL env var, then its default endpoint), so
  // we don't duplicate that default and risk it drifting.
  return config.baseUrl || process.env.SUPERSERVE_BASE_URL || undefined;
}

export const superserveRegions: RegionResolver<SuperserveConfig> = {
  support: config => {
    const key = config.apiKey || process.env.SUPERSERVE_API_KEY;
    const endpoint = resolveBaseUrl(config)?.replace(/\/+$/, '');
    if (endpoint && endpoint !== 'https://api.superserve.ai' && endpoint !== 'https://api-usw.superserve.ai') {
      return { placement: 'per-account', regions: {} };
    }
    if (endpoint === 'https://api-usw.superserve.ai' || (!endpoint && key?.startsWith('ss_live_usw_'))) {
      return { placement: 'per-account', regions: { 'us-west': ['usw'] } };
    }
    return { placement: 'per-account', regions: { 'us-east': ['use'] } };
  },
  catalog: () => ({ placement: 'per-account', regions: { 'us-east': ['use'], 'us-west': ['usw'] } }),
};

export const superserveSizes: InstanceSizeResolver<SuperserveConfig> = (config, profile, options) => {
  const opts = options as Record<string, unknown> | undefined;
  const nativeSize = NATIVE_SIZE_OPTIONS.find(key => opts?.[key] !== undefined);
  if (nativeSize) {
    throw new InstanceSizeError('conflict', `cannot combine sizeClass with native Superserve ${nativeSize}; Superserve sizes sandboxes by template`);
  }
  const source = SOURCE_OPTIONS.find(key => opts?.[key] !== undefined);
  if (source) {
    return { status: 'unsupported', reason: `A Superserve template or snapshot fixes CPU and memory; drop ${source} to boot the standard size template.` };
  }
  const templateId = sizeTemplateOf(config, profile.sizeClass);
  if (!templateId) {
    return {
      status: 'unsupported',
      reason: `Superserve lists at most 16 vCPU / 64 GiB per sandbox (Pro plan); ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GiB. Set sizeTemplates.${profile.sizeClass} to a custom-size template to use it.`,
    };
  }
  const diskMiB = BUILT_IN_TEMPLATE_DISK_MIB[templateId];
  return {
    status: 'supported',
    nativeOptions: { templateId },
    ...(diskMiB === undefined ? {} : { resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB } }),
  };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const superservePauseCapabilities: PauseCapabilities = { memory: true };

// No runtime cap: every plan lists "Unlimited runtime" (https://superserve.ai/pricing).
// `timeoutSeconds` is an auto-pause timer on active time, and
// "Leave it unset (the default) to disable auto-pause; the sandbox stays active
// until you pause or kill it" (https://docs.superserve.ai/sandbox/lifecycle.md#auto-pause).
// `idleTimeoutSeconds` (idle pause) is also off when omitted
// (https://docs.superserve.ai/sandbox/create.md). The adapter sets none of these
// timers, so a sandbox runs until deleted; the platform enforces `timeout` by
// calling destroy(). A caller who passes `timeoutSeconds`/`idleTimeoutSeconds`
// natively opts into Superserve pausing the sandbox when they fire.
export const superserveLifetime = { unbounded: true } as const;

// Without callbacks `commands.run` is one buffered POST /exec (@superserve/sdk
// 0.13.0 dist/index.js `_runSync`), so Node fetch's 300 s ends it whatever
// `timeoutMs` says; untimed, the SDK's request default `DEFAULT_TIMEOUT_MS` (30 s)
// applies. With callbacks it streams (`_runStreaming`, 300 s when untimed).
export const superserveCommandLimit: DeclaredCommandLimit = { maxMs: 300_000, defaultMs: 30_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Snapshots hold memory and disk: restores keep the whole filesystem,
 * tmpfs /tmp included, and running processes. The source keeps running.
 */
export const superserveSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `superserve(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function superserveMetadata(config: SuperserveConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'superserve',
    sizes: createInstanceSizeManager(config, superserveSizes),
    regions: createRegionManager(config, superserveRegions),
    sandbox: { lifetime: { ...superserveLifetime, extendable: false }, commandLimit: superserveCommandLimit, pause: superservePauseCapabilities },
    snapshot: { capabilities: superserveSnapshotCapabilities },
  };
}
