import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatinumApiError, fetchSessionDownloads, platinumBrowser } from '../index';

const KEY = 'pt_test_key';
const API = 'https://api.platinum.dev';
const pt = platinumBrowser({ apiKey: KEY });

const CDP = 'wss://9222-sbx.platinum.dev/devtools/browser?t=cdp1';
const browser = (id = 'brw_01ABC', status = 'running', extra: Record<string, unknown> = {}) => ({
  id,
  status,
  region: 'eu-west',
  metadata: {},
  created_at: '2026-12-11T10:00:00.000Z',
  ...extra,
});
const created = (id = 'brw_01ABC') => ({ ...browser(id), cdp_url: CDP });

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

interface Call {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

/** Answers each request with the next response in line, then with a created browser. */
function mockFetch(...responses: Response[]) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const raw = init.body;
      calls.push({
        method: init.method!,
        url: input,
        path: `${url.pathname}${url.search}`,
        headers: init.headers as Record<string, string>,
        body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      });
      return responses.shift() ?? json(created(), 201);
    }),
  );
  return calls;
}

/** A fresh copy of the module, for the warn-once checks. */
async function fresh() {
  vi.resetModules();
  return (await import('../index')).platinumBrowser({ apiKey: KEY });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const DEFAULT_BODY = { max_duration_minutes: 60, on_expire: 'delete' };

describe('platinum-browser create', () => {
  it('creates a browser in one request and returns its cdp_url as connectUrl', async () => {
    const calls = mockFetch(json(created(), 201));
    const session = await pt.session.create();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${API}/v1/browsers`, body: DEFAULT_BODY });
    expect(calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].headers['user-agent']).toMatch(/^computesdk-platinum-browser\/\S+$/);
    expect(calls[0].headers['content-type']).toBe('application/json');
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
      region: 'us-east',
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
      region: 'us-east',
      profile_id: 'bpf_01P',
      persist: true,
      extensions: ['bex_01E'],
      metadata: { run: 'r1' },
      record: true,
      proxy: { type: 'managed', country: 'DE', state: 'DE-BE', city: 'Berlin' },
    });
  });

  it('sends nothing extra for options that are already Platinum defaults', async () => {
    const calls = mockFetch();
    await pt.session.create({ keepAlive: true, saveDownloads: true, recording: false, stealth: false, proxies: false });
    expect(calls[0].body).toEqual(DEFAULT_BODY);
  });

  it('refuses a timeout that is not a positive number of seconds', async () => {
    const calls = mockFetch();
    await expect(pt.session.create({ timeout: 0 })).rejects.toThrow('positive number of seconds');
    await expect(pt.session.create({ timeout: Number.NaN })).rejects.toThrow('positive number of seconds');
    expect(calls).toHaveLength(0);
  });

  it('caps a timeout past seven days and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch();
    await provider.session.create({ timeout: 30 * 86400 });
    await provider.session.create({ timeout: 30 * 86400 });
    expect(calls[0].body.max_duration_minutes).toBe(10080);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("'timeout'");
  });

  it('leaves a region that is not a Platinum region to Platinum, with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch();
    await provider.session.create({ region: 'us-east-1' });
    await provider.session.create({ region: 'us-east-1' });
    expect(calls[0].body).toEqual(DEFAULT_BODY);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("'us-east-1' is not a Platinum region");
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

  it('maps a residential or isp proxy without a country to the US', async () => {
    const calls = mockFetch();
    await pt.session.create({ proxies: [{ type: 'isp' }] });
    expect(calls[0].body.proxy).toEqual({ type: 'managed', country: 'US' });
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
    await expect(pt.session.create({ proxies: [{ type: 'custom' }] })).rejects.toThrow(
      "Platinum custom proxy needs 'server'",
    );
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
  it('turns on CAPTCHA solving and auto mode when no proxy was named', async () => {
    const calls = mockFetch();
    await pt.session.create({ stealth: true });
    expect(calls[0].body).toEqual({ ...DEFAULT_BODY, captcha: { solve: 'auto' }, mode: 'auto' });
  });

  it('keeps the named network: CAPTCHA solving only, with a proxy, with proxies: false, or with a profile', async () => {
    const calls = mockFetch();
    await pt.session.create({ stealth: true, proxies: true });
    await pt.session.create({ stealth: true, proxies: false });
    await pt.session.create({ stealth: true, profileId: 'bpf_01P' });
    expect(calls[0].body).toEqual({ ...DEFAULT_BODY, proxy: { type: 'managed', country: 'US' }, captcha: { solve: 'auto' } });
    expect(calls[1].body).toEqual({ ...DEFAULT_BODY, captcha: { solve: 'auto' } });
    expect(calls[2].body).toEqual({ ...DEFAULT_BODY, profile_id: 'bpf_01P', persist: true, captcha: { solve: 'auto' } });
  });

  it('creates without a field the organization was not granted, and stops sending it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = await fresh();
    const calls = mockFetch(
      json({ error: 'CAPTCHA solving is not enabled for this organization', code: 'captcha_solving_not_enabled' }, 403),
      json({ error: 'mode "auto" is not enabled for this organization', code: 'auto_mode_not_enabled' }, 403),
      json(created(), 201),
      json(created('brw_02'), 201),
    );
    const session = await provider.session.create({ stealth: true });
    expect(session.connectUrl).toBe(CDP);
    expect(calls.map((c) => Object.keys(c.body).filter((k) => k === 'captcha' || k === 'mode'))).toEqual([
      ['captcha', 'mode'],
      ['mode'],
      [],
    ]);
    await provider.session.create({ stealth: true });
    expect(calls).toHaveLength(4);
    expect(calls[3].body).toEqual(DEFAULT_BODY);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 403 for a field it did not send', async () => {
    const calls = mockFetch(json({ error: 'nope', code: 'captcha_solving_not_enabled' }, 403));
    await expect(pt.session.create()).rejects.toBeInstanceOf(PlatinumApiError);
    expect(calls).toHaveLength(1);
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

  it('re-sends a create only when the API made nothing', async () => {
    let calls = mockFetch(json({ error: 'building', code: 'browser_template_unavailable' }, 503, { 'retry-after': '0' }), json(created(), 201));
    expect((await pt.session.create()).sessionId).toBe('brw_01ABC');
    expect(calls).toHaveLength(2);

    // browser_not_ready: the browser was made and is kept; a re-send would make a second one.
    calls = mockFetch(json({ error: 'cdp url not issued for brw_01X', code: 'browser_not_ready' }, 503, { 'retry-after': '0' }));
    await expect(pt.session.create()).rejects.toThrow('HTTP 503 browser_not_ready');
    expect(calls).toHaveLength(1);

    calls = mockFetch(json({ error: 'db', code: 'unavailable', retryable: true }, 503, { 'retry-after': '0' }), json(created(), 201));
    await pt.session.create();
    expect(calls).toHaveLength(2);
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

  it('mints a CDP URL for a live browser, and none for an ended one', async () => {
    let calls = mockFetch(json(browser('brw_1', 'paused')), json({ cdp_url: CDP, expires_at: '2026-12-11T11:00:00Z' }));
    const paused = await pt.session.getById('brw_1');
    expect(paused).toMatchObject({ connectUrl: CDP, status: 'created' });
    expect(calls[1]).toMatchObject({ method: 'POST', path: '/v1/browsers/brw_1/cdp-url', body: {} });

    calls = mockFetch(json(browser('brw_2', 'deleted', { last_error: 'deleted at its max_duration_minutes (on_expire "delete")' })));
    const expired = await pt.session.getById('brw_2');
    expect(expired).toMatchObject({ connectUrl: '', status: 'timed_out' });
    expect(calls).toHaveLength(1);
  });

  it('answers an empty connectUrl while Chromium restarts', async () => {
    mockFetch(json(browser('brw_1', 'unresponsive')), json({ error: 'restarting', code: 'browser_not_ready' }, 503, { 'should-retry': 'false' }));
    expect(await pt.session.getById('brw_1')).toMatchObject({ connectUrl: '', status: 'running' });
  });

  it('getConnectUrl mints a fresh URL', async () => {
    const calls = mockFetch(json({ cdp_url: CDP }));
    expect(await pt.getConnectUrl('brw_1')).toBe(CDP);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/browsers/brw_1/cdp-url', body: {} });
  });

  it('lists every page of browsers, with statuses and no connect URL', async () => {
    const calls = mockFetch(
      json({ rows: [browser('a', 'running'), browser('b', 'paused')], total: 3, has_more: true }),
      json({ rows: [browser('c', 'failed')], total: 3, has_more: false }),
    );
    const sessions = await pt.session.list();
    expect(calls.map((c) => c.path)).toEqual(['/v1/browsers?limit=200&offset=0', '/v1/browsers?limit=200&offset=200']);
    expect(sessions.map((s) => [s.sessionId, s.status, s.connectUrl])).toEqual([
      ['a', 'running', undefined],
      ['b', 'created', undefined],
      ['c', 'failed', undefined],
    ]);
  });

  it('destroys with DELETE /v1/browsers/:id', async () => {
    const calls = mockFetch(json({ id: 'brw_1', status: 'deleted' }));
    await pt.session.destroy('brw_1');
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/v1/browsers/brw_1' });
  });
});

describe('platinum-browser profiles', () => {
  const profile = (id = 'bpf_01P', name = 'work') => ({ id, name, metadata: {}, created_at: '2026-12-11T10:00:00.000Z' });

  it('creates a named profile with metadata', async () => {
    const calls = mockFetch(json(profile(), 201));
    const created = await pt.profile!.create({ name: 'work', metadata: { user: 'u1' } });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/browsers/profiles', body: { name: 'work', metadata: { user: 'u1' } } });
    expect(created).toMatchObject({ profileId: 'bpf_01P', name: 'work', createdAt: new Date('2026-12-11T10:00:00.000Z') });
  });

  it('names an unnamed profile, since names are unique and required', async () => {
    const calls = mockFetch(json(profile('bpf_02', 'x'), 201));
    await pt.profile!.create();
    expect(calls[0].body.name).toMatch(/^computesdk-[0-9a-f-]{36}$/);
    expect(calls[0].body).not.toHaveProperty('metadata');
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
  it('uploads an extension as the raw body', async () => {
    const calls = mockFetch(json({ id: 'bex_01', name: 'wallet', chrome_id: 'abc' }, 201));
    const file = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const ext = await pt.extension!.create({ file, name: 'wallet' });
    expect(ext).toEqual({ extensionId: 'bex_01', name: 'wallet' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/browsers/extensions?name=wallet' });
    expect(calls[0].headers['content-type']).toBe('application/octet-stream');
    expect(calls[0].body).toBe(file);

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

  it('returns the newest recording with its MP4 URL, or null', async () => {
    const calls = mockFetch(
      json({ rows: [{ id: 'brec_2', status: 'ready' }], has_more: true }),
      json({ id: 'brec_2', status: 'ready', url: 'https://api.platinum.dev/rec/brec_2.mp4?t=x' }),
    );
    expect(await pt.recording!.get('brw_1')).toMatchObject({
      recordingId: 'brec_2',
      sessionId: 'brw_1',
      format: 'mp4',
      url: 'https://api.platinum.dev/rec/brec_2.mp4?t=x',
    });
    expect(calls.map((c) => c.path)).toEqual(['/v1/browsers/brw_1/recordings?limit=1', '/v1/browsers/brw_1/recordings/brec_2']);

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
    for (const [name, value] of Object.entries({
      PT_BENCH_PROXY: 'managed',
      PT_BENCH_CAPTCHA: 'auto',
      PT_BENCH_MODE: 'auto',
      PT_BENCH_REGION: 'us-east',
      PT_BENCH_HEADFUL: '1',
      PT_BENCH_NO_VIEWPORT: '1',
      PT_BENCH_POOL_LOG: '/tmp/pool.log',
      PT_TOKEN: 'pt_other_key',
      PT_API_URL: 'https://api-dev.platinum.dev',
    })) {
      vi.stubEnv(name, value);
    }
    const calls = mockFetch();
    await pt.session.create({ stealth: true, viewport: { width: 1280, height: 720 } });
    expect(calls[0].url).toBe(`${API}/v1/browsers`);
    expect(calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].body).toEqual({
      ...DEFAULT_BODY,
      viewport: { width: 1280, height: 720 },
      captcha: { solve: 'auto' },
      mode: 'auto',
    });

    // PT_TOKEN is not a key for this package.
    vi.stubEnv('PLATINUM_API_KEY', '');
    await expect(platinumBrowser({}).session.create()).rejects.toThrow("Missing Platinum API key. Provide 'apiKey'");
  });

  it('falls back to PLATINUM_API_KEY and PLATINUM_API_URL', async () => {
    vi.stubEnv('PLATINUM_API_KEY', 'pt_env_key');
    vi.stubEnv('PLATINUM_API_URL', 'https://api-staging.platinum.dev/');
    const calls = mockFetch();
    await platinumBrowser({}).session.create();
    expect(calls[0].url).toBe('https://api-staging.platinum.dev/v1/browsers');
    expect(calls[0].headers.authorization).toBe('Bearer pt_env_key');
  });
});
