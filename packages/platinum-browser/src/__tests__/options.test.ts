import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatinumApiError, fetchSessionDownloads, platinumBrowser, type PlatinumSessionOptions } from '../index';

const KEY = 'pt_test_key';
const API = 'https://api.platinum.dev';
const US_EAST = 'https://us-east.api.platinum.dev';
const pt = platinumBrowser({ apiKey: KEY });

const CDP = 'wss://cdp.example.test/devtools/browser?t=cdp1';
const browser = (id = 'brw_01ABC', status = 'running', extra: Record<string, unknown> = {}) => ({
  id,
  status,
  region: 'eu-west',
  metadata: {},
  created_at: '2026-12-11T10:00:00.000Z',
  ...extra,
});
const created = (id = 'brw_01ABC', extra: Record<string, unknown> = {}) => ({ ...browser(id), cdp_url: CDP, ...extra });

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A connection that never opened, as Node's fetch reports it. */
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });

interface Call {
  method: string;
  url: string;
  origin: string;
  path: string;
  headers: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads the fields it sent
  body: any;
}

/** GET /v1/me, the create-region lookup: answered by `meAnswer` (by default an organization with no default
 *  browser region) and recorded in `meCalls`, apart from the line of responses the other requests take. */
let meAnswer: (origin: string) => Promise<Response> = async () => json({});
const meCalls: string[] = [];

/** Answers each request with the next response in line (an Error is thrown), then with a created browser. */
function mockFetch(...responses: Array<Response | Error>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/v1/me') {
        meCalls.push(url.origin);
        return meAnswer(url.origin);
      }
      const raw = init.body;
      calls.push({
        method: init.method!,
        url: input,
        origin: url.origin,
        path: `${url.pathname}${url.search}`,
        headers: init.headers as Record<string, string>,
        body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      });
      const next = responses.shift() ?? json(created(), 201);
      if (next instanceof Error) throw next;
      return next;
    }),
  );
  return calls;
}

/** A fresh copy of the module: its warn-once set, routes and remembered lifetimes start empty. */
async function freshModule() {
  vi.resetModules();
  return import('../index');
}
async function fresh(config: { apiKey?: string; apiUrl?: string } = { apiKey: KEY }) {
  return (await freshModule()).platinumBrowser(config);
}

