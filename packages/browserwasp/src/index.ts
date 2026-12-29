/**
 * browserWasp Browser Provider - Factory-based Implementation
 *
 * In-country cloud browsers for AI agents (https://browserwasp.com). browserWasp's REST API returns
 * an authenticated CDP websocket URL (`connectUrl`) when a session is created, and again whenever a
 * running session is looked up by ID, so `chromium.connectOverCDP` works with no extra step. Every
 * browser starts with a default context and an open page, and stealth is always on.
 */

import { defineBrowserProvider } from '@computesdk/provider';

import type { CreateBrowserSessionOptions, ProxyConfig } from '@computesdk/provider';

/** A browserWasp session as the REST API returns it (the fields this provider reads). */
export interface BrowserWaspSession {
  id: string;
  status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'TIMED_OUT' | 'ERROR';
  region?: string;
  projectId?: string;
  createdAt?: string;
  expiresAt?: string;
  endReason?: string | null;
  userMetadata?: Record<string, unknown>;
  /** Present on create, and on lookup while the session runs; null while starting or once ended. */
  connectUrl?: string | null;
}

/**
 * browserWasp-specific configuration options.
 */
export interface BrowserWaspConfig {
  /** browserWasp API key — falls back to the BROWSERWASP_API_KEY env var. */
  apiKey?: string;
  /** API base URL — falls back to BROWSERWASP_BASE_URL, then the public endpoint. */
  baseUrl?: string;
}

export const DEFAULT_BASE_URL = 'https://api.browserwasp.aqumenlab.com';

/**
 * Session options: ComputeSDK's, plus `headless`, which some callers (ComputeSDK's benchmarks
 * among them) send. browserWasp always runs a full browser on a virtual display, because a
 * headless browser is easy for sites to detect, so `headless` is accepted and ignored.
 */
export interface BrowserWaspSessionOptions extends CreateBrowserSessionOptions {
  headless?: boolean;
}

/** The most active sessions `list` reads (the API pages 100 at a time). */
const LIST_LIMIT = 1000;

function resolveConfig(config: BrowserWaspConfig) {
  const apiKey =
    config.apiKey || (typeof process !== 'undefined' && process.env?.BROWSERWASP_API_KEY) || '';
  if (!apiKey) {
    throw new Error(
      `Missing browserWasp API key. Provide 'apiKey' in config or set BROWSERWASP_API_KEY environment variable. ` +
        `Get your API key from the browserWasp dashboard: https://app.browserwasp.aqumenlab.com (API keys).`,
    );
  }
  const baseUrl = (
    config.baseUrl ||
    (typeof process !== 'undefined' && process.env?.BROWSERWASP_BASE_URL) ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  return { apiKey, baseUrl };
}

function headers(apiKey: string): Record<string, string> {
  return { 'X-BW-API-Key': apiKey, 'Content-Type': 'application/json' };
}

/** Encode a session id before interpolating it into a request path so it can't alter the route. */
function enc(sessionId: string): string {
  return encodeURIComponent(sessionId);
}

/** An error carrying the API's status, code and message (never the request's key). */
export class BrowserWaspError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(`browserwasp ${operation} ${status}${code ? ` ${code}` : ''}: ${message}`);
    this.name = 'BrowserWaspError';
  }
}

async function apiError(operation: string, r: Response): Promise<BrowserWaspError> {
  const text = await r.text();
  try {
    const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
    return new BrowserWaspError(operation, r.status, body.error?.code, body.error?.message ?? text);
  } catch {
    return new BrowserWaspError(operation, r.status, undefined, text);
  }
}

function mapStatus(
  status: BrowserWaspSession['status'],
): 'created' | 'running' | 'completed' | 'failed' | 'timed_out' {
  switch (status) {
    case 'RUNNING':
      return 'running';
    case 'COMPLETED':
      return 'completed';
    case 'TIMED_OUT':
      return 'timed_out';
    case 'ERROR':
      return 'failed';
    default:
      return 'created';
  }
}

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/browserwasp] '${field}' is ignored: ${reason}`);
}

/** browserWasp's proxy entries (see the API's Create a session, `proxies`). */
type BrowserWaspProxy =
  | {
      type: 'browserwasp';
      geolocation?: { country?: string; state?: string; city?: string };
      domainPattern?: string;
    }
  | { type: 'external'; server: string; username?: string; password?: string; domainPattern?: string };

function mapProxy(p: ProxyConfig): BrowserWaspProxy | undefined {
  if (p.type === 'custom') {
    if (!p.server) {
      warnOnce('proxies.server', "a 'custom' proxy needs a server URL; that entry is skipped");
      return undefined;
    }
    return {
      type: 'external',
      server: p.server,
      ...(p.username ? { username: p.username } : {}),
      ...(p.password ? { password: p.password } : {}),
      ...(p.domainPattern ? { domainPattern: p.domainPattern } : {}),
    };
  }
  if (p.type !== 'residential') {
    warnOnce(
      `proxies.type.${p.type}`,
      `browserWasp's managed proxies are residential; a '${p.type}' entry uses a residential IP instead`,
    );
  }
  const geo = p.geolocation;
  const geolocation =
    geo && (geo.country || geo.state || geo.city)
      ? {
          ...(geo.country ? { country: geo.country.toUpperCase() } : {}),
          ...(geo.state ? { state: geo.state.toUpperCase() } : {}),
          ...(geo.city ? { city: geo.city.toUpperCase().replace(/\s+/g, '_') } : {}),
        }
      : undefined;
  return {
    type: 'browserwasp',
    ...(geolocation ? { geolocation } : {}),
    ...(p.domainPattern ? { domainPattern: p.domainPattern } : {}),
  };
}

