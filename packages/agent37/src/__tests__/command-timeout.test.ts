import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { agent37 } from '../index';

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});

const execute = promisify(execFile);
const instance = { id: 'timeout-test', status: 'running', template: 'agent37-base', type: 'default', region: 'us', resources: { cpu: 2, memory: 4, disk: 4 }, url: 'https://test.invalid', created: 0 };

describe('Agent37 runCommand timeouts (local shell, mocked transport)', () => {
  let commands: string[];
  let signals: (AbortSignal | undefined)[];
  let respond: ((command: string, signal?: AbortSignal) => Promise<Response>) | undefined;

  beforeEach(() => {
    vi.mocked(runCommandViaShell).mockClear();
    commands = [];
    signals = [];
    respond = undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith('/v1/instances')) return new Response(JSON.stringify(instance), { status: 201 });
      const { command } = JSON.parse(String(options.body)) as { command: string };
      commands.push(command);
      signals.push(options.signal ?? undefined);
      if (respond) return respond(command, options.signal ?? undefined);
      try {
        const { stdout, stderr } = await execute('/bin/sh', ['-c', command]);
        return new Response(JSON.stringify({ exit_code: 0, stdout, stderr }));
      } catch (error) {
        const result = error as { code: number; stdout: string; stderr: string };
        return new Response(JSON.stringify({ exit_code: result.code, stdout: result.stdout, stderr: result.stderr }));
      }
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sandbox = () => agent37({ apiKey: 'test' }).sandbox.create();

  it('runs a command with no timeout as a shell job, with no kill and no request deadline on the command', async () => {
    const sb = await sandbox();
    expect(await sb.runCommand('echo hello')).toMatchObject({ exitCode: 0, stdout: 'job' });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[1]).toBe('echo hello');
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toMatchObject({ timeout: undefined });
    expect(commands).toHaveLength(0);
    // The job's own short execs are single requests.
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    expect((await runner('echo inner', { timeout: 5000 })).stdout).toBe('inner\n');
    expect(commands[0]).toMatch(/^timeout -k 5 5 sh -c /);
  });

  it('kills a command at its timeout in the instance and returns 124', async () => {
    const sb = await sandbox();
    const result = await sb.runCommand('sleep 5; echo late', { timeout: 500 });
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toBe('');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/^timeout -k 5 0\.5 sh -c /);
    expect(signals[0]).toBeDefined();
  });

  it('returns 124 instead of throwing when the exec answer never arrives', async () => {
    respond = (_command, signal) =>
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError'))));
    const sb = await sandbox();
    const pending = sb.runCommand('sleep 60', { timeout: 1000 });
    // Fire the request's deadline now rather than waiting timeout + grace.
    await vi.waitFor(() => expect(signals[0]).toBeDefined());
    signals[0]!.dispatchEvent(new Event('abort'));
    await expect(pending).resolves.toMatchObject({ exitCode: 124 });
  });

  it('runs a timeout over one exec request’s limit as a shell job', async () => {
    const sb = await sandbox();
    await sb.runCommand('make', { timeout: 10 * 60_000 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toMatchObject({ timeout: 600_000 });
    expect(commands).toHaveLength(0);
  });

  it('keeps filesystem commands to one exec each', async () => {
    const sb = await sandbox();
    await sb.filesystem.mkdir('/tmp/agent37-timeout-test-dir');
    expect(runCommandViaShell).not.toHaveBeenCalled();
    expect(commands).toEqual([`mkdir -p "/tmp/agent37-timeout-test-dir"`]);
  });
});
