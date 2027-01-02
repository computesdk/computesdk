/**
 * `@computesdk/platform` — the hosted ComputeSDK platform provider, plus the
 * platform HTTP client shared with `@computesdk/cli`.
 */

export { platform, settleDryRunResponse } from './provider.js';
export type {
  PlatformConfig,
  PlatformByokMode,
  PlatformCreateOptions,
  PlatformRouterOptions,
  PlatformSize,
  PlatformSizeMatch,
  PlatformStrategy,
} from './provider.js';

export {
  DEFAULT_BASE_URL,
  MARKET_CODES,
  PlatformApiError,
  PlatformClient,
  PlatformClientError,
  codeForStatus,
  errorDetails,
  isSecurePlatformTransport,
  isTrustedPlatformHost,
  readSseEvents,
  readSseNamedEvents,
  resolvePlatformAuth,
  toErrorEnvelope,
} from './client.js';
export type {
  PlatformApiErrorCode,
  PlatformAuth,
  PlatformClientOptions,
  PlatformClientErrorCode,
  PlatformErrorEnvelope,
  RequestOpts,
  StoredPlatformAuth,
  StoredPlatformAuthResolver,
} from './client.js';

export { parseServerTiming } from './timing.js';
export type { GatewayAddedCall, GatewayProviderOp, GatewayTiming, GatewayTimingEvent, GatewayTimingParts } from './timing.js';

// Sandbox wire types. `CommandResult`/`FileEntry` are the platform wire
// shapes (commandId, modified as ISO string) — distinct from the SDK
// interface types of the same names in `computesdk`.
export type {
  CommandResult as PlatformCommandResult,
  FileEntry as PlatformFileEntry,
  PathView,
  SandboxConnectionCatalog,
  SandboxConnectionEntry,
  SandboxConnectionInput,
  SandboxCost,
  SandboxDetail,
  SandboxTemplate,
  SandboxProcess,
  SandboxProcessStatus,
  SandboxSnapshot,
  SandboxSummary,
  SandboxGroupOptions,
  SandboxGroupView,
  SandboxPlan,
  SandboxPlanRate,
  SandboxPlanResponse,
  SandboxPlanWalkEntry,
} from './types.js';
