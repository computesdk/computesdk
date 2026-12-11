import { randomUUID } from 'node:crypto';

export interface HeavenConfig {
  /** Heaven API key; falls back to the HEAVEN_API_KEY environment variable. */
  apiKey?: string;
  /** Heaven's domain; falls back to HEAVEN_DOMAIN, then `heaven.dev`. */
  domain?: string;
  /** Pool new Computers are created in; falls back to HEAVEN_POOL. Needed when the key reaches several pools. */
  pool?: string;
  /** Organization, for a credential that belongs to several; falls back to HEAVEN_ORGANIZATION. An API key has one and needs none. */
  organization?: string;
  /** How long `create` waits for a Computer to be running, in ms (default 300000). */
  createTimeoutMs?: number;
}

/** A Computer this provider holds: its name is its ID in every call. */
export interface HeavenComputer {
  name: string;
  config: HeavenConfig;
}

/** A refusal from Heaven's API, as it was sent (https://heaven.dev/docs/reference/errors). */
export class HeavenError extends Error {
  override name = 'HeavenError';
  constructor(
    /** Heaven's error kind: `not_found`, `conflict`, `over_capacity`, `rate_limited`, ... */
    readonly kind: string,
    message: string,
    readonly status: number,
    /** `Heaven-Request-Id`, to quote to support@heaven.dev. */
    readonly requestId?: string,
  ) {
    super(message);
  }
}

const env = (name: string): string | undefined => (typeof process !== 'undefined' && process.env?.[name]) || undefined;

export const domainOf = (config: HeavenConfig): string => config.domain || env('HEAVEN_DOMAIN') || 'heaven.dev';
export const poolOf = (config: HeavenConfig): string | undefined => config.pool || env('HEAVEN_POOL');
export const organizationOf = (config: HeavenConfig): string | undefined => config.organization || env('HEAVEN_ORGANIZATION');

export function apiKeyOf(config: HeavenConfig): string {
  const key = config.apiKey || env('HEAVEN_API_KEY');
  if (!key) {
    throw new Error(
      'Missing Heaven API key.\n\n' +
      'Create one at https://heaven.dev/dashboard/settings/keys or with `heaven api-key create`.\n' +
      'Then pass it: heaven({ apiKey: "..." })\n' +
      'Or set HEAVEN_API_KEY in your environment.',
    );
  }
  return key;
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Query = Record<string, string | number | boolean | string[] | undefined>;

export interface RequestOptions {
  query?: Query;
  /** A JSON body, or bytes sent as they are. */
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /**
   * The change is safe to send again: it carries this request ID as its
   * `Idempotency-Key`, so Heaven answers a repeat with its first answer.
   */
  requestId?: string;
  /** Give a `busy` refusal back at once instead of waiting it out, for a caller with a better way to wait. */
  throwBusy?: boolean;
}

/** The longest a request waits out Heaven's rate limit before giving its refusal back. */
const RATE_LIMIT_PATIENCE_MS = 120_000;

function url(config: HeavenConfig, path: string, query?: Query): string {
  const target = new URL(path, `https://${domainOf(config)}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) target.searchParams.append(name, String(item));
  }
  return target.toString();
}

async function errorOf(response: Response): Promise<HeavenError> {
  const requestId = response.headers.get('Heaven-Request-Id') ?? undefined;
  let kind = 'unknown';
  let message = `Heaven answered HTTP ${response.status}.`;
  try {
    const parsed = await response.json() as { error?: { kind?: string; message?: string } };
    if (parsed.error?.kind) kind = parsed.error.kind;
    if (parsed.error?.message) message = parsed.error.message;
  } catch {
    // Not Heaven's JSON (a proxy's page): the status says what is known.
  }
  return new HeavenError(kind, message, response.status, requestId);
}

/** Seconds Heaven asks a rate-limited or busy caller to wait. */
function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000;
}

/**
 * Sends one request and answers its response, unread. A `rate_limited` or
 * `busy` refusal (HTTP 429) ran nothing, so it is waited out and sent again,
 * unless the caller asked for `busy` back (`throwBusy`) to wait its own way.
 * A connection that failed before any answer is retried once for a read or
 * a change with a request ID; any other change may have been made, so its
 * failure is the caller's to handle.
 */
export async function send(config: HeavenConfig, method: 'GET' | 'POST', path: string, options: RequestOptions = {}): Promise<Response> {
  const bytes = options.body instanceof Uint8Array || typeof options.body === 'string';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKeyOf(config)}`,
    'User-Agent': 'computesdk-heaven',
    ...(options.body === undefined ? {} : { 'Content-Type': bytes ? 'application/octet-stream' : 'application/json' }),
    ...(options.requestId ? { 'Idempotency-Key': options.requestId } : {}),
    ...options.headers,
  };
  const body = options.body === undefined ? undefined : bytes ? options.body as BodyInit : JSON.stringify(options.body);
  const target = url(config, path, options.query);
  const repeatable = method === 'GET' || !!options.requestId;
  const patience = Date.now() + RATE_LIMIT_PATIENCE_MS;

  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(target, { method, headers, body, signal: options.signal });
    } catch (error) {
      if (options.signal?.aborted || !repeatable || attempt > 0) throw error;
      await sleep(500);
      continue;
    }
    if (response.ok) return response;
    const refusal = await errorOf(response);
    const waitable = response.status === 429 && !(options.throwBusy && refusal.kind === 'busy');
    const wait = retryAfterMs(response);
    if (!waitable || Date.now() + wait >= patience || options.signal?.aborted) throw refusal;
    await sleep(wait);
  }
}

