import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_BASE_URL, mapSessionOptions, mapStatus, serpbit, type SerpbitSessionOptions } from '../index';

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

/** Stubs fetch with `answer(url, method)`, recording every call. */
function stubFetch(answer: (url: string, method: string) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({
        url,
        method,
        headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const { status, body } = answer(url, method);
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    }),
  );
  return calls;
}

const active = {
  id: 's_1',
  state: 'active',
  country: 'us',
  engine: 'chrome',
  ws_url: 'wss://connect.example/tok/devtools/browser/abc',
  cdp_url: 'https://connect.example/tok',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('serpbit option mapping', () => {
  it('always asks for a CDP client', () => {
    expect(mapSessionOptions()).toEqual({ client: 'cdp' });
    expect(mapSessionOptions({ stealth: true, proxies: true, headless: true })).toEqual({ client: 'cdp' });
  });

  it('maps timeout, profile and the Serpbit options', () => {
    expect(
      mapSessionOptions({
        timeout: 600,
        profileId: 'p_1',
        persistProfile: false,
        country: 'DE',
        platform: 'windows',
        site: 'example.com',
        block: ['image', 'media'],
        solveCaptchas: false,
      }),
    ).toEqual({
      client: 'cdp',
      ttl_s: 600,
      profile: 'p_1',
      persist: false,
      country: 'de',
      platform: 'windows',
      site: 'example.com',
      block: ['image', 'media'],
      solve_captchas: false,
    });
  });

  it('takes the country from a residential proxy entry', () => {
    expect(
      mapSessionOptions({ proxies: [{ type: 'residential', geolocation: { country: 'FR' } }] }),
    ).toEqual({ client: 'cdp', country: 'fr' });
  });

  it('prefers the country option over proxies', () => {
    expect(
      mapSessionOptions({ country: 'gb', proxies: [{ type: 'residential', geolocation: { country: 'FR' } }] }),
    ).toEqual({ client: 'cdp', country: 'gb' });
  });

  it('still warns about dropped proxy settings when country is set', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = mapSessionOptions({
      country: 'de',
      proxies: [{ type: 'residential', geolocation: { country: 'US', city: 'Austin' } }],
    });
    expect(body).toEqual({ client: 'cdp', country: 'de' });
    expect(warn.mock.calls.some((c) => String(c[0]).includes("'proxies.geolocation'"))).toBe(true);
  });

  it('warns about what Serpbit cannot do and sends none of it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = mapSessionOptions({
      proxies: [{ type: 'custom', server: 'http://proxy.example:8080' }],
      viewport: { width: 1920, height: 1080 },
      keepAlive: false,
      recording: true,
      logging: true,
      stealth: false,
      extensionIds: ['ext'],
      region: 'us-east-1',
      userMetadata: { run: '1' },
      saveDownloads: true,
    });
    expect(body).toEqual({ client: 'cdp' });
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(String(call[0])).toContain('[@computesdk/serpbit]');
  });
});

describe('serpbit status mapping', () => {
  it('maps states and end reasons', () => {
    expect(mapStatus({ state: 'starting' })).toBe('created');
    expect(mapStatus({ state: 'active' })).toBe('running');
    expect(mapStatus({ state: 'ended', end_reason: 'released' })).toBe('completed');
    expect(mapStatus({ state: 'ended', end_reason: 'ttl' })).toBe('timed_out');
    expect(mapStatus({ state: 'ended', end_reason: 'start_failed' })).toBe('failed');
  });
});

