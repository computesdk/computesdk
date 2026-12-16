import { afterEach, describe, expect, it, vi } from 'vitest';

// CodeSandbox VMs have no fixed deadline, but idle hibernation freezes them, at
// most after 24 h; `timeout` becomes that hibernation timer.
const sdk = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ id: 'sbx-1', cluster: 'test', bootupType: 'FORK', isUpToDate: true })),
  hibernate: vi.fn(async (..._args: unknown[]) => undefined),
  resume: vi.fn(async (id: string) => ({ id, cluster: 'test', bootupType: 'RESUME', isUpToDate: true })),
}));
vi.mock('@codesandbox/sdk', () => ({
  CodeSandbox: class { sandboxes = sdk; },
}));

import { codesandbox } from '../index';
import { codesandboxMetadata } from '../metadata';

const provider = () => codesandbox({ apiKey: 'csb_test' });
const lastCreate = () => sdk.create.mock.calls.at(-1)![0] as Record<string, unknown>;

describe('codesandbox lifetime', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it('declares a 24-hour cap, not extendable, with memory-preserving pause', () => {
    expect(provider().instances.lifetime).toEqual({ maxMs: 86_400_000, extendable: false });
    expect(codesandboxMetadata().sandbox.lifetime).toEqual({ maxMs: 86_400_000, extendable: false });
    expect(codesandboxMetadata().sandbox.pause).toEqual({ memory: true });
  });

  it.each([
    [undefined, undefined],
    [60_500, 61],
    [86_400_000, 86_400],
  ])('maps timeout %s to hibernationTimeoutSeconds %s', async (timeout, seconds) => {
    await provider().instances.create(timeout === undefined ? {} : { timeout });
    expect(lastCreate()).not.toHaveProperty('timeout');
    if (seconds === undefined) expect(lastCreate()).not.toHaveProperty('hibernationTimeoutSeconds');
    else expect(lastCreate().hibernationTimeoutSeconds).toBe(seconds);
  });

  it('refuses a timeout past the 24-hour hibernation maximum', async () => {
    await expect(provider().instances.create({ timeout: 72 * 3_600_000 })).rejects.toMatchObject({ name: 'InstanceLifetimeError' });
  });

  it('clamps a config timeout to 24 hours', async () => {
    await codesandbox({ apiKey: 'csb_test', timeout: 72 * 3_600_000 }).instances.create();
    expect(lastCreate().hibernationTimeoutSeconds).toBe(86_400);
  });

  it('reports no configured lifetime in getInfo', async () => {
    const instance = await provider().instances.create({ timeout: 3_600_000 });
    expect((await instance.getInfo()).timeout).toBe(0);
  });

  it('pause hibernates and resume wakes the same sandbox id', async () => {
    const instance = await provider().instances.create();
    await instance.pause!();
    expect(sdk.hibernate).toHaveBeenCalledWith('sbx-1');
    await instance.resume!();
    expect(sdk.resume).toHaveBeenCalledWith('sbx-1');
  });
});
