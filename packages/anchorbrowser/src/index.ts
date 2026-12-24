/**
 * Anchor Browser Provider - Factory-based Implementation
 *
 * Cloud browser sessions with stealth mode, proxies, captcha solving,
 * profiles, extensions, and session recordings via the Anchor Browser platform.
 */

import {
  createAnchorbrowserClient,
  Extensions,
  NotFoundError,
  Profiles,
  Recordings,
  Sessions,
} from 'anchorbrowser';
import type {
  BrowserConfig,
  Client,
  ExtensionResponse,
  ExtensionResponseSchema,
  GetSessionResponse,
  ProxyConfig as AnchorProxyConfig,
  SessionConfig,
  SessionCreateRequestSchema,
  SessionCreateResponseSchema,
  SessionStatus,
} from 'anchorbrowser';
import { defineBrowserProvider } from '@computesdk/provider';

import type {
  BrowserSession,
  CreateBrowserSessionOptions,
  BrowserProfile,
  BrowserExtension,
  BrowserRecording,
  ProxyConfig,
} from '@computesdk/provider';

const DEFAULT_BASE_URL = 'https://api.anchorbrowser.io';

/**
 * Anchor Browser-specific configuration options
 */
export interface AnchorBrowserConfig {
  /** Anchor Browser API key — falls back to ANCHORBROWSER_API_KEY env var */
  apiKey?: string;
  /** Override the default API base URL */
  baseURL?: string;
  /** Optional request timeout (ms) */
  timeout?: number;
  /** Run sessions on Anchor's Mac hardware — availability is limited per account */
  hardware?: 'mac';
}

/**
 * The native Anchor session object returned by their SDK. Anchor's three
 * session endpoints return slightly different shapes — create returns `id`
 * plus connection details, retrieve returns `session_id` plus rich metadata,
 * and list returns lean items keyed by `session_id`. The union surfaces all
 * three so callers can narrow on the field they need.
 */
export type AnchorBrowserSession =
  | NonNullable<SessionCreateResponseSchema['data']>
  | NonNullable<GetSessionResponse['data']>
  | SessionStatus;

/**
 * Resolve config values from explicit config or environment variables
 */
function resolveConfig(config: AnchorBrowserConfig) {
  const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.ANCHORBROWSER_API_KEY) || '';
  const baseURL = config.baseURL || (typeof process !== 'undefined' && process.env?.ANCHORBROWSER_BASE_URL) || DEFAULT_BASE_URL;

  if (!apiKey) {
    throw new Error(
      `Missing Anchor Browser API key. Provide 'apiKey' in config or set ANCHORBROWSER_API_KEY environment variable. ` +
      `Get your API key from https://app.anchorbrowser.io`
    );
  }

  return { apiKey, baseURL, timeout: config.timeout };
}

/**
 * Build the per-request options every Anchor SDK call takes: a client bound
 * to this provider's key and base URL, plus the request timeout if one is set.
 *
 * The SDK also exports a shared default `client`. It is deliberately not used
 * here, so two providers configured with different keys never share state.
 */
function requestOptions(config: AnchorBrowserConfig): { client: Client; signal?: AbortSignal } {
  const { apiKey, baseURL, timeout } = resolveConfig(config);
  const client = createAnchorbrowserClient({
    baseUrl: baseURL.replace(/\/$/, ''),
    auth: () => apiKey,
  });
  return timeout ? { client, signal: AbortSignal.timeout(timeout) } : { client };
}

/**
 * Build a CDP websocket URL from base URL, sessionId, and apiKey.
 *
 * Mirrors the `getCdpUrl` helper in the upstream SDK (lib/browser):
 *   https://api.anchorbrowser.io  →  wss://connect.anchorbrowser.io
 *   ?apiKey={apiKey}&sessionId={sessionId}
 *
 * apiKey/sessionId are interpolated raw to match upstream — Anchor's
 * gateway has not been verified to URL-decode these params, and we
 * deliberately don't diverge from the SDK we mirror.
 */
