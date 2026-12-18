import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2b, e2bMetadata } from '../index';

const { setTimeout, getInfo, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  const getInfo = vi.fn(async () => ({ endAt: new Date(Date.now() + 300_000) }));
  return { setTimeout, getInfo, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout, getInfo })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

describe('E2B lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); getInfo.mockClear(); create.mockClear(); });

  it('guarantees the Hobby hour with both plans listed when the config names no plan', () => {
    const expected = { defaultMs: 300_000, maxMs: 3_600_000, maxMsByPlan: { hobby: 3_600_000, pro: 86_400_000 }, extendable: true };
    expect(e2b({ apiKey: 'e2b_test' }).instances.lifetime).toEqual(expected);
    expect(e2bMetadata().sandbox.lifetime).toEqual(expected);
  });

  it('declares only the stated plan or account limit, with no per-plan list', () => {
    expect(e2b({ apiKey: 'e2b_test', lifetimePlan: 'pro' }).instances.lifetime).toEqual({ defaultMs: 300_000, maxMs: 86_400_000, extendable: true });
    expect(e2b({ apiKey: 'e2b_test', lifetimePlan: 'hobby' }).instances.lifetime).toEqual({ defaultMs: 300_000, maxMs: 3_600_000, extendable: true });
    expect(e2bMetadata({ maxLifetimeMs: 7_200_000 }).sandbox.lifetime).toEqual({ defaultMs: 300_000, maxMs: 7_200_000, extendable: true });
  });

  it('uses the configured account limit for placement, create and extend', async () => {
    const hobby = e2b({ apiKey: 'e2b_test', lifetimePlan: 'hobby' });
    await expect(hobby.instances.create({ minLifetimeMs: 7_200_000 })).rejects.toMatchObject({ code: 'insufficient' });
    expect(create).not.toHaveBeenCalled();

    const timeout = 72 * 3_600_000;
    const config = { apiKey: 'e2b_test', maxLifetimeMs: timeout };
    const enterprise = e2b(config);
    expect(enterprise.instances.lifetime).toEqual(e2bMetadata(config).sandbox.lifetime);
    const instance = await enterprise.instances.create({ minLifetimeMs: timeout });
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: timeout }));
    getInfo.mockResolvedValueOnce({ endAt: new Date(0) });
    await instance.extendLifetime!(timeout);
    expect(setTimeout).toHaveBeenLastCalledWith(timeout);
  });

  it('maps timeout to timeoutMs as given: option, config default, adapter default, template path', async () => {
    await e2b({ apiKey: 'e2b_test' }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 300_000 }));
    await e2b({ apiKey: 'e2b_test', timeout: 3_600_000 }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 3_600_000 }));
    await e2b({ apiKey: 'e2b_test', timeout: 10 * 86_400_000 }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 10 * 86_400_000 }));
    await e2b({ apiKey: 'e2b_test', lifetimePlan: 'pro', timeout: 10 * 86_400_000 }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 10 * 86_400_000 }));
    await e2b({ apiKey: 'e2b_test' }).instances.create({ timeout: 10 * 86_400_000 });
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 10 * 86_400_000 }));
    await e2b({ apiKey: 'e2b_test', timeout: 60_000 }).instances.create({ timeout: 7_200_000 });
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 7_200_000 }));
    await e2b({ apiKey: 'e2b_test' }).instances.create({ templateId: 'tpl', timeout: 900_000 });
    expect(create).toHaveBeenLastCalledWith('tpl', expect.objectContaining({ timeoutMs: 900_000 }));
  });

  it('moves the current endAt ms later, sent as time from now', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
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
      const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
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
    const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
    getInfo.mockResolvedValue({ endAt: new Date(Number.NaN) });
    await expect(instance.getExpiresAt!()).rejects.toThrow(/no readable end/);
    await expect(instance.extendLifetime!(600_000)).rejects.toThrow(/no readable end/);
    expect(setTimeout).not.toHaveBeenCalled();
  });
});
