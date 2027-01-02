/**
 * The hosted-platform provider: `defineProvider({ name: 'platform', … })`
 * over the platform's `/api/v1/sandboxes` routes, sharing auth resolution,
 * host trust, SSE parsing and error handling with `@computesdk/cli`'s
 * transport in `client.ts`.
 */
import { REGION_CLASSES, getRegionRequest } from '../regions';
import { INSTANCE_OS, getInstanceOs } from '../os';
import { canonicalInstanceSizeClass, INSTANCE_SIZE_NAMES, type InstanceSizeInput, type InstanceSizeName } from '../sizes';
import { randomUUID } from 'node:crypto';
import { defineProvider } from '../provider/index';
import { emitProcessDiff } from '../provider/factory';
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '../provider/index';
import {
  MARKET_CODES,
  PlatformApiError,
  PlatformClient,
  PlatformClientError,
  readSseNamedEvents,
  resolvePlatformAuth,
} from './client.js';
import { timingFromEvent, type GatewayTimingEvent } from './timing.js';
import type {
  CommandResult as PlatformCommandResult,
  PathView,
  SandboxConnectionInput,
  SandboxDetail,
  SandboxGroupOptions,
  SandboxGroupView,
  SandboxPlan,
  SandboxPlanResponse,
  SandboxProcess,
  SandboxProcessStatus,
  SandboxSummary,
} from './types.js';

/**
 * A platform size, either spelling in any case: `large` or its size class `lg`
 * (`INSTANCE_SIZE_NAMES`). The platform is sent the long name.
 */
export type PlatformSize = InstanceSizeInput;

/**
 * How strictly the platform matches a size. `minimum` (the platform default):
 * a size is a floor, so a provider may boot a bigger shape for it (4 vCPU /
 * 16 GB for `large`). `exact`: only providers whose box is exactly the size's
 * vCPU and memory (`large` = 4 vCPU / 8 GB); none fits is a `no_provider_fits`
 * error listing the nearest larger shapes. Linux only: the platform refuses
 * `exact` with `os: 'macos' | 'windows'` or a `gpuClass`.
 */
export type PlatformSizeMatch = 'minimum' | 'exact';
const SIZE_MATCHES: ReadonlySet<string> = new Set(['minimum', 'exact']);

/**
 * How the router orders managed accounts: `auto` (ComputeSDK's order, by
 * weekly composite score), `cheapest` (by price at the requested size), or
 * `custom` (the org's saved order).
 */
export type PlatformStrategy = 'auto' | 'cheapest' | 'custom';

/**
 * Whose account pays: `off` managed accounts only, `first` your own keys then
 * managed, `fallback` managed then your own keys, `only` your own keys only.
 * With `only: ['e2b']` this picks the account on that one provider.
 */
export type PlatformByokMode = 'off' | 'first' | 'fallback' | 'only';

/**
 * Per-create router overrides. The org's saved routing settings apply to
 * whatever is left out; an org with `lockOverrides` refuses them.
 */
export interface PlatformRouterOptions {
  strategy?: PlatformStrategy;
  byok?: PlatformByokMode;
  /** Narrow the router to these providers (names, no regions). */
  only?: string[];
  /** Never place on these providers. */
  ignore?: string[];
}

export interface PlatformConfig {
  /** An org API key or an OAuth access token; both are sent as Bearer. */
  apiKey?: string;
  /** baseUrl > COMPUTE_PLATFORM_URL > BENCHMARKS_PLATFORM_URL > the default host. */
  baseUrl?: string;
  /** Org slug, sent as X-Org-Slug (also COMPUTE_ORG); ignored for org API keys. */
  org?: string;
  /** Send credentials to a host outside computesdk.com/loopback. */
  allowUntrustedHost?: boolean;
  /** Applied to every create unless the call overrides it. */
  defaults?: {
    /**
     * Sent on every create that names no size, raw resources or `os: 'macos'`: a
     * default chosen for Linux never sizes an explicit Mac, which takes its own
     * `size` or boots each provider's smallest Mac. On an org whose Sandboxes OS rule
     * is macOS, a create that names no `os` carries this default onto the Mac, so set
     * it to a size Macs come in (`large` and up) or leave it unset there. Windows is
     * sized like Linux, so the default applies to it.
     */
    size?: PlatformSize;
    /** Sent on every create that doesn't set its own `sizeMatch`. */
    sizeMatch?: PlatformSizeMatch;
    maxPrice?: { usd: number; per: 'second' | 'minute' | 'hour' };
    orderType?: 'market' | 'limit';
    /** Walk exactly these entries, skipping the router. A call's router options replace it. */
    providerOrder?: string[];
  } & PlatformRouterOptions;
  /** fetch override, for tests and proxies. */
  fetch?: typeof fetch;
  /**
   * Called with whose time each create, command, pause and resume request
   * spent, as the platform reports it: `{ method, path, status, timing }`.
   * Each attempt the SDK retries is reported. Commands also carry it as
   * `result.timing`, and API errors as `error.timing`. Never called for a
   * 401 or 403. Errors it throws are ignored.
   */
  onTiming?: (event: GatewayTimingEvent) => void;
}

/** Platform-specific create options, alongside the universal ones. */
export interface PlatformCreateOptions extends CreateInstanceOptions, PlatformRouterOptions {
  size?: PlatformSize;
  /** `exact`: only a box of exactly the size's vCPU and memory; `minimum` (default) lets a provider boot more. */
  sizeMatch?: PlatformSizeMatch;
  maxPrice?: { usd: number; per: 'second' | 'minute' | 'hour' };
  orderType?: 'market' | 'limit';
  /** Walk exactly these entries, skipping the router; not with strategy/byok/only/ignore. */
  providerOrder?: string[];
  /** Org vault secret names to inject, up to 100. */
  secrets?: string[];
  /** Disk v1: `{ diskId, path, readonly?, branch? }`; diskId must be under `<orgSlug>/`. */
  disk?: { diskId: string; path: string; readonly?: boolean; branch?: string };
  /** Sandbox label (falls back to universal `name`); max 200 characters. */
  label?: string;
  /** Makes the create safe to replay across process restarts. */
  idempotencyKey?: string;
  /**
   * Place only on a provider that can pause the sandbox: `files` (the
   * filesystem survives) or `memory` (running processes survive too).
   */
  requirePause?: 'files' | 'memory';
  /**
   * Ports to expose at create, up to 3. Modal, Vercel and Buddy only open
   * ports when a sandbox is created, so `getUrl({ port })` for any other port
   * fails there. Providers that open ports on demand ignore it.
   */
  ports?: number[];
  /** Organization template UUID/slug or built-in starter slug (e.g. 'claude-code', 'pi'). */
  template?: string;
  /** Software modules to compose into the sandbox (e.g. ['pi', 'node', 'github-cli']). */
  modules?: string[];
  /** Org model gateway connections to wire into the sandbox. */
  connections?: SandboxConnectionInput[];
  /** Connected GitHub repositories ('owner/repo') to clone and authorize. */
  repos?: string[];
  /** Initial prompt launched automatically with the installed coding agent module. */
  prompt?: string;
  /** Shell script run once during sandbox setup after modules are installed. */
  setupScript?: string;
}

