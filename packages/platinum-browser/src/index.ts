/**
 * Platinum Browser Provider - Factory-based Implementation
 *
 * Cloud browsers via Platinum Browsers (https://www.platinum.dev): each browser is a Chromium in
 * its own sandbox, driven over a CDP URL. `POST /v1/browsers` answers once the browser takes
 * connections, with its `cdp_url`. Reads of a browser never carry one, so getById() and
 * getConnectUrl() mint a fresh URL (`POST /v1/browsers/:id/cdp-url`).
 */

import { randomUUID } from 'node:crypto';
import { defineBrowserProvider } from '@computesdk/provider';

import type {
  BrowserExtension,
  BrowserLog,
  BrowserProfile,
  BrowserRecording,
  BrowserSession,
  CreateBrowserExtensionOptions,
  CreateBrowserProfileOptions,
  CreateBrowserSessionOptions,
  ProxyConfig,
} from '@computesdk/provider';

declare const __PACKAGE_VERSION__: string | undefined;

/** Sent as the User-Agent of every request. tsup fills in the version at build time. */
export const USER_AGENT = `computesdk-platinum-browser/${typeof __PACKAGE_VERSION__ === 'string' ? __PACKAGE_VERSION__ : '0.0.0-dev'}`;

/**
 * A browser as the API returns it. Only the fields this package reads are typed; the rest of
 * the answer is passed through untouched.
 */
export interface PlatinumBrowser {
  id: string;
  /** `starting`, `running`, `unresponsive`, `pausing`, `paused`, `resuming`, `failed`, `deleting` or `deleted` */
  status: string;
  /** On a create's answer only. A credential that gives full control of the browser: don't log it. */
  cdp_url?: string;
  region?: string | null;
  profile_id?: string | null;
  metadata?: Record<string, string>;
  last_error?: string | null;
  created_at?: string;
  [key: string]: unknown;
}

/** A finished download, as `GET /v1/browsers/:id/downloads` lists it. */
export interface PlatinumDownload {
  name: string;
  size: number;
  mime?: string;
  created_at?: string;
  sha256?: string;
}

interface PlatinumProfile {
  id: string;
  name?: string;
  created_at?: string;
  [key: string]: unknown;
}

interface PlatinumExtension {
  id: string;
  name?: string;
  [key: string]: unknown;
}

interface PlatinumRecording {
  id: string;
  url?: string | null;
  [key: string]: unknown;
}

interface PlatinumEvent {
  type: string;
  occurred_at: string;
  reason?: string;
  [key: string]: unknown;
}

interface Page<T> {
  rows?: T[];
  has_more?: boolean;
  next_cursor?: string | null;
}

/**
 * Platinum-specific configuration options.
 */
export interface PlatinumBrowserConfig {
  /** Platinum API key - falls back to PLATINUM_API_KEY env var */
  apiKey?: string;
  /** API base URL - falls back to PLATINUM_API_URL env var, then https://api.platinum.dev */
  apiUrl?: string;
}

/** Non-2xx answer from the Platinum API. `code` is the API's error code, such as `not_found`. */
export class PlatinumApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'PlatinumApiError';
  }
}

const DEFAULT_API_URL = 'https://api.platinum.dev';

/** Platinum's regions. Any other name, such as another vendor's `us-east-1`, is left to Platinum's placement. */
export const PLATINUM_REGIONS: readonly string[] = ['eu-west', 'us-east'];

/**
 * A browser's lifetime when the caller gives no `timeout`: it is deleted after an hour, so a
 * caller that crashed never leaves one running, and billed, until someone deletes it.
 */
export const DEFAULT_TIMEOUT_SECONDS = 3600;
/** The API's cap on `max_duration_minutes`: seven days. */
const MAX_DURATION_MINUTES = 10_080;

const CREATE_TIMEOUT_MS = 240_000; // a create waits for Chromium, up to about 3.5 minutes
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_RETRIES = 3;
const RETRY_WAIT_BUDGET_MS = 30_000;
const LIST_PAGE = 200;
const LIST_MAX_ROWS = 10_000;

