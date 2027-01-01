import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodewireBrowserApiError, codewireBrowser } from '../index';

const KEY = 'cw_test_secret_key';
const ORG = 'org_test_123';
const CDP_URL = 'wss://cdp.example.test/connect?token=cwb_test_ticket';

const cw = codewireBrowser({
  apiKey: KEY,
  organizationId: ORG,
  apiUrl: 'https://api.example.test',
});

const sampleSession = (
  sessionId = 'env_browser_1',
  status: string | number = 'BROWSER_SESSION_STATUS_RUNNING',
) => ({
  sessionId,
  orgId: ORG,
  status,
  headless: true,
  viewportWidth: 1280,
  viewportHeight: 720,
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function mockFetch(...responses: Response[]) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      calls.push({
        method: init.method ?? 'GET',
        path: url.pathname,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {},
      });
      return (
        responses.shift() ??
        json({
          session: sampleSession(),
          connectUrl: CDP_URL,
        })
      );
    }),
  );
  return calls;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('codewire-browser create & option mapping', () => {
  it('creates a session with Connect-JSON headers and returns sessionId + connectUrl', async () => {
    const calls = mockFetch(json({ session: sampleSession(), connectUrl: CDP_URL }));
    const created = await cw.session.create();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/codewire.v1.BrowserSessionService/CreateBrowserSession',
    });
    expect(calls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].headers['connect-protocol-version']).toBe('1');
    expect(calls[0].body.orgId).toBe(ORG);
    expect(calls[0].body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);

    expect(created.sessionId).toBe('env_browser_1');
    expect(created.connectUrl).toBe(CDP_URL);
    expect(created.status).toBe('running');
    expect(created.getInstance()).toEqual(sampleSession());
  });

  it('maps viewport, timeout, userMetadata, headless, and unauthenticated custom proxy', async () => {
    const calls = mockFetch();
    const provider = codewireBrowser({
      apiKey: KEY,
      organizationId: ORG,
      apiUrl: 'https://api.example.test',
      headless: true,
    });

    await provider.session.create({
      viewport: { width: 1920, height: 1080 },
      timeout: 299.2,
      userMetadata: { run: 'bench-1' },
      proxies: [{ type: 'custom', server: 'http://proxy.internal:8080' }],
      stealth: false,
      recording: false,
      logging: false,
    });

    expect(calls[0].body).toMatchObject({
      orgId: ORG,
      headless: true,
      viewportWidth: 1920,
      viewportHeight: 1080,
      timeoutSeconds: 300,
      proxyServer: 'http://proxy.internal:8080',
      labels: { run: 'bench-1' },
    });
  });

  it('maps keepAlive: true to 3600s when timeout is omitted, and lets timeout win', async () => {
    const calls = mockFetch(
      json({ session: sampleSession(), connectUrl: CDP_URL }),
      json({ session: sampleSession('env_2'), connectUrl: CDP_URL }),
    );

    await cw.session.create({ keepAlive: true });
    expect(calls[0].body.timeoutSeconds).toBe(3600);

    await cw.session.create({ keepAlive: true, timeout: 120 });
    expect(calls[1].body.timeoutSeconds).toBe(120);
  });

  it('does not warn for false stealth/proxies/recording/logging defaults', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockFetch();

    await cw.session.create({
      stealth: false,
      proxies: false,
      recording: false,
      logging: false,
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once for unsupported options and ignores authenticated/managed proxies', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls = mockFetch(
      json({ session: sampleSession(), connectUrl: CDP_URL }),
      json({ session: sampleSession('env_2'), connectUrl: CDP_URL }),
    );

    const opts = {
      stealth: true,
      recording: true,
      logging: true,
      profileId: 'prof_1',
      extensionIds: ['ext_1'],
      region: 'us-east',
      saveDownloads: true,
      keepAlive: false,
      proxies: [{ type: 'custom' as const, server: 'http://proxy:8080', username: 'u', password: 'p' }],
    };

    await cw.session.create(opts);
    await cw.session.create(opts);

    expect(calls[0].body.proxyServer).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(9);
  });

  it('refuses non-positive timeout or viewport dimensions before making a request', async () => {
    const calls = mockFetch();
    await expect(cw.session.create({ timeout: 0 })).rejects.toThrow('positive number');
    await expect(cw.session.create({ timeout: Number.NaN })).rejects.toThrow('positive number');
    await expect(cw.session.create({ viewport: { width: 0, height: 720 } })).rejects.toThrow(
      'positive numbers',
    );
    expect(calls).toHaveLength(0);
  });

  it('retries CreateBrowserSession on 503 with the exact same idempotencyKey', async () => {
    const calls = mockFetch(
      json({ code: 'unavailable', message: 'overloaded' }, 503),
      json({ session: sampleSession(), connectUrl: CDP_URL }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const pending = cw.session.create();
    await vi.runAllTimersAsync();
    const created = await pending;

    expect(created.sessionId).toBe('env_browser_1');
    expect(calls).toHaveLength(2);
    expect(calls[0].body.idempotencyKey).toBe(calls[1].body.idempotencyKey);
  });

  it('destroys a created session if connectUrl is missing from the response', async () => {
    const calls = mockFetch(
      json({ session: sampleSession('env_leaked') }),
      json({ session: sampleSession('env_leaked', 'BROWSER_SESSION_STATUS_COMPLETED') }),
    );

    const err = await cw.session.create().catch((e) => e);
    expect(err.message).toContain('session env_leaked destroyed');
    expect(calls[1]).toMatchObject({
      method: 'POST',
      path: '/codewire.v1.BrowserSessionService/DestroyBrowserSession',
      body: { orgId: ORG, sessionId: 'env_leaked' },
    });
  });
});

