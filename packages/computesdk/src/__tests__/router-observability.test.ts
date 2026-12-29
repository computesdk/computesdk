import { afterEach, describe, expect, it, vi } from 'vitest';
import { platform } from '../router/provider';

// What a benchmark needs to read off a platform result: whether output was
// cut, whether a command timed out, where the time went, which region and
// image it got, and every sandbox that still exists (paused ones included).

const detail = {
  id: 'sb_obs', status: 'running', provider: 'e2b', providerSandboxId: 'e2b-1',
  label: null, requestedImage: null, image: 'csdk-node22-1cpu-2gb', region: 'us-west-1',
  createdAt: '2026-12-28T00:00:00Z', timeoutMs: 600_000, pausedAt: null, pausedMs: 0,
  cost: {}, attach: null, placement: null, secrets: [],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const sse = (events: Array<{ event: string; data: unknown }>) => new Response(
  events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

type Route = (url: URL, init?: RequestInit) => Response | undefined;

/** A platform that creates `detail`, then answers each request with the first route that does. */
function fakePlatform(...routes: Route[]) {
  const calls: URL[] = [];
  const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    for (const route of routes) {
      const response = route(url, init);
      if (response) return response;
    }
    return json({ sandbox: detail });
  });
  return { provider: platform({ apiKey: 'csdk_test', fetch: fetcher as unknown as typeof fetch }), calls };
}

const commands = (respond: (body: Record<string, unknown>, init?: RequestInit) => Response): Route =>
  (url, init) => url.pathname.endsWith('/commands') ? respond(JSON.parse(init?.body as string), init) : undefined;

afterEach(() => { vi.restoreAllMocks(); });

describe('platform list()', () => {
  it('lists paused sandboxes beside running ones, across pages, and skips creates still placing', async () => {
    const page1 = [{ ...detail, id: 'sb_run' }, { ...detail, id: 'sb_paused', status: 'paused', pausedAt: '2026-12-28T01:00:00Z' }];
    const page2 = [{ ...detail, id: 'sb_creating', status: 'creating' }, { ...detail, id: 'sb_run2' }];
    const { provider, calls } = fakePlatform((url) => {
      if (url.pathname !== '/api/v1/sandboxes') return undefined;
      return url.searchParams.get('cursor') === 'p2'
        ? json({ sandboxes: page2, nextCursor: null })
        : json({ sandboxes: page1, nextCursor: 'p2' });
    });

    const listed = await provider.instances!.list!();

    expect(listed.map((entry) => entry.instanceId)).toEqual(['sb_run', 'sb_paused', 'sb_run2']);
    expect(calls.map((url) => url.searchParams.get('status'))).toEqual(['active', 'active']);
  });

  it('reports a paused sandbox as stopped, with its platform status, region and images', async () => {
    const paused = { ...detail, status: 'paused', pausedAt: '2026-12-28T01:00:00Z', requestedImage: 'node:22' };
    const { provider } = fakePlatform((url) => url.pathname.endsWith('/sb_obs') ? json({ sandbox: paused }) : undefined);
    const sandbox = await provider.sandbox.create();

    const info = await sandbox.getInfo();

    expect(info.status).toBe('stopped');
    expect(info.metadata).toMatchObject({
      platformStatus: 'paused', pausedAt: '2026-12-28T01:00:00Z',
      region: 'us-west-1', requestedImage: 'node:22', image: 'csdk-node22-1cpu-2gb',
    });
  });

  it("takes the region from an older server's attach descriptor", async () => {
    const older = { ...detail, region: undefined, attach: { provider: 'e2b', providerSandboxId: 'e2b-1', region: 'us-west-1' } };
    const { provider } = fakePlatform((url) => url.pathname.endsWith('/sb_obs') ? json({ sandbox: older }) : undefined);
    const sandbox = await provider.sandbox.create();

    expect((await sandbox.getInfo()).metadata?.region).toBe('us-west-1');
  });
});

