/**
 * What GMI Cloud declares (lifetime, pause, command limit) without the HTTP client.
 * `index.ts` passes these to `defineProvider`; `gmiMetadata` is published as
 * `@computesdk/gmi/metadata` for callers that only need to route.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { DeclaredCommandLimit, DeclaredLifetime, InstanceSizeManager, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

export interface GmiConfig {
  /** GMI Cloud compute API key. Falls back to the GMI_SANDBOX_API_KEY environment variable. */
  apiKey?: string;
  /** Control-plane base URL. Falls back to GMI_SANDBOX_BASE_URL, then https://console.gmicloud.ai/api/v2. */
  baseUrl?: string;
  /**
   * Data center (IDC) new sandboxes are created in, e.g. `us-central-iowa16`. Falls back to GMI_SANDBOX_IDC_NAME;
   * without either, GMI uses the organization's default IDC.
   */
  idcName?: string;
  /** Template a sandbox launches from when `create` gets no `templateId` or `snapshotId`. Falls back to GMI_SANDBOX_TEMPLATE_ID. */
  templateId?: string;
  /** Sandbox lifetime in ms when `create` gets no `timeout`. Default 300000, GMI's own default. */
  timeout?: number;
  /** How long `create` and `resume` wait for the sandbox to be running (and `pause` for it to be paused), in ms. Default 300000. */
  readyTimeoutMs?: number;
  /** Injectable fetch, for tests. */
  fetch?: typeof fetch;
}

/**
 * `POST /sandboxes` takes `timeout` in seconds: "When omitted, 300 seconds is used ... At most 86400 (24 hours) in the
 * selected IDC; a larger value returns 400 `Parameter.Invalid`. The limit can differ by IDC."
 * (https://docs.gmicloud.ai/agentbox-api/sandbox/create-a-sandbox). A paused sandbox does not use up its lifetime.
 */
export const gmiLifetime = { maxMs: 86_400_000, defaultMs: 300_000 } as const satisfies DeclaredLifetime;

/**
 * One command: `parameters.execution_timeout_seconds` on `POST /executions` is "minimum: 1, maximum: 3600,
 * default: 300"; at the limit the command is ended as `timed_out`
 * (https://docs.gmicloud.ai/agentbox-api/sandbox-exec/execute-a-command-in-a-sandbox). The adapter polls the
 * execution, so no single HTTP request waits for the whole command.
 */
export const gmiCommandLimit: DeclaredCommandLimit = { maxMs: 3_600_000, defaultMs: 300_000 };

/**
 * "Pauses a running sandbox, preserving its ID, disk, memory, and process state. Resume continues the saved
 * processes without re-running the template startup command." (https://docs.gmicloud.ai/agentbox-api/sandbox/pause-a-sandbox)
 */
export const gmiPauseCapabilities: PauseCapabilities = { memory: true };

/** The provider's declarations for a config, matching `gmi(config)`, built without the HTTP client. */
export function gmiMetadata(config: GmiConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'gmi',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...gmiLifetime, extendable: true }, pause: gmiPauseCapabilities, commandLimit: gmiCommandLimit },
  };
}
