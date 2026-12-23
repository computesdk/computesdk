/**
 * TinyFish Browser Provider - Factory-based Implementation
 *
 * Remote Chrome sessions via TinyBrowser (https://docs.tinyfish.ai/tinybrowser).
 * `POST /` creates a session and returns its CDP URL, `DELETE /{id}` ends it,
 * and `GET /runs` lists sessions. The CDP URL is only returned at creation, so
 * getById/getConnectUrl reuse the URL from a create in the same process.
 */

import { createHash } from 'node:crypto';
import { defineBrowserProvider } from '@computesdk/provider';

import type { CreateBrowserSessionOptions, ProxyConfig } from '@computesdk/provider';

const DEFAULT_BASE_URL = 'https://api.browser.tinyfish.ai';
/** Unset, TinyBrowser keeps an idle session for the account maximum. */
const DEFAULT_TIMEOUT_SECONDS = 300;
/** `GET /runs` takes a window of at most 31 days. */
const LIST_WINDOW_DAYS = 30;
const LIST_MAX_PAGES = 10;
/** Used for keepAlive without a timeout, as Steel and Kernel do. */
const KEEP_ALIVE_TIMEOUT_SECONDS = 3600;
/** Creation typically takes 10-30 s. */
const CREATE_TIMEOUT_MS = 90_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** A session as returned by `POST /`, or a record from `GET /runs`. */
export interface TinyFishBrowserSession {
  session_id: string;
  cdp_url?: string;
  base_url?: string;
  status?: 'running' | 'ended' | 'created';
  start_time?: string;
  end_time?: string | null;
  mode?: string;
}

/**
 * TinyFish-specific configuration options.
 */
export interface TinyFishConfig {
  /** TinyFish API key — falls back to TINYFISH_API_KEY env var */
  apiKey?: string;
  /** Override the API base URL — falls back to TINYFISH_BROWSER_URL env var */
  baseUrl?: string;
}

function resolveConfig(config: TinyFishConfig) {
  const apiKey = (
    config.apiKey || (typeof process !== 'undefined' && process.env?.TINYFISH_API_KEY) || ''
  ).trim();
  if (!apiKey) {
    throw new Error(
      `Missing TinyFish API key. Provide 'apiKey' in config or set TINYFISH_API_KEY environment variable. ` +
        `Get your API key from https://agent.tinyfish.ai/api-keys`,
    );
  }
  // fetch quotes an invalid header value, key included, in its error.
  if (!/^[!-~]+$/.test(apiKey)) {
    throw new Error('TinyFish API key contains spaces, control or non-ASCII characters');
  }
  const baseUrl = (
    config.baseUrl ||
    (typeof process !== 'undefined' && process.env?.TINYFISH_BROWSER_URL) ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  return { apiKey, baseUrl };
}

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/tinyfish] '${field}' is ignored: ${reason}`);
}

/** CDP URLs from create, by API key and sessionId. Same-process only. */
const connectUrls = new Map<string, string>();
/** Destroyed sessions; /runs can report them running for a short while. */
const destroyed = new Map<string, number>();
const DESTROYED_TTL_MS = 10 * 60 * 1000;
const DESTROYED_MAX = 1000;

function wasDestroyed(key: string): boolean {
  const at = destroyed.get(key);
  if (at === undefined) return false;
  if (Date.now() - at < DESTROYED_TTL_MS) return true;
  destroyed.delete(key);
  return false;
}

function markDestroyed(key: string): void {
  destroyed.delete(key);
  destroyed.set(key, Date.now());
  // Maps iterate in insertion order, so the first key is the oldest.
  while (destroyed.size > DESTROYED_MAX) destroyed.delete(destroyed.keys().next().value!);
}
const cacheKey = (apiKey: string, sessionId: string) =>
  `${createHash('sha256').update(apiKey).digest('hex')}:${sessionId}`;

function redact(body: string, apiKey: string): string {
  return body.split(apiKey).join('***');
}

class TinyFishHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(
  method: string,
  url: string,
  apiKey: string,
  body?: unknown,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T | undefined> {
  const r = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    method,
    headers: {
      'X-API-Key': apiKey,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  const text = await r.text();
  if (!r.ok) {
    const path = new URL(url).pathname;
    throw new TinyFishHttpError(
      r.status,
      `tinyfish ${method} ${path} ${r.status}: ${redact(text, apiKey).slice(0, 500)}`,
    );
  }
  return text ? (JSON.parse(text) as T) : undefined;
}

function mapProxies(proxies: CreateBrowserSessionOptions['proxies']): Record<string, unknown> | undefined {
  if (proxies === undefined || proxies === true) return undefined;
  if (proxies === false) return { enabled: false };
  if (proxies.length === 0) return undefined;
  if (proxies.length > 1) warnOnce('proxies', 'TinyBrowser takes one proxy per session; the first is used.');
  const proxy: ProxyConfig = proxies[0]!;
  if (proxy.type === 'custom') {
    if (!proxy.server) throw new Error("A custom proxy needs 'server'");
    if (proxy.geolocation || proxy.domainPattern) {
      warnOnce('proxies.custom', 'A custom proxy is used as given; geolocation and domainPattern are ignored.');
    }
    return {
      type: 'custom',
      url: proxy.server,
      ...(proxy.username ? { username: proxy.username } : {}),
      ...(proxy.password ? { password: proxy.password } : {}),
    };
  }
  if (proxy.type !== 'residential') {
    warnOnce('proxies.type', `TinyBrowser's own proxy is residential; '${proxy.type}' is sent as residential.`);
  }
  if (proxy.geolocation?.state || proxy.geolocation?.city) {
    warnOnce('proxies.geolocation', 'TinyBrowser targets a country only; state and city are ignored.');
  }
  if (proxy.domainPattern) {
    warnOnce('proxies.domainPattern', 'TinyBrowser routes the whole session through one proxy.');
  }
  return proxy.geolocation?.country
    ? { type: 'tinyfish', country_code: proxy.geolocation.country.toUpperCase() }
    : { type: 'tinyfish' };
}

