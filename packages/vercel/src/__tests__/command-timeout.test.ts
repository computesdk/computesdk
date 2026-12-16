import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vercel } from '../index';

const state = vi.hoisted(() => ({ calls: [] as any[], run: null as any }));

vi.mock('@vercel/sandbox', () => {
  const sandbox = {
    name: 'sbx-cmd',
    status: 'running',
    createdAt: new Date(),
    timeout: 300_000,
    runCommand: (params: any) => {
      state.calls.push(params);
      return state.run(params);
    },
  };
  return {
    Sandbox: { create: vi.fn().mockResolvedValue(sandbox), get: vi.fn().mockResolvedValue(sandbox) },
    Snapshot: { get: vi.fn() },
    Drive: {},
  };
});

describe('vercel runCommand timeout', () => {
  const provider = vercel({ token: 't', teamId: 'team', projectId: 'proj' });

  beforeEach(() => {
    state.calls = [];
  });

  it('runs an untimed command bare: no watchdog, no abort signal', async () => {
    state.run = async () => ({ exitCode: 0 });
    const sandbox = await provider.sandbox.create();
    await expect(sandbox.runCommand('sleep 3600')).resolves.toMatchObject({ exitCode: 0 });
    expect(state.calls[0]).toMatchObject({ cmd: 'sh', args: ['-c', 'sleep 3600'] });
    expect(state.calls[0].signal).toBeUndefined();
    expect(state.calls[0].timeoutMs).toBeUndefined();
  });

  it('kills a timed command in the box and reports the kill as 124', async () => {
    state.run = async () => {
      await new Promise((r) => setTimeout(r, 120));
      return { exitCode: 137 };
    };
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('sleep 99', { timeout: 100 });
    expect(result.exitCode).toBe(124);
    // The watchdog wrapper gets the deadline in seconds and the command.
    expect(state.calls[0].args.slice(-2)).toEqual(['0.1', 'sleep 99']);
  });

  it('keeps a 137 that came before the deadline', async () => {
    state.run = async () => ({ exitCode: 137 });
    const sandbox = await provider.sandbox.create();
    expect((await sandbox.runCommand('kill -9 $$', { timeout: 60_000 })).exitCode).toBe(137);
  });
});
