import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

interface RecordedCall {
  url: string;
  method: string;
  body?: any;
}

function mockApi() {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes') && method === 'POST') {
      return new Response(
        JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-12T00:00:00Z' }),
        { status: 200 },
      );
    }
    if (url.match(/\/v1\/boxes\/[^/]+\/stop$/) && method === 'POST') {
      return new Response(JSON.stringify({ box_id: 'box-1', status: 'stopped' }), { status: 200 });
    }
    if (url.endsWith('/v1/volumes') && method === 'POST') {
      return new Response(
        JSON.stringify({ id: 'vol-1', name: body?.name ?? 'vol-1', state: 'ready', created_at: '2026-12-12T00:00:00Z' }),
        { status: 201 },
      );
    }
    if (url.endsWith('/v1/volumes') && method === 'GET') {
      return new Response(JSON.stringify({ volumes: [{ id: 'vol-1', name: 'data' }] }), { status: 200 });
    }
    if (url.match(/\/v1\/volumes\/[^/]+$/) && method === 'GET') {
      return new Response(JSON.stringify({ id: 'vol-1', name: 'data', state: 'ready' }), { status: 200 });
    }
    if (url.match(/\/v1\/volumes\/[^/]+$/) && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function posts(calls: RecordedCall[], suffix: string): RecordedCall[] {
  return calls.filter((c) => c.url.endsWith(suffix) && c.method === 'POST');
}

// Each test uses a distinct apiKey so the module-level prefix cache starts cold.
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('boxlite volume manager', () => {
  it('maps volume CRUD onto /v1/volumes', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'vol-key', baseUrl: 'https://api.boxlite.test' });

    const created = await provider.volume!.create({ name: 'data' });
    expect(created.id).toBe('vol-1');

    const got = await provider.volume!.get('vol-1');
    expect(got?.id).toBe('vol-1');

    const list = await provider.volume!.list();
    expect(list.map((v) => v.id)).toContain('vol-1');

    await provider.volume!.delete('vol-1');

    expect(calls.some((c) => c.url.endsWith('/v1/volumes') && c.method === 'POST' && c.body?.name === 'data')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes/vol-1') && c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes') && c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes/vol-1') && c.method === 'DELETE')).toBe(true);
  });
});

describe('boxlite unified volume mounts', () => {
  it('maps unified mounts to typed POST /boxes mounts and never mixes with legacy volumes', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'mounts-key', baseUrl: 'https://api.boxlite.test' });
    await provider.sandbox.create({ volumes: [{ volume: 'vol-1', mountPath: '/data' }] });

    const createBody = posts(calls, '/v1/boxes')[0]?.body;
    expect(createBody).toBeDefined();
    expect(createBody.mounts).toEqual([{ type: 'volume', source: 'vol-1', target: '/data' }]);
    expect(createBody.volumes).toBeUndefined();
  });
});

describe('boxlite volume path encoding', () => {
  it('encodes volume id/name into the path so traversal and delimiters stay one segment', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'vol-encode-key', baseUrl: 'https://api.boxlite.test' });

    await provider.volume!.get('vol/../secret');
    await provider.volume!.delete('x?y=1#z');

    // One literal segment each: no `../` can be normalized away, and `?`/`#`
    // cannot split the path into query or fragment.
    expect(calls.some((c) => c.url.endsWith('/v1/volumes/vol%2F..%2Fsecret') && c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes/x%3Fy%3D1%23z') && c.method === 'DELETE')).toBe(true);
    expect(calls.some((c) => c.url.includes('/v1/volumes/vol/'))).toBe(false);
  });
});

describe('boxlite unified volume mounts readOnly', () => {
  it('passes read_only through when requested and omits it otherwise', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'mounts-ro-key', baseUrl: 'https://api.boxlite.test' });
    await provider.sandbox.create({ volumes: [{ volume: 'vol-1', mountPath: '/data', readOnly: true }] });
    const ro = posts(calls, '/v1/boxes')[0]?.body;
    expect(ro.mounts).toEqual([{ type: 'volume', source: 'vol-1', target: '/data', read_only: true }]);
    expect(ro.volumes).toBeUndefined();

    const { calls: rwCalls } = mockApi();
    const rwProvider = boxlite({ apiKey: 'mounts-rw-key', baseUrl: 'https://api.boxlite.test' });
    await rwProvider.sandbox.create({ volumes: [{ volume: 'vol-1', mountPath: '/data' }] });
    const rw = posts(rwCalls, '/v1/boxes')[0]?.body;
    expect(rw.mounts[0]).not.toHaveProperty('read_only');
  });
});
