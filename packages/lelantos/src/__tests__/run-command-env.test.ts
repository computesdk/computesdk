import { describe, it, expect, beforeEach, vi } from 'vitest';

// A spy standing in for the e2b sandbox's `commands.run`, so we can assert
// exactly what shell command the provider builds — without a real sandbox.
const { mockRun } = vi.hoisted(() => ({ mockRun: vi.fn() }));

vi.mock('e2b', () => {
  class CommandExitError extends Error {}
  class Sandbox {
    sandboxId = 'sbx_test';
    commands = { run: mockRun };
    static async create() { return new Sandbox(); }
    static async connect() { return new Sandbox(); }
    static list() { return { nextItems: async () => [] }; }
  }
  return { Sandbox, CommandExitError };
});

import { lelantos } from '../index';

describe('runCommand env handling', () => {
  beforeEach(() => {
    mockRun.mockReset();
    mockRun.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
  });

  const provider = lelantos({ apiKey: 'lel_test', domain: 'lelantos.ai' });

  it('rejects environment variable names that are not POSIX shell identifiers', async () => {
    const sandbox = await provider.sandbox.create();
    await expect(
      sandbox.runCommand('echo hi', { env: { 'FOO; rm -rf /': 'x' } })
    ).rejects.toThrow(/Invalid environment variable name/);
    // The injection must be caught BEFORE any command reaches the sandbox.
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('prefixes valid environment variables and escapes their values', async () => {
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('echo hi', { env: { TOKEN: 'a"b$c`d' } });
    expect(mockRun).toHaveBeenCalledTimes(1);
    const builtCommand = mockRun.mock.calls[0][0] as string;
    // Name interpolated raw (validated safe); value shell-escaped inside quotes.
    expect(builtCommand).toBe('TOKEN="a\\"b\\$c\\`d" echo hi');
  });
});

describe('runCommand timeout', () => {
  beforeEach(() => {
    mockRun.mockReset();
  });
  const provider = lelantos({ apiKey: 'lel_test', domain: 'lelantos.ai' });

  it('passes 0 (no SDK 60 s cut-off) and no kill wrapper when there is no timeout', async () => {
    mockRun.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('a');
    expect(mockRun.mock.calls[0]).toEqual(['a', { timeoutMs: 0 }]);
  });

  it('kills a command with a timeout in the box and keeps the stream open past it', async () => {
    mockRun.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('b', { timeout: 5_000 });
    expect(mockRun.mock.calls[0][0]).toContain('timeout -s KILL 5 /bin/bash -c "b"');
    expect(mockRun.mock.calls[0][1]).toEqual({ timeoutMs: 35_000 });
  });

  it('reports the in-box kill at the deadline (137) as 124', async () => {
    mockRun.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { stdout: 'partial', stderr: '', exitCode: 137 };
    });
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('sleep 99', { timeout: 50 });
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('reports a command killed at its timeout as 124 without retrying it', async () => {
    mockRun.mockRejectedValue(Object.assign(new Error('deadline_exceeded'), { name: 'TimeoutError' }));
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('sleep 99', { timeout: 1_000 });
    expect(result.exitCode).toBe(124);
    expect(mockRun).toHaveBeenCalledTimes(1);
  });
});
