import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LaunchVerseApiError,
  downloadSessionFile,
  fetchSessionDownloads,
  launchverse,
} from '../index';

const KEY = 'hx_live_test_key';
const API = 'https://launchverse.app';
const CDP = 'wss://eu.browser.launchverse.app/v1/sessions/brw_01abc/cdp?token=tok1';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

function mockFetch(...responses: Response[]) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const raw = init.body;
      calls.push({
        method: init.method ?? 'GET',
        url: input,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: typeof raw === 'string' ? JSON.parse(raw) : raw,
      });
      return responses.shift() ?? json({ ok: true, id: 'brw_01abc', cdp_url: CDP, state: 'running' }, 201);
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('@computesdk/launchverse unit tests', () => {
  const provider = launchverse({ apiKey: KEY });

  it('creates a live session in one round trip and maps cdp_url to connectUrl', async () => {
    const calls = mockFetch(
      json({ ok: true, id: 'brw_01abc', state: 'running', region: 'eu', warm_hit: true, claim_ms: 4, cdp_url: CDP }, 201),
    );
    const session = await provider.session.create({
      viewport: { width: 1920, height: 1080 },
      timeout: 300,
      keepAlive: true,
      stealth: false,
      recording: false,
      logging: false,
      profileId: 'prof_123',
      region: 'eu',
      proxies: [{ type: 'custom', server: 'http://proxy.example.com:8080', username: 'u', password: 'p' }],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe(`${API}/api/v1/browsers`);
    expect(calls[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].headers['User-Agent']).toMatch(/^computesdk-launchverse\//);
    expect(calls[0].body).toEqual({
      mode: 'live',
      region: 'eu',
      viewport: { width: 1920, height: 1080 },
      ttl_sec: 300,
      idle_timeout_sec: -1,
      profile_id: 'prof_123',
      persist_profile: true,
      stealth: false,
      record: false,
      logging: false,
      proxy_url: 'http://u:p@proxy.example.com:8080/',
    });
    expect(session.sessionId).toBe('brw_01abc');
    expect(session.connectUrl).toBe(CDP);
    expect(session.status).toBe('running');
    expect(session.getProvider().name).toBe('launchverse');
  });

  it('upgrades ws:// cdp_url to wss:// when baseUrl is https', async () => {
    mockFetch(json({ ok: true, id: 'brw_ws', state: 'running', cdp_url: 'ws://eu.browser.launchverse.app/v1/sessions/brw_ws/cdp?token=t' }, 201));
    const session = await provider.session.create();
    expect(session.connectUrl).toBe('wss://eu.browser.launchverse.app/v1/sessions/brw_ws/cdp?token=t');
  });

  it('rejects non-positive timeout values', async () => {
    await expect(provider.session.create({ timeout: 0 })).rejects.toThrow(/positive number/);
    await expect(provider.session.create({ timeout: -10 })).rejects.toThrow(/positive number/);
  });

  it('getById returns session with fresh connectUrl and returns null on 404', async () => {
    mockFetch(
      json({ ok: true, cdp_url: CDP, session: { id: 'brw_01abc', state: 'running', region: 'eu' } }),
      json({ ok: false, error: { code: 'browser_session_not_found', message: 'not found' } }, 404),
    );
    const found = await provider.session.getById('brw_01abc');
    expect(found).not.toBeNull();
    expect(found!.sessionId).toBe('brw_01abc');
    expect(found!.connectUrl).toBe(CDP);

    const missing = await provider.session.getById('brw_missing');
    expect(missing).toBeNull();
  });

  it('getConnectUrl fetches a live CDP websocket URL', async () => {
    mockFetch(json({ ok: true, cdp_url: CDP, session: { id: 'brw_01abc', state: 'running' } }));
    const url = await provider.getConnectUrl('brw_01abc');
    expect(url).toBe(CDP);
  });

  it('lists active sessions cleanly', async () => {
    mockFetch(json({ ok: true, sessions: [{ id: 'brw_1', state: 'running' }, { id: 'brw_2', state: 'ended' }] }));
    const rows = await provider.session.list();
    expect(rows).toHaveLength(2);
    expect(rows[0].sessionId).toBe('brw_1');
    expect(rows[0].status).toBe('running');
    expect(rows[1].status).toBe('completed');
  });

  it('destroy treats 200 and 404 as success and throws LaunchVerseApiError on 500', async () => {
    const calls = mockFetch(
      json({ ok: true }),
      json({ ok: false, error: 'not found' }, 404),
      json({ ok: false, error: { message: 'worker down', code: 'worker_error' } }, 500),
    );
    await provider.session.destroy('brw_1');
    await provider.session.destroy('brw_already_gone');
    await expect(provider.session.destroy('brw_err')).rejects.toBeInstanceOf(LaunchVerseApiError);
    expect(calls[0].method).toBe('DELETE');
    expect(calls[0].url).toBe(`${API}/api/v1/browsers/brw_1`);
  });

  it('manages persistent browser profiles (create, list, get, delete)', async () => {
    mockFetch(
      json({ ok: true, profile: { id: 'prof_1', name: 'agent-profile', region: 'eu', created_at: '2026-12-29T00:00:00Z' } }, 201),
      json({ ok: true, profiles: [{ id: 'prof_1', name: 'agent-profile', region: 'eu' }] }),
      json({ ok: true, profiles: [{ id: 'prof_1', name: 'agent-profile', region: 'eu' }] }),
      json({ ok: true, deleted: 'prof_1' }),
    );
    const created = await provider.profile!.create({ name: 'agent-profile' });
    expect(created.profileId).toBe('prof_1');
    expect(created.name).toBe('agent-profile');

    const listed = await provider.profile!.list();
    expect(listed).toHaveLength(1);

    const fetched = await provider.profile!.get('prof_1');
    expect(fetched?.profileId).toBe('prof_1');

    await provider.profile!.delete('prof_1');
  });

  it('fetches session logs and downloads', async () => {
    mockFetch(
      json({ ok: true, events: [{ type: 'navigation', url: 'https://example.com', timestamp: '2026-12-29T00:00:00Z' }] }),
      json({ ok: true, files: [{ name: 'report.pdf', size: 1024 }] }),
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );
    const logs = await provider.logs!.list('brw_01abc');
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe('https://example.com');

    const files = await fetchSessionDownloads({ apiKey: KEY }, 'brw_01abc');
    expect(files).toEqual([{ name: 'report.pdf', size: 1024 }]);

    const bytes = await downloadSessionFile({ apiKey: KEY }, 'brw_01abc', 'report.pdf');
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
  });

  it('preserves proxy credentials when server omits scheme and throws on invalid server URL', async () => {
    const calls = mockFetch(
      json({ ok: true, id: 'brw_p1', state: 'running', cdp_url: CDP }, 201),
      json({ ok: true, id: 'brw_p2', state: 'running', cdp_url: CDP }, 201),
    );
    await provider.session.create({
      proxies: [{ type: 'custom', server: '1.2.3.4:8080', username: 'alice', password: 'secret' }],
    });
    await provider.session.create({
      proxies: [{ type: 'custom', server: 'proxy.example.com:8080', username: 'bob', password: 'pw' }],
    });
    expect(calls[0].body.proxy_url).toBe('http://alice:secret@1.2.3.4:8080/');
    expect(calls[1].body.proxy_url).toBe('http://bob:pw@proxy.example.com:8080/');

    await expect(
      provider.session.create({
        proxies: [{ type: 'custom', server: 'http://user:topsecret@[::1:bad' }],
      }),
    ).rejects.toThrow(/^launchverse: invalid proxy server URL \(check proxies\[0\]\.server\)$/);
  });

  it('warns once for unsupported session options instead of dropping them silently', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockFetch(
      json({ ok: true, id: 'brw_w1', state: 'running', cdp_url: CDP }, 201),
      json({ ok: true, id: 'brw_w2', state: 'running', cdp_url: CDP }, 201),
    );
    await provider.session.create({
      proxies: true,
      extensionIds: ['ext_1'],
      userMetadata: { env: 'ci' },
    });
    await provider.session.create({
      proxies: true,
      extensionIds: ['ext_2'],
      userMetadata: { env: 'ci2' },
    });
    expect(warnSpy).toHaveBeenCalledTimes(3);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain("'proxies'");
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain("'extensionIds'");
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain("'userMetadata'");
  });

  it('throws a helpful error when LAUNCHVERSE_API_KEY is missing', async () => {
    vi.stubEnv('LAUNCHVERSE_API_KEY', '');
    const unconfigured = launchverse({});
    await expect(unconfigured.session.create()).rejects.toThrow(/LAUNCHVERSE_API_KEY/);
  });
});
