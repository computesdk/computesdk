import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

// Each test uses a distinct apiKey so the module-level prefix cache (keyed by
// `${baseUrl}|${apiKey}`) starts cold for that test and stays isolated.

function boxResponse(): Response {
  return new Response(
    JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-10T00:00:00Z' }),
    { status: 200 },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('boxlite prefix discovery', () => {
  it('single-flights discovery: 100 concurrent creates with a cold cache issue exactly one GET /v1/me', async () => {
    let meCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/me')) {
        meCalls++;
        // Yield so concurrent callers genuinely race the same in-flight promise.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Response(JSON.stringify({ path_prefix: 'tenant-a' }), { status: 200 });
      }
      if (url.includes('/boxes') && (init?.method ?? 'GET') === 'POST') {
        return boxResponse();
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = boxlite({ apiKey: 'cold-cache-key', baseUrl: 'https://api.boxlite.test' });
    await Promise.all(Array.from({ length: 100 }, () => provider.sandbox.create()));

    expect(meCalls).toBe(1);

    const createCalls = fetchMock.mock.calls
      .map(([input, init]) => ({ url: String(input), method: (init?.method as string | undefined) ?? 'GET' }))
      .filter((call) => call.url.includes('/boxes') && call.method === 'POST');
    expect(createCalls).toHaveLength(100);
    for (const call of createCalls) {
      // Every create resolved with the same discovered prefix.
      expect(call.url).toBe('https://api.boxlite.test/v1/tenant-a/boxes');
    }
  });

  it('evicts the failed flight so the next caller retries discovery', async () => {
    let meCalls = 0;
    let createPosts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/me')) {
        meCalls++;
        if (meCalls === 1) {
          return new Response('gateway down', { status: 503, statusText: 'Service Unavailable' });
        }
        return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
      }
      if (url.includes('/boxes') && (init?.method ?? 'GET') === 'POST') {
        createPosts++;
        return boxResponse();
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = boxlite({ apiKey: 'evict-key', baseUrl: 'https://api.boxlite.test' });

    await expect(provider.sandbox.create()).rejects.toThrow('BoxLite API error (503) on GET /v1/me');
    expect(meCalls).toBe(1);
    expect(createPosts).toBe(0);

    // The evicted entry lets the next call retry discovery instead of
    // replaying the cached rejection.
    await provider.sandbox.create();
    expect(meCalls).toBe(2);
    expect(createPosts).toBe(1);
  });

  it('serves warm-cache callers without re-issuing discovery', async () => {
    let meCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/me')) {
        meCalls++;
        return new Response(JSON.stringify({ path_prefix: 'tenant-c' }), { status: 200 });
      }
      if (url.includes('/boxes') && (init?.method ?? 'GET') === 'POST') {
        return boxResponse();
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const provider = boxlite({ apiKey: 'warm-key', baseUrl: 'https://api.boxlite.test' });

    await provider.sandbox.create();
    expect(meCalls).toBe(1);

    await provider.sandbox.create();
    await provider.sandbox.create();
    expect(meCalls).toBe(1); // warm path issues zero additional discovery requests
  });
});
