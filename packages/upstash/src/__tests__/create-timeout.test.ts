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
  ] as const)('sends the create timeout as an ephemeral ttl in whole seconds, refusing over 3 days (%j)', async (options, method) => {
    const provider = upstash({ apiKey: 'test-key' });
    await provider.sandbox.create({ ...options, timeout: 90_500 });
    expect(lastConfig(method).ttl).toBe(91);
    mocks[method].mockClear();
    await provider.sandbox.create({ ...options, timeout: 259_200_000 });
    expect(lastConfig(method).ttl).toBe(259_200);
    mocks[method].mockClear();
    await expect(provider.sandbox.create({ ...options, timeout: 10 * 86_400_000 })).rejects.toThrow(/at most 259200 s/);
    expect(mocks[method]).not.toHaveBeenCalled();
  });

  it('declares an unbounded lifetime', () => {
    expect(upstash({ apiKey: 'test-key' }).sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
  });

  it.each([
    [{}, 'create'],
    [{ snapshotId: 'snap-test' }, 'restore'],
  ] as const)('turns keep-alive on only past the 6 h idle-pause window (%j)', async (options, method) => {
    const provider = upstash({ apiKey: 'test-key' });
    await provider.sandbox.create({ ...options, timeout: 6 * 3_600_000 });
    expect(lastConfig(method)).not.toHaveProperty('keepAlive');
    mocks[method].mockClear();
    await provider.sandbox.create({ ...options, timeout: 72 * 3_600_000 });
    expect(lastConfig(method).keepAlive).toBe(true);
    mocks[method].mockClear();
    await provider.sandbox.create({ ...options });
    expect(lastConfig(method)).not.toHaveProperty('keepAlive');
    mocks[method].mockClear();
    await provider.sandbox.create({ ...options, timeout: 72 * 3_600_000, keepAlive: false } as never);
    expect(lastConfig(method).keepAlive).toBe(false);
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

  it('pauses and resumes a full box natively (files kept, processes not)', async () => {
    const calls: string[] = [];
    mocks.create.mockResolvedValue({
      id: 'box-test',
      pause: async () => { calls.push('pause'); },
      resume: async () => { calls.push('resume'); },
    });
    const provider = upstash({ apiKey: 'test-key' });
    expect(provider.sandbox.pause).toEqual({ memory: false, createOptions: { ephemeral: false } });
    const sandbox = await provider.sandbox.create();
    await sandbox.pause!();
    await sandbox.resume!();
    expect(calls).toEqual(['pause', 'resume']);
  });

  it('never waits on a foreground command in one exec request (the SDK and fetch cut those off)', async () => {
    const commands: string[] = [];
    const box = {
      id: 'box-test',
      exec: {
        command: vi.fn(async (cmd: string) => {
          commands.push(cmd);
          return { stdout: 'ok', stderr: '', exitCode: 0 };
        }),
      },
    };
    mocks.create.mockResolvedValue(box);
    const sandbox = await upstash({ apiKey: 'test-key' }).sandbox.create();
    // The shell tier wraps the command in a job; its replies here are not a real job, so it fails —
    // what matters is that the raw command never runs as a bare exec, timed or not.
    await sandbox.runCommand('sleep 99').catch(() => undefined);
    await sandbox.runCommand('sleep 99', { timeout: 1_000 }).catch(() => undefined);
    expect(commands.length).toBeGreaterThan(1);
    expect(commands).not.toContain('sleep 99');
    commands.length = 0;
    // A background launch returns at once, so it stays one exec.
    await expect(sandbox.runCommand('sleep 99', { background: true })).resolves.toMatchObject({ exitCode: 0 });
    expect(commands).toEqual([`nohup sh -c 'sleep 99' > /dev/null 2>&1 &`]);
  });
});
