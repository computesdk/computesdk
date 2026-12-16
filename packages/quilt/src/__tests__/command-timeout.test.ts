import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { quilt } from '../index';

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});

describe('quilt runCommand timeouts', () => {
  const originalEnv = { ...process.env };
  let execBodies: Array<{ command: string[]; timeout_ms?: number }>;

  beforeEach(() => {
    process.env.QUILT_BASE_URL = 'https://quilt.example.test';
    process.env.QUILT_API_KEY = 'test-key';
    vi.mocked(runCommandViaShell).mockClear();
    execBodies = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (url.endsWith('/exec')) {
        execBodies.push(JSON.parse(String(init?.body)));
        return json({ stdout: 'inner\n', stderr: '', exit_code: 0, timed_out: false });
      }
      return json({ container_id: 'ctr_123', state: 'running', created_at: '2026-01-01T00:00:00Z' });
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  const userExecs = () => execBodies.filter((b) => !String(b.command[2]).includes('computesdk-egress'));

  it('runs an untimed command as a shell job, never one exec that minit kills at its 30 s default', async () => {
    const sandbox = await quilt({}).sandbox.getById('ctr_123');
    expect(await sandbox!.runCommand('long-build')).toMatchObject({ stdout: 'job', exitCode: 0 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[1]).toBe('long-build');
    expect(userExecs().some((b) => String(b.command[2]).includes('long-build'))).toBe(false);
    // The job's own execs are single timed execs.
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    await runner('echo inner', { timeout: 30_000 });
    expect(userExecs().at(-1)).toMatchObject({ command: ['/bin/sh', '-lc', 'echo inner'], timeout_ms: 30_000 });
  });

  it('runs a timeout over the 10-minute exec cap as a shell job', async () => {
    const sandbox = await quilt({}).sandbox.getById('ctr_123');
    await sandbox!.runCommand('long-build', { timeout: 3_600_000 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toMatchObject({ timeout: 3_600_000 });
  });

  it('gives filesystem helpers one timed exec each', async () => {
    const sandbox = await quilt({}).sandbox.getById('ctr_123');
    await sandbox!.filesystem.exists('/tmp/x');
    expect(runCommandViaShell).not.toHaveBeenCalled();
    expect(userExecs().at(-1)).toMatchObject({ timeout_ms: 600_000 });
  });
});
