import { afterEach, describe, expect, it, vi } from 'vitest';
import { platform, type PlatformConfig } from '../router/provider';
import { PlatformApiError } from '../router/client';
import { parseServerTiming, type GatewayTimingEvent } from '../router/timing';

// What a benchmark needs to read off a platform result: whether output was
// cut, whether a command timed out, where the time went, which region and
// image it got, and every sandbox that still exists (paused ones included).
//
// Where the time went (the platform's `Server-Timing`, or `timing` on a
// streamed command's last event). Ways it could go wrong, written before the
// code:
//   T1. A buffered command's `timing` differs from the header the platform
//       sent, or a streamed command's from its `exit` event.
//   T2. Another proxy's `Server-Timing` entries, or a route's own stages
//       (the URLs route sends `attach` and `runtime`), are read as the
//       platform's split: a header without its four totals yields a timing.
//   T3. A malformed header or event throws, fails the call, or gives a split
//       (a `dur` that isn't whole milliseconds, an empty one included),
//       instead of leaving `timing` absent, as from a server that predates it.
//   T4. An API error loses the timing its reply carried: the header on a
//       JSON error, or a streamed command's `error` event.
//   T5. `onTiming` misses a timed request (a create, a pause, a resume, each
//       attempt the SDK retried) or fires for one that carried no split.
//   T6. A hook that throws fails the call: a create that succeeded would look
//       failed, leaving its sandbox running and billing.
//   T7. Reading the timing changes what a call returns or throws otherwise.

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
  return fakePlatformWith({}, ...routes);
}

