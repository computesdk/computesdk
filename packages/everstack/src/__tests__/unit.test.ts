import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBody, everstack, EVERSTACK_SIZES, infoStatus, parseCommandStream, wrapCommand } from '../index';

// Commands go through node:https; route them to the stubbed fetch, so every request is recorded alike.
const { deadlines } = vi.hoisted(() => ({ deadlines: [] as number[] }));

vi.mock('node:https', () => ({
  request: (url: string, opts: { method: string; headers: Record<string, string> }, cb: (res: EventEmitter & { statusCode?: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: (body?: string) => void; setTimeout: (ms: number) => void; destroy: () => void };
    req.setTimeout = (ms: number) => {
      deadlines.push(ms);
    };
    req.destroy = () => {};
    req.end = (body?: string) => {
      (globalThis.fetch as typeof fetch)(url, { method: opts.method, headers: opts.headers, body })
        .then(async (r) => {
          const res = Object.assign(new EventEmitter(), { statusCode: r.status });
          cb(res);
          res.emit('data', Buffer.from(await r.arrayBuffer()));
          res.emit('end');
        })
        .catch((e) => req.emit('error', e));
    };
    return req;
  },
}));

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

/** Mocks fetch with one response per call, in order, and records each request. */
function mockFetch(responses: Array<{ status?: number; body?: unknown; raw?: string; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const queue = [...responses];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      // The framework looks for saved egress state when it attaches to an instance; there is none here.
      if (url.includes('computesdk-egress')) return new Response(JSON.stringify({ error: 'file not found' }), { status: 404 });
      const raw = init.body;
      let body: unknown = raw;
      if (typeof raw === 'string') body = JSON.parse(raw);
      else if (raw instanceof Uint8Array) body = new TextDecoder().decode(raw);
      calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body });
      const next = queue.shift() ?? { status: 200, body: {} };
      const status = next.status ?? 200;
      if (next.raw !== undefined) return new Response(next.raw, { status, headers: next.headers });
      return new Response(next.body === undefined ? '' : JSON.stringify(next.body), { status });
    }),
  );
  return calls;
}

const config = { apiKey: 'sk-mf-test', baseUrl: 'https://acme-a1b2c3.eu-gra-1.everstack.ai/' };
const base = 'https://acme-a1b2c3.eu-gra-1.everstack.ai';
const started = { id: 'sbx_request_1', name: 'job', state: 'started', lifecycle_state: 'running', created_at: '2026-12-17T18:40:54Z', config: { cpu_limit: 1, memory_mb: 1024, disk_mb: 20480 } };
/** An instance handle for a running sandbox, through getById (one mocked GET). */
async function connect() {
  const instance = await everstack(config).instances.getById('sbx_request_1');
  if (!instance) throw new Error('expected an instance');
  return instance;
}
const sse = (frames: Array<[string, string]>) => frames.map(([type, data]) => `data: ${JSON.stringify({ data, type })}\n\n`).join('');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('everstack config', () => {
  it('requires an instance URL, since Everstack has no shared API host', async () => {
    vi.stubEnv('EVERSTACK_BASE_URL', '');
    vi.stubEnv('EVERSTACK_API_KEY', '');
    await expect(everstack({ apiKey: 'k' }).instances.create()).rejects.toThrow(/EVERSTACK_BASE_URL/);
    await expect(everstack({ baseUrl: base }).instances.create()).rejects.toThrow(/EVERSTACK_API_KEY/);
  });

  it('refuses a maxResponseBytes that is not a positive whole number', async () => {
    for (const maxResponseBytes of [0, -1, 1.5, Number.NaN]) {
      await expect(everstack({ ...config, maxResponseBytes }).instances.getById('sbx_request_1')).rejects.toThrow(/maxResponseBytes/);
    }
  });
});

