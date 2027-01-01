/**
 * Platinum Browser Provider - Factory-based Implementation
 *
 * Cloud browsers via Platinum Browsers (https://www.platinum.dev/docs/browsers): each browser is a
 * Chromium in its own sandbox, driven over a CDP URL. `POST /v1/browsers` answers once the browser
 * takes connections, with its `cdp_url`. Reads of a browser never carry one, so getById() and
 * getConnectUrl() mint a fresh URL (`POST /v1/browsers/:id/cdp-url`).
 */

import { createHash, randomUUID } from 'node:crypto';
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
  /** When the browser's `timeout` ends it; null while it is paused. */
  expires_at?: string | null;
  max_duration_minutes?: number | null;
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

/** A saved profile as the API returns it. */
export interface PlatinumProfile {
  id: string;
  name?: string;
  metadata?: Record<string, string>;
  created_at?: string;
  [key: string]: unknown;
}

/** A profile: the caller's tags at `metadata`, the API's own fields at `platinum`. */
export interface PlatinumBrowserProfile extends BrowserProfile {
  platinum: PlatinumProfile;
}

/** Extension upload options. `allowPermissions` names each dangerous permission the extension may keep. */
export interface PlatinumExtensionOptions extends CreateBrowserExtensionOptions {
  /** Such as `['debugger', 'proxy']`. Without it, an extension asking for one is refused (400 extension_permission_refused). */
  allowPermissions?: string[];
}

/**
 * Session options: ComputeSDK's own, plus any Platinum create field
 * (https://www.platinum.dev/docs/browsers#create-a-browser), sent as given. A few are typed here;
 * any other key is sent too, so a new Platinum field needs no new release of this package.
 */
export interface PlatinumSessionOptions extends CreateBrowserSessionOptions {
  /** A real Chromium window instead of headless. Not with `viewport`. */
  headful?: boolean;
  /** `false` is sent as `headful: true`. Platinum itself has no `headless` field. */
  headless?: boolean;
  /** CAPTCHA solving, such as `{ solve: 'auto', max_solves: 20, max_spend_usd: 0.05 }`. Wins over `stealth`. */
  captcha?: { solve: 'auto' | 'manual' | 'off'; max_solves?: number; max_spend_usd?: number; share_custom_proxy?: boolean };
  /** `'auto'`: the browser picks its network and moves to a residential exit when a site blocks it. Granted per organization. */
  mode?: 'auto';
  /** The desktop the browser presents, or `false` for none. */
  fingerprint?: false | { country?: string; timezone?: string; locale?: string; platform?: 'linux' | 'windows' | 'mac' };
  /** Never request a built-in list of ad and analytics hosts. */
  block_ads?: boolean;
  /** An http(s) URL the first tab opens before the create returns. */
  start_url?: string;
  /** Pause after this many idle minutes; 0 never. */
  idle_timeout_minutes?: number;
  [field: string]: unknown;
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
  /** On a create that failed after a retry: the Idempotency-Key its retries carried. Sent again with it, the create returns the browser it made. */
  idempotencyKey?: string;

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

/**
 * A browser's lifetime when the caller gives no `timeout`: it is deleted after 15 minutes, so a
 * caller that crashed never leaves one running, and billed, for long.
 */
export const DEFAULT_TIMEOUT_SECONDS = 900;
/** The API's bounds on a CDP URL's `ttl_seconds`. */
const CDP_TTL_MIN_S = 60;
const CDP_TTL_MAX_S = 86_400;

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

/** Drops the oldest entry once a map holds more than `max`. */
function bound<K, V>(map: Map<K, V>, max: number) {
  if (map.size > max) map.delete(map.keys().next().value as K);
}

// ─── Regional routing ────────────────────────────────────────────────────────
//
// The same routing as Platinum's own SDK (@platinum-dev/sdk, its regional routing).
// api.platinum.dev is served from eu-west and forwards a call about a us-east browser to us-east;
// https://us-east.api.platinum.dev reaches that control plane directly, without the extra hop.
//
// - On only for the hosted API (apiUrl https://api.platinum.dev). Any other apiUrl gets every call.
// - A call about one browser (/v1/browsers/brw_…/…) goes to the host of the region its row names,
//   learned from the API's own answers: a create, a get, a list. Profiles, extensions, events of
//   every browser and lists stay on api.platinum.dev.
// - A create that names a region goes to that region's host.
// - A create that names none goes to api.platinum.dev; the region it lands in is remembered per API
//   key for 10 minutes (1 for a token that is not a `pt_live_` key), and later region-less creates
//   go straight to that region's host with that region named: the region api.platinum.dev itself
//   placed them in (its organization's default browser region).
// - Before the first region-less create of an API key (`pt_live_…`), with nothing learned for it yet,
//   GET /v1/me is asked of every regional host at once, once per key however many creates wait on it.
//   Its `browser_create_region` (the organization's default browser region, as the API places such a
//   create) is remembered as a create's answer would be, and the creates go straight to that region's
//   host. A fresh process's first creates no longer cross the Atlantic: from a US client every create
//   of its first burst used to go through api.platinum.dev (eu-west), forwarded to us-east. The first
//   answer that names a region releases the creates; none within ME_LOOKUP_MS (or no such field) and
//   they go as before. Not for other tokens, which can change organization.
// - A regional host that cannot be reached is skipped for 5 minutes, and the call goes to
//   api.platinum.dev once when that is safe: the request never left, or it changes nothing. A browser
//   the regional host does not know is forgotten and asked of api.platinum.dev. A learned create the
//   regional host refused before making anything is sent to api.platinum.dev as the caller wrote it.
// - Hosts come only from the map below. Maps are bounded, oldest dropped first.

/** The hosted API's regional hosts, as the Platinum SDKs seed them. eu-west is api.platinum.dev itself. */
const REGIONAL_HOSTS: Readonly<Record<string, string>> = {
  'us-east': 'https://us-east.api.platinum.dev',
  'eu-west': DEFAULT_API_URL,
};
const DOWN_MS = 5 * 60_000;
const MAX_REMEMBERED = 10_000;
const MAX_LANDINGS = 1_000;
const LANDED_TTL_MS = 10 * 60_000;
const LANDED_SESSION_TTL_MS = 60_000;
/** How long the first region-less creates of a key wait for GET /v1/me before going as before. */
const ME_LOOKUP_MS = 2_000;

// /v1/browsers, then an optional browser id and the rest of the path.
const BROWSER_PATH = /^\/v1\/browsers(?:\/(brw_[A-Za-z0-9]+))?(\/[^?]*)?(?:\?.*)?$/;

interface Landing {
  region: string;
  host: string;
}

class RegionalRoutes {
  readonly home = DEFAULT_API_URL;
  private readonly hosts = new Set(Object.values(REGIONAL_HOSTS));
  private readonly ids = new Map<string, string>();
  private readonly down = new Map<string, number>();
  private readonly landings = new Map<string, { region: string; until: number }>();

