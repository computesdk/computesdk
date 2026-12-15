/**
 * Codewire Browser Provider - Factory-based Implementation
 *
 * Managed Chromium browser sessions running inside isolated Cloud Hypervisor
 * microVMs on Codewire (https://codewire.sh), exposed over an authenticated
 * CDP WebSocket gateway (`codewire.v1.BrowserSessionService`).
 */

import { randomUUID } from 'node:crypto';
import { defineBrowserProvider } from '@computesdk/provider';

import type {
  BrowserSession,
  CreateBrowserSessionOptions,
  ProxyConfig,
} from '@computesdk/provider';

/**
 * Native browser session returned by `codewire.v1.BrowserSessionService`.
 */
export interface CodewireBrowserSession {
  sessionId: string;
  orgId?: string;
  status?: string | number;
  headless?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  createdAt?: string;
  expiresAt?: string;
  endedAt?: string;
  labels?: Record<string, string>;
}

/**
 * Codewire browser provider configuration.
 */
export interface CodewireBrowserConfig {
  /** Codewire API key (`cw_...`). Falls back to `CODEWIRE_API_KEY`. */
  apiKey?: string;
  /**
   * Codewire organization ID. Falls back to `CODEWIRE_ORGANIZATION_ID` /
   * `CODEWIRE_ORG_ID`, or auto-discovered from the API key when omitted.
   */
  organizationId?: string;
  /**
   * Codewire API base URL. Falls back to `CODEWIRE_API_URL` /
   * `CODEWIRE_SERVER_URL` / `https://codewire.sh`.
   */
  apiUrl?: string;
  /** Default headless mode for created sessions (defaults to `true`). */
  headless?: boolean;
  /** Per-call HTTP deadline in milliseconds. */
  timeout?: number;
}

/**
 * Extended session creation options accepting Codewire-supported `headless`.
 */
export interface CodewireCreateBrowserSessionOptions extends CreateBrowserSessionOptions {
  /** Run Chromium headless (`true`, default) or headed (`false`). */
  headless?: boolean;
}

/** Non-2xx Connect-RPC response from the Codewire API. */
export class CodewireBrowserApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CodewireBrowserApiError';
  }
}

const DEFAULT_API_URL = 'https://codewire.sh';
const CREATE_DEADLINE_MS = 90_000;
const DEFAULT_DEADLINE_MS = 30_000;
const ATTEMPT_TIMEOUT_MS = 75_000;
const KEEP_ALIVE_TIMEOUT_SECONDS = 3600;
const MAX_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 5_000;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_CODES = new Set(['unavailable', 'deadline_exceeded']);

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/codewire-browser] '${field}' is ignored: ${reason}`);
}

function readEnv(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

function resolveConfig(config: CodewireBrowserConfig) {
  const apiKey = config.apiKey || readEnv('CODEWIRE_API_KEY') || '';
  if (!apiKey) {
    throw new Error(
      `Missing Codewire API key. Provide 'apiKey' in config or set CODEWIRE_API_KEY environment variable. ` +
        `Get your API key from https://codewire.sh`,
    );
  }

  const rawUrl = (
    config.apiUrl ||
    readEnv('CODEWIRE_API_URL') ||
    readEnv('CODEWIRE_SERVER_URL') ||
    DEFAULT_API_URL
  ).trim();

  const url = new URL(rawUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`Codewire apiUrl must use https (got ${url.protocol}//${url.host})`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Codewire apiUrl must not contain credentials, a query or a fragment');
  }

  const organizationId =
    config.organizationId ||
    readEnv('CODEWIRE_ORGANIZATION_ID') ||
    readEnv('CODEWIRE_ORG_ID') ||
    undefined;

  return {
    apiKey,
    organizationId,
    apiUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
  };
}

/** Strip the API key from error messages before throwing. */
function redact(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join('***') : text;
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof CodewireBrowserApiError && error.code === 'not_found';
}

