import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { novita, novitaMetadata } from '../index';

const NOW = 1_000_000_000_000;
const { setTimeout, getInfo, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  // Five minutes left by default.
  const getInfo = vi.fn(async (): Promise<{ endAt?: Date }> => ({ endAt: new Date(1_000_000_000_000 + 300_000) }));
  return { setTimeout, getInfo, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout, getInfo })) };
});
vi.mock('novita-sandbox', async () => {
  const actual = await vi.importActual<typeof import('novita-sandbox')>('novita-sandbox');
  return { ...actual, Novita: vi.fn(() => ({ sandbox: { create: (...args: unknown[]) => create(...args) } })) };
});

describe('Novita lifetime (mock-only)', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); setTimeout.mockClear(); });

  it('declares the free tier maximum, with the paid tier in maxMsByPlan', () => {
    expect(novita({ apiKey: 'sk_test' }).instances.lifetime).toMatchObject({
      maxMs: 3_600_000, defaultMs: 300_000, maxMsByPlan: { free: 3_600_000, paid: 86_400_000 }, extendable: true,
    });
  });

  it('declares the stated tier\'s maximum, in the metadata too', () => {
    expect(novita({ apiKey: 'sk_test', lifetimePlan: 'paid' }).instances.lifetime).toEqual({ maxMs: 86_400_000, defaultMs: 300_000, extendable: true });
    expect(novitaMetadata({ lifetimePlan: 'paid' }).sandbox.lifetime).toEqual({ maxMs: 86_400_000, defaultMs: 300_000, extendable: true });
  });

  it('moves the current end time ms later, passing one past every plan through for Novita to judge', async () => {
    const instance = await novita({ apiKey: 'sk_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(900_000);
    await instance.extendLifetime!(2 * 86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(2 * 86_400_000 + 300_000);
  });

  it('adds ms to an end time further out than ms, never shortening it', async () => {
    const instance = await novita({ apiKey: 'sk_test' }).instances.create();
    getInfo.mockResolvedValueOnce({ endAt: new Date(NOW + 3_600_000) });
    await instance.extendLifetime!(60_000);
    expect(setTimeout).toHaveBeenLastCalledWith(3_660_000);
  });

  it('reports endAt as getExpiresAt, and extend sends what is left of it plus ms', async () => {
    const instance = await novita({ apiKey: 'sk_test' }).instances.create();
    const expires = await instance.getExpiresAt!();
    expect(expires!.getTime()).toBe(NOW + 300_000);
    await instance.extendLifetime!(60_000);
    expect(NOW + setTimeout.mock.lastCall![0]).toBe(expires!.getTime() + 60_000);
  });

  // Every sandbox has an endAt, so getExpiresAt is never null: one not reported is an error.
  it('refuses when the sandbox reports no end time', async () => {
    const instance = await novita({ apiKey: 'sk_test' }).instances.create();
    getInfo.mockResolvedValueOnce({});
    await expect(instance.getExpiresAt!()).rejects.toThrow(/endAt/);
    getInfo.mockResolvedValueOnce({});
    await expect(instance.extendLifetime!(60_000)).rejects.toThrow(/endAt/);
    expect(setTimeout).not.toHaveBeenCalled();
  });

  it('sends a config timeout past every plan unchanged', async () => {
    create.mockClear();
    await novita({ apiKey: 'sk_test', timeout: 2 * 86_400_000 }).instances.create();
    expect(create.mock.calls[0]).toContainEqual(expect.objectContaining({ timeoutMs: 2 * 86_400_000 }));
  });
});
