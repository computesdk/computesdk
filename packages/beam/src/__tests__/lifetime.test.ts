/** Beam lifetime: declaration, create keep-warm, restore, extend, command timeout (mock-only). */
import beamClient, { beamOpts, Sandbox, type SandboxInstance } from '@beamcloud/beam-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beam } from '../index';

const credentials = { token: 'token', workspaceId: 'workspace' };

function mockBeam() {
  const updateTtl = vi.fn(async (_ttl: number) => {});
  const keepWarm: unknown[] = [];
  vi.spyOn(Sandbox.prototype, 'create').mockImplementation(async function (this: Sandbox) {
    keepWarm.push((this as unknown as { stub: { config: { keepWarmSeconds: unknown } } }).stub.config.keepWarmSeconds);
    return { containerId: 'sandbox-1', updateTtl } as unknown as SandboxInstance;
  });
  vi.spyOn(Sandbox, 'connect').mockResolvedValue({ containerId: 'sandbox-2', updateTtl } as unknown as SandboxInstance);
  vi.spyOn(Sandbox, 'createFromSnapshot').mockResolvedValue({ containerId: 'sandbox-3', updateTtl } as unknown as SandboxInstance);
  vi.spyOn(beamClient, 'request').mockRejectedValue(new Error('no network in tests'));
  return { updateTtl, keepWarm };
}

describe('Beam lifetime (mock-only)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('declares an unbounded lifetime with the five-minute keep-warm the adapter sends by default', () => {
    expect(beam({}).instances.lifetime).toEqual({ unbounded: true, defaultMs: 300_000, extendable: true });
  });

  it('sends the default keep-warm, rounding a create timeout up to whole seconds', async () => {
    const { keepWarm } = mockBeam();
    const provider = beam(credentials);
    const a = await provider.instances.create({});
    expect(keepWarm.at(-1)).toBe(300);
    expect((await a.getInfo()).timeout).toBe(300_000);
    await provider.instances.create({ name: 'b', timeout: 1_500 });
    expect(keepWarm.at(-1)).toBe(2);
    await provider.instances.create({ name: 'c', timeout: 72 * 3_600_000 });
    expect(keepWarm.at(-1)).toBe(72 * 3600);
  });

  it('uses config.timeout as the lifetime default, never as the HTTP timeout', async () => {
    const { keepWarm } = mockBeam();
    await beam({ ...credentials, timeout: 3_600_000 }).instances.create({ name: 'cfg' });
    expect(keepWarm.at(-1)).toBe(3600);
    expect(beamOpts.timeout).toBe(30_000);
    await beam({ ...credentials, timeout: 3_600_000, requestTimeout: 5_000 }).instances.create({ name: 'cfg2' });
    expect(beamOpts.timeout).toBe(5_000);
  });

  it('gives a snapshot restore its lifetime through updateTtl', async () => {
    const { updateTtl } = mockBeam();
    const provider = beam(credentials);
    await provider.instances.create({ snapshotId: 'snap' } as any);
    expect(updateTtl).toHaveBeenLastCalledWith(300);
    const restored = await provider.instances.create({ snapshotId: 'snap', timeout: 7_200_000 } as any);
    expect(updateTtl).toHaveBeenLastCalledWith(7200);
    expect((await restored.getInfo()).timeout).toBe(7_200_000);
  });

  it('renews the keep-warm from now in whole seconds', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.create({});
    await sandbox.extendLifetime!(1_500);
    expect(updateTtl).toHaveBeenLastCalledWith(2);
    await sandbox.extendLifetime!(3_600_000);
    expect(updateTtl).toHaveBeenLastCalledWith(3600);
  });

  it('renews a sandbox reached by getById', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.getById('sandbox-2');
    await sandbox!.extendLifetime!(60_000);
    expect(updateTtl).toHaveBeenCalledWith(60);
  });

  it('leaves a sandbox created to never time out without a deadline', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.create({ keepWarmSeconds: -1 } as any);
    await sandbox.extendLifetime!(60_000);
    expect(updateTtl).not.toHaveBeenCalled();
  });

  it('rejects a non-positive extension', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.create({});
    await expect(sandbox.extendLifetime!(0)).rejects.toThrow(/positive/);
    expect(updateTtl).not.toHaveBeenCalled();
  });
});

describe('Beam runCommand timeout (mock-only)', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  function mockExec(exitAfterMs: number | undefined) {
    const kill = vi.fn(async () => {});
    let killed = false;
    const proc = {
      exitCode: -1,
      wait: vi.fn(() => new Promise<number>((resolve) => {
        if (exitAfterMs !== undefined) setTimeout(() => { proc.exitCode = 0; resolve(0); }, exitAfterMs);
        const poll = setInterval(() => { if (killed) { clearInterval(poll); proc.exitCode = 137; resolve(137); } }, 5);
      })),
      kill: vi.fn(async () => { killed = true; await kill(); }),
      stdout: { read: vi.fn(async () => 'out') },
      stderr: { read: vi.fn(async () => '') },
    };
    const exec = vi.fn(async (_cmd: unknown, _opts?: unknown) => proc);
    vi.spyOn(Sandbox.prototype, 'create').mockResolvedValue({ containerId: 'sandbox-1', exec } as unknown as SandboxInstance);
    vi.spyOn(beamClient, 'request').mockRejectedValue(new Error('no network in tests'));
    return { exec, proc };
  }

  it('kills a command that outruns its timeout and returns 124', async () => {
    const { proc } = mockExec(undefined);
    const sandbox = await beam(credentials).instances.create({});
    const result = await sandbox.runCommand('sleep 60', { timeout: 50 });
    expect(result.exitCode).toBe(124);
    expect(proc.kill).toHaveBeenCalled();
  });

  it('never launches with wait:true and does not kill a command without a timeout', async () => {
    const { exec, proc } = mockExec(80);
    const sandbox = await beam(credentials).instances.create({});
    const result = await sandbox.runCommand('sleep 1');
    expect(result.exitCode).toBe(0);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(exec.mock.calls.at(-1)?.[1]).toEqual({ wait: false });
  });
});
