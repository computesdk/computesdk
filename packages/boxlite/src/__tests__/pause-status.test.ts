import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

interface RecordedCall {
  url: string;
  method: string;
  body?: any;
}

/**
 * Pause/resume status handling: the status probe must tolerate transient
 * probe errors, and an already-settled box must not spin until the deadline.
 */
function mockApi(handlers: {
  probes: Array<'ok-running' | 'ok-stopped' | 'ok-starting' | 'error'>;
  stopStatus?: string;
}) {
  const calls: RecordedCall[] = [];
  let probeIndex = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes') && method === 'POST') {
      return new Response(
        JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-23T00:00:00Z' }),
        { status: 200 },
      );
    }
    if (url.match(/\/v1\/boxes\/box-1$/) && method === 'GET') {
      const kind = handlers.probes[Math.min(probeIndex, handlers.probes.length - 1)];
      probeIndex += 1;
      if (kind === 'error') throw new TypeError('fetch failed: transient network error');
      const status = kind === 'ok-running' ? 'running' : kind === 'ok-starting' ? 'starting' : 'stopped';
      return new Response(JSON.stringify({ box_id: 'box-1', status }), { status: 200 });
    }
    if (url.match(/\/v1\/boxes\/box-1\/stop$/) && method === 'POST') {
      return new Response(JSON.stringify({ box_id: 'box-1', status: handlers.stopStatus ?? 'stopping' }), { status: 200 });
    }
    if (url.match(/\/v1\/boxes\/box-1\/start$/) && method === 'POST') {
      return new Response(JSON.stringify({ box_id: 'box-1', status: 'starting' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const probesOf = (calls: RecordedCall[]): RecordedCall[] =>
  calls.filter((c) => c.url.match(/\/v1\/boxes\/box-1$/) && c.method === 'GET');

describe('boxlite pause/resume status settling', () => {
  it('pauses an already-stopped box with a single probe and no /stop call', async () => {
    const { calls } = mockApi({ probes: ['ok-stopped'] });
    const provider = boxlite({ apiKey: 'pause-stopped-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create({});

    await sandbox.pause!();

    // One probe settles it; no stop round trip, no polling until the deadline.
    expect(probesOf(calls).length).toBe(1);
    expect(calls.some((c) => c.url.endsWith('/stop') && c.method === 'POST')).toBe(false);
  });

  it('keeps probing past a transient probe error instead of failing as not found', async () => {
    const { calls } = mockApi({ probes: ['error', 'ok-running', 'ok-stopped'] });
    const provider = boxlite({ apiKey: 'pause-transient-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create({});

    await expect(sandbox.pause!()).resolves.toBeUndefined();

    // The first probe errored; pause kept polling, stopped the box, and
    // settled to stopped instead of surfacing "not found".
    expect(probesOf(calls).length).toBeGreaterThanOrEqual(2);
    expect(calls.some((c) => c.url.endsWith('/stop') && c.method === 'POST')).toBe(true);
  });

  it('resume settles to running before returning, not just to accepted', async () => {
    const { calls } = mockApi({ probes: ['ok-starting', 'ok-running'] });
    const provider = boxlite({ apiKey: 'resume-settle-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create({});

    await expect(sandbox.resume!()).resolves.toBeUndefined();

    // /start answers 200 while still starting; resume polls until the box is
    // actually running so resumeMs reflects time-to-usable.
    expect(calls.some((c) => c.url.endsWith('/start') && c.method === 'POST')).toBe(true);
    expect(probesOf(calls).length).toBe(2);
  });
});
