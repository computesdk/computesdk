import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { buddy } from '../index.js';

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});

const { runCommand, writeFile } = vi.hoisted(() => ({
  runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 1 })),
  writeFile: vi.fn(async () => undefined),
}));

vi.mock('../commands.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands.js')>()),
  runCommand,
}));
vi.mock('../filesystem.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../filesystem.js')>()),
  writeFile,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const methods = (buddy({}).sandbox as any).methods;
const sandbox = { sandboxId: 'sb-1' };

describe('commands over Buddy\'s 16 KB exec limit', () => {
  beforeEach(() => {
    runCommand.mockClear();
    writeFile.mockClear();
  });

  it('runs a short command directly', async () => {
    await methods.runCommand(sandbox, 'echo hi', { cwd: '/app', timeout: 60_000 });
    expect(writeFile).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledWith(sandbox, 'echo hi', { cwd: '/app', timeout: 60_000 });
  });

  it('writes a long command to a script and runs it with the same cwd and env', async () => {
    const long = `echo ${'x'.repeat(20_000)}`;
    const options = { cwd: '/app', env: { A: '1' }, timeout: 60_000 };
    await methods.runCommand(sandbox, long, options);

    expect(writeFile).toHaveBeenCalledTimes(1);
    const [, path, content] = writeFile.mock.calls[0] as unknown as [unknown, string, string];
    expect(content).toBe(long);
    expect(runCommand).toHaveBeenCalledWith(sandbox, `bash ${path}; rc=$?; rm -f ${path}; exit $rc`, options);
  });

  it('counts cwd and env toward the limit', async () => {
    const command = `echo ${'x'.repeat(16_000)}`;
    await methods.runCommand(sandbox, command, { env: { BIG: 'y'.repeat(1_000) }, timeout: 60_000 });
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it('leaves non-shell runtimes alone', async () => {
    const long = 'x'.repeat(20_000);
    await methods.runCommand(sandbox, long, { runtime: 'NODE' });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('applies to streamed commands too', async () => {
    await methods.streamCommand(sandbox, `echo ${'x'.repeat(20_000)}`, { onStdout: () => {}, timeout: 60_000 });
    expect(writeFile).toHaveBeenCalledTimes(1);
  });
});

describe('commands longer than one Buddy run', () => {
  beforeEach(() => {
    runCommand.mockClear();
    vi.mocked(runCommandViaShell).mockClear();
  });

  it('runs a command with no timeout, or one over 90 minutes, as a shell job polled by untimed execs', async () => {
    await methods.runCommand(sandbox, 'make', { cwd: '/app' });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toEqual({ cwd: '/app', timeout: undefined });
    await methods.runCommand(sandbox, 'make', { timeout: 2 * 3_600_000 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toEqual({ timeout: 7_200_000 });
    expect(runCommand).not.toHaveBeenCalled();
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    await runner('poll', { timeout: 55_000 });
    expect(runCommand).toHaveBeenCalledWith(sandbox, 'poll', { timeout: undefined });
  });

  it('runs a timed command within 90 minutes directly, where the deadline kills it', async () => {
    await methods.runCommand(sandbox, 'make', { timeout: 60_000 });
    expect(runCommandViaShell).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledWith(sandbox, 'make', { timeout: 60_000 });
  });
});