  /** The host a call starts on. */
  hostFor(method: string, path: string, body: unknown): string {
    const m = BROWSER_PATH.exec(path);
    if (!m) return this.home;
    if (method === 'POST' && m[1] === undefined && m[2] === undefined) {
      const region = (body as { region?: unknown } | undefined)?.region;
      return typeof region === 'string' ? this.usable(REGIONAL_HOSTS[region]) : this.home;
    }
    return m[1] ? this.usable(this.ids.get(m[1])) : this.home;
  }

  /** Learns where browsers live from the answers the API builds itself: a create, a list, a get. */
  learn(method: string, path: string, answer: unknown) {
    const m = BROWSER_PATH.exec(path);
    if (!m || m[2] !== undefined || !answer || typeof answer !== 'object') return;
    if (m[1] === undefined) {
      if (method === 'POST') this.learnRow(answer);
      else if (method === 'GET') for (const row of (answer as Page<unknown>).rows ?? []) this.learnRow(row);
    } else if (method === 'GET' && (answer as { id?: unknown }).id === m[1]) {
      this.learnRow(answer);
    }
  }

  private learnRow(row: unknown) {
    const { id, region, api_url: told } = (row ?? {}) as { id?: unknown; region?: unknown; api_url?: unknown };
    if (typeof id !== 'string' || !id.startsWith('brw_')) return;
    // A row's api_url only picks among the hosts the map holds.
    let host = typeof region === 'string' ? REGIONAL_HOSTS[region] : undefined;
    if (typeof told === 'string') {
      try {
        const origin = new URL(told).origin;
        if (this.hosts.has(origin)) host = origin;
      } catch {
        // not a URL: the region decides
      }
    }
    if (!host) return;
    this.ids.delete(id);
    if (host === this.home) return;
    this.ids.set(id, host);
    bound(this.ids, MAX_REMEMBERED);
  }

  forget(path: string, host: string) {
    const id = BROWSER_PATH.exec(path)?.[1];
    if (id && this.ids.get(id) === host) this.ids.delete(id);
  }

  markDown(host: string) {
    this.down.set(host, Date.now() + DOWN_MS);
  }

