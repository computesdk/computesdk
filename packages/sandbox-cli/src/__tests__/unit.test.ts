/**
 * Unit tests against a fake fetch: the failure paths a live endpoint cannot be
 * made to produce on demand.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sandboxCli } from '../index';

const SANDBOX = {
  id: 'sbx-1',
  state: 'running',
  image: 'base',
  cpus: 1,
  memory_mb: 512,
  created_at: '2026-10-12T00:00:00Z',
};

type Route = (init: RequestInit) => Response | Promise<Response>;

const b64 = (bytes: number[] | string) =>
  Buffer.from(typeof bytes === 'string' ? Buffer.from(bytes) : Uint8Array.from(bytes)).toString('base64');

/** An NDJSON body; with `hang`, it stays open until the request is aborted, like a real fetch. */
function ndjson(lines: object[], signal?: AbortSignal | null, hang = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const l of lines) c.enqueue(new TextEncoder().encode(JSON.stringify(l) + '\n'));
      if (!hang) return c.close();
      signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
    },
  });
  return new Response(body, { status: 200 });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Installs a fake fetch over `routes` (keyed "METHOD /path") and records every call. */
function fakeApi(routes: Record<string, Route>) {
  const calls: Array<{ key: string; body?: string }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
    calls.push({ key, body: typeof init.body === 'string' ? init.body : undefined });
    const route = routes[key];
    if (!route) return json(404, { error: { code: 'not_found', message: key } });
    return route(init);
  });
  return calls;
}

const baseRoutes: Record<string, Route> = {
  'POST /v1/sandboxes': () => json(201, SANDBOX),
  'POST /v1/sandboxes/sbx-1/processes': () => json(201, { pid: 7 }),
};

const kills = (calls: Array<{ key: string; body?: string }>) =>
  calls.filter((c) => c.key === 'POST /v1/sandboxes/sbx-1/processes/7/signal' && c.body?.includes('KILL'));

const create = (endpoint = 'http://127.0.0.1:7444') => sandboxCli({ endpoint, token: 't' }).sandbox.create();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('streamCommand', () => {
  it('returns at its deadline even when the kill request fails', async () => {
    const calls = fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1/processes/7/output': (init) =>
        ndjson([{ stream: 'stdout', data: b64('starting\n') }], init.signal, true),
      'POST /v1/sandboxes/sbx-1/processes/7/signal': () => json(500, { error: { code: 'internal', message: 'boom' } }),
    });
    const sandbox = await create();

    const started = Date.now();
    const result = await sandbox.runCommand('sleep 3600', { timeout: 100, onStdout: () => {} });

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('starting\n');
    expect(kills(calls)).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);

  it('kills the process when the output request fails', async () => {
    const calls = fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1/processes/7/output': () => json(500, { error: { code: 'internal', message: 'boom' } }),
      'POST /v1/sandboxes/sbx-1/processes/7/signal': () => json(200, {}),
    });
    const sandbox = await create();

    await expect(sandbox.runCommand('sleep 3600', { timeout: 60_000, onStdout: () => {} })).rejects.toThrow(/boom/);
    expect(kills(calls)).toHaveLength(1);
  });

  it('kills the process when an output callback throws', async () => {
    const calls = fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1/processes/7/output': (init) =>
        ndjson([{ stream: 'stdout', data: b64('hi\n') }], init.signal, true),
      'POST /v1/sandboxes/sbx-1/processes/7/signal': () => json(200, {}),
    });
    const sandbox = await create();

    await expect(
      sandbox.runCommand('sleep 3600', {
        timeout: 60_000,
        onStdout: () => {
          throw new Error('callback failed');
        },
      })
    ).rejects.toThrow('callback failed');
    expect(kills(calls)).toHaveLength(1);
  });

  it('does not kill a process that has already exited', async () => {
    const calls = fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1/processes/7/output': (init) =>
        ndjson([{ stream: 'stdout', data: b64('done\n') }, { exit_code: 3 }], init.signal),
      'POST /v1/sandboxes/sbx-1/processes/7/signal': () => json(200, {}),
    });
    const sandbox = await create();

    const result = await sandbox.runCommand('exit 3', { timeout: 60_000, onStdout: () => {} });
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('done\n');
    expect(kills(calls)).toHaveLength(0);
  });

  it('keeps a character whose bytes are split across output events', async () => {
    // "€" is E2 82 AC; the guest reads its pipe in byte chunks, so an event
    // boundary can fall inside a character.
    fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1/processes/7/output': (init) =>
        ndjson(
          [
            { stream: 'stdout', data: b64([0xe2]) },
            { stream: 'stdout', data: b64([0x82, 0xac, 0x0a]) },
            { stream: 'stderr', data: b64([0xe2, 0x82]) },
            { stream: 'stderr', data: b64([0xac]) },
            { exit_code: 0 },
          ],
          init.signal
        ),
    });
    const sandbox = await create();

    const out: string[] = [];
    const err: string[] = [];
    const result = await sandbox.runCommand('printf', {
      timeout: 60_000,
      onStdout: (t) => out.push(t),
      onStderr: (t) => err.push(t),
    });

    expect(result.stdout).toBe('€\n');
    expect(result.stderr).toBe('€');
    expect(out.join('')).toBe('€\n');
    expect(err.join('')).toBe('€');
  });
});