afterEach(() => {
  meAnswer = async () => json({});
  meCalls.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const DEFAULT_BODY = { max_duration_minutes: 15, on_expire: 'delete' };

describe('platinum-browser create', () => {
  it('creates a browser in one request and returns its cdp_url as connectUrl', async () => {
    const calls = mockFetch(json(created(), 201));
    const session = await pt.session.create();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${API}/v1/browsers`, body: DEFAULT_BODY });
    expect(calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].headers['user-agent']).toMatch(/^computesdk-platinum-browser\/\S+$/);
    expect(calls[0].headers['content-type']).toBe('application/json');
    expect(calls[0].headers).not.toHaveProperty('idempotency-key');
    expect(session.sessionId).toBe('brw_01ABC');
    expect(session.connectUrl).toBe(CDP);
    expect(session.status).toBe('running');
    expect(session.getInstance().region).toBe('eu-west');
  });

  it('maps session options onto the documented create fields', async () => {
    const calls = mockFetch();
    await pt.session.create({
      timeout: 299.5,
      viewport: { width: 1920, height: 1080 },
      region: 'eu-west',
      profileId: 'bpf_01P',
      extensionIds: ['bex_01E'],
      userMetadata: { run: 'r1' },
      recording: true,
      keepAlive: true,
      saveDownloads: true,
      proxies: [{ type: 'residential', geolocation: { country: 'de', state: 'DE-BE', city: 'Berlin' } }],
    });
    expect(calls[0].body).toEqual({
      max_duration_minutes: 5,
      on_expire: 'delete',
      viewport: { width: 1920, height: 1080 },
      region: 'eu-west',
      profile_id: 'bpf_01P',
      persist: true,
      extensions: ['bex_01E'],
      metadata: { run: 'r1' },
      record: true,
      proxy: { type: 'managed', country: 'DE', state: 'DE-BE', city: 'Berlin' },
    });
  });

  it('sends no proxy, no region and no CAPTCHA solving unless asked', async () => {
    const calls = mockFetch();
    await pt.session.create({ keepAlive: true, saveDownloads: true, recording: false, stealth: false, proxies: false });
    await pt.session.create({});
    expect(calls[0].body).toEqual(DEFAULT_BODY);
    expect(calls[1].body).toEqual(DEFAULT_BODY);
  });

  it('refuses a timeout that is not a positive number of seconds', async () => {
    const calls = mockFetch();
    await expect(pt.session.create({ timeout: 0 })).rejects.toThrow('positive number of seconds');
    await expect(pt.session.create({ timeout: Number.NaN })).rejects.toThrow('positive number of seconds');
    expect(calls).toHaveLength(0);
  });

  it('passes a timeout past seven days through unchanged, without a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch();
    await provider.session.create({ timeout: 30 * 86400 });
    expect(calls[0].body.max_duration_minutes).toBe(30 * 1440);
    expect(warn).not.toHaveBeenCalled();
  });

  it('passes a region through, and drops another vendor\'s region name with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch();
    await provider.session.create({ region: 'ap-south' });
    await provider.session.create({ region: 'us-east-1' });
    await provider.session.create({ region: 'eu-central-2' });
    expect(calls[0].body.region).toBe('ap-south');
    expect(calls[1].body).toEqual(DEFAULT_BODY);
    expect(calls[2].body).toEqual(DEFAULT_BODY);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("'us-east-1' is not a Platinum region name");
  });

  it('warns once each for keepAlive: false and logging: false', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    mockFetch();
    await provider.session.create({ keepAlive: false, logging: false });
    await provider.session.create({ keepAlive: false, logging: false });
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      expect.stringContaining("'keepAlive'"),
      expect.stringContaining("'logging'"),
    ]);
  });
});

describe('platinum-browser proxies', () => {
  it('maps proxies: true to the managed residential proxy in the US', async () => {
    const calls = mockFetch();
    await pt.session.create({ proxies: true });
    expect(calls[0].body.proxy).toEqual({ type: 'managed', country: 'US' });
  });

  it('maps a residential or isp proxy without geolocation to the US', async () => {
    const calls = mockFetch();
    await pt.session.create({ proxies: [{ type: 'isp' }] });
    expect(calls[0].body.proxy).toEqual({ type: 'managed', country: 'US' });
  });

  it('lets an ISO 3166-2 state name its own country, and refuses a state or city it cannot place', async () => {
    const calls = mockFetch();
    await pt.session.create({ proxies: [{ type: 'residential', geolocation: { state: 'DE-BE' } }] });
    expect(calls[0].body.proxy).toEqual({ type: 'managed', state: 'DE-BE' });
    await expect(pt.session.create({ proxies: [{ type: 'residential', geolocation: { state: 'CA' } }] })).rejects.toThrow(
      "state 'CA' needs a country, or the ISO 3166-2 form such as US-CA",
    );
    await expect(pt.session.create({ proxies: [{ type: 'residential', geolocation: { city: 'Berlin' } }] })).rejects.toThrow(
      'a city needs a country',
    );
    expect(calls).toHaveLength(1);
  });

  it('maps a custom proxy to the documented server, username, password and country', async () => {
    const calls = mockFetch();
    await pt.session.create({
      proxies: [{ type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'me', password: 'pw', geolocation: { country: 'fr' } }],
    });
    expect(calls[0].body.proxy).toEqual({ server: 'socks5://proxy.example.com:1080', username: 'me', password: 'pw', country: 'FR' });
  });

  it('refuses a custom proxy without a server before any request', async () => {
    const calls = mockFetch();
    await expect(pt.session.create({ proxies: [{ type: 'custom' }] })).rejects.toThrow("Platinum custom proxy needs 'server'");
    expect(calls).toHaveLength(0);
  });

  it('adds no proxy for a datacenter proxy, with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch();
    await provider.session.create({ proxies: [{ type: 'datacenter', geolocation: { country: 'US' } }] });
    expect(calls[0].body).toEqual(DEFAULT_BODY);
    expect(warn.mock.calls[0][0]).toContain("'proxies.datacenter'");
  });
});

describe('platinum-browser stealth', () => {
  it('turns on CAPTCHA solving only: no proxy, no mode', async () => {
    const calls = mockFetch();
    await pt.session.create({ stealth: true });
    await pt.session.create({ stealth: true, proxies: true });
    await pt.session.create({ stealth: true, profileId: 'bpf_01P' });
    expect(calls[0].body).toEqual({ ...DEFAULT_BODY, captcha: { solve: 'auto' } });
    expect(calls[1].body).toEqual({ ...DEFAULT_BODY, proxy: { type: 'managed', country: 'US' }, captcha: { solve: 'auto' } });
    expect(calls[2].body).toEqual({ ...DEFAULT_BODY, profile_id: 'bpf_01P', persist: true, captcha: { solve: 'auto' } });
  });

  it('creates without CAPTCHA solving when the organization lacks the grant, and asks again later', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch(
      json({ error: 'CAPTCHA solving is not enabled for this organization', code: 'captcha_solving_not_enabled' }, 403),
      json(created(), 201),
      json(created('brw_02'), 201),
      json(created('brw_03'), 201),
    );
    expect((await provider.session.create({ stealth: true })).connectUrl).toBe(CDP);
    expect(calls[0].body.captcha).toEqual({ solve: 'auto' });
    expect(calls[1].body).toEqual(DEFAULT_BODY);

    await provider.session.create({ stealth: true });
    expect(calls[2].body).toEqual(DEFAULT_BODY);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    await provider.session.create({ stealth: true });
    expect(calls[3].body.captcha).toEqual({ solve: 'auto' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves CAPTCHA solving out at once on 503 captcha_solving_unavailable, and asks again later', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch(
      json({ error: 'not set up', code: 'captcha_solving_unavailable' }, 503, { 'retry-after': '0', 'should-retry': 'true' }),
      json(created(), 201),
      json(created('brw_02'), 201),
      json(created('brw_03'), 201),
    );
    await provider.session.create({ stealth: true });
    expect(calls).toHaveLength(2);
    expect(calls[0].body.captcha).toEqual({ solve: 'auto' });
    expect(calls[1].body).toEqual(DEFAULT_BODY);

    await provider.session.create({ stealth: true });
    expect(calls[2].body).toEqual(DEFAULT_BODY);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    await provider.session.create({ stealth: true });
    expect(calls[3].body.captcha).toEqual({ solve: 'auto' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('captcha_solving_unavailable');
  });

  it('does not retry a refusal for a field it did not send', async () => {
    const calls = mockFetch(json({ error: 'nope', code: 'captcha_solving_not_enabled' }, 403));
    await expect(pt.session.create()).rejects.toBeInstanceOf(PlatinumApiError);
    expect(calls).toHaveLength(1);
  });
});

describe('platinum-browser native create fields', () => {
  it('sends any key that is not a ComputeSDK option as given, a field this package does not know included', async () => {
    const calls = mockFetch();
    const options: PlatinumSessionOptions = {
      timeout: 600,
      headful: true,
      block_ads: true,
      fingerprint: { platform: 'windows' },
      start_url: 'https://example.com/login',
      some_future_field: { nested: [1, 2] },
    };
    await pt.session.create(options);
    expect(calls[0].body).toEqual({
      max_duration_minutes: 10,
      on_expire: 'delete',
      headful: true,
      block_ads: true,
      fingerprint: { platform: 'windows' },
      start_url: 'https://example.com/login',
      some_future_field: { nested: [1, 2] },
    });
  });

  it('lets an explicit native field win over a mapped one', async () => {
    const calls = mockFetch();
    const options: PlatinumSessionOptions = {
      stealth: true,
      captcha: { solve: 'auto', max_solves: 20, max_spend_usd: 0.05 },
      proxies: true,
      proxy: { type: 'managed', country: 'DE' },
      max_duration_minutes: 120,
      on_expire: 'pause',
    };
    await pt.session.create(options);
    expect(calls[0].body).toEqual({
      max_duration_minutes: 120,
      on_expire: 'pause',
      proxy: { type: 'managed', country: 'DE' },
      captcha: { solve: 'auto', max_solves: 20, max_spend_usd: 0.05 },
    });
  });

  it('never sends a ComputeSDK option verbatim', async () => {
    const calls = mockFetch();
    await pt.session.create({
      proxies: true,
      viewport: { width: 1280, height: 720 },
      timeout: 120,
      keepAlive: true,
      recording: true,
      logging: true,
      stealth: true,
      profileId: 'bpf_01P',
      extensionIds: ['bex_01E'],
      region: 'eu-west',
      userMetadata: { run: 'r1' },
      saveDownloads: true,
      headless: true,
    } as PlatinumSessionOptions);
    expect(Object.keys(calls[0].body).sort()).toEqual([
      'captcha', 'extensions', 'max_duration_minutes', 'metadata', 'on_expire', 'persist', 'profile_id', 'proxy', 'record', 'region', 'viewport',
    ]);
  });

  it('sends headless: false as headful, and leaves out keys set to undefined', async () => {
    const calls = mockFetch();
    await pt.session.create({ headless: false, block_ads: undefined } as PlatinumSessionOptions);
    expect(calls[0].body).toEqual({ ...DEFAULT_BODY, headful: true });
  });

  it('drops a native field the organization was refused, warns once, and asks again after 10 minutes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch(
      json({ error: 'mode "auto" is not enabled for this organization', code: 'auto_mode_not_enabled' }, 403),
      json(created(), 201),
      json({ error: 'CAPTCHA solving is not enabled for this organization', code: 'captcha_solving_not_enabled' }, 403),
      json(created('brw_02'), 201),
      json(created('brw_03'), 201),
    );
    const options = { mode: 'auto', block_ads: true } as PlatinumSessionOptions;
    await provider.session.create(options);
    await provider.session.create({ ...options, captcha: { solve: 'auto' } } as PlatinumSessionOptions);
    expect(calls.map((c) => c.body)).toEqual([
      { ...DEFAULT_BODY, mode: 'auto', block_ads: true },
      { ...DEFAULT_BODY, block_ads: true },
      { ...DEFAULT_BODY, block_ads: true, captcha: { solve: 'auto' } },
      { ...DEFAULT_BODY, block_ads: true },
    ]);
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      expect.stringContaining("'refused.mode': left out for 10 minutes: auto_mode_not_enabled"),
      expect.stringContaining("'refused.captcha': left out for 10 minutes: captcha_solving_not_enabled"),
    ]);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    await provider.session.create(options);
    expect(calls[4].body).toEqual({ ...DEFAULT_BODY, mode: 'auto', block_ads: true });
  });
});

describe('platinum-browser errors and retries', () => {
  it('names the method, the path without ids, the status, the code and the message', async () => {
    mockFetch(json({ error: 'viewport: width must be 500 to 1920', code: 'bad_request' }, 400));
    const error = await pt.session.create({ viewport: { width: 4000, height: 800 } }).catch((e) => e);
    expect(error).toBeInstanceOf(PlatinumApiError);
    expect(error.status).toBe(400);
    expect(error.code).toBe('bad_request');
    expect(error.message).toBe('Platinum POST /v1/browsers -> HTTP 400 bad_request: viewport: width must be 500 to 1920');
    expect(error.idempotencyKey).toBeUndefined();

    mockFetch(json({ error: 'browser not running', code: 'browser_not_running' }, 409));
    const minted = await pt.getConnectUrl('brw_01SECRETID').catch((e) => e);
    expect(minted.message).toBe('Platinum POST /v1/browsers/:id/cdp-url -> HTTP 409 browser_not_running: browser not running');
    expect(minted.message).not.toContain('brw_01SECRETID');
  });

  it('masks the API key in errors', async () => {
    mockFetch(json({ error: `bad key ${KEY}`, code: 'unauthorized' }, 401));
    const error = await pt.session.create().catch((e) => e);
    expect(error.message).toContain('***');
    expect(error.message).not.toContain(KEY);
  });

  it('retries a read after a 503, honouring Retry-After', async () => {
    const calls = mockFetch(json({ error: 'busy', code: 'overloaded' }, 503, { 'retry-after': '0' }), json(browser()), json({ cdp_url: CDP }));
    const session = await pt.session.getById('brw_01ABC');
    expect(session?.connectUrl).toBe(CDP);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/browsers/brw_01ABC',
      'GET /v1/browsers/brw_01ABC',
      'POST /v1/browsers/brw_01ABC/cdp-url',
    ]);
  });

  it('sends a create\'s first attempt without an Idempotency-Key, and every retry with one key', async () => {
    const calls = mockFetch(
      refused(),
      json({ error: 'cdp url not issued', code: 'browser_not_ready' }, 503, { 'retry-after': '0' }),
      json({ error: 'a create with this Idempotency-Key is in progress', code: 'in_progress' }, 409, { 'retry-after': '0' }),
      json(created(), 200),
    );
    expect((await pt.session.create()).sessionId).toBe('brw_01ABC');
    expect(calls).toHaveLength(4);
    expect(calls[0].headers).not.toHaveProperty('idempotency-key');
    const key = calls[1].headers['idempotency-key'];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls.slice(1).map((c) => c.headers['idempotency-key'])).toEqual([key, key, key]);
  });

  it('re-sends a keyed retry whose answer was lost, under the same key', async () => {
    const lost = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    const calls = mockFetch(
      json({ error: 'busy', code: 'overloaded' }, 503, { 'retry-after': '0' }),
      lost(),
      json(created(), 200),
    );
    expect((await pt.session.create()).sessionId).toBe('brw_01ABC');
    expect(calls).toHaveLength(3);
    expect(calls[0].headers).not.toHaveProperty('idempotency-key');
    expect(calls[2].headers['idempotency-key']).toBe(calls[1].headers['idempotency-key']);
  });

  it('never re-sends a first attempt that may have reached the API: an abandoned create is deleted on disconnect', async () => {
    const lost = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    let calls = mockFetch(lost());
    const error = await pt.session.create().catch((e) => e);
    expect(error.message).toBe('Platinum POST /v1/browsers failed: fetch failed');
    expect(error.idempotencyKey).toBeUndefined();
    expect(calls).toHaveLength(1);

    // browser_not_ready without a key: the API deletes the browser, since nothing can come back for it.
    calls = mockFetch(json({ error: 'cdp url not issued', code: 'browser_not_ready' }, 503, { 'retry-after': '0' }));
    await expect(pt.session.create()).rejects.toThrow('HTTP 503 browser_not_ready');
    expect(calls).toHaveLength(1);
  });

  it('re-sends another create only when the API made nothing', async () => {
    let calls = mockFetch(json({ error: 'building', code: 'overloaded' }, 503, { 'retry-after': '0' }), json({ id: 'bpf_1', name: 'p' }, 201));
    await pt.profile!.create({ name: 'p' });
    expect(calls).toHaveLength(2);

    calls = mockFetch(json({ error: 'db', code: 'unavailable' }, 503, { 'retry-after': '0' }));
    await expect(pt.profile!.create({ name: 'p' })).rejects.toThrow('HTTP 503 unavailable');
    expect(calls).toHaveLength(1);
    expect(calls[0].headers).not.toHaveProperty('idempotency-key');
  });

  it('follows Should-Retry: false', async () => {
    const calls = mockFetch(json({ error: 'quota', code: 'quota_exceeded' }, 429, { 'should-retry': 'false' }));
    await expect(pt.session.create()).rejects.toThrow('HTTP 429 quota_exceeded');
    expect(calls).toHaveLength(1);
  });

  it('deletes a browser whose create answer has no cdp_url', async () => {
    const calls = mockFetch(json(browser('brw_09'), 201), json({ id: 'brw_09', status: 'deleted' }));
    await expect(pt.session.create()).rejects.toThrow('Platinum create returned no cdp_url (browser brw_09 deleted)');
    expect(calls[1]).toMatchObject({ method: 'DELETE', path: '/v1/browsers/brw_09' });
  });

  it('refuses a plain-http API URL except on localhost', async () => {
    mockFetch();
    await expect(platinumBrowser({ apiKey: KEY, apiUrl: 'http://api.example.com' }).session.create()).rejects.toThrow('must use https');
    const calls = mockFetch();
    await platinumBrowser({ apiKey: KEY, apiUrl: 'http://localhost:8080/' }).session.create();
    expect(calls[0].url).toBe('http://localhost:8080/v1/browsers');
  });
});

describe('platinum-browser session reads', () => {
  it('returns null for a browser that does not exist, and throws for other 404s', async () => {
    mockFetch(json({ error: 'browser not found', code: 'not_found' }, 404));
    expect(await pt.session.getById('brw_none')).toBeNull();

    mockFetch(new Response('<html>Not Found</html>', { status: 404 }));
    await expect(pt.session.getById('brw_none')).rejects.toThrow('Platinum GET /v1/browsers/:id -> HTTP 404: <html>Not Found</html>');
  });

  it('mints a CDP URL for a running or paused browser, and none for an ended one', async () => {
    let calls = mockFetch(json(browser('brw_1', 'paused')), json({ cdp_url: CDP, expires_at: '2026-12-11T11:00:00Z' }));
    expect(await pt.session.getById('brw_1')).toMatchObject({ connectUrl: CDP, status: 'running' });
    expect(calls[1]).toMatchObject({ method: 'POST', path: '/v1/browsers/brw_1/cdp-url' });

    calls = mockFetch(json(browser('brw_2', 'deleted', { last_error: 'deleted at its max_duration_minutes (on_expire "delete")' })));
    expect(await pt.session.getById('brw_2')).toMatchObject({ connectUrl: '', status: 'timed_out' });
    expect(calls).toHaveLength(1);
  });

  it('reads an unresponsive browser as created, at once, without a URL', async () => {
    const calls = mockFetch(json(browser('brw_1', 'unresponsive')));
    expect(await pt.session.getById('brw_1')).toMatchObject({ connectUrl: '', status: 'created' });
    expect(calls).toHaveLength(1);
  });

  it('reads a browser that cannot take a URL now as created, without retrying the mint', async () => {
    const calls = mockFetch(json(browser('brw_1', 'running')), json({ error: 'restarting', code: 'browser_not_ready' }, 503, { 'retry-after': '5' }));
    expect(await pt.session.getById('brw_1')).toMatchObject({ connectUrl: '', status: 'created' });
    expect(calls).toHaveLength(2);
  });

  it('mints a URL that lasts as long as the browser, at most 24 hours', async () => {
    const provider = await fresh();
    const now = Date.now();
    const calls = mockFetch(
      json(created('brw_short', { max_duration_minutes: 5, expires_at: new Date(now + 300_000).toISOString() }), 201),
      json({ cdp_url: CDP }),
      json(created('brw_long', { max_duration_minutes: 10080, expires_at: new Date(now + 7 * 86400_000).toISOString() }), 201),
      json({ cdp_url: CDP }),
      json({ cdp_url: CDP }),
    );
    await provider.session.create({ timeout: 300 });
    await provider.getConnectUrl('brw_short');
    await provider.session.create({ timeout: 7 * 86400 });
    await provider.getConnectUrl('brw_long');
    await provider.getConnectUrl('brw_unknown');
    expect(calls[1].body.ttl_seconds).toBeGreaterThanOrEqual(298);
    expect(calls[1].body.ttl_seconds).toBeLessThanOrEqual(300);
    expect(calls[3].body).toEqual({ ttl_seconds: 86400 });
    expect(calls[4].body).toEqual({});
  });

  it('lists every page of browsers, with statuses and no connect URL', async () => {
    const calls = mockFetch(
      json({ rows: [browser('a', 'running'), browser('b', 'paused')], total: 3, has_more: true }),
      json({ rows: [browser('c', 'failed'), browser('d', 'starting')], total: 4, has_more: false }),
    );
    const sessions = await pt.session.list();
    expect(calls.map((c) => c.path)).toEqual(['/v1/browsers?limit=200&offset=0', '/v1/browsers?limit=200&offset=200']);
    expect(sessions.map((s) => [s.sessionId, s.status, s.connectUrl])).toEqual([
      ['a', 'running', undefined],
      ['b', 'running', undefined],
      ['c', 'failed', undefined],
      ['d', 'created', undefined],
    ]);
  });

  it('destroys with DELETE /v1/browsers/:id', async () => {
    const calls = mockFetch(json({ id: 'brw_1', status: 'deleted' }));
    await pt.session.destroy('brw_1');
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/v1/browsers/brw_1' });
  });
});

describe('platinum-browser regional routing', () => {
  const usEast = (id: string, extra: Record<string, unknown> = {}) => created(id, { region: 'us-east', ...extra });

  it('sends calls about a us-east browser to its regional host, and the rest to api.platinum.dev', async () => {
    const mod = await freshModule();
    const provider = mod.platinumBrowser({ apiKey: KEY });
    const calls = mockFetch(
      json(usEast('brw_US1'), 201),
      json(browser('brw_US1', 'running', { region: 'us-east' })),
      json({ cdp_url: CDP }),
      json({ downloads: [] }),
      json({ rows: [], next_cursor: null }),
      json({ rows: [] }),
      json({ id: 'brw_US1', status: 'deleted' }),
    );
    await provider.session.create();
    await provider.session.getById('brw_US1');
    await mod.fetchSessionDownloads({ apiKey: KEY }, 'brw_US1');
    await provider.logs!.list('brw_US1');
    await provider.profile!.list();
    await provider.session.destroy('brw_US1');
    expect(calls.map((c) => `${c.origin} ${c.method} ${c.path.split('?')[0]}`)).toEqual([
      `${API} POST /v1/browsers`,
      `${US_EAST} GET /v1/browsers/brw_US1`,
      `${US_EAST} POST /v1/browsers/brw_US1/cdp-url`,
      `${US_EAST} GET /v1/browsers/brw_US1/downloads`,
      `${US_EAST} GET /v1/browsers/brw_US1/events`,
      `${API} GET /v1/browsers/profiles`,
      `${US_EAST} DELETE /v1/browsers/brw_US1`,
    ]);
  });

  it('sends a create that names a region to that region\'s host', async () => {
    const provider = await fresh();
    const calls = mockFetch(json(usEast('brw_US2'), 201));
    await provider.session.create({ region: 'us-east' });
    expect(calls[0]).toMatchObject({ origin: US_EAST, body: { region: 'us-east' } });
  });

  it('sends later region-less creates to the region the first one landed in, per key, for a while', async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1' });
    const calls = mockFetch(json(usEast('brw_A'), 201), json(usEast('brw_B'), 201), json(usEast('brw_C'), 201));
    await provider.session.create();
    await provider.session.create();
    expect(calls[0]).toMatchObject({ origin: API, body: DEFAULT_BODY });
    expect(calls[1]).toMatchObject({ origin: US_EAST, body: { ...DEFAULT_BODY, region: 'us-east' } });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    await provider.session.create();
    expect(calls[2]).toMatchObject({ origin: API, body: DEFAULT_BODY });
  });

  it('keeps what one key learned from another key', async () => {
    const mod = await freshModule();
    const a = mod.platinumBrowser({ apiKey: 'pt_live_a' });
    const b = mod.platinumBrowser({ apiKey: 'pt_live_b' });
    const calls = mockFetch(json(usEast('brw_A'), 201), json(created('brw_B'), 201));
    await a.session.create();
    await b.session.create();
    expect(calls[1]).toMatchObject({ origin: API, body: DEFAULT_BODY });
  });

  it('sends a learned create the region refused to api.platinum.dev as the caller wrote it', async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1' });
    const calls = mockFetch(
      json(usEast('brw_A'), 201),
      json({ error: 'region us-east is not enabled', code: 'region_not_enabled' }, 403),
      json(usEast('brw_B'), 201),
    );
    await provider.session.create();
    await provider.session.create();
    expect(calls.map((c) => [c.origin, c.body.region])).toEqual([
      [API, undefined],
      [US_EAST, 'us-east'],
      [API, undefined],
    ]);
  });

  it('skips a regional host it cannot reach, and asks api.platinum.dev', async () => {
    const provider = await fresh();
    const calls = mockFetch(
      json(usEast('brw_US3'), 201),
      refused(),
      json({ cdp_url: CDP }),
      json({ cdp_url: CDP }),
    );
    await provider.session.create();
    expect(await provider.getConnectUrl('brw_US3')).toBe(CDP);
    await provider.getConnectUrl('brw_US3');
    expect(calls.map((c) => c.origin)).toEqual([API, US_EAST, API, API]);
  });

  it('forgets a browser its regional host does not know, and asks api.platinum.dev', async () => {
    const provider = await fresh();
    const calls = mockFetch(
      json(usEast('brw_US4'), 201),
      json({ error: 'browser not found', code: 'not_found' }, 404),
      json(browser('brw_US4', 'deleted', { region: 'eu-west' })),
    );
    await provider.session.create();
    expect(await provider.session.getById('brw_US4')).toMatchObject({ status: 'completed' });
    expect(calls.map((c) => c.origin)).toEqual([API, US_EAST, API]);
  });

  it('keeps every call on any other apiUrl', async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1', apiUrl: 'https://platinum.example.test' });
    const calls = mockFetch(json(usEast('brw_A'), 201), json(usEast('brw_B'), 201), json({ cdp_url: CDP }));
    await provider.session.create();
    await provider.session.create({ region: 'us-east' });
    await provider.getConnectUrl('brw_A');
    expect(calls.map((c) => c.origin)).toEqual(Array(3).fill('https://platinum.example.test'));
    expect(calls[0].body).toEqual(DEFAULT_BODY);
  });
});

describe('platinum-browser profiles', () => {
  const profile = (id = 'bpf_01P', name = 'work', metadata: Record<string, string> = {}) => ({
    id, name, metadata, format: 'state', created_at: '2026-12-11T10:00:00.000Z',
  });

  it('creates a named profile with metadata, and returns the caller\'s tags apart from the API\'s fields', async () => {
    const calls = mockFetch(json(profile('bpf_01P', 'work', { user: 'u1' }), 201));
    const made = await pt.profile!.create({ name: 'work', metadata: { user: 'u1' } });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/browsers/profiles', body: { name: 'work', metadata: { user: 'u1' } } });
    expect(made).toMatchObject({
      profileId: 'bpf_01P',
      name: 'work',
      createdAt: new Date('2026-12-11T10:00:00.000Z'),
      metadata: { user: 'u1' },
      platinum: { id: 'bpf_01P', format: 'state' },
    });
  });

  it('names an unnamed profile, since names are unique and required', async () => {
    const calls = mockFetch(json(profile('bpf_02', 'x'), 201));
    const made = await pt.profile!.create();
    expect(calls[0].body.name).toMatch(/^computesdk-[0-9a-f-]{36}$/);
    expect(calls[0].body).not.toHaveProperty('metadata');
    expect(made.metadata).toBeUndefined();
  });

  it('gets, lists and deletes profiles', async () => {
    const calls = mockFetch(
      json(profile()),
      json({ error: 'browser profile not found', code: 'not_found' }, 404),
      json({ rows: [profile('bpf_a', 'a'), profile('bpf_b', 'b')], total: 2, has_more: false }),
      json({ id: 'bpf_a', deleted: true }),
    );
    expect((await pt.profile!.get('bpf_01P'))?.profileId).toBe('bpf_01P');
    expect(await pt.profile!.get('bpf_none')).toBeNull();
    expect((await pt.profile!.list()).map((p) => p.name)).toEqual(['a', 'b']);
    await pt.profile!.delete('bpf_a');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/browsers/profiles/bpf_01P',
      'GET /v1/browsers/profiles/bpf_none',
      'GET /v1/browsers/profiles?limit=200&offset=0',
      'DELETE /v1/browsers/profiles/bpf_a',
    ]);
  });
});

describe('platinum-browser extensions, logs and recordings', () => {
  it('uploads an extension as the raw body, with its allowed permissions', async () => {
    const calls = mockFetch(json({ id: 'bex_01', name: 'wallet', chrome_id: 'abc' }, 201), json({ id: 'bex_02' }, 201));
    const file = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const ext = await pt.extension!.create({ file, name: 'wallet' });
    expect(ext).toEqual({ extensionId: 'bex_01', name: 'wallet' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/browsers/extensions?name=wallet' });
    expect(calls[0].headers['content-type']).toBe('application/octet-stream');
    expect(calls[0].body).toBe(file);

    const options: import('../index').PlatinumExtensionOptions = { file, allowPermissions: ['debugger', 'proxy'] };
    await pt.extension!.create(options);
    expect(new URL(calls[1].url).searchParams.get('allow_permissions')).toBe('debugger,proxy');

    mockFetch(json({ error: 'no such extension in your organization', code: 'extension_not_found' }, 404));
    expect(await pt.extension!.get('bex_none')).toBeNull();
  });

  it('reads lifecycle events as logs, page by page', async () => {
    const calls = mockFetch(
      json({ rows: [{ id: 'e1', type: 'browser.created', status: 'starting', occurred_at: '2026-12-11T10:00:00Z' }], has_more: true, next_cursor: 'c1' }),
      json({ rows: [{ id: 'e2', type: 'browser.failed', status: 'failed', reason: 'browser_init_failed', occurred_at: '2026-12-11T10:01:00Z' }], has_more: false, next_cursor: null }),
    );
    const logs = await pt.logs!.list('brw_1');
    expect(logs.map((l) => [l.level, l.message, l.timestamp.toISOString()])).toEqual([
      ['info', 'browser.created', '2026-12-11T10:00:00.000Z'],
      ['error', 'browser.failed: browser_init_failed', '2026-12-11T10:01:00.000Z'],
    ]);
    expect(calls.map((c) => c.path)).toEqual(['/v1/browsers/brw_1/events?limit=200', '/v1/browsers/brw_1/events?limit=200&cursor=c1']);
  });

  it('returns the newest recording with video, with its MP4 URL, or null', async () => {
    const calls = mockFetch(
      json({ rows: [{ id: 'brec_2', status: 'ready' }, { id: 'brec_1', status: 'ready' }], has_more: false }),
      json({ id: 'brec_2', status: 'ready', url: 'https://recordings.example.test/brec_2.mp4?t=x' }),
    );
    expect(await pt.recording!.get('brw_1')).toMatchObject({
      recordingId: 'brec_2',
      sessionId: 'brw_1',
      format: 'mp4',
      url: 'https://recordings.example.test/brec_2.mp4?t=x',
    });
    expect(calls.map((c) => c.path)).toEqual(['/v1/browsers/brw_1/recordings?limit=200', '/v1/browsers/brw_1/recordings/brec_2']);

    mockFetch(json({ rows: [], has_more: false }));
    expect(await pt.recording!.get('brw_1')).toBeNull();
  });
});

describe('fetchSessionDownloads', () => {
  it('lists the downloads and reads each one whole', async () => {
    const pdf = Buffer.from('%PDF-1.7 fake');
    const csv = Buffer.from('a,b\n1,2\n');
    const calls = mockFetch(
      json({
        downloads: [
          { name: 'invoice 12.pdf', size: pdf.length, mime: 'application/pdf', sha256: 'x' },
          { name: 'data.csv', size: csv.length, mime: 'text/csv', sha256: 'y' },
        ],
        running: [{ name: 'big.zip', received_bytes: 10 }],
        total_bytes: pdf.length + csv.length,
      }),
      new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf' } }),
      new Response(csv, { status: 200, headers: { 'content-type': 'text/csv' } }),
    );
    const files = await fetchSessionDownloads({ apiKey: KEY }, 'brw_1');
    expect(files).toEqual([
      { name: 'invoice 12.pdf', bytes: pdf },
      { name: 'data.csv', bytes: csv },
    ]);
    expect(Buffer.isBuffer(files[0].bytes)).toBe(true);
    expect(calls.map((c) => c.path)).toEqual([
      '/v1/browsers/brw_1/downloads',
      '/v1/browsers/brw_1/downloads/invoice%2012.pdf',
      '/v1/browsers/brw_1/downloads/data.csv',
    ]);
    expect(calls[1].headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('answers an empty list when nothing was downloaded', async () => {
    mockFetch(json({ downloads: [], running: [], total_bytes: 0 }));
    expect(await fetchSessionDownloads({ apiKey: KEY }, 'brw_1')).toEqual([]);
  });

  it('names the refusal of a paused browser', async () => {
    mockFetch(json({ error: 'resume it first', code: 'browser_not_running' }, 409));
    await expect(fetchSessionDownloads({ apiKey: KEY }, 'brw_1')).rejects.toThrow(
      'Platinum GET /v1/browsers/:id/downloads -> HTTP 409 browser_not_running: resume it first',
    );
  });
});

describe('platinum-browser configuration', () => {
  it('reads only PLATINUM_API_KEY and PLATINUM_API_URL from the environment', async () => {
    vi.stubEnv('SOME_OTHER_VAR', '1');
    vi.stubEnv('ANOTHER_API_KEY', 'another_key');
    vi.stubEnv('ANOTHER_API_URL', 'https://another.example.test');
    const calls = mockFetch();
    await pt.session.create({ stealth: true, viewport: { width: 1280, height: 720 } });
    expect(calls[0].url).toBe(`${API}/v1/browsers`);
    expect(calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].body).toEqual({ ...DEFAULT_BODY, viewport: { width: 1280, height: 720 }, captcha: { solve: 'auto' } });

    vi.stubEnv('PLATINUM_API_KEY', '');
    await expect(platinumBrowser({}).session.create()).rejects.toThrow("Missing Platinum API key. Provide 'apiKey'");
  });

  it('falls back to PLATINUM_API_KEY and PLATINUM_API_URL', async () => {
    vi.stubEnv('PLATINUM_API_KEY', 'env_key');
    vi.stubEnv('PLATINUM_API_URL', 'https://platinum.example.test/');
    const calls = mockFetch();
    await platinumBrowser({}).session.create();
    expect(calls[0].url).toBe('https://platinum.example.test/v1/browsers');
    expect(calls[0].headers.authorization).toBe('Bearer env_key');
  });
});

describe('platinum-browser create region lookup', () => {
  const region = (r: string | undefined) => async () => json(r ? { orgId: 'org_x', browser_create_region: r } : { orgId: 'org_x' });

  it("asks GET /v1/me of every host before a fresh key's first region-less create, and creates straight in the region it names", async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1' });
    meAnswer = region('us-east');
    const calls = mockFetch(json(created('brw_US1', { region: 'us-east' }), 201));
    await provider.session.create();
    expect([...meCalls].sort()).toEqual([API, US_EAST].sort());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ origin: US_EAST, body: { ...DEFAULT_BODY, region: 'us-east' } });
  });

  it('asks once for a burst, however many creates wait on it', async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1' });
    meAnswer = region('us-east');
    const calls = mockFetch(...['brw_1', 'brw_2', 'brw_3'].map((id) => json(created(id, { region: 'us-east' }), 201)));
    await Promise.all([provider.session.create(), provider.session.create(), provider.session.create()]);
    expect(meCalls).toHaveLength(2);
    expect(calls.map((c) => [c.origin, c.body.region])).toEqual([[US_EAST, 'us-east'], [US_EAST, 'us-east'], [US_EAST, 'us-east']]);
  });

  it('goes on at the first answer that names a region, without waiting for a slow host', async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1' });
    meAnswer = async (origin) => {
      if (origin === API) await sleepMs(1_500);
      return json({ browser_create_region: 'us-east' });
    };
    const calls = mockFetch(json(created('brw_US1', { region: 'us-east' }), 201));
    const t0 = Date.now();
    await provider.session.create();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(calls[0].origin).toBe(US_EAST);
  });

  it('creates as before when no answer names a region, or the read fails', async () => {
    for (const answer of [region(undefined), async () => json({ error: 'boom' }, 500)]) {
      const provider = await fresh({ apiKey: 'pt_live_k1' });
      meAnswer = answer;
      const calls = mockFetch(json(created('brw_EU1'), 201));
      await provider.session.create();
      expect(calls[0]).toMatchObject({ origin: API, body: DEFAULT_BODY });
      vi.unstubAllGlobals();
    }
  });

  it('leaves a create in the home region to api.platinum.dev, unchanged', async () => {
    const provider = await fresh({ apiKey: 'pt_live_k1' });
    meAnswer = region('eu-west');
    const calls = mockFetch(json(created('brw_EU1'), 201));
    await provider.session.create();
    expect(calls[0]).toMatchObject({ origin: API, body: DEFAULT_BODY });
  });

  it('never asks for a token that is not an API key, nor for a create that names a region', async () => {
    const session = await fresh({ apiKey: KEY });
    meAnswer = region('us-east');
    let calls = mockFetch(json(created('brw_S1'), 201));
    await session.session.create();
    expect(meCalls).toEqual([]);
    expect(calls[0].origin).toBe(API);
    const keyed = await fresh({ apiKey: 'pt_live_k1' });
    calls = mockFetch(json(created('brw_US2', { region: 'us-east' }), 201));
    await keyed.session.create({ region: 'us-east' });
    expect(meCalls).toEqual([]);
    expect(calls[0].origin).toBe(US_EAST);
  });
});

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
