import { afterEach, describe, expect, it, vi } from 'vitest';
import { bead } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  class Sandbox extends actual.Sandbox {
    static create = create;
  }
  return { ...actual, Sandbox };
});

describe('bead lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); });

  // The e2b SDK's 24-hour limit is E2B's plan limit, not bead's: no maximum is declared.
  it('declares the default lifetime and no maximum', () => {
    expect(bead({ apiKey: 'bead_test' }).instances.lifetime).toEqual({ defaultMs: 300_000, extendable: true });
  });

  it('sets the timeout to ms from now', async () => {
    const instance = await bead({ apiKey: 'bead_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
    await instance.extendLifetime!(2 * 86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(2 * 86_400_000);
  });
});
