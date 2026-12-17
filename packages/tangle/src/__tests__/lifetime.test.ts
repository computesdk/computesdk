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

describe('tangle lifetime and pause', () => {
  beforeEach(() => {
    execCalls.length = 0;
    lifecycle.length = 0;
    execImpl = async () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  });

  it('declares an unknown lifetime with stop/resume pause that keeps files only', () => {
    const provider = tangle({ apiKey: 'k' });
    expect(provider.sandbox.lifetime).toEqual({ unknown: true, extendable: false });
    expect(provider.sandbox.pause).toEqual({ memory: false });
  });

  it('pauses with stop() and resumes with resume()', async () => {
    const sandbox = await tangle({ apiKey: 'k' }).sandbox.create({});
    await sandbox.pause!();
    await sandbox.resume!();
    expect(lifecycle).toEqual(['stop', 'resume']);
  });

});
