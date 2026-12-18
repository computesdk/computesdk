import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lelantos } from '../index';

const { setTimeout, getInfo, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  const getInfo = vi.fn(async (): Promise<{ endAt?: Date }> => ({}));
  return { setTimeout, getInfo, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout, getInfo })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

describe('lelantos lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); });

  // The e2b SDK's 24-hour limit is E2B's plan limit, not lelantos's: no maximum is declared.
  it('declares the default lifetime and no maximum', () => {
    expect(lelantos({ apiKey: 'lel_test' }).instances.lifetime).toEqual({ unknown: true, defaultMs: 300_000, extendable: true });
  });

  it('moves the current end time ms later, a far one too', async () => {
    vi.useFakeTimers({ now: 1_000_000_000_000, toFake: ['Date'] });
    try {
      const instance = await lelantos({ apiKey: 'lel_test' }).instances.create();
      getInfo.mockResolvedValueOnce({ endAt: new Date(Date.now() + 300_000) });
      await instance.extendLifetime!(600_000);
      expect(setTimeout).toHaveBeenLastCalledWith(900_000);
      // An hour left, extended a minute: 61 minutes, not cut to one.
      getInfo.mockResolvedValueOnce({ endAt: new Date(Date.now() + 3_600_000) });
      await instance.extendLifetime!(60_000);
      expect(setTimeout).toHaveBeenLastCalledWith(3_660_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports endAt as getExpiresAt, and extend sends what is left of it plus ms', async () => {
    vi.useFakeTimers({ now: 1_000_000_000_000, toFake: ['Date'] });
    try {
      const instance = await lelantos({ apiKey: 'lel_test' }).instances.create();
      getInfo.mockResolvedValue({ endAt: new Date(Date.now() + 300_000) });
      const expires = await instance.getExpiresAt!();
      expect(expires!.getTime()).toBe(Date.now() + 300_000);
      await instance.extendLifetime!(60_000);
      expect(Date.now() + setTimeout.mock.lastCall![0]).toBe(expires!.getTime() + 60_000);
    } finally {
      getInfo.mockReset();
      getInfo.mockResolvedValue({});
      vi.useRealTimers();
    }
  });

  // Every sandbox has an endAt, so getExpiresAt is never null: one not reported is an error.
  it('refuses when the sandbox reports no end time', async () => {
    const instance = await lelantos({ apiKey: 'lel_test' }).instances.create();
    getInfo.mockResolvedValueOnce({});
    await expect(instance.getExpiresAt!()).rejects.toThrow(/endAt/);
    getInfo.mockResolvedValueOnce({});
    await expect(instance.extendLifetime!(600_000)).rejects.toThrow(/endAt/);
    expect(setTimeout).not.toHaveBeenCalled();
  });
});

describe('lelantos create timeout mapping (mock-only)', () => {
  beforeEach(() => { create.mockClear(); });

  it('sends the default, the configured and the requested lifetime as timeoutMs', async () => {
    await lelantos({ apiKey: 'lel_test' }).instances.create();
    await lelantos({ apiKey: 'lel_test', timeout: 900_000 }).instances.create();
    await lelantos({ apiKey: 'lel_test', timeout: 900_000 }).instances.create({ timeout: 72 * 3_600_000 });
    expect(create.mock.calls.map((c) => (c[0] as { timeoutMs: number }).timeoutMs)).toEqual([300_000, 900_000, 72 * 3_600_000]);
  });

  it('sends the lifetime on the template / snapshot path too', async () => {
    await lelantos({ apiKey: 'lel_test' }).instances.create({ snapshotId: 'snap-1', timeout: 600_000 });
    expect(create).toHaveBeenLastCalledWith('snap-1', expect.objectContaining({ timeoutMs: 600_000 }));
  });
});