/**
 * Maps ComputeSDK's session options onto browserWasp's Create a session body. Options browserWasp
 * can't express are warned about once and skipped, never sent.
 */
export function mapSessionOptions(options: BrowserWaspSessionOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const browserSettings: Record<string, unknown> = {};

  if (options.proxies === true) body.proxies = true;
  else if (Array.isArray(options.proxies) && options.proxies.length > 0) {
    const proxies = options.proxies.map(mapProxy).filter((p): p is BrowserWaspProxy => !!p);
    if (proxies.length > 0) body.proxies = proxies;
  }
  if (options.viewport) {
    browserSettings.viewport = { width: options.viewport.width, height: options.viewport.height };
  }
  if (options.timeout !== undefined) body.timeout = options.timeout;
  if (options.keepAlive !== undefined) body.keepAlive = options.keepAlive;
  if (options.recording !== undefined) browserSettings.recordSession = options.recording;
  if (options.logging !== undefined) browserSettings.logSession = options.logging;
  if (options.stealth === false) {
    warnOnce('stealth', "browserWasp's stealth is always on and can't be turned off");
  }
  if (options.headless === true) {
    warnOnce('headless', 'browserWasp always runs a full browser on a virtual display, for stealth');
  }
  if (options.profileId) browserSettings.context = { id: options.profileId, persist: true };
  if (options.extensionIds && options.extensionIds.length > 0) {
    warnOnce('extensionIds', "browserWasp doesn't load Chrome extensions yet");
  }
  if (options.region) body.region = options.region;
  if (options.userMetadata) body.userMetadata = options.userMetadata;
  if (options.saveDownloads) {
    warnOnce('saveDownloads', "browserWasp doesn't keep downloaded files for retrieval yet");
  }

  if (Object.keys(browserSettings).length > 0) body.browserSettings = browserSettings;
  return body;
}

async function lookup(apiKey: string, baseUrl: string, sessionId: string) {
  const r = await fetch(`${baseUrl}/v1/sessions/${enc(sessionId)}`, { headers: headers(apiKey) });
  if (r.status === 404) return null;
  if (!r.ok) throw await apiError('getById', r);
  return (await r.json()) as BrowserWaspSession;
}

/**
 * Create a browserWasp browser provider instance.
 *
 * @example
 * ```ts
 * import { browserwasp } from '@computesdk/browserwasp';
 * import { chromium } from 'playwright-core';
 *
 * const bw = browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY });
 * const s = await bw.session.create({ region: 'us-east-1' });
 * const browser = await chromium.connectOverCDP(s.connectUrl!);
 * const page = browser.contexts()[0].pages()[0];
 * await page.goto('https://example.com');
 * await bw.session.destroy(s.sessionId);
 * ```
 */
