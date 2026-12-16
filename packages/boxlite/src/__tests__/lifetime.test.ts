import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { boxlite } from '../index';

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});
import { boxliteMetadata } from '../metadata';

interface Exec { command: string; args: string[]; timeout_seconds: number }

function mockApi(onExec: (exec: Exec) => Response) {
  const execs: Exec[] = [];
  const creates: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/v1/me')) return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    if (url.endsWith('/v1/boxes') && init?.method === 'POST') {
      creates.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ box_id: 'box-1', status: 'running', created_at: '2026-12-09T00:00:00Z' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes/box-1') && (init?.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ box_id: 'box-1', status: 'running', created_at: '2026-12-09T00:00:00Z' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes/box-1/exec')) {
      const body = JSON.parse(String(init!.body)) as Exec;
      execs.push(body);
      return onExec(body);
    }
    return new Response('not found', { status: 404 });
  }));
  return { execs, creates };
}

const sync = (exit_code: number, stdout = '') => new Response(JSON.stringify({ exit_code, stdout, stderr: '' }), { status: 200 });

function local(exec: Exec): Response {
  try {
    return sync(0, execFileSync(exec.command, exec.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (err: any) {
    return new Response(JSON.stringify({ exit_code: err?.status ?? 1, stdout: String(err?.stdout ?? ''), stderr: String(err?.stderr ?? '') }), { status: 200 });
  }
}

describe('boxlite lifetime and command timeouts', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('declares an unbounded, non-extendable lifetime, matching ./metadata', () => {
    const provider = boxlite({ apiKey: 'k' });
    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(boxliteMetadata({}).sandbox.lifetime).toEqual(provider.sandbox.lifetime);
  });

  it('ignores timeout on create (BoxLite has no lifetime field) and reports no lifetime', async () => {
    const { creates } = mockApi(() => sync(0));
    const sandbox = await boxlite({ apiKey: 'k', baseUrl: 'https://api.boxlite.test', timeout: 60_000 }).sandbox.create({ timeout: 3_600_000 });
    expect(Object.keys(creates[0])).not.toContain('timeout');
    expect(creates[0]).not.toHaveProperty('auto_stop');
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });

  it('passes a short timeout to sync exec in seconds and maps a 408 to 124', async () => {
    const { execs } = mockApi(() => new Response(JSON.stringify({ message: 'timed out' }), { status: 408 }));
    const sandbox = await boxlite({ apiKey: 'k', baseUrl: 'https://api.boxlite.test' }).sandbox.create();
    const result = await sandbox.runCommand('sleep 10', { timeout: 1500 });
    expect(execs[0]).toMatchObject({ command: 'sh', args: ['-c', 'sleep 10'], timeout_seconds: 1.5 });
    expect(result.exitCode).toBe(124);
  });

  it('maps an async execution that timed out to 124', async () => {
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/me')) return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
      if (url.endsWith('/v1/boxes') && init?.method === 'POST') return new Response(JSON.stringify({ box_id: 'box-1', status: 'running' }), { status: 200 });
      if (url.endsWith('/exec')) return new Response(JSON.stringify({ execution_id: 'e1' }), { status: 201 });
      if (url.endsWith('/executions/e1')) { polls++; return new Response(JSON.stringify({ execution_id: 'e1', status: 'timed_out', exit_code: 137 }), { status: 200 }); }
      return new Response('not found', { status: 404 });
    }));
    const sandbox = await boxlite({ apiKey: 'k', baseUrl: 'https://api.boxlite.test' }).sandbox.create();
    expect((await sandbox.runCommand('sleep 10', { timeout: 1000 })).exitCode).toBe(124);
    expect(polls).toBe(1);
  });

  it('runs a command with no timeout, or one above 300 s, as a shell job instead of one sync exec', async () => {
    const { execs } = mockApi(local);
    const sandbox = await boxlite({ apiKey: 'k', baseUrl: 'https://api.boxlite.test' }).sandbox.create();
    expect(await sandbox.runCommand('echo hello')).toMatchObject({ exitCode: 0, stdout: 'job' });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toEqual({});
    await sandbox.runCommand('make', { timeout: 600_000 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toEqual({ timeout: 600_000 });
    expect(execs).toHaveLength(0);
    // The job's own short execs go through sync exec.
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    expect((await runner('echo inner', { timeout: 5000 })).stdout).toBe('inner\n');
    expect(execs[0]).toMatchObject({ args: ['-c', 'echo inner'], timeout_seconds: 5 });
  });
});
