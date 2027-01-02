/**
 * Serpbit Browser Provider - Factory-based Implementation
 *
 * Serpbit Browser API (https://serpbit.com/browser-api/): full Chrome on a virtual display, a residential
 * exit in the country you pick, and a CAPTCHA solver for Turnstile and reCAPTCHA v2. Creating a session
 * returns an authenticated CDP websocket URL, and looking up a running session by ID returns it again,
 * so `chromium.connectOverCDP` works with no extra step. Every browser starts with a default context
 * and an open page.
 */

import { defineBrowserProvider } from '@computesdk/provider';

import type {
  BrowserProfile,
  CreateBrowserProfileOptions,
  CreateBrowserSessionOptions,
  ProxyConfig,
} from '@computesdk/provider';

/** A Serpbit session as the API returns it (the fields this provider reads). */
export interface SerpbitSession {
  id: string;
  state: 'starting' | 'active' | 'ended';
  country?: string;
  engine?: string;
  platform?: string;
  ttl_s?: number;
  created_at?: string;
  started_at?: string;
  ended_at?: string;
  end_reason?: string | null;
  expires_at?: string;
  profile?: string;
  /** Present on create, and on lookup while the session is active. */
  ws_url?: string;
  cdp_url?: string;
  /** The session's screen in a browser; a person can take control (a login, a CAPTCHA). */
  live_url?: string;
  proxy_bytes?: number;
  billed_bytes?: number;
}

/** A saved Serpbit profile: cookies, storage and logins kept between sessions. */
interface SerpbitProfile {
  id: string;
  name?: string;
  engine?: string;
  platform?: string;
  country?: string;
  created_at?: string;
}

/**
 * Serpbit-specific configuration options.
 */
export interface SerpbitConfig {
  /** Serpbit API key: falls back to the SERPBIT_API_KEY env var. */
  apiKey?: string;
  /** API base URL: falls back to SERPBIT_BASE_URL, then the public endpoint. */
  baseUrl?: string;
}

export const DEFAULT_BASE_URL = 'https://api.serpbit.com';

/**
 * Session options: ComputeSDK's, plus Serpbit's own. `headless` is accepted because some callers
 * (ComputeSDK's benchmarks among them) send it; Serpbit always runs a full browser, so it is ignored.
 */
export interface SerpbitSessionOptions extends CreateBrowserSessionOptions {
  headless?: boolean;
  /** Exit country, two letters (default `us`). `proxies[].geolocation.country` sets it too. */
  country?: string;
  /** Device the browser presents: `linux` (default), `windows` or `macos`. */
  platform?: 'linux' | 'windows' | 'macos';
  /** The site the session is for: Serpbit then picks the platform measured to pass it. */
  site?: string;
  /** Resource types not to load, e.g. `['image', 'media']`, to save traffic. */
  block?: string[];
  /** Solve a Turnstile or reCAPTCHA v2 widget that stays unsolved (default true, billed per solve). */
  solveCaptchas?: boolean;
  /** With `profileId`: save the profile back when the session ends (default true). */
  persistProfile?: boolean;
}

function resolveConfig(config: SerpbitConfig) {
  const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.SERPBIT_API_KEY) || '';
  if (!apiKey) {
    throw new Error(
      `Missing Serpbit API key. Provide 'apiKey' in config or set SERPBIT_API_KEY environment variable. ` +
        `Get your API key from the Serpbit dashboard: https://app.serpbit.com`,
    );
  }
  const baseUrl = (
    config.baseUrl ||
    (typeof process !== 'undefined' && process.env?.SERPBIT_BASE_URL) ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  return { apiKey, baseUrl };
}

function headers(apiKey: string): Record<string, string> {
  return { 'X-API-Key': apiKey, 'Content-Type': 'application/json' };
}

/** Encode an id before putting it into a request path, so it can't change the route. */
function enc(id: string): string {
  return encodeURIComponent(id);
}

/** An error carrying the API's status, code and message (never the request's key). */
export class SerpbitError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(`serpbit ${operation} ${status}${code ? ` ${code}` : ''}: ${message}`);
    this.name = 'SerpbitError';
  }
}

async function apiError(operation: string, r: Response): Promise<SerpbitError> {
  const text = await r.text();
  try {
    const body = JSON.parse(text) as { error?: string; message?: string };
    return new SerpbitError(operation, r.status, body.error, body.message ?? text);
  } catch {
    return new SerpbitError(operation, r.status, undefined, text);
  }
}