function resolveConfig(config: PlatinumBrowserConfig) {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.PLATINUM_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing Platinum API key. Provide 'apiKey' in config or set PLATINUM_API_KEY environment variable. ` +
        `Create a key at https://www.platinum.dev/dashboard#apikeys`,
    );
  }
  const url = new URL((config.apiUrl || env?.PLATINUM_API_URL || DEFAULT_API_URL).trim());
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`Platinum apiUrl must use https (got ${url.protocol}//${url.host})`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Platinum apiUrl must not contain credentials, a query or a fragment');
  }
  return { apiKey, apiUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}` };
}

const warned = new Set<string>();
function warnOnce(field: string, message: string) {
  if (warned.has(field)) return;
  warned.add(field);
  console.warn(`[@computesdk/platinum-browser] '${field}': ${message}`);
}

const redact = (text: string, apiKey: string) => text.split(apiKey).join('***');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── HTTP ────────────────────────────────────────────────────────────────────

const IDEMPOTENT = new Set(['GET', 'DELETE']);
/** POSTs that make something: a 503 is sent again only when the API made nothing. */
const CREATE_POSTS = new Set(['/v1/browsers', '/v1/browsers/profiles', '/v1/browsers/extensions']);
/** 503 codes the API answers a create only before it made anything (the Platinum SDKs' retry policy). */
const REFUSED_BEFORE_CREATE = new Set([
  'capacity', 'spawn_busy', 'creation_disabled', 'overloaded', 'auth_unavailable',
  'browser_template_unavailable', 'browser_recording_unavailable',
]);

interface RequestOptions {
  /** The path with ids, names and the query left out, for errors and the retry rules. */
  label: string;
  /** JSON body */
  body?: unknown;
  /** Raw body */
  upload?: { bytes: Uint8Array; contentType: string };
  /** Answer null for a 404 with one of these codes, instead of throwing */
  notFound?: readonly string[];
  /** Read the answer as bytes instead of JSON */
  bytes?: boolean;
  timeoutMs?: number;
}

function parseBody(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** `Platinum <METHOD> <path> -> HTTP <status> <code>: <message>` */
function toApiError(what: string, status: number, body: Record<string, unknown>, text: string, apiKey: string) {
  const nested = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : undefined;
  const code = [body.code, nested?.code].find((c): c is string => typeof c === 'string');
  // A body that is not JSON (an edge's HTML page, say) is quoted, shortened.
  const message = [body.error, nested?.message, body.message].find((m): m is string => typeof m === 'string')
    ?? (Object.keys(body).length ? undefined : text.trim().slice(0, 200));
  const detail = message && message !== code ? `: ${message}` : '';
  return new PlatinumApiError(status, redact(`${what} -> HTTP ${status} ${code ?? ''}`.trim() + detail, apiKey), code);
}

/** Whether a refused request may be sent again: the API's own word first (`Should-Retry`, `retryable`). */
function retryable(res: Response, body: Record<string, unknown>, code: string | undefined, method: string, createPost: boolean) {
  const told = res.headers.get('should-retry')?.trim().toLowerCase();
  if (told === 'true' || told === 'false') return told === 'true';
  if (typeof body.retryable === 'boolean') return body.retryable;
  if (res.status === 503 && createPost) return REFUSED_BEFORE_CREATE.has(code ?? '');
  if (res.status === 429 || res.status === 503) return true;
  return (res.status === 502 || res.status === 504) && IDEMPOTENT.has(method);
}

/** Retry-After (seconds), else exponential backoff with jitter. */
function retryDelay(res: Response | undefined, body: Record<string, unknown>, attempt: number): number {
  const header = res?.headers.get('retry-after')?.trim();
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  if (typeof body.retry_after === 'number' && body.retry_after >= 0) return body.retry_after * 1000;
  return Math.min(100 * 2 ** attempt, 10_000) * (0.5 + Math.random() / 2);
}

async function request<T>(
  config: PlatinumBrowserConfig,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: RequestOptions,
): Promise<T | null> {
  const { apiKey, apiUrl } = resolveConfig(config);
  const what = `Platinum ${method} ${options.label}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${apiKey}`,
    'user-agent': USER_AGENT,
    accept: options.bytes ? '*/*' : 'application/json',
  };
  let payload: string | Uint8Array | undefined;
  if (options.upload) {
    headers['content-type'] = options.upload.contentType;
    payload = options.upload.bytes;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  const createPost = method === 'POST' && CREATE_POSTS.has(options.label);
  let waited = 0;
  const wait = async (ms: number, attempt: number) => {
    if (attempt >= MAX_RETRIES || waited + ms > RETRY_WAIT_BUDGET_MS) return false;
    waited += ms;
    await sleep(ms);
    return true;
  };

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${apiUrl}${path}`, {
        method,
        headers,
        body: payload as BodyInit | undefined,
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // The request may have reached the API: only a repeat that changes nothing is sent.
      if (IDEMPOTENT.has(method) && (await wait(retryDelay(undefined, {}, attempt), attempt))) continue;
      const reason = error instanceof Error ? error.message : String(error);
      throw Object.assign(new Error(redact(`${what} failed: ${reason}`, apiKey)), { cause: error });
    }

    if (res.ok) {
      if (options.bytes) return Buffer.from(await res.arrayBuffer()) as T;
      const text = await res.text();
      if (!text.trim()) return null;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new PlatinumApiError(res.status, `${what} -> HTTP ${res.status}: the answer is not JSON`);
      }
    }

    const text = await res.text().catch(() => '');
    const body = parseBody(text);
    const error = toApiError(what, res.status, body, text, apiKey);
    if (res.status === 404 && options.notFound?.includes(error.code ?? '')) return null;
    if (retryable(res, body, error.code, method, createPost) && (await wait(retryDelay(res, body, attempt), attempt))) continue;
    throw error;
  }
}

