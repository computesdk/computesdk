import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GmiApiError, gmi, gmiMetadata, infoStatus } from '../index';

const DATA = 'https://ikey.us-test.sandbox.example';

type Call = { method: string; url: URL; body?: any; form?: { name: string; content: string }; headers: Record<string, string> };
type Route = (call: Call, n: number) => [number, unknown] | Promise<[number, unknown]>;

/** A fake GMI API: answers by method, host and path (`POST console.gmicloud.ai/api/v2/sandboxes`), records each call. */
function fakeApi(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const seen: Record<string, number> = {};
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const key = `${init.method} ${url.host}${url.pathname}`;
    const call: Call = { method: String(init.method), url, headers: init.headers as Record<string, string> };
    if (init.body instanceof FormData) {
      const file = init.body.get('file') as File;
      call.form = { name: file.name, content: await file.text() };
    } else if (init.body) {
      call.body = JSON.parse(String(init.body));
    }
    calls.push(call);
    seen[key] = (seen[key] ?? 0) + 1;
    const route = routes[key];
    const [status, data] = route ? await route(call, seen[key]) : [404, { code: 'Resource.NotFound', message: 'not found' }];
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  });
  const paths = () => calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`);
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls, paths };
}

const C = (method: string, path: string) => `${method} console.gmicloud.ai/api/v2${path}`;
const D = (method: string, path: string) => `${method} ikey.us-test.sandbox.example${path}`;

const ID = '3f6f0d3e-6f0a-4a2e-9c58-0d3e6f0a4a2e';
const detail = (state: string, extra: Record<string, unknown> = {}) => ({
  request_id: 'req-1',
  data: {
    id: ID,
    sandbox_key: 'ikey',
    template_id: 'tpl-1',
    idc_name: 'us-test',
    state,
    created_at: '2026-12-23T10:00:00Z',
    end_at: '2026-12-23T10:05:00Z',
    domain: 'us-test.sandbox.example',
    ...extra,
  },
});
const connected = { request_id: 'req-2', data: { id: ID, sandbox_key: 'ikey', domain: 'us-test.sandbox.example', sandbox_access_token: 'tok-1', end_at: '2026-12-23T10:05:00Z' } };
const ok = (data: unknown): Route => () => [200, data];
const done = (extra: Record<string, unknown> = {}) => ({ execution_id: 'ex-1', sandbox_id: 'ikey', status: 'succeeded', exit_code: 0, stdout: '', stderr: '', stdout_truncated: false, stderr_truncated: false, ...extra });

const ENV_KEYS = ['GMI_SANDBOX_API_KEY', 'GMI_SANDBOX_BASE_URL', 'GMI_SANDBOX_IDC_NAME', 'GMI_SANDBOX_TEMPLATE_ID'];

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('config', () => {
  it('requires an API key', async () => {
    await expect(gmi({ templateId: 'tpl-1' }).instances.create()).rejects.toThrow(/GMI_SANDBOX_API_KEY/);
  });

  it('requires a template or snapshot before calling the API', async () => {
    const api = fakeApi({});
    await expect(gmi({ apiKey: 'k', fetch: api.fetch }).instances.create()).rejects.toThrow(/GMI_SANDBOX_TEMPLATE_ID/);
    await expect(gmi({ apiKey: 'k', fetch: api.fetch }).instances.create({ templateId: 'a', snapshotId: 'b' })).rejects.toThrow(/not both/);
    expect(api.calls).toHaveLength(0);
  });

  it('reads the key, base URL, IDC and template from the environment', async () => {
    process.env.GMI_SANDBOX_API_KEY = 'env-key';
    process.env.GMI_SANDBOX_BASE_URL = 'https://gmi.example.test/api/v2/';
    process.env.GMI_SANDBOX_IDC_NAME = 'us-central-iowa16';
    process.env.GMI_SANDBOX_TEMPLATE_ID = 'tpl-env';
    const api = fakeApi({
      'POST gmi.example.test/api/v2/sandboxes': ok(detail('provisioning')),
      [`GET gmi.example.test/api/v2/sandboxes/${ID}`]: ok(detail('running')),
      [`POST gmi.example.test/api/v2/sandboxes/${ID}/connect`]: ok(connected),
    });
    await gmi({ fetch: api.fetch }).instances.create();
    expect(api.calls[0].url.href).toBe('https://gmi.example.test/api/v2/sandboxes');
    expect(api.calls[0].headers.Authorization).toBe('Bearer env-key');
    expect(api.calls[0].body).toEqual({ template_id: 'tpl-env', idc_name: 'us-central-iowa16', timeout: 300 });
  });

  it('declares lifetime, pause and command limit in metadata', () => {
    const meta = gmiMetadata();
    expect(meta.name).toBe('gmi');
    expect(meta.sandbox.lifetime).toEqual({ maxMs: 86_400_000, defaultMs: 300_000, extendable: true });
    expect(meta.sandbox.pause).toEqual({ memory: true });
    expect(meta.sandbox.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 300_000 });
  });
});

describe('instances', () => {
  it('creates a sandbox, waits until it runs and connects', async () => {
    vi.useFakeTimers();
    const api = fakeApi({
      [C('POST', '/sandboxes')]: () => [201, detail('provisioning')],
      [C('GET', `/sandboxes/${ID}`)]: (_c, n) => [200, detail(n < 3 ? 'provisioning' : 'running')],
      [C('POST', `/sandboxes/${ID}/connect`)]: ok(connected),
    });
    const made = gmi({ apiKey: 'k', fetch: api.fetch, idcName: 'us-test' }).instances.create({
      templateId: 'tpl-1',
      timeout: 90_500,
      envs: { GREETING: 'hi' },
      metadata: { job: 'j-1', attempt: 2 },
      product: 'gmi.sandbox.large',
    });
    await vi.runAllTimersAsync();
    const sandbox = await made;
    expect(sandbox.instanceId).toBe(ID);
    expect(sandbox.provider).toBe('gmi');
    expect(api.calls[0].body).toEqual({
      template_id: 'tpl-1',
      idc_name: 'us-test',
      product: 'gmi.sandbox.large',
      timeout: 91,
      env_vars: { GREETING: 'hi' },
      metadata: { job: 'j-1', attempt: '2' },
    });
    expect(api.paths().slice(-1)).toEqual([C('POST', `/sandboxes/${ID}/connect`)]);
    expect(sandbox.getInstance().connection).toEqual({ sandboxKey: 'ikey', domain: 'us-test.sandbox.example', token: 'tok-1' });
  });

  it('creates from a snapshot without a template', async () => {
    const api = fakeApi({
      [C('POST', '/sandboxes')]: () => [201, detail('provisioning')],
      [C('GET', `/sandboxes/${ID}`)]: ok(detail('running')),
      [C('POST', `/sandboxes/${ID}/connect`)]: ok(connected),
    });
    await gmi({ apiKey: 'k', fetch: api.fetch, templateId: 'tpl-default' }).instances.create({ snapshotId: 'snap-1' });
    expect(api.calls[0].body).toEqual({ snapshot_id: 'snap-1', timeout: 300 });
  });

  it('keeps polling through a rate limit while the sandbox starts', async () => {
    vi.useFakeTimers();
    const api = fakeApi({
      [C('POST', '/sandboxes')]: () => [201, detail('provisioning')],
      [C('GET', `/sandboxes/${ID}`)]: (_c, n) => (n === 1 ? [429, { code: 'Request.Throttled', message: 'Too many requests.' }] : [200, detail('running')]),
      [C('POST', `/sandboxes/${ID}/connect`)]: ok(connected),
    });
    const made = gmi({ apiKey: 'k', fetch: api.fetch }).instances.create({ templateId: 'tpl-1' });
    await vi.runAllTimersAsync();
    const sandbox = await made;
    expect(sandbox.instanceId).toBe(ID);
    expect(api.paths()).not.toContain(C('DELETE', `/sandboxes/${ID}`));
  });

  it('deletes a sandbox that failed to start and names the reason', async () => {
    const api = fakeApi({
      [C('POST', '/sandboxes')]: () => [201, detail('provisioning')],
      [C('GET', `/sandboxes/${ID}`)]: ok(detail('failed', { failure: { code: 'Parameter.Invalid', message: 'bad image' } })),
      [C('DELETE', `/sandboxes/${ID}`)]: ok({ data: { id: ID, state: 'deleted' } }),
    });
    await expect(gmi({ apiKey: 'k', fetch: api.fetch }).instances.create({ templateId: 'tpl-1' })).rejects.toThrow(/failed \(Parameter\.Invalid: bad image\)/);
    expect(api.paths().at(-1)).toBe(C('DELETE', `/sandboxes/${ID}`));
  });

  it('passes API errors through with their code', async () => {
    const api = fakeApi({
      [C('POST', '/sandboxes')]: () => [429, { code: 'Resource.QuotaExceeded', message: 'The resource quota is not enough.', request_id: 'req-9' }],
    });
    const error = await gmi({ apiKey: 'k', fetch: api.fetch }).instances.create({ templateId: 'tpl-1' }).catch((e) => e);
    expect(error).toBeInstanceOf(GmiApiError);
    expect(error).toMatchObject({ status: 429, code: 'Resource.QuotaExceeded', requestId: 'req-9' });
    expect(error.message).toMatch(/quota is not enough/);
  });

  it('returns null for unknown and deleted sandboxes and ignores deleting twice', async () => {
    const api = fakeApi({ [C('GET', '/sandboxes/gone')]: ok({ data: { id: 'gone', state: 'deleted' } }) });
    const provider = gmi({ apiKey: 'k', fetch: api.fetch });
    expect(await provider.instances.getById('nope')).toBeNull();
    expect(await provider.instances.getById('gone')).toBeNull();
    await expect(provider.instances.destroy('nope')).resolves.toBeUndefined();
  });

  it('lists every page of sandboxes', async () => {
    const page = (n: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: `sb-${n}-${i}`, state: 'running' }));
    const api = fakeApi({
      [C('GET', '/sandboxes')]: (call) => [200, { total: 130, page: Number(call.url.searchParams.get('page')), page_size: 100, items: call.url.searchParams.get('page') === '1' ? page(1, 100) : page(2, 30) }],
    });
    const list = await gmi({ apiKey: 'k', fetch: api.fetch }).instances.list();
    expect(list).toHaveLength(130);
    expect(api.calls.map((c) => c.url.search)).toEqual(['?page=1&page_size=100', '?page=2&page_size=100']);
  });
});

describe('a running sandbox', () => {
  async function running(routes: Record<string, Route> = {}) {
    const api = fakeApi({
      [C('GET', `/sandboxes/${ID}`)]: ok(detail('running')),
      [C('POST', `/sandboxes/${ID}/connect`)]: ok(connected),
      ...routes,
    });
    const found = await gmi({ apiKey: 'k', fetch: api.fetch }).instances.getById(ID);
    return { api, sandbox: found! };
  }

  it('runs a command on the data plane with cwd, env and timeout', async () => {
    const { api, sandbox } = await running({ [D('POST', '/executions')]: ok(done({ exit_code: 3, stdout: 'out', stderr: 'err', status: 'failed' })) });
    const result = await sandbox.runCommand('echo $A', { cwd: '/tmp', env: { A: '1' }, timeout: 1500 });
    expect(result).toMatchObject({ stdout: 'out', stderr: 'err', exitCode: 3 });
    const exec = api.calls.at(-1)!;
    expect(exec.url.origin).toBe(DATA);
    expect(exec.url.search).toBe('?wait=true&wait_timeout_seconds=25');
    expect(exec.headers['X-Access-Token']).toBe('tok-1');
    expect(exec.headers.Authorization).toBeUndefined();
    expect(exec.body).toEqual({ action: 'exec', parameters: { command: 'echo $A', envs: { A: '1' }, cwd: '/tmp', execution_timeout_seconds: 2 } });
  });

  it('polls a command that outlives the wait window', async () => {
    const { api, sandbox } = await running({
      [D('POST', '/executions')]: () => [202, { execution_id: 'ex-1', sandbox_id: 'ikey', status: 'running' }],
      [D('GET', '/executions/ex-1')]: (_c, n) => [200, n < 3 ? { execution_id: 'ex-1', status: 'running', exit_code: null, stdout: null, stderr: null } : done({ stdout: 'built' })],
    });
    vi.useFakeTimers();
    const pending = sandbox.runCommand('make');
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ stdout: 'built', exitCode: 0 });
    expect(api.paths().filter((p) => p === D('GET', '/executions/ex-1'))).toHaveLength(3);
  });

  it('reports a timed-out command with exit code 124 and caps the limit at an hour', async () => {
    const { api, sandbox } = await running({ [D('POST', '/executions')]: ok(done({ status: 'timed_out', exit_code: null })) });
    expect((await sandbox.runCommand('sleep 99999', { timeout: 7_200_000 })).exitCode).toBe(124);
    expect(api.calls.at(-1)?.body.parameters.execution_timeout_seconds).toBe(3600);
  });

  it('explains a command that could not start', async () => {
    const { sandbox } = await running({ [D('POST', '/executions')]: ok(done({ status: 'failed', exit_code: null, failure_reason: 'cwd_not_found' })) });
    const result = await sandbox.runCommand('ls', { cwd: '/missing' });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/cwd_not_found/);
  });

  it('detaches a background command', async () => {
    const { api, sandbox } = await running({ [D('POST', '/executions')]: ok(done()) });
    await sandbox.runCommand('python3 -m http.server "$PORT"', { background: true });
    expect(api.calls.at(-1)?.body.parameters.command).toBe('nohup sh -c "python3 -m http.server \\"\\$PORT\\"" </dev/null >/dev/null 2>&1 &');
  });

  it('connects again once when the data plane refuses the token', async () => {
    const { api, sandbox } = await running({
      [D('POST', '/executions')]: (call) => (call.headers['X-Access-Token'] === 'tok-1' ? [401, { code: 'Auth.Unauthorized', message: 'invalid token' }] : [200, done({ stdout: 'hi' })]),
      [C('POST', `/sandboxes/${ID}/connect`)]: (_c, n) => [200, { data: { ...connected.data, sandbox_access_token: `tok-${n}` } }],
    });
    expect((await sandbox.runCommand('echo hi')).stdout).toBe('hi');
    expect(api.paths().filter((p) => p.endsWith('/connect'))).toHaveLength(2);
  });

  it('gives public port URLs on the sandbox host', async () => {
    const { sandbox } = await running();
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://3000-ikey.us-test.sandbox.example');
    expect(await sandbox.getUrl({ port: 8080, protocol: 'wss' })).toBe('wss://8080-ikey.us-test.sandbox.example');
    await expect(sandbox.getUrl({ port: 3000, public: false })).rejects.toThrow(/public/);
  });

  it('reports info and maps states', async () => {
    const { sandbox } = await running();
    const info = await sandbox.getInfo();
    expect(info).toMatchObject({ id: ID, provider: 'gmi', status: 'running', metadata: { state: 'running', idcName: 'us-test', templateId: 'tpl-1', sandboxKey: 'ikey' } });
    expect(info.createdAt.toISOString()).toBe('2026-12-23T10:00:00.000Z');
    expect(infoStatus('checkpointing')).toBe('running');
    expect(infoStatus('paused')).toBe('stopped');
    expect(infoStatus('provisioning')).toBe('stopped');
    expect(infoStatus('failed')).toBe('error');
  });

  it('extends the deadline by the requested time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:03:20Z'));
    const { api, sandbox } = await running({
      [C('POST', `/sandboxes/${ID}/timeout`)]: ok({ data: { id: ID, old_end_at: '2026-12-23T10:05:00Z', new_end_at: '2026-12-23T10:06:00Z' } }),
    });
    expect((await sandbox.getExpiresAt!())?.toISOString()).toBe('2026-12-23T10:05:00.000Z');
    await sandbox.extendLifetime!(60_000);
    // 100 s were left; the new deadline is 160 s from now.
    expect(api.calls.at(-1)?.body).toEqual({ timeout: 160 });
  });

  it('extends a paused sandbox from the moment it was paused', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
    const { api, sandbox } = await running({
      [C('GET', `/sandboxes/${ID}`)]: ok(detail('paused', { paused_at: '2026-12-23T10:04:00Z' })),
      [C('POST', `/sandboxes/${ID}/timeout`)]: ok({ data: { id: ID, new_end_at: '2026-12-23T10:06:00Z' } }),
    });
    await sandbox.extendLifetime!(60_000);
    expect(api.calls.at(-1)?.body).toEqual({ timeout: 120 });
  });

  it('waits for a pause to settle, then resumes and connects again', async () => {
    let state = 'running';
    const { api, sandbox } = await running({
      [C('GET', `/sandboxes/${ID}`)]: () => [200, detail(state)],
      [C('POST', `/sandboxes/${ID}/pause`)]: () => {
        state = 'pausing';
        setTimeout(() => (state = 'paused'), 300);
        return [202, { data: { id: ID, state: 'pausing' } }];
      },
      [C('POST', `/sandboxes/${ID}/resume`)]: () => {
        state = 'resuming';
        setTimeout(() => (state = 'running'), 300);
        return [202, { data: { id: ID, state: 'resuming' } }];
      },
    });
    vi.useFakeTimers();
    const paused = sandbox.pause!().then(() => state);
    await vi.runAllTimersAsync();
    expect(await paused).toBe('paused');
    const resumed = sandbox.resume!().then(() => state);
    await vi.runAllTimersAsync();
    expect(await resumed).toBe('running');
    const lifecycle = api.paths().filter((p) => !p.startsWith('GET'));
    expect(lifecycle.slice(-3)).toEqual([C('POST', `/sandboxes/${ID}/pause`), C('POST', `/sandboxes/${ID}/resume`), C('POST', `/sandboxes/${ID}/connect`)]);
  });

  it('writes and reads files through the files API', async () => {
    const files: Record<string, string> = {};
    const { api, sandbox } = await running({
      [D('POST', '/files')]: (call) => {
        files[call.url.searchParams.get('path')!] = call.form!.content;
        return [200, [{ path: call.url.searchParams.get('path'), type: 'file' }]];
      },
      [D('GET', '/files')]: (call) => [200, files[call.url.searchParams.get('path')!]],
    });
    await sandbox.filesystem.writeFile('/home/user/a b.txt', 'héllo\n');
    const upload = api.calls.at(-1)!;
    expect(upload.url.searchParams.get('path')).toBe('/home/user/a b.txt');
    expect(upload.form).toEqual({ name: 'a b.txt', content: 'héllo\n' });
    expect(upload.headers['X-Access-Token']).toBe('tok-1');
    expect(await sandbox.filesystem.readFile('/home/user/a b.txt')).toBe('héllo\n');
  });

  it('creates the parent directory when an upload has none', async () => {
    const { api, sandbox } = await running({
      [D('POST', '/files')]: (_c, n) => (n === 1 ? [404, { code: 'Resource.NotFound', message: 'parent does not exist' }] : [200, [{ type: 'file' }]]),
      [D('POST', '/executions')]: ok(done()),
    });
    await sandbox.filesystem.writeFile('/work/new/dir/x.txt', 'x');
    expect(api.calls.find((c) => c.url.pathname === '/executions')?.body.parameters.command).toBe("mkdir -p '/work/new/dir'");
    expect(api.paths().filter((p) => p === D('POST', '/files'))).toHaveLength(2);
  });

  it('resolves a relative file path against the working directory', async () => {
    const { api, sandbox } = await running({
      [D('POST', '/executions')]: ok(done({ stdout: '/home/user\n' })),
      [D('GET', '/files')]: ok('data'),
    });
    expect(await sandbox.filesystem.readFile('notes/a.txt')).toBe('data');
    expect(api.calls.at(-1)?.url.searchParams.get('path')).toBe('/home/user/notes/a.txt');
  });
});

describe('snapshots', () => {
  const snap = (status: string, extra: Record<string, unknown> = {}) => ({
    snapshot_id: 'snap-1',
    name: 'base',
    status,
    idc_name: 'us-test',
    source_sandbox_id: ID,
    vcpu: 2,
    ram_mb: 4096,
    disk_size_mb: 20480,
    metadata: {},
    created_at: '2026-12-23T11:00:00Z',
    ...extra,
  });

  it('creates a snapshot of a sandbox', async () => {
    const api = fakeApi({ [C('POST', '/snapshots')]: () => [201, { data: snap('creating') }] });
    const provider = gmi({ apiKey: 'k', fetch: api.fetch });
    const made = await provider.snapshot!.create(ID, { name: 'base', metadata: { owner: 'ci' } });
    expect(api.calls[0].body).toEqual({ sandbox_id: ID, name: 'base', metadata: { owner: 'ci' } });
    expect(made).toMatchObject({ id: 'snap-1', provider: 'gmi', metadata: { status: 'creating', sourceSandboxId: ID } });
    expect(provider.snapshot!.capabilities).toMatchObject({ scope: 'rootfs', memory: false, destroysSource: false, fork: true, readiness: 'eventual' });
  });

  it('lists snapshots of a sandbox and skips ones being deleted', async () => {
    const api = fakeApi({
      [C('GET', '/snapshots')]: () => [200, { total: 2, page: 1, page_size: 100, items: [snap('ready'), snap('deleting', { snapshot_id: 'snap-2' })] }],
    });
    const list = await gmi({ apiKey: 'k', fetch: api.fetch }).snapshot!.list({ instanceId: ID });
    expect(list.map((s) => s.id)).toEqual(['snap-1']);
    expect(api.calls[0].url.searchParams.get('source_sandbox_id')).toBe(ID);
  });

  it('waits until a snapshot is ready and fails on an error', async () => {
    vi.useFakeTimers();
    const api = fakeApi({
      [C('GET', '/snapshots/snap-1')]: (_c, n) => [200, { data: snap(n < 3 ? 'creating' : 'ready') }],
      [C('GET', '/snapshots/snap-2')]: ok({ data: snap('error', { snapshot_id: 'snap-2', failure_code: 'Snapshot.ProviderCreateFailed' }) }),
    });
    const provider = gmi({ apiKey: 'k', fetch: api.fetch });
    const ready = provider.snapshot!.waitUntilReady!('snap-1');
    await vi.runAllTimersAsync();
    await expect(ready).resolves.toBeUndefined();
    await expect(provider.snapshot!.waitUntilReady!('snap-2')).rejects.toThrow(/Snapshot\.ProviderCreateFailed/);
  });

  it('ignores deleting a snapshot twice', async () => {
    const api = fakeApi({});
    await expect(gmi({ apiKey: 'k', fetch: api.fetch }).snapshot!.delete('snap-1')).resolves.toBeUndefined();
  });
});