export function mapStatus(s: Pick<SerpbitSession, 'state' | 'end_reason'>): 'created' | 'running' | 'completed' | 'failed' | 'timed_out' {
  switch (s.state) {
    case 'active':
      return 'running';
    case 'ended':
      switch (s.end_reason) {
        case 'ttl':
          return 'timed_out';
        case 'start_failed':
        case 'start_lost':
        case 'lost':
        case 'memory':
          return 'failed';
        default:
          return 'completed';
      }
    default:
      return 'created';
  }
}

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/serpbit] '${field}' is ignored: ${reason}`);
}

function countryOf(proxies: ProxyConfig[]): string | undefined {
  for (const p of proxies) {
    if (p.type === 'custom') {
      warnOnce('proxies.custom', 'Serpbit sessions go out through its own residential exits, not your proxy');
      continue;
    }
    if (p.type !== 'residential') {
      warnOnce(`proxies.type.${p.type}`, `Serpbit's exits are residential; a '${p.type}' entry uses a residential IP`);
    }
    if (p.geolocation?.state || p.geolocation?.city) {
      warnOnce('proxies.geolocation', 'Serpbit picks the exit by country only');
    }
    if (p.domainPattern) {
      warnOnce('proxies.domainPattern', 'all of a session goes out through one exit');
    }
    if (p.geolocation?.country) return p.geolocation.country.toLowerCase();
  }
  return undefined;
}

/**
 * Maps ComputeSDK's session options onto Serpbit's create body. Options Serpbit can't express are
 * warned about once and skipped, never sent. The body always asks for a CDP client, so the session
 * is Chrome.
 */
export function mapSessionOptions(options: SerpbitSessionOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { client: 'cdp' };

  if (options.proxies === false) {
    warnOnce('proxies', 'every Serpbit session goes out through a residential exit');
  }
  // Scan the proxies even when country is set, so the settings they drop still warn.
  const proxyCountry = Array.isArray(options.proxies) ? countryOf(options.proxies) : undefined;
  const country = options.country ?? proxyCountry;
  if (country) body.country = country.toLowerCase();
  if (options.platform) body.platform = options.platform;
  if (options.site) body.site = options.site;
  if (options.block && options.block.length > 0) body.block = options.block;
  if (options.solveCaptchas !== undefined) body.solve_captchas = options.solveCaptchas;
  if (options.timeout !== undefined) body.ttl_s = options.timeout;
  if (options.profileId) {
    body.profile = options.profileId;
    if (options.persistProfile === false) body.persist = false;
  }

  if (options.viewport) {
    warnOnce('viewport', 'each session draws a real device screen; resize the page with Playwright if needed');
  }
  if (options.keepAlive === false) {
    warnOnce('keepAlive', 'a session lives until destroy, its timeout, or 10 minutes without a client');
  }
  if (options.recording) warnOnce('recording', "Serpbit doesn't record sessions; live_url shows the screen");
  if (options.logging) warnOnce('logging', "Serpbit doesn't keep session logs");
  if (options.stealth === false) warnOnce('stealth', 'stealth is always on and cannot be turned off');
  if (options.headless === true) warnOnce('headless', 'Serpbit always runs a full browser on a virtual display');
  if (options.extensionIds && options.extensionIds.length > 0) {
    warnOnce('extensionIds', "Serpbit doesn't load Chrome extensions");
  }
  if (options.region) warnOnce('region', "Serpbit picks the exit by country: use 'country' or proxies[].geolocation");
  if (options.userMetadata) warnOnce('userMetadata', "Serpbit doesn't store session metadata");
  if (options.saveDownloads) warnOnce('saveDownloads', "Serpbit doesn't keep downloaded files");

  return body;
}

async function lookup(apiKey: string, baseUrl: string, sessionId: string) {
  const r = await fetch(`${baseUrl}/v1/browser/sessions/${enc(sessionId)}`, { headers: headers(apiKey) });
  if (r.status === 404) return null;
  if (!r.ok) throw await apiError('getById', r);
  return (await r.json()) as SerpbitSession;
}

function connectUrlOf(s: SerpbitSession): string | undefined {
  return s.ws_url || s.cdp_url || undefined;
}

function toProfile(p: SerpbitProfile): BrowserProfile {
  return {
    profileId: p.id,
    ...(p.name ? { name: p.name } : {}),
    ...(p.created_at ? { createdAt: new Date(p.created_at) } : {}),
    metadata: { engine: p.engine, platform: p.platform, country: p.country },
  };
}

