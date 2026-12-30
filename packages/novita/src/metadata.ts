/**
 * What Novita declares — sizes, regions, lifetime — without `novita-sandbox`.
 * `index.ts` passes these to `defineProvider`; `novitaMetadata` is published as
 * `@computesdk/novita/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface NovitaConfig {
  /** Falls back to NOVITA_API_KEY. */
  apiKey?: string;
  /** Sandbox API domain, such as us-phx-1.sandbox.novita.ai. */
  domain?: string;
  /** Default sandbox lifetime in milliseconds (default: 300000). */
  timeout?: number;
  /** Template to boot per standard `sizeClass`; defaults to {@link NOVITA_SIZE_TEMPLATES}. Only those sizes are honored. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Your Novita tier, so the declared maximum lifetime is that tier's (default: the free tier's hour). */
  lifetimePlan?: 'free' | 'paid';
}

/**
 * Novita fixes CPU and memory when a template is built, so each standard size
 * boots its own account template (node:22, same names as E2B). Limits: whole
 * vCPUs up to 8, memory up to 8 GiB in 512 MiB steps at 0.5-4 GiB per vCPU,
 * 20 GB disk (https://novita.ai/docs/guides/sandbox-quota-limit). `xl` and up
 * need more than 8 GiB and are not offered.
 */
export const NOVITA_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'csdk-node22-1cpu-1gb',
  sm: 'csdk-node22-1cpu-2gb',
  md: 'csdk-node22-2cpu-4gb',
  lg: 'csdk-node22-4cpu-8gb',
});

/** Fixed runtime disk per sandbox (quota `diskMb: 20480`). */
const NOVITA_DISK_MIB = 20480;

export function sizeTemplateOf(config: NovitaConfig, sizeClass: InstanceSizeClass): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(NOVITA_SIZE_TEMPLATES, sizeClass)) return undefined;
  const name = config.sizeTemplates?.[sizeClass] ?? NOVITA_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() ? name : undefined;
}

export const novitaRegions: RegionResolver<NovitaConfig> = {
  support: config => {
    const domain = config.domain ?? (typeof process !== 'undefined' ? process.env.NOVITA_DOMAIN : undefined) ?? 'us-phx-1.sandbox.novita.ai';
    if (domain === 'us-phx-1.sandbox.novita.ai') {
      return { placement: 'per-account', regions: { 'us-west': ['us-phx-1'] } };
    }
    if (domain === 'sandbox.novita.ai') {
      return { placement: 'per-account', regions: { 'us-east': ['us-va-1'] } };
    }
    return { placement: 'per-account', regions: {} };
  },
  catalog: () => ({ placement: 'per-account', regions: { 'us-west': ['us-phx-1'], 'us-east': ['us-va-1'] } }),
};

export const novitaSizes: InstanceSizeResolver<NovitaConfig> = (config, profile, options) => {
  const conflict = (['cpuCount', 'memoryMB', 'build'] as const).find(key => (options as Record<string, unknown> | undefined)?.[key] !== undefined);
  if (conflict) throw new InstanceSizeError('conflict', `cannot combine sizeClass with native Novita ${conflict}`);
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
    return { status: 'unsupported', reason: 'A Novita template or snapshot fixes CPU and memory; drop templateId/snapshotId/sandboxId to boot the standard size template.' };
  }
  if (!Object.prototype.hasOwnProperty.call(NOVITA_SIZE_TEMPLATES, profile.sizeClass)) {
    return {
      status: 'unsupported',
      reason: `Novita sandboxes top out at 8 vCPU and 8 GiB memory on every listed tier; ${profile.sizeClass} needs ${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GiB.`,
    };
  }
  const templateId = sizeTemplateOf(config, profile.sizeClass);
  if (!templateId) return { status: 'unconfigured', reason: `sizeTemplates.${profile.sizeClass} is empty; set it to a Novita template built with ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.` };
  return {
    status: 'supported',
    nativeOptions: { templateId },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: NOVITA_DISK_MIB },
  };
};

/**
 * https://novita.ai/sandbox: "Free usage 5 concurrent sandboxes 1 hour max session length"; Pay-as-you-go
 * "24 hours max session length" ("Top up your balance ... to unlock paid tier ... automatically"). Without
 * `lifetimePlan`, maxMs is the free tier's hour. `timeoutMs` is "the maximum lifetime of
 * the sandbox. It counts down from creation regardless of activity" and "By default, a new sandbox stays
 * alive for 5 minutes" (https://docs.novita.ai/guides/sandbox-timeout-handle). The idle timeout is off
 * unless `metadata.idle_timeout` sets it ("omit the idle_timeout key ... No idle timeout — sandbox runs
 * until its maximum lifetime", https://docs.novita.ai/guides/sandbox-idle-timeout).
 */
export const novitaLifetime = { maxMs: 3_600_000, defaultMs: 300_000, maxMsByPlan: { free: 3_600_000, paid: 86_400_000 } } as const;

/** {@link novitaLifetime} for a config: the stated `lifetimePlan`'s maximum when one is set. */
export function novitaLifetimeFor(config: NovitaConfig = {}) {
  return lifetimeForPlan('novita', novitaLifetime, config.lifetimePlan);
}

/**
 * One foreground command: runCommand in index.ts starts it and follows its output over a connect-rpc
 * stream that sends keepalive pings, so no HTTP timeout caps it. Without a `timeout` the stream gives up
 * at 60 s (novita-sandbox 2.1.6 `Commands.defaultProcessConnectionTimeout = 6e4`) and runCommand kills
 * the command (exit 124). With one, the SDK's `timeoutMs` is the deadline ("Use '0' to disable"), and
 * Novita publishes no exec limit of its own; a command ends with its sandbox. So the limit is unknown.
 */
export const novitaCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 60_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const novitaPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * `sandbox.createSnapshot` captures the rootfs and memory, and
 * `create({ snapshotId })` boots it the way it boots a template. The source
 * keeps running.
 */
export const novitaSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `novita(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without the SDK.
 */
export function novitaMetadata(config: NovitaConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'novita',
    sizes: createInstanceSizeManager(config, novitaSizes),
    regions: createRegionManager(config, novitaRegions),
    sandbox: { lifetime: { ...novitaLifetimeFor(config), extendable: true }, pause: novitaPauseCapabilities, commandLimit: novitaCommandLimit },
    snapshot: { capabilities: novitaSnapshotCapabilities },
  };
}