/** What the SDK's instance handle carries through to every method call. */
interface PlatformInstance {
  id: string;
  detail: SandboxDetail;
  client: PlatformClient;
  /** envs passed at create — merged under each command's env. */
  envs: Record<string, string>;
  /** The create's `timeout` — getInfo fallback when `summary.timeoutMs` is null. */
  createTimeout?: number;
}

const SANDBOXES = '/api/v1/sandboxes';
const GROUPS = '/api/v1/sandboxes/groups';
/** The platform's longest single `wait=ready` hold. */
const GROUP_WAIT_MS = 25_000;
const GROUP_DEFAULT_READY_TIMEOUT_MS = 60_000;
/** Ready members read back as instance handles this many at a time. */
const GROUP_READ_CONCURRENCY = 8;

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

/** When a platform sandbox's running time runs out; null without a timeout. */
export function platformDeadline(s: Pick<SandboxDetail, 'createdAt' | 'timeoutMs' | 'pausedAt' | 'pausedMs'>, now = Date.now()): Date | null {
  if (s.timeoutMs === null) return null;
  const pausing = s.pausedAt ? Math.max(0, now - Date.parse(s.pausedAt)) : 0;
  return new Date(Date.parse(s.createdAt) + (s.pausedMs ?? 0) + pausing + s.timeoutMs);
}
const CREATE_REQUEST_TIMEOUT_MS = 310_000;
const CREATE_DEADLINE_MS = 6 * 60_000;
const CREATE_POLL_MS = 2_000;
const BOOTING_RETRY_WINDOW_MS = 60_000;
const BUFFERED_COMMAND_LIMIT_MS = 790_000;
const MAX_COMMAND_TIMEOUT_MS = 2_147_483_647;
const BUFFERED_RESPONSE_TIMEOUT_MS = BUFFERED_COMMAND_LIMIT_MS + 30_000;
const PROCESS_RUNTIME_UNAVAILABLE = 'process_runtime_unavailable';

/**
 * Runs a long command as a tracked process. On an image that can't run one
 * (bare Alpine without Node.js), falls back to one buffered request capped at
 * the route limit and warns.
 */
async function runLongCommand(
  inst: PlatformInstance,
  command: string,
  options: RunCommandOptions & { timeout: number },
): Promise<{ result: CommandResult } | { buffered: RunCommandOptions }> {
  const result = await runTrackedCommand(inst, command, options);
  if (result) return { result };
  console.warn(
    `computesdk: sandbox ${inst.id} can't run tracked processes; running the command with a ${BUFFERED_COMMAND_LIMIT_MS / 1000}s timeout`,
  );
  return { buffered: { ...options, timeout: BUFFERED_COMMAND_LIMIT_MS } };
}
const COMMAND_LENGTH_LIMIT_BYTES = 64 * 1024;
const FILE_CONTENT_LIMIT_BYTES = 4 * 1024 * 1024;

const FILE_LIMIT_MESSAGE =
  'The files API carries about 4 MB per request. Files larger than that need an upload/download URL (not yet implemented).';

function invalidArgument(message: string): PlatformClientError {
  return new PlatformClientError('invalid_argument', message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError && /fetch failed/i.test(error.message);
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'TimeoutError';
}

/** Combines a timeout with an optional caller signal (AbortSignal.any fallback). */
function createSignal(timeoutMs: number, caller?: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('The create request timed out', 'TimeoutError')),
    timeoutMs,
  );
  (timer as { unref?: () => void }).unref?.();
  caller?.addEventListener('abort', () => controller.abort(caller.reason), { once: true });
  return controller.signal;
}

/**
 * One request with the SDK's retry policy: `sandbox_booting` exponential
 * backoff (up to ~60 s — matched on the code, not the status, so
 * `no_market_capacity` 503s are never retried), 429 honoring Retry-After,
 * and network retries on GET/DELETE only. No other POST is retried.
 */
async function request<T>(call: () => Promise<T>, retryOnNetworkError: boolean): Promise<T> {
  const bootingDeadline = Date.now() + BOOTING_RETRY_WINDOW_MS;
  let bootBackoff = 500;
  let rateLimited = 0;
  let networkAttempts = 0;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof PlatformApiError && error.code === 'sandbox_booting' && Date.now() < bootingDeadline) {
        await sleep(bootBackoff);
        bootBackoff = Math.min(bootBackoff * 2, 8_000);
        continue;
      }
      if (error instanceof PlatformApiError && error.status === 429 && rateLimited < 3) {
        rateLimited += 1;
        await sleep(error.retryAfterMs ?? Math.min(2_000 * rateLimited, 10_000));
        continue;
      }
      if (isNetworkError(error) && retryOnNetworkError && networkAttempts < 2) {
        networkAttempts += 1;
        await sleep(500 * (networkAttempts + 1));
        continue;
      }
      throw error;
    }
  }
}

// ─── Create-body mapping ────────────────────────────────────────────────────

const RESOURCE_ALIASES: Record<string, 'cpus' | 'memoryMb' | 'ephemeralDiskMb'> = {
  cpus: 'cpus',
  vcpus: 'cpus',
  memoryMb: 'memoryMb',
  memoryMiB: 'memoryMb',
  memMiB: 'memoryMb',
  memory: 'memoryMb',
  diskMb: 'ephemeralDiskMb',
  diskMiB: 'ephemeralDiskMb',
};

/** Keys consumed by this mapping or handled elsewhere — never resource keys. */
const KNOWN_CREATE_KEYS = new Set([
  'size', 'sizeMatch', 'maxPrice', 'orderType', 'providerOrder', 'secrets', 'disk', 'label',
  'idempotencyKey', 'timeout', 'image', 'templateId', 'snapshotId', 'name',
  'envs', 'signal', 'provider', 'kind', 'type', 'regionClass', 'regionMode',
  'strategy', 'byok', 'only', 'ignore', 'ports', 'egress', 'minLifetimeMs', 'requirePause', 'os',
  'template', 'modules', 'connections', 'repos', 'prompt', 'setupScript',
]);

