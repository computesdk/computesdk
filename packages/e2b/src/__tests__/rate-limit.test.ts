import { afterEach, describe, expect, it, vi } from 'vitest';
import { RateLimitError } from 'e2b';
import { e2b } from '../index';

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

describe('E2B create errors (mock-only)', () => {
  afterEach(() => { create.mockReset(); });

  it('reports a rate limit as one, with the SDK error as cause, not as a quota', async () => {
    const limited = new RateLimitError('Rate limit exceeded, please try again later.');
    create.mockRejectedValue(limited);
    const error = await e2b({ apiKey: 'e2b_test' }).instances.create().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^E2B rate limited the create: /);
    expect((error as Error).message).not.toMatch(/quota/);
    expect((error as { cause?: unknown }).cause).toBe(limited);
  });

  it('treats a statusCode 429 as a rate limit even without the SDK class', async () => {
    create.mockRejectedValue(Object.assign(new Error('slow down'), { statusCode: 429 }));
    await expect(e2b({ apiKey: 'e2b_test' }).instances.create()).rejects.toThrow(/rate limited/);
  });

  it('keeps the quota message for a real quota error, with cause', async () => {
    const quota = new Error('sandbox quota reached for team');
    create.mockRejectedValue(quota);
    const error = await e2b({ apiKey: 'e2b_test' }).instances.create().catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/E2B quota exceeded/);
    expect((error as { cause?: unknown }).cause).toBe(quota);
  });

  it('keeps the original error as cause on a generic failure', async () => {
    const original = Object.assign(new Error('boom'), { status: 500 });
    create.mockRejectedValue(original);
    const error = await e2b({ apiKey: 'e2b_test' }).instances.create().catch((e: unknown) => e);
    expect((error as Error).message).toBe('Failed to create E2B sandbox: boom');
    expect((error as { cause?: unknown }).cause).toBe(original);
  });
});
