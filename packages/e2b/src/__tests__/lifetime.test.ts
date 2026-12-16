import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2b } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

describe('E2B lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); });

  it('declares the default and Pro-plan maximum lifetime', () => {
    expect(e2b({ apiKey: 'e2b_test' }).instances.lifetime).toEqual({ defaultMs: 300_000, maxMs: 86_400_000, extendable: true });
  });

  it('sets the timeout to ms from now, clamped to the maximum', async () => {
    const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
    await instance.extendLifetime!(2 * 86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(86_400_000);
  });
});