  private isDown(host: string) {
    const until = this.down.get(host);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.down.delete(host);
    return false;
  }

  private usable(host: string | undefined) {
    return host && host !== this.home && !this.isDown(host) ? host : this.home;
  }

  /** Where a region-less create of this caller goes instead of api.platinum.dev, while what it learned is fresh. */
  learnedCreate(caller: string): Landing | null {
    const landing = this.landings.get(caller);
    if (!landing) return null;
    if (landing.until <= Date.now()) {
      this.landings.delete(caller);
      return null;
    }
    const host = REGIONAL_HOSTS[landing.region];
    return host && host !== this.home && !this.isDown(host) ? { region: landing.region, host } : null;
  }

  /** Remembers the region api.platinum.dev placed a region-less create of this caller in. */
  landed(caller: string, answer: unknown, ttlMs: number) {
    const region = (answer as { region?: unknown } | null)?.region;
    if (typeof region !== 'string' || !region) return;
    this.landings.delete(caller);
    this.landings.set(caller, { region, until: Date.now() + ttlMs });
    bound(this.landings, MAX_LANDINGS);
  }

  forgetLanding(caller: string) {
    this.landings.delete(caller);
  }

  private readonly lookups = new Map<string, Promise<void>>();

  /**
   * Before a region-less create with nothing learned: where such creates of this key land, asked of
   * every regional host at once (GET /v1/me `browser_create_region`). One round of reads per key at a
   * time, however many creates wait on it. Never throws; resolves within ME_LOOKUP_MS.
   */
  lookup(caller: string, headers: Record<string, string>): Promise<void> {
    if (this.landings.has(caller)) return Promise.resolve();
    let p = this.lookups.get(caller);
    if (!p) {
      p = this.askMe(caller, headers).finally(() => this.lookups.delete(caller));
      this.lookups.set(caller, p);
    }
    return p;
  }

  private askMe(caller: string, headers: Record<string, string>): Promise<void> {
    const hosts = [...this.hosts].filter((h) => !this.isDown(h));
    return new Promise<void>((resolve) => {
      let left = hosts.length;
      const timer = setTimeout(resolve, ME_LOOKUP_MS);
      const finish = () => { clearTimeout(timer); resolve(); };
      if (left === 0) return finish();
      for (const host of hosts) {
        fetch(`${host}/v1/me`, { method: 'GET', headers, signal: AbortSignal.timeout(ME_LOOKUP_MS) })
          .then(async (res) => (res.ok ? ((await res.json()) as { browser_create_region?: unknown }) : null))
          .then((me) => {
            const region = me?.browser_create_region;
            if (typeof region === 'string' && REGIONAL_HOSTS[region] && !this.landings.has(caller)) {
              this.landed(caller, { region }, LANDED_TTL_MS);
              finish();
            }
          })
          .catch(() => {})
          .finally(() => { if (--left === 0) finish(); });
      }
    });
  }
}

const hostedRoutes = new RegionalRoutes();

/** A digest of the key, so what its creates taught is kept per caller without keeping the key. */
const callerTag = (apiKey: string) => createHash('sha256').update(apiKey).digest('hex').slice(0, 32);

// ─── HTTP ────────────────────────────────────────────────────────────────────

const IDEMPOTENT = new Set(['GET', 'DELETE']);
/** POSTs that make something: a 503 is sent again only when the API made nothing. */
const CREATE_POSTS = new Set(['/v1/browsers', '/v1/browsers/profiles', '/v1/browsers/extensions']);
/** 503 codes the API answers a create only before it made anything (the Platinum SDKs' retry policy). */
const REFUSED_BEFORE_CREATE = new Set([
  'capacity', 'spawn_busy', 'creation_disabled', 'network_policy_unsupported', 'secrets_unsupported_host',
  'overloaded', 'auth_unavailable', 'browser_template_unavailable', 'browser_recording_unavailable',
]);
/** A connection that never opened: nothing reached the API. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

interface RequestOptions {
  /** The path with ids, names and the query left out, for errors and the retry rules. */
  label: string;
  /** JSON body */
  body?: Record<string, unknown>;
  /** Raw body */
  upload?: { bytes: Uint8Array; contentType: string };
  /**
   * A browser create: the first attempt goes without an Idempotency-Key, so a create its caller
   * abandons is deleted when the connection drops. Every attempt after it carries one key, so a
   * retry whose answer is lost is sent again without making a second browser.
   */
  keyRetries?: boolean;
  /** Answer null for a 404 with one of these codes, instead of throwing */
  notFound?: readonly string[];
  /** Read the answer as bytes instead of JSON */
  bytes?: boolean;
  /** false: one attempt, no retries */
  retry?: boolean;
  timeoutMs?: number;
}

