/**
 * Lifetime: Lightning's extendTimeout ADDS to the sandbox's timeout, so
 * extendLifetime sends ms as is: the deadline moves ms later.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOW = new Date('2026-07-08T01:00:00.000Z').getTime();
const h = vi.hoisted(() => ({
  createdAt: undefined as Date | undefined,
  timeout: 0,
  extendTimeout: null as any,
  refresh: null as any,
  createParams: null as any,
  persistent: true as boolean | undefined,
  stop: null as any,
  resume: null as any,
  runCommand: null as any,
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
    get persistent() { return h.persistent; },
    refresh: () => h.refresh(),
    extendTimeout: (ms: number) => h.extendTimeout(ms),
    stop: () => h.stop(),
    resume: () => h.resume(),
    runCommand: (opts: unknown) => h.runCommand(opts),
  });
  class Sandbox {
    static configure(): void {}
    static async create(params: unknown) { h.createParams = params; return makeNative(); }
    static async get() { return makeNative(); }
  }
  return { Sandbox };
});

import { lightning, lightningMetadata } from '../index';

describe('lightning lifetime', () => {
  const provider = lightning({ apiKey: 'k' });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    h.createdAt = new Date(NOW - 600_000); // created 10 min ago
    h.timeout = 900_000; // ends 5 min from now
    h.extendTimeout = vi.fn().mockResolvedValue(undefined);
    h.refresh = vi.fn().mockResolvedValue(undefined);
    h.persistent = true;
    h.stop = vi.fn().mockResolvedValue('snap-1');
    h.resume = vi.fn().mockResolvedValue(undefined);
    h.runCommand = vi.fn().mockResolvedValue({ output: 'hi', exitCode: 0 });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('is unbounded and extendable, with no default', () => {
    expect(provider.instances.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it('stays unbounded on spot capacity (interruption is not a timeout)', () => {
    expect(lightning({ apiKey: 'k', spot: true }).instances.lifetime).toEqual({ unbounded: true, extendable: true });
    expect(lightningMetadata({ spot: true }).sandbox.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it('sends no timeout when none is given, so the sandbox runs until deleted', async () => {
    await provider.sandbox.create();
    expect(h.createParams).not.toHaveProperty('timeout');
  });

  it('forwards a requested lifetime as the native timeout in ms, rounded up', async () => {
    await provider.sandbox.create({ timeout: 72 * 3_600_000 + 0.5 });
    expect(h.createParams.timeout).toBe(72 * 3_600_000 + 1);
  });

  it('uses config.timeout when the create passes none, on the snapshot path too', async () => {
    await lightning({ apiKey: 'k', timeout: 600_000 }).sandbox.create({ snapshotId: 'snap-9' });
    expect(h.createParams).toMatchObject({ timeout: 600_000, snapshotId: 'snap-9' });
  });

  it('re-reads the sandbox and adds ms to its deadline', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(1_200_000);
    expect(h.refresh).toHaveBeenCalled();
    expect(h.extendTimeout).toHaveBeenCalledWith(1_200_000);
  });

  it('adds ms even when the deadline is further out, rounded up', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(60_000.4);
    expect(h.extendTimeout).toHaveBeenCalledWith(60_001);
  });

  it('rounds a sub-second extension up to Lightning\'s 1000 ms minimum', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(500);
    expect(h.extendTimeout).toHaveBeenCalledWith(1_000);
  });

  it('reports createdAt + timeout as getExpiresAt, and extend adds ms to it', async () => {
    const sandbox = await provider.sandbox.create();
    const expires = await sandbox.getExpiresAt!();
    expect(expires!.getTime()).toBe(NOW + 300_000); // created 10 min ago with a 15 min timeout
    await sandbox.extendLifetime!(60_000);
    h.timeout += h.extendTimeout.mock.lastCall[0];
    expect((await sandbox.getExpiresAt!())!.getTime()).toBe(expires!.getTime() + 60_000);
  });

  it('reports null for a sandbox with no timeout', async () => {
    const sandbox = await provider.sandbox.create();
    h.timeout = 0;
    expect(await sandbox.getExpiresAt!()).toBeNull();
  });

  it('refuses when the creation time is missing, since the deadline is then unknown', async () => {
    const sandbox = await provider.sandbox.create();
    h.createdAt = undefined;
    await expect(sandbox.getExpiresAt!()).rejects.toThrow(/deadline is unknown/);
    await expect(sandbox.extendLifetime!(60_000)).rejects.toThrow(/deadline is unknown/);
    expect(h.extendTimeout).not.toHaveBeenCalled();
  });

  it('leaves a sandbox with no timeout alone, so extending never gives it a limit', async () => {
    const sandbox = await provider.sandbox.create();
    h.timeout = 0;
    await sandbox.extendLifetime!(60_000);
    expect(h.extendTimeout).not.toHaveBeenCalled();
  });

  it('pauses a persistent sandbox with stop() and resumes it', async () => {
    const sandbox = await provider.sandbox.create({ persistent: true } as never);
    await sandbox.pause!();
    expect(h.stop).toHaveBeenCalledTimes(1);
    await sandbox.resume!();
    expect(h.resume).toHaveBeenCalledTimes(1);
    expect(provider.instances.pause).toEqual({ memory: false, createOptions: { persistent: true } });
  });

  it('refuses to pause a non-persistent sandbox (stop would delete it)', async () => {
    const sandbox = await provider.sandbox.create();
    h.persistent = false;
    await expect(sandbox.pause!()).rejects.toThrow(/persistent/);
    expect(h.stop).not.toHaveBeenCalled();
  });

});
