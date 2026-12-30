import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getrollouts } from '../index';
import { apiRequest } from '../client';

vi.mock('../client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client')>()),
  apiRequest: vi.fn(),
}));

describe('getrollouts volumes (mocked API)', () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];

  beforeEach(() => {
    calls.length = 0;
    vi.mocked(apiRequest).mockImplementation(async (_o: string, method: string, path: string, options: any) => {
      calls.push({ method, path, body: options.body });
      if (method === 'POST' && path === '/volumes') return { status: 201, data: { volumeID: 'vol1', name: options.body.name } } as any;
      if (method === 'GET' && path === '/volumes') return { status: 200, data: [{ volumeID: 'vol1', name: 'data' }] } as any;
      if (method === 'GET' && path === '/volumes/3f2b8c1e-5a7d-4e9f-8b6c-1d2e3f4a5b6c') return { status: 200, data: { volumeID: '3f2b8c1e-5a7d-4e9f-8b6c-1d2e3f4a5b6c', name: 'data' } } as any;
      if (method === 'GET' && path === '/volumes/vol1') return { status: 200, data: { volumeID: 'vol1', name: 'data' } } as any;
      if (method === 'GET' && path === '/volumes/missing') return { status: 404, data: undefined } as any;
      if (method === 'GET' && path === '/volumes/data') return { status: 404, data: undefined } as any;
      if (method === 'POST' && path === '/sandboxes') return { status: 201, data: { sandboxID: 'sbx1', startedAt: new Date().toISOString() } } as any;
      return { status: 200, data: undefined } as any;
    });
  });
  afterEach(() => {
    vi.mocked(apiRequest).mockReset();
  });

  const provider = () => getrollouts({ apiKey: 'test' }) as any;

  it('creates, gets, lists and deletes a volume', async () => {
    const v = await provider().volume.create({ name: 'data' });
    expect(v).toMatchObject({ id: 'vol1', name: 'data' });
    expect(await provider().volume.get('vol1')).toMatchObject({ id: 'vol1', name: 'data' });
    expect(await provider().volume.get('missing')).toBeNull();
    expect((await provider().volume.list()).map((x: any) => x.id)).toEqual(['vol1']);
    await provider().volume.delete('vol1');
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/volumes/vol1' });
  });

  it('mounts a volume at create time as volumeMounts', async () => {
    await provider().sandbox.create({ volumes: [{ volume: { id: 'vol1', name: 'data' }, mountPath: '/mnt/data' }] });
    const body = calls.find((c) => c.path === '/sandboxes')!.body;
    expect(body.volumeMounts).toEqual([{ name: 'data', path: '/mnt/data' }]);
  });

  it('looks a volume given by ID up by name', async () => {
    await provider().sandbox.create({ volumes: [{ volume: '3f2b8c1e-5a7d-4e9f-8b6c-1d2e3f4a5b6c', mountPath: '/mnt/data' }] });
    const body = calls.find((c) => c.path === '/sandboxes')!.body;
    expect(calls.some((c) => c.method === 'GET' && c.path === '/volumes/3f2b8c1e-5a7d-4e9f-8b6c-1d2e3f4a5b6c')).toBe(true);
    expect(body.volumeMounts).toEqual([{ name: 'data', path: '/mnt/data' }]);
  });

  it('takes a string that is no volume ID as the name', async () => {
    await provider().sandbox.create({ volumes: [{ volume: 'data', mountPath: '/mnt/data' }] });
    const body = calls.find((c) => c.path === '/sandboxes')!.body;
    expect(calls.some((c) => c.method === 'GET' && c.path.startsWith('/volumes/'))).toBe(false);
    expect(body.volumeMounts).toEqual([{ name: 'data', path: '/mnt/data' }]);
  });

  it('refuses read-only mounts', async () => {
    await expect(provider().sandbox.create({ volumes: [{ volume: 'vol1', mountPath: '/mnt/data', readOnly: true }] }))
      .rejects.toThrow(/readOnly is not supported/);
    expect(calls.some((c) => c.path === '/sandboxes')).toBe(false);
  });
});
