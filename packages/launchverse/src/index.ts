/**
 * LaunchVerse Orbit Browser Provider - Factory-based Implementation
 *
 * Cloud Google Chrome sessions via LaunchVerse Orbit (https://launchverse.app).
 * `POST /api/v1/browsers` claims from a warm container pool and returns an authenticated
 * CDP WebSocket URL (`cdp_url`) inline so `connectOverCDP` works in a single round trip.
 * Supports persistent AES-256-GCM encrypted browser profiles, session downloads, lifecycle
 * logs, and session recordings.
 */

import { defineBrowserProvider } from '@computesdk/provider';

import type {
  BrowserLog,
  BrowserProfile,
  BrowserRecording,
  BrowserSession,
  CreateBrowserProfileOptions,
  CreateBrowserSessionOptions,
  ProxyConfig,
} from '@computesdk/provider';

declare const __PACKAGE_VERSION__: string | undefined;

/** Sent as the User-Agent of every request. tsup fills in the version at build time. */
export const USER_AGENT = `computesdk-launchverse/${typeof __PACKAGE_VERSION__ === 'string' ? __PACKAGE_VERSION__ : '0.0.0-dev'}`;

const DEFAULT_BASE_URL = 'https://launchverse.app';

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/launchverse] '${field}' is ignored: ${reason}`);
}

/**
 * Shape of a LaunchVerse Orbit browser session as returned by the REST API.
 */
export interface LaunchVerseSession {
  id: string;
  state?: string;
  region?: string | null;
  cdp_url?: string;
  live_view_url?: string;
  connect_url?: string;
  profile_id?: string | null;
  warm_hit?: boolean;
  claim_ms?: number;
  viewport?: { width: number; height: number };
  expires_at?: string;
  started_at?: string;
  ended_at?: string | null;
  [key: string]: unknown;
}

/** A saved LaunchVerse Orbit browser profile. */
export interface LaunchVerseProfile {
  id: string;
  name?: string;
  description?: string | null;
  region?: string | null;
  size_bytes?: number | null;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

/** A downloaded file listed by `GET /api/v1/browsers/:id/files`. */
export interface LaunchVerseDownload {
  name: string;
  size: number;
  modified_at?: string;
}

/**
 * LaunchVerse Orbit configuration options.
 */
export interface LaunchVerseConfig {
  /** LaunchVerse Live API key — falls back to LAUNCHVERSE_API_KEY env var. */
  apiKey?: string;
  /** API base URL — falls back to LAUNCHVERSE_API_URL, then https://launchverse.app. */
  baseUrl?: string;
  /** Optional default worker region (e.g. 'eu'). */
  region?: string;
}

/**
 * LaunchVerse-specific session creation options extending ComputeSDK's standard set.
 */
export interface LaunchVerseSessionOptions extends CreateBrowserSessionOptions {
  /** Desktop or mobile viewport profile (`desktop` default). */
  device?: 'desktop' | 'mobile';
  /** Persist encrypted browser profile back to storage on destroy. */
  persistProfile?: boolean;
  /** Enable/disable built-in ad/tracker URL blocking (default: true). */
  adblock?: boolean;
  /** Enable/disable automatic JS dialog dismissal (default: true). */
  popupBlocker?: boolean;
  /** Initial URL to navigate to on session start. */
  initialUrl?: string;
}

/** Structured error thrown on non-2xx responses from LaunchVerse's API. */
export class LaunchVerseApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'LaunchVerseApiError';
    this.status = status;
    this.code = code;
  }
}

function resolveConfig(config: LaunchVerseConfig = {}) {
  const apiKey =
    config.apiKey ||
    (typeof process !== 'undefined' && process.env?.LAUNCHVERSE_API_KEY) ||
    '';
  if (!apiKey) {
    throw new Error(
      "Missing LaunchVerse API key. Provide 'apiKey' in config or set LAUNCHVERSE_API_KEY environment variable. " +
        'Get your API key from https://developer.launchverse.app',
    );
  }
  const baseUrl = (
    config.baseUrl ||
    (typeof process !== 'undefined' && process.env?.LAUNCHVERSE_API_URL) ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  return { apiKey, baseUrl, region: config.region };
}

function authHeaders(apiKey: string, hasBody = false): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': USER_AGENT,
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

function enc(id: string): string {
  return encodeURIComponent(id);
}

function fixWsScheme(baseUrl: string, url: string): string {
  return baseUrl.startsWith('https') && url.startsWith('ws://') ? `wss://${url.slice(5)}` : url;
}

