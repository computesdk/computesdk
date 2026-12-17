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

  it('declares unbounded (ttlSeconds is optional, omitted means no deadline) and extendable', () => {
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
    // The idle timer is left alone: idle pause is not a lifetime cap.
    expect(req.idleTimeoutSeconds).toBe(300);
    vi.unstubAllEnvs();
  });

  it('reports the ttl as getInfo().timeout, 0 without one', async () => {
    const instance = await freestyle({ apiKey: 'test-key' }).instances.create({ sandboxId: 'vm-1' } as never);
    mocks.data.mockResolvedValueOnce({ state: 'running', ttlSeconds: 7200, idleTimeoutSeconds: 300 });
    expect((await instance.getInfo()).timeout).toBe(7_200_000);
    mocks.data.mockResolvedValueOnce({ state: 'running', idleTimeoutSeconds: 300 });
    expect((await instance.getInfo()).timeout).toBe(0);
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