function buildCdpUrl(baseURL: string, sessionId: string, apiKey: string): string {
  const url = new URL(baseURL);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  if (url.hostname.startsWith('api.')) {
    url.hostname = `connect.${url.hostname.slice(4)}`;
  }
  const wsBase = url.toString().replace(/\/$/, '');
  return `${wsBase}?apiKey=${apiKey}&sessionId=${sessionId}`;
}

/**
 * Apply a single ProxyConfig entry onto Anchor's session.proxy params.
 * Anchor only accepts one proxy per session — when multiple are passed
 * we honor the first one.
 */
function buildProxyParams(proxy: ProxyConfig): AnchorProxyConfig {
  if (proxy.type === 'custom' && proxy.server) {
    return {
      active: true,
      type: 'custom',
      server: proxy.server,
      username: proxy.username ?? '',
      password: proxy.password ?? '',
    };
  }
  const anchorProxy: Record<string, unknown> = {
    active: true,
    type: 'anchor_proxy',
  };
  if (proxy.geolocation?.country) {
    anchorProxy.country_code = proxy.geolocation.country.toLowerCase();
  }
  if (proxy.geolocation?.state) {
    anchorProxy.region = proxy.geolocation.state;
  }
  if (proxy.geolocation?.city) {
    anchorProxy.city = proxy.geolocation.city;
  }
  return anchorProxy as unknown as AnchorProxyConfig;
}

/**
 * Map ComputeSDK session options to Anchor Browser create-session params.
 * `stealth: true` with a proxy also turns on Anchor's CAPTCHA solver (the
 * solver needs an active proxy), `proxies: true` maps to a US Anchor proxy,
 * `keepAlive: true` turns off Anchor's idle timeout, and the provider's
 * `hardware` config is sent on every session.
 */
function mapSessionOptions(options?: CreateBrowserSessionOptions, hardware?: AnchorBrowserConfig['hardware']): SessionCreateRequestSchema {
  const params: SessionCreateRequestSchema = {};
  const session: SessionConfig & { hardware?: 'mac' } = {};
  const browser: BrowserConfig = {};

  if (hardware) session.hardware = hardware;
  if (!options) return hardware ? { session } : {};

  if (options.viewport) {
    browser.viewport = { width: options.viewport.width, height: options.viewport.height };
  }
  if (options.stealth !== undefined) {
    browser.extra_stealth = { active: options.stealth };
  }
  if (options.extensionIds && options.extensionIds.length > 0) {
    browser.extensions = options.extensionIds;
  }
  if (options.profileId) {
    browser.profile = { name: options.profileId, persist: true };
  }
  if (options.recording !== undefined) {
    session.recording = { active: options.recording };
  }
  // Anchor only accepts a session timeout (max_duration) in minutes.
  if (options.timeout !== undefined) {
    session.timeout = { max_duration: Math.max(1, Math.ceil(options.timeout / 60)) };
  }
  // Anchor ends a session once it has had no connection for its idle timeout
  // (5 minutes by default). With `keepAlive` that timer is turned off (-1), so
  // a disconnected session stays resumable until its max_duration.
  if (options.keepAlive === true) {
    session.timeout = { ...session.timeout, idle_timeout: -1 };
  }
  if (options.userMetadata) {
    session.tags = Object.entries(options.userMetadata).map(([k, v]) => `${k}:${v}`);
  }

  if (options.proxies === true) {
    session.proxy = { active: true, type: 'anchor_proxy', country_code: 'us' };
  } else if (options.proxies === false) {
    session.proxy = { active: false, type: 'anchor_proxy' };
  } else if (Array.isArray(options.proxies) && options.proxies.length > 0) {
    session.proxy = buildProxyParams(options.proxies[0]!);
  }
  if (options.stealth && session.proxy?.active) {
    browser.captcha_solver = { active: true };
  }

  if (Object.keys(browser).length > 0) params.browser = browser;
  if (Object.keys(session).length > 0) params.session = session;

  return params;
}

/**
 * Map Anchor session status onto our standard set
 */