function mapStatus(state?: string): BrowserSession['status'] {
  switch (state) {
    case 'running':
    case 'awaiting_human':
      return 'running';
    case 'ended':
    case 'completed':
      return 'completed';
    case 'expired':
    case 'timed_out':
      return 'timed_out';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'running';
  }
}

function buildProxyUrl(proxies?: boolean | ProxyConfig[]): string | undefined {
  if (proxies === undefined || proxies === false) return undefined;
  if (proxies === true) {
    warnOnce(
      'proxies',
      'LaunchVerse Orbit does not provide built-in managed proxies; pass a custom proxy entry with a server URL instead.',
    );
    return undefined;
  }
  if (!Array.isArray(proxies) || proxies.length === 0) return undefined;
  if (proxies.length > 1) {
    warnOnce('proxies[1]', 'LaunchVerse Orbit attaches one proxy per session; only the first entry is used.');
  }
  const [proxy] = proxies;
  if (!proxy) return undefined;
  if (proxy.domainPattern) {
    warnOnce(
      'proxies.domainPattern',
      'LaunchVerse Orbit applies the proxy to the entire session; domainPattern is not supported.',
    );
  }
  const rawServer = typeof proxy.server === 'string' ? proxy.server.trim() : '';
  if (!rawServer) {
    warnOnce(
      'proxies.managed',
      'LaunchVerse Orbit only supports custom proxies with a server URL; managed proxy entries without server are ignored.',
    );
    return undefined;
  }
  const server = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawServer) ? rawServer : `http://${rawServer}`;
  try {
    const u = new URL(server);
    if (!u.hostname) throw new Error('missing hostname');
    if (proxy.username) u.username = proxy.username;
    if (proxy.password) u.password = proxy.password;
    return u.toString();
  } catch {
    throw new Error('launchverse: invalid proxy server URL (check proxies[0].server)');
  }
}

async function parseError(res: Response, label: string): Promise<LaunchVerseApiError> {
  const text = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { error?: string | { message?: string; code?: string }; code?: string };
    const msg =
      typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || text || `HTTP ${res.status}`;
    const code = typeof parsed.error === 'object' ? parsed.error?.code : parsed.code;
    return new LaunchVerseApiError(`launchverse ${label} (${res.status}): ${msg}`, res.status, code);
  } catch {
    return new LaunchVerseApiError(`launchverse ${label} (${res.status}): ${text || res.statusText}`, res.status);
  }
}

function toProfile(p: LaunchVerseProfile): BrowserProfile {
  return {
    profileId: p.id,
    name: p.name,
    ...(p.created_at ? { createdAt: new Date(p.created_at) } : {}),
    metadata: {
      ...(p.region ? { region: p.region } : {}),
      ...(typeof p.size_bytes === 'number' ? { sizeBytes: p.size_bytes } : {}),
    },
  };
}

/**
 * List files downloaded during a LaunchVerse Orbit browser session.
 * Use `downloadSessionFile` to fetch a specific file's raw bytes.
 */
export async function fetchSessionDownloads(
  config: LaunchVerseConfig,
  sessionId: string,
): Promise<LaunchVerseDownload[]> {
  const { apiKey, baseUrl } = resolveConfig(config);
  const res = await fetch(`${baseUrl}/api/v1/browsers/${enc(sessionId)}/files`, {
    method: 'GET',
    headers: authHeaders(apiKey),
  });
  if (!res.ok) throw await parseError(res, 'files list');
  const data = (await res.json()) as { files?: LaunchVerseDownload[] };
  return Array.isArray(data.files) ? data.files : [];
}

/**
 * Download a specific file saved inside a LaunchVerse Orbit browser session's `/data/downloads`.
 */
