import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2b, e2bMetadata } from '../index';

const { setTimeout, create, run } = vi.hoisted(() => {
  const setTimeout = vi.fn(async (_ms: number) => {});
  const run = vi.fn();
  return { setTimeout, run, create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1', setTimeout, commands: { run } })) };
});
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

/** A background envd command that never exits on its own. */
function hangingHandle() {
  return { pid: 42, stdout: 'partial', stderr: '', wait: () => new Promise(() => {}), disconnect: vi.fn(async () => {}) };
}

describe('E2B lifetime (mock-only)', () => {
  afterEach(() => { setTimeout.mockClear(); create.mockClear(); run.mockReset(); });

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

  it('kills a command that outruns its timeout and returns 124', async () => {
    const handle = hangingHandle();
    run.mockImplementation(async (cmd: string) => (cmd.startsWith('p=') ? { exitCode: 0 } : handle));
    const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
    const result = await instance.runCommand('sleep 60', { timeout: 50 });
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toBe('partial');
    expect(run).toHaveBeenCalledWith(expect.stringContaining('kill -s KILL'), expect.anything());
    // envd's own 60s command default is disabled.
    expect(run.mock.calls[0][1]).toMatchObject({ timeoutMs: 0 });
  });

  it('does not kill a command that has no timeout', async () => {
    let finish!: (r: unknown) => void;
    const handle = { ...hangingHandle(), wait: () => new Promise((r) => { finish = r; }) };
    run.mockImplementation(async () => handle);
    const instance = await e2b({ apiKey: 'e2b_test' }).instances.create();
    const pending = instance.runCommand('sleep 1');
    await new Promise((r) => globalThis.setTimeout(r, 100));
    finish({ stdout: 'done', stderr: '', exitCode: 0 });
    expect((await pending).exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