/** Every row of a paged list (`limit` + `offset`, `has_more`). */
async function listAll<T>(config: PlatinumBrowserConfig, path: string, label: string): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < LIST_MAX_ROWS; offset += LIST_PAGE) {
    const page = await request<Page<T>>(config, 'GET', `${path}?limit=${LIST_PAGE}&offset=${offset}`, { label });
    rows.push(...(page?.rows ?? []));
    if (!page?.has_more || !page.rows?.length) break;
  }
  return rows;
}

const enc = encodeURIComponent;
const browserPath = (id: string) => `/v1/browsers/${enc(id)}`;

// ─── Session options ─────────────────────────────────────────────────────────

function maxDurationMinutes(timeout: number | undefined): number {
  const seconds = timeout ?? DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`Platinum timeout must be a positive number of seconds (got ${timeout})`);
  }
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= MAX_DURATION_MINUTES) return minutes;
  warnOnce('timeout', `capped at ${MAX_DURATION_MINUTES} minutes (7 days), the longest a Platinum browser runs in one go.`);
  return MAX_DURATION_MINUTES;
}

function toProxy(proxies: boolean | ProxyConfig[] | undefined): Record<string, unknown> | undefined {
  if (proxies === true) return { type: 'managed', country: 'US' };
  if (!Array.isArray(proxies) || proxies.length === 0) return undefined;

  const [first] = proxies;
  if (proxies.length > 1) warnOnce('proxies', 'a Platinum browser uses one proxy; only the first entry is applied.');
  if (first.domainPattern) warnOnce('proxies.domainPattern', 'Platinum has no per-domain proxy rules; the proxy carries every request.');
  const geo = first.geolocation ?? {};
  const country = geo.country?.toUpperCase();

  if (first.type === 'custom') {
    if (!first.server) {
      throw new Error(`Platinum custom proxy needs 'server': an http://, https:// or socks5:// URL with host and port`);
    }
    if (geo.state || geo.city) warnOnce('proxies.geolocation', 'a custom proxy picks its own exit; only the country is used.');
    return {
      server: first.server,
      ...(first.username ? { username: first.username } : {}),
      ...(first.password ? { password: first.password } : {}),
      ...(country ? { country } : {}),
    };
  }
  if (first.type === 'datacenter') {
    // A browser without a proxy already leaves from its host's datacenter address.
    warnOnce('proxies.datacenter', 'a Platinum browser without a proxy leaves from its datacenter address; no proxy is added.');
    return undefined;
  }
  // residential and isp: the managed residential proxy, in the country asked for.
  return {
    type: 'managed',
    country: country ?? 'US',
    ...(geo.state ? { state: geo.state } : {}),
    ...(geo.city ? { city: geo.city } : {}),
  };
}

