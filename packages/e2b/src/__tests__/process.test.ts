import { describe, expect, it, vi } from 'vitest';
import type { Sandbox as E2BSandbox } from 'e2b';
import { runE2BCommand } from '../process';

/**
 * A stand-in for envd: the launched command exits with `exitCode` after
 * `runsForMs` (never, when null), having written `stdout`. Kill requests are
 * plain (non-background) runs and answer at once.
 */
function fakeSandbox({ exitCode, runsForMs, stdout }: { exitCode: number; runsForMs: number | null; stdout: string }) {
  const kills: string[] = [];
  const run = vi.fn(async (command: string, opts?: { background?: boolean }) => {
    if (!opts?.background) {
      kills.push(command);
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    let finish: (value: { stdout: string; stderr: string; exitCode: number }) => void = () => {};
    const exited = new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => { finish = resolve; });
    if (runsForMs !== null) setTimeout(() => finish({ stdout, stderr: '', exitCode }), runsForMs);
    return { pid: 4242, stdout, stderr: '', wait: () => exited, disconnect: async () => {} };
  });
  return { sandbox: { commands: { run, kill: vi.fn() } } as unknown as E2BSandbox, kills };
}

describe('E2B runCommand timeouts (mock-only)', () => {
  it('flags a command killed at its timeout, keeping the output it wrote', async () => {
    const { sandbox, kills } = fakeSandbox({ exitCode: 0, runsForMs: null, stdout: 'partial\n' });

    const result = await runE2BCommand(sandbox, 'sleep 60', { timeout: 20 });

    expect(result).toMatchObject({ exitCode: 124, timedOut: true, stdout: 'partial\n' });
    expect(kills).toHaveLength(1);
  });

  it('does not flag a command that exits 124 on its own', async () => {
    const { sandbox, kills } = fakeSandbox({ exitCode: 124, runsForMs: 5, stdout: '' });

    const result = await runE2BCommand(sandbox, 'exit 124', { timeout: 5_000 });

    expect(result.exitCode).toBe(124);
    expect(result.timedOut).toBeUndefined();
    expect(kills).toHaveLength(0);
  });
});
