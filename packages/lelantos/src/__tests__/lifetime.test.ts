import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lelantos } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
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

  it('sets the timeout to ms from now', async () => {
    const instance = await lelantos({ apiKey: 'lel_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
    await instance.extendLifetime!(2 * 86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(2 * 86_400_000);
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
