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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tinyfish option mapping', () => {
  it('defaults to a 300 s inactivity timeout and the TinyFish proxy', () => {
    expect(mapSessionOptions()).toEqual({ timeout_seconds: 300 });
    expect(mapSessionOptions({ proxies: true })).toEqual({ timeout_seconds: 300 });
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
    const tf = tinyfish({ apiKey: 'tf-key' });
    const session = await tf.session.create({ timeout: 60 });
    expect(session.sessionId).toBe('br-test');
    expect(session.connectUrl).toBe(SESSION.cdp_url);
    expect(calls[0]!.url.toString()).toBe('https://api.browser.tinyfish.ai/');
    expect((calls[0]!.init.headers as Record<string, string>)['X-API-Key']).toBe('tf-key');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ timeout_seconds: 60 });

    const read = await tf.session.getById('br-test');
    expect(read?.connectUrl).toBe(SESSION.cdp_url);
    expect(read?.status).toBe('running');
    const runs = calls[1]!.url;
    expect(runs.pathname).toBe('/runs');
    const days = (Date.parse(runs.searchParams.get('end_before')!) - Date.parse(runs.searchParams.get('start_after')!)) / 86400000;
    expect(days).toBeLessThanOrEqual(31);
    expect(await tf.session.getById('br-missing')).toBeNull();

    const listed = await tf.session.list();
    expect(listed.map((s) => s.sessionId)).toEqual(['br-test']);
    expect(await tf.getConnectUrl('br-test')).toBe(SESSION.cdp_url);

    await tf.session.destroy('br-test');
    expect(calls.at(-1)!.init.method).toBe('DELETE');
    expect(calls.at(-1)!.url.pathname).toBe('/br-test');
    await expect(tf.getConnectUrl('br-test')).rejects.toThrow(/create call/);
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
    const listed = await tinyfish({ apiKey: 'tf-key' }).session.list();
    expect(listed.map((s) => s.sessionId)).toEqual(['a', 'b']);
    expect(calls[1]!.url.searchParams.get('cursor')).toBe('c2');
  });

  it('surfaces API errors with the key redacted, and treats a 404 destroy as done', async () => {
    mockFetch((url, init) => {
      if (init.method === 'DELETE') return json({ error: { code: 'NOT_FOUND' } }, 404);
      return json({ error: { code: 'INVALID_API_KEY', message: 'bad key tf-secret' } }, 401);
    });
    const tf = tinyfish({ apiKey: 'tf-secret' });
    const error = await tf.session.create().catch((e: Error) => e);
    expect(String(error)).toMatch(/401/);
    expect(String(error)).not.toMatch(/tf-secret/);
    await expect(tf.session.list()).rejects.toThrow(/401/);
    await expect(tf.session.destroy('br-gone')).resolves.toBeUndefined();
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
