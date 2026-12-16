import { afterEach, describe, expect, it, vi } from 'vitest';
import { bead } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

describe('bead lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); });

  // The e2b SDK's 24-hour limit is E2B's plan limit, not bead's: the cap is the int32 seconds field.
  it('declares the default lifetime and the int32-seconds maximum', () => {
    expect(bead({ apiKey: 'bead_test' }).instances.lifetime).toEqual({ maxMs: 2_147_483_647_000, defaultMs: 300_000, extendable: true });
  });

  it('passes the requested lifetime through, defaults to 300 s and clamps the configured one', async () => {
    await bead({ apiKey: 'bead_test' }).instances.create({ timeout: 72 * 3_600_000 });
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ timeoutMs: 72 * 3_600_000 });
    await bead({ apiKey: 'bead_test' }).instances.create();
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ timeoutMs: 300_000 });
    await bead({ apiKey: 'bead_test', timeout: Number.MAX_SAFE_INTEGER }).instances.create();
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ timeoutMs: 2_147_483_647_000 });
    await bead({ apiKey: 'bead_test' }).instances.create({ snapshotId: 'snap-1', timeout: 7_200_000 });
    expect(create.mock.calls.at(-1)).toEqual(['snap-1', expect.objectContaining({ timeoutMs: 7_200_000 })]);
  });

  it('sets the timeout to ms from now', async () => {
    const instance = await bead({ apiKey: 'bead_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
    await instance.extendLifetime!(2 * 86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(2 * 86_400_000);
  });
});
