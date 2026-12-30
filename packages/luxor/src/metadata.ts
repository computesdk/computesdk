/**
 * What Luxor (formerly Tenki) declares — sizes and lifetime — without
 * `@luxorai/sandbox`. `index.ts` passes these to `defineProvider`;
 * `luxorMetadata` is published as `@computesdk/luxor/metadata` for callers that
 * only need to price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from "@computesdk/provider";
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  DeclaredCommandLimit,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from "@computesdk/provider";

export interface LuxorConfig {
  /** Luxor API key (lx_...; tk_... remains accepted). Falls back to LUXOR_API_KEY / LUXOR_AUTH_TOKEN, then LUXORAI_API_KEY / LUXORAI_AUTH_TOKEN, then TENKI_API_KEY / TENKI_AUTH_TOKEN. */
  apiKey?: string;
  /** API base URL. Falls back to LUXOR_API_ENDPOINT / LUXOR_API_URL, then LUXORAI_API_ENDPOINT / LUXORAI_API_URL, then TENKI_API_ENDPOINT / TENKI_API_URL, then the SDK default (https://api.luxor.ai). */
  baseUrl?: string;
  /** Workspace to create sandboxes in. Falls back to LUXOR_WORKSPACE_ID / LUXORAI_WORKSPACE_ID / TENKI_WORKSPACE_ID; workspace API keys infer it server-side. */
  workspaceId?: string;
  /** @deprecated Luxor no longer scopes sandboxes by project. */
  projectId?: string;
  /** Default runCommand timeout in milliseconds. */
  timeout?: number;
  /** Default sandbox resources applied at create() time. */
  cpuCores?: number;
  memoryMb?: number;
  diskSizeGb?: number;
  /**
   * Guest account that commands and file calls act as, such as "root".
   * Commands run with that account's uid, groups, HOME, USER and LOGNAME, and
   * file calls get exactly its permissions (any path it can reach, not only the
   * workdir). Unset or empty keeps the image's default user, whose file calls
   * are scoped to the workdir. Needs a Luxor host and guest that support running
   * as another user; older ones reject the call rather than ignore the option.
   */
  user?: string;
}

/** Session lifetime without maxDurationMs (@luxorai/sandbox README). */
export const DEFAULT_SESSION_LIFETIME_MS = 30 * 60_000;

/**
 * Luxor takes arbitrary per-create `cpuCores` (1-128) and even `memoryMb`
 * (128-524288), so every standard size maps to its exact profile. Starter
 * caps machines at 4 cores / 8 GB and Team at 16 / 64 GB; Enterprise lists
 * larger machines. The root disk mirrors the benchmarks platform's presets.
 */
const SIZE_DISK_GB: Partial<Record<string, number>> = { sm: 5, md: 10, lg: 20, xl: 40 };
/** luxor.ai/docs/sandbox/sessions: an unset `diskSizeGb` gets a 5 GiB root disk. */
const DEFAULT_DISK_GB = 5;

export const luxorSizes: InstanceSizeResolver<LuxorConfig> = (config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  for (const field of ["cpuCores", "memoryMb"]) {
    if (native?.[field] !== undefined) {
      throw new InstanceSizeError("conflict", `cannot combine sizeClass with ${field}`);
    }
  }
  if (options?.snapshotId) {
    return {
      status: "unknown",
      reason: "A Luxor snapshot restore resumes its source VM's memory; Luxor does not document restoring it at a different CPU/RAM size.",
    };
  }
  const { vcpus, memoryMiB } = profile;
  const callerDisk = native?.diskSizeGb;
  if (callerDisk !== undefined && (typeof callerDisk !== "number" || !Number.isSafeInteger(callerDisk) || callerDisk <= 0)) {
    throw new InstanceSizeError("invalid", "diskSizeGb must be a positive integer number of GiB");
  }
  const sizeDisk = SIZE_DISK_GB[profile.sizeClass];
  const disk = (callerDisk as number | undefined) ?? sizeDisk ?? config.diskSizeGb ?? DEFAULT_DISK_GB;
  return {
    status: "supported",
    nativeOptions: {
      cpuCores: vcpus,
      memoryMb: memoryMiB,
      ...(callerDisk === undefined && sizeDisk !== undefined ? { diskSizeGb: sizeDisk } : {}),
    },
    resolved: { vcpus, memoryMiB, diskMiB: disk * 1024 },
  };
};

// Unbounded (any create `timeout` is delivered): one create makes a non-sticky
// session with `maxDurationMs` = min(timeout, 24 h) and, for a longer timeout,
// extends it during create until its deadline is at least now + timeout
// (`extendSessionFromNow`), so the session runs at least `timeout` and is
// paused or ended at that deadline. With no timeout it gets Luxor's fixed
// 30-minute default (`defaultMs`). Luxor documents "Max duration at create or
// update | 24 hours", "Time added by one `extend` call | Up to 24 hours",
// "Total lifetime across repeated `extend`s | Not capped", and "The lifetime
// is fixed: running commands or keeping connections open does not extend it"
// (https://luxor.ai/docs/sandbox/sessions#session-lifetime), so no idle timer
// cuts it short; plans set concurrency limits, not session length
// (https://luxor.ai/docs/pricing). The adapter never creates sticky sessions.
export const LUXOR_MAX_INITIAL_LIFETIME_MS = 24 * 3_600_000;
export const luxorLifetime = { unbounded: true, defaultMs: DEFAULT_SESSION_LIFETIME_MS } as const;

// Unknown: `timeoutMs` is "omitted or `0` means unbounded. Enforced by the
// guest-agent, which caps it at its own maximum" (@luxorai/sandbox 1.12.2
// dist/esm/options.d.ts); that maximum is not stated.
export const luxorCommandLimit: DeclaredCommandLimit = { unknown: true };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const luxorPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Memory snapshots: the restore resumes running processes and keeps the
 * root filesystem, except /tmp, which Luxor empties on the source while
 * capturing. The source keeps running.
 */
export const luxorSnapshotCapabilities: SnapshotCapabilities = { scope: "rootfs", path: "/home/tenki", memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `luxor(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same
 * way `defineProvider` builds them, without the SDK.
 */
export function luxorMetadata(config: LuxorConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: "luxor",
    sizes: createInstanceSizeManager(config, luxorSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...luxorLifetime, extendable: true }, commandLimit: luxorCommandLimit, pause: luxorPauseCapabilities },
    snapshot: { capabilities: luxorSnapshotCapabilities },
  };
}