describe('codewire-browser config, org discovery & security', () => {
  it('auto-discovers organizationId once and caches it per apiUrl+apiKey', async () => {
    const uniqueKey = 'cw_autodiscover_key';
    const provider = codewireBrowser({ apiKey: uniqueKey, apiUrl: 'https://api.example.test' });
    const calls = mockFetch(
      json({ organizations: [{ organization: { id: 'org_auto_1' } }] }),
      json({ session: sampleSession('env_a'), connectUrl: CDP_URL }),
      json({ session: sampleSession('env_b'), connectUrl: CDP_URL }),
    );

    await provider.session.create();
    await provider.session.create();

    expect(calls.map((c) => c.path)).toEqual([
      '/codewire.v1.OrganizationService/ListOrganizations',
      '/codewire.v1.BrowserSessionService/CreateBrowserSession',
      '/codewire.v1.BrowserSessionService/CreateBrowserSession',
    ]);
    expect(calls[1].body.orgId).toBe('org_auto_1');
    expect(calls[2].body.orgId).toBe('org_auto_1');
  });

  it('fails clearly when auto-discovery finds multiple organizations', async () => {
    const provider = codewireBrowser({
      apiKey: 'cw_multi_org_key',
      apiUrl: 'https://api.example.test',
    });
    mockFetch(
      json({
        organizations: [
          { organization: { id: 'org_1' } },
          { organization: { id: 'org_2' } },
        ],
      }),
    );

    await expect(provider.session.create()).rejects.toThrow('multiple organizations');
  });

  it('refuses plain-http apiUrl except on localhost', async () => {
    mockFetch();
    await expect(
      codewireBrowser({ apiKey: KEY, organizationId: ORG, apiUrl: 'http://api.example.test' })
        .session.create(),
    ).rejects.toThrow('must use https');

    await expect(
      codewireBrowser({ apiKey: KEY, organizationId: ORG, apiUrl: 'http://localhost:8080' })
        .session.create(),
    ).resolves.toBeTruthy();
  });

  it('redacts apiKey from API error messages', async () => {
    mockFetch(json({ code: 'unauthenticated', message: `rejected key ${KEY}` }, 401));
    const err = await cw.session.create().catch((e) => e);
    expect(err).toBeInstanceOf(CodewireBrowserApiError);
    expect(err.code).toBe('unauthenticated');
    expect(err.message).toContain('***');
    expect(err.message).not.toContain(KEY);
  });
});

describe('codewire-browser getById, list, destroy, getConnectUrl', () => {
  it('returns null from getById only on confirmed Connect not_found, rethrows auth/proxy 404', async () => {
    mockFetch(json({ code: 'not_found', message: 'browser session not found' }, 404));
    expect(await cw.session.getById('env_missing')).toBeNull();

    mockFetch(json({ message: 'Not Found' }, 404));
    await expect(cw.session.getById('env_missing')).rejects.toBeInstanceOf(CodewireBrowserApiError);

    mockFetch(json({ code: 'permission_denied', message: 'read-only key' }, 403));
    await expect(cw.session.getById('env_1')).rejects.toBeInstanceOf(CodewireBrowserApiError);
  });

  it('lists active sessions without connectUrl and maps all lifecycle statuses', async () => {
    const calls = mockFetch(
      json({
        sessions: [
          sampleSession('s_created', 'BROWSER_SESSION_STATUS_CREATED'),
          sampleSession('s_running', 'BROWSER_SESSION_STATUS_RUNNING'),
          sampleSession('s_done', 'BROWSER_SESSION_STATUS_COMPLETED'),
          sampleSession('s_failed', 'BROWSER_SESSION_STATUS_FAILED'),
          sampleSession('s_timeout', 'BROWSER_SESSION_STATUS_TIMED_OUT'),
        ],
      }),
    );

    const sessions = await cw.session.list();
    expect(calls[0].body).toEqual({ orgId: ORG, includeEnded: false });
    expect(sessions.map((s) => [s.sessionId, s.status, s.connectUrl])).toEqual([
      ['s_created', 'created', undefined],
      ['s_running', 'running', undefined],
      ['s_done', 'completed', undefined],
      ['s_failed', 'failed', undefined],
      ['s_timeout', 'timed_out', undefined],
    ]);
  });

  it('treats not_found as idempotent success in destroy', async () => {
    const calls = mockFetch(json({ code: 'not_found', message: 'already gone' }, 404));
    await expect(cw.session.destroy('env_gone')).resolves.toBeUndefined();
    expect(calls[0].path).toBe('/codewire.v1.BrowserSessionService/DestroyBrowserSession');
  });

  it('mints a fresh connectUrl via getConnectUrl', async () => {
    const calls = mockFetch(json({ connectUrl: CDP_URL }));
    const url = await cw.getConnectUrl('env_browser_1');
    expect(url).toBe(CDP_URL);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/codewire.v1.BrowserSessionService/GetBrowserSessionConnectUrl',
      body: { orgId: ORG, sessionId: 'env_browser_1' },
    });
  });
});
