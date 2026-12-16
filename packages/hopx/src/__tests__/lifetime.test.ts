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

  it('declares an unverified lifetime: the timeout has an unpublished per-plan limit', () => {
    expect(provider().instances.lifetime).toEqual({ unknown: true, extendable: true });
  });

  it('declares an unknown command limit with the 30 s untimed default', () => {
    expect(provider().sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 30_000 });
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