/** How many streamed commands and file transfers Heaven runs at once for one account; one more is refused `busy`. */
const LONG_CALLS = 512;

const places = new Map<string, { free: number; waiting: (() => void)[] }>();

/**
 * Runs a streamed command or a file transfer in one of the account's 512
 * places. The rest wait here in order, and each starts the moment one
 * ends, instead of being refused and asking again each second. Another
 * program using the same account can still take a place first; {@link send}
 * waits that `busy` out.
 */
export async function longCall<T>(config: HeavenConfig, run: () => Promise<T>): Promise<T> {
  const key = `${domainOf(config)}\n${apiKeyOf(config)}`;
  let place = places.get(key);
  if (!place) {
    place = { free: LONG_CALLS, waiting: [] };
    places.set(key, place);
  }
  if (place.free > 0) place.free -= 1;
  else await new Promise<void>(resolve => place.waiting.push(resolve));
  try {
    return await run();
  } finally {
    const next = place.waiting.shift();
    if (next) next();
    else place.free += 1;
  }
}

/** A request whose answer is Heaven's JSON envelope; answers its `data`. */
export async function call<T>(config: HeavenConfig, method: 'GET' | 'POST', path: string, options: RequestOptions = {}): Promise<T> {
  const response = await send(config, method, path, options);
  const parsed = await response.json() as { data: T };
  return parsed.data;
}

/** A change sent with a new request ID, so a repeat after a lost connection is never made twice. */
export function change<T>(config: HeavenConfig, path: string, body: Record<string, unknown>, options: RequestOptions = {}): Promise<T> {
  return call<T>(config, 'POST', path, { ...options, body, requestId: options.requestId ?? randomUUID() });
}

export interface Operation {
  id: string;
  kind: string;
  state: 'accepted' | 'complete' | 'failed' | 'superseded';
  error_code?: string;
  message?: string;
}

/**
 * Waits for an operation to finish and answers it. Heaven holds the read
 * until then; when it has too many held reads to take another (`busy`,
 * waited out by {@link send}) or its wait ends first, the operation is read
 * again until `timeoutMs` has passed.
 */
export async function finished(config: HeavenConfig, operation: Operation, timeoutMs: number): Promise<Operation> {
  const deadline = Date.now() + timeoutMs;
  let current = operation;
  while (current.state === 'accepted') {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`Heaven operation ${operation.id} (${operation.kind}) did not finish within ${timeoutMs} ms.`);
    try {
      const seconds = Math.max(1, Math.min(60, Math.floor(left / 1000)));
      const read = await call<{ operation: Operation }>(config, 'GET', '/v1/operation/', {
        query: { operation: operation.id, wait: true, timeout: `${seconds}s` },
      });
      current = read.operation;
    } catch (error) {
      // A wait that ended before the operation did answers `unknown`: read it again.
      if (!(error instanceof HeavenError) || error.kind !== 'unknown') throw error;
    }
  }
  if (current.state !== 'complete') {
    throw new Error(`Heaven operation ${current.id} (${current.kind}) ${current.state}${current.message ? `: ${current.message}` : '.'}`);
  }
  return current;
}
