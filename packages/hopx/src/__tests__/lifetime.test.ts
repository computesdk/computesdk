import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ create: vi.fn(), setTimeout: vi.fn(), getTimeToExpiry: vi.fn() }));

vi.mock('@hopx-ai/sdk', () => ({
  Sandbox: { create: mocks.create },
}));

import { hopx } from '../index';

const provider = () => hopx({ apiKey: 'test-key' });

describe('hopx lifetime', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({
      sandboxId: 'sb-1', setTimeout: mocks.setTimeout, getTimeToExpiry: mocks.getTimeToExpiry,
    });
  });

  it('declares no deadline of its own', () => {
    expect(provider().instances.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it('resets an existing timeout to the given time from now, in whole seconds', async () => {
    mocks.getTimeToExpiry.mockResolvedValue(120);
    const sandbox: any = await provider().instances.create({ timeout: 300_000 });
    await sandbox.extendLifetime(90_500);
    expect(mocks.setTimeout).toHaveBeenLastCalledWith(91);
    await sandbox.extendLifetime(1);
    expect(mocks.setTimeout).toHaveBeenLastCalledWith(1);
  });

  it('leaves a sandbox without a timeout alone', async () => {
    mocks.getTimeToExpiry.mockResolvedValue(null);
    const sandbox: any = await provider().instances.create({});
    await sandbox.extendLifetime(600_000);
    expect(mocks.setTimeout).not.toHaveBeenCalled();
  });
});

describe('hopx command timeouts', () => {
  const run = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ sandboxId: 'sb-1', commands: { run } });
  });

  it('runs an untimed command as a shell job, never one 30 s commands.run', async () => {
    // Not a shell-tier reply, so the job start fails; only the route matters here.
    run.mockResolvedValue({ stdout: 'ok', stderr: '', exit_code: 0 });
    const sandbox: any = await provider().instances.create({});
    await expect(sandbox.runCommand('long-job')).rejects.toThrow();
    expect(run).toHaveBeenCalled();
    for (const [cmd, opts] of run.mock.calls) {
      expect(cmd).not.toContain('long-job');
      expect(opts.timeout).toBeGreaterThan(0);
    }
  });

  it('passes a given timeout in seconds and reports the agent\'s 408 as exit code 124', async () => {
    run.mockRejectedValue(Object.assign(new Error('Command timeout'), { statusCode: 408, code: 'EXECUTION_TIMEOUT' }));
    const sandbox: any = await provider().instances.create({});
    await expect(sandbox.runCommand('sleep 99', { timeout: 1_500 })).resolves.toMatchObject({ exitCode: 124 });
    expect(run).toHaveBeenCalledWith('sleep 99', { timeout: 2 });
  });
});
