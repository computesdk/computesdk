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
    h.persistent = true;
    h.stop = vi.fn().mockResolvedValue('snap-1');
    h.resume = vi.fn().mockResolvedValue(undefined);
    h.runCommand = vi.fn().mockResolvedValue({ output: 'hi', exitCode: 0 });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('is unbounded and extendable, with no default', () => {
    expect(provider.instances.lifetime).toEqual({ unbounded: true, extendable: true });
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

  it('re-reads the sandbox and adds only what reaches now + ms', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(1_200_000);
    expect(h.refresh).toHaveBeenCalled();
    expect(h.extendTimeout).toHaveBeenCalledWith(900_000); // 20 min wanted, 5 min left
  });

  it('sends at least the 1000 ms Lightning accepts', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(300_000.4);
    expect(h.extendTimeout).toHaveBeenCalledWith(1000);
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

  it('runs a command without timeout as a shell job too (no plain exec the SDK read timeout could cut off)', async () => {
    const sandbox = await provider.sandbox.create();
    h.runCommand = vi.fn().mockRejectedValue(new Error('stop here'));
    await sandbox.runCommand('sleep 100').catch(() => undefined);
    expect(h.runCommand).toHaveBeenCalled();
    expect(h.runCommand.mock.calls[0][0].args[1]).not.toBe('sleep 100');
    expect(h.runCommand.mock.calls[0][0].args[1]).not.toMatch(/timeout|124/);
  });

  it('runs a background command as one plain exec', async () => {
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('echo hi', { background: true });
    expect(h.runCommand).toHaveBeenCalledTimes(1);
    expect(h.runCommand.mock.calls[0][0].args).toEqual(['-c', 'nohup echo hi > /dev/null 2>&1 &']);
    expect(result.exitCode).toBe(0);
  });

  it('runs a command with a timeout as a shell job that the box kills (not the raw command)', async () => {
    const sandbox = await provider.sandbox.create();
    h.runCommand = vi.fn().mockRejectedValue(new Error('stop here'));
    await sandbox.runCommand('sleep 100', { timeout: 1000 }).catch(() => undefined);
    expect(h.runCommand).toHaveBeenCalled();
    expect(h.runCommand.mock.calls[0][0].args[1]).not.toBe('sleep 100');
  });
});