const STRATEGIES: ReadonlySet<string> = new Set(['auto', 'cheapest', 'custom']);
const BYOK_MODES: ReadonlySet<string> = new Set(['off', 'first', 'fallback', 'only']);
const ROUTER_KEYS = ['strategy', 'byok', 'only', 'ignore'] as const;

function hasRouterOptions(opts: PlatformRouterOptions | undefined): boolean {
  return !!opts && ROUTER_KEYS.some((key) => opts[key] !== undefined);
}

function providerNames(value: unknown, field: 'only' | 'ignore'): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw invalidArgument(`${field} must be a non-empty array of provider names`);
  }
  return [...new Set(value.map((entry: string) => entry.trim()))];
}

/**
 * Router overrides vs. `providerOrder`: one or the other. A call's
 * `providerOrder` drops the defaults' router options; a call's router options
 * merge field by field over the defaults' and drop `defaults.providerOrder`.
 */
function applyRouting(body: Record<string, unknown>, opts: PlatformCreateOptions, defaults: PlatformConfig['defaults']): void {
  const callRouter = hasRouterOptions(opts);
  if (callRouter && opts.providerOrder !== undefined) {
    throw invalidArgument("providerOrder skips the router; it can't accompany strategy, byok, only or ignore");
  }
  if (hasRouterOptions(defaults) && defaults?.providerOrder !== undefined) {
    throw invalidArgument("defaults.providerOrder skips the router; it can't accompany strategy, byok, only or ignore");
  }
  let source: PlatformRouterOptions & { providerOrder?: string[] };
  if (opts.providerOrder !== undefined) source = { providerOrder: opts.providerOrder };
  else if (callRouter) {
    source = {};
    for (const key of ROUTER_KEYS) {
      const value = opts[key] ?? defaults?.[key];
      if (value !== undefined) (source as Record<string, unknown>)[key] = value;
    }
  } else source = defaults ?? {};

  if (source.providerOrder !== undefined) {
    body.providerOrder = source.providerOrder;
    return;
  }
  if (source.strategy !== undefined) {
    if (!STRATEGIES.has(source.strategy)) throw invalidArgument('strategy must be "auto", "cheapest" or "custom"');
    body.strategy = source.strategy;
  }
  if (source.byok !== undefined) {
    if (!BYOK_MODES.has(source.byok)) throw invalidArgument('byok must be "off", "first", "fallback" or "only"');
    body.byok = source.byok;
  }
  const only = source.only === undefined ? undefined : providerNames(source.only, 'only');
  const ignore = source.ignore === undefined ? undefined : providerNames(source.ignore, 'ignore');
  if (only && ignore && only.every((name) => ignore.includes(name))) {
    throw invalidArgument('ignore removes every provider in only');
  }
  if (only) body.only = only;
  if (ignore) body.ignore = ignore;
}

/** "xsmall (xs), small (sm), …": the platform's sizes, platform name first. */
const PLATFORM_SIZE_SPELLINGS = (Object.entries(INSTANCE_SIZE_NAMES) as [string, InstanceSizeName][])
  .map(([sizeClass, name]) => `${name} (${sizeClass})`).join(', ');

/** A size as the platform names it (`large`), from either spelling; an unknown size is refused before any request. */
function platformSizeName(size: unknown, field: string): InstanceSizeName {
  const sizeClass = canonicalInstanceSizeClass(size);
  if (sizeClass === undefined) throw invalidArgument(`${field} must be one of ${PLATFORM_SIZE_SPELLINGS} (got ${JSON.stringify(size)})`);
  return INSTANCE_SIZE_NAMES[sizeClass];
}

function buildCreateBody(config: PlatformConfig, options?: CreateInstanceOptions): Record<string, unknown> {
  const opts = (options ?? {}) as PlatformCreateOptions;
  if (opts.size !== undefined) platformSizeName(opts.size, 'size');
  const body: Record<string, unknown> = {};

  // Resource options → body resources {cpus, memoryMb, ephemeralDiskMb}.
  const resources: Record<string, number> = {};
  for (const [key, value] of Object.entries(opts)) {
    if (value === undefined || KNOWN_CREATE_KEYS.has(key)) continue;
    const mapped = RESOURCE_ALIASES[key];
    if (mapped && typeof value === 'number') {
      resources[mapped] = value;
    } else if (!mapped) {
      throw invalidArgument('The platform provider supports size, or cpus/memoryMb/diskMb');
    }
  }
  const hasResources = Object.keys(resources).length > 0;

  // A Mac boots at its provider's own shape, so a configured default size isn't applied to it.
  const spelled = opts.size ?? (hasResources || opts.os === 'macos' ? undefined : config.defaults?.size);
  const size = spelled === undefined ? undefined : platformSizeName(spelled, opts.size !== undefined ? 'size' : 'defaults.size');
  if (size && hasResources) {
    throw invalidArgument('size and resources are mutually exclusive: pass one or the other');
  }

  if (size) body.size = size;
  if (hasResources) body.resources = resources;
  const sizeMatch = opts.sizeMatch ?? config.defaults?.sizeMatch;
  if (sizeMatch !== undefined) {
    if (!SIZE_MATCHES.has(sizeMatch)) throw invalidArgument('sizeMatch must be "minimum" or "exact"');
    body.sizeMatch = sizeMatch;
  }

  const maxPrice = opts.maxPrice ?? config.defaults?.maxPrice;
  if (maxPrice) body.maxPrice = maxPrice;
  const orderType = opts.orderType ?? config.defaults?.orderType;
  if (orderType) body.orderType = orderType;
  applyRouting(body, opts, config.defaults);
  const regionRequest = getRegionRequest(opts);
  if (regionRequest) {
    body.regionClass = regionRequest.requested;
    if (opts.regionMode !== undefined) body.regionMode = regionRequest.mode;
  }

  // The platform only places the sandbox on a provider that boots this OS.
  if (opts.os !== undefined) body.os = getInstanceOs(opts.os);

  if (opts.timeout !== undefined) body.timeoutMs = opts.timeout;
  // The platform only places the sandbox on a provider that can keep it running this long.
  if (opts.minLifetimeMs !== undefined) body.minLifetimeMs = opts.minLifetimeMs;
  if (opts.requirePause !== undefined) {
    if (opts.requirePause !== 'files' && opts.requirePause !== 'memory') {
      throw invalidArgument('requirePause must be "files" or "memory"');
    }
    body.requirePause = opts.requirePause;
  }
  const image = opts.image ?? opts.templateId;
  if (image !== undefined) body.image = image;
  /** Provider instance type, forwarded verbatim (Agent37 `default`/`performance`/`vm`). */
  if (opts.type !== undefined) body.type = opts.type;
  if (opts.snapshotId !== undefined) body.snapshotId = opts.snapshotId;
  // The platform validates the list (1-3 ports, each 1-65535).
  if (opts.ports !== undefined) body.ports = opts.ports;
  const label = opts.label ?? opts.name;
  if (label !== undefined) body.label = label;
  if (opts.secrets !== undefined) body.secrets = opts.secrets;
  if (opts.disk !== undefined) body.disk = opts.disk;
  if (opts.template !== undefined) body.template = opts.template;
  if (opts.modules !== undefined) body.modules = opts.modules;
  if (opts.connections !== undefined) body.connections = opts.connections;
  if (opts.repos !== undefined) body.repos = opts.repos;
  if (opts.prompt !== undefined) body.prompt = opts.prompt;
  if (opts.setupScript !== undefined) body.setupScript = opts.setupScript;

  // The factory starts the egress router itself after create; the platform
  // only records that one was asked for, so getById knows to look for it.
  // Never the injector URL or token.
  if (opts.egress && typeof opts.egress === 'object') body.egress = true;

  body.idempotencyKey = opts.idempotencyKey ?? `sdk-create:${randomUUID()}`;
  return body;
}

