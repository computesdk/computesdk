import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { browserwasp, DEFAULT_BASE_URL, mapSessionOptions } from '../index';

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
      return new Response(body === undefined ? '' : JSON.stringify(body), { status });
    }),
  );
  return calls;
}

const running = {
  id: 'sess_1',
  status: 'RUNNING',
  region: 'us-east-1',
  connectUrl: 'wss://us-east-1.connect.example/sess_1?token=t',
};

describe('browserwasp option mapping', () => {
  it('maps viewport, timeout, keepAlive, recording, logging, region and metadata', () => {
    expect(
      mapSessionOptions({
        viewport: { width: 1920, height: 1080 },
        timeout: 600,
        keepAlive: true,
        recording: false,
        logging: false,
        region: 'ap-southeast-2',
        userMetadata: { run: '42' },
      }),
    ).toEqual({
      timeout: 600,
      keepAlive: true,
      region: 'ap-southeast-2',
      userMetadata: { run: '42' },
      browserSettings: {
        viewport: { width: 1920, height: 1080 },
        recordSession: false,
        logSession: false,
      },
    });
  });

  it('sends an empty body when no options are given', () => {
    expect(mapSessionOptions()).toEqual({});
    expect(mapSessionOptions({ stealth: true, proxies: false })).toEqual({});
  });

  it('maps proxies true, residential geolocation and a custom proxy', () => {
    expect(mapSessionOptions({ proxies: true })).toEqual({ proxies: true });
    expect(
      mapSessionOptions({
        proxies: [
          {
            type: 'residential',
            geolocation: { country: 'us', state: 'ny', city: 'New York' },
            domainPattern: '.*\\.example\\.com',
          },
          { type: 'custom', server: 'http://proxy.example:8080', username: 'u', password: 'p' },
        ],
      }),
    ).toEqual({
      proxies: [
        {
          type: 'browserwasp',
          geolocation: { country: 'US', state: 'NY', city: 'NEW_YORK' },
          domainPattern: '.*\\.example\\.com',
        },
        { type: 'external', server: 'http://proxy.example:8080', username: 'u', password: 'p' },
      ],
    });
  });

  it('maps a profile to a context saved when the session ends', () => {
    expect(mapSessionOptions({ profileId: 'ctx_1' })).toEqual({
      browserSettings: { context: { id: 'ctx_1', persist: true } },
    });
  });

  it('accepts headless: false silently, since every browserWasp browser has a display', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(mapSessionOptions({ headless: false })).toEqual({});
    expect(warn.mock.calls.some((c) => String(c[0]).includes("'headless'"))).toBe(false);
    warn.mockRestore();
  });

  it('warns once, and sends nothing, for options browserWasp cannot honour', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = mapSessionOptions({
      stealth: false,
      headless: true,
      extensionIds: ['ext_1'],
      saveDownloads: true,
      proxies: [{ type: 'custom' }],
    });
    mapSessionOptions({ stealth: false, extensionIds: ['ext_2'] });
    expect(body).toEqual({});
    const fields = warn.mock.calls.map((c) => String(c[0]));
    expect(fields.filter((m) => m.includes("'stealth'"))).toHaveLength(1);
    expect(fields.filter((m) => m.includes("'extensionIds'"))).toHaveLength(1);
    expect(fields.filter((m) => m.includes("'headless'"))).toHaveLength(1);
    expect(fields.some((m) => m.includes("'saveDownloads'"))).toBe(true);
    expect(fields.some((m) => m.includes("'proxies.server'"))).toBe(true);
    warn.mockRestore();
  });
});

