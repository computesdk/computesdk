import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { opencomputer } from '../index';

const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));

vi.mock('@opencomputer/sdk', () => ({
  Sandbox: { create: createMock, connect: vi.fn(), createFromCheckpoint: vi.fn() },
}));

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});

class ExecTimeoutError extends Error {
  constructor(readonly execId: string) {
    super(`exec.run timed out; command still running (execId=${execId})`);
    this.name = 'ExecTimeoutError';
  }
}

function makeNative() {
  return {
    sandboxId: 'sb_1',
    id: 'sb_1',
    status: 'running',
    exec: {
      run: vi.fn().mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0 }),
      background: vi.fn(),
      kill: vi.fn().mockResolvedValue(undefined),
    },
    commands: { run: vi.fn() },
  };
}

async function sandboxFor(native: ReturnType<typeof makeNative>) {
  createMock.mockResolvedValue(native);
  return opencomputer({ apiKey: 'osb_test' }).sandbox.create();
}

describe('OpenComputer runCommand timeouts', () => {
  beforeEach(() => {
    vi.mocked(runCommandViaShell).mockClear();
  });

  it('runs a command with no timeout as a shell job, never under the SDK 60 s default', async () => {
    const native = makeNative();
    const sandbox = await sandboxFor(native);
    expect(await sandbox.runCommand('long-build')).toMatchObject({ exitCode: 0, stdout: 'job' });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[1]).toBe('long-build');
    expect(native.exec.run).not.toHaveBeenCalled();
    // The job's own execs carry their timeout to the server.
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    await runner('echo inner', { timeout: 30_000 });
    expect(native.exec.run).toHaveBeenCalledWith('echo inner', expect.objectContaining({ timeout: 30 }));
  });

  it('kills the command and returns 124 when the client wait runs out', async () => {
    const native = makeNative();
    native.exec.run.mockRejectedValue(new ExecTimeoutError('exec_9'));
    const sandbox = await sandboxFor(native);
    const result = await sandbox.runCommand('sleep 99', { timeout: 1_000 });
    expect(result.exitCode).toBe(124);
    expect(native.exec.kill).toHaveBeenCalledWith('exec_9', 9);
  });

  it('maps a server-side timeout kill to 124', async () => {
    const native = makeNative();
    native.exec.run.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { stdout: 'partial', stderr: '', exitCode: 137 };
    });
    const sandbox = await sandboxFor(native);
    const result = await sandbox.runCommand('sleep 99', { timeout: 10 });
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('keeps a real failure before the deadline', async () => {
    const native = makeNative();
    native.exec.run.mockResolvedValue({ stdout: '', stderr: 'boom', exitCode: 2 });
    const sandbox = await sandboxFor(native);
    expect((await sandbox.runCommand('false', { timeout: 60_000 })).exitCode).toBe(2);
  });
});