/** Map ComputeSDK session options onto the `POST /v1/browsers` body. */
function toCreateBody(options: CreateBrowserSessionOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    // The session's lifetime: the browser is deleted (not paused) when it runs out.
    max_duration_minutes: maxDurationMinutes(options.timeout),
    on_expire: 'delete',
  };
  if (options.viewport) body.viewport = { width: options.viewport.width, height: options.viewport.height };
  if (options.region !== undefined) {
    if (PLATINUM_REGIONS.includes(options.region)) body.region = options.region;
    else warnOnce('region', `'${options.region}' is not a Platinum region (${PLATINUM_REGIONS.join(', ')}); Platinum places the browser.`);
  }
  if (options.profileId) {
    // persist: every stop (destroy, timeout) saves the browser back into the profile first.
    body.profile_id = options.profileId;
    body.persist = true;
  }
  if (options.extensionIds?.length) body.extensions = [...options.extensionIds];
  if (options.userMetadata && Object.keys(options.userMetadata).length > 0) body.metadata = { ...options.userMetadata };
  if (options.recording === true) body.record = true;
  const proxy = toProxy(options.proxies);
  if (proxy) body.proxy = proxy;

  // stealth: true. Every Platinum browser already presents one consistent desktop Chrome: its
  // fingerprint is on unless the create turns it off. Citations are to the Platinum docs,
  // https://www.platinum.dev/docs/<page>, by source line as of 2026-12-11:
  //   browsers-identity.md:12  "Pass `fingerprint` at create. Without it, the browser presents a
  //                            US desktop on Linux."
  //   browsers-identity.md:14  "The user agent and client hints agree with the platform and never
  //                            say `HeadlessChrome`."
  // What stealth adds is Platinum's anti-bot handling:
  //
  // - `captcha: { solve: "auto" }`:
  //   browsers-captcha.md:7    "A browser created with `captcha: { solve: "auto" }` gets past the
  //                            CAPTCHAs it meets by itself. Your code opens a page and carries on"
  //   browsers-captcha.md:42   its ladder tries the browser's identity, a wait and a click before
  //                            a paid solve; :127 a solve is billed only when it works; :154 the
  //                            platform caps each browser at 100 solves and $0.50.
  //   browsers-captcha.md:162-163  `auto` is the mode for agents and one-off tasks.
  // - `mode: "auto"`, only when the caller left `proxies` out and named no profile:
  //   browsers-auto.md:7       "A browser created with `mode: "auto"` chooses what you leave out."
  //   browsers-auto.md:33, :44 it starts on its datacenter address and, when a site blocks it,
  //                            takes a residential exit in its country and loads the page again.
  //   A proxy fixes the network, so auto has nothing to choose (browsers-auto.md:29);
  //   `proxies: false` asks for no proxy; a profile keeps its network for life, and a create
  //   with both answers `400 auto_mode_profile` (browsers-auto.md:11).
  //
  // Not `solve_captchas: true`, the older click-only option: it is independent of `captcha`
  // (browsers-captcha.md:102), and an organization creates at most 20 such browsers an hour in
  // each region (browsers-identity.md:371), too few for concurrent sessions.
  //
  // `captcha` and `mode` are granted per organization: without the grant a create answers
  // `403 captcha_solving_not_enabled` (browsers-captcha.md:9) or `403 auto_mode_not_enabled`
  // (browsers-auto.md:9). create() then leaves the field out, warns once, and creates the browser
  // without it.
  if (options.stealth === true) {
    body.captcha = { solve: 'auto' };
    if (options.proxies === undefined && !options.profileId) body.mode = 'auto';
  }

  if (options.keepAlive === false) {
    warnOnce('keepAlive', 'a Platinum browser runs until destroy() or its timeout, not until the client disconnects.');
  }
  if (options.logging === false) warnOnce('logging', 'Platinum always records a browser\'s lifecycle events.');
  return body;
}

