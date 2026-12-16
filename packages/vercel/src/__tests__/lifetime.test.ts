import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vercel } from '../index';

const NOW = new Date('2026-01-02T03:00:00Z').getTime();
const state = vi.hoisted(() => ({
  status: 'running' as string,
  startedAt: 0,
  timeout: 300_000,
  extendTimeout: null as any,
}));

vi.mock('@vercel/sandbox', () => {
  const sandbox = {
    name: 'sbx-life',
    get status() { return state.status; },
    createdAt: new Date('2026-01-02T02:00:00Z'),
    timeout: 300_000,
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

  it('adds only what it takes to reach now + ms', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(600_000);
    // deadline is now + 240s; target now + 600s -> add 360s
    expect(state.extendTimeout).toHaveBeenCalledWith(360_000);
  });

  it('skips the call when the deadline is already later', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(120_000);
    expect(state.extendTimeout).not.toHaveBeenCalled();
  });

  it('clamps to 24h from the session start', async () => {
    const sandbox = await provider.sandbox.create();
    await expect(sandbox.extendLifetime!(48 * 3_600_000)).rejects.toMatchObject({ code: 'exceeds' });
    await sandbox.extendLifetime!(24 * 3_600_000);
    // max deadline = start + 24h; current deadline = start + 5m
    expect(state.extendTimeout).toHaveBeenCalledWith(86_400_000 - 300_000);
  });

  it('does nothing without a running session (extending would resume a stopped sandbox)', async () => {
    const sandbox = await provider.sandbox.create();
    state.status = 'stopped';
    await sandbox.extendLifetime!(600_000);
    expect(state.extendTimeout).not.toHaveBeenCalled();
  });
});