/** `fakePlatform` with more of the provider's config. */
function fakePlatformWith(config: Partial<PlatformConfig>, ...routes: Route[]) {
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
  return { provider: platform({ ...config, apiKey: 'csdk_test', fetch: fetcher as unknown as typeof fetch }), calls };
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

/** What the platform sends for a command whose reconnect was ours and exec the provider's. */
const SPLIT = 'total;dur=412, gateway;dur=210, provider;dur=202, runtime;dur=0, provider.exec;dur=202, gateway.reconnect;dur=180';
const split = { totalMs: 412, gatewayMs: 210, providerMs: 202, runtimeMs: 0, provider: { exec: 202 }, gateway: { reconnect: 180 } };
/** A command through ComputeSDK's Runtime: its tunnel and run are `runtime`, as a streamed `exit` event carries it. */
const runtimeSplit = { totalMs: 300, gatewayMs: 40, providerMs: 0, runtimeMs: 260, provider: {}, gateway: {} };
const withTiming = (response: Response, value = SPLIT) => {
  response.headers.set('Server-Timing', value);
  return response;
};
const streamed = (init?: RequestInit) => new Headers(init?.headers).get('accept') === 'text/event-stream';
const result = { commandId: 'c1', exitCode: 0, durationMs: 98, stdout: 'hi\n', stderr: '', truncated: false, stdoutBytes: 3, stderrBytes: 0, timedOut: false };

describe('platform timing', () => {
  it("T1, T5. carries the split a buffered command's reply sent, and a streamed command's `exit` event, and reports both", async () => {
    const events: GatewayTimingEvent[] = [];
    const { provider } = fakePlatformWith({ onTiming: (event) => events.push(event) }, commands((_, init) => streamed(init)
      ? sse([
        { event: 'stdout', data: { chunk: 'hi\n' } },
        { event: 'exit', data: { commandId: 'c2', exitCode: 0, durationMs: 250, timedOut: false, timing: runtimeSplit } },
      ])
      : withTiming(json(result))));
    const sandbox = await provider.sandbox.create();

    const buffered = await sandbox.runCommand('echo hi');
    const live = await sandbox.runCommand('echo hi', { onStdout: () => {} });

    expect(buffered.timing).toEqual(split);
    expect(live.timing).toEqual(runtimeSplit);
    expect(events).toEqual([
      { method: 'POST', path: '/api/v1/sandboxes/sb_obs/commands', status: 200, timing: split },
      { method: 'POST', path: '/api/v1/sandboxes/sb_obs/commands', status: 200, timing: runtimeSplit },
    ]);
  });

  it('T5. reports a create, a pause and a resume, and each attempt it retried, but not untimed reads', async () => {
    const events: GatewayTimingEvent[] = [];
    let rateLimited = true;
    const { provider } = fakePlatformWith({ onTiming: (event) => events.push(event) }, (url, init) => {
      const post = init?.method === 'POST';
      if (post && url.pathname === '/api/v1/sandboxes') return withTiming(json({ sandbox: detail }, 201), 'total;dur=900, gateway;dur=100, provider;dur=800, runtime;dur=0, provider.create;dur=800');
      if (post && /\/(pause|resume)$/.test(url.pathname)) return withTiming(json({ sandbox: detail }), 'total;dur=50, gateway;dur=20, provider;dur=30, runtime;dur=0, provider.pause;dur=30');
      if (post && url.pathname.endsWith('/commands')) {
        if (!rateLimited) return withTiming(json(result));
        rateLimited = false;
        const limited = withTiming(json({ error: 'Provider rate limit', code: 'provider_rate_limited' }, 429), 'total;dur=70, gateway;dur=10, provider;dur=60, runtime;dur=0, provider.exec;dur=60');
        limited.headers.set('Retry-After', '0');
        return limited;
      }
      return undefined;
    });
    const sandbox = await provider.sandbox.create();

    await sandbox.getInfo();
    await sandbox.pause!();
    await sandbox.resume!();
    const ran = await sandbox.runCommand('echo hi');

    expect(events.map((event) => [event.method, event.path, event.status, event.timing.totalMs])).toEqual([
      ['POST', '/api/v1/sandboxes', 201, 900],
      ['POST', '/api/v1/sandboxes/sb_obs/pause', 200, 50],
      ['POST', '/api/v1/sandboxes/sb_obs/resume', 200, 50],
      ['POST', '/api/v1/sandboxes/sb_obs/commands', 429, 70],
      ['POST', '/api/v1/sandboxes/sb_obs/commands', 200, 412],
    ]);
    expect(events[0].timing.provider).toEqual({ create: 800 });
    // The result is the attempt that answered.
    expect(ran.timing).toEqual(split);
  });

  it("T4. keeps the split on an API error: a JSON error's header and a streamed command's `error` event", async () => {
    const events: GatewayTimingEvent[] = [];
    const { provider } = fakePlatformWith({ onTiming: (event) => events.push(event) }, commands((_, init) => streamed(init)
      ? sse([{ event: 'error', data: { status: 503, error: 'Sandbox not found at the provider', timing: runtimeSplit } }])
      : withTiming(json({ error: 'Command failed to run', code: 'command_failed' }, 502))));
    const sandbox = await provider.sandbox.create();

    const failed = await sandbox.runCommand('echo hi').catch((error: unknown) => error);
    const failedStream = await sandbox.runCommand('echo hi', { onStdout: () => {} }).catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(PlatformApiError);
    expect(failed).toMatchObject({ status: 502, timing: split });
    expect(failedStream).toBeInstanceOf(PlatformApiError);
    expect(failedStream).toMatchObject({ status: 503, timing: runtimeSplit });
    expect(events.map((event) => event.status)).toEqual([502, 503]);
  });

  it('T4. leaves it absent on a 401, which carries none', async () => {
    const { provider } = fakePlatform(commands(() => json({ error: 'Invalid API key' }, 401)));
    const sandbox = await provider.sandbox.create();

    const refused = await sandbox.runCommand('echo hi').catch((error: unknown) => error);

    expect(refused).toMatchObject({ status: 401 });
    expect((refused as PlatformApiError).timing).toBeUndefined();
  });

  it("T2. reads only the platform's split: other entries are skipped, and a header without the four totals is none", () => {
    // A CDN's entries around the platform's.
    expect(parseServerTiming(`cdn-cache;desc=HIT, edge;dur=3.5, ${SPLIT}, app;dur=9`)).toEqual(split);
    // The URLs route's own stages: no split.
    expect(parseServerTiming('attach;dur=120.4, runtime;dur=40.2')).toBeUndefined();
    expect(parseServerTiming('total;dur=10, gateway;dur=4')).toBeUndefined();
    // An older platform before `runtime`: 0.
    expect(parseServerTiming('total;dur=10, gateway;dur=4, provider;dur=6')).toMatchObject({ runtimeMs: 0 });
  });

  it('T2, T5. reports nothing for a URL, whose route sends its own stages', async () => {
    const events: GatewayTimingEvent[] = [];
    const { provider } = fakePlatformWith({ onTiming: (event) => events.push(event) }, (url) => url.pathname.endsWith('/urls')
      ? withTiming(json({ url: 'https://3000-sb.example.test' }), 'attach;dur=120.4, runtime;dur=40.2')
      : undefined);
    const sandbox = await provider.sandbox.create();

    expect(await sandbox.getUrl({ port: 3000, public: true })).toBe('https://3000-sb.example.test');
    expect(events).toEqual([]);
  });

  it('T3, T7. leaves it absent for a server that predates it, or a malformed header or event, and changes nothing else', async () => {
    let header: string | null = null;
    let exitTiming: unknown;
    const { provider } = fakePlatform(commands((_, init) => streamed(init)
      ? sse([{ event: 'exit', data: { commandId: 'c2', exitCode: 0, durationMs: 5, timedOut: false, ...(exitTiming === undefined ? {} : { timing: exitTiming }) } }])
      : header === null ? json(result) : withTiming(json(result), header)));
    const sandbox = await provider.sandbox.create();

    const before = await sandbox.runCommand('echo hi');
    expect(before.timing).toBeUndefined();
    for (const malformed of [
      'total;dur=abc, gateway;dur=-1, provider',
      'total, gateway, provider',
      ';;,,',
      'total;dur=, gateway;dur=, provider;dur=',
      'total;dur=0x10, gateway;dur=1e3, provider;dur=+5',
      'total;dur=1.5, gateway;dur=1, provider;dur=0.5',
    ]) {
      header = malformed;
      const ran = await sandbox.runCommand('echo hi');
      expect(ran).toEqual(before);
    }
    header = SPLIT;
    const { timing, ...rest } = await sandbox.runCommand('echo hi');
    expect(timing).toEqual(split);
    expect(rest).toEqual(before);

    for (const malformed of [undefined, 'garbage', { totalMs: 'x', gatewayMs: 1, providerMs: 1 }, null]) {
      exitTiming = malformed;
      const live = await sandbox.runCommand('echo hi', { onStdout: () => {} });
      expect(live.timing).toBeUndefined();
      expect(live.exitCode).toBe(0);
    }
  });

  it('T6. ignores a hook that throws: a create that succeeded still returns its sandbox', async () => {
    const { provider } = fakePlatformWith({ onTiming: () => { throw new Error('hook bug'); } }, (url, init) =>
      init?.method === 'POST' && url.pathname === '/api/v1/sandboxes'
        ? withTiming(json({ sandbox: detail }, 201), 'total;dur=900, gateway;dur=100, provider;dur=800, runtime;dur=0')
        : url.pathname.endsWith('/commands') ? withTiming(json(result)) : undefined);

    const sandbox = await provider.sandbox.create();
    const ran = await sandbox.runCommand('echo hi');

    expect(sandbox.instanceId).toBe('sb_obs');
    expect(ran).toMatchObject({ stdout: 'hi\n', timing: split });
  });
});
