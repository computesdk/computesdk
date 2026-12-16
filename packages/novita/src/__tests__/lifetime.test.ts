import { afterEach, describe, expect, it, vi } from 'vitest';
import { novita } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
});
vi.mock('novita-sandbox', async () => {
  const actual = await vi.importActual<typeof import('novita-sandbox')>('novita-sandbox');
  return { ...actual, Novita: vi.fn(() => ({ sandbox: { create: (...args: unknown[]) => create(...args) } })) };
});

describe('Novita lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); });

  it('declares the free tier maximum, with the paid tier in maxMsByPlan', () => {
    expect(novita({ apiKey: 'sk_test' }).instances.lifetime).toMatchObject({
      maxMs: 3_600_000, defaultMs: 300_000, maxMsByPlan: { free: 3_600_000, paid: 86_400_000 }, extendable: true,
    });
  });

  it('sets the timeout to ms from now', async () => {
    const instance = await novita({ apiKey: 'sk_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
    await expect(instance.extendLifetime!(2 * 86_400_000)).rejects.toMatchObject({ code: 'exceeds' });
    expect(setTimeout).toHaveBeenCalledOnce();
  });
});