describe('platform runCommand results', () => {
  it('reports cut output with the full sizes, and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider } = fakePlatform(commands(() => json({
      commandId: 'c1', exitCode: 0, durationMs: 40, stdout: 'tail', stderr: '',
      truncated: true, stdoutBytes: 3_000_005, stderrBytes: 0, timedOut: false,
    })));
    const sandbox = await provider.sandbox.create();

    const result = await sandbox.runCommand('cat big.log');

    expect(result).toMatchObject({ stdout: 'tail', truncated: true, stdoutBytes: 3_000_005, stderrBytes: 0 });
    expect(result.timedOut).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('stdout 3000005 bytes, 4 returned');
    expect(String(warn.mock.calls[0][0])).toContain('Pass onStdout/onStderr');
  });

  it('does not warn about output that arrived whole', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provider } = fakePlatform(commands(() => json({
      commandId: 'c1', exitCode: 0, durationMs: 5, stdout: 'hi\n', stderr: '', truncated: false, stdoutBytes: 3, stderrBytes: 0,
    })));
    const sandbox = await provider.sandbox.create();

    const result = await sandbox.runCommand('echo hi');

    expect(result.truncated).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('flags a timeout the platform reports', async () => {
    const { provider } = fakePlatform(commands(() => json({
      commandId: 'c1', exitCode: 124, durationMs: 3_010, stdout: 'start\n', stderr: '', truncated: false, stdoutBytes: 6, stderrBytes: 0, timedOut: true,
    })));
    const sandbox = await provider.sandbox.create();

    const result = await sandbox.runCommand('sleep 20', { timeout: 3_000 });

    expect(result).toMatchObject({ exitCode: 124, timedOut: true, stdout: 'start\n' });
  });

  it("reads a 124 that ran the whole timeout as one from a server that predates timedOut, and nothing else", async () => {
    let durationMs = 3_173;
    const { provider } = fakePlatform(commands(() => json({ commandId: 'c1', exitCode: 124, durationMs, stdout: '', stderr: '' })));
    const sandbox = await provider.sandbox.create();

    expect((await sandbox.runCommand('sleep 20', { timeout: 3_000 })).timedOut).toBe(true);
    durationMs = 12;
    expect((await sandbox.runCommand('exit 124', { timeout: 3_000 })).timedOut).toBeUndefined();
    expect((await sandbox.runCommand('exit 124')).timedOut).toBeUndefined();
  });

  it('reports a long tracked job killed at its timeout, with the tail the daemon kept', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const job = {
      id: 'p1', jobId: 'j1', pid: 7, command: 'build', cwd: null, envNames: [], stdin: false,
      status: 'running', exitCode: null, signal: null, startedAt: '2026-12-28T00:00:00.000Z', exitedAt: null,
    };
    let exited = { signal: 'SIGKILL', exitedAt: '2026-12-28T00:13:20.050Z' }; // 800.05 s
    const { provider } = fakePlatform((url) => {
      if (url.pathname.endsWith('/processes')) return json({ process: job });
      if (url.pathname.endsWith('/processes/j1/wait')) {
        return json({ process: {
          ...job, ...exited, status: 'exited', stdout: 'tail', stderr: '', truncated: true, stdoutBytes: 9_000_000, stderrBytes: 0,
        } });
      }
      return undefined;
    });
    const sandbox = await provider.sandbox.create();

    const result = await sandbox.runCommand('build', { timeout: 800_000 });

    // Killed by a signal at its timeout: 124, as on every other path, not 128.
    expect(result).toMatchObject({ exitCode: 124, timedOut: true, truncated: true, stdout: 'tail', stdoutBytes: 9_000_000 });
    expect(String(warn.mock.calls[0][0])).toContain('Redirect it to a file');

    // Killed long before its timeout: a signal, not a timeout.
    exited = { signal: 'SIGTERM', exitedAt: '2026-12-28T00:00:05.000Z' };
    const killed = await sandbox.runCommand('build', { timeout: 800_000 });
    expect(killed.timedOut).toBeUndefined();
    expect(killed.exitCode).toBe(128);
  });

  it('carries the timeout on a streamed result', async () => {
    const { provider } = fakePlatform(commands(() => sse([
      { event: 'stdout', data: { chunk: 'start\n' } },
      { event: 'exit', data: { commandId: 'c1', exitCode: 124, durationMs: 3_005, timedOut: true } },
    ])));
    const sandbox = await provider.sandbox.create();
    const chunks: string[] = [];

    const result = await sandbox.runCommand('sleep 20', { timeout: 3_000, onStdout: (chunk) => chunks.push(chunk) });

    expect(chunks).toEqual(['start\n']);
    expect(result).toMatchObject({ stdout: 'start\n', exitCode: 124, timedOut: true });
    expect(result.truncated).toBeUndefined();
  });
});