function mapStatus(status: string | undefined): BrowserSession['status'] {
  switch (status) {
    case 'active':
    case 'running': return 'running';
    case 'completed':
    case 'closed': return 'completed';
    case 'failed':
    case 'error': return 'failed';
    case 'timed_out':
    case 'timeout': return 'timed_out';
    default: return 'created';
  }
}

/**
 * Create an Anchor Browser provider instance
 *
 * SECURITY NOTE: Anchor's CDP endpoint authenticates via an `apiKey` query
 * parameter on the WebSocket URL. As a result, every `connectUrl` returned
 * by this provider (from `session.create()` and `session.getById()`, and
 * `provider.getConnectUrl()`) embeds the account-wide Anchor Browser API
 * key. Treat `connectUrl` as a secret: do not log, persist, or forward it
 * to systems that retain URLs (access logs, error trackers, tracing).
 * `session.list()` deliberately omits `connectUrl` to avoid amplifying this
 * leak surface — call `provider.getConnectUrl(id)` on demand instead.
 *
 * @example
 * ```ts
 * import { anchorbrowser } from '@computesdk/anchorbrowser';
 * import { chromium } from 'playwright-core';
 *
 * const ab = anchorbrowser({ apiKey: process.env.ANCHORBROWSER_API_KEY });
 *
 * // Create a stealth browser session
 * const session = await ab.session.create({ stealth: true, proxies: true });
 *
 * // Connect with Playwright (do not log session.connectUrl — it contains the API key)
 * const browser = await chromium.connectOverCDP(session.connectUrl);
 * const page = browser.contexts()[0].pages()[0];
 * await page.goto('https://example.com');
 *
 * // Stop the session
 * await session.destroy();
 * ```
 */
