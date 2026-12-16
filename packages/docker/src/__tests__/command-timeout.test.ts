import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Command timeouts: Docker exec has no deadline, so no timeout runs a plain exec
// (nothing kills it) and a timeout runs as a shell job whose in-box watchdog kills
// the command and reports 124.
const mocks = vi.hoisted(() => ({ exec: vi.fn(), viaShell: vi.fn() }));

vi.mock('@computesdk/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@computesdk/provider')>()),
  runCommandViaShell: mocks.viaShell,
}));

vi.mock('dockerode', () => ({
  default: class {
    modem = { demuxStream: (_s: unknown, out: PassThrough) => out.write('ok') };
    getContainer() {
      return { inspect: async () => ({ State: { Running: true }, Config: {} }), exec: mocks.exec };
    }
  },
}));

import { docker } from '../index';

function fakeExec() {
  return {
    start: async () => {
      const stream = new PassThrough();
      stream.resume();
      setTimeout(() => stream.end(), 5);
      return stream;
    },
    inspect: async () => ({ ExitCode: 0 }),
  };
}

describe('docker runCommand timeout', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.exec.mockImplementation(async () => fakeExec());
  });

  it('runs a plain exec with no deadline when no timeout is given', async () => {
    const sb = await docker({ image: { name: 'node:20-alpine' } }).sandbox.getById('c1');
    const result = await sb!.runCommand('sleep 1000');
    expect(result.exitCode).toBe(0);
    expect(mocks.viaShell).not.toHaveBeenCalled();
    expect(mocks.exec).toHaveBeenCalledWith(expect.objectContaining({ Cmd: ['/bin/sh', '-c', 'sleep 1000'] }));
  });

  it('runs a command with a timeout as a shell job, which returns 124 on timeout', async () => {
    mocks.viaShell.mockResolvedValue({ stdout: '', stderr: '', exitCode: 124, durationMs: 1000 });
    const sb = await docker({ image: { name: 'node:20-alpine' } }).sandbox.getById('c1');
    const result = await sb!.runCommand('sleep 1000', { timeout: 1000 });
    expect(result.exitCode).toBe(124);
    expect(mocks.viaShell).toHaveBeenCalledWith(expect.any(Function), 'sleep 1000', expect.objectContaining({ timeout: 1000 }));

    // The shell tier's own execs go straight to Docker exec.
    const run = mocks.viaShell.mock.calls[0][0];
    await expect(run('echo hi', { cwd: '/tmp' })).resolves.toMatchObject({ exitCode: 0 });
    expect(mocks.exec).toHaveBeenLastCalledWith(expect.objectContaining({ Cmd: ['/bin/sh', '-c', 'echo hi'], WorkingDir: '/tmp' }));
  });
});
