/**
 * TestMu Embody Browser Provider - Factory-based Implementation
 *
 * Cloud Chrome sessions on TestMu Embody (https://www.testmuai.com/embody).
 * Embody has no create-session REST call: one CDP WebSocket connection to
 * `wss://embody-api.lambdatest.com/agent/browser` is one browser, allocated
 * when the client connects and deleted when the connection closes.
 *
 * `session.create()` therefore mints a local session ID and returns the
 * connect URL for it; the browser starts when `chromium.connectOverCDP()`
 * opens the socket and ends on `browser.close()`. Settings travel as the
 * `capabilities` query parameter. Credentials travel as WebSocket Basic auth,
 * carried in the URL's userinfo so a plain `connectOverCDP(connectUrl)` works.
 */

import { randomUUID } from 'node:crypto';
import { defineBrowserProvider } from '@computesdk/provider';

import type { CreateBrowserSessionOptions } from '@computesdk/provider';

/** Where the cloud Chrome runs. */
export type EmbodyBrowserOS = 'ubuntu' | 'macos-tahoe' | 'macos-sequoia';

/** Platform names the service expects in `LT:Options.platform`. Ubuntu is the default and sends none. */
const PLATFORMS: Record<EmbodyBrowserOS, string | undefined> = {
  ubuntu: undefined,
  'macos-tahoe': 'MacOS Tahoe',
  'macos-sequoia': 'MacOS Sequoia',
};

/**
 * A session as this adapter knows it. Embody exposes no session API, so this
 * is local state: it lives in the process that created the session.
 */
export interface EmbodyBrowserSession {
  sessionId: string;
  os: EmbodyBrowserOS;
  capabilities: EmbodyBrowserCapabilities;
  createdAt: number;
}

/** The `capabilities` JSON sent on the connect URL. Every key is optional. */
export interface EmbodyBrowserCapabilities {
  browserName?: 'Chrome';
  /** Seconds without traffic before the session is closed (120 to 600, default 300). */
  idleTimeout?: number;
  /** Seconds to wait for a browser when all are busy (300 to 900, default 600). */
  queueTimeout?: number;
  /** Window size, `<width>x<height>` (default 1920x1080). */
  resolution?: string;
  /** Two-letter country code the pages see the browser coming from. */
  geoLocation?: string;
  /** Reach private hosts through the account's running LambdaTest Tunnel. */
  tunnel?: boolean;
  /** Which tunnel, when more than one is running. */
  tunnelName?: string;
  'LT:Options'?: { platform?: string };
}

/**
 * TestMu Embody browser configuration.
 */
export interface EmbodyBrowserConfig {
  /** TestMu AI username — falls back to LT_USERNAME env var */
  username?: string;
  /** TestMu AI access key — falls back to LT_ACCESS_KEY env var */
  accessKey?: string;
  /** Where Chrome runs — falls back to EMBODY_BROWSER_OS env var, then `ubuntu` */
  os?: EmbodyBrowserOS;
  /** Seconds without traffic before the session closes (120 to 600; service default 300) */
  idleTimeout?: number;
  /** Seconds to wait for a free browser (300 to 900; service default 600) */
  queueTimeout?: number;
  /** Connect through the account's running LambdaTest Tunnel; cannot be combined with a proxy country */
  tunnel?: boolean;
  /** Tunnel name, when the account runs more than one */
  tunnelName?: string;
  /** Endpoint override — falls back to EMBODY_BROWSER_URL env var */
  endpoint?: string;
}

const DEFAULT_ENDPOINT = 'wss://embody-api.lambdatest.com/agent/browser';

function env(name: string): string | undefined {
  return (typeof process !== 'undefined' && process.env?.[name]) || undefined;
}

function resolveConfig(config: EmbodyBrowserConfig) {
  const username = config.username || env('LT_USERNAME') || '';
  const accessKey = config.accessKey || env('LT_ACCESS_KEY') || '';

  if (!username || !accessKey) {
    throw new Error(
      `Missing TestMu Embody credentials. Provide 'username' and 'accessKey' in config or set the ` +
        `LT_USERNAME and LT_ACCESS_KEY environment variables. ` +
        `Find them under Account Settings > Password & Security at https://accounts.lambdatest.com/security`,
    );
  }

  const os = (config.os || env('EMBODY_BROWSER_OS') || 'ubuntu') as EmbodyBrowserOS;
  if (!Object.keys(PLATFORMS).includes(os)) {
    throw new Error(
      `Unknown TestMu Embody browser os '${os}'. Use one of: ${Object.keys(PLATFORMS).join(', ')}.`,
    );
  }

  checkRange('idleTimeout', config.idleTimeout, 120, 600);
  checkRange('queueTimeout', config.queueTimeout, 300, 900);

  const endpoint = config.endpoint || env('EMBODY_BROWSER_URL') || DEFAULT_ENDPOINT;
  return { username, accessKey, os, endpoint };
}