/** A failed attempt: an answer from the API, or a request that got none. */
type Failure =
  | { kind: 'http'; error: PlatinumApiError; status: number; body: Record<string, unknown>; told: boolean | undefined; res: Response }
  | { kind: 'transport'; error: Error; neverSent: boolean; timedOut: boolean };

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

/** The API's own word on sending a request again: `Should-Retry`, else `retryable` in the body. */
function toldToRetry(res: Response, body: Record<string, unknown>): boolean | undefined {
  const told = res.headers.get('should-retry')?.trim().toLowerCase();
  if (told === 'true' || told === 'false') return told === 'true';
  return typeof body.retryable === 'boolean' ? body.retryable : undefined;
}

/** Whether a failed attempt may be sent again to the same host. `keyed`: the attempt carried an Idempotency-Key. */
function retryable(f: Failure, method: string, createPost: boolean, keyed: boolean): boolean {
  // A refused create field: create() leaves the field out instead.
  if (f.kind === 'http' && REFUSED_FIELDS.has(f.error.code ?? '')) return false;
  // A keyed create sent again returns the browser the key made, if any: it never makes a second one.
  // An unkeyed one is sent again only when it never reached the API, or the API made nothing.
  const idempotent = IDEMPOTENT.has(method) || keyed;
  if (f.kind === 'transport') return idempotent || f.neverSent;
  if (f.told !== undefined) return f.told;
  const code = f.error.code;
  if (keyed && f.status === 409 && code === 'in_progress') return true;
  if (f.status === 503 && createPost && !keyed) return REFUSED_BEFORE_CREATE.has(code ?? '');
  if (f.status === 429 || f.status === 503) return true;
  return (f.status === 502 || f.status === 504) && idempotent;
}

/** Retry-After (seconds), else exponential backoff with jitter. */
function retryDelay(f: Failure, attempt: number): number {
  if (f.kind === 'http') {
    const header = f.res.headers.get('retry-after')?.trim();
    if (header && /^\d+$/.test(header)) return Number(header) * 1000;
    if (typeof f.body.retry_after === 'number' && f.body.retry_after >= 0) return f.body.retry_after * 1000;
  }
  return Math.min(100 * 2 ** attempt, 10_000) * (0.5 + Math.random() / 2);
}

/** What a call that failed on a regional host does next (Platinum SDK regionalFallback). */
function regionalVerdict(f: Failure, method: string, path: string): { resend: boolean; down?: boolean; forget?: boolean } | null {
  if (f.kind === 'transport') return f.timedOut ? null : { resend: f.neverSent || IDEMPOTENT.has(method), down: true };
  const m = BROWSER_PATH.exec(path);
  const code = f.error.code;
  const bare = !!m?.[1] && m[2] === undefined;
  if (f.status === 404 && m?.[1] && (code === 'browser_not_found' || (bare && (!code || code === 'not_found')))) {
    return { resend: true, forget: true };
  }
  if (f.status === 409 && code === 'cross_region_in_process') return { resend: true, forget: true };
  if (f.status >= 500 && IDEMPOTENT.has(method) && !code && f.told !== false) return { resend: true };
  return null;
}

