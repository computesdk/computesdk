/**
 * What Offstage declares (operating system, sizes, lifetime, command limit,
 * snapshots) without the HTTP/2 transport, which opens connections when it is imported.
 * `index.ts` passes these to `defineProvider`; `offstageMetadata` is published
 * as `@computesdk/offstage/metadata` for callers that only need to price, size
 * or route. Keep runtime imports out of this file.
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
  SnapshotCapabilities,
} from '@computesdk/provider';

import { SANDBOX_LIFETIME_MS } from './lazy-handles';

export type OffstageSession = 'headless' | 'gui';

export interface OffstageConfig {
  /** Offstage API key (`sk_offstage_...`) - if not provided, falls back to the OFFSTAGE_API_KEY environment variable */
  apiKey?: string;
  /** Base URL of the Offstage API - falls back to OFFSTAGE_API_URL, then https://api.offstage.cloud */
  baseUrl?: string;
  /** `headless` (default) runs commands with no desktop; `gui` gives the sandbox a logged-in desktop session */
  session?: OffstageSession;
  /**
   * Defer fresh sandbox creation to first use. Restores always wait for readiness. `create()` then returns at
   * once without a request, and the first `runCommand()` creates the sandbox
   * and runs the command in one request; any other first call creates the
   * sandbox before doing its own work. Errors from the create surface on that
   * first call. `sandboxId` is then a placeholder that only this process
   * knows; read the real id from `getInfo().id`. Off by default; falls back to
   * the OFFSTAGE_LAZY_CREATE environment variable (`1` or `true`).
   */
  lazyCreate?: boolean;
}

/**
 * One foreground command: Offstage's command `timeoutMs` is "10 min by default, 30 min at most"
 * (https://api.offstage.cloud/llms.txt, "Run a command"). runForeground() long-polls the result
 * (`?wait=50`), so no HTTP timeout is reached first.
 */
export const OFFSTAGE_COMMAND_LIMIT: DeclaredCommandLimit = { maxMs: 1_800_000, defaultMs: 600_000 };

export const FIXED_SHAPE_REASON =
  'Offstage sandboxes have one fixed shape (a macOS user account on an Apple silicon Mac) and POST /v1/sandboxes takes no CPU, memory or disk fields, so no standard size can be selected.';

export const offstageSizes: InstanceSizeResolver<OffstageConfig> = () => ({ status: 'unsupported', reason: FIXED_SHAPE_REASON });

/** Every sandbox is a macOS user account on an Apple silicon Mac; there is nothing to select. */
export const offstageOs: InstanceOsResolver<OffstageConfig> = { supported: () => ['macos'] };

/**
 * `timeoutMs` is "How long it may live ... 24 h at most" (https://api.offstage.cloud/llms.txt,
 * "Create a sandbox"); the API has no call to lengthen a sandbox's life.
 */
export const offstageLifetime = { maxMs: SANDBOX_LIFETIME_MS } as const;

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new sandbox from one. A snapshot saves the supported files under the
 * sandbox's working directory (`.`), not processes or memory; the source keeps
 * running, and a capture is ready once `snapshot.waitUntilReady` sees a local or
 * durable copy.
 */
export const offstageSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'volume', path: '.', memory: false, destroysSource: false,
  source: 'kept', fork: true, readiness: 'eventual',
};

export function offstageMetadata(config: OffstageConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly os: InstanceOsManager;
  readonly sandbox: { readonly lifetime: LifetimeCapabilities; readonly commandLimit: DeclaredCommandLimit };
  readonly snapshot: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'offstage',
    sizes: createInstanceSizeManager(config, offstageSizes),
    regions: createRegionManager(config),
    os: createOsManager(config, offstageOs),
    sandbox: { lifetime: { ...offstageLifetime, extendable: false }, commandLimit: OFFSTAGE_COMMAND_LIMIT },
    snapshot: { capabilities: offstageSnapshotCapabilities },
  };
}