export async function downloadSessionFile(
  config: LaunchVerseConfig,
  sessionId: string,
  fileName: string,
): Promise<Uint8Array> {
  const { apiKey, baseUrl } = resolveConfig(config);
  const res = await fetch(
    `${baseUrl}/api/v1/browsers/${enc(sessionId)}/files?name=${encodeURIComponent(fileName)}`,
    {
      method: 'GET',
      headers: authHeaders(apiKey),
    },
  );
  if (!res.ok) throw await parseError(res, 'file download');
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Create a LaunchVerse Orbit browser provider instance.
 *
 * @example
 * ```ts
 * import { launchverse } from '@computesdk/launchverse';
 * import { chromium } from 'playwright-core';
 *
 * const lv = launchverse({ apiKey: process.env.LAUNCHVERSE_API_KEY });
 * const session = await lv.session.create({ viewport: { width: 1920, height: 1080 } });
 * const browser = await chromium.connectOverCDP(session.connectUrl!);
 * const page = browser.contexts()[0].pages()[0];
 * await page.goto('https://example.com');
 * await lv.session.destroy(session.sessionId);
 * ```
 */
export const launchverse = defineBrowserProvider<LaunchVerseSession, LaunchVerseConfig>({
  name: 'launchverse',
  methods: {
    session: {
      create: async (config: LaunchVerseConfig, options?: LaunchVerseSessionOptions) => {
        const { apiKey, baseUrl, region: defaultRegion } = resolveConfig(config);
        const body: Record<string, unknown> = {
          mode: 'live',
        };

        const region = options?.region || defaultRegion;
        if (region) body.region = region;
        if (options?.device) body.device = options.device;
        if (options?.viewport) body.viewport = options.viewport;

        if (typeof options?.timeout === 'number') {
          if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
            throw new Error('launchverse: timeout must be a positive number of seconds');
          }
          body.ttl_sec = Math.max(60, Math.min(14400, Math.ceil(options.timeout)));
        }
        if (options?.keepAlive === true) {
          body.idle_timeout_sec = -1;
        }
        if (options?.profileId) {
          body.profile_id = options.profileId;
          body.persist_profile = options.persistProfile ?? true;
        } else if (typeof options?.persistProfile === 'boolean') {
          body.persist_profile = options.persistProfile;
        }
        if (typeof options?.stealth === 'boolean') {
          body.stealth = options.stealth;
        }
        if (typeof options?.recording === 'boolean') {
          body.record = options.recording;
        }
        if (typeof options?.logging === 'boolean') {
          body.logging = options.logging;
        }
        if (typeof options?.adblock === 'boolean') {
          body.adblock = options.adblock;
        }
        if (typeof options?.popupBlocker === 'boolean') {
          body.popup_blocker = options.popupBlocker;
        }
        if (options?.initialUrl) {
          body.initial_url = options.initialUrl;
        }
        if (options?.extensionIds && options.extensionIds.length > 0) {
          warnOnce('extensionIds', 'LaunchVerse Orbit does not yet support loading browser extensions via extensionIds.');
        }
        if (options?.userMetadata && Object.keys(options.userMetadata).length > 0) {
          warnOnce('userMetadata', 'LaunchVerse Orbit does not store custom userMetadata on browser sessions.');
        }
        const proxyUrl = buildProxyUrl(options?.proxies);
        if (proxyUrl) {
          body.proxy_url = proxyUrl;
        }

        const res = await fetch(`${baseUrl}/api/v1/browsers`, {
          method: 'POST',
          headers: authHeaders(apiKey, true),
          body: JSON.stringify(body),
        });
        if (!res.ok) throw await parseError(res, 'session create');

        const data = (await res.json()) as LaunchVerseSession;
        if (!data.id || !data.cdp_url) {
          throw new Error('launchverse: session create response missing id or cdp_url');
        }
        return {
          session: data,
          sessionId: data.id,
          connectUrl: fixWsScheme(baseUrl, data.cdp_url),
          status: mapStatus(data.state),
        };
      },

      getById: async (config: LaunchVerseConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/${enc(sessionId)}`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (res.status === 404) return null;
        if (!res.ok) throw await parseError(res, 'session getById');

        const data = (await res.json()) as {
          cdp_url?: string | null;
          session?: LaunchVerseSession;
          live?: { cdp_url?: string | null } | null;
        };
        const s = data.session;
        if (!s?.id) return null;
        const rawCdp = data.cdp_url || s.cdp_url || data.live?.cdp_url || '';
        const connectUrl = rawCdp ? fixWsScheme(baseUrl, rawCdp) : '';
        return {
          session: { ...s, ...(connectUrl ? { cdp_url: connectUrl } : {}) },
          sessionId: s.id,
          connectUrl,
          status: mapStatus(s.state),
        };
      },

      list: async (config: LaunchVerseConfig) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (!res.ok) throw await parseError(res, 'session list');
        const data = (await res.json()) as { sessions?: LaunchVerseSession[] };
        const rows = Array.isArray(data.sessions) ? data.sessions : [];
        return rows.map((s) => ({
          session: s,
          sessionId: s.id,
          connectUrl: s.cdp_url ? fixWsScheme(baseUrl, s.cdp_url) : undefined,
          status: mapStatus(s.state),
        }));
      },

      destroy: async (config: LaunchVerseConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/${enc(sessionId)}`, {
          method: 'DELETE',
          headers: authHeaders(apiKey),
        });
        if (!res.ok && res.status !== 404) {
          throw await parseError(res, 'session destroy');
        }
      },

      getConnectUrl: async (config: LaunchVerseConfig, sessionId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/${enc(sessionId)}`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (!res.ok) throw await parseError(res, 'session getConnectUrl');
        const data = (await res.json()) as {
          cdp_url?: string | null;
          session?: LaunchVerseSession;
          live?: { cdp_url?: string | null } | null;
        };
        const rawCdp = data.cdp_url || data.session?.cdp_url || data.live?.cdp_url;
        if (!rawCdp) {
          throw new Error(`launchverse: session ${sessionId} is not active or has no cdp_url`);
        }
        return fixWsScheme(baseUrl, rawCdp);
      },
    },

    profile: {
      create: async (config: LaunchVerseConfig, options?: CreateBrowserProfileOptions) => {
        const { apiKey, baseUrl, region } = resolveConfig(config);
        const name = options?.name?.trim() || `profile-${Date.now()}`;
        const res = await fetch(`${baseUrl}/api/v1/browsers/profiles`, {
          method: 'POST',
          headers: authHeaders(apiKey, true),
          body: JSON.stringify({
            name,
            ...(region ? { region } : {}),
          }),
        });
        if (!res.ok) throw await parseError(res, 'profile create');
        const data = (await res.json()) as { profile?: LaunchVerseProfile };
        if (!data.profile?.id) {
          throw new Error('launchverse: profile create response missing profile.id');
        }
        return toProfile(data.profile);
      },

      get: async (config: LaunchVerseConfig, profileId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/profiles`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (!res.ok) throw await parseError(res, 'profile get');
        const data = (await res.json()) as { profiles?: LaunchVerseProfile[] };
        const found = (data.profiles ?? []).find((p) => p.id === profileId);
        return found ? toProfile(found) : null;
      },

      list: async (config: LaunchVerseConfig) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/profiles`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (!res.ok) throw await parseError(res, 'profile list');
        const data = (await res.json()) as { profiles?: LaunchVerseProfile[] };
        return (data.profiles ?? []).map(toProfile);
      },

      delete: async (config: LaunchVerseConfig, profileId: string) => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/profiles?id=${enc(profileId)}`, {
          method: 'DELETE',
          headers: authHeaders(apiKey),
        });
        if (!res.ok && res.status !== 404) {
          throw await parseError(res, 'profile delete');
        }
      },
    },

    logs: {
      list: async (config: LaunchVerseConfig, sessionId: string): Promise<BrowserLog[]> => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/${enc(sessionId)}/events`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (res.status === 404) return [];
        if (!res.ok) throw await parseError(res, 'logs list');
        const data = (await res.json()) as {
          events?: Array<{ type?: string; timestamp?: string; message?: string; url?: string }>;
        };
        return (data.events ?? []).map((ev) => ({
          timestamp: ev.timestamp ? new Date(ev.timestamp) : new Date(),
          level: ev.type === 'console.error' ? 'error' : 'info',
          message: ev.message || ev.url || ev.type || 'event',
          source: ev.type || 'orbit',
        }));
      },
    },

    recording: {
      get: async (config: LaunchVerseConfig, sessionId: string): Promise<BrowserRecording | null> => {
        const { apiKey, baseUrl } = resolveConfig(config);
        const res = await fetch(`${baseUrl}/api/v1/browsers/${enc(sessionId)}/recording`, {
          method: 'GET',
          headers: authHeaders(apiKey),
        });
        if (res.status === 404) return null;
        if (!res.ok) throw await parseError(res, 'recording get');
        const data = (await res.json()) as {
          ok?: boolean;
          recording_url?: string;
          format?: string;
          [key: string]: unknown;
        };
        if (!data.recording_url && !data.ok) return null;
        return {
          recordingId: sessionId,
          sessionId,
          format: data.format || 'webm',
          url: data.recording_url,
          data,
        };
      },
    },
  },
});