/** What a learned create that failed on a regional host does next (Platinum SDK learnedCreateFallback). */
function learnedVerdict(f: Failure): { resend: boolean; down?: boolean; forget?: boolean } | null {
  if (f.kind === 'transport') return f.timedOut ? null : { resend: f.neverSent, down: true };
  const code = f.error.code;
  if ((f.status === 403 && code === 'region_not_enabled') || (f.status === 400 && Array.isArray(f.body.valid_regions))
    || (f.status === 409 && (code === 'template_not_resident' || code === 'cross_region_in_process'))) {
    return { resend: true, forget: true };
  }
  if (f.status >= 500 && (f.told === true || (f.told === undefined && f.status === 503 && REFUSED_BEFORE_CREATE.has(code ?? '')))) {
    return { resend: true };
  }
  return null;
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
  if (options.upload) headers['content-type'] = options.upload.contentType;
  else if (options.body !== undefined) headers['content-type'] = 'application/json';
  const createPost = method === 'POST' && CREATE_POSTS.has(options.label);
  // The Idempotency-Key of a browser create's retries; none on its first attempt.
  let key: string | undefined;
  const resending = () => {
    if (options.keyRetries) key ??= randomUUID();
  };

  // Regional routing: only for the hosted API, so any other apiUrl gets every call.
  const routes = apiUrl === DEFAULT_API_URL ? hostedRoutes : null;
  let origin = routes ? routes.hostFor(method, path, options.body) : apiUrl;
  const learning = !!routes && method === 'POST' && options.label === '/v1/browsers'
    && options.body !== undefined && options.body.region === undefined;
  const caller = learning ? callerTag(apiKey) : '';
  let learned = learning ? routes!.learnedCreate(caller) : null;
  if (learning && !learned && apiKey.startsWith('pt_live_')) {
    await routes!.lookup(caller, { authorization: headers.authorization, 'user-agent': USER_AGENT, accept: 'application/json' });
    learned = routes!.learnedCreate(caller);
  }
  if (learned) origin = learned.host;

  let waited = 0;
  const wait = async (ms: number, attempt: number) => {
    if (options.retry === false || attempt >= MAX_RETRIES || waited + ms > RETRY_WAIT_BUDGET_MS) return false;
    waited += ms;
    await sleep(ms);
    return true;
  };

  for (let attempt = 0; ; ) {
    const body = learned ? { ...options.body, region: learned.region } : options.body;
    let failure: Failure;
    try {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: key ? { ...headers, 'idempotency-key': key } : headers,
        body: (options.upload ? options.upload.bytes : body !== undefined ? JSON.stringify(body) : undefined) as BodyInit | undefined,
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        if (options.bytes) return Buffer.from(await res.arrayBuffer()) as T;
        const text = await res.text();
        const answer = text.trim() ? parseAnswer<T>(text, what, res.status) : null;
        if (routes) {
          routes.learn(method, path, answer);
          // api.platinum.dev's answer to a region-less create: where such creates land now.
          if (learning && !learned && origin === routes.home) {
            routes.landed(caller, answer, apiKey.startsWith('pt_live_') ? LANDED_TTL_MS : LANDED_SESSION_TTL_MS);
          }
        }
        return answer;
      }
      const text = await res.text().catch(() => '');
      const parsed = parseBody(text);
      const error = toApiError(what, res.status, parsed, text, apiKey);
      if (res.status === 404 && options.notFound?.includes(error.code ?? '')) {
        // A browser the regional host does not know is asked of api.platinum.dev first.
        if (!routes || origin === routes.home || !regionalVerdict({ kind: 'http', error, status: 404, body: parsed, told: undefined, res }, method, path)) {
          return null;
        }
      }
      failure = { kind: 'http', error, status: res.status, body: parsed, told: toldToRetry(res, parsed), res };
    } catch (error) {
      if (error instanceof PlatinumApiError) throw error;
      const cause = (error as { cause?: { code?: unknown } })?.cause;
      const timedOut = (error as Error)?.name === 'TimeoutError';
      const reason = error instanceof Error ? error.message : String(error);
      failure = {
        kind: 'transport',
        error: Object.assign(new Error(redact(`${what} failed: ${reason}`, apiKey)), { cause: error }),
        neverSent: typeof cause?.code === 'string' && NEVER_SENT.has(cause.code),
        timedOut,
      };
    }

    const keyed = key !== undefined;
    // A regional host that could not serve the call: api.platinum.dev gets it once, when that is safe.
    if (routes && origin !== routes.home) {
      const verdict = learned ? learnedVerdict(failure) : regionalVerdict(failure, method, path);
      if (verdict?.down) routes.markDown(origin);
      if (verdict?.forget) {
        if (learned) routes.forgetLanding(caller);
        else routes.forget(path, origin);
      }
      if (verdict?.resend && options.retry !== false) {
        origin = routes.home;
        learned = null;
        resending();
        continue;
      }
    }
    if (retryable(failure, method, createPost, keyed) && (await wait(retryDelay(failure, attempt), attempt))) {
      attempt++;
      resending();
      continue;
    }
    if (key) Object.assign(failure.error, { idempotencyKey: key });
    throw failure.error;
  }
}

function parseAnswer<T>(text: string, what: string, status: number): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new PlatinumApiError(status, `${what} -> HTTP ${status}: the answer is not JSON`);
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
  // Sent as is past Platinum's 7-day cap: the API rejects what it won't honor.
  return Math.ceil(seconds / 60);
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
  // residential and isp: the managed residential proxy. A state in ISO 3166-2 form (US-CA) names
  // its own country; a bare one (CA) or a city needs the country.
  if (!country && geo.city) throw new Error('Platinum proxy geolocation: a city needs a country (or an ISO 3166-2 state such as US-CA)');
  if (!country && geo.state && !/^[A-Za-z]{2}-/.test(geo.state)) {
    throw new Error(`Platinum proxy geolocation: state '${geo.state}' needs a country, or the ISO 3166-2 form such as US-CA`);
  }
  return {
    type: 'managed',
    ...(country ? { country } : geo.state ? {} : { country: 'US' }),
    ...(geo.state ? { state: geo.state } : {}),
    ...(geo.city ? { city: geo.city } : {}),
  };
}

