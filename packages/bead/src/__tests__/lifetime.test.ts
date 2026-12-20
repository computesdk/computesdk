import { afterEach, describe, expect, it, vi } from 'vitest';
import { bead } from '../index';

const { setTimeout, getInfo, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  const getInfo = vi.fn(async () => ({ endAt: new Date(Date.now() + 300_000) }));
  return { setTimeout, getInfo, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout, getInfo })) };
});
vi.mock('@beadrun/sdk/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@beadrun/sdk/sandbox')>();
  class Sandbox extends actual.Sandbox {
    static forBeadDomain() { return this; }
    static create = create;
  }
  return { ...actual, Sandbox };
});

describe('bead lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); getInfo.mockClear(); });

  // The e2b SDK's 24-hour limit is E2B's plan limit, not bead's; bead documents no maximum.
  it('declares the default lifetime and no known maximum', () => {
    expect(bead({ apiKey: 'bead_test' }).instances.lifetime).toEqual({ unknown: true, defaultMs: 300_000, extendable: true });
  });

  it('passes the requested and configured lifetimes through unchanged, defaulting to 300 s', async () => {
    await bead({ apiKey: 'bead_test' }).instances.create({ timeout: 72 * 3_600_000 });
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ timeoutMs: 72 * 3_600_000 });
    await bead({ apiKey: 'bead_test' }).instances.create();
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ timeoutMs: 300_000 });
    await bead({ apiKey: 'bead_test', timeout: Number.MAX_SAFE_INTEGER }).instances.create();
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ timeoutMs: Number.MAX_SAFE_INTEGER });
    await bead({ apiKey: 'bead_test' }).instances.create({ snapshotId: 'snap-1', timeout: 7_200_000 });
    expect(create.mock.calls.at(-1)).toEqual(['snap-1', expect.objectContaining({ timeoutMs: 7_200_000 })]);
  });

  it('moves the current endAt ms later, sent as time from now', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const instance = await bead({ apiKey: 'bead_test' }).instances.create();
      getInfo.mockResolvedValueOnce({ endAt: new Date(now + 300_000) });
      await instance.extendLifetime!(600_000);
      expect(setTimeout).toHaveBeenLastCalledWith(900_000);
      // Due in 3 hours, extended 1 minute: not shortened to 1 minute.
      getInfo.mockResolvedValueOnce({ endAt: new Date(now + 3 * 3_600_000) });
      await instance.extendLifetime!(60_000);
      expect(setTimeout).toHaveBeenLastCalledWith(3 * 3_600_000 + 60_000);
      // An end already passed counts from now.
      getInfo.mockResolvedValueOnce({ endAt: new Date(now - 5_000) });
      await instance.extendLifetime!(60_000);
      expect(setTimeout).toHaveBeenLastCalledWith(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports endAt as getExpiresAt, and extend sends it plus ms from now', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const instance = await bead({ apiKey: 'bead_test' }).instances.create();
      getInfo.mockResolvedValue({ endAt: new Date(now + 300_000) });
      const end = await instance.getExpiresAt!();
      expect(end).toEqual(new Date(now + 300_000));
      await instance.extendLifetime!(60_000);
      expect(setTimeout).toHaveBeenLastCalledWith(end!.getTime() + 60_000 - now);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to guess when the sandbox reports no readable endAt', async () => {
    const instance = await bead({ apiKey: 'bead_test' }).instances.create();
    getInfo.mockResolvedValue({ endAt: new Date(Number.NaN) });
    await expect(instance.getExpiresAt!()).rejects.toThrow(/no readable end/);
    await expect(instance.extendLifetime!(600_000)).rejects.toThrow(/no readable end/);
    expect(setTimeout).not.toHaveBeenCalled();
  });
});
