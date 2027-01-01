/**
 * What CodeSandbox declares — sizes — without `@codesandbox/sdk`.
 * `index.ts` passes these to `defineProvider`; `codesandboxMetadata` is
 * published as `@computesdk/codesandbox/metadata` for callers that only need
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
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface CodesandboxConfig {
  /** CodeSandbox API key - if not provided, will fallback to CSB_API_KEY environment variable */
  apiKey?: string;
  /** Template to use for new sandboxes */
  templateId?: string;
  /** Default runtime environment (e.g. 'node', 'python') */
  runtime?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Template id or `namespace@alias` per standard size, overriding CODESANDBOX_SIZE_TEMPLATES (2xl, 3xl). */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}

export type VmTierName = 'Pico' | 'Nano' | 'Micro' | 'Small' | 'Medium' | 'Large' | 'XLarge';

/**
 * Smallest CodeSandbox VM tier (SDK `VMTier`, docs sdk/pricing) in each standard size.
 * vCPU picks the class, so `xs` takes Pico (1 vCPU / 2 GiB, extra RAM) like `sm`, and
 * `3xl` takes Large (32 vCPU / 64 GiB); XLarge (64/128) is never needed.
 */
export const SIZE_TIERS: Readonly<Partial<Record<InstanceSizeClass, { tier: VmTierName; vcpus: number; memoryMiB: number }>>> = {
  xs: { tier: 'Pico', vcpus: 1, memoryMiB: 2048 },
  sm: { tier: 'Pico', vcpus: 1, memoryMiB: 2048 },
  md: { tier: 'Nano', vcpus: 2, memoryMiB: 4096 },
  lg: { tier: 'Micro', vcpus: 4, memoryMiB: 8192 },
  xl: { tier: 'Small', vcpus: 8, memoryMiB: 16384 },
  '2xl': { tier: 'Medium', vcpus: 16, memoryMiB: 32768 },
  '3xl': { tier: 'Large', vcpus: 32, memoryMiB: 65536 },
};

/** codesandbox.io/pricing: 20 GB of storage per VM on every plan and tier. */
const CODESANDBOX_DISK_MIB = Math.floor(20e9 / 2 ** 20);

/**
 * CodeSandbox applies `vmTier` above Small only to the core count unless the sandbox
 * forks a template built at that tier (docs sdk/specs), so 2xl and 3xl boot these
 * template aliases, built with `csb build <dir> --vm-tier <Tier> --alias <alias>`.
 */
export const CODESANDBOX_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  '2xl': 'csdk@csdk-node22-16cpu-32gb',
  '3xl': 'csdk@csdk-node22-32cpu-64gb',
});

export function sizeTemplateOf(config: CodesandboxConfig, sizeClass: InstanceSizeClass): string | undefined {
  if (!CODESANDBOX_SIZE_TEMPLATES[sizeClass]) return undefined;
  return config.sizeTemplates?.[sizeClass]?.trim() || CODESANDBOX_SIZE_TEMPLATES[sizeClass];
}

export const codesandboxSizes: InstanceSizeResolver<CodesandboxConfig> = (config, profile, options) => {
  if ((options as { vmTier?: unknown } | undefined)?.vmTier !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native CodeSandbox vmTier');
  }
  const size = SIZE_TIERS[profile.sizeClass];
  if (!size) {
    return { status: 'unsupported', reason: `CodeSandbox has no VM tier for ${profile.sizeClass}.` };
  }
  const resolved = { vcpus: size.vcpus, memoryMiB: size.memoryMiB, diskMiB: CODESANDBOX_DISK_MIB };
  const templateId = sizeTemplateOf(config, profile.sizeClass);
  if (templateId && (options?.templateId !== undefined || options?.snapshotId !== undefined)) {
    return {
      status: 'unsupported',
      reason: `CodeSandbox gives ${size.tier} its memory only on a template built at that tier; drop templateId/snapshotId to boot the ${profile.sizeClass} size template.`,
    };
  }
  return {
    status: 'supported',
    nativeOptions: { ...(templateId ? { templateId } : {}), vmTier: { name: size.tier } },
    resolved,
  };
};

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const codesandboxPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * Unknown: CodeSandbox documents no hard maximum lifetime for a VM, and no
 * statement that it runs until deleted. (Idle hibernation, `hibernationTimeoutSeconds`,
 * up to 86400 s, is an idle timer, not a lifetime cap.)
 */
export const codesandboxLifetime = { unknown: true } as const;

/**
 * Unknown: `runCommand` starts the command with `commands.runBackground` and waits on
 * `waitUntilComplete()` (no SDK timeout, @codesandbox/sdk dist/esm/index.js:7124) or its
 * result file; only the caller's `timeout` (via `timeout(1)`) stops it. CodeSandbox documents
 * no per-command limit, and no statement that commands run unbounded.
 */
export const codesandboxCommandLimit: DeclaredCommandLimit = { unknown: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Forks keep the whole VM, memory and /tmp included; the source keeps
 * running, and each restore is an independent fork of the snapshot.
 */
export const codesandboxSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true, readiness: 'immediate' };

/**
 * The provider's declarations for a config, matching `codesandbox(config)`:
 * `sizes`, `regions`, `sandbox.lifetime`, `sandbox.pause` and `sandbox.commandLimit`, built the same way
 * `defineProvider` builds them, without the SDK.
 */
export function codesandboxMetadata(config: CodesandboxConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'codesandbox',
    sizes: createInstanceSizeManager(config, codesandboxSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...codesandboxLifetime, extendable: false }, pause: codesandboxPauseCapabilities, commandLimit: codesandboxCommandLimit },
    snapshot: { capabilities: codesandboxSnapshotCapabilities },
  };
}