function mapStatus(status: string | number | undefined): BrowserSession['status'] {
  if (typeof status === 'number') {
    switch (status) {
      case 1:
        return 'created';
      case 2:
        return 'running';
      case 3:
        return 'completed';
      case 4:
        return 'failed';
      case 5:
        return 'timed_out';
      default:
        return 'created';
    }
  }
  switch (status) {
    case 'BROWSER_SESSION_STATUS_RUNNING':
    case 'RUNNING':
      return 'running';
    case 'BROWSER_SESSION_STATUS_COMPLETED':
    case 'COMPLETED':
      return 'completed';
    case 'BROWSER_SESSION_STATUS_FAILED':
    case 'FAILED':
      return 'failed';
    case 'BROWSER_SESSION_STATUS_TIMED_OUT':
    case 'TIMED_OUT':
      return 'timed_out';
    case 'BROWSER_SESSION_STATUS_CREATED':
    case 'CREATED':
    default:
      return 'created';
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const backoff = (attempt: number) =>
  Math.min(500 * 2 ** attempt + Math.random() * 250, MAX_RETRY_WAIT_MS);

function retryDelay(attempt: number, retryAfter: string | null): number | null {
  const value = retryAfter?.trim();
  if (value) {
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    if (!Number.isNaN(ms)) return ms <= MAX_RETRY_WAIT_MS ? Math.max(ms, 100) : null;
  }
  return backoff(attempt);
}

interface ConnectRequestOptions {
  deadlineMs?: number;
  retry?: boolean;
}

async function connectPost<T>(
  apiUrl: string,
  apiKey: string,
  procedure: string,
  body: Record<string, unknown>,
  options: ConnectRequestOptions = {},
): Promise<T> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const retryable = options.retry ?? true;
  const deadline = Date.now() + deadlineMs;

  for (let attempt = 0; ; attempt++) {
    const waitRetry = async (delay: number | null) => {
      if (!retryable || attempt >= MAX_RETRIES || delay === null || Date.now() + delay >= deadline) {
        return false;
      }
      await sleep(delay);
      return true;
    };

    let response: Response;
    let text: string;
    try {
      const remaining = Math.max(1, Math.min(ATTEMPT_TIMEOUT_MS, deadline - Date.now()));
      response = await fetch(`${apiUrl}/${procedure}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(remaining),
      });
      text = await response.text();
    } catch (error) {
      if (await waitRetry(backoff(attempt))) continue;
      const reason = error instanceof Error ? error.message : String(error);
      throw Object.assign(
        new Error(`Codewire ${procedure} failed: ${redact(reason, apiKey)}`),
        { cause: error },
      );
    }

    if (response.ok) {
      if (!text.trim()) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch (error) {
        if (await waitRetry(backoff(attempt))) continue;
        throw Object.assign(
          new Error(`Codewire ${procedure} returned unreadable JSON`),
          { cause: error },
        );
      }
    }

    const safeText = redact(text, apiKey);
    let parsed: { code?: unknown; message?: unknown } = {};
    try {
      parsed = (JSON.parse(safeText) as { code?: unknown; message?: unknown }) ?? {};
    } catch {
      // Plain-text error body from proxy/gateway
    }

    const code = typeof parsed.code === 'string' ? parsed.code : undefined;
    const message =
      typeof parsed.message === 'string'
        ? parsed.message
        : safeText.slice(0, 500) || response.statusText || `HTTP ${response.status}`;

    const canRetry =
      RETRYABLE_STATUSES.has(response.status) ||
      (code !== undefined && RETRYABLE_CODES.has(code));

    if (canRetry && (await waitRetry(retryDelay(attempt, response.headers.get('retry-after'))))) {
      continue;
    }

    throw new CodewireBrowserApiError(
      response.status,
      `Codewire ${procedure} failed (${code ?? `http_${response.status}`}): ${message}`,
      code,
    );
  }
}

const discoveredOrgIds = new Map<string, Promise<string>>();

async function resolveOrganizationId(config: CodewireBrowserConfig): Promise<{
  apiUrl: string;
  apiKey: string;
  orgId: string;
}> {
  const { apiUrl, apiKey, organizationId } = resolveConfig(config);
  if (organizationId) {
    return { apiUrl, apiKey, orgId: organizationId };
  }

  const cacheKey = `${apiUrl}\0${apiKey}`;
  let pending = discoveredOrgIds.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const data = await connectPost<{
        organizations?: Array<{ organization?: { id?: string } }>;
      }>(
        apiUrl,
        apiKey,
        'codewire.v1.OrganizationService/ListOrganizations',
        {},
        { deadlineMs: config.timeout ?? DEFAULT_DEADLINE_MS },
      );
      const orgs = data.organizations ?? [];
      if (orgs.length > 1) {
        throw new Error(
          'This Codewire credential belongs to multiple organizations. Set CODEWIRE_ORGANIZATION_ID or pass organizationId.',
        );
      }
      const orgId = orgs[0]?.organization?.id;
      if (!orgId) {
        throw new Error(
          'Could not auto-discover a Codewire organization for this API key. Set CODEWIRE_ORGANIZATION_ID or pass organizationId.',
        );
      }
      return orgId;
    })();
    pending.catch(() => discoveredOrgIds.delete(cacheKey));
    discoveredOrgIds.set(cacheKey, pending);
  }

  return { apiUrl, apiKey, orgId: await pending };
}

function mapProxyServer(proxies: CreateBrowserSessionOptions['proxies']): string | undefined {
  if (proxies === undefined || proxies === false) return undefined;
  if (proxies === true) {
    warnOnce(
      'proxies',
      'Codewire does not provide managed residential proxies; pass a custom unauthenticated proxy URL or omit proxies.',
    );
    return undefined;
  }
  if (!Array.isArray(proxies) || proxies.length === 0) return undefined;

  if (proxies.length > 1) {
    warnOnce('proxies', 'Codewire attaches one proxy per session; only the first entry is used.');
  }

  const [first] = proxies as ProxyConfig[];
  if (!first) return undefined;

  if (first.type !== 'custom') {
    warnOnce(
      'proxies',
      'Codewire does not provide managed proxies; only unauthenticated custom proxies are supported.',
    );
    return undefined;
  }
  if (first.username || first.password) {
    warnOnce(
      'proxies.auth',
      'Codewire does not support authenticated custom proxies yet; proxy ignored.',
    );
    return undefined;
  }
  if (first.domainPattern) {
    warnOnce(
      'proxies.domainPattern',
      'Codewire attaches a proxy to the whole session, so a domain-scoped proxy is not attached.',
    );
    return undefined;
  }
  return first.server?.trim() || undefined;
}

function buildCreateRequest(
  orgId: string,
  config: CodewireBrowserConfig,
  options: CodewireCreateBrowserSessionOptions | undefined,
  idempotencyKey: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { orgId, idempotencyKey };

  const headless = options?.headless ?? config.headless;
  if (headless !== undefined) {
    body.headless = headless;
  }

  if (!options) return body;

  if (options.viewport) {
    const { width, height } = options.viewport;
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error(`Codewire viewport dimensions must be positive numbers (got ${width}x${height})`);
    }
    body.viewportWidth = Math.round(width);
    body.viewportHeight = Math.round(height);
  }

  if (options.timeout !== undefined) {
    if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
      throw new Error(`Codewire timeout must be a positive number of seconds (got ${options.timeout})`);
    }
    body.timeoutSeconds = Math.ceil(options.timeout);
  } else if (options.keepAlive === true) {
    body.timeoutSeconds = KEEP_ALIVE_TIMEOUT_SECONDS;
  }

  if (options.keepAlive === false) {
    warnOnce(
      'keepAlive',
      'Codewire sessions stay alive until timeout or destroy(), not until CDP disconnect.',
    );
  }

  const proxyServer = mapProxyServer(options.proxies);
  if (proxyServer) {
    body.proxyServer = proxyServer;
  }

  if (options.userMetadata && Object.keys(options.userMetadata).length > 0) {
    body.labels = options.userMetadata;
  }

  if (options.stealth === true) {
    warnOnce('stealth', 'Codewire runs stock Chromium without stealth fingerprint spoofing.');
  }
  if (options.recording === true) {
    warnOnce('recording', 'Codewire does not support session replay recordings.');
  }
  if (options.logging === true) {
    warnOnce('logging', 'Codewire does not expose a separate browser session log stream.');
  }
  if (options.profileId) {
    warnOnce('profileId', 'Codewire does not support persistent browser profiles yet.');
  }
  if (options.extensionIds?.length) {
    warnOnce('extensionIds', 'Codewire does not support loading browser extensions yet.');
  }
  if (options.region) {
    warnOnce('region', 'Codewire schedules browser sessions in the organization default region.');
  }
  if (options.saveDownloads === true) {
    warnOnce('saveDownloads', 'Codewire does not expose a separate browser downloads API.');
  }

  return body;
}

interface CreateBrowserSessionResponse {
  session?: CodewireBrowserSession;
  connectUrl?: string;
}

interface GetBrowserSessionResponse {
  session?: CodewireBrowserSession;
  connectUrl?: string;
}

interface ListBrowserSessionsResponse {
  sessions?: CodewireBrowserSession[];
}

interface GetBrowserSessionConnectUrlResponse {
  connectUrl?: string;
}

/**
 * Create a Codewire browser provider instance.
 *
 * @example
 * ```ts
 * import { codewireBrowser } from '@computesdk/codewire-browser';
 * import { chromium } from 'playwright-core';
 *
 * const cw = codewireBrowser({ apiKey: process.env.CODEWIRE_API_KEY });
 * const session = await cw.session.create({ timeout: 300 });
 *
 * const browser = await chromium.connectOverCDP(session.connectUrl!);
 * try {
 *   const page = browser.contexts()[0]!.pages()[0]!;
 *   await page.goto('https://example.com');
 * } finally {
 *   await browser.close().catch(() => {});
 *   await session.destroy();
 * }
 * ```
 */
export const codewireBrowser = defineBrowserProvider<
  CodewireBrowserSession,
  CodewireBrowserConfig
>({
  name: 'codewire-browser',
  methods: {
    session: {
      create: async (config: CodewireBrowserConfig, options?: CreateBrowserSessionOptions) => {
        const { apiUrl, apiKey, orgId } = await resolveOrganizationId(config);
        const idempotencyKey = randomUUID();
        const body = buildCreateRequest(
          orgId,
          config,
          options as CodewireCreateBrowserSessionOptions | undefined,
          idempotencyKey,
        );

        const res = await connectPost<CreateBrowserSessionResponse>(
          apiUrl,
          apiKey,
          'codewire.v1.BrowserSessionService/CreateBrowserSession',
          body,
          { deadlineMs: config.timeout ?? CREATE_DEADLINE_MS, retry: true },
        );

        const session = res.session;
        if (!session?.sessionId || !res.connectUrl) {
          const leakedId = session?.sessionId;
          const cleanup = leakedId
            ? await connectPost(
                apiUrl,
                apiKey,
                'codewire.v1.BrowserSessionService/DestroyBrowserSession',
                { orgId, sessionId: leakedId },
                { deadlineMs: DEFAULT_DEADLINE_MS },
              ).then(
                () => `session ${leakedId} destroyed`,
                (err: unknown) =>
                  `session ${leakedId} could not be destroyed: ${err instanceof Error ? err.message : String(err)}`,
              )
            : 'no session id returned';
          throw Object.assign(
            new Error(
              `Codewire CreateBrowserSession response missing sessionId or connectUrl (${cleanup})`,
            ),
            { sessionId: leakedId, idempotencyKey },
          );
        }

        return {
          session,
          sessionId: session.sessionId,
          connectUrl: res.connectUrl,
          status: mapStatus(session.status),
        };
      },

      getById: async (config: CodewireBrowserConfig, sessionId: string) => {
        const { apiUrl, apiKey, orgId } = await resolveOrganizationId(config);
        try {
          const res = await connectPost<GetBrowserSessionResponse>(
            apiUrl,
            apiKey,
            'codewire.v1.BrowserSessionService/GetBrowserSession',
            { orgId, sessionId, includeConnectUrl: true },
            { deadlineMs: config.timeout ?? DEFAULT_DEADLINE_MS },
          );
          if (!res.session?.sessionId) {
            throw new Error(`Codewire GetBrowserSession response missing session for ${sessionId}`);
          }
          return {
            session: res.session,
            sessionId: res.session.sessionId,
            connectUrl: res.connectUrl ?? '',
            status: mapStatus(res.session.status),
          };
        } catch (error) {
          if (isNotFoundError(error)) return null;
          throw error;
        }
      },

      list: async (config: CodewireBrowserConfig) => {
        const { apiUrl, apiKey, orgId } = await resolveOrganizationId(config);
        const res = await connectPost<ListBrowserSessionsResponse>(
          apiUrl,
          apiKey,
          'codewire.v1.BrowserSessionService/ListBrowserSessions',
          { orgId, includeEnded: false },
          { deadlineMs: config.timeout ?? DEFAULT_DEADLINE_MS },
        );
        return (res.sessions ?? [])
          .filter((session) => Boolean(session.sessionId))
          .map((session) => ({
            session,
            sessionId: session.sessionId,
            status: mapStatus(session.status),
          }));
      },

      destroy: async (config: CodewireBrowserConfig, sessionId: string) => {
        const { apiUrl, apiKey, orgId } = await resolveOrganizationId(config);
        try {
          await connectPost(
            apiUrl,
            apiKey,
            'codewire.v1.BrowserSessionService/DestroyBrowserSession',
            { orgId, sessionId },
            { deadlineMs: config.timeout ?? DEFAULT_DEADLINE_MS },
          );
        } catch (error) {
          if (isNotFoundError(error)) return;
          throw error;
        }
      },

      getConnectUrl: async (config: CodewireBrowserConfig, sessionId: string) => {
        const { apiUrl, apiKey, orgId } = await resolveOrganizationId(config);
        const res = await connectPost<GetBrowserSessionConnectUrlResponse>(
          apiUrl,
          apiKey,
          'codewire.v1.BrowserSessionService/GetBrowserSessionConnectUrl',
          { orgId, sessionId },
          { deadlineMs: config.timeout ?? DEFAULT_DEADLINE_MS },
        );
        if (!res.connectUrl) {
          throw new Error(`Codewire session ${sessionId} did not return a connectUrl`);
        }
        return res.connectUrl;
      },
    },
  },
});
