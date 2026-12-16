import { beforeEach, describe, expect, it, vi } from 'vitest';

const execCalls: Array<{ command: string; timeoutMs: number }> = [];
let execImpl: (command: string, options: { timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
const lifecycle: string[] = [];

vi.mock('@tangle-network/sandbox', async (importOriginal) => {
  const original = await importOriginal<typeof import('@tangle-network/sandbox')>();
  const instance = {
    id: 'sb-1',
    status: 'running',
    waitFor: async () => {},
    createReceipt: () => ({ outcome: 'created' }),
    exec: async (command: string, options: { timeoutMs: number }) => {
      execCalls.push({ command, timeoutMs: options.timeoutMs });
      return execImpl(command, options);
    },
    stop: async () => { lifecycle.push('stop'); },
    resume: async () => { lifecycle.push('resume'); },
  };
  return {
    ...original,
    Sandbox: class {
      async create() { return instance; }
    },
  };
});

import { tangle } from '../index';

describe('tangle lifetime and commands', () => {
  beforeEach(() => {
    execCalls.length = 0;
    lifecycle.length = 0;
    execImpl = async () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  });

  it('declares an unbounded lifetime with stop/resume pause that keeps files only', () => {
    const provider = tangle({ apiKey: 'k' });
    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(provider.sandbox.pause).toEqual({ memory: false });
  });

  it('pauses with stop() and resumes with resume()', async () => {
    const sandbox = await tangle({ apiKey: 'k' }).sandbox.create({});
    await sandbox.pause!();
    await sandbox.resume!();
    expect(lifecycle).toEqual(['stop', 'resume']);
  });

  it('runs a short timed command as one exec bounded by the timeout', async () => {
    const sandbox = await tangle({ apiKey: 'k' }).sandbox.create({});
    await expect(sandbox.runCommand('echo hi', { timeout: 1_500 })).resolves.toMatchObject({ exitCode: 0, stdout: 'ok' });
    expect(execCalls).toEqual([{ command: 'echo hi', timeoutMs: 1_500 }]);
  });

  it('reports a runtime kill at the timeout as exit code 124', async () => {
    execImpl = async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { exitCode: 137, stdout: '', stderr: '' };
    };
    const sandbox = await tangle({ apiKey: 'k' }).sandbox.create({});
    await expect(sandbox.runCommand('sleep 99', { timeout: 100 })).resolves.toMatchObject({ exitCode: 124 });
  });

  it('maps an SDK TimeoutError to exit code 124', async () => {
    execImpl = async () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    };
    const sandbox = await tangle({ apiKey: 'k' }).sandbox.create({});
    await expect(sandbox.runCommand('sleep 99', { timeout: 200 })).resolves.toMatchObject({ exitCode: 124 });
  });

  it('never runs an untimed or over-10-minute command as one capped exec', async () => {
    // The shell tier starts a job first; fail it so the test only sees the route taken.
    execImpl = async () => { throw new Error('shell tier start'); };
    const sandbox = await tangle({ apiKey: 'k' }).sandbox.create({});
    await expect(sandbox.runCommand('long-job')).rejects.toThrow();
    await expect(sandbox.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow();
    // Over 4 minutes: one blocking fetch would hit Node's 300 s headers timeout.
    await expect(sandbox.runCommand('long-job', { timeout: 300_000 })).rejects.toThrow();
    expect(execCalls.length).toBeGreaterThan(0);
    expect(execCalls.every((call) => call.command !== 'long-job')).toBe(true);
    expect(execCalls.every((call) => call.timeoutMs <= 240_000)).toBe(true);
  });
});
