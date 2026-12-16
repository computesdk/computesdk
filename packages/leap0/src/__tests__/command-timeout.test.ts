import { beforeEach, describe, expect, it, vi } from 'vitest';

type Execute = (params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const calls: Array<{ params: Record<string, unknown>; options?: Record<string, unknown> }> = [];
let execute: Execute;

vi.mock('leap0', () => {
  class Leap0Client {
    sandboxes = {
      create: async () => ({
        id: 'sb-1',
        templateId: 't',
        process: {
          execute: (params: Record<string, unknown>, options?: Record<string, unknown>) => {
            calls.push({ params, options });
            return execute(params, options);
          },
        },
      }),
    };
  }
  return { Leap0Client };
});

import { leap0 } from '../index';

describe('leap0 runCommand timeouts (mocked SDK)', () => {
  beforeEach(() => {
    calls.length = 0;
    execute = async () => ({ stdout: 'ok', stderr: '', exitCode: 0 });
  });

  const sandbox = () => leap0({ apiKey: 'k' }).sandbox.create();

  it('without a timeout sends no exec timeout and lifts the SDK 300 s request timeout to 8 h', async () => {
    const result = await (await sandbox()).runCommand('sleep 1000');
    expect(result.exitCode).toBe(0);
    expect(calls[0].params).toEqual({ command: 'sleep 1000' });
    expect(calls[0].options).toEqual({ timeout: 28_800 });
  });

  it('with a timeout kills the command in the box and sizes the request past it', async () => {
    await (await sandbox()).runCommand('sleep 1000', { timeout: 2_500 });
    expect(calls[0].params.command).toContain('timeout -s KILL 3 sh -c "sleep 1000"');
    expect(calls[0].params.timeout).toBe(8);
    expect(calls[0].options).toEqual({ timeout: 33 });
  });

  it('reports a command killed at its deadline as 124', async () => {
    execute = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { stdout: 'partial', stderr: '', exitCode: 137 };
    };
    const result = await (await sandbox()).runCommand('sleep 1000', { timeout: 50 });
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toBe('partial');
  });

  it('returns 124 instead of throwing when the request itself times out past the deadline', async () => {
    execute = async () => {
      await new Promise((r) => setTimeout(r, 60));
      throw Object.assign(new Error('Request timed out'), { name: 'Leap0TimeoutError' });
    };
    const result = await (await sandbox()).runCommand('sleep 1000', { timeout: 50 });
    expect(result.exitCode).toBe(124);
  });

  it('keeps a fast failure as a failure', async () => {
    execute = async () => ({ stdout: '', stderr: 'boom', exitCode: 1 });
    const result = await (await sandbox()).runCommand('false', { timeout: 60_000 });
    expect(result.exitCode).toBe(1);
  });
});
