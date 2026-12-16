import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Freestyle's `ttlSeconds` counts from creation, so renewing a VM sets it to
// its age plus the time asked for, and a VM without a deadline is left alone.
const mocks = vi.hoisted(() => ({
  data: vi.fn(), update: vi.fn(), create: vi.fn(), exec: vi.fn(), pause: vi.fn(), start: vi.fn(),
}));

vi.mock('freestyle', () => ({
  FreestyleApiError: class FreestyleApiError extends Error {},
  Freestyle: class {
    vms = {
      create: mocks.create,
      ref: (id: string) => ({ id, data: mocks.data, update: mocks.update, exec: mocks.exec, pause: mocks.pause, start: mocks.start }),
    };
  },
}));

import { freestyle } from '../index';
import { freestyleMetadata } from '../metadata';

const now = new Date('2026-06-01T12:00:00.000Z');
const createdAt = new Date(now.getTime() - 3_600_000).toISOString();

async function extend(data: Record<string, unknown>, ms: number) {
  mocks.data.mockResolvedValue(data);
  const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
  await instance.extendLifetime!(ms);
}

describe('freestyle lifetime', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    mocks.update.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('declares unbounded (every deadline is optional) and extendable', () => {
    expect(freestyle({ apiKey: 'test-key' }).instances.lifetime).toEqual({ unbounded: true, extendable: true });
    expect(freestyleMetadata().sandbox.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it.each([
    [undefined, undefined],
    [90_500, 91],
    [72 * 3_600_000, 259_200],
  ])('maps timeout %s to ttlSeconds %s', async (timeout, ttl) => {
    vi.stubEnv('FREESTYLE_SNAPSHOT_ID', 'sh-1');
    mocks.create.mockResolvedValue({ vmId: 'vm-1', vm: { id: 'vm-1' } });
    await freestyle({ apiKey: 'test-key' }).instances.create(timeout === undefined ? {} : { timeout });
    const req = mocks.create.mock.calls[0][0];
    if (ttl === undefined) expect(req).not.toHaveProperty('ttlSeconds');
    else expect(req.ttlSeconds).toBe(ttl);
    // A requested lifetime turns off the network-idle pause, which would freeze a quiet job.
    expect(req.idleTimeoutSeconds).toBe(ttl === undefined ? 300 : -1);
    vi.unstubAllEnvs();
  });

  it('keeps a configured idle timeout even when a lifetime is requested', async () => {
    vi.stubEnv('FREESTYLE_SNAPSHOT_ID', 'sh-1');
    mocks.create.mockResolvedValue({ vmId: 'vm-1', vm: { id: 'vm-1' } });
    await freestyle({ apiKey: 'test-key', idleTimeoutSeconds: 600 }).instances.create({ timeout: 3_600_000 });
    expect(mocks.create.mock.calls[0][0].idleTimeoutSeconds).toBe(600);
    vi.unstubAllEnvs();
  });

  it('reports the ttl as getInfo().timeout, 0 without one', async () => {
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    mocks.data.mockResolvedValueOnce({ state: 'running', ttlSeconds: 7200, idleTimeoutSeconds: 300 });
    expect((await instance.getInfo()).timeout).toBe(7_200_000);
    mocks.data.mockResolvedValueOnce({ state: 'running', idleTimeoutSeconds: 300 });
    expect((await instance.getInfo()).timeout).toBe(0);
  });

  it('kills a command only at the caller timeout, else at Freestyle\'s 24 h exec maximum', async () => {
    mocks.exec.mockResolvedValue({ statusCode: 0, stdout: '', stderr: '' });
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    await instance.runCommand('true');
    expect(mocks.exec.mock.calls[0][0].timeoutMs).toBe(86_400_000);
    await instance.runCommand('true', { timeout: 5_000 });
    expect(mocks.exec.mock.calls[1][0].timeoutMs).toBe(5_000);
  });

  it('returns 124 when Freestyle kills the command at its timeout', async () => {
    mocks.exec.mockResolvedValue({ statusCode: null, stdout: 'partial', stderr: '' });
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    const result = await instance.runCommand('sleep 60', { timeout: 1_000 });
    expect(mocks.exec.mock.calls[0][0].timeoutMs).toBe(1_000);
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('runs a timeout over the 24 h exec cap through the shell tier', async () => {
    mocks.exec.mockRejectedValue(new Error('stop after launch'));
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    await expect(instance.runCommand('long-job', { timeout: 90_000_000 })).rejects.toThrow();
    const first = mocks.exec.mock.calls[0][0];
    // The shell tier launches a short background job, never one capped exec.
    expect(first.timeoutMs).toBeLessThanOrEqual(120_000);
    expect(first.command).not.toBe('long-job');
  });

  it('runs a long command through the shell tier on a legacy guest agent, not at its 5 min cap', async () => {
    const { FreestyleApiError } = await import('freestyle');
    mocks.exec
      .mockRejectedValueOnce(new (FreestyleApiError as unknown as new (m: string) => Error)('timeoutMs over 300000 needs a newer guest agent'))
      .mockRejectedValue(new Error('stop after launch'));
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    await expect(instance.runCommand('long-job')).rejects.toThrow();
    expect(mocks.exec.mock.calls[0][0].timeoutMs).toBe(86_400_000);
    expect(mocks.exec.mock.calls[1][0].timeoutMs).toBeLessThanOrEqual(120_000);
    expect(mocks.exec.mock.calls.some((c) => c[0].timeoutMs === 300_000)).toBe(false);
  });

  it('pauses natively and resumes with start', async () => {
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    await instance.pause!();
    await instance.resume!();
    expect(mocks.pause).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it('sets ttlSeconds to the age plus ms, rounded up to whole seconds', async () => {
    await extend({ createdAt, ttlSeconds: 7200 }, 1_800_500);
    expect(mocks.update).toHaveBeenCalledWith({ ttlSeconds: 5401 });
  });

  it('adds ms to the ttl when the creation time is unknown', async () => {
    await extend({ ttlSeconds: 7200 }, 600_000);
    expect(mocks.update).toHaveBeenCalledWith({ ttlSeconds: 7800 });
  });

  it('does nothing for a VM without a deadline', async () => {
    await extend({ createdAt }, 600_000);
    await extend({ createdAt, ttlSeconds: null }, 600_000);
    await extend({ createdAt, ttlSeconds: -1 }, 600_000);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
