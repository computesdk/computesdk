import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapSessionOptions, tinyfish } from '../index';

const SESSION = {
  session_id: 'br-test',
  cdp_url: 'wss://session.example.tinyfish.io/cdp',
  base_url: 'https://session.example.tinyfish.io',
};

function mockFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    return handler(url, init);
  }));
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// The provider caches per key, so each test uses its own key.
let keySeq = 0;
const testKey = () => `tf-key-${++keySeq}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('tinyfish option mapping', () => {
  it('defaults to a 300 s inactivity timeout and the TinyFish proxy', () => {
    expect(mapSessionOptions()).toEqual({ timeout_seconds: 300 });
    expect(mapSessionOptions({ proxies: true })).toEqual({ timeout_seconds: 300 });
  });

  it('maps keepAlive without a timeout to an hour', () => {
    expect(mapSessionOptions({ keepAlive: true }).timeout_seconds).toBe(3600);
    expect(mapSessionOptions({ keepAlive: true, timeout: 120 }).timeout_seconds).toBe(120);
  });

  it('does not warn for options left at their defaults', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mapSessionOptions({ stealth: false, recording: false, logging: false, proxies: false });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects a non-finite timeout', () => {
    expect(() => mapSessionOptions({ timeout: Number.NaN })).toThrow(/finite/);
  });

  it('clamps the timeout to the documented 5-86400 range', () => {
    expect(mapSessionOptions({ timeout: 1 }).timeout_seconds).toBe(5);
    expect(mapSessionOptions({ timeout: 10 ** 6 }).timeout_seconds).toBe(86400);
  });

  it('maps proxies onto proxy_config', () => {
    expect(mapSessionOptions({ proxies: false }).proxy_config).toEqual({ enabled: false });
    expect(
      mapSessionOptions({ proxies: [{ type: 'residential', geolocation: { country: 'de' } }] }).proxy_config,
    ).toEqual({ type: 'tinyfish', country_code: 'DE' });
    expect(
      mapSessionOptions({
        proxies: [{ type: 'custom', server: 'http://proxy:8080', username: 'u', password: 'p' }],
      }).proxy_config,
    ).toEqual({ type: 'custom', url: 'http://proxy:8080', username: 'u', password: 'p' });
    expect(() => mapSessionOptions({ proxies: [{ type: 'custom' }] })).toThrow(/server/);
  });

  it('warns once for options TinyBrowser cannot express, and sends nothing for them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const params = mapSessionOptions({ stealth: true, viewport: { width: 800, height: 600 }, region: 'eu' });
    mapSessionOptions({ stealth: true });
    expect(params).toEqual({ timeout_seconds: 300 });
    expect(warn.mock.calls.filter(([m]) => String(m).includes("'stealth'"))).toHaveLength(1);
    warn.mockRestore();
  });
});

describe('tinyfish session lifecycle against a mocked API', () => {
  it('creates, reads back, lists and destroys a session', async () => {
    const calls = mockFetch((url, init) => {
      if (init.method === 'POST') return json(SESSION, 201);
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      return json({
        items: [{ session_id: 'br-test', status: 'running' }, { session_id: 'br-old', status: 'ended' }],
        owner: 'me',
        next_cursor: null,
        has_more: false,
      });
    });
    const key = testKey();
    const tf = tinyfish({ apiKey: key });
    const session = await tf.session.create({ timeout: 60 });
    expect(session.sessionId).toBe('br-test');
    expect(session.connectUrl).toBe(SESSION.cdp_url);
    expect(calls[0]!.url.toString()).toBe('https://api.browser.tinyfish.ai/');
    expect((calls[0]!.init.headers as Record<string, string>)['X-API-Key']).toBe(key);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ timeout_seconds: 60 });

    const read = await tf.session.getById('br-test');
    expect(read?.connectUrl).toBe(SESSION.cdp_url);
    expect(read?.status).toBe('running');
    expect(calls[1]!.url.pathname).toBe('/usage');
    expect(calls[1]!.url.searchParams.get('session_id')).toBe('br-test');
    expect(await tf.session.getById('br-missing')).toBeNull();

    const listed = await tf.session.list();
    expect(listed.map((s) => s.sessionId)).toEqual(['br-test']);
    const runs = calls.at(-1)!.url;
    expect(runs.pathname).toBe('/runs');
    const days = (Date.parse(runs.searchParams.get('end_before')!) - Date.parse(runs.searchParams.get('start_after')!)) / 86400000;
    expect(days).toBeLessThanOrEqual(31);
    expect(await tf.getConnectUrl('br-test')).toBe(SESSION.cdp_url);

    await tf.session.destroy('br-test');
    expect(calls.at(-1)!.init.method).toBe('DELETE');
    expect(calls.at(-1)!.url.pathname).toBe('/br-test');
    await expect(tf.getConnectUrl('br-test')).rejects.toThrow(/create call/);
  });

  it('hides a destroyed session that /runs still reports as running', async () => {
    let runStatus = 'running';
    mockFetch((url, init) => {
      if (init.method === 'POST') return json({ ...SESSION, session_id: 'br-gone' }, 201);
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      return json({ items: [{ session_id: 'br-gone', status: runStatus }], has_more: false, next_cursor: null });
    });
    const tf = tinyfish({ apiKey: testKey() });
    await tf.session.create();
    expect((await tf.session.list()).map((s) => s.sessionId)).toEqual(['br-gone']);
    await tf.session.destroy('br-gone');
    expect(await tf.session.list()).toEqual([]);
    expect(await tf.session.getById('br-gone')).toBeNull();
    runStatus = 'ended';
    expect(await tf.session.list()).toEqual([]);
    // Seeing it ended evicts the entry, so a later running report shows again.
    runStatus = 'running';
    expect((await tf.session.list()).map((s) => s.sessionId)).toEqual(['br-gone']);
  });

  it('forgets a destroyed session after ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    mockFetch((url, init) => {
      if (init.method === 'POST') return json({ ...SESSION, session_id: 'br-stale' }, 201);
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      return json({ items: [{ session_id: 'br-stale', status: 'running' }], has_more: false, next_cursor: null });
    });
    const tf = tinyfish({ apiKey: testKey() });
    await tf.session.create();
    await tf.session.destroy('br-stale');
    expect(await tf.session.list()).toEqual([]);
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    expect((await tf.session.list()).map((s) => s.sessionId)).toEqual(['br-stale']);
  });

  it('follows the runs cursor', async () => {
    let page = 0;
    const calls = mockFetch(() => {
      page += 1;
      return json(
        page === 1
          ? { items: [{ session_id: 'a', status: 'running' }], owner: 'me', next_cursor: 'c2', has_more: true }
          : { items: [{ session_id: 'b', status: 'created' }], owner: 'me', next_cursor: null, has_more: false },
      );
    });
    const listed = await tinyfish({ apiKey: testKey() }).session.list();
    expect(listed.map((s) => s.sessionId)).toEqual(['a', 'b']);
    expect(calls[1]!.url.searchParams.get('cursor')).toBe('c2');
  });

  it('surfaces API errors with the key redacted', async () => {
    mockFetch(() => json({ error: { code: 'INVALID_API_KEY', message: 'bad key tf-secret' } }, 401));
    const tf = tinyfish({ apiKey: 'tf-secret' });
    const error = await tf.session.create().catch((e: Error) => e);
    expect(String(error)).toMatch(/401/);
    expect(String(error)).not.toMatch(/tf-secret/);
    await expect(tf.session.list()).rejects.toThrow(/401/);
  });

  it('treats a 404 destroy as done only for a session this key created', async () => {
    mockFetch((url, init) => {
      if (init.method === 'POST') return json({ ...SESSION, session_id: 'br-mine' }, 201);
      return json({ error: { code: 'NOT_FOUND' } }, 404);
    });
    const tf = tinyfish({ apiKey: testKey() });
    await tf.session.create();
    await expect(tf.session.destroy('br-mine')).resolves.toBeUndefined();
    await expect(tf.session.destroy('br-unknown')).rejects.toThrow(/404/);
    await expect(tinyfish({ apiKey: 'tf-other' }).getConnectUrl('br-mine')).rejects.toThrow(/create call/);
  });

  it('rethrows destroy errors that leave the session running', async () => {
    for (const status of [409, 500, 503]) {
      mockFetch(() => json({ error: { code: 'RETRY_REQUIRED' } }, status));
      await expect(tinyfish({ apiKey: testKey() }).session.destroy('br-x')).rejects.toThrow(String(status));
    }
  });

  it('getById throws for a running session it has no CDP URL for; ended maps to completed, or null without one', async () => {
    mockFetch((url, init) => {
      if (init.method === 'POST') return json({ ...SESSION, session_id: 'br-done' }, 201);
      return json({
        items: [{ session_id: 'br-done', status: 'ended' }, { session_id: 'br-elsewhere', status: 'running' }],
        owner: 'me',
        next_cursor: null,
        has_more: false,
      });
    });
    const tf = tinyfish({ apiKey: testKey() });
    await tf.session.create();
    expect((await tf.session.getById('br-done'))?.status).toBe('completed');
    expect(await tinyfish({ apiKey: testKey() }).session.getById('br-done')).toBeNull();
    await expect(tf.session.getById('br-elsewhere')).rejects.toThrow(/create call/);
  });

  it('getById makes one call, and a just-created session not yet recorded still reads as running', async () => {
    const calls = mockFetch((url, init) => {
      if (init.method === 'POST') return json({ ...SESSION, session_id: 'br-new' }, 201);
      return json({ items: [], total: 0 });
    });
    const tf = tinyfish({ apiKey: testKey() });
    await tf.session.create();
    const read = await tf.session.getById('br-new');
    expect(read?.status).toBe('running');
    expect(read?.connectUrl).toBe(SESSION.cdp_url);
    expect(calls).toHaveLength(2);
    expect(await tf.session.getById('br-never')).toBeNull();
    expect(calls[1]!.init.redirect).toBe('error');
    expect(calls[0]!.init.redirect).toBe('error');
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects a malformed key before any request, without echoing it', async () => {
    const calls = mockFetch(() => json(SESSION, 201));
    for (const apiKey of ['tf-SECRET\nX', 'tf SECRET', 'tf-SECRET\u200b']) {
      const error = await tinyfish({ apiKey }).session.create().catch((e: Error) => e);
      expect(String(error)).not.toMatch(/SECRET/);
    }
    expect(calls).toHaveLength(0);
  });
});
