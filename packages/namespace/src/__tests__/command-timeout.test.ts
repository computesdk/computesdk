import { afterEach, describe, expect, it, vi } from 'vitest';
import { namespace } from '../index';

const createdInstance = {
  metadata: { instanceId: 'inst-123' },
  extendedMetadata: { commandServiceEndpoint: 'https://cmd.example.com' },
};

/** Fetch stub: create answers the instance; RunCommandSync answers `run`. */
function mockFetch(run: () => Response | Record<string, unknown>) {
  const calls: Array<{ url: string; headers: Record<string, string>; signal?: AbortSignal }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), headers: init?.headers ?? {}, signal: init?.signal });
    const data = String(url).includes('RunCommandSync') ? run() : createdInstance;
    if (data instanceof Response) return data;
    return { ok: true, json: async () => data } as any;
  }));
  return calls;
}

describe('namespace runCommand timeouts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends no deadline and no client abort without a timeout', async () => {
    const calls = mockFetch(() => ({ stdout: '', exitCode: 0 }));
    const sandbox = await namespace({ token: 'ns_test' }).sandbox.create();
    await sandbox.runCommand('sleep 1000');
    const run = calls.find((c) => c.url.includes('RunCommandSync'))!;
    expect(run.headers).not.toHaveProperty('Connect-Timeout-Ms');
    expect(run.signal).toBeUndefined();
  });

  it('sends the timeout as the Connect deadline', async () => {
    const calls = mockFetch(() => ({ stdout: '', exitCode: 0 }));
    const sandbox = await namespace({ token: 'ns_test' }).sandbox.create();
    await sandbox.runCommand('sleep 1', { timeout: 5_000 });
    const run = calls.find((c) => c.url.includes('RunCommandSync'))!;
    expect(run.headers['Connect-Timeout-Ms']).toBe('5000');
  });

  it('returns 124 instead of throwing when the server ends the command at its deadline', async () => {
    mockFetch(() => new Response(JSON.stringify({ code: 'deadline_exceeded', message: 'deadline exceeded' }), { status: 504, statusText: 'Gateway Timeout' }));
    const sandbox = await namespace({ token: 'ns_test' }).sandbox.create();
    const result = await sandbox.runCommand('sleep 1000', { timeout: 1_000 });
    expect(result.exitCode).toBe(124);
  });

  it('still throws a real failure', async () => {
    mockFetch(() => new Response(JSON.stringify({ code: 'internal', message: 'agent unreachable' }), { status: 500, statusText: 'Internal Server Error' }));
    const sandbox = await namespace({ token: 'ns_test' }).sandbox.create();
    await expect(sandbox.runCommand('true', { timeout: 60_000 })).rejects.toThrow(/agent unreachable/);
  });
});
