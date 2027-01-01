import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildpulse, regionOfCall, regionOfId, resetRegionEntries, sameSite } from '../index';

const EAST = '0a1b2c3d-0000-8002-8000-123456789abc';
const WEST = '0a1b2c3d-0000-4000-8000-123456789abc';
const BASE = 'https://platform.example.io';
const EAST_URL = 'https://platform-use1.example.io';

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Answers by URL; records every URL. */
const keys: (string | undefined)[] = [];

function api(opts: { entryFails?: boolean; regionsFail?: boolean; tlsFails?: number } = {}) {
  const urls: string[] = [];
  keys.length = 0;
  let tls = opts.tlsFails ?? 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(url);
      keys.push((init?.headers as Record<string, string> | undefined)?.['Idempotency-Key']);
      if (opts.entryFails && url.startsWith(EAST_URL)) throw new TypeError('fetch failed');
      // What undici throws when the TLS handshake fails (6 in a burst of 100 against the new entry).
      if (tls > 0 && url.startsWith(EAST_URL)) {
        tls--;
        throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' }) });
      }
      if (url.endsWith('/api/v1/sandboxes/regions')) {
        if (opts.regionsFail) return json(500, {});
        return json(200, {
          regions: [
            { name: 'us-west-2', label: 'US West', available: true, default: true },
            { name: 'us-east-1', label: 'US East', available: true, apiUrl: EAST_URL + '/' },
            { name: 'eu-central-1', label: 'Europe', available: true, apiUrl: 'https://evil.example.com' },
          ],
        });
      }
      const id = /sandboxes\/([^/?]+)/.exec(url)?.[1] ?? EAST;
      return json(201, { id, size: 'x64-2x', state: 'ready', createdAt: '2026-12-17T00:00:00Z' });
    }),
  );
  return urls;
}

const provider = () => buildpulse({ apiKey: 'bp_region_test', baseUrl: BASE });

beforeEach(() => resetRegionEntries());
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.BUILDPULSE_REGION_ROUTING;
});

describe('regional API entries', () => {
  it('reads the region from ids and calls', () => {
    expect(regionOfId(EAST)).toBe('us-east-1');
    expect(regionOfId(WEST)).toBe('us-west-2');
    expect(regionOfCall('GET', `/sandboxes/${EAST}/files?path=a`)).toBe('us-east-1');
    expect(regionOfCall('POST', '/sandboxes', { region: 'us-east-1' })).toBe('us-east-1');
    expect(regionOfCall('POST', '/sandboxes', { snapshotId: EAST })).toBe('us-east-1');
    expect(regionOfCall('POST', '/sandboxes', {})).toBeUndefined();
    expect(regionOfCall('GET', '/sandboxes/regions')).toBeUndefined();
  });

  it('follows only an https entry on the API site', () => {
    expect(sameSite('https://platform-use1.buildpulse.io', 'https://platform.buildpulse.io')).toBe(true);
    expect(sameSite('http://platform-use1.buildpulse.io', 'https://platform.buildpulse.io')).toBe(false);
    expect(sameSite('https://evil.example.com', 'https://platform.buildpulse.io')).toBe(false);
    expect(sameSite('https://buildpulse.io.evil.com', 'https://platform.buildpulse.io')).toBe(false);
  });

  it('sends a us-east-1 sandbox to its entry, with one lookup per process', async () => {
    const urls = api();
    const p = provider();
    const a = await p.instances.create({ region: 'us-east-1' } as never);
    const b = await p.instances.create({ region: 'us-east-1' } as never);
    await p.instances.destroy(a.instanceId);
    await p.instances.destroy(b.instanceId);
    expect(urls.filter((u) => u.endsWith('/regions'))).toEqual([`${BASE}/api/v1/sandboxes/regions`]);
    for (const u of urls.filter((u) => !u.endsWith('/regions'))) expect(u.startsWith(EAST_URL + '/api/v1/sandboxes')).toBe(true);
  });

  it('home-region work and creates with no region go to the API without a lookup', async () => {
    const urls = api();
    const p = provider();
    await p.instances.create();
    await p.instances.destroy(WEST);
    expect(urls.every((u) => u.startsWith(BASE + '/') && !u.endsWith('/regions'))).toBe(true);
  });

  it('falls back to the API when the entry does not answer, and leaves it out', async () => {
    const urls = api({ entryFails: true });
    const p = provider();
    await p.instances.destroy(EAST);
    await p.instances.destroy(EAST);
    expect(urls.filter((u) => u.startsWith(EAST_URL))).toHaveLength(1);
    expect(urls[urls.length - 1]).toBe(`${BASE}/api/v1/sandboxes/${EAST}`);
  });

  it('a create whose TLS handshake with the entry fails goes to the API with the same key', async () => {
    const urls = api({ tlsFails: 1 });
    const sbx = await provider().instances.create({ region: 'us-east-1' } as never);
    expect(sbx.instanceId).toBeTruthy();
    const creates = urls.map((u, i) => ({ u, k: keys[i] })).filter((c) => c.u.endsWith('/api/v1/sandboxes'));
    expect(creates).toHaveLength(2);
    expect(creates[0].u.startsWith(EAST_URL)).toBe(true);
    expect(creates[1].u).toBe(`${BASE}/api/v1/sandboxes`);
    expect(creates[0].k).toBeTruthy();
    expect(creates[1].k).toBe(creates[0].k);
  });

  it('a failed lookup sends everything to the API', async () => {
    const urls = api({ regionsFail: true });
    await provider().instances.destroy(EAST);
    expect(urls.filter((u) => !u.endsWith('/regions')).every((u) => u.startsWith(BASE + '/'))).toBe(true);
  });

  it('BUILDPULSE_REGION_ROUTING=off sends everything to the API', async () => {
    process.env.BUILDPULSE_REGION_ROUTING = 'off';
    const urls = api();
    await provider().instances.destroy(EAST);
    expect(urls.every((u) => u.startsWith(BASE + '/') && !u.endsWith('/regions'))).toBe(true);
  });
});