/**
 * Create a Serpbit browser provider instance.
 *
 * @example
 * ```ts
 * import { serpbit } from '@computesdk/serpbit';
 * import { chromium } from 'playwright-core';
 *
 * const sb = serpbit({ apiKey: process.env.SERPBIT_API_KEY });
 * const options: SerpbitSessionOptions = { country: 'de' };
 * const s = await sb.session.create(options);
 * const browser = await chromium.connectOverCDP(s.connectUrl!);
 * const page = browser.contexts()[0].pages()[0];
 * await page.goto('https://example.com');
 * await sb.session.destroy(s.sessionId);
 * ```
 */
export const serpbit = defineBrowserProvider<SerpbitSession, SerpbitConfig>({
  name: 'serpbit',
  methods: {
    session: {
      create: async (config: SerpbitConfig, options?: SerpbitSessionOptions) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/browser/sessions`, {
          method: 'POST',
          headers: headers(apiKey),
          body: JSON.stringify(mapSessionOptions(options)),
        });
        if (!r.ok) throw await apiError('create', r);
        const s = (await r.json()) as SerpbitSession;
        const connectUrl = connectUrlOf(s);
        if (!s.id || !connectUrl) {
          // The session may already exist: end it so it does not run until its TTL.
          if (s.id) {
            await fetch(`${baseUrl}/v1/browser/sessions/${enc(s.id)}`, {
              method: 'DELETE',
              headers: headers(apiKey),
            }).catch(() => {});
          }
          throw new Error('serpbit create: the response has no id or connect URL');
        }
        return { session: s, sessionId: s.id, connectUrl, status: mapStatus(s) };
      },

      getById: async (config: SerpbitConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const s = await lookup(apiKey, baseUrl, sessionId);
        if (!s) return null;
        // An ended session has no connect URL: the contract wants a string, so it gets an empty
        // one, and `status` says why. getConnectUrl throws for such a session instead.
        return { session: s, sessionId: s.id, connectUrl: connectUrlOf(s) ?? '', status: mapStatus(s) };
      },

      list: async (config: SerpbitConfig) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        // Open sessions only; list entries carry no connect URL (use getConnectUrl).
        const r = await fetch(`${baseUrl}/v1/browser/sessions`, { headers: headers(apiKey) });
        if (!r.ok) throw await apiError('list', r);
        const { sessions } = (await r.json()) as { sessions: SerpbitSession[] };
        return (sessions ?? []).map((s) => ({ session: s, sessionId: s.id, status: mapStatus(s) }));
      },

      destroy: async (config: SerpbitConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/browser/sessions/${enc(sessionId)}`, {
          method: 'DELETE',
          headers: headers(apiKey),
        });
        // Ending a session that is gone (404) is a no-op; an ended one answers 200.
        if (!r.ok && r.status !== 404) throw await apiError('destroy', r);
      },

      getConnectUrl: async (config: SerpbitConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const s = await lookup(apiKey, baseUrl, sessionId);
        if (!s) throw new Error(`serpbit getConnectUrl: no session ${sessionId}`);
        const url = connectUrlOf(s);
        if (!url) {
          throw new Error(`serpbit getConnectUrl: session ${sessionId} is ${s.state}; only an active session can be connected to`);
        }
        return url;
      },
    },

    profile: {
      create: async (config: SerpbitConfig, options?: CreateBrowserProfileOptions) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const meta = options?.metadata ?? {};
        const r = await fetch(`${baseUrl}/v1/browser/profiles`, {
          method: 'POST',
          headers: headers(apiKey),
          body: JSON.stringify({
            ...(options?.name ? { name: options.name } : {}),
            ...(meta.platform ? { platform: meta.platform } : {}),
            ...(meta.country ? { country: meta.country.toLowerCase() } : {}),
          }),
        });
        if (!r.ok) throw await apiError('profile.create', r);
        return toProfile((await r.json()) as SerpbitProfile);
      },

      get: async (config: SerpbitConfig, profileId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/browser/profiles/${enc(profileId)}`, { headers: headers(apiKey) });
        if (r.status === 404) return null;
        if (!r.ok) throw await apiError('profile.get', r);
        return toProfile((await r.json()) as SerpbitProfile);
      },

      list: async (config: SerpbitConfig) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/browser/profiles`, { headers: headers(apiKey) });
        if (!r.ok) throw await apiError('profile.list', r);
        const { profiles } = (await r.json()) as { profiles: SerpbitProfile[] };
        return (profiles ?? []).map(toProfile);
      },

      delete: async (config: SerpbitConfig, profileId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const r = await fetch(`${baseUrl}/v1/browser/profiles/${enc(profileId)}`, {
          method: 'DELETE',
          headers: headers(apiKey),
        });
        if (!r.ok && r.status !== 404) throw await apiError('profile.delete', r);
      },
    },
  },
});
