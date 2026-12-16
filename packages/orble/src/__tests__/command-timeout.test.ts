import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { orble } from '../index';

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});

const box = { name: 'k7f2', hostname: 'k7f2.you.orble.tech', state: 'running', vcpus: 2, mem_mib: 4096, disk_gib: 64, created_at: '2026-11-20T12:00:00Z' };
const config = { apiKey: 'orble_test', baseUrl: 'https://orble.example' };

describe('orble runCommand timeouts', () => {
  let bodies: Array<Record<string, unknown>>;
  let execReply: Record<string, unknown>;

  beforeEach(() => {
    vi.stubEnv('ORBLE_USER', '');
    vi.mocked(runCommandViaShell).mockClear();
    bodies = [];
    execReply = { exit_code: 0, stdout: 'inner\n' };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/v1/boxes')) return new Response(JSON.stringify(box), { status: 200 });
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(execReply), { status: 200 });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('runs an untimed command as a shell job, not one exec that Orble stops at 600 s', async () => {
    const instance = await orble({ ...config, user: 'agent' }).instances.create({ size: 's' } as any);
    expect(await instance.runCommand('long-build')).toMatchObject({ stdout: 'job', exitCode: 0 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[1]).toBe('long-build');
    expect(bodies).toHaveLength(0);
    // The job's own execs are single timed execs, as the caller's user.
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    await runner('echo inner', { timeout: 30_000 });
    expect(bodies[0]).toEqual({ command: 'echo inner', timeout_s: 30 });
  });

  it('runs a timeout over 600 s as a shell job instead of capping it', async () => {
    const instance = await orble(config).instances.create({ size: 's' } as any);
    await instance.runCommand('long-build', { timeout: 3_600_000 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toMatchObject({ timeout: 3_600_000 });
    expect(bodies).toHaveLength(0);
  });

  it("returns Orble's timeout exit (124) for a timed exec", async () => {
    execReply = { exit_code: 124, stdout: '', stderr: '' };
    const instance = await orble(config).instances.create({ size: 's' } as any);
    const result = await instance.runCommand('sleep 99', { timeout: 5_000 });
    expect(result.exitCode).toBe(124);
    expect(bodies[0]).toMatchObject({ command: 'sleep 99', timeout_s: 5 });
    expect(runCommandViaShell).not.toHaveBeenCalled();
  });
});
