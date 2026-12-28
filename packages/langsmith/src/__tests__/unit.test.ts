/**
 * Runs the real `langsmith` SDK against a fake API behind `fetch`, so the tests cover the requests the adapter sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { langsmith, langsmithMetadata } from '../index';
import type { LangSmithConfig, LangSmithTemplateOptions } from '../index';

const API = 'https://ls.example.com';
const DATAPLANE = 'https://dataplane.example.com/sb';
const ID = '0190a000-0000-7000-8000-000000000001';
const SNAPSHOT_ID = '0190a000-0000-7000-8000-0000000000aa';

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: any;
}
type Reply = Response | Error;
type Handler = (call: Call) => Reply | Promise<Reply> | undefined;

let calls: Call[];
let handler: Handler;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const failure = (status: number, error: string, message: string) => json({ detail: { error, message } }, status);
const box = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'box-1',
  status: 'ready',
  dataplane_url: DATAPLANE,
  created_at: '2026-01-02T03:04:05Z',
  ...extra,
});

/** A command's output as LangSmith streams it. */
function stream(output: { stdout?: string; stderr?: string; exitCode?: number }): Response {
  const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const out = (name: string, text?: string) => (text ? event(name, { offset: 0, data: btoa(text) }) : '');
  return new Response(
    event('started', { command_id: 'c1', pid: 7 }) +
      out('stdout', output.stdout) +
      out('stderr', output.stderr) +
      event('exit', { exit_code: output.exitCode ?? 0 }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

const provider = (config: LangSmithConfig = {}) => langsmith({ apiKey: 'key-1', endpoint: API, ...config });
const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.url.pathname === path);
const BOXES = '/api/v2/sandboxes/boxes';

beforeEach(() => {
  calls = [];
  handler = () => undefined;
  for (const name of ['LANGSMITH_API_KEY', 'LANGCHAIN_API_KEY', 'LANGSMITH_ENDPOINT', 'LANGCHAIN_ENDPOINT', 'LANGSMITH_WORKSPACE_ID']) {
    vi.stubEnv(name, '');
    delete process.env[name];
  }
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const text = typeof init?.body === 'string' ? init.body : await request?.clone().text();
    const call: Call = {
      method: init?.method ?? request?.method ?? 'GET',
      url: new URL(request?.url ?? String(input)),
      headers: new Headers(init?.headers ?? request?.headers),
      body: text ? JSON.parse(text) : init?.body,
    };
    calls.push(call);
    const reply = await handler(call);
    if (reply instanceof Error) throw reply;
    if (reply) return reply;
    if (call.method === 'POST' && call.url.pathname === BOXES) return json(box(), 201);
    if (call.method === 'GET' && call.url.pathname === `${BOXES}/${ID}`) return json(box());
    if (call.method === 'DELETE') return new Response(null, { status: 204 });
    if (call.url.pathname.endsWith('/execute/stream/start')) return stream({ stdout: 'ok\n' });
    throw new Error(`Unexpected request: ${call.method} ${call.url}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('configuration', () => {
  it('asks for an API key before any request', async () => {
    await expect(langsmith({}).instances.create()).rejects.toThrow('Missing LangSmith API key');
    expect(calls).toEqual([]);
  });

  it('reads the key, endpoint and workspace from the environment', async () => {
    vi.stubEnv('LANGSMITH_API_KEY', 'env-key');
    vi.stubEnv('LANGSMITH_ENDPOINT', 'https://env.example.com');
    vi.stubEnv('LANGSMITH_WORKSPACE_ID', 'ws-1');
    await langsmith({}).instances.create();
    expect(calls[0].url.origin).toBe('https://env.example.com');
    expect(calls[0].headers.get('x-api-key')).toBe('env-key');
    expect(calls[0].headers.get('x-tenant-id')).toBe('ws-1');
  });

  it("uses the SDK's default endpoint when none is set", async () => {
    await langsmith({ apiKey: 'key-1' }).instances.create();
    expect(calls[0].url.href).toBe(`https://api.smith.langchain.com${BOXES}`);
  });
});

describe('create', () => {
  it('sends one request and no polling', async () => {
    const sandbox = await provider().instances.create();
    expect(sandbox.instanceId).toBe(ID);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      wait_for_ready: true,
      timeout: 120,
      name: expect.stringMatching(/^computesdk-[0-9a-f-]{36}$/),
    });
  });

  it('maps ComputeSDK and LangSmith options', async () => {
    await provider({ readyTimeoutMs: 45_500 }).instances.create({
      name: 'mine',
      vcpus: 2,
      memoryMiB: 8192,
      diskMiB: 32_768,
      envs: { A: '1' },
      metadata: { team: 'x', run: 3 },
      ephemeral: true,
      idleTtlSeconds: 300,
      deleteAfterStopSeconds: 3600,
      timeout: 60_000,
    });
    expect(calls[0].body).toEqual({
      wait_for_ready: true,
      timeout: 46,
      name: 'mine',
      vcpus: 2,
      mem_bytes: 8 * 1024 ** 3,
      fs_capacity_bytes: 32 * 1024 ** 3,
      run_config: { env_vars: { A: '1' } },
      labels: { team: 'x', run: '3' },
      persistent: false,
      idle_ttl_seconds: 300,
      delete_after_stop_seconds: 3600,
    });
  });

  it('boots from a snapshot or template by id or name', async () => {
    await provider().instances.create({ snapshotId: SNAPSHOT_ID });
    await provider().instances.create({ templateId: 'python:v2' });
    expect(calls[0].body.snapshot_id).toBe(SNAPSHOT_ID);
    expect(calls[0].body.snapshot_name).toBeUndefined();
    expect(calls[1].body.snapshot_name).toBe('python:v2');
    expect(calls[1].body.snapshot_id).toBeUndefined();
  });

  it('refuses options it cannot honor before any request', async () => {
    await expect(provider().instances.create({ image: 'node:22' })).rejects.toThrow('template.create');
    await expect(provider().instances.create({ volumes: [{ volume: 'v', mountPath: '/v' }] })).rejects.toThrow('volumes');
    await expect(provider().instances.create({ snapshotId: SNAPSHOT_ID, templateId: 't' })).rejects.toThrow('not both');
    expect(calls).toEqual([]);
  });

  it('returns the sandbox a create made when its answer was lost', async () => {
    handler = ({ method, url }) => {
      if (method === 'POST') return failure(409, 'AlreadyExists', 'sandbox already exists');
      if (url.pathname.startsWith(`${BOXES}/computesdk-`)) return json(box({ name: url.pathname.split('/').pop() }));
      return undefined;
    };
    expect((await provider().instances.create()).instanceId).toBe(ID);
  });

  it('deletes a sandbox that never became ready', async () => {
    handler = ({ method, url }) => {
      if (method === 'POST') return failure(408, 'Timeout', 'not ready in time');
      if (url.pathname.startsWith(`${BOXES}/computesdk-`)) return json(box({ status: 'provisioning' }));
      return undefined;
    };
    await expect(provider().instances.create()).rejects.toThrow('not ready in time');
    expect(sent('DELETE', `${BOXES}/${ID}`)).toHaveLength(1);
  });

  it("never looks up a caller's own name, or a create LangSmith refused", async () => {
    handler = () => failure(409, 'AlreadyExists', 'sandbox already exists');
    await expect(provider().instances.create({ name: 'mine' })).rejects.toThrow('already exists');
    handler = () => failure(429, 'QuotaExceeded', 'Sandbox CPU quota exceeded');
    await expect(provider().instances.create()).rejects.toThrow('CPU quota exceeded');
    expect(calls).toHaveLength(2);
  });

  it('maps standard sizes', async () => {
    const compute = provider();
    await compute.instances.create({ sizeClass: 'xl' });
    expect(calls[0].body).toMatchObject({ vcpus: 8, mem_bytes: 16 * 1024 ** 3 });
    expect(compute.sizes.list().map((size) => (size.status === 'supported' ? size.resolved : size.status))).toEqual([
      { vcpus: 1, memoryMiB: 2048 },
      { vcpus: 1, memoryMiB: 2048 },
      { vcpus: 2, memoryMiB: 4096 },
      { vcpus: 4, memoryMiB: 8192 },
      { vcpus: 8, memoryMiB: 16384 },
      { vcpus: 16, memoryMiB: 32768 },
      'unsupported',
    ]);
  });
});

