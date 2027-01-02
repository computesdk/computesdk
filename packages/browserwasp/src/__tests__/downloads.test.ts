import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchSessionDownloads, listSessionDownloads, readSessionDownload } from '../index';

type Call = { url: string; headers: Record<string, string> };

/** Stubs fetch with `answer(url)`, recording every call. */
function stubFetch(answer: (url: string) => { status: number; body?: unknown; bytes?: string }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      const { status, body, bytes } = answer(url);
      return new Response(bytes ?? (body === undefined ? '' : JSON.stringify(body)), { status });
    }),
  );
  return calls;
}

const config = { apiKey: 'bw_test', baseUrl: 'https://api.example' };
const someFile = 'hello from a download\n';

describe('browserwasp session downloads', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists, then reads each file by its URL-encoded name', async () => {
    const calls = stubFetch((url) =>
      url.endsWith('/downloads')
        ? { status: 200, body: { status: 'live', expiresAt: null, data: [{ name: 'some file.txt', size: 22, modifiedAt: '2026-12-29T10:00:00Z' }] } }
        : { status: 200, bytes: someFile },
    );
    const files = await fetchSessionDownloads(config, 'sess_1');
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('some file.txt');
    expect(files[0].bytes.toString('utf8')).toBe('hello from a download\n');
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.example/v1/sessions/sess_1/downloads',
      'https://api.example/v1/sessions/sess_1/downloads/some%20file.txt',
    ]);
    expect(calls.every((c) => c.headers['X-BW-API-Key'] === 'bw_test')).toBe(true);
  });

  it('returns nothing when the session downloaded nothing', async () => {
    stubFetch(() => ({ status: 200, body: { status: 'none', expiresAt: null, data: [] } }));
    expect(await fetchSessionDownloads(config, 'sess_1')).toEqual([]);
  });

  it("surfaces the API's error, never the key", async () => {
    stubFetch(() => ({ status: 410, body: { error: { code: 'downloads_expired', message: 'deleted an hour after the session ended' } } }));
    await expect(readSessionDownload(config, 'sess_1', 'a.txt')).rejects.toThrow(/410 downloads_expired/);
    const err = await listSessionDownloads(config, 'sess_1').catch((e: Error) => e);
    expect(String(err)).not.toContain('bw_test');
  });
});