// ─── Instance methods ───────────────────────────────────────────────────────

function toInstance(detail: SandboxDetail, client: PlatformClient, envs?: Record<string, string>, createTimeout?: number): PlatformInstance {
  return { id: detail.id, detail, client, envs: envs ?? {}, createTimeout };
}

/** The provider region, from the summary or (older servers, own-key sandboxes) the attach descriptor. */
function regionOf(detail: SandboxDetail): string | null {
  return detail.region ?? detail.attach?.region ?? null;
}

function toInfo(detail: SandboxDetail, createTimeout?: number): InstanceInfo {
  // A paused sandbox isn't running (commands are refused until it resumes),
  // but it still exists and its disk is billed: `stopped`, as the E2B adapter
  // reports one, with `metadata.platformStatus: 'paused'`.
  const status: InstanceInfo['status'] =
    detail.status === 'destroyed'
      ? detail.destroyError
        ? 'error'
        : 'stopped'
      : detail.status === 'paused'
        ? 'stopped'
        : 'running';
  return {
    id: detail.id,
    provider: 'platform',
    status,
    createdAt: new Date(detail.createdAt),
    timeout: detail.timeoutMs ?? createTimeout ?? 0,
    metadata: {
      provider: detail.provider,
      providerSandboxId: detail.providerSandboxId,
      platformStatus: detail.status,
      region: regionOf(detail),
      placement: detail.placement,
      cost: detail.cost,
      label: detail.label,
      requestedImage: detail.requestedImage ?? null,
      image: detail.image,
      pausedAt: detail.pausedAt ?? null,
      secrets: detail.secrets,
    },
  };
}

/** What keeps all of a cut output: streaming for a buffered command; a file for a tracked job, whose daemon keeps only a tail even between polls. */
const KEEP_ALL_OUTPUT = {
  buffered: 'Pass onStdout/onStderr to stream all of it.',
  tracked: 'Redirect it to a file in the sandbox and read that to keep all of it.',
} as const;

/**
 * The platform cuts each stream of a buffered result to its last 1 MiB, and
 * a tracked job's daemon keeps only a tail. Say so, rather than hand back a
 * silently shortened output.
 */
