import { afterEach, describe, expect, it, vi } from 'vitest';
import { cloudbrowser } from '../index';

const api = 'https://cloudbrowser.tv/api/v1';
const connectUrl = 'wss://cloudbrowser.tv/cdp/fixture?grant=example';
const browser = { id: 'br_fixture', name: 'ComputeSDK 12345678-1234-1234-1234-123456789abc', status: 'running' };
const getGrant = '/browsers/br_fixture/grants?audience=cdp&status=active';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockApi(routes: Record<string, (init: RequestInit) => Response>) {
  const handler = vi.fn(async (url: string, init: RequestInit) => {
    expect(url.startsWith(api)).toBe(true);
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-key');
    expect(init.redirect).toBe('error');
    const route = routes[`${init.method} ${url.slice(api.length)}`];
    if (!route) throw new Error(`Unexpected request: ${init.method} ${url}`);
    return route(init);
  });
  vi.stubGlobal('fetch', handler);
  return handler;
}

describe('Cloudbrowser sessions', () => {
  it('provisions, reopens, lists and deletes a dedicated browser', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let createdName = '';
    let deleted = false;
    mockApi({
      'POST /browsers': (init) => {
        const body = JSON.parse(String(init.body));
        expect(body.autoPause).toBe(false);
        expect(new Headers(init.headers).get('Idempotency-Key')).toBeTruthy();
        createdName = body.name;
        return Response.json({ id: 'op_create', browserId: browser.id, status: 'pending' }, { status: 202 });
      },
      'GET /operations/op_create': () => Response.json({ id: 'op_create', browserId: browser.id, status: 'succeeded' }),
      'GET /browsers/br_fixture': () => deleted
        ? new Response(null, { status: 404 })
        : Response.json({ ...browser, name: createdName }),
      'POST /browsers/br_fixture/grants': (init) => {
        expect(JSON.parse(String(init.body))).toEqual({ audience: 'cdp', permission: 'control', name: 'ComputeSDK CDP' });
        return Response.json({ cdpUrl: connectUrl }, { status: 201 });
      },
      [`GET ${getGrant}`]: () => Response.json({ items: [{ id: 'grant_other', name: 'Unrelated' }, { id: 'grant_fixture', name: 'ComputeSDK CDP' }] }),
      'GET /browsers/br_fixture/grants/grant_fixture/secret': () => Response.json({ url: connectUrl }),
      'GET /browsers?limit=100': () => Response.json({
        items: [{ ...browser, id: 'br_unrelated', name: 'My Chrome' }],
        nextCursor: 'br_unrelated',
      }),
      'GET /browsers?limit=100&cursor=br_unrelated': () =>
        Response.json({ items: [{ ...browser, name: createdName }] }),
      'DELETE /browsers/br_fixture': (init) => {
        expect(new Headers(init.headers).get('Idempotency-Key')).toBeTruthy();
        return Response.json({ id: 'op_delete', browserId: browser.id, status: 'running' }, { status: 202 });
      },
      'GET /operations/op_delete': () => {
        deleted = true;
        return Response.json({ id: 'op_delete', browserId: browser.id, status: 'succeeded' });
      },
    });

    const provider = cloudbrowser({ apiKey: 'test-key' });
    const session = await provider.session.create({ keepAlive: true, recording: false, stealth: false });
    expect(warnings).not.toHaveBeenCalled();
    expect(session.connectUrl).toBe(connectUrl);
    expect((await provider.session.getById(browser.id))?.connectUrl).toBe(connectUrl);
    const listed = await provider.session.list();
    expect(listed.map((item) => item.sessionId)).toEqual([browser.id]);
    expect(listed[0].connectUrl).toBeUndefined();
    expect(await provider.getConnectUrl(listed[0].sessionId)).toBe(connectUrl);
    await session.destroy();
    expect(await provider.session.getById(browser.id)).toBeNull();
    await provider.session.destroy(browser.id);
  });

  it('never mutates a browser created outside the adapter', async () => {
    const apiMock = mockApi({
      'GET /browsers/br_fixture': () => Response.json({ ...browser, name: 'Personal Chrome' }),
    });
    const provider = cloudbrowser({ apiKey: 'test-key' });
    const message = `Cloudbrowser browser ${browser.id} is not managed by ComputeSDK`;
    await expect(provider.session.getById(browser.id)).rejects.toThrow(message);
    await expect(provider.session.destroy(browser.id)).rejects.toThrow(message);
    await expect(provider.getConnectUrl(browser.id)).rejects.toThrow(message);
    expect(apiMock).toHaveBeenCalledTimes(3);
  });

  it('lists non-deleting managed browsers with exact native lifecycle states', async () => {
    const statuses = {
      starting: 'created',
      running: 'running',
      pausing: 'running',
      paused: 'running',
      resuming: 'running',
      restarting: 'running',
      failed: 'failed',
    };
    const managed = Object.keys(statuses).map((status) => ({ ...browser, id: `br_${status}`, status }));
    mockApi({
      'GET /browsers?limit=100': () => Response.json({
        items: [
          ...managed,
          { ...browser, id: 'br_deleting', status: 'deleting' },
          { ...browser, id: 'br_unrelated', name: 'Personal Chrome' },
        ],
      }),
    });

    const sessions = await cloudbrowser({ apiKey: 'test-key' }).session.list();
    expect(sessions.map((session) => ({
      id: session.sessionId,
      nativeStatus: session.getInstance().status,
      status: session.status,
    }))).toEqual(Object.entries(statuses).map(([nativeStatus, status]) => ({
      id: `br_${nativeStatus}`,
      nativeStatus,
      status,
    })));
  });

  it('deletes a created browser if CDP link issuance fails', async () => {
    const apiMock = mockApi({
      'POST /browsers': () => Response.json({ id: 'op_create', browserId: browser.id, status: 'succeeded' }),
      'GET /browsers/br_fixture': () => Response.json(browser),
      'POST /browsers/br_fixture/grants': () => new Response('secret should not appear', { status: 403 }),
      'DELETE /browsers/br_fixture': () => Response.json({ id: 'op_delete', browserId: browser.id, status: 'succeeded' }),
    });

    await expect(cloudbrowser({ apiKey: 'test-key' }).session.create()).rejects.toThrow(
      'Cloudbrowser POST /browsers/br_fixture/grants returned HTTP 403',
    );
    expect(apiMock).toHaveBeenCalledTimes(4);
  });

  it('keeps authentication and transient errors visible', async () => {
    mockApi({
      'GET /browsers/br_fixture': () => new Response(null, { status: 503 }),
    });
    await expect(cloudbrowser({ apiKey: 'test-key' }).session.getById(browser.id)).rejects.toThrow('HTTP 503');
  });
});
