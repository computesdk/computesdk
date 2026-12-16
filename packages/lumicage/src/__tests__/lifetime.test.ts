import { afterEach, describe, expect, it, vi } from 'vitest';
import { lumicage } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

const optsOf = (call: unknown[]) => call[call.length - 1] as Record<string, unknown>;

describe('LumiCage lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); create.mockClear(); });

  // "Longest run": Base 1 h, Pro 24 h (https://lumicage.com/pricing.md).
  it('guarantees the 1 h Base limit, lists the 24 h Pro limit and the 5-minute default', () => {
    expect(lumicage({ apiKey: 'e2b_test' }).instances.lifetime).toEqual({
      maxMs: 3_600_000, defaultMs: 300_000, maxMsByPlan: { base: 3_600_000, pro: 86_400_000 }, extendable: true,
    });
  });

  it('sends the default as timeoutMs when no timeout is given', async () => {
    await lumicage({ apiKey: 'e2b_test' }).instances.create();
    expect(optsOf(create.mock.calls[0]).timeoutMs).toBe(300_000);
  });

  it('sends a requested timeout as timeoutMs, on the template/snapshot path too', async () => {
    await lumicage({ apiKey: 'e2b_test' }).instances.create({ timeout: 7_200_000, snapshotId: 'snap-1' });
    expect(create.mock.calls[0][0]).toBe('snap-1');
    expect(optsOf(create.mock.calls[0]).timeoutMs).toBe(7_200_000);
  });

  it('sends a config timeout past the 24 h maximum unchanged', async () => {
    await lumicage({ apiKey: 'e2b_test', timeout: 48 * 3_600_000 }).instances.create();
    expect(optsOf(create.mock.calls[0]).timeoutMs).toBe(48 * 3_600_000);
  });

  it('sets the timeout to ms from now', async () => {
    const instance = await lumicage({ apiKey: 'e2b_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
  });

  it('passes a create or extension past the 24 h maximum through to LumiCage', async () => {
    await lumicage({ apiKey: 'e2b_test' }).instances.create({ timeout: 25 * 3_600_000 });
    expect(optsOf(create.mock.calls.at(-1)!).timeoutMs).toBe(25 * 3_600_000);
    const instance = await lumicage({ apiKey: 'e2b_test' }).instances.create();
    await instance.extendLifetime!(2 * 86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(2 * 86_400_000);
  });
});