describe('lifetime', () => {
  const bodyOf = (calls: Array<{ key: string; body?: string }>, key: string) =>
    calls.filter((c) => c.key === key).map((c) => (c.body ? JSON.parse(c.body) : undefined));

  it('declares an unbounded lifetime that can be extended', () => {
    expect(sandboxCli({ endpoint: 'http://127.0.0.1:7444', token: 't' }).instances.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it('sends timeout as lifetime_secs, rounded up, including a long one; none sends none', async () => {
    const calls = fakeApi(baseRoutes);
    const p = sandboxCli({ endpoint: 'http://127.0.0.1:7444', token: 't' });
    await p.sandbox.create({ timeout: 1_500 });
    await p.sandbox.create({ timeout: 72 * 3_600_000 });
    await p.sandbox.create();
    expect(bodyOf(calls, 'POST /v1/sandboxes').map((b) => b.lifetime_secs)).toEqual([2, 259_200, undefined]);
  });

  it('extends to the age plus ms (lifetime_secs counts from created_at)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-12T01:00:00Z') });
    try {
      const calls = fakeApi({
        ...baseRoutes,
        'GET /v1/sandboxes/sbx-1': () => json(200, { ...SANDBOX, lifetime_secs: 3600 }),
        'PATCH /v1/sandboxes/sbx-1': () => json(200, { ...SANDBOX, lifetime_secs: 7201 }),
      });
      const sandbox = await create();
      await sandbox.extendLifetime!(3_600_500);
      expect(bodyOf(calls, 'PATCH /v1/sandboxes/sbx-1')).toEqual([{ lifetime_secs: 7201 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a sandbox without a lifetime as it is', async () => {
    const calls = fakeApi({ ...baseRoutes, 'GET /v1/sandboxes/sbx-1': () => json(200, SANDBOX) });
    const sandbox = await create();
    await sandbox.extendLifetime!(60_000);
    expect(bodyOf(calls, 'PATCH /v1/sandboxes/sbx-1')).toEqual([]);
  });
});

describe('pause', () => {
  it('suspends and resumes, keeping memory', async () => {
    const calls = fakeApi({
      ...baseRoutes,
      'POST /v1/sandboxes/sbx-1/suspend': () => json(200, { ...SANDBOX, state: 'suspended' }),
      'POST /v1/sandboxes/sbx-1/resume': () => json(200, SANDBOX),
    });
    const p = sandboxCli({ endpoint: 'http://127.0.0.1:7444', token: 't' });
    expect(p.instances.pause).toEqual({ memory: true });
    const sandbox = await p.sandbox.create();
    await sandbox.pause!();
    await sandbox.resume!();
    expect(calls.map((c) => c.key)).toEqual(expect.arrayContaining(['POST /v1/sandboxes/sbx-1/suspend', 'POST /v1/sandboxes/sbx-1/resume']));
  });
});

describe('runCommand timeout', () => {
  it('maps a timed-out run (exit_code -1) to 124', async () => {
    const calls = fakeApi({
      ...baseRoutes,
      'POST /v1/sandboxes/sbx-1/run': () => json(200, { exit_code: -1, stdout: '', stderr: '', timed_out: true }),
    });
    const sandbox = await create();
    expect((await sandbox.runCommand('sleep 60', { timeout: 1_500 })).exitCode).toBe(124);
    const runs = calls.filter((c) => c.key === 'POST /v1/sandboxes/sbx-1/run').map((c) => JSON.parse(c.body!));
    expect(runs.map((r) => r.timeout_secs)).toEqual([2]);
  });

  it('never waits on an untimed or over-4-minute command in one request (fetch gives up at 300 s)', async () => {
    // The shell tier starts a job first; fail it so the test only sees the route taken.
    const calls = fakeApi({
      ...baseRoutes,
      'POST /v1/sandboxes/sbx-1/run': () => json(500, { error: { code: 'internal', message: 'shell tier start' } }),
    });
    const sandbox = await create();
    await expect(sandbox.runCommand('long-job')).rejects.toThrow();
    await expect(sandbox.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow();
    await expect(sandbox.runCommand('long-job', { onStdout: () => {} })).rejects.toThrow();
    const runs = calls.filter((c) => c.key === 'POST /v1/sandboxes/sbx-1/run').map((c) => JSON.parse(c.body!));
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.argv[2] !== 'long-job' && r.timeout_secs > 0 && r.timeout_secs <= 240)).toBe(true);
    expect(calls.some((c) => c.key === 'POST /v1/sandboxes/sbx-1/processes')).toBe(false);
  });

  it('reports a streamed command killed at its timeout as 124', async () => {
    fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1/processes/7/output': (init) =>
        ndjson([{ stream: 'stdout', data: b64('starting\n') }], init.signal, true),
      'POST /v1/sandboxes/sbx-1/processes/7/signal': () => json(200, {}),
    });
    const sandbox = await create();
    const result = await sandbox.runCommand('sleep 3600', { timeout: 100, onStdout: () => {} });
    expect(result.exitCode).toBe(124);
  }, 15000);
});

describe('getInfo', () => {
  it('does not report a pending sandbox as running', async () => {
    fakeApi({
      ...baseRoutes,
      'GET /v1/sandboxes/sbx-1': () => json(200, { ...SANDBOX, state: 'pending' }),
    });
    const sandbox = await create();

    const info = await sandbox.getInfo();
    expect(info.status).not.toBe('running');
    expect(info.metadata?.state).toBe('pending');
  });
});

describe('endpoint', () => {
  it.each(['http://sandbox.example.com', 'http://10.0.0.5:7444', 'http://127.example.com'])(
    'refuses plain http to a non-loopback host: %s',
    async (endpoint) => {
      const calls = fakeApi(baseRoutes);
      await expect(create(endpoint)).rejects.toThrow(/https/);
      expect(calls).toHaveLength(0);
    }
  );

  it.each(['http://127.0.0.1:7444', 'http://localhost:7444', 'http://[::1]:7444', 'https://sandbox.example.com'])(
    'accepts %s',
    async (endpoint) => {
      fakeApi(baseRoutes);
      await expect(create(endpoint)).resolves.toBeDefined();
    }
  );
});
