import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getrollouts } from '../index';
import { apiRequest, rawRequest } from '../client';

vi.mock('../client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client')>()),
  apiRequest: vi.fn(),
  rawRequest: vi.fn(),
}));

describe('getrollouts files through envd (mocked)', () => {
  const raw: Array<{ origin: string; method: string; path: string; options: any }> = [];
  const stored = new Map<string, Buffer>();

  beforeEach(() => {
    raw.length = 0;
    stored.clear();
    vi.mocked(apiRequest).mockImplementation(async (_o: string, method: string, path: string) => {
      if (method === 'POST' && path === '/sandboxes') {
        return { status: 201, data: { sandboxID: 'sbx1', envdAccessToken: 'tok', startedAt: new Date().toISOString() } } as any;
      }
      return { status: 200, data: undefined } as any;
    });
    vi.mocked(rawRequest).mockImplementation(async (origin: string, method: string, path: string, options: any = {}) => {
      raw.push({ origin, method, path, options });
      const p = decodeURIComponent((path.split('path=')[1] ?? '').split('&')[0]);
      if (method === 'POST') {
        stored.set(p, options.body);
        return { status: 200, headers: {}, body: Buffer.from('[]') } as any;
      }
      const b = stored.get(p);
      return b
        ? ({ status: 200, headers: {}, body: b } as any)
        : ({ status: 404, headers: {}, body: Buffer.from('{"message":"file not found"}') } as any);
    });
  });
  afterEach(() => {
    vi.mocked(apiRequest).mockReset();
    vi.mocked(rawRequest).mockReset();
  });

  it('writes and reads a file as raw bytes on the envd port, with the access token', async () => {
    const sandbox = await getrollouts({ apiKey: 'test' }).sandbox.create();
    const text = 'héllo\n'.repeat(1000);
    await sandbox.filesystem.writeFile('/tmp/a b.txt', text);
    expect(await sandbox.filesystem.readFile('/tmp/a b.txt')).toBe(text);

    expect(raw[0].origin).toBe('https://49983-sbx1.getrollouts.dev');
    expect(raw[0].path).toBe('/files?path=%2Ftmp%2Fa%20b.txt&username=root');
    expect(raw[0].options.headers['x-access-token']).toBe('tok');
    expect(raw[0].options.headers['content-type']).toBe('application/octet-stream');
    expect(Buffer.isBuffer(raw[0].options.body)).toBe(true);
  });

  it('reports a missing file', async () => {
    const sandbox = await getrollouts({ apiKey: 'test' }).sandbox.create();
    await expect(sandbox.filesystem.readFile('/nope')).rejects.toThrow('No such file: /nope');
  });
});