/** Map ComputeSDK session options onto the `POST /v1/browsers` body. */
function toCreateBody(options: CreateBrowserSessionOptions = {}): Record<string, unknown> {
  // The framework's own fields are mapped below; every other key is a Platinum create field, sent
  // as given (see the end).
  const {
    proxies,
    viewport,
    timeout,
    keepAlive,
    recording,
    logging,
    stealth,
    profileId,
    extensionIds,
    region,
    userMetadata,
    // Platinum keeps every download: nothing to send.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    saveDownloads,
    ...native
  } = options as PlatinumSessionOptions;

  const body: Record<string, unknown> = {
    // The session's lifetime: the browser is deleted (not paused) when it runs out.
    max_duration_minutes: maxDurationMinutes(timeout),
    on_expire: 'delete',
  };
  if (viewport) body.viewport = { width: viewport.width, height: viewport.height };
  if (region) {
    // Another vendor's region name, such as us-east-1, means nothing to Platinum.
    if (/-\d+$/.test(region)) warnOnce('region', `'${region}' is not a Platinum region name; Platinum places the browser.`);
    else body.region = region;
  }
  if (profileId) {
    // persist: every stop (destroy, timeout) saves the browser back into the profile first.
    body.profile_id = profileId;
    body.persist = true;
  }
  if (extensionIds?.length) body.extensions = [...extensionIds];
  if (userMetadata && Object.keys(userMetadata).length > 0) body.metadata = { ...userMetadata };
  if (recording === true) body.record = true;
  // No proxy unless the caller asks for one.
  const proxy = toProxy(proxies);
  if (proxy) body.proxy = proxy;

  // stealth: true. Every Platinum browser already presents one consistent desktop Chrome: its
  // fingerprint is on unless the create turns it off
  // (https://www.platinum.dev/docs/browsers-identity#set-the-fingerprint: "Without it, the browser
  // presents a US desktop on Linux", whose user agent and client hints "never say HeadlessChrome").
  // stealth adds automatic CAPTCHA solving, `captcha: { solve: "auto" }`
  // (https://www.platinum.dev/docs/browsers-captcha): the browser "gets past the CAPTCHAs it meets
  // by itself. Your code opens a page and carries on".
  // - Its ladder tries the browser's identity, a wait and a click before a paid solve
  //   (https://www.platinum.dev/docs/browsers-captcha#what-auto-does).
  // - A solve is billed only when it works (https://www.platinum.dev/docs/browsers-captcha#what-it-costs),
  //   and each browser is capped at 100 solves and $0.50 by default
  //   (https://www.platinum.dev/docs/browsers-captcha#limits).
  // - The docs pick `auto` for agents and one-off tasks
  //   (https://www.platinum.dev/docs/browsers-captcha#which-mode-to-use).
  // Nothing else: stealth never adds a proxy or a residential exit.
  //
  // Not `solve_captchas: true`, the older click-only option: it is independent of `captcha`, and
  // an organization creates at most 20 such browsers an hour in each region (the `solve_captchas`
  // section of https://www.platinum.dev/docs/browsers-identity), too few for concurrent sessions.
  //
  // CAPTCHA solving is granted per organization: without the grant a create answers
  // `403 captcha_solving_not_enabled`, and an installation without a solver
  // `503 captcha_solving_unavailable`. Neither is retried: create() leaves `captcha` out at once
  // for 10 minutes, warns once, and creates the browser without it.
  if (stealth === true) body.captcha = { solve: 'auto' };

  if (keepAlive === false) {
    warnOnce('keepAlive', 'a Platinum browser runs until destroy() or its timeout, not until the client disconnects.');
  }
  if (logging === false) warnOnce('logging', 'Platinum always records a browser\'s lifecycle events.');

  // `headless` is the cross-provider spelling callers such as the ComputeSDK benchmarks pass to
  // every provider. Platinum has no such field (its create refuses unknown fields), only `headful`.
  const { headless, ...fields } = native;
  if (headless === false) body.headful = true;
  // Platinum's own create fields (https://www.platinum.dev/docs/browsers#create-a-browser), as
  // given, last: an explicit field wins over a mapped one, and a field this package does not know
  // yet needs no new release.
  for (const [field, value] of Object.entries(fields)) {
    if (value !== undefined) body[field] = value;
  }
  return body;
}