describe('browserwasp session calls', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('creates a session with the key in X-BW-API-Key and returns its connectUrl', async () => {
    const calls = stubFetch(() => ({ status: 201, body: running }));
    const s = await browserwasp({ apiKey: 'bw_test' }).session.create({
      viewport: { width: 1280, height: 720 },
    });
    expect(calls[0]).toMatchObject({
      url: `${DEFAULT_BASE_URL}/v1/sessions`,
      method: 'POST',
      headers: { 'X-BW-API-Key': 'bw_test' },
      body: { browserSettings: { viewport: { width: 1280, height: 720 } } },
    });
    expect(s.sessionId).toBe('sess_1');
    expect(s.connectUrl).toBe(running.connectUrl);
  });

  it('uses BROWSERWASP_API_KEY and BROWSERWASP_BASE_URL from the environment', async () => {
    vi.stubEnv('BROWSERWASP_API_KEY', 'bw_env');
    vi.stubEnv('BROWSERWASP_BASE_URL', 'http://127.0.0.1:58080/');
    const calls = stubFetch(() => ({ status: 201, body: running }));
    await browserwasp({}).session.create();
    expect(calls[0].url).toBe('http://127.0.0.1:58080/v1/sessions');
    expect(calls[0].headers['X-BW-API-Key']).toBe('bw_env');
  });

  it('refuses to start without a key, saying where to get one', async () => {
    vi.stubEnv('BROWSERWASP_API_KEY', '');
    await expect(browserwasp({}).session.create()).rejects.toThrow(/BROWSERWASP_API_KEY/);
  });

  it("surfaces the API's error code and message on a failed create", async () => {
    stubFetch(() => ({
      status: 429,
      body: { error: { code: 'concurrency_limit', message: 'Your limit is 2 concurrent sessions' } },
    }));
    await expect(browserwasp({ apiKey: 'bw_test' }).session.create()).rejects.toThrow(
      /browserwasp create 429 concurrency_limit: Your limit is 2/,
    );
  });

  it('looks a session up by ID, with its connectUrl while it runs', async () => {
    stubFetch(() => ({ status: 200, body: running }));
    const s = await browserwasp({ apiKey: 'bw_test' }).session.getById('sess_1');
    expect(s?.connectUrl).toBe(running.connectUrl);
  });

  it('returns null for a session that does not exist, and rethrows other failures', async () => {
    stubFetch(() => ({ status: 404, body: { error: { code: 'not_found', message: 'No session' } } }));
    expect(await browserwasp({ apiKey: 'bw_test' }).session.getById('sess_x')).toBeNull();
    stubFetch(() => ({ status: 401, body: { error: { code: 'unauthorized', message: 'Bad key' } } }));
    await expect(browserwasp({ apiKey: 'bw_bad' }).session.getById('sess_x')).rejects.toThrow(
      /401 unauthorized/,
    );
  });

  it('encodes the session ID in the path', async () => {
    const calls = stubFetch(() => ({ status: 404 }));
    await browserwasp({ apiKey: 'bw_test' }).session.getById('../projects');
    expect(calls[0].url).toBe(`${DEFAULT_BASE_URL}/v1/sessions/..%2Fprojects`);
  });

  it('gives an ended session no connectUrl, and getConnectUrl refuses it', async () => {
    stubFetch(() => ({ status: 200, body: { ...running, status: 'COMPLETED', connectUrl: null } }));
    const provider = browserwasp({ apiKey: 'bw_test' });
    const s = await provider.session.getById('sess_1');
    expect(s?.connectUrl).toBeFalsy();
    await expect(provider.getConnectUrl('sess_1')).rejects.toThrow(/COMPLETED/);
  });

  it('releases a session, treating gone or already-ended sessions as done', async () => {
    const calls = stubFetch(() => ({ status: 200, body: { ...running, status: 'COMPLETED' } }));
    const provider = browserwasp({ apiKey: 'bw_test' });
    await provider.session.destroy('sess_1');
    expect(calls[0]).toMatchObject({
      url: `${DEFAULT_BASE_URL}/v1/sessions/sess_1`,
      method: 'POST',
      body: { status: 'REQUEST_RELEASE' },
    });
    stubFetch(() => ({ status: 409, body: { error: { code: 'session_not_running', message: 'Ended' } } }));
    await expect(provider.session.destroy('sess_1')).resolves.toBeUndefined();
    stubFetch(() => ({ status: 404 }));
    await expect(provider.session.destroy('sess_1')).resolves.toBeUndefined();
    stubFetch(() => ({ status: 500, body: { error: { code: 'internal', message: 'Boom' } } }));
    await expect(provider.session.destroy('sess_1')).rejects.toThrow(/destroy 500/);
  });

  it('lists running and starting sessions across pages', async () => {
    const calls = stubFetch((url) => {
      const q = new URL(url).searchParams;
      if (q.get('status') === 'RUNNING' && !q.get('cursor'))
        return { status: 200, body: { data: [running], nextCursor: 'c2' } };
      if (q.get('status') === 'RUNNING')
        return { status: 200, body: { data: [{ ...running, id: 'sess_2' }], nextCursor: null } };
      return { status: 200, body: { data: [{ id: 'sess_3', status: 'PENDING' }], nextCursor: null } };
    });
    const list = await browserwasp({ apiKey: 'bw_test' }).session.list();
    expect(list.map((s) => [s.sessionId, s.status])).toEqual([
      ['sess_1', 'running'],
      ['sess_2', 'running'],
      ['sess_3', 'created'],
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[1].url).toContain('cursor=c2');
  });

  it('stops at 1000 sessions, and fetches no starting sessions once running ones fill it', async () => {
    let page = 0;
    const calls = stubFetch((url) => {
      const q = new URL(url).searchParams;
      if (q.get('status') !== 'RUNNING') {
        return { status: 200, body: { data: [{ id: 'sess_p', status: 'PENDING' }], nextCursor: null } };
      }
      page++;
      const data = Array.from({ length: 100 }, (_, i) => ({ ...running, id: `sess_${page}_${i}` }));
      return { status: 200, body: { data, nextCursor: `c${page + 1}` } };
    });
    const list = await browserwasp({ apiKey: 'bw_test' }).session.list();
    expect(list).toHaveLength(1000);
    expect(calls).toHaveLength(10);
    expect(calls.every((c) => new URL(c.url).searchParams.get('status') === 'RUNNING')).toBe(true);
  });
});