/** Create fields an organization must be granted, by the code a create without the grant answers. */
const GRANTED_FIELDS = new Map([
  ['captcha_solving_not_enabled', 'captcha'],
  ['auto_mode_not_enabled', 'mode'],
]);
/** Granted fields a provider instance's organization was refused, so later creates leave them out. */
const refusedFields = new WeakMap<PlatinumBrowserConfig, Set<string>>();

// ─── Session reads ───────────────────────────────────────────────────────────

const STATUSES: Record<string, BrowserSession['status']> = {
  starting: 'created',
  running: 'running',
  // Chromium stopped answering and restarts by itself within about a minute.
  unresponsive: 'running',
  pausing: 'created',
  paused: 'created',
  resuming: 'created',
  failed: 'failed',
  deleting: 'completed',
  deleted: 'completed',
};
const ENDED = new Set(['failed', 'deleting', 'deleted']);

function toStatus(browser: PlatinumBrowser): BrowserSession['status'] {
  // on_expire "delete" names max_duration_minutes in last_error.
  if (browser.status === 'deleted' && browser.last_error?.includes('max_duration_minutes')) return 'timed_out';
  return STATUSES[browser.status] ?? 'created';
}

async function mintConnectUrl(config: PlatinumBrowserConfig, sessionId: string): Promise<string> {
  const minted = await request<{ cdp_url?: string }>(config, 'POST', `${browserPath(sessionId)}/cdp-url`, {
    label: '/v1/browsers/:id/cdp-url',
    body: {},
  });
  if (!minted?.cdp_url) throw new Error('Platinum POST /v1/browsers/:id/cdp-url returned no cdp_url');
  return minted.cdp_url;
}

function toProfile(profile: PlatinumProfile): BrowserProfile {
  return {
    profileId: profile.id,
    name: profile.name,
    createdAt: profile.created_at ? new Date(profile.created_at) : undefined,
    metadata: { ...profile },
  };
}

function toLog(event: PlatinumEvent): BrowserLog {
  return {
    timestamp: new Date(event.occurred_at),
    level: event.type === 'browser.failed' ? 'error' : 'info',
    message: event.reason ? `${event.type}: ${event.reason}` : event.type,
    data: { ...event },
  };
}

// ─── Downloads ───────────────────────────────────────────────────────────────

/**
 * A browser's finished downloads, newest first (`GET /v1/browsers/:id/downloads`). Platinum keeps
 * every file a page downloads, whatever drives the browser. The browser must be running.
 */
export async function listSessionDownloads(config: PlatinumBrowserConfig, sessionId: string): Promise<PlatinumDownload[]> {
  const listing = await request<{ downloads?: PlatinumDownload[] }>(config, 'GET', `${browserPath(sessionId)}/downloads`, {
    label: '/v1/browsers/:id/downloads',
  });
  return listing?.downloads ?? [];
}

