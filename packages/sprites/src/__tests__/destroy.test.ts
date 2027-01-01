import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

describe('Sprites destroy', () => {
  const fetchMock = vi.fn();
  beforeEach(() => { fetchMock.mockReset(); vi.useFakeTimers(); vi.stubGlobal('fetch', fetchMock); });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  const destroy = async () => {
    const pending = sprites({ apiKey: 't' }).sandbox.destroy('s2').then(() => 'ok', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(60_000);
    return pending;
  };

  it('retries a dropped, throttled or failing request', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await destroy()).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('treats a missing sprite as destroyed', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 404 }));
    expect(await destroy()).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws when the sprite may still exist', async () => {
    fetchMock.mockImplementation(async () => new Response('nope', { status: 403 }));
    expect(await destroy()).toBe('Failed to destroy sprite s2 (403): nope');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(async () => new Response('down', { status: 500 }));
    expect(await destroy()).toContain('(500)');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
