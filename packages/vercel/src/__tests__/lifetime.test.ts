import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vercel } from '../index';

const NOW = new Date('2026-01-02T03:00:00Z').getTime();
const state = vi.hoisted(() => ({
  status: 'running' as string,
  startedAt: 0,
  timeout: 300_000,
  expiresAt: undefined as number | undefined,
  extendTimeout: null as any,
}));

vi.mock('@vercel/sandbox', () => {
  const sandbox = {
    name: 'sbx-life',
    get status() { return state.status; },
    createdAt: new Date('2026-01-02T02:00:00Z'),
    timeout: 300_000,
    get expiresAt() { return state.expiresAt === undefined ? undefined : new Date(state.expiresAt); },
    currentSession: () => ({ startedAt: new Date(state.startedAt), createdAt: new Date(state.startedAt), timeout: state.timeout }),
    extendTimeout: (ms: number) => state.extendTimeout(ms),
  };
  return {
    Sandbox: { create: vi.fn().mockResolvedValue(sandbox), get: vi.fn().mockResolvedValue(sandbox) },
    Snapshot: { get: vi.fn() },
    Drive: {},
  };
});

describe('vercel lifetime', () => {
  const provider = vercel({ token: 't', teamId: 'team', projectId: 'proj' });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    state.status = 'running';
    state.startedAt = NOW - 60_000; // started a minute ago
    state.timeout = 300_000; // ends 4 minutes from now
    state.extendTimeout = vi.fn().mockResolvedValue(undefined);
    state.expiresAt = undefined;
  });
  afterEach(() => { vi.useRealTimers(); });

  it('declares the default, the Hobby limit as maxMs and every plan limit', () => {
    expect(provider.instances.lifetime).toEqual({
      defaultMs: 300_000,
      maxMs: 2_700_000,
      maxMsByPlan: { hobby: 2_700_000, pro: 86_400_000, enterprise: 86_400_000 },
      extendable: true,
    });
  });

  it('declares the stated plan\'s maximum', () => {
    expect(vercel({ token: 't', teamId: 'team', projectId: 'proj', lifetimePlan: 'pro' }).instances.lifetime)
      .toEqual({ defaultMs: 300_000, maxMs: 86_400_000, extendable: true });
  });

  it('adds ms to the session timeout, so the deadline moves ms later', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(600_000);
    expect(state.extendTimeout).toHaveBeenCalledWith(600_000);
  });

  it('adds ms even when the deadline is further out than ms, never shortening it', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(120_000.2);
    expect(state.extendTimeout).toHaveBeenCalledWith(120_001);
  });

  it('passes an extension past 24h through for Vercel to decide', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(48 * 3_600_000);
    expect(state.extendTimeout).toHaveBeenCalledWith(48 * 3_600_000);
  });

  it('reports expiresAt as getExpiresAt, and extend adds ms to it', async () => {
    const sandbox = await provider.sandbox.create();
    state.expiresAt = NOW + 600_000;
    const expires = await sandbox.getExpiresAt!();
    expect(expires!.getTime()).toBe(NOW + 600_000);
    await sandbox.extendLifetime!(60_000);
    expect(expires!.getTime() + state.extendTimeout.mock.lastCall[0]).toBe(expires!.getTime() + 60_000);
  });

  it('falls back to the session start + timeout without expiresAt', async () => {
    const sandbox = await provider.sandbox.create();
    expect((await sandbox.getExpiresAt!())!.getTime()).toBe(NOW + 240_000);
  });

  it('reports null without a running session', async () => {
    const sandbox = await provider.sandbox.create();
    state.status = 'stopped';
    expect(await sandbox.getExpiresAt!()).toBeNull();
  });

  it('does nothing without a running session (extending would resume a stopped sandbox)', async () => {
    const sandbox = await provider.sandbox.create();
    state.status = 'stopped';
    await sandbox.extendLifetime!(600_000);
    expect(state.extendTimeout).not.toHaveBeenCalled();
  });
});