/** One downloaded file's bytes (`GET /v1/browsers/:id/downloads/:name`). */
export async function readSessionDownload(config: PlatinumBrowserConfig, sessionId: string, name: string): Promise<Buffer> {
  const bytes = await request<Buffer>(config, 'GET', `${browserPath(sessionId)}/downloads/${enc(name)}`, {
    label: '/v1/browsers/:id/downloads/:name',
    bytes: true,
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  return bytes ?? Buffer.alloc(0);
}

/**
 * Every finished download of a session, read whole. Downloads still in progress are left out.
 *
 * @example
 * ```ts
 * const files = await fetchSessionDownloads({ apiKey }, session.sessionId);
 * // [{ name: 'invoice-12.pdf', bytes: <Buffer ...> }]
 * ```
 */
export async function fetchSessionDownloads(
  config: PlatinumBrowserConfig,
  sessionId: string,
): Promise<{ name: string; bytes: Buffer }[]> {
  const files: { name: string; bytes: Buffer }[] = [];
  for (const { name } of await listSessionDownloads(config, sessionId)) {
    files.push({ name, bytes: await readSessionDownload(config, sessionId, name) });
  }
  return files;
}

// ─── Provider ────────────────────────────────────────────────────────────────

/**
 * Create a Platinum browser provider instance.
 */
export const platinumBrowser = defineBrowserProvider<PlatinumBrowser, PlatinumBrowserConfig>({
  name: 'platinum-browser',
  methods: {
    session: {
      create: async (config: PlatinumBrowserConfig, options?: CreateBrowserSessionOptions) => {
        const body = toCreateBody(options);
        const refused = refusedFields.get(config) ?? new Set<string>();
        refusedFields.set(config, refused);
        for (const field of refused) delete body[field];

        let browser: PlatinumBrowser | null;
        for (;;) {
          try {
            browser = await request<PlatinumBrowser>(config, 'POST', '/v1/browsers', {
              label: '/v1/browsers',
              body,
              timeoutMs: CREATE_TIMEOUT_MS,
            });
            break;
          } catch (error) {
            // A 403 for a granted field is answered before anything is made.
            const code = error instanceof PlatinumApiError && error.status === 403 ? error.code ?? '' : '';
            const field = GRANTED_FIELDS.get(code);
            if (!field || !(field in body)) throw error;
            refused.add(field);
            delete body[field];
            warnOnce(`stealth.${field}`, `left out: ${code} (ask Platinum to grant it to your organization).`);
          }
        }

        if (!browser?.id || !browser.cdp_url) {
          const id = browser?.id;
          const cleanup = id
            ? await request(config, 'DELETE', browserPath(id), { label: '/v1/browsers/:id' }).then(
                () => ` (browser ${id} deleted)`,
                (error: Error) => ` (browser ${id} could not be deleted: ${error.message})`,
              )
            : '';
          throw new Error(`Platinum create returned no cdp_url${cleanup}`);
        }
        // The create answers once the browser takes connections, so its URL connects now.
        return { session: browser, sessionId: browser.id, connectUrl: browser.cdp_url, status: 'running' as const };
      },

      getById: async (config: PlatinumBrowserConfig, sessionId: string) => {
        const browser = await request<PlatinumBrowser>(config, 'GET', browserPath(sessionId), {
          label: '/v1/browsers/:id',
          notFound: ['not_found'],
        });
        if (!browser) return null;
        let connectUrl = '';
        if (!ENDED.has(browser.status)) {
          // Minting works while the browser is paused, and connecting wakes it. A browser that is
          // restarting Chromium (503) or not handed out yet (409) gets no URL now.
          connectUrl = await mintConnectUrl(config, browser.id).catch((error) => {
            if (error instanceof PlatinumApiError && (error.status === 409 || error.status === 503)) return '';
            throw error;
          });
        }
        return { session: browser, sessionId: browser.id, connectUrl, status: toStatus(browser) };
      },

      list: async (config: PlatinumBrowserConfig) => {
        const rows = await listAll<PlatinumBrowser>(config, '/v1/browsers', '/v1/browsers');
        // Lists carry no CDP URL: use getConnectUrl(sessionId).
        return rows.map((browser) => ({ session: browser, sessionId: browser.id, connectUrl: undefined, status: toStatus(browser) }));
      },

      destroy: async (config: PlatinumBrowserConfig, sessionId: string) => {
        await request(config, 'DELETE', browserPath(sessionId), { label: '/v1/browsers/:id' });
      },

      getConnectUrl: mintConnectUrl,
    },

    profile: {
      create: async (config: PlatinumBrowserConfig, options?: CreateBrowserProfileOptions) => {
        // A profile's name is unique in the organization, 1 to 64 characters.
        const name = options?.name || `computesdk-${randomUUID()}`;
        const metadata = options?.metadata && Object.keys(options.metadata).length > 0 ? { metadata: options.metadata } : {};
        const profile = await request<PlatinumProfile>(config, 'POST', '/v1/browsers/profiles', {
          label: '/v1/browsers/profiles',
          body: { name, ...metadata },
        });
        if (!profile?.id) throw new Error('Platinum POST /v1/browsers/profiles returned no id');
        return toProfile(profile);
      },

      get: async (config: PlatinumBrowserConfig, profileId: string) => {
        const profile = await request<PlatinumProfile>(config, 'GET', `/v1/browsers/profiles/${enc(profileId)}`, {
          label: '/v1/browsers/profiles/:id',
          notFound: ['not_found'],
        });
        return profile ? toProfile(profile) : null;
      },

      list: async (config: PlatinumBrowserConfig) =>
        (await listAll<PlatinumProfile>(config, '/v1/browsers/profiles', '/v1/browsers/profiles')).map(toProfile),

      delete: async (config: PlatinumBrowserConfig, profileId: string) => {
        await request(config, 'DELETE', `/v1/browsers/profiles/${enc(profileId)}`, { label: '/v1/browsers/profiles/:id' });
      },
    },

    extension: {
      create: async (config: PlatinumBrowserConfig, options: CreateBrowserExtensionOptions): Promise<BrowserExtension> => {
        // A CRX or a zip of a Manifest V3 extension, as the raw body.
        const bytes = typeof options.file === 'string' ? new TextEncoder().encode(options.file) : options.file;
        const query = options.name ? `?name=${enc(options.name)}` : '';
        const extension = await request<PlatinumExtension>(config, 'POST', `/v1/browsers/extensions${query}`, {
          label: '/v1/browsers/extensions',
          upload: { bytes, contentType: 'application/octet-stream' },
          timeoutMs: 150_000,
        });
        if (!extension?.id) throw new Error('Platinum POST /v1/browsers/extensions returned no id');
        return { extensionId: extension.id, name: extension.name };
      },

      get: async (config: PlatinumBrowserConfig, extensionId: string) => {
        const extension = await request<PlatinumExtension>(config, 'GET', `/v1/browsers/extensions/${enc(extensionId)}`, {
          label: '/v1/browsers/extensions/:id',
          notFound: ['extension_not_found'],
        });
        return extension ? { extensionId: extension.id, name: extension.name } : null;
      },

      delete: async (config: PlatinumBrowserConfig, extensionId: string) => {
        await request(config, 'DELETE', `/v1/browsers/extensions/${enc(extensionId)}`, { label: '/v1/browsers/extensions/:id' });
      },
    },

    // The browser's lifecycle events (created, ready, failed, paused, resumed, deleted) from the
    // last 7 days, oldest first. Platinum keeps no page console log.
    logs: {
      list: async (config: PlatinumBrowserConfig, sessionId: string) => {
        const logs: BrowserLog[] = [];
        let cursor: string | null | undefined;
        do {
          const query = `limit=${LIST_PAGE}${cursor ? `&cursor=${enc(cursor)}` : ''}`;
          const page = await request<Page<PlatinumEvent>>(config, 'GET', `${browserPath(sessionId)}/events?${query}`, {
            label: '/v1/browsers/:id/events',
          });
          logs.push(...(page?.rows ?? []).map(toLog));
          cursor = page?.next_cursor;
        } while (cursor && logs.length < LIST_MAX_ROWS);
        return logs;
      },
    },

    // The newest recording of a browser created with `recording: true`, an MP4 whose URL plays
    // without a credential for 6 hours. A browser records each running period separately.
    recording: {
      get: async (config: PlatinumBrowserConfig, sessionId: string): Promise<BrowserRecording | null> => {
        const label = '/v1/browsers/:id/recordings';
        const listing = await request<Page<PlatinumRecording>>(config, 'GET', `${browserPath(sessionId)}/recordings?limit=1`, {
          label,
          notFound: ['not_found'],
        });
        const newest = listing?.rows?.[0];
        if (!newest) return null;
        const recording = await request<PlatinumRecording>(config, 'GET', `${browserPath(sessionId)}/recordings/${enc(newest.id)}`, {
          label: `${label}/:rid`,
          notFound: ['not_found'],
        });
        if (!recording) return null;
        return { recordingId: recording.id, sessionId, format: 'mp4', url: recording.url ?? undefined, data: recording };
      },
    },
  },
});
