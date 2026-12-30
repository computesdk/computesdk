/**
 * Static provider declarations for Corevelos — standard sizes, lifetime, and
 * pause capabilities — without importing `corevelos`.
 *
 * `index.ts` passes these to `defineProvider`; `corevelosMetadata` is published
 * as `@computesdk/corevelos/metadata` for callers that only need to size,
 * price, or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider';

export interface CorevelosConfig {
  /**
   * Corevelos API key (`cv_...`).
   * Falls back to the `COREVELOS_API_KEY` environment variable.
   */
  apiKey?: string;
  /**
   * Corevelos control-plane API base URL (no trailing slash).
   * Falls back to `COREVELOS_API_URL`, then `https://api.corevelos.com`.
   */
  apiBaseUrl?: string;
  /**
   * Default template ID or alias for newly created sandboxes.
   * When omitted, the deployment default (e.g. `corevelos-base`) is used.
   */
  template?: string;
  /**
   * Default sandbox timeout in milliseconds.
   * Falls back to Corevelos's deployment default (10 minutes) when omitted.
   */
  timeout?: number;
  /**
   * Default port exposure for new sandboxes.
   * - `'restricted'` (default): ports are token-gated; `getUrl` mints a short-lived signed preview URL.
   * - `'public'`: ports are reachable via `https://{port}-{sandboxId}.{domain}` without a token.
   */
  exposure?: 'public' | 'restricted';
  /**
   * Pause instead of deleting when the sandbox timeout expires.
   * Omitted defers to the deployment default.
   */
  autoPause?: boolean;
  /**
   * Wake a paused sandbox automatically on incoming HTTP/SDK traffic.
   * Requires `autoPause: true`.
   */
  autoResume?: boolean;
  /** Default project ID when using a session token that spans multiple projects. */
  projectId?: string;
  /** Per-request HTTP timeout in milliseconds (default: 60000). */
  requestTimeoutMs?: number;
  /** Maximum transient 429/503 retries for safe/idempotent requests (default: 4). */
  maxRetries?: number;
  /** Custom HTTP fetch transport. */
  fetch?: typeof globalThis.fetch;
}

/** Default template alias on Corevelos whose hotplug baseline is 1 vCPU / 2048 MiB. */
export const DEFAULT_TEMPLATE = 'corevelos-base';

/** Baseline and ceiling limits matching Corevelos Cloud defaults (10 min default, 24 h max). */
export const DEFAULT_LIFETIME_MS = 10 * 60_000;
export const MAX_LIFETIME_MS = 24 * 60 * 60_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_TIMEOUT_MS = 600_000;

/** Largest standard size verified across standard Corevelos Cloud clusters (`lg`: 4 vCPU / 8 GiB). */
export const VERIFIED_MAX_VCPUS = 4;
/** Maximum hotplug size supported on larger Corevelos clusters / self-hosted hosts (`2xl`: 16 vCPU / 32 GiB). */
export const MAX_VCPUS = 16;
export const MAX_MEMORY_MIB = 32_768;

const VERIFIED_STANDARD_SHAPES: Record<string, { vcpus: number; memoryMiB: number }> = {
  xs: { vcpus: 1, memoryMiB: 2048 },
  sm: { vcpus: 1, memoryMiB: 2048 },
  md: { vcpus: 2, memoryMiB: 4096 },
  lg: { vcpus: 4, memoryMiB: 8192 },
};

/**
 * Pure local standard-size resolver for Corevelos MicroVMs.
 *
 * Standard `sizeClass` covers `xs`–`lg` (1/2 GiB through 4/8 GiB) on
 * `corevelos-base`. Larger clusters and self-hosted hosts can pass native
 * `cpu` (millicores) and `memory` (MiB) directly up to 16 vCPU / 32 GiB.
 */
export const corevelosSizes: InstanceSizeResolver<CorevelosConfig> = (config, profile, options) => {
  if (
    options?.cpu !== undefined ||
    options?.cpus !== undefined ||
    options?.vcpus !== undefined ||
    options?.memory !== undefined ||
    options?.memoryMiB !== undefined ||
    options?.memMiB !== undefined ||
    options?.memoryMb !== undefined
  ) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpu or memory options');
  }

  if (options?.snapshotId !== undefined) {
    return {
      status: 'unsupported',
      reason: 'Corevelos snapshots preserve the captured MicroVM size; omit sizeClass when restoring from snapshotId.',
    };
  }

  if (options?.templateId !== undefined && options.templateId !== DEFAULT_TEMPLATE) {
    return {
      status: 'unsupported',
      reason: 'Custom Corevelos templates declare their own hotplug ceilings; omit sizeClass and pass cpu/memory when specifying templateId.',
    };
  }

  if (options?.templateId === undefined && config.template !== undefined && config.template !== DEFAULT_TEMPLATE) {
    return {
      status: 'unknown',
      reason: `Custom default template "${config.template}" defines its own hotplug ceilings; omit sizeClass and pass cpu/memory directly.`,
    };
  }

  if (profile.vcpus > MAX_VCPUS) {
    return {
      status: 'unsupported',
      reason: `Corevelos standard MicroVMs scale up to ${MAX_VCPUS} vCPUs / ${MAX_MEMORY_MIB / 1024} GiB; ${profile.sizeClass} is not supported.`,
    };
  }

  const shape = VERIFIED_STANDARD_SHAPES[profile.sizeClass];
  if (!shape) {
    return {
      status: 'unknown',
      reason:
        `Corevelos standard sizeClass is verified up to ${VERIFIED_MAX_VCPUS} vCPUs / 8 GiB (lg). ` +
        `For ${profile.sizeClass} on larger clusters or self-hosted deployments, pass native cpu and memory options instead of sizeClass.`,
    };
  }

  return {
    status: 'supported',
    resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB },
    nativeOptions: {
      cpu: shape.vcpus * 1000,
      memory: shape.memoryMiB,
    },
  };
};

export const corevelosLifetime = {
  defaultMs: DEFAULT_LIFETIME_MS,
  maxMs: MAX_LIFETIME_MS,
} as const;

export const corevelosCommandLimit: DeclaredCommandLimit = {
  defaultMs: DEFAULT_COMMAND_TIMEOUT_MS,
  maxMs: MAX_COMMAND_TIMEOUT_MS,
};

/** Memory, running processes, and disk survive `pause`/`resume`. */
export const corevelosPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 */
export const corevelosSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: true,
  destroysSource: false,
  source: 'kept',
  fork: true,
  readiness: 'immediate',
};

/**
 * Static provider declarations matching `corevelos(config)` without loading `corevelos`.
 */
export function corevelosMetadata(config: CorevelosConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: {
    readonly lifetime?: LifetimeCapabilities;
    readonly pause?: PauseCapabilities;
    readonly commandLimit?: DeclaredCommandLimit;
  };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'corevelos',
    sizes: createInstanceSizeManager(config, corevelosSizes),
    regions: createRegionManager(config),
    sandbox: {
      lifetime: { ...corevelosLifetime, extendable: true },
      pause: corevelosPauseCapabilities,
      commandLimit: corevelosCommandLimit,
    },
    snapshot: { capabilities: corevelosSnapshotCapabilities },
  };
}
