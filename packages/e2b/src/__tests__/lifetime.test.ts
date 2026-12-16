import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2b, e2bMetadata } from '../index';

const { setTimeout, create } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  return { setTimeout, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

describe('E2B lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); create.mockClear(); });

  it('declares the default and Pro-plan maximum lifetime', () => {
    expect(e2b({ apiKey: 'e2b_test' }).instances.lifetime).toMatchObject({ defaultMs: 300_000, maxMs: 86_400_000, extendable: true });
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
    await instance.extendLifetime!(timeout);
    expect(setTimeout).toHaveBeenLastCalledWith(timeout);
  });

  it('maps timeout to timeoutMs: option, config default (clamped), adapter default, template path', async () => {
    await e2b({ apiKey: 'e2b_test' }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 300_000 }));
    await e2b({ apiKey: 'e2b_test', timeout: 3_600_000 }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 3_600_000 }));
    await e2b({ apiKey: 'e2b_test', timeout: 10 * 86_400_000 }).instances.create();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 86_400_000 }));
    await e2b({ apiKey: 'e2b_test', timeout: 60_000 }).instances.create({ timeout: 7_200_000 });
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 7_200_000 }));
    await e2b({ apiKey: 'e2b_test' }).instances.create({ templateId: 'tpl', timeout: 900_000 });
    expect(create).toHaveBeenLastCalledWith('tpl', expect.objectContaining({ timeoutMs: 900_000 }));
  });

  it('sets the timeout to ms from now', async () => {
    const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
    await instance.extendLifetime!(600_000);
    expect(setTimeout).toHaveBeenLastCalledWith(600_000);
    await instance.extendLifetime!(86_400_000);
    expect(setTimeout).toHaveBeenLastCalledWith(86_400_000);
    await expect(instance.extendLifetime!(86_400_001)).rejects.toMatchObject({ name: 'InstanceLifetimeError', code: 'exceeds' });
  });
});