export const anchorbrowser = defineBrowserProvider<AnchorBrowserSession, AnchorBrowserConfig>({
  name: 'anchorbrowser',
  methods: {
    // ─── Session Lifecycle ─────────────────────────────────────────────
    session: {
      create: async (config, options) => {
        const { apiKey, baseURL } = resolveConfig(config);
        const response = await Sessions.createSession({
          ...requestOptions(config),
          body: mapSessionOptions(options, config.hardware),
        });
        const data = response.data;
        if (!data?.id) {
          throw new Error('Anchor Browser session creation returned no session id');
        }
        return {
          session: data,
          sessionId: data.id,
          connectUrl: data.cdp_url ?? buildCdpUrl(baseURL, data.id, apiKey),
          status: 'running',
        };
      },

      getById: async (config, sessionId) => {
        const { apiKey, baseURL } = resolveConfig(config);
        try {
          const response = await Sessions.getSession({
            ...requestOptions(config),
            path: { session_id: sessionId },
          });
          const data = response.data;
          if (!data?.session_id) return null;
          return {
            session: data,
            sessionId: data.session_id,
            connectUrl: buildCdpUrl(baseURL, data.session_id, apiKey),
            status: mapStatus(data.status),
          };
        } catch {
          return null;
        }
      },

      list: async (config) => {
        const response = await Sessions.getAllSessionsStatus(requestOptions(config));
        const items = response.data?.items ?? [];
        // Anchor's list endpoint returns lean items without a CDP URL.
        // Callers that need a connectable URL should use provider.getConnectUrl(sessionId).
        return items.map((item) => ({
          session: item,
          sessionId: item.session_id,
          status: mapStatus(item.status),
        }));
      },

      destroy: async (config, sessionId) => {
        await Sessions.deleteSession({
          ...requestOptions(config),
          path: { session_id: sessionId },
        });
      },

      getConnectUrl: async (config, sessionId) => {
        const { apiKey, baseURL } = resolveConfig(config);
        return buildCdpUrl(baseURL, sessionId, apiKey);
      },
    },

    // ─── Profiles (Persistent Browser Contexts) ────────────────────────
    //
    // Anchor identifies profiles by `name`, not an opaque ID — `profileId`
    // in our abstraction maps directly onto Anchor's profile name.
    //
    // Anchor profiles are created *from* a running session. Pass the source
    // session id via `metadata.sessionId` on the create options.
    profile: {
      create: async (config, options) => {
        const name = options?.name;
        if (!name) {
          throw new Error(
            `Anchor Browser requires a profile name. Pass 'name' on the create options.`
          );
        }
        const sessionId = options?.metadata?.sessionId as string | undefined;
        if (!sessionId) {
          throw new Error(
            `Anchor Browser profiles are derived from an existing session. ` +
            `Pass the source session id via 'metadata.sessionId' on the create options.`
          );
        }
        await Profiles.createProfile({
          ...requestOptions(config),
          body: {
            name,
            source: 'session',
            session_id: sessionId,
            description: options?.metadata?.description as string | undefined,
          },
        });
        return {
          profileId: name,
          name,
          metadata: options?.metadata as Record<string, unknown> | undefined,
        } satisfies BrowserProfile;
      },

      get: async (config, profileId) => {
        try {
          const response = await Profiles.getProfile({
            ...requestOptions(config),
            path: { name: profileId },
          });
          const data = response.data;
          if (!data?.name) return null;
          return {
            profileId: data.name,
            name: data.name,
            createdAt: data.created_at ? new Date(data.created_at) : undefined,
            metadata: data.description ? { description: data.description } : undefined,
          } satisfies BrowserProfile;
        } catch {
          return null;
        }
      },

      list: async (config) => {
        const response = await Profiles.listProfiles(requestOptions(config));
        const items = response.data?.items ?? [];
        return items
          .filter((p): p is typeof p & { name: string } => Boolean(p.name))
          .map((p) => ({
            profileId: p.name,
            name: p.name,
            createdAt: p.created_at ? new Date(p.created_at) : undefined,
            metadata: p.description ? { description: p.description } : undefined,
          } satisfies BrowserProfile));
      },

      delete: async (config, profileId) => {
        await Profiles.deleteProfile({
          ...requestOptions(config),
          path: { name: profileId },
        });
      },
    },

    // ─── Extensions ────────────────────────────────────────────────────
    //
    // Anchor requires a name for every uploaded extension and expects the
    // file as a ZIP archive.
    extension: {
      create: async (config, options) => {
        const name = options.name;
        if (!name) {
          throw new Error(
            `Anchor Browser requires an extension name. Pass 'name' on the create options.`
          );
        }
        const blob = typeof options.file === 'string'
          ? new Blob([options.file])
          : new Blob([new Uint8Array(options.file).buffer as ArrayBuffer]);
        const response = await Extensions.uploadExtension({
          ...requestOptions(config),
          body: { name, file: new File([blob], `${name}.zip`) },
        });
        const data = response.data;
        if (!data?.id) {
          throw new Error('Anchor Browser extension upload returned no extension id');
        }
        return {
          extensionId: data.id,
          name: data.name ?? name,
        } satisfies BrowserExtension;
      },

      get: async (config, extensionId) => {
        try {
          const response: ExtensionResponseSchema & ExtensionResponse = await Extensions.getExtension({
            ...requestOptions(config),
            path: { id: extensionId },
          });
          const found = response.data ?? response;
          if (!found?.id) return null;
          return {
            extensionId: found.id,
            name: found.name ?? found.manifest?.name,
          } satisfies BrowserExtension;
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },

      delete: async (config, extensionId) => {
        await Extensions.deleteExtension({
          ...requestOptions(config),
          path: { id: extensionId },
        });
      },
    },

    // ─── Recordings ────────────────────────────────────────────────────
    recording: {
      get: async (config, sessionId) => {
        try {
          const response = await Recordings.listRecordings({
            ...requestOptions(config),
            path: { session_id: sessionId },
          });
          const items = response.data?.items ?? [];
          if (items.length === 0) return null;
          // Prefer the primary recording; fall back to the first item.
          const recording = items.find((r) => r.is_primary) ?? items[0]!;
          return {
            recordingId: recording.id ?? sessionId,
            sessionId,
            format: 'mp4',
            url: recording.file_link,
          } satisfies BrowserRecording;
        } catch {
          return null;
        }
      },
    },
  },
});