describe('getById, list and destroy', () => {
  it('returns null for a sandbox that is gone', async () => {
    handler = () => failure(404, 'NotFound', 'no such sandbox');
    expect(await provider().instances.getById(ID)).toBeNull();
    handler = () => json(box({ status: 'deleting' }));
    expect(await provider().instances.getById(ID)).toBeNull();
  });

  it('does not touch a stopped sandbox beyond reading it', async () => {
    handler = () => json(box({ status: 'stopped' }));
    const sandbox = await provider().instances.getById(ID);
    expect((await sandbox!.getInfo()).status).toBe('stopped');
    expect(calls.every((c) => c.method === 'GET' && c.url.origin === API)).toBe(true);
  });

  it('lists every page and can run commands on the results', async () => {
    const ids = Array.from({ length: 12 }, (_, n) => `0190a000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`);
    handler = ({ url, method }) => {
      if (method !== 'GET') return undefined;
      if (url.pathname === BOXES) {
        const second = url.searchParams.get('cursor') === 'next';
        const page = second ? ids.slice(10) : ids.slice(0, 10);
        return json({ items: page.map((id) => box({ id })), next_cursor: second ? null : 'next' });
      }
      const id = url.pathname.split('/').pop()!;
      return id === ids[3] ? failure(404, 'NotFound', 'gone') : json(box({ id }));
    };
    const listed = await provider().instances.list();
    expect(listed.map((s) => s.instanceId)).toEqual(ids.filter((_, n) => n !== 3));
    expect((await listed[0].runCommand('true')).stdout).toBe('ok\n');
    expect(calls.at(-1)!.headers.get('x-api-key')).toBe('key-1');
  });

  it('destroys by id and accepts one already gone', async () => {
    const compute = provider();
    await compute.instances.destroy(ID);
    expect(sent('DELETE', `${BOXES}/${ID}`)).toHaveLength(1);
    handler = () => failure(404, 'NotFound', 'gone');
    await compute.instances.destroy(ID);
    handler = () => failure(403, 'Forbidden', 'not yours');
    await expect(compute.instances.destroy(ID)).rejects.toThrow('not yours');
  });
});