/**
 * Create fields an organization or installation may refuse before anything is made, by refusal
 * code, whether stealth mapped them or the caller passed them natively.
 */
const REFUSED_FIELDS = new Map([
  ['captcha_solving_not_enabled', 'captcha'],
  ['captcha_solving_unavailable', 'captcha'],
  ['auto_mode_not_enabled', 'mode'],
]);
/** How long a refused field is left out before a create asks for it again. */
const REFUSED_FIELD_TTL_MS = 10 * 60_000;
/** Fields a provider instance's organization was refused, and until when they are left out. */
const refusedFields = new WeakMap<PlatinumBrowserConfig, Map<string, number>>();

// ─── Session reads ───────────────────────────────────────────────────────────

/**
 * Platinum statuses onto ComputeSDK's. `running`: its connect URL connects. A paused browser wakes
 * when a client connects, so it reads `running`; `getInstance().status` keeps Platinum's own.
 */
const STATUSES: Record<string, BrowserSession['status']> = {
  starting: 'created',
  running: 'running',
  // Chromium stopped answering and restarts by itself within about a minute.
  unresponsive: 'created',
  pausing: 'created',
  paused: 'running',
  resuming: 'running',
  failed: 'failed',
  deleting: 'completed',
  deleted: 'completed',
};

function toStatus(browser: PlatinumBrowser): BrowserSession['status'] {
  // on_expire "delete" names max_duration_minutes in last_error.
  if (browser.status === 'deleted' && browser.last_error?.includes('max_duration_minutes')) return 'timed_out';
  return STATUSES[browser.status] ?? 'created';
}

/** What this process knows of a browser's lifetime, for the CDP URLs it mints. */
const lifetimes = new Map<string, { expiresAt: number | null; maxSeconds: number | null }>();

function rememberLifetime(browser: PlatinumBrowser) {
  const expires = browser.expires_at ? Date.parse(browser.expires_at) : NaN;
  const max = typeof browser.max_duration_minutes === 'number' ? browser.max_duration_minutes * 60 : null;
  lifetimes.delete(browser.id);
  if (Number.isNaN(expires) && max === null) return;
  lifetimes.set(browser.id, { expiresAt: Number.isNaN(expires) ? null : expires, maxSeconds: max });
  bound(lifetimes, MAX_REMEMBERED);
}

/**
 * A CDP URL that lasts as long as the browser can run, at most 24 hours: the URL a create returns
 * lasts one hour whatever the `timeout`. Unknown: the API's default, one hour.
 */
function cdpTtlSeconds(sessionId: string): number | undefined {
  const life = lifetimes.get(sessionId);
  if (!life) return undefined;
  let seconds = life.expiresAt !== null ? Math.floor((life.expiresAt - Date.now()) / 1000) : -1;
  // Past its expiry, the browser was paused and resumed since: its clock started again.
  if (seconds < CDP_TTL_MIN_S) seconds = life.maxSeconds ?? -1;
  if (seconds < CDP_TTL_MIN_S) return undefined;
  return Math.min(seconds, CDP_TTL_MAX_S);
}

async function mintConnectUrl(config: PlatinumBrowserConfig, sessionId: string, retry = true): Promise<string> {
  const ttl = cdpTtlSeconds(sessionId);
  const minted = await request<{ cdp_url?: string }>(config, 'POST', `${browserPath(sessionId)}/cdp-url`, {
    label: '/v1/browsers/:id/cdp-url',
    body: ttl !== undefined ? { ttl_seconds: ttl } : {},
    retry,
  });
  if (!minted?.cdp_url) throw new Error('Platinum POST /v1/browsers/:id/cdp-url returned no cdp_url');
  return minted.cdp_url;
}