describe('create', () => {
  it('maps the standard xs size onto the small machine and nothing larger', () => {
    expect(EVERSTACK_SIZES.xs).toEqual({ size: 'small', vcpus: 1, memoryMiB: 1024 });
    expect(EVERSTACK_SIZES.md).toBeUndefined();
    const sizes = everstack(config).sizes;
    expect(sizes.resolve('xs')).toMatchObject({ status: 'supported', nativeOptions: { size: 'small' } });
    expect(sizes.resolve('md')).toMatchObject({ status: 'unsupported' });
  });

  it('sends a machine profile, labels, auto-stop and an idempotency key', () => {
    const body = createBody({ autoStopMinutes: 60 }, { size: 'medium', name: 'job', metadata: { run: 'r1', n: 2 }, templateId: 'python' } as any);
    expect(body).toMatchObject({ cpu_limit: 2, memory_mb: 2048, disk_mb: 20480, name: 'job', labels: { run: 'r1', n: '2' }, template_id: 'python', auto_stop_interval: 60 });
    expect(body.request_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(() => createBody({}, { size: 'huge' } as any)).toThrow(/Unknown Everstack size/);
  });

  it('sends no lifetime for a timeout, since sandboxes run until deleted', () => {
    expect(everstack(config).instances.lifetime).toEqual({ unbounded: true, extendable: false });
    const body = createBody({}, { timeout: 72 * 3_600_000 } as any);
    expect(Object.keys(body)).toEqual(['request_id']);
  });

  it('waits for the sandbox to start, authenticating with x-evs-api-key', async () => {
    const calls = mockFetch([
      { body: { id: 'sbx_request_1', status: 'pending' } },
      { body: { instance: { ...started, state: 'creating' } } },
      { body: { instance: started } },
    ]);
    const sandbox = await everstack(config).instances.create({ name: 'job' });
    expect(sandbox.instanceId ?? (sandbox as any).id).toBe('sbx_request_1');
    expect(calls[0]).toMatchObject({ url: `${base}/v1/sandbox`, method: 'POST', body: { name: 'job' } });
    expect(calls[0].headers['x-evs-api-key']).toBe('sk-mf-test');
    expect(calls[2].url).toBe(`${base}/v1/sandbox/instances/sbx_request_1`);
  }, 10_000);

  it('terminates a sandbox that fails to start and reports why', async () => {
    const calls = mockFetch([
      { body: { id: 'sbx_request_1', status: 'pending' } },
      { body: { instance: { ...started, state: 'error', error_reason: 'no capacity' } } },
      { body: { success: true } },
    ]);
    await expect(everstack(config).instances.create()).rejects.toThrow(/no capacity/);
    expect(calls[2]).toMatchObject({ url: `${base}/v1/sandbox/sbx_request_1/terminate`, method: 'POST' });
  });
});

describe('lookup and delete', () => {
  it('treats a destroyed sandbox as gone', async () => {
    mockFetch([{ body: { instance: { ...started, state: 'destroyed', lifecycle_state: 'deleted' } } }, { status: 404, body: { code: 5, message: 'sandbox not found' } }]);
    const sdk = everstack(config);
    expect(await sdk.instances.getById('sbx_request_1')).toBeNull();
    expect(await sdk.instances.getById('sbx_missing')).toBeNull();
  });

  it('lists only live sandboxes', async () => {
    mockFetch([{ body: { instances: [started, { ...started, id: 'sbx_old', state: 'destroyed', desired_state: 'terminated' }], total: 2 } }]);
    const rows = await everstack(config).instances.list();
    expect(rows.map((r: any) => r.instanceId ?? r.id)).toEqual(['sbx_request_1']);
  });

  it('deletes through terminate', async () => {
    const calls = mockFetch([{ body: { success: true } }]);
    await everstack(config).instances.destroy('sbx_request_1');
    expect(calls[0]).toMatchObject({ url: `${base}/v1/sandbox/sbx_request_1/terminate`, method: 'POST' });
  });

  it('maps states onto ComputeSDK status', () => {
    expect(infoStatus({ id: 'a', state: 'started' })).toBe('running');
    expect(infoStatus({ id: 'a', state: 'error' })).toBe('error');
    expect(infoStatus({ id: 'a', state: 'stopped' })).toBe('stopped');
    expect(infoStatus({ id: 'a', state: 'creating' })).toBe('stopped');
  });
});

describe('commands', () => {
  it('rebuilds stdout and stderr exactly from line frames', () => {
    const text = sse([['stdout', 'out'], ['stdout', 'no-newline'], ['stdout', ''], ['stderr', 'err'], ['stderr', ''], ['exit', '3']]);
    expect(parseCommandStream(text)).toEqual({ stdout: 'out\nno-newline\n', stderr: 'err\n', exitCode: 3 });
  });

  it('fails when the stream ends without an exit frame, or reports an error', () => {
    expect(() => parseCommandStream(sse([['stdout', 'partial']]))).toThrow(/before the command finished/);
    expect(() => parseCommandStream(sse([['error', 'VM not found']]))).toThrow(/VM not found/);
  });

  it('runs in /workspace by default, with a 5 minute default timeout', async () => {
    const calls = mockFetch([{ body: { instance: started } }, { raw: sse([['stdout', 'hi'], ['stdout', ''], ['exit', '0']]) }]);
    const instance = await connect();
    const result = await instance.runCommand('echo hi');
    expect(result).toMatchObject({ stdout: 'hi\n', stderr: '', exitCode: 0 });
    expect(calls[1]).toMatchObject({ url: `${base}/v1/sandbox/sbx_request_1/command`, body: { command: 'echo hi', cwd: '/workspace', timeout: 300_000 } });
  });

  it('passes cwd, timeout and env through', async () => {
    const calls = mockFetch([{ body: { instance: started } }, { raw: sse([['exit', '0']]) }]);
    const instance = await connect();
    await instance.runCommand('make', { cwd: '/tmp', timeout: 5_000, env: { CI: '1' } } as any);
    expect(calls[1].body).toEqual({ command: 'export CI="1"; make', cwd: '/tmp', timeout: 5_000 });
  });

  it('gives up on a command response a minute after its timeout', async () => {
    mockFetch([{ body: { instance: started } }, { raw: sse([['exit', '0']]) }]);
    const instance = await connect();
    deadlines.length = 0;
    await instance.runCommand('make', { timeout: 10_000 } as any);
    expect(deadlines).toEqual([70_000]);
  });

  it('stops reading a command result larger than maxResponseBytes', async () => {
    mockFetch([{ body: { instance: started } }, { raw: sse([['stdout', 'x'.repeat(200)], ['exit', '0']]) }]);
    const instance = await everstack({ ...config, maxResponseBytes: 100 }).instances.getById('sbx_request_1');
    await expect(instance!.runCommand('yes')).rejects.toThrow(/command output is larger than 100 bytes/);
  });

  it('caps a command at 59 minutes', async () => {
    const calls = mockFetch([{ body: { instance: started } }, { raw: sse([['exit', '0']]) }]);
    const instance = await connect();
    await instance.runCommand('make', { timeout: 72 * 3_600_000 } as any);
    expect((calls[1].body as any).timeout).toBe(3_540_000);
  });

  it('explains a command whose sandbox stopped under it', async () => {
    mockFetch([
      { body: { instance: started } },
      { raw: sse([['error', 'toolbox exec outcome unknown: read: connection timed out']]) },
      { body: { instance: { ...started, state: 'stopped' } } },
    ]);
    const instance = await connect();
    await expect(instance.runCommand('sleep 999')).rejects.toThrow(/stopped sandbox .* while the command was running/);
  });

  it('reports an API error from the command endpoint', async () => {
    mockFetch([{ body: { instance: started } }, { status: 403, body: { error: 'customer content persistence is disabled' } }]);
    const instance = await connect();
    await expect(instance.runCommand('true')).rejects.toThrow(/403.*persistence is disabled/);
  });

  it('exports env to every part of a compound command, quoted', () => {
    expect(wrapCommand('echo "$A" && echo "$A"', { A: `a b $x "q"` })).toBe('export A="a b \\$x \\"q\\""; echo "$A" && echo "$A"');
    expect(() => wrapCommand('true', { 'BAD-KEY': 'x' })).toThrow(/Invalid environment variable name/);
  });

  it('detaches background commands', () => {
    expect(wrapCommand('sleep 5', undefined, true)).toBe('nohup sh -c "sleep 5" >/dev/null 2>&1 &');
  });
});

describe('pause and resume', () => {
  it('accepts an empty success body from stop and revive', async () => {
    const calls = mockFetch([
      { body: { instance: started } },
      { body: undefined },
      { body: { instance: { ...started, state: 'stopped' } } },
      { body: undefined },
      { body: { instance: started } },
    ]);
    const instance = await connect();
    await instance.pause!();
    await instance.resume!();
    expect(calls.map((c) => `${c.method} ${c.url.replace(base, '')}`).filter((c) => c.startsWith('POST'))).toEqual([
      'POST /v1/sandbox/sbx_request_1/stop',
      'POST /v1/sandbox/sbx_request_1/revive',
    ]);
  });

  it('reports a missing sandbox', async () => {
    mockFetch([{ body: { instance: started } }, { status: 404, body: { error: 'not found' } }]);
    const instance = await connect();
    await expect(instance.pause!()).rejects.toThrow(/not found/);
  });
});

describe('templates', () => {
  it('lists the built-in templates', async () => {
    const calls = mockFetch([
      { body: { templates: [{ id: 'tpl_python', slug: 'python', name: 'Python', description: 'Python 3', image: 'ghcr.io/everstacklabs/sandbox:python', cpuLimit: 0.5, memoryMb: 512, diskMb: 20480, tags: ['python'] }, { id: 'tpl_go', slug: 'go', image: 'img:go' }], coding_agents: [] } },
    ]);
    const compute = everstack(config);
    const templates = await compute.template!.list();
    expect(calls[0]).toMatchObject({ method: 'GET', url: `${base}/v1/sandbox/templates` });
    expect(calls[0].headers['x-evs-api-key']).toBe('sk-mf-test');
    expect(templates[0]).toEqual({ id: 'tpl_python', slug: 'python', name: 'Python', description: 'Python 3', image: 'ghcr.io/everstacklabs/sandbox:python', cpu: 0.5, memoryMiB: 512, diskMiB: 20480, tags: ['python'], provider: 'everstack' });
    expect(templates[1]).toMatchObject({ id: 'tpl_go', slug: 'go', name: 'go', tags: [] });
  });

  it('applies limit to the list', async () => {
    mockFetch([{ body: { templates: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } }]);
    expect((await everstack(config).template!.list({ limit: 2 })).map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('refuses to create or delete a template', async () => {
    const compute = everstack(config);
    await expect(compute.template!.create({ name: 'mine' })).rejects.toThrow(/built in/);
    await expect(compute.template!.delete('tpl_python')).rejects.toThrow(/built in/);
  });
});

describe('files and URLs', () => {
  it('reads and writes raw bytes through the file endpoints', async () => {
    const calls = mockFetch([{ body: { instance: started } }, { status: 201, body: { status: 'uploaded' } }, { raw: 'hello\nworld' }, { status: 500, body: { error: 'file not found: /nope' } }]);
    const instance = await connect();
    await instance.filesystem.writeFile('/tmp/a b.txt', 'hello\nworld');
    expect(calls[1]).toMatchObject({ url: `${base}/v1/sandbox/sbx_request_1/files/upload?path=%2Ftmp%2Fa%20b.txt`, method: 'POST', body: 'hello\nworld' });
    expect(await instance.filesystem.readFile('/tmp/a b.txt')).toBe('hello\nworld');
    await expect(instance.filesystem.readFile('/nope')).rejects.toThrow(/file not found/);
  });

  it('reads a file up to maxResponseBytes and refuses a larger one', async () => {
    mockFetch([{ body: { instance: started } }, { raw: 'a'.repeat(16) }, { raw: 'a'.repeat(17) }]);
    const instance = await everstack({ ...config, maxResponseBytes: 16 }).instances.getById('sbx_request_1');
    expect(await instance!.filesystem.readFile('/tmp/exact')).toBe('a'.repeat(16));
    await expect(instance!.filesystem.readFile('/tmp/big')).rejects.toThrow(/File \/tmp\/big is larger than 16 bytes/);
  });

  it('refuses a file whose declared length is over maxResponseBytes before reading it', async () => {
    mockFetch([{ body: { instance: started } }, { raw: 'tiny', headers: { 'content-length': '1000' } }]);
    const instance = await everstack({ ...config, maxResponseBytes: 16 }).instances.getById('sbx_request_1');
    await expect(instance!.filesystem.readFile('/tmp/huge')).rejects.toThrow(/File \/tmp\/huge is larger than 16 bytes/);
  });

  it('returns a signed preview URL, as wss when asked', async () => {
    const calls = mockFetch([
      { body: { instance: started } },
      { body: { url: 'https://sbx-1d60496ed-3000.eu-gra-1.evs.run?_preview_token=t' } },
      { body: { url: 'https://sbx-1d60496ed-3001.eu-gra-1.evs.run?_preview_token=t' } },
    ]);
    const instance = await connect();
    expect(await instance.getUrl({ port: 3000 })).toBe('https://sbx-1d60496ed-3000.eu-gra-1.evs.run?_preview_token=t');
    expect(calls[1]).toMatchObject({ url: `${base}/v1/sandbox/instances/sbx_request_1/preview-url`, body: { port: 3000 } });
    expect(await instance.getUrl({ port: 3001, protocol: 'wss' })).toBe('wss://sbx-1d60496ed-3001.eu-gra-1.evs.run?_preview_token=t');
  });
});