function checkRange(field: string, value: number | undefined, min: number, max: number) {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`TestMu Embody '${field}' must be a whole number of seconds from ${min} to ${max}; got ${value}.`);
  }
}

const warnedUnsupported = new Set<string>();
function warnOnce(field: string, reason: string) {
  if (warnedUnsupported.has(field)) return;
  warnedUnsupported.add(field);
  console.warn(`[@computesdk/embody-browser] '${field}' is ignored: ${reason}`);
}

/** Proxy country from the first proxy entry that names one. */
function proxyCountry(proxies: CreateBrowserSessionOptions['proxies']): string | undefined {
  if (!Array.isArray(proxies)) return undefined;
  for (const proxy of proxies) {
    const country = proxy.geolocation?.country;
    if (country) return country.toUpperCase();
  }
  return undefined;
}

/**
 * Map config and ComputeSDK session options onto Embody capabilities.
 * Options the service cannot honor are dropped with a one-time warning.
 */
export function buildCapabilities(
  config: EmbodyBrowserConfig,
  os: EmbodyBrowserOS,
  options?: CreateBrowserSessionOptions,
): EmbodyBrowserCapabilities {
  const caps: EmbodyBrowserCapabilities = {};

  if (config.idleTimeout !== undefined) caps.idleTimeout = config.idleTimeout;
  if (config.queueTimeout !== undefined) caps.queueTimeout = config.queueTimeout;
  if (config.tunnel) {
    caps.tunnel = true;
    if (config.tunnelName) caps.tunnelName = config.tunnelName;
  }

  const platform = PLATFORMS[os];
  if (platform) caps['LT:Options'] = { platform };

  if (!options) return caps;

  if (options.viewport) {
    caps.resolution = `${options.viewport.width}x${options.viewport.height}`;
  }

  if (options.proxies === true) {
    warnOnce('proxies', 'Embody routes through a proxy only for a chosen country; pass proxies: [{ type: "residential", geolocation: { country: "US" } }].');
  } else if (Array.isArray(options.proxies) && options.proxies.length > 0) {
    const country = proxyCountry(options.proxies);
    if (country && caps.tunnel) {
      warnOnce('proxies', 'a proxy country cannot be combined with the tunnel; the tunnel is used.');
    } else if (country) {
      caps.geoLocation = country;
    }
    if (options.proxies.some((p) => p.type === 'custom' || p.server)) {
      warnOnce('proxies.custom', 'Embody has no custom proxy servers; only a country (geolocation.country) maps.');
    }
  }

  if (options.timeout !== undefined) {
    warnOnce('timeout', "the session's maximum length comes from the account's plan; use idleTimeout in config for the idle limit.");
  }
  if (options.keepAlive === true) {
    warnOnce('keepAlive', 'closing the CDP connection ends the session and deletes the browser.');
  }
  if (options.recording === true) {
    warnOnce('recording', 'cloud browser sessions are not recorded; lease an ubuntu machine for a screen recording.');
  }
  if (options.logging === true) {
    warnOnce('logging', 'cloud browser sessions have no log API.');
  }
  if (options.stealth === true) {
    warnOnce('stealth', 'Embody has no stealth mode setting.');
  }
  if (options.profileId !== undefined) {
    warnOnce('profileId', 'every session starts fresh; nothing carries over between sessions.');
  }
  if (options.extensionIds && options.extensionIds.length > 0) {
    warnOnce('extensionIds', 'Embody does not load extensions.');
  }
  if (options.region !== undefined) {
    warnOnce('region', 'the data center is chosen by the service; use proxies geolocation.country for the location pages see.');
  }
  if (options.saveDownloads === true) {
    warnOnce('saveDownloads', 'Embody has no download retrieval API.');
  }
  if (options.userMetadata && Object.keys(options.userMetadata).length > 0) {
    warnOnce('userMetadata', 'Embody does not store metadata on sessions.');
  }

  return caps;
}

/**
 * Build the CDP connect URL.
 *
 * SECURITY: the returned URL carries the username and access key as userinfo,
 * which the WebSocket client sends as `Authorization: Basic`. Treat it as a
 * secret: do not log or persist it.
 */
export function buildConnectUrl(
  endpoint: string,
  username: string,
  accessKey: string,
  capabilities: EmbodyBrowserCapabilities,
): string {
  const url = new URL(endpoint);
  url.username = username;
  url.password = accessKey;
  // The WebSocket client sends userinfo as it appears in the URL, without
  // decoding it, so a value the URL had to percent-encode would arrive wrong.
  if (url.username !== username || url.password !== accessKey) {
    throw new Error(
      'TestMu Embody credentials contain characters that cannot travel in a connect URL. ' +
        'Use the account username (not an email address) and the access key from https://accounts.lambdatest.com/security',
    );
  }
  url.searchParams.set('capabilities', JSON.stringify(capabilities));
  return url.toString();
}