describe('commands', () => {
  const start = () => calls.filter((c) => c.url.pathname.endsWith('/execute/stream/start')).at(-1)!.body;

  it('returns output and exit code, and streams it', async () => {
    const sandbox = await provider().instances.create();
    handler = () => stream({ stdout: 'out é\n', stderr: 'err\n', exitCode: 3 });
    const chunks: string[] = [];
    const result = await sandbox.runCommand('cmd', { onStdout: (d) => chunks.push(d), onStderr: (d) => chunks.push(d) });
    expect(result).toMatchObject({ stderr: 'err\n', exitCode: 3 });
    expect(chunks).toEqual([result.stdout, 'err\n']);
  });

  it('sends cwd, env, timeout and shell, and no timeout by default', async () => {
    const sandbox = await provider({ shell: '/bin/sh' }).instances.create();
    await sandbox.runCommand('ls');
    expect(start()).toMatchObject({ command: 'ls', shell: '/bin/sh', timeout_seconds: 0 });
    expect(start().run_config).toBeUndefined();
    await sandbox.runCommand('ls', { cwd: '/tmp', env: { A: 'b c' }, timeout: 1500 });
    expect(start()).toMatchObject({ timeout_seconds: 2, run_config: { work_dir: '/tmp', env_vars: { A: 'b c' } } });
  });

  it('reports a command killed at its timeout as 124, and only that', async () => {
    const sandbox = await provider().instances.create();
    handler = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1050));
      return stream({ stdout: 'partial', exitCode: -1 });
    };
    expect(await sandbox.runCommand('sleep 60', { timeout: 1000 })).toMatchObject({ stdout: 'partial', exitCode: 124 });
    handler = () => stream({ exitCode: 137 });
    expect((await sandbox.runCommand('killed', { timeout: 60_000 })).exitCode).toBe(137);
  });

  it('leaves a background command running with its output discarded', async () => {
    const sandbox = await provider().instances.create();
    expect(await sandbox.runCommand('server', { background: true })).toMatchObject({ stdout: '', exitCode: 0 });
    expect(start()).toMatchObject({ command: 'exec >/dev/null 2>&1\nserver', idle_timeout_seconds: -1, timeout_seconds: 0 });
  });
});

describe('port URLs', () => {
  it('returns a token link and refuses what LangSmith cannot do', async () => {
    const sandbox = await provider().instances.create();
    handler = () => json({ browser_url: 'https://x--3000.example.dev/_svc/auth?token=t', service_url: 'https://x', token: 't' });
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://x--3000.example.dev/_svc/auth?token=t');
    expect(calls.at(-1)!.body).toEqual({ port: 3000, expires_in_seconds: 86_400 });
    await expect(sandbox.getUrl({ port: 3000, public: true })).rejects.toThrow('cannot be public');
    await expect(sandbox.getUrl({ port: 3000, protocol: 'wss' })).rejects.toThrow('https only');
  });
});

