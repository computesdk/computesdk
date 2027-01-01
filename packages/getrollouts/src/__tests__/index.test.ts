import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { getrollouts, GETROLLOUTS_MAX_LIFETIME_MS } from '../index';
import { apiRequest } from '../client';

vi.mock('../client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client')>()),
  apiRequest: vi.fn(),
}));

runProviderTestSuite({
  name: 'getrollouts',
  provider: getrollouts({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  skipIntegration: !process.env.GETROLLOUTS_API_KEY,
  supportsPauseResume: true,
});

describe('getrollouts lifecycle capabilities', () => {
  it('declares pause/resume with memory', () => {
    expect(getrollouts({}).sandbox.pause).toEqual({ memory: true });
  });
});

describe('getrollouts lifetime and extend (mocked API)', () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let commandStatus = 200;
  let endAt: string | undefined;

  beforeEach(() => {
    calls.length = 0;
    commandStatus = 200;
    endAt = undefined;
    vi.mocked(apiRequest).mockImplementation(async (_origin: string, method: string, path: string, options: any) => {
      calls.push({ method, path, body: options.body });
      if (method === 'POST' && path === '/sandboxes') {
        return { status: 201, data: { sandboxID: 'sbx1', startedAt: new Date().toISOString() } } as any;
      }
      if (method === 'GET' && path === '/sandboxes/sbx1') {
        return { status: 200, data: { sandboxID: 'sbx1', ...(endAt ? { endAt } : {}) } } as any;
      }
      if (path.endsWith('/commands')) {
        return commandStatus === 504
          ? { status: 504, data: { stdout: 'partial', message: 'timed out' } } as any
          : { status: 200, data: { stdout: 'ok', stderr: '', exitCode: 0 } } as any;
      }
      return { status: 200, data: undefined } as any;
    });
  });
  afterEach(() => {
    vi.mocked(apiRequest).mockReset();
  });

  const createBody = () => calls.find((c) => c.path === '/sandboxes')!.body;

  it('guarantees the 1 h trial cap, with 24 h by plan, the 300 s default and extend', () => {
    expect(getrollouts({}).sandbox.lifetime).toEqual({
      maxMs: 3_600_000,
      defaultMs: 300_000,
      maxMsByPlan: { trial: 3_600_000, paid: 86_400_000 },
      extendable: true,
    });
  });

  it('sends the default lifetime in seconds', async () => {
    await getrollouts({ apiKey: 'k' }).sandbox.create();
    expect(createBody().timeout).toBe(300);
  });

  it('rounds the requested timeout up to whole seconds', async () => {
    await getrollouts({ apiKey: 'k' }).sandbox.create({ timeout: 1_500 });
    expect(createBody().timeout).toBe(2);
    calls.length = 0;
    await getrollouts({ apiKey: 'k' }).sandbox.create({ timeout: 86_400_000 });
    expect(createBody().timeout).toBe(86_400);
  });

  it('sends a configured or requested timeout past 24 h unchanged', async () => {
    await getrollouts({ apiKey: 'k', timeout: 100 * 3_600_000 }).sandbox.create();
    expect(createBody().timeout).toBe(360_000);
    calls.length = 0;
    await getrollouts({ apiKey: 'k' }).sandbox.create({ timeout: 48 * 3_600_000 });
    expect(createBody().timeout).toBe(172_800);
  });

  it('treats a configured timeout of 0 or less as unset', async () => {
    await getrollouts({ apiKey: 'k', timeout: 0 }).sandbox.create();
    expect(createBody().timeout).toBe(300);
    calls.length = 0;
    await getrollouts({ apiKey: 'k', timeout: -1 }).sandbox.create();
    expect(createBody().timeout).toBe(300);
  });

  it('declares the stated plan with lifetimePlan, so minLifetimeMs can route on it', async () => {
    expect(getrollouts({ lifetimePlan: 'paid' }).sandbox.lifetime).toEqual({ maxMs: 86_400_000, defaultMs: 300_000, extendable: true });
    await expect(getrollouts({ apiKey: 'k' }).sandbox.create({ minLifetimeMs: 7_200_000 })).rejects.toMatchObject({ code: 'insufficient' });
    await getrollouts({ apiKey: 'k', lifetimePlan: 'paid' }).sandbox.create({ minLifetimeMs: 7_200_000 });
    expect(createBody().timeout).toBe(7_200);
  });

  it('moves the current endAt ms later through POST /sandboxes/{id}/timeout', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
      endAt = new Date(now + 300_000).toISOString();
      await sandbox.extendLifetime!(7_200_000);
      const timeouts = () => calls.filter((c) => c.path === '/sandboxes/sbx1/timeout');
      expect(timeouts()[0]).toMatchObject({ method: 'POST', body: { timeout: 7_500 } });
      // Due in 20 hours, extended 1 minute: not shortened to 1 minute.
      endAt = new Date(now + 20 * 3_600_000).toISOString();
      await sandbox.extendLifetime!(60_000);
      expect(timeouts()[1].body).toEqual({ timeout: 20 * 3_600 + 60 });
      // getExpiresAt reads the same endAt; extend sends it plus ms, as seconds from now.
      endAt = new Date(now + 600_000).toISOString();
      const end = await sandbox.getExpiresAt!();
      expect(end).toEqual(new Date(endAt));
      await sandbox.extendLifetime!(30_000);
      expect(timeouts()[2].body.timeout * 1000).toBe(end!.getTime() + 30_000 - now);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a sandbox reporting no endAt as it is', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    await sandbox.extendLifetime!(60_000);
    expect(calls.some((c) => c.path === '/sandboxes/sbx1/timeout')).toBe(false);
    expect(await sandbox.getExpiresAt!()).toBeNull();
  });

  it('pauses and resumes the sandbox', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    await sandbox.pause!();
    await sandbox.resume!();
    expect(calls.map((c) => c.path)).toEqual(['/sandboxes', '/sandboxes/sbx1/pause', '/sandboxes/sbx1/resume']);
    expect(calls[2].body).toEqual({ timeout: 300 });
  });
});
