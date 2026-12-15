import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Freestyle's `ttlSeconds` counts from creation, so renewing a VM sets it to
// its age plus the time asked for, and a VM without a deadline is left alone.
const mocks = vi.hoisted(() => ({ data: vi.fn(), update: vi.fn() }));

vi.mock('freestyle', () => ({
  FreestyleApiError: class extends Error {},
  Freestyle: class {
    vms = { ref: (id: string) => ({ id, data: mocks.data, update: mocks.update }) };
  },
}));

import { freestyle } from '../index';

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

  it('declares no default or limit (the idle pause is not a lifetime) and is extendable', () => {
    expect(freestyle({ apiKey: 'test-key' }).instances.lifetime).toEqual({ extendable: true });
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
