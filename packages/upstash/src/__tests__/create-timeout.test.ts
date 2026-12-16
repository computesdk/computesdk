import { beforeEach, describe, expect, it, vi } from 'vitest';

// The SDK's `timeout` is its HTTP request deadline (600000 ms unless set), not a
// box lifetime. A create `timeout` must never become it: a short one would cut
// off every later request, a long one would let a hung request hang that long.
// Only an ephemeral box has a lifetime, its `ttl` in seconds (at most 3 days).
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  restore: vi.fn(),
  ephemeralCreate: vi.fn(),
  ephemeralRestore: vi.fn(),
}));

vi.mock('@upstash/box', () => ({
  Box: class {
    static create = mocks.create;
    static fromSnapshot = mocks.restore;
  },
  EphemeralBox: class {
    static create = mocks.ephemeralCreate;
    static fromSnapshot = mocks.ephemeralRestore;
  },
}));

import { upstash } from '../index';

const lastConfig = (method: keyof typeof mocks) => {
  const args = mocks[method].mock.calls[0];
  return args[args.length - 1];
};

describe('create: timeout', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    for (const mock of Object.values(mocks)) mock.mockResolvedValue({ id: 'box-test' });
  });

  it.each([
    [{}, 'create'],
    [{ snapshotId: 'snap-test' }, 'restore'],
    [{ ephemeral: true }, 'ephemeralCreate'],
    [{ ephemeral: true, snapshotId: 'snap-test' }, 'ephemeralRestore'],
  ] as const)('does not send a create timeout as the request timeout (%j)', async (options, method) => {
    await upstash({ apiKey: 'test-key' }).sandbox.create({ ...options, timeout: 5_000 });
    expect(lastConfig(method).timeout).toBeUndefined();
  });

  it('still uses the configured request timeout', async () => {
    await upstash({ apiKey: 'test-key', timeout: 120_000 }).sandbox.create({ timeout: 5_000 });
    expect(lastConfig('create').timeout).toBe(120_000);
  });

  it.each([
    [{ ephemeral: true }, 'ephemeralCreate'],
    [{ ephemeral: true, snapshotId: 'snap-test' }, 'ephemeralRestore'],
  ] as const)('sends the create timeout as an ephemeral ttl in whole seconds, at most 3 days (%j)', async (options, method) => {
    const provider = upstash({ apiKey: 'test-key' });
    await provider.sandbox.create({ ...options, timeout: 90_500 });
    expect(lastConfig(method).ttl).toBe(91);
    mocks[method].mockClear();
    await provider.sandbox.create({ ...options, timeout: 10 * 86_400_000 });
    expect(lastConfig(method).ttl).toBe(259_200);
  });

  it('declares its lifetime unknown', () => {
    expect(upstash({ apiKey: 'test-key' }).sandbox.lifetime).toEqual({ unknown: true, extendable: false });
  });

  it('lets a native ttl win, and leaves ttl to Upstash without either', async () => {
    const provider = upstash({ apiKey: 'test-key' });
    await provider.sandbox.create({ ephemeral: true, timeout: 90_000, ttl: 600 } as never);
    expect(lastConfig('ephemeralCreate').ttl).toBe(600);
    mocks.ephemeralCreate.mockClear();
    await provider.sandbox.create({ ephemeral: true });
    expect(lastConfig('ephemeralCreate').ttl).toBeUndefined();
  });

  it('sends no ttl for a full box, which has none', async () => {
    await upstash({ apiKey: 'test-key' }).sandbox.create({ timeout: 90_000 });
    expect(lastConfig('create')).not.toHaveProperty('ttl');
  });
});