describe('serpbit session methods', () => {
  it('creates a session with the key header and returns the websocket URL', async () => {
    const calls = stubFetch(() => ({ status: 200, body: active }));
    const options: SerpbitSessionOptions = { country: 'de' };
    const s = await serpbit({ apiKey: 'k' }).session.create(options);
    expect(s.sessionId).toBe('s_1');
    expect(s.connectUrl).toBe(active.ws_url);
    expect(calls[0].url).toBe(`${DEFAULT_BASE_URL}/v1/browser/sessions`);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers['X-API-Key']).toBe('k');
    expect(calls[0].body).toEqual({ client: 'cdp', country: 'de' });
  });

  it('ends a created session whose answer has no connect URL', async () => {
    const calls = stubFetch((_url, method) =>
      method === 'POST' ? { status: 200, body: { id: 's_9', state: 'starting' } } : { status: 200, body: {} },
    );
    await expect(serpbit({ apiKey: 'k' }).session.create()).rejects.toThrow(/no id or connect URL/);
    expect(calls[1].method).toBe('DELETE');
    expect(calls[1].url).toBe(`${DEFAULT_BASE_URL}/v1/browser/sessions/s_9`);
  });

  it('turns API errors into SerpbitError without the key', async () => {
    stubFetch(() => ({ status: 429, body: { error: 'rate_limited', message: 'this plan allows 5 open browser sessions' } }));
    const err = await serpbit({ apiKey: 'secret-key' }).session.create().catch((e) => e);
    expect(err.name).toBe('SerpbitError');
    expect(err.status).toBe(429);
    expect(err.message).toContain('this plan allows 5 open browser sessions');
    expect(err.message).not.toContain('secret-key');
  });

  it('returns null for a missing session and an empty URL for an ended one', async () => {
    stubFetch((url) =>
      url.endsWith('/missing')
        ? { status: 404, body: { error: 'not_found', message: 'no such session' } }
        : { status: 200, body: { id: 's_2', state: 'ended', end_reason: 'released' } },
    );
    const sb = serpbit({ apiKey: 'k' });
    expect(await sb.session.getById('missing')).toBeNull();
    const ended = await sb.session.getById('s_2');
    expect(ended?.connectUrl).toBe('');
    await expect(sb.getConnectUrl('s_2')).rejects.toThrow(/ended/);
  });

  it('encodes session ids in paths', async () => {
    const calls = stubFetch(() => ({ status: 404 }));
    await serpbit({ apiKey: 'k' }).session.getById('../x?y');
    expect(calls[0].url).toBe(`${DEFAULT_BASE_URL}/v1/browser/sessions/..%2Fx%3Fy`);
  });

  it('destroys with DELETE and ignores a session that is gone', async () => {
    const calls = stubFetch(() => ({ status: 404 }));
    await serpbit({ apiKey: 'k' }).session.destroy('s_1');
    expect(calls[0].method).toBe('DELETE');
  });

  it('surfaces a failed destroy', async () => {
    stubFetch(() => ({ status: 502, body: { error: 'bad_gateway', message: 'try again' } }));
    await expect(serpbit({ apiKey: 'k' }).session.destroy('s_1')).rejects.toThrow(/502/);
  });

  it('lists open sessions', async () => {
    stubFetch(() => ({ status: 200, body: { sessions: [{ id: 's_1', state: 'active' }] } }));
    const list = await serpbit({ apiKey: 'k' }).session.list();
    expect(list.map((s) => s.sessionId)).toEqual(['s_1']);
  });

  it('uses SERPBIT_BASE_URL and SERPBIT_API_KEY', async () => {
    vi.stubEnv('SERPBIT_API_KEY', 'env-key');
    vi.stubEnv('SERPBIT_BASE_URL', 'https://api.example/');
    const calls = stubFetch(() => ({ status: 200, body: { sessions: [] } }));
    await serpbit({}).session.list();
    expect(calls[0].url).toBe('https://api.example/v1/browser/sessions');
    expect(calls[0].headers['X-API-Key']).toBe('env-key');
    vi.unstubAllEnvs();
  });

  it('asks for a key when none is set', async () => {
    vi.stubEnv('SERPBIT_API_KEY', '');
    await expect(serpbit({}).session.list()).rejects.toThrow(/SERPBIT_API_KEY/);
    vi.unstubAllEnvs();
  });
});

describe('serpbit profiles', () => {
  it('creates, reads, lists and deletes profiles', async () => {
    const profile = { id: 'p_1', name: 'shop', engine: 'chrome', platform: 'windows', country: 'de', created_at: '2026-12-21T10:00:00Z' };
    const calls = stubFetch((url, method) => {
      if (method === 'POST') return { status: 201, body: profile };
      if (method === 'DELETE') return { status: 204 };
      if (url.endsWith('/profiles')) return { status: 200, body: { profiles: [profile] } };
      return url.endsWith('/p_404') ? { status: 404 } : { status: 200, body: profile };
    });
    const sb = serpbit({ apiKey: 'k' });
    const p = await sb.profile!.create({ name: 'shop', metadata: { platform: 'windows', country: 'DE' } });
    expect(p.profileId).toBe('p_1');
    expect(calls[0].body).toEqual({ name: 'shop', platform: 'windows', country: 'de' });
    expect((await sb.profile!.get('p_1'))?.name).toBe('shop');
    expect(await sb.profile!.get('p_404')).toBeNull();
    expect((await sb.profile!.list()).length).toBe(1);
    await sb.profile!.delete('p_1');
    expect(calls.at(-1)?.method).toBe('DELETE');
  });
});