describe('pause and resume', () => {
  it('stops a running sandbox once and starts it again', async () => {
    const sandbox = await provider().instances.create();
    let status = 'ready';
    handler = ({ method, url }) => {
      if (url.pathname.endsWith('/stop')) {
        status = 'stopped';
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/start')) {
        status = 'ready';
        return json(box(), 202);
      }
      return method === 'GET' ? json(box({ status })) : undefined;
    };
    await sandbox.pause!();
    await sandbox.pause!();
    expect(calls.filter((c) => c.url.pathname.endsWith('/stop'))).toHaveLength(1);
    await sandbox.resume!();
    expect((await sandbox.getInfo()).status).toBe('running');
  });
});

describe('files', () => {
  it('uses the file endpoints to read and write', async () => {
    const sandbox = await provider().instances.create();
    let form: FormData | undefined;
    handler = ({ url, body }) => {
      if (url.pathname.endsWith('/upload')) {
        form = body;
        return json({});
      }
      return url.searchParams.get('path') === '/a b.txt' ? new Response('héllo') : failure(404, 'FileNotFound', 'no such file');
    };
    await sandbox.filesystem.writeFile('/a b.txt', 'héllo');
    expect(await (form!.get('file') as File).text()).toBe('héllo');
    expect(await sandbox.filesystem.readFile('/a b.txt')).toBe('héllo');
    await expect(sandbox.filesystem.readFile('/none')).rejects.toThrow('no such file');
  });

  it('uses /bin/sh for the rest', async () => {
    const sandbox = await provider().instances.create();
    handler = () => stream({ stdout: 'no\n' });
    expect(await sandbox.filesystem.exists('/none')).toBe(false);
    expect(calls.at(-1)!.body.shell).toBe('/bin/sh');
  });
});

describe('snapshots and templates', () => {
  const snapshot = (extra: Record<string, unknown>) => ({
    id: SNAPSHOT_ID,
    name: 'snap',
    status: 'ready',
    fs_capacity_bytes: 16 * 1024 ** 3,
    created_at: '2026-01-02T03:04:05Z',
    ...extra,
  });

  it('captures a snapshot and waits until it is ready', async () => {
    let status = 'building';
    handler = ({ method }) => {
      if (method === 'POST') return json(snapshot({ status }), 202);
      status = 'ready';
      return json(snapshot({ status, source_sandbox_id: ID }));
    };
    const made = await provider().snapshot!.create(ID, { name: 'snap' });
    expect(calls[0].url.pathname).toBe(`${BOXES}/${ID}/snapshot`);
    expect(calls[0].body).toEqual({ name: 'snap' });
    expect(made).toMatchObject({ id: SNAPSHOT_ID, provider: 'langsmith', metadata: { sourceSandboxId: ID, diskMiB: 16_384 } });
  });

  it('builds a template from an image', async () => {
    handler = ({ method }) => json(snapshot({ docker_image: 'node:22' }), method === 'POST' ? 202 : 200);
    const compute = provider();
    const options: LangSmithTemplateOptions = { name: 'node', image: 'node:22' };
    await compute.template!.create(options);
    expect(calls[0].body).toEqual({ name: 'node', docker_image: 'node:22', fs_capacity_bytes: 16 * 1024 ** 3 });
    await expect(compute.template!.create({ name: 'node' })).rejects.toThrow('image');
  });

  it('lists all pages, captured and built apart, without system snapshots', async () => {
    const rows = [
      ...Array.from({ length: 499 }, (_, n) => snapshot({ id: `built-${n}`, docker_image: 'x' })),
      snapshot({ id: 'system', name: 'system/default' }),
      snapshot({ id: 'mine', source_sandbox_id: ID }),
      snapshot({ id: 'other', source_sandbox_id: 'someone' }),
    ];
    handler = ({ url }) => {
      const offset = Number(url.searchParams.get('offset'));
      return json({ snapshots: rows.slice(offset, offset + Number(url.searchParams.get('limit'))) });
    };
    const compute = provider();
    expect((await compute.snapshot!.list()).map((s) => s.id)).toEqual(['mine', 'other']);
    expect((await compute.snapshot!.list({ instanceId: ID })).map((s) => s.id)).toEqual(['mine']);
    expect(await compute.template!.list()).toHaveLength(499);
    expect(await compute.template!.list({ limit: 2 })).toHaveLength(2);
  });
});

it('publishes the same declarations without the SDK', () => {
  const { sandbox, name } = langsmithMetadata();
  const compute = provider();
  expect(name).toBe(compute.name);
  expect(sandbox.lifetime).toEqual(compute.sandbox.lifetime);
  expect(sandbox.pause).toEqual(compute.sandbox.pause);
  expect(sandbox.commandLimit).toEqual(compute.sandbox.commandLimit);
});
