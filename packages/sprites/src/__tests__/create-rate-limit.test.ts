import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// Creation is rate-limited per account. By default a create retries a 429 for
// up to 3 minutes; `rateLimitRetryMs: 0` gives up on the first one so a caller
// with another provider (the ComputeSDK router) fails over instead of waiting.
const limited = () => new Response(JSON.stringify({ error: 'rate_limited', retry_after_seconds: 1 }), { status: 429 });
const created = () => new Response(JSON.stringify({ id: 's2', name: 's2', status: 'warm', backend: 'sprites_2' }), { status: 201 });

describe('Sprites create rate limit', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('gives up on the first 429 with rateLimitRetryMs: 0, and the error carries the status', async () => {
    fetchMock.mockResolvedValueOnce(limited());
    const error = await sprites({ apiKey: 'token', rateLimitRetryMs: 0 }).sandbox.create().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^Sprites API error \(429\)/);
    expect((error as Error & { status?: number }).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('treats a non-finite window as no retry', async () => {
    fetchMock.mockResolvedValueOnce(limited());
    await expect(sprites({ apiKey: 'token', rateLimitRetryMs: Number.NaN }).sandbox.create()).rejects.toThrow(/\(429\)/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['details.retry_ms', { error: { code: 'rate_limited', details: { retry_ms: 1_500 } } }, { 'Retry-After': '2' }, 1_750],
    ['Retry-After', { error: { code: 'org_limit_exceeded', details: {} } }, { 'Retry-After': '3' }, 4_000],
  ])('waits as long as a Sprites 2 429 asks (%s)', async (_from, body, headers, waitMs) => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 429, headers })).mockResolvedValueOnce(created());
    const pending = sprites({ apiKey: 'token' }).sandbox.create();
    await vi.advanceTimersByTimeAsync(waitMs - 50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('still retries a 429 by default', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(created());
    const pending = sprites({ apiKey: 'token' }).sandbox.create();
    await vi.advanceTimersByTimeAsync(2_000);
    const sandbox = await pending;
    expect(sandbox.sandboxId).toBe('s2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