function toProfile(profile: PlatinumProfile): PlatinumBrowserProfile {
  return {
    profileId: profile.id,
    name: profile.name,
    createdAt: profile.created_at ? new Date(profile.created_at) : undefined,
    metadata: profile.metadata && Object.keys(profile.metadata).length > 0 ? { ...profile.metadata } : undefined,
    platinum: profile,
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

async function createBrowser(config: PlatinumBrowserConfig, options?: CreateBrowserSessionOptions) {
  const body = toCreateBody(options);
  const refused = refusedFields.get(config) ?? new Map<string, number>();
  refusedFields.set(config, refused);
  for (const [field, until] of refused) {
    if (until > Date.now()) delete body[field];
    else refused.delete(field);
  }

  for (;;) {
    // The first attempt goes without an Idempotency-Key: a create whose client disconnects before
    // the answer is stopped and deleted by the API, so one its caller abandons bills nothing. It is
    // sent again only when nothing was made (a connection that never opened, 429, a 503 answered
    // before the create). Those retries carry one key, so a retry whose answer is lost (or a
    // `503 browser_not_ready`, `409 in_progress`) is sent again and returns the browser it made.
    try {
      const browser = await request<PlatinumBrowser>(config, 'POST', '/v1/browsers', {
        label: '/v1/browsers',
        body,
        keyRetries: true,
        timeoutMs: CREATE_TIMEOUT_MS,
      });
      return browser;
    } catch (error) {
      // Refused before anything was made: create without the field.
      const code = error instanceof PlatinumApiError && (error.status === 403 || error.status === 503) ? error.code ?? '' : '';
      const field = REFUSED_FIELDS.get(code);
      if (!field || !(field in body)) throw error;
      refused.set(field, Date.now() + REFUSED_FIELD_TTL_MS);
      delete body[field];
      warnOnce(`refused.${field}`, `left out for 10 minutes: ${code} (granted per organization or installation; ask Platinum).`);
    }
  }
}

/**
 * Create a Platinum browser provider instance.
 */
export const platinumBrowser = defineBrowserProvider<PlatinumBrowser, PlatinumBrowserConfig>({
  name: 'platinum-browser',
  methods: {
    session: {
      create: async (config: PlatinumBrowserConfig, options?: CreateBrowserSessionOptions) => {
        const browser = await createBrowser(config, options);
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
        rememberLifetime(browser);
        // The create answers once the browser takes connections, so its URL connects now. It lasts
        // one hour: getConnectUrl() mints one that lasts as long as the browser.
        return { session: browser, sessionId: browser.id, connectUrl: browser.cdp_url, status: 'running' as const };
      },

      getById: async (config: PlatinumBrowserConfig, sessionId: string) => {
        const browser = await request<PlatinumBrowser>(config, 'GET', browserPath(sessionId), {
          label: '/v1/browsers/:id',
          notFound: ['not_found', 'browser_not_found'],
        });
        if (!browser) return null;
        rememberLifetime(browser);
        let status = toStatus(browser);
        let connectUrl = '';
        if (status === 'running') {
          // Minting works while the browser is paused, and connecting wakes it. A browser that
          // cannot take a URL now reads `created`, so a caller waiting for `running` asks again.
          connectUrl = await mintConnectUrl(config, browser.id, false).catch((error) => {
            if (error instanceof PlatinumApiError && (error.status === 409 || error.status === 503)) return '';
            throw error;
          });
          if (!connectUrl) status = 'created';
        }
        return { session: browser, sessionId: browser.id, connectUrl, status };
      },

      list: async (config: PlatinumBrowserConfig) => {
        const rows = await listAll<PlatinumBrowser>(config, '/v1/browsers', '/v1/browsers');
        rows.forEach(rememberLifetime);
        // Lists carry no CDP URL: use getConnectUrl(sessionId).
        return rows.map((browser) => ({ session: browser, sessionId: browser.id, connectUrl: undefined, status: toStatus(browser) }));
      },

      destroy: async (config: PlatinumBrowserConfig, sessionId: string) => {
        await request(config, 'DELETE', browserPath(sessionId), { label: '/v1/browsers/:id' });
        lifetimes.delete(sessionId);
      },

      getConnectUrl: (config: PlatinumBrowserConfig, sessionId: string) => mintConnectUrl(config, sessionId),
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
        // A CRX or a zip of a Manifest V3 extension, as the raw body. A dangerous permission
        // (debugger, nativeMessaging, proxy, privacy) is refused with 400
        // extension_permission_refused unless `allowPermissions` names it.
        const bytes = typeof options.file === 'string' ? new TextEncoder().encode(options.file) : options.file;
        const allow = (options as PlatinumExtensionOptions).allowPermissions;
        const query = new URLSearchParams({
          ...(options.name ? { name: options.name } : {}),
          ...(allow?.length ? { allow_permissions: allow.join(',') } : {}),
        }).toString();
        const extension = await request<PlatinumExtension>(config, 'POST', `/v1/browsers/extensions${query ? `?${query}` : ''}`, {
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
        // The API drops recordings that stored nothing after it applies the limit: a full page,
        // newest first, so the newest one that has video is on it.
        const listing = await request<Page<PlatinumRecording>>(config, 'GET', `${browserPath(sessionId)}/recordings?limit=${LIST_PAGE}`, {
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
