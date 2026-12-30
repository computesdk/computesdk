/**
 * What Nodus declares — sizes, regions, lifetime, pause, and command limit — without `e2b`.
 * `index.ts` passes these to `defineProvider`; `nodusMetadata` is published as
 * `@computesdk/nodus/metadata` for callers that only need to price, size, or route.
 * Keep SDK imports out of this file.
 */

import {
  createInstanceSizeManager,
  createRegionManager,
  InstanceSizeError,
} from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  DockerCapabilities,
  SnapshotCapabilities,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

/** The domain used when none is configured. */
export const NODUS_DOMAIN = 'nodus-compute.ai';

/** Lifetime when neither the create nor the config sets `timeout` (the e2b SDK default). */
export const NODUS_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * Longest run: 24 hours from each start, for every account (https://nodus-compute.ai/docs/#limits). The edge clamps
 * a longer `timeoutMs` to what is left rather than rejecting it. Pause/resume starts a new run, as on E2B.
 */
export const NODUS_MAX_LIFETIME_MS = 86_400_000;

export const nodusLifetime = {
  maxMs: NODUS_MAX_LIFETIME_MS,
  defaultMs: NODUS_DEFAULT_TIMEOUT_MS,
} as const;

/**
 * One foreground command: `runE2BCommand` (./process.ts) starts it with `timeoutMs: 0`, which turns
 * off the e2b SDK's 60 s default (e2b 2.64.0), and streams its output from envd, so no HTTP timeout
 * caps it; a `timeout` is enforced by the adapter alone. Nodus publishes no command limit
 * (https://nodus-compute.ai/docs#limits lists only the run length, declared as the lifetime). So the command limit is unknown.
 */
export const nodusCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`): memory (Nodus reports pauseMode `full`). */
export const nodusPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`). Verified live on 2026-12-30: after
 * `createSnapshot()`, two sandboxes booted with `create({ snapshotId })` both had the root filesystem and /tmp,
 * and a background process kept running and counting; the source kept running; a file written in one copy did
 * not appear in the other.
 */
export const nodusSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true, readiness: 'immediate',
};

/**
 * Overlapping `runCommand` calls run side by side (`provider.sandbox.concurrentCommands`): each is its own envd
 * process. Verified live: two `sleep 5` commands issued together finished in 5.1 s.
 */
export const nodusConcurrentCommands = true as const;

/**
 * A running Docker daemon (`provider.sandbox.docker`): the public `base` template starts dockerd, and `docker run`
 * works for the default user with nothing to install. Verified live: `docker info` reported 29.1.3, and
 * `docker run hello-world` pulled and ran.
 */
export const nodusDocker: DockerCapabilities = { createOptions: {} };

export interface NodusConfig {
  /** Nodus API key (`nd_` + 64 hex, from the console). If not provided, falls back to NODUS_API_KEY. */
  apiKey?: string;
  /** Nodus domain. If not provided, falls back to NODUS_DOMAIN, then `nodus-compute.ai`. */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000; at most 24 h). */
  timeout?: number;
  /** Template to boot per standard `sizeClass`; defaults to {@link NODUS_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}

/**
 * Nodus fixes CPU and memory when a template is built. One standard size is
 * offered today: `md` boots the public `base` template. Override any tier with
 * `config.sizeTemplates`.
 */
export const NODUS_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  // The Nodus workspace template: 4 vCPU, 8 GiB, Ubuntu with Docker, Node, Python, Go and Rust.
  md: 'base',
});

export function sizeTemplateOf(config: NodusConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? NODUS_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

export const nodusSizes: InstanceSizeResolver<NodusConfig> = (config, profile, options) => {
  if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpuCount/memoryMB');
  }
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'A Nodus template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.',
    };
  }
  const templateId = sizeTemplateOf(config, profile.sizeClass);
  if (!templateId) {
    return {
      status: 'unknown',
      reason: 'No Nodus size template is set up for this standard shape.',
    };
  }
  return { status: 'supported', nativeOptions: { templateId } };
};

/**
 * The provider's declarations for a config, matching `nodus(config)`:
 * `sizes`, `regions`, `sandbox.lifetime`, `sandbox.pause`, and `sandbox.commandLimit`,
 * built the same way `defineProvider` builds them, without the `e2b` SDK.
 */
export function nodusMetadata(config: NodusConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly pause?: PauseCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
    readonly concurrentCommands?: true;
    readonly docker?: DockerCapabilities;
  };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'nodus',
    sizes: createInstanceSizeManager(config, nodusSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...nodusLifetime, extendable: true },
      pause: nodusPauseCapabilities,
      commandLimit: nodusCommandLimit,
      concurrentCommands: nodusConcurrentCommands,
      docker: nodusDocker,
    },
    snapshot: { capabilities: nodusSnapshotCapabilities },
  };
}