/**
 * Map ComputeSDK session options to TinyBrowser create params. TinyBrowser
 * documents only `url`, `timeout_seconds` and `proxy_config`.
 */
export function mapSessionOptions(options?: CreateBrowserSessionOptions): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const timeout =
    options?.timeout ?? (options?.keepAlive ? KEEP_ALIVE_TIMEOUT_SECONDS : DEFAULT_TIMEOUT_SECONDS);
  if (!Number.isFinite(timeout)) throw new Error('timeout must be a finite number of seconds');
  const seconds = Math.min(86400, Math.max(5, Math.round(timeout)));
  if (seconds !== timeout) warnOnce('timeout', `TinyBrowser takes 5-86400 s; ${timeout} is sent as ${seconds}.`);
  params.timeout_seconds = seconds;

  const proxy = mapProxies(options?.proxies);
  if (proxy) params.proxy_config = proxy;
  if (!options) return params;

  if (options.viewport) warnOnce('viewport', 'Set the viewport from the CDP client (e.g. page.setViewportSize).');
  if (options.recording === true) warnOnce('recording', 'TinyBrowser has no recording toggle.');
  if (options.logging === true) warnOnce('logging', 'TinyBrowser has no logging toggle.');
  if (options.stealth === true) warnOnce('stealth', 'TinyBrowser has no stealth toggle.');
  if (options.profileId !== undefined) {
    warnOnce('profileId', 'Direct TinyBrowser sessions are isolated; TinyProfiles are a TinyAgent feature.');
  }
  if (options.extensionIds && options.extensionIds.length > 0) {
    warnOnce('extensionIds', 'TinyBrowser does not load extensions.');
  }
  if (options.region !== undefined) {
    warnOnce('region', "Pick the exit country with proxies[0].geolocation.country instead.");
  }
  if (options.userMetadata && Object.keys(options.userMetadata).length > 0) {
    warnOnce('userMetadata', 'TinyBrowser does not store session metadata.');
  }
  if (options.saveDownloads === true) warnOnce('saveDownloads', 'TinyBrowser has no downloads API.');
  return params;
}

function mapStatus(status?: string): 'created' | 'running' | 'completed' {
  if (status === 'running') return 'running';
  if (status === 'ended') return 'completed';
  return 'created';
}

interface RunsPage {
  items: TinyFishBrowserSession[];
  next_cursor: string | null;
  has_more: boolean;
}

async function listRuns(
  baseUrl: string,
  apiKey: string,
): Promise<TinyFishBrowserSession[]> {
  const now = Date.now();
  const sessions: TinyFishBrowserSession[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < LIST_MAX_PAGES; page++) {
    const url = new URL(`${baseUrl}/runs`);
    url.searchParams.set('start_after', new Date(now - LIST_WINDOW_DAYS * 86400000).toISOString());
    url.searchParams.set('end_before', new Date(now + 86400000).toISOString());
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const result = await request<RunsPage>('GET', url.toString(), apiKey);
    sessions.push(...(result?.items ?? []));
    if (!result?.has_more || !result.next_cursor) break;
    cursor = result.next_cursor;
  }
  return sessions;
}

