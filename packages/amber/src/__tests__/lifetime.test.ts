import { afterEach, describe, expect, it, vi } from 'vitest';

import { AmberClient, AmberSandbox, amber, amberProviderTestHooks, type AmberCreateOptions } from '../index.js';
import { amberMetadata } from '../metadata.js';

const BOX_A = 'box_aaaaaaaaaaaaaaaa';
const SNAP_A = 'box_bbbbbbbbbbbbbbbb';
const { amberCreateOptions } = amberProviderTestHooks;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('amber lifetime', () => {
  it('declares an unbounded lifetime whose default follows ttlSeconds', () => {
    expect(amber({ apiKey: 'k' }).sandbox.lifetime).toEqual({ unbounded: true, defaultMs: 3_600_000, extendable: true });
    expect(amber({ apiKey: 'k', ttlSeconds: 600 }).sandbox.lifetime).toEqual({ unbounded: true, defaultMs: 600_000, extendable: true });
    expect(amber({ apiKey: 'k', ttlSeconds: null }).sandbox.lifetime).toEqual({ unbounded: true, extendable: true });
    expect(amberMetadata({ ttlSeconds: null }).sandbox.lifetime).toEqual({ unbounded: true, extendable: true });
    expect(amber({ apiKey: 'k' }).sandbox.pause).toEqual({ memory: true });
  });

  it('maps timeout to the lease: default, rounding up, 7-day limit, no lease beyond', () => {
    expect(amberCreateOptions({ apiKey: 'k' }, {}).ttlSeconds).toBe(3_600);
    expect(amberCreateOptions({ apiKey: 'k', ttlSeconds: 90 }, {}).ttlSeconds).toBe(90);
    expect(amberCreateOptions({ apiKey: 'k', ttlSeconds: null }, {}).ttlSeconds).toBeNull();
    expect(amberCreateOptions({ apiKey: 'k' }, { timeout: 1_500 }).ttlSeconds).toBe(2);
    expect(amberCreateOptions({ apiKey: 'k', ttlSeconds: null }, { timeout: 60_000 }).ttlSeconds).toBe(60);
    expect(amberCreateOptions({ apiKey: 'k' }, { timeout: 604_800_000 }).ttlSeconds).toBe(604_800);
    expect(amberCreateOptions({ apiKey: 'k' }, { timeout: 604_800_001 }).ttlSeconds).toBeNull();
    // A config timeout is the request timeout, never a lease.
    expect(amberCreateOptions({ apiKey: 'k', timeout: 5_000 }, {}).ttlSeconds).toBe(3_600);
  });

  it('sends the timeout as the lease on create and on a snapshot restore', async () => {
    const create = vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: BOX_A });
    });
    const fork = vi.spyOn(AmberClient.prototype, 'fork').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: BOX_A });
    });
    const provider = amber({ apiKey: 'test-lifetime' });
    await provider.sandbox.create({ timeout: 90_500 });
    expect((create.mock.calls[0][0] as AmberCreateOptions).ttlSeconds).toBe(91);
    await provider.sandbox.create({ snapshotId: SNAP_A, timeout: 120_000 });
    expect(fork.mock.calls[0][1]).toMatchObject({ ttlSeconds: 120 });
    await provider.sandbox.create({ snapshotId: SNAP_A });
    expect(fork.mock.calls[1][1]).toMatchObject({ ttlSeconds: 3_600 });
  });

  it('extends the lease from now, and drops it beyond the longest lease', async () => {
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: BOX_A });
    });
    const extend = vi.spyOn(AmberSandbox.prototype, 'extendLease').mockResolvedValue(undefined);
    const instance = await amber({ apiKey: 'test-lifetime' }).sandbox.create();
    await instance.extendLifetime!(1_001);
    await instance.extendLifetime!(8 * 86_400_000);
    expect(extend.mock.calls).toEqual([[2], [null]]);
  });

  it('pauses and resumes natively', async () => {
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: BOX_A });
    });
    const pause = vi.spyOn(AmberSandbox.prototype, 'pause').mockResolvedValue({ id: BOX_A, state: 'suspended' } as never);
    const resume = vi.spyOn(AmberSandbox.prototype, 'resume').mockResolvedValue({ id: BOX_A, state: 'running' } as never);
    const instance = await amber({ apiKey: 'test-lifetime' }).sandbox.create();
    await instance.pause!();
    await instance.resume!();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('passes the command timeout to the host, none when unset, and reports a lost stream past it as 124', async () => {
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: BOX_A });
    });
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, durationMs: 1 });
    const instance = await amber({ apiKey: 'test-lifetime' }).sandbox.create();
    await instance.runCommand('true');
    expect(exec.mock.calls[0][1]?.timeoutMs).toBeUndefined();
    await instance.runCommand('true', { timeout: 5_000 });
    expect(exec.mock.calls[1][1]?.timeoutMs).toBe(5_000);

    exec.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 124, durationMs: 5_000 });
    expect((await instance.runCommand('sleep 60', { timeout: 5_000 })).exitCode).toBe(124);

    exec.mockRejectedValueOnce(new Error('Amber frame stream timed out'));
    expect((await instance.runCommand('sleep 60', { timeout: 5_000 })).exitCode).toBe(124);

    exec.mockRejectedValueOnce(new Error('Amber frame stream timed out'));
    await expect(instance.runCommand('sleep 60')).rejects.toThrow(/timed out/);
  });

  it('reports the lease as getInfo().timeout, 0 with none', async () => {
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: BOX_A });
    });
    const refresh = vi.spyOn(AmberSandbox.prototype, 'refresh').mockResolvedValueOnce({
      id: BOX_A, state: 'running', created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-01T01:00:00Z',
    } as never).mockResolvedValueOnce({ id: BOX_A, state: 'running', created_at: '2026-01-01T00:00:00Z', expires_at: null } as never);
    const instance = await amber({ apiKey: 'test-lifetime' }).sandbox.create();
    expect((await instance.getInfo()).timeout).toBe(3_600_000);
    expect((await instance.getInfo()).timeout).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