export const browserwasp = defineBrowserProvider<BrowserWaspSession, BrowserWaspConfig>({
  name: 'browserwasp',
  methods: {
    session: {
      create: async (config: BrowserWaspConfig, options?: BrowserWaspSessionOptions) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/sessions`, {
          method: 'POST',
          headers: headers(apiKey),
          body: JSON.stringify(mapSessionOptions(options)),
        });
        if (!r.ok) throw await apiError('create', r);
        const s = (await r.json()) as BrowserWaspSession;
        if (!s.id || !s.connectUrl) {
          throw new Error('browserwasp create: the response has no id or connectUrl');
        }
        return { session: s, sessionId: s.id, connectUrl: s.connectUrl, status: mapStatus(s.status) };
      },

      getById: async (config: BrowserWaspConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        // 404 means no such session (or not this key's project) — a null return, not an error.
        const s = await lookup(apiKey, baseUrl, sessionId);
        if (!s) return null;
        // A running session's lookup carries its connectUrl. One that has ended (or, briefly,
        // is still starting) has none: the contract wants a string, so it gets an empty one, and
        // `status` says why. getConnectUrl throws for such a session instead.
        return {
          session: s,
          sessionId: s.id,
          connectUrl: s.connectUrl ?? '',
          status: mapStatus(s.status),
        };
      },

      list: async (config: BrowserWaspConfig) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        // Active sessions only, newest first, following the cursor across pages. List entries
        // carry no connectUrl; callers use getConnectUrl(sessionId).
        const out: BrowserWaspSession[] = [];
        for (const status of ['RUNNING', 'PENDING'] as const) {
          if (out.length >= LIST_LIMIT) break;
          let cursor: string | null = null;
          do {
            const q = new URLSearchParams({ status, limit: '100' });
            if (cursor) q.set('cursor', cursor);
            const r = await fetch(`${baseUrl}/v1/sessions?${q}`, { headers: headers(apiKey) });
            // Surface failures (e.g. auth) rather than masking them as an empty list.
            if (!r.ok) throw await apiError('list', r);
            const page = (await r.json()) as { data: BrowserWaspSession[]; nextCursor: string | null };
            out.push(...page.data);
            cursor = page.nextCursor;
          } while (cursor && out.length < LIST_LIMIT);
        }
        return out.map((s) => ({ session: s, sessionId: s.id, status: mapStatus(s.status) }));
      },

      destroy: async (config: BrowserWaspConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/sessions/${enc(sessionId)}`, {
          method: 'POST',
          headers: headers(apiKey),
          body: JSON.stringify({ status: 'REQUEST_RELEASE' }),
        });
        // Releasing a session that's gone (404) or already ended (409 session_not_running) is a
        // no-op; surface anything else so callers can detect e.g. a bad key or a leaked session.
        if (!r.ok && r.status !== 404 && r.status !== 409) throw await apiError('destroy', r);
      },

      getConnectUrl: async (config: BrowserWaspConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const s = await lookup(apiKey, baseUrl, sessionId);
        if (!s) throw new Error(`browserwasp getConnectUrl: no session ${sessionId}`);
        if (!s.connectUrl) {
          throw new Error(
            `browserwasp getConnectUrl: session ${sessionId} is ${s.status}; only a running session can be connected to`,
          );
        }
        return s.connectUrl;
      },
    },
  },
});

// ─── Session downloads ───────────────────────────────────────────────────────

/** One file a session's page downloaded, as GET /v1/sessions/{id}/downloads lists it. */
export interface BrowserWaspDownload {
  name: string;
  size: number;
  modifiedAt: string;
}

/**
 * The files a session's pages downloaded, oldest first. Every download is saved in the remote
 * browser's Downloads folder under the site's name (whatever folder a CDP client asked for), so a
 * plain `page.click` on a download link is listed here once it finishes. Works while the session
 * runs and for an hour after it ends.
 */
export async function listSessionDownloads(
  config: BrowserWaspConfig,
  sessionId: string,
): Promise<BrowserWaspDownload[]> {
  const { apiKey, baseUrl } = resolveConfig(config);
  const r = await fetch(`${baseUrl}/v1/sessions/${enc(sessionId)}/downloads`, { headers: headers(apiKey) });
  if (!r.ok) throw await apiError('listSessionDownloads', r);
  const body = (await r.json()) as { data?: BrowserWaspDownload[] };
  return body.data ?? [];
}

/** One of a session's downloads, by its name from listSessionDownloads. */
export async function readSessionDownload(
  config: BrowserWaspConfig,
  sessionId: string,
  name: string,
): Promise<Buffer> {
  const { apiKey, baseUrl } = resolveConfig(config);
  const r = await fetch(
    `${baseUrl}/v1/sessions/${enc(sessionId)}/downloads/${encodeURIComponent(name)}`,
    { headers: { 'X-BW-API-Key': apiKey } },
  );
  if (!r.ok) throw await apiError('readSessionDownload', r);
  return Buffer.from(await r.arrayBuffer());
}

/**
 * Every file a session's pages downloaded, with its bytes.
 *
 * @example
 * ```ts
 * const download = page.waitForEvent('download');
 * await page.click('a[href$="some-file.txt"]');
 * await download;
 * const files = await fetchSessionDownloads({ apiKey }, session.sessionId);
 * // [{ name: 'some-file.txt', bytes: <Buffer ...> }]
 * ```
 */
export async function fetchSessionDownloads(
  config: BrowserWaspConfig,
  sessionId: string,
): Promise<{ name: string; bytes: Buffer }[]> {
  const files: { name: string; bytes: Buffer }[] = [];
  for (const { name } of await listSessionDownloads(config, sessionId)) {
    files.push({ name, bytes: await readSessionDownload(config, sessionId, name) });
  }
  return files;
}
