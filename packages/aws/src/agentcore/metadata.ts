/**
 * What AWS Bedrock AgentCore declares — sizes, regions, lifetime — without
 * `@aws-sdk/*`. `index.ts` passes these to `defineProvider`;
 * `agentcoreMetadata` is published as `@computesdk/aws/agentcore/metadata` for
 * callers that only need to price, size or route. Keep SDK imports out of this
 * file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, DeclaredCommandLimit, LifetimeCapabilities, RegionManager } from '@computesdk/provider';

/** Subset of `AgentCoreConfig` without `@aws-sdk/types` types. */
export interface AgentCoreMetadataConfig {
  /** AWS region (e.g. 'us-west-2'). Falls back to AWS_REGION / AWS_DEFAULT_REGION. */
  region?: string;
  /**
   * Code interpreter to use. Defaults to the managed `aws.codeinterpreter.v1`.
   * Pass a custom interpreter id/ARN to use one created via the control plane.
   */
  codeInterpreterIdentifier?: string;
  /** Named profile from your AWS config/credentials files. */
  profile?: string;
  /** Explicit credentials. If omitted, the default AWS credential chain is used. */
  credentials?: unknown;
  /** Session lifetime (absolute TTL, not idle) in seconds, default 900, max 28800 / 8h. Overridden by per-create `timeout`. */
  sessionTimeoutSeconds?: number;
}

/** AgentCore default session timeout (seconds). */
export const DEFAULT_SESSION_TIMEOUT_SECONDS = 900;
/** AgentCore maximum session timeout (seconds), per the StartCodeInterpreterSession API. */
export const MAX_SESSION_TIMEOUT_SECONDS = 28800; // 8 hours

// StartCodeInterpreterSession's sessionTimeoutSeconds ends the session
// regardless of activity: 900 s by default, 28,800 s (8 h) at most
// (@aws-sdk/client-bedrock-agentcore StartCodeInterpreterSessionRequest JSDoc,
// dist-types/models/models_0.d.ts; https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_StartCodeInterpreterSession.html).
// No API moves a running session's deadline and there is no pause/resume, so
// neither extendLifetime nor pause is implemented.
export const agentcoreLifetime = {
  defaultMs: DEFAULT_SESSION_TIMEOUT_SECONDS * 1000,
  maxMs: MAX_SESSION_TIMEOUT_SECONDS * 1000,
} as const;

// Code Interpreter invocation limits: "Request timeout | 15 mins | Maximum time for synchronous
// requests" (https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html).
// runCommand is one synchronous executeCommand invocation. The session's own lifetime may end it sooner.
export const agentcoreCommandLimit: DeclaredCommandLimit = { maxMs: 900_000 };

/**
 * The provider's declarations for a config, matching `agentcore(config)`:
 * `sizes`, `regions` and `sandbox.lifetime`, built the same way
 * `defineProvider` builds them, without `@aws-sdk/*`.
 */
export function agentcoreMetadata(config: AgentCoreMetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'agentcore',
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...agentcoreLifetime, extendable: false }, commandLimit: agentcoreCommandLimit },
  };
}