/**
 * Create a TinyFish browser provider instance.
 *
 * @example
 * ```ts
 * import { tinyfish } from '@computesdk/tinyfish';
 * import { chromium } from 'playwright-core';
 *
 * const tf = tinyfish({ apiKey: process.env.TINYFISH_API_KEY });
 * const session = await tf.session.create();
 * const browser = await chromium.connectOverCDP(session.connectUrl);
 * const page = browser.contexts()[0].pages()[0];
 * await page.goto('https://example.com');
 * await session.destroy();
 * ```
 */
export const tinyfish = defineBrowserProvider<TinyFishBrowserSession, TinyFishConfig>({
  name: 'tinyfish',
  methods: {
    session: {
      create: async (config: TinyFishConfig, options?: CreateBrowserSessionOptions) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const session = await request<TinyFishBrowserSession>(
          'POST',
          `${baseUrl}/`,
          apiKey,
          mapSessionOptions(options),
          CREATE_TIMEOUT_MS,
        );
        if (!session?.session_id || !session.cdp_url) {
          throw new Error('tinyfish create: response is missing session_id or cdp_url');
        }
        connectUrls.set(cacheKey(apiKey, session.session_id), session.cdp_url);
        return {
          session: { ...session, status: 'running' as const },
          sessionId: session.session_id,
          connectUrl: session.cdp_url,
          status: 'running' as const,
        };
      },

      getById: async (config: TinyFishConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        if (wasDestroyed(cacheKey(apiKey, sessionId))) return null;
        const url = new URL(`${baseUrl}/usage`);
        url.searchParams.set('session_id', sessionId);
        url.searchParams.set('limit', '1');
        const usage = await request<{ items?: TinyFishBrowserSession[] }>('GET', url.toString(), apiKey);
        const connectUrl = connectUrls.get(cacheKey(apiKey, sessionId));
        const found = usage?.items?.find((s) => s.session_id === sessionId);
        if (!found) {
          // A session this process just created may not be recorded yet.
          return connectUrl
            ? { session: { session_id: sessionId, status: 'running' as const }, sessionId, connectUrl, status: 'running' as const }
            : null;
        }
        if (!connectUrl) {
          if (found.status === 'ended') return null;
          throw new Error(
            `tinyfish getById: ${sessionId} exists (${found.status ?? 'unknown status'}), but TinyBrowser returns its CDP URL only from the create call in that process`,
          );
        }
        return { session: found, sessionId, connectUrl, status: mapStatus(found.status) };
      },

      list: async (config: TinyFishConfig) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const runs = await listRuns(baseUrl, apiKey);
        for (const s of runs) {
          if (s.status !== 'ended') continue;
          connectUrls.delete(cacheKey(apiKey, s.session_id));
          destroyed.delete(cacheKey(apiKey, s.session_id));
        }
        return runs
          .filter((s) => s.status !== 'ended' && !wasDestroyed(cacheKey(apiKey, s.session_id)))
          .map((s) => ({
            session: s,
            sessionId: s.session_id,
            ...(connectUrls.has(cacheKey(apiKey, s.session_id))
              ? { connectUrl: connectUrls.get(cacheKey(apiKey, s.session_id))! }
              : {}),
            status: mapStatus(s.status),
          }));
      },

      destroy: async (config: TinyFishConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        // An ended session returns 204; 404 means unknown or another key's.
        // A 404 for a session this key created means it is already gone.
        const key = cacheKey(apiKey, sessionId);
        try {
          await request('DELETE', `${baseUrl}/${encodeURIComponent(sessionId)}`, apiKey);
        } catch (error) {
          const gone = error instanceof TinyFishHttpError && error.status === 404 && connectUrls.has(key);
          if (!gone) throw error;
        }
        connectUrls.delete(key);
        markDestroyed(key);
      },

      getConnectUrl: async (config: TinyFishConfig, sessionId: string) => {
        const { apiKey } = resolveConfig(config);
        const connectUrl = connectUrls.get(cacheKey(apiKey, sessionId));
        if (!connectUrl) {
          throw new Error(
            `tinyfish getConnectUrl: no CDP URL for ${sessionId}; TinyBrowser returns it only from the create call in this process`,
          );
        }
        return connectUrl;
      },
    },
  },
});
