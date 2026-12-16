import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ create: vi.fn(), run: vi.fn() }));

vi.mock('maritime-sdk', async (original) => {
  const actual = await original<typeof import('maritime-sdk')>();
  class Maritime {
    sandboxes = { create: mocks.create };
  }
  return { ...actual, Maritime };
});

import { MaritimeSandboxError } from 'maritime-sdk';
import { maritime } from '../index';

function sandbox() {
  return {
    id: 'sb-1',
    run: mocks.run,
    refresh: vi.fn().mockResolvedValue({
      id: 'sb-1', state: 'running', createdAt: '2026-12-16T00:00:00Z', metadata: {},
      lifecycle: { timeLimitSeconds: 120, idleTimeoutSeconds: 300, onIdle: 'pause', endsAt: null, lastActivityAt: null },
    }),
  };
}

describe('maritime lifetime (mock-only)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockImplementation(async () => sandbox());
    mocks.run.mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0, signal: null });
  });

  it('declares an unbounded lifetime with no extend', () => {
    expect(maritime({ apiKey: 'mk_test' }).instances.lifetime).toEqual({ unbounded: true, extendable: false });
  });

  it.each([
    [1_000, 60],
    [60_000, 60],
    [90_500, 91],
    [86_400_000, 86_400],
  ])('maps create timeout %i ms to timeLimitSeconds %i', async (timeout, expected) => {
    await maritime({ apiKey: 'mk_test' }).instances.create({ timeout });
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ timeLimitSeconds: expected }));
  });

  it('sets no time limit by default or beyond 24 h', async () => {
    await maritime({ apiKey: 'mk_test' }).instances.create();
    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty('timeLimitSeconds');
    await maritime({ apiKey: 'mk_test' }).instances.create({ timeout: 2 * 86_400_000 });
    expect(mocks.create.mock.calls[1][0]).not.toHaveProperty('timeLimitSeconds');
    expect(mocks.create.mock.calls[1][0]).toHaveProperty('keepAwake', true);
  });

  it('uses config.timeout as the default and on snapshot restores', async () => {
    const provider = maritime({ apiKey: 'mk_test', timeout: 600_000 });
    await provider.instances.create({ snapshotId: 'snap-1' });
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ from: 'snap-1', timeLimitSeconds: 600 }));
    await provider.instances.create({ templateId: 'tpl', timeout: 120_000 });
    expect(mocks.create).toHaveBeenLastCalledWith(expect.objectContaining({ from: 'tpl', timeLimitSeconds: 120 }));
  });

  it('reports the time limit from getInfo', async () => {
    const instance = await maritime({ apiKey: 'mk_test' }).instances.create({ timeout: 120_000 });
    expect((await instance.getInfo()).timeout).toBe(120_000);
  });

  it('rounds command timeouts up', async () => {
    const instance = await maritime({ apiKey: 'mk_test' }).instances.create();
    await instance.runCommand('x', { timeout: 1500 });
    expect(mocks.run).toHaveBeenLastCalledWith('x', expect.objectContaining({ timeoutSeconds: 2 }));
  });

  it('runs a command without timeout as a shell job, not one run capped at 3,600 s', async () => {
    const instance = await maritime({ apiKey: 'mk_test' }).instances.create();
    mocks.run.mockRejectedValue(new Error('stop after start'));
    await expect(instance.runCommand('sleep 5000')).rejects.toThrow();
    const [script, params] = mocks.run.mock.calls[0];
    expect(script).not.toBe('sleep 5000');
    expect(params.timeoutSeconds).toBeLessThanOrEqual(3600);
  });

  it('returns 124 when a command runs out of time', async () => {
    const instance = await maritime({ apiKey: 'mk_test' }).instances.create();
    const error = Object.assign(Object.create(MaritimeSandboxError.prototype), {
      code: 'command_timeout', message: 'timed out', command: { stdout: 'partial', stderr: '' },
    });
    mocks.run.mockRejectedValueOnce(error);
    expect(await instance.runCommand('sleep 5', { timeout: 1000 })).toMatchObject({ stdout: 'partial', exitCode: 124 });
  });

  it('runs a command longer than one run allows as a shell job', async () => {
    const instance = await maritime({ apiKey: 'mk_test' }).instances.create();
    mocks.run.mockRejectedValue(new Error('stop after start'));
    await expect(instance.runCommand('sleep 5000', { timeout: 5_000_000 })).rejects.toThrow();
    const [script, params] = mocks.run.mock.calls[0];
    expect(script).not.toBe('sleep 5000');
    expect(params.timeoutSeconds).toBeLessThanOrEqual(3600);
  });
});
