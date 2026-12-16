import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collimate, collimateLifetime } from '../index';

// Collimate's session cap comes from the API key's tier; the create API has no
// lifetime field, so `timeout` is never sent. Suspend/resume keep memory.
const calls: Array<{ method: string; url: string; body?: unknown }> = [];

function respond(method: string, url: string): unknown {
  if (method === 'POST' && url.endsWith('/v1/sessions')) {
    return { session_id: 'sbx_1', template_id: 'python', fork_time_ms: 1, create_time_ms: 2 };
  }
  if (method === 'GET') return { session_id: 'sbx_1', template_id: 'python', age_secs: 5, idle_secs: 1, exec_count: 0 };
  if (url.endsWith('/exec')) return { id: 'e', stdout: 'ok', stderr: '', exit_code: 0, fork_time_ms: 0, exec_time_ms: 1, total_time_ms: 1 };
  return { id: 'sbx_1', state: url.endsWith('/suspend') ? 'suspended' : 'running' };
}

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string; body?: string }) => {
    calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(respond(init.method, url)), { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const provider = () => collimate({ apiKey: 'col_test', templateId: 'python', serverUrl: 'https://api.example' });

describe('collimate lifetime', () => {
  it('declares the Pro 24-hour session cap with Demo at one hour, not extendable', () => {
    expect(collimateLifetime).toEqual({ maxMs: 86_400_000, maxMsByPlan: { demo: 3_600_000, pro: 86_400_000 } });
    expect(provider().instances.lifetime).toEqual({ ...collimateLifetime, extendable: false });
  });

  it.each([undefined, 60_000, 86_400_000])('creates with only the template for timeout %s', async (timeout) => {
    await provider().instances.create(timeout === undefined ? {} : { timeout });
    expect(calls[0]).toEqual({ method: 'POST', url: 'https://api.example/v1/sessions', body: { template_id: 'python' } });
  });

  it('reports no adapter-set lifetime in getInfo', async () => {
    const instance = await provider().instances.create({ timeout: 3_600_000 });
    expect((await instance.getInfo()).timeout).toBe(0);
  });

  it('pauses with suspend and resumes the same id, keeping memory', async () => {
    const p = provider();
    expect(p.sandbox.pause).toEqual({ memory: true });
    const instance = await p.instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.example/v1/sandboxes/sbx_1/suspend',
      'POST https://api.example/v1/sandboxes/sbx_1/resume',
    ]);
  });

  it('sends a command timeout up to 240 s as timeout_seconds on one exec', async () => {
    const instance = await provider().instances.create();
    await instance.runCommand('echo hi', { timeout: 1_500 });
    expect(calls.at(-1)!.body).toMatchObject({ timeout_seconds: 2, commands: [['bash', '-lc', 'echo hi']] });
  });

  it.each([
    ['no timeout', undefined],
    ['a timeout past what one HTTP request can wait for', 600_000],
  ])('runs a command with %s through the shell tier, every exec short', async (_label, timeout) => {
    const instance = await provider().instances.create();
    calls.length = 0;
    await instance.runCommand('echo hi', timeout === undefined ? {} : { timeout }).catch(() => undefined);
    const execs = calls.filter((c) => c.url.endsWith('/exec'));
    expect(execs.length).toBeGreaterThan(0);
    const first = execs[0]!.body as { commands: string[][]; timeout_seconds?: number };
    expect(first.commands[0]![2]).not.toBe('echo hi');
    for (const e of execs) {
      const secs = (e.body as { timeout_seconds?: number }).timeout_seconds;
      expect(secs).toBeDefined();
      expect(secs!).toBeLessThanOrEqual(60);
    }
  });

  it('reports a command the guest killed at its timeout as exit 124', async () => {
    const instance = await provider().instances.create();
    vi.mocked(fetch).mockImplementationOnce(async () =>
      new Response(JSON.stringify({ id: 'e', stdout: 'partial', stderr: '', exit_code: 137, fork_time_ms: 0, exec_time_ms: 2_000, total_time_ms: 2_000 }), { status: 200 }),
    );
    const result = await instance.runCommand('sleep 10', { timeout: 2_000 });
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('keeps a real non-zero exit that came before the timeout', async () => {
    const instance = await provider().instances.create();
    vi.mocked(fetch).mockImplementationOnce(async () =>
      new Response(JSON.stringify({ id: 'e', stdout: '', stderr: 'no', exit_code: 2, fork_time_ms: 0, exec_time_ms: 10, total_time_ms: 10 }), { status: 200 }),
    );
    expect((await instance.runCommand('false', { timeout: 2_000 })).exitCode).toBe(2);
  });

  it('never sends a single exec past the 3600 s cap', async () => {
    const instance = await provider().instances.create();
    await instance.runCommand('sleep 1', { timeout: 2 * 3_600_000 }).catch(() => undefined);
    const execs = calls.filter((c) => c.url.endsWith('/exec'));
    expect(execs.length).toBeGreaterThan(0);
    for (const e of execs) {
      expect((e.body as { timeout_seconds?: number }).timeout_seconds ?? 0).toBeLessThanOrEqual(3600);
    }
  });
});