/** A session plus the account and endpoint it was created for. Never holds the access key. */
interface SessionRecord {
  session: EmbodyBrowserSession;
  username: string;
  endpoint: string;
}

/**
 * Sessions created in this process, by sessionId. Embody has no session list
 * or lookup API, so getById/list/getConnectUrl read this map. The map is shared
 * by every provider instance, so reads only return records whose account and
 * endpoint match the caller's. Entries are dropped on destroy; the adapter
 * cannot see a browser close, so an entry is not proof of a live browser.
 */
const sessions = new Map<string, SessionRecord>();

type ResolvedConfig = ReturnType<typeof resolveConfig>;

function isOwnedBy(record: SessionRecord, { username, endpoint }: ResolvedConfig): boolean {
  return record.username === username && record.endpoint === endpoint;
}

function findSession(resolved: ResolvedConfig, sessionId: string): EmbodyBrowserSession | undefined {
  const record = sessions.get(sessionId);
  return record && isOwnedBy(record, resolved) ? record.session : undefined;
}

/**
 * Create a TestMu Embody browser provider instance.
 *
 * @example
 * ```ts
 * import { embodyBrowser } from '@computesdk/embody-browser';
 * import { chromium } from 'playwright-core';
 *
 * const embody = embodyBrowser({ username: process.env.LT_USERNAME, accessKey: process.env.LT_ACCESS_KEY });
 *
 * // Mints a session ID; the browser starts when the socket opens.
 * const session = await embody.session.create();
 *
 * const browser = await chromium.connectOverCDP(session.connectUrl, { timeout: 120_000 });
 * const context = browser.contexts()[0] ?? (await browser.newContext());
 * const page = context.pages()[0] ?? (await context.newPage());
 * await page.goto('https://example.com');
 *
 * await browser.close(); // ends the session and its billing
 * await session.destroy();
 * ```
 */
export const embodyBrowser = defineBrowserProvider<EmbodyBrowserSession, EmbodyBrowserConfig>({
  name: 'embody-browser',
  methods: {
    session: {
      create: async (config: EmbodyBrowserConfig, options?: CreateBrowserSessionOptions) => {
        const { username, accessKey, os, endpoint } = resolveConfig(config);
        // No REST create call: the ID is local and the browser is allocated
        // when the client opens the connect URL.
        const session: EmbodyBrowserSession = {
          sessionId: randomUUID(),
          os,
          capabilities: buildCapabilities(config, os, options),
          createdAt: Date.now(),
        };
        sessions.set(session.sessionId, { session, username, endpoint });
        return {
          session,
          sessionId: session.sessionId,
          connectUrl: buildConnectUrl(endpoint, username, accessKey, session.capabilities),
          status: 'created',
        };
      },

      getById: async (config: EmbodyBrowserConfig, sessionId: string) => {
        const resolved = resolveConfig(config);
        const session = findSession(resolved, sessionId);
        if (!session) return null;
        return {
          session,
          sessionId: session.sessionId,
          connectUrl: buildConnectUrl(resolved.endpoint, resolved.username, resolved.accessKey, session.capabilities),
          status: 'created',
        };
      },

      list: async (config: EmbodyBrowserConfig) => {
        const resolved = resolveConfig(config);
        // connectUrl is deliberately omitted: it embeds the account-wide access
        // key, and one copy per entry widens the leak surface (logs, traces).
        // Callers that need a connectable URL use getConnectUrl(sessionId).
        return [...sessions.values()]
          .filter((record) => isOwnedBy(record, resolved))
          .map(({ session }) => ({
            session,
            sessionId: session.sessionId,
            status: 'created' as const,
          }));
      },

      destroy: async (config: EmbodyBrowserConfig, sessionId: string) => {
        // Embody has no call to end a session: closing the CDP connection
        // (browser.close()) ends it and deletes the browser, and an idle
        // session ends after idleTimeout. destroy drops the local record.
        if (findSession(resolveConfig(config), sessionId)) sessions.delete(sessionId);
      },

      getConnectUrl: async (config: EmbodyBrowserConfig, sessionId: string) => {
        const resolved = resolveConfig(config);
        const session = findSession(resolved, sessionId);
        if (!session) {
          throw new Error(`Unknown TestMu Embody browser session '${sessionId}'. Sessions are known only to the process, account and endpoint that created them.`);
        }
        return buildConnectUrl(resolved.endpoint, resolved.username, resolved.accessKey, session.capabilities);
      },
    },
  },
});
