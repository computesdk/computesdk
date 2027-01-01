import { describe, it, expect, vi } from 'vitest';
import { vercel } from '../index';

const h = vi.hoisted(() => ({ failWith: null as unknown }));
vi.mock('@vercel/sandbox', () => ({
  Sandbox: { create: vi.fn(async () => { throw h.failWith; }), get: vi.fn() },
  Snapshot: { get: vi.fn() },
}));

const create = () => vercel({ token: 't', teamId: 'team', projectId: 'proj' }).instances.create().catch((e: unknown) => e);

describe('Vercel create errors (mock-only)', () => {
  it('names a 429 (whose SDK message is empty) as a rate limit and keeps the SDK error as cause', async () => {
    // @vercel/sandbox's APIError for a 429: no message, status and Retry-After only on `response`.
    const apiError = Object.assign(new Error(''), { response: new Response(null, { status: 429, headers: { 'retry-after': '7' } }) });
    h.failWith = apiError;
    const error = await create();
    expect((error as Error).message).toBe('Vercel rate limited the create (status 429)');
    expect((error as { cause?: unknown }).cause).toBe(apiError);
  });

  it('names the status of any other failed response and keeps cause', async () => {
    const apiError = Object.assign(new Error(''), { response: new Response(null, { status: 500 }) });
    h.failWith = apiError;
    const error = await create();
    expect((error as Error).message).toBe('Failed to create Vercel sandbox: status 500');
    expect((error as { cause?: unknown }).cause).toBe(apiError);
  });
});
