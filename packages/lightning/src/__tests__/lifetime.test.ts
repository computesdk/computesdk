/**
 * Lifetime: Lightning's extendTimeout ADDS to the sandbox's timeout, which
 * counts from creation, so extendLifetime adds only what reaches now + ms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOW = new Date('2026-07-08T01:00:00.000Z').getTime();
const h = vi.hoisted(() => ({
  createdAt: undefined as Date | undefined,
  timeout: 0,
  extendTimeout: null as any,
  refresh: null as any,
}));

vi.mock('@lightningai/sdk', () => {
  const makeNative = () => ({
    sandboxId: 'sb-1',
    name: 'life',
    status: 'running',
    ports: [] as string[],
    portUrls: {} as Record<string, string>,
    instanceType: 'cpu-1',
    runtime: 'node24',
    get timeout() { return h.timeout; },
    get createdAt() { return h.createdAt; },
    refresh: () => h.refresh(),
    extendTimeout: (ms: number) => h.extendTimeout(ms),
  });
  class Sandbox {
    static configure(): void {}
    static async create() { return makeNative(); }
    static async get() { return makeNative(); }
  }
  return { Sandbox };
});

import { lightning } from '../index';

describe('lightning lifetime', () => {
  const provider = lightning({ apiKey: 'k' });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    h.createdAt = new Date(NOW - 600_000); // created 10 min ago
    h.timeout = 900_000; // ends 5 min from now
    h.extendTimeout = vi.fn().mockResolvedValue(undefined);
    h.refresh = vi.fn().mockResolvedValue(undefined);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('is extendable; default and max are not declared', () => {
    expect(provider.instances.lifetime).toEqual({ extendable: true });
  });

  it('re-reads the sandbox and adds only what reaches now + ms', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(1_200_000);
    expect(h.refresh).toHaveBeenCalled();
    expect(h.extendTimeout).toHaveBeenCalledWith(900_000); // 20 min wanted, 5 min left
  });

  it('rounds fractional milliseconds up', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(300_000.4);
    expect(h.extendTimeout).toHaveBeenCalledWith(1);
  });

  it('skips the call when the deadline is already later', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(60_000);
    expect(h.extendTimeout).not.toHaveBeenCalled();
  });

  it('leaves a sandbox with no timeout alone, so extending never gives it a limit', async () => {
    const sandbox = await provider.sandbox.create();
    h.timeout = 0;
    await sandbox.extendLifetime!(60_000);
    expect(h.extendTimeout).not.toHaveBeenCalled();
  });

  it('adds the full ms when the deadline is unknown', async () => {
    const sandbox = await provider.sandbox.create();
    h.createdAt = undefined;
    await sandbox.extendLifetime!(60_000);
    expect(h.extendTimeout).toHaveBeenCalledWith(60_000);
  });
});
