/**
 * What MacSwarm declares (operating system, sizes, lifetime, command limit)
 * without the HTTP client. `index.ts` passes these to `defineProvider`;
 * `macswarmMetadata` is published as `@computesdk/macswarm/metadata` for
 * callers that only need to price, size or route. Keep runtime imports out
 * of this file.
 */

import { createInstanceSizeManager, createOsManager, createRegionManager } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceOsManager,
  InstanceOsResolver,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface MacswarmConfig {
  /** MacSwarm API key (`msk_live_...`) - if not provided, falls back to the MACSWARM_API_KEY environment variable */
  apiKey?: string;
  /** Base URL of the MacSwarm API - falls back to MACSWARM_API_URL, then https://api.macswarm.com */
  baseUrl?: string;
  /**
   * Default sandbox lifetime in seconds when `create()` receives no `timeout`.
   * MacSwarm accepts 60–28800 seconds (https://api.macswarm.com/v1/sandboxes).
   * Default 900 (15 minutes).
   */
  timeout?: number;
  /** How long `create()` waits for a `starting` sandbox to become `running`, in ms. Default 180000. */
  readyTimeoutMs?: number;
  /** Interval between readiness polls of `GET /v1/sandboxes/{id}`, in ms. Default 1000. */
  pollIntervalMs?: number;
  /** When true, ask MacSwarm for an isolated sandbox. */
  isolated?: boolean;
  /** Custom fetch implementation, for example for tests. */
  fetch?: typeof fetch;
}

/** Shortest lifetime `POST /v1/sandboxes` accepts, in seconds. */
export const MIN_LIFETIME_SECONDS = 60;
/** Longest lifetime `POST /v1/sandboxes` accepts, in seconds: 8 hours. */
export const MAX_LIFETIME_SECONDS = 28_800;
/** Lifetime MacSwarm applies when a create names none, in seconds: 15 minutes. */
export const DEFAULT_LIFETIME_SECONDS = 900;

/** Longest `timeout` `POST /v1/sandboxes/{id}/exec` accepts, in seconds. */
export const MAX_COMMAND_TIMEOUT_SECONDS = 3_600;
/** Command timeout MacSwarm applies when exec names none, in seconds. */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
/** Longest command string exec accepts. */
export const MAX_COMMAND_CHARS = 32_768;

/**
 * `timeout` is seconds from creation, 60 at least and 28,800 (8 hours) at most,
 * 900 by default, and cannot be extended (https://api.macswarm.com/v1/sandboxes).
 */
export const macswarmLifetime = {
  defaultMs: DEFAULT_LIFETIME_SECONDS * 1000,
  maxMs: MAX_LIFETIME_SECONDS * 1000,
} as const;

/**
 * One foreground command: exec `timeout` is 1–3,600 seconds, 120 seconds by
 * default (https://api.macswarm.com/v1/sandboxes). The adapter waits on that
 * one HTTP response for the whole command.
 */
export const MACSWARM_COMMAND_LIMIT: DeclaredCommandLimit = {
  maxMs: MAX_COMMAND_TIMEOUT_SECONDS * 1000,
  defaultMs: DEFAULT_COMMAND_TIMEOUT_SECONDS * 1000,
};

export const FIXED_SHAPE_REASON =
  'MacSwarm sandboxes have one fixed shape (a macOS sandbox on Apple silicon) and POST /v1/sandboxes takes no CPU, memory or disk fields, so no standard size can be selected.';

export const macswarmSizes: InstanceSizeResolver<MacswarmConfig> = () => ({ status: 'unsupported', reason: FIXED_SHAPE_REASON });

/** Every sandbox is macOS on Apple silicon; there is nothing to select. */
export const macswarmOs: InstanceOsResolver<MacswarmConfig> = { supported: () => ['macos'] };

export function macswarmMetadata(config: MacswarmConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly os: InstanceOsManager;
  readonly sandbox: { readonly lifetime: LifetimeCapabilities; readonly commandLimit: DeclaredCommandLimit };
} {
  return {
    name: 'macswarm',
    sizes: createInstanceSizeManager(config, macswarmSizes),
    regions: createRegionManager(config),
    os: createOsManager(config, macswarmOs),
    sandbox: { lifetime: { ...macswarmLifetime, extendable: false }, commandLimit: MACSWARM_COMMAND_LIMIT },
  };
}
