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

  it('declares no maximum lifetime', () => {
    expect(provider().instances.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it('declares an unknown command limit with the 30 s untimed default', () => {
    expect(provider().sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 30_000 });
  });

  it('moves an existing timeout ms later, in whole seconds from now', async () => {
    mocks.getTimeToExpiry.mockResolvedValue(120);
    const sandbox: any = await provider().instances.create({ timeout: 300_000 });
    await sandbox.extendLifetime(90_500);
    expect(mocks.setTimeout).toHaveBeenLastCalledWith(211);
    // Due in 10 hours, extended 1 second: not shortened to 1 second.
    mocks.getTimeToExpiry.mockResolvedValue(36_000);
    await sandbox.extendLifetime(1_000);
    expect(mocks.setTimeout).toHaveBeenLastCalledWith(36_001);
    // Already expired: counted from now.
    mocks.getTimeToExpiry.mockResolvedValue(-5);
    await sandbox.extendLifetime(1);
    expect(mocks.setTimeout).toHaveBeenLastCalledWith(1);
  });

  it('reports now + getTimeToExpiry as getExpiresAt, and extend sends it plus ms', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      mocks.getTimeToExpiry.mockResolvedValue(600);
      const sandbox: any = await provider().instances.create({ timeout: 600_000 });
      const end = await sandbox.getExpiresAt();
      expect(end).toEqual(new Date(now + 600_000));
      await sandbox.extendLifetime(30_000);
      expect(mocks.setTimeout.mock.calls.at(-1)[0] * 1000).toBe(end.getTime() + 30_000 - now);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a sandbox without a timeout alone', async () => {
    mocks.getTimeToExpiry.mockResolvedValue(null);
    const sandbox: any = await provider().instances.create({});
    await sandbox.extendLifetime(600_000);
    expect(mocks.setTimeout).not.toHaveBeenCalled();
    expect(await sandbox.getExpiresAt()).toBeNull();
  });
});