function warnTruncated(inst: PlatformInstance, result: CommandResult, path: keyof typeof KEEP_ALL_OUTPUT): void {
  if (!result.truncated) return;
  const sizes = [
    result.stdoutBytes !== undefined ? `stdout ${result.stdoutBytes} bytes, ${byteLength(result.stdout)} returned` : undefined,
    result.stderrBytes !== undefined ? `stderr ${result.stderrBytes} bytes, ${byteLength(result.stderr)} returned` : undefined,
  ].filter(Boolean).join('; ');
  console.warn(
    `computesdk: sandbox ${inst.id}: the command's output was cut to its last part${sizes ? ` (${sizes})` : ''}; ` +
      `result.truncated is true. ${KEEP_ALL_OUTPUT[path]}`,
  );
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * A timed-out command exits 124. Servers that predate `timedOut` say so only
 * through that code, so a 124 from a command that ran its whole timeout reads
 * as one too.
 */
function timedOutOf(reported: unknown, exitCode: number, durationMs: number, timeout: number | undefined): boolean {
  if (typeof reported === 'boolean') return reported;
  return exitCode === 124 && timeout !== undefined && durationMs >= timeout;
}

/** A buffered (JSON) command result as the SDK reports it. */
function bufferedResult(res: PlatformCommandResult, timeout: number | undefined): CommandResult {
  const result: CommandResult = { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode, durationMs: res.durationMs };
  if (timedOutOf(res.timedOut, res.exitCode, res.durationMs, timeout)) result.timedOut = true;
  if (res.truncated === true) result.truncated = true;
  if (typeof res.stdoutBytes === 'number') result.stdoutBytes = res.stdoutBytes;
  if (typeof res.stderrBytes === 'number') result.stderrBytes = res.stderrBytes;
  return result;
}

function checkCommandLength(command: string): void {
  if (new TextEncoder().encode(command).length > COMMAND_LENGTH_LIMIT_BYTES) {
    throw invalidArgument(`Commands are limited to ${COMMAND_LENGTH_LIMIT_BYTES / 1024} KB on the platform`);
  }
}

function commandBody(
  inst: PlatformInstance,
  command: string,
  options?: RunCommandOptions,
): Record<string, unknown> {
  checkCommandLength(command);
  const body: Record<string, unknown> = { command };
  if (options?.timeout !== undefined) {
    if (!Number.isSafeInteger(options.timeout) || options.timeout < 1 || options.timeout > MAX_COMMAND_TIMEOUT_MS) {
      throw invalidArgument(`Command timeout must be an integer from 1 to ${MAX_COMMAND_TIMEOUT_MS} ms`);
    }
    body.timeoutMs = options.timeout;
  }
  if (options?.cwd !== undefined) body.cwd = options.cwd;
  const env = { ...inst.envs, ...(options?.env ?? {}) };
  if (Object.keys(env).length > 0) body.env = env;
  return body;
}

async function runTrackedCommand(
  inst: PlatformInstance,
  command: string,
  options: RunCommandOptions & { timeout: number },
): Promise<CommandResult | null> {
  const base = `${SANDBOXES}/${inst.id}/processes`;
  const body = commandBody(inst, command, options);
  let job: SandboxProcess;
  try {
    ({ process: job } = await request(
      () => inst.client.post<{ process: SandboxProcess }>(base, body),
      false,
    ));
  } catch (error) {
    // The image can't run the daemon, so nothing started; the caller runs
    // the command buffered instead.
    if (error instanceof PlatformApiError && error.code === PROCESS_RUNTIME_UNAVAILABLE) return null;
    throw error;
  }
  const processPath = `${base}/${encodeURIComponent(job.jobId)}`;
  // The daemon owns the deadline. Allow time to deliver the exit before
  // attempting cleanup ourselves (e.g. against an older platform).
  const deadline = Date.now() + options.timeout + 10_000;
  const streaming = options.onStdout || options.onStderr;
  const timeoutMs = streaming ? 1_000 : 20_000;
  const seenStdout = { bytes: 0 };
  const seenStderr = { bytes: 0 };
  try {
    while (Date.now() < deadline) {
      const { process: status } = await request(
        () => inst.client.post<{ process: SandboxProcessStatus }>(`${processPath}/wait`, { timeoutMs }, {
          signal: AbortSignal.timeout(Math.max(0, Math.min(timeoutMs + 60_000, deadline - Date.now()))),
        }),
        true,
      );
      if (streaming) {
        emitProcessDiff(seenStdout, status.stdout, status.stdoutBytes ?? Buffer.byteLength(status.stdout), options.onStdout);
        emitProcessDiff(seenStderr, status.stderr, status.stderrBytes ?? Buffer.byteLength(status.stderr), options.onStderr);
      }
      if (status.status === 'exited') {
        const elapsed = Date.parse(status.exitedAt ?? '') - Date.parse(status.startedAt);
        const durationMs = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
        const exitCode = status.exitCode ?? 128;
        const result: CommandResult = { stdout: status.stdout, stderr: status.stderr, exitCode, durationMs };
        // The daemon kills a job at its timeout: by signal, or 124 from a timeout wrapper.
        // Either way it exits 124, as a timed-out command does on every other path.
        if (durationMs >= options.timeout && (status.signal !== null || exitCode === 124)) {
          result.timedOut = true;
          result.exitCode = 124;
        }
        const stdoutBytes = status.stdoutBytes ?? undefined;
        const stderrBytes = status.stderrBytes ?? undefined;
        if (stdoutBytes !== undefined) result.stdoutBytes = stdoutBytes;
        if (stderrBytes !== undefined) result.stderrBytes = stderrBytes;
        // The daemon keeps only the tail of each stream.
        if (status.truncated === true ||
            (stdoutBytes !== undefined && stdoutBytes > byteLength(status.stdout)) ||
            (stderrBytes !== undefined && stderrBytes > byteLength(status.stderr))) {
          result.truncated = true;
        }
        warnTruncated(inst, result, 'tracked');
        return result;
      }
    }
  } catch (error) {
    if (Date.now() < deadline) {
      // The caller can't follow the job after this, so don't leave it running.
      await killJob(inst, processPath);
      throw error;
    }
  }
  await killJob(inst, processPath);
  throw new PlatformClientError('command_timeout', `Command timed out (job ${job.jobId})`);
}

async function killJob(inst: PlatformInstance, processPath: string): Promise<void> {
  await inst.client.post(`${processPath}/kill`, { signal: 'SIGKILL' }, {
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}

export const platform = defineProvider<PlatformInstance, PlatformConfig>({
  name: 'platform',
  // The platform router picks the provider and its region for a standard area.
  regions: {
    routed: true,
    support: () => ({ placement: 'selectable', regions: Object.fromEntries(REGION_CLASSES.map(area => [area, [area]])) }),
    nativeOptions: () => ({}),
  },
  // The platform router picks a provider that boots the requested OS.
  os: {
    routed: true,
    supported: () => INSTANCE_OS,
  },
  // Every standard size is a platform size: `sizeClass` is sent as `size`, by the platform's name for it.
  sizes: (_config: PlatformConfig, profile) => ({
    status: 'supported',
    nativeOptions: { size: INSTANCE_SIZE_NAMES[profile.sizeClass] },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB },
  }),
  methods: {
    instances: {
      create: async (config: PlatformConfig, options?: CreateInstanceOptions) => {
        const client = await resolveClient(config);
        const body = buildCreateBody(config, options);
        const key = body.idempotencyKey as string;
        const deadline = Date.now() + CREATE_DEADLINE_MS;
        const signal = options?.signal;

        for (;;) {
          let detail: SandboxDetail | null = null;
          try {
            const res = await client.post<{ sandbox: SandboxDetail }>(
              SANDBOXES,
              body,
              { signal: createSignal(CREATE_REQUEST_TIMEOUT_MS, signal) },
            );
            detail = res.sandbox;
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
            // Network error or client timeout: the row may exist — replay
            // the same request under the same idempotency key until the
            // deadline, then admit the outcome is unknowable rather than
            // let a fallback provider double-boot.
            if (isNetworkError(error) || isTimeoutError(error)) {
              if (Date.now() < deadline) continue;
              throw outcomeUnknown(key);
            }
            throw error;
          }

          if (detail.status === 'running') {
            return { instance: toInstance(detail, client, options?.envs, options?.timeout), instanceId: detail.id };
          }
          if (detail.status !== 'creating') {
            // A replay surfaced a row in another state (e.g. destroyed).
            return { instance: toInstance(detail, client, options?.envs, options?.timeout), instanceId: detail.id };
          }

          // The first attempt is still placing: poll until it lands, its
          // reservation row is cleaned up (404 → the key is free; replay the
          // create once more), or the deadline passes.
          while (Date.now() < deadline) {
            let current: SandboxDetail | null;
            try {
              const res: { sandbox: SandboxDetail } = await client.get<{ sandbox: SandboxDetail }>(
                `${SANDBOXES}/${detail.id}`,
                undefined,
                { signal },
              );
              current = res.sandbox;
            } catch (error) {
              if (signal?.aborted) throw signal.reason ?? error;
              if (error instanceof PlatformApiError && error.status === 404) {
                current = null;
              } else if (
                isNetworkError(error) ||
                (error instanceof PlatformApiError &&
                  (error.retryable || (error.status >= 500 && !MARKET_CODES.has(error.code))))
              ) {
                // Transient — keep polling until the deadline, honoring
                // Retry-After on rate limits.
                const retryAfter = error instanceof PlatformApiError ? (error.retryAfterMs ?? 0) : 0;
                await sleep(Math.max(CREATE_POLL_MS, retryAfter));
                continue;
              } else {
                // A `creating` row exists and its fate is now unknown; it may
                // still land and bill. Whatever this error is, escaping
                // without fallback: false would let createWithFallback boot
                // the same sandbox on the next provider.
                (error as { fallback?: boolean }).fallback = false;
                throw error;
              }
            }
            if (current === null) break; // freed key → outer loop replays the create
            if (current.status === 'running') {
              return { instance: toInstance(current, client, options?.envs, options?.timeout), instanceId: current.id };
            }
            detail = current;
            await sleep(CREATE_POLL_MS);
          }

          // A box may exist and be billing — falling back to another
          // provider would boot a second one.
          if (Date.now() >= deadline) throw outcomeUnknown(key);
        }
      },

      plan: async (config: PlatformConfig, options?: CreateInstanceOptions): Promise<SandboxPlan> => {
        const client = await resolveClient(config);
        const body = buildCreateBody(config, options);
        // The minted key would never match a row; only a caller's own key can report a replay.
        if ((options as PlatformCreateOptions | undefined)?.idempotencyKey === undefined) delete body.idempotencyKey;
        // A dry run creates nothing, so network retries are safe here.
        const res = await request(
          () => client.post<unknown>(SANDBOXES, { ...body, dryRun: true }, { signal: options?.signal }),
          true,
        );
        return settleDryRunResponse(res, (id) => destroySandbox(client, id));
      },

      createGroup: async (config: PlatformConfig, options: CreateInstanceOptions & SandboxGroupOptions) => {
        const { count, spares, readyTimeoutMs, deadlineMs, maxAttempts, ...createOptions } = options;
        const client = await resolveClient(config);
        const body: Record<string, unknown> = {
          ...buildCreateBody(config, createOptions),
          count,
          ...(spares === undefined ? {} : { spares }),
          ...(readyTimeoutMs === undefined ? {} : { readyTimeoutMs }),
          ...(deadlineMs === undefined ? {} : { deadlineMs }),
          ...(maxAttempts === undefined ? {} : { maxAttempts }),
        };
        const signal = createOptions.signal;
        // The minted idempotency key makes a retried POST return the same group.
        let { group } = await request(
          () => client.post<{ group: SandboxGroupView }>(GROUPS, body, { signal }),
          true,
        );
        const groupId = group.id;
        try {
          // The barrier: each read holds up to 25s; the server gives up by its
          // own deadline, so allow a minute beyond it.
          const until = Date.now() + (deadlineMs ?? readyTimeoutMs ?? GROUP_DEFAULT_READY_TIMEOUT_MS) + 60_000;
          while (group.state === 'starting' && Date.now() < until) {
            const waitMs = String(Math.max(0, Math.min(GROUP_WAIT_MS, until - Date.now())));
            group = (await request(
              () => client.get<{ group: SandboxGroupView }>(`${GROUPS}/${groupId}`, { wait: 'ready', waitMs }, { signal }),
              true,
            )).group;
          }
          const details = await mapLimited(group.sandboxes, GROUP_READ_CONCURRENCY, (summary) => request(
            () => client.get<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${summary.id}`, undefined, { signal }),
            true,
          ));
          return {
            group,
            instances: details.map(({ sandbox }) => ({
              instance: toInstance(sandbox, client, createOptions.envs, createOptions.timeout),
              instanceId: sandbox.id,
            })),
          };
        } catch (error) {
          // The group exists and bills, but the caller never gets its handle:
          // release it rather than leave every box running, and say which it was.
          await request(() => client.del(`${GROUPS}/${groupId}`), true).catch(() => undefined);
          if (error && typeof error === 'object') (error as { groupId?: string }).groupId = groupId;
          throw error;
        }
      },

      releaseGroup: async (config: PlatformConfig, groupId: string) => {
        const client = await resolveClient(config);
        return (await request(() => client.del<{ group: SandboxGroupView }>(`${GROUPS}/${groupId}`), true)).group;
      },

      getById: async (config: PlatformConfig, instanceId: string) => {
        const client = await resolveClient(config);
        try {
          const res = await request(
            () => client.get<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${instanceId}`),
            true,
          );
          return { instance: toInstance(res.sandbox, client), instanceId: res.sandbox.id };
        } catch (error) {
          if (error instanceof PlatformApiError && error.status === 404) return null;
          throw error;
        }
      },

      // Running and paused sandboxes: a paused one still exists, keeps its
      // disk (billed as storage) and is destroyed after its keep window, so
      // leaving it out made it easy to forget. `active` is every status but
      // destroyed; a create still placing (`creating`) has no box yet.
      // `getInfo()` reports a paused one as `stopped`, with
      // `metadata.platformStatus: 'paused'`.
      list: async (config: PlatformConfig) => {
        const client = await resolveClient(config);
        const instances: { instance: PlatformInstance; instanceId: string }[] = [];
        let cursor: string | null = null;
        do {
          const res = await request(
            () =>
              client.get<{ sandboxes: SandboxSummary[]; nextCursor: string | null }>(SANDBOXES, {
                status: 'active',
                limit: '100',
                ...(cursor ? { cursor } : {}),
              }),
            true,
          );
          for (const summary of res.sandboxes) {
            if (summary.status !== 'running' && summary.status !== 'paused') continue;
            const detail = summary as unknown as SandboxDetail;
            instances.push({ instance: toInstance(detail, client), instanceId: summary.id });
          }
          cursor = res.nextCursor;
        } while (cursor);
        return instances;
      },

      destroy: async (config: PlatformConfig, instanceId: string) => {
        await destroySandbox(await resolveClient(config), instanceId);
      },

      // The platform routes each create to a provider whose lifetime fits
      // (`minLifetimeMs`) and enforces `timeout` itself.
      lifetime: { routed: true },
      commandLimit: { routed: true },
      // `/extend` sets the new total timeout (running time, paused time excluded), so
      // re-read the current one and add `ms`: the deadline moves `ms` later. A
      // sandbox without a timeout has no deadline to move.
      extendLifetime: async (inst: PlatformInstance, ms: number) => {
        const { sandbox } = await request(
          () => inst.client.get<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${inst.id}`),
          true,
        );
        inst.detail = sandbox;
        if (sandbox.timeoutMs === null) return;
        const res = await request(
          () => inst.client.post<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${inst.id}/extend`, {
            timeoutMs: sandbox.timeoutMs! + Math.ceil(ms),
          }),
          false,
        );
        if (res?.sandbox) inst.detail = res.sandbox;
      },

      // Deadline = creation + paused time + timeout (running time only). While
      // paused the clock is stopped, so this is when it would end if resumed now.
      getExpiresAt: async (inst: PlatformInstance) => {
        const { sandbox } = await request(
          () => inst.client.get<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${inst.id}`),
          true,
        );
        inst.detail = sandbox;
        return platformDeadline(sandbox);
      },

      // The platform pauses on the provider it placed the sandbox on. Processes
      // survive only where that provider keeps memory: create with
      // `requirePause: 'memory'` to be placed on one.
      pause: async (inst: PlatformInstance) => {
        const res = await request(
          () => inst.client.post<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${inst.id}/pause`, {}),
          false,
        );
        if (res?.sandbox) inst.detail = res.sandbox;
      },
      resume: async (inst: PlatformInstance) => {
        const res = await request(
          () => inst.client.post<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${inst.id}/resume`, {}),
          false,
        );
        if (res?.sandbox) inst.detail = res.sandbox;
        return inst;
      },
      pauseCapabilities: { memory: false, createOptions: { requirePause: 'files' } },

      runCommand: async (inst: PlatformInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        if (options?.background) {
          await request(
            () =>
              // Background work has never taken a timeout; it runs until it exits.
              inst.client.post(`${SANDBOXES}/${inst.id}/processes`, commandBody(inst, command, { ...options, timeout: undefined })),
            false,
          );
          return { stdout: '', stderr: '', exitCode: 0, durationMs: 0 };
        }
        if (options?.timeout !== undefined && options.timeout > BUFFERED_COMMAND_LIMIT_MS) {
          const long = await runLongCommand(inst, command, { ...options, timeout: options.timeout });
          if ('result' in long) return long.result;
          options = long.buffered;
        }
        const { body: res, timing } = await request(
          () => inst.client.postTimed<PlatformCommandResult>(`${SANDBOXES}/${inst.id}/commands`, commandBody(inst, command, options), {
            responseTimeoutMs: BUFFERED_RESPONSE_TIMEOUT_MS,
          }),
          false,
        );
        const result = bufferedResult(res, options?.timeout);
        if (timing) result.timing = timing;
        warnTruncated(inst, result, 'buffered');
        return result;
      },

      streamCommand: async (inst: PlatformInstance, command: string, options: RunCommandOptions): Promise<CommandResult> => {
        if (options.timeout !== undefined && options.timeout > BUFFERED_COMMAND_LIMIT_MS) {
          const long = await runLongCommand(inst, command, { ...options, timeout: options.timeout });
          if ('result' in long) return long.result;
          options = long.buffered;
        }
        const body = await request(
          () => inst.client.postStream(`${SANDBOXES}/${inst.id}/commands`, commandBody(inst, command, options), {
            responseTimeoutMs: BUFFERED_RESPONSE_TIMEOUT_MS,
          }),
          false,
        );
        let stdout = '';
        let stderr = '';
        /** The split on the stream's last event, reported to `onTiming`. */
        const timingOn = (d: Record<string, unknown>, status: number) => {
          const timing = timingFromEvent(d.timing);
          if (timing) inst.client.reportTiming({ method: 'POST', path: `${SANDBOXES}/${inst.id}/commands`, status, timing });
          return timing;
        };
        for await (const { event, data } of readSseNamedEvents(body)) {
          const d = data as Record<string, unknown>;
          if (event === 'stdout') {
            stdout += String(d.chunk ?? '');
            options.onStdout?.(String(d.chunk ?? ''));
          } else if (event === 'stderr') {
            stderr += String(d.chunk ?? '');
            options.onStderr?.(String(d.chunk ?? ''));
          } else if (event === 'exit') {
            // Killed by a signal → 128, as the CLI's followProcess does.
            const exitCode = typeof d.exitCode === 'number' ? d.exitCode : 128;
            const durationMs = typeof d.durationMs === 'number' ? d.durationMs : 0;
            // A streamed result carries every chunk, so it is never truncated.
            const result: CommandResult = { stdout, stderr, exitCode, durationMs };
            if (timedOutOf(d.timedOut, exitCode, durationMs, options.timeout)) result.timedOut = true;
            const timing = timingOn(d, 200);
            if (timing) result.timing = timing;
            return result;
          } else if (event === 'error') {
            const status = typeof d.status === 'number' ? d.status : 500;
            const error = new PlatformApiError(status, typeof d.error === 'string' ? d.error : 'Command stream failed');
            const timing = timingOn(d, status);
            if (timing) error.timing = timing;
            throw error;
          }
        }
        throw new PlatformClientError('stream_ended', 'Command stream ended before the command exited');
      },

      getInfo: async (inst: PlatformInstance): Promise<InstanceInfo> => {
        const res = await request(
          () => inst.client.get<{ sandbox: SandboxDetail }>(`${SANDBOXES}/${inst.id}`),
          true,
        );
        inst.detail = res.sandbox;
        return toInfo(res.sandbox, inst.createTimeout);
      },

      getUrl: async (inst: PlatformInstance, options: { port: number; protocol?: string; public?: boolean; label?: string; newToken?: boolean }): Promise<string> => {
        if (options.newToken) throw new Error("The ComputeSDK gateway can't replace a port URL's token");
        try {
          // `public: true` creates a permanent unauthenticated port URL
          // (provider-side feature, e.g. Agent37 public ports); the default
          // path stays the provider's ephemeral signed URL.
          const res = options.public
            ? await request(
                () =>
                  inst.client.post<{ url: string }>(`${SANDBOXES}/${inst.id}/urls`, {
                    port: options.port,
                    ...(options.protocol !== undefined ? { protocol: options.protocol } : {}),
                    ...(options.label !== undefined ? { label: options.label } : {}),
                  }),
                true,
              )
            : await request(
                () =>
                  inst.client.get<{ url: string }>(`${SANDBOXES}/${inst.id}/urls`, {
                    port: String(options.port),
                    ...(options.protocol !== undefined ? { protocol: options.protocol } : {}),
                  }),
                true,
              );
          return res.url;
        } catch (error) {
          if (error instanceof PlatformApiError && error.status === 501) {
            throw new Error("This sandbox's provider has no public URLs");
          }
          throw error;
        }
      },

      // The platform records whether the create asked for the egress router;
      // null/absent (older rows or platforms) stays unknown, so getById probes.
      egressRequested: (inst: PlatformInstance) => (inst.detail.egress === false ? false : undefined),

      filesystem: {
        readFile: async (inst: PlatformInstance, path: string): Promise<string> => {
          let view: PathView;
          try {
            view = await request(
              () => inst.client.get<PathView>(`${SANDBOXES}/${inst.id}/files`, { path }),
              true,
            );
          } catch (error) {
            if (error instanceof PlatformApiError && error.status === 404) {
              throw enoent(path);
            }
            if (error instanceof PlatformApiError && error.status === 413) {
              throw invalidArgument(FILE_LIMIT_MESSAGE);
            }
            throw error;
          }
          if (view.type === 'directory') {
            throw new Error(`path is a directory: ${path}`);
          }
          return view.content;
        },

        writeFile: async (inst: PlatformInstance, path: string, content: string): Promise<void> => {
          // The platform's ~4 MB cap applies to the request on the wire,
          // not the raw string: JSON escaping expands quotes, backslashes
          // and newlines, so measure the body actually sent.
          const body = { path, content };
          if (new TextEncoder().encode(JSON.stringify(body)).length > FILE_CONTENT_LIMIT_BYTES) {
            throw invalidArgument(FILE_LIMIT_MESSAGE);
          }
          await request(
            () => inst.client.post(`${SANDBOXES}/${inst.id}/files`, body),
            false,
          );
        },

        mkdir: async (inst: PlatformInstance, path: string): Promise<void> => {
          await request(
            () => inst.client.post(`${SANDBOXES}/${inst.id}/files`, { path, mkdir: true }),
            false,
          );
        },

        readdir: async (inst: PlatformInstance, path: string): Promise<FileEntry[]> => {
          let view: PathView;
          try {
            view = await request(
              () => inst.client.get<PathView>(`${SANDBOXES}/${inst.id}/files`, { path }),
              true,
            );
          } catch (error) {
            if (error instanceof PlatformApiError && error.status === 404) throw enoent(path);
            throw error;
          }
          if (view.type !== 'directory') {
            throw new Error(`path is not a directory: ${path}`);
          }
          return view.entries.map((e) => ({
            name: e.name,
            type: e.type,
            ...(e.size !== undefined ? { size: e.size } : {}),
            ...(e.modified !== undefined ? { modified: new Date(e.modified) } : {}),
          }));
        },

        exists: async (inst: PlatformInstance, path: string): Promise<boolean> => {
          try {
            await request(
              () => inst.client.get<PathView>(`${SANDBOXES}/${inst.id}/files`, { path }),
              true,
            );
            return true;
          } catch (error) {
            if (error instanceof PlatformApiError && error.status === 404) return false;
            throw error;
          }
        },

        remove: async (inst: PlatformInstance, path: string): Promise<void> => {
          await request(
            () => inst.client.del(`${SANDBOXES}/${inst.id}/files?path=${encodeURIComponent(path)}`),
            true,
          );
        },
      },
    },
  },
});

async function destroySandbox(client: PlatformClient, instanceId: string): Promise<void> {
  try {
    await request(() => client.del(`${SANDBOXES}/${instanceId}`), true);
  } catch (error) {
    // Destroy is idempotent: a missing row is already gone.
    if (!(error instanceof PlatformApiError && error.status === 404)) throw error;
  }
}

/**
 * Reads a dry-run create response. A server that predates `dryRun` ignores
 * the field and creates a real sandbox; that sandbox is destroyed (awaited,
 * best effort) and the call fails with `dry_run_unsupported` instead of
 * handing back a create as if it were a plan.
 */
export async function settleDryRunResponse(
  res: unknown,
  destroy: (sandboxId: string) => Promise<unknown>,
): Promise<SandboxPlan> {
  const body = (res && typeof res === 'object' ? res : {}) as Partial<SandboxPlanResponse> & { sandbox?: { id?: unknown } };
  if (body.dryRun === true && body.plan && typeof body.plan === 'object') return body.plan;
  const id = body.sandbox && typeof body.sandbox.id === 'string' ? body.sandbox.id : undefined;
  if (id === undefined) {
    const error = new PlatformClientError('dry_run_unsupported', 'This server does not support dry runs: it answered without a plan.');
    error.fallback = false;
    throw error;
  }
  let outcome: string;
  try {
    await destroy(id);
    outcome = 'was destroyed';
  } catch (destroyError) {
    outcome = `could not be destroyed: ${destroyError instanceof Error ? destroyError.message : String(destroyError)}`;
  }
  const error = new PlatformClientError('dry_run_unsupported', `This server does not support dry runs; the sandbox it created (${id}) ${outcome}`);
  error.fallback = false;
  throw error;
}
function outcomeUnknown(key: string): PlatformClientError {
  const err = new PlatformClientError(
    'create_outcome_unknown',
    `Sandbox create outcome unknown after 6 minutes (idempotencyKey: ${key}). ` +
      'Check the org dashboard before retrying — the sandbox may still be creating.',
  );
  err.fallback = false;
  return err;
}

function enoent(path: string): Error {
  const error = new Error(`ENOENT: no such file or directory, open '${path}'`);
  (error as NodeJS.ErrnoException).code = 'ENOENT';
  return error;
}

/** Auth resolves once per provider config object and is cached. */
const resolvedClients = new WeakMap<PlatformConfig, Promise<PlatformClient>>();

function resolveClient(config: PlatformConfig): Promise<PlatformClient> {
  let promise = resolvedClients.get(config);
  if (!promise) {
    promise = resolvePlatformAuth({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      allowUntrustedHost: config.allowUntrustedHost,
      org: config.org,
    }).then((auth) => new PlatformClient(auth, config.fetch, { onTiming: config.onTiming }));
    resolvedClients.set(config, promise);
    // A failed resolution (no_credentials, untrusted host) should not poison
    // the cache — the next call can succeed after env vars change.
    promise.catch(() => resolvedClients.delete(config));
  }
  return promise;
}
