import { beforeEach, describe, expect, it, vi } from 'vitest';

import { infoStatus, pcplace, PCPLACE_SIZE_TYPES, pcplaceMetadata, PcplaceApiError } from '../index';

type Call = { method: string; url: string; body?: any; auth?: string };

/** A fake PC Place API: answers by method and path, records each call. */
function fakeApi(routes: Record<string, (body: any, n: number) => [number, unknown]>) {
  const calls: Call[] = [];
  const seen: Record<string, number> = {};
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const key = `${init.method} ${path}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), url, body, auth: (init.headers as Record<string, string>).Authorization });
    seen[key] = (seen[key] ?? 0) + 1;
    const route = routes[key];
    const [status, data] = route ? route(body, seen[key]) : [404, { error: 'not found' }];
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

const view = (state: string, extra: Record<string, unknown> = {}) => ({
  name: 'my-box',
  size: '4gb',
  cpus: 2,
  state,
  desktop: 'https://my-box.on.pc.place',
  created: '2026-12-17T10:00:00',
  ...extra,
});

const ok = (data: unknown) => (): [number, unknown] => [200, data];

describe('config', () => {
  beforeEach(() => {
    delete process.env.PCPLACE_API_KEY;
    delete process.env.PCPLACE_API_URL;
  });

  it('requires an API token', async () => {
    await expect(pcplace({}).instances.create()).rejects.toThrow(/PCPLACE_API_KEY/);
  });

  it('reads the token and URL from the environment', async () => {
    process.env.PCPLACE_API_KEY = 'pcp_env';
    process.env.PCPLACE_API_URL = 'https://api.example.test/';
    const api = fakeApi({ 'GET /v1/pcs': ok({ pcs: [] }) });
    await pcplace({ fetch: api.fetch }).instances.list();
    expect(api.calls[0].url).toBe('https://api.example.test/v1/pcs');
    expect(api.calls[0].auth).toBe('Bearer pcp_env');
  });
});

describe('sizes', () => {
  it('maps classes to the smallest PC Place size with enough vCPU', () => {
    expect(PCPLACE_SIZE_TYPES.xs?.size).toBe('1gb');
    expect(PCPLACE_SIZE_TYPES.md?.size).toBe('4gb');
    expect(PCPLACE_SIZE_TYPES.lg?.size).toBe('16gb');
    expect(PCPLACE_SIZE_TYPES['2xl']).toBeUndefined();
  });

  it('sends the size for a sizeClass', async () => {
    const api = fakeApi({
      'POST /v1/pcs': ok({ name: 'my-box', state: 'creating' }),
      'GET /v1/pcs/my-box': ok(view('running', { size: '16gb' })),
    });
    await pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create({ sizeClass: 'lg' });
    expect(api.calls[0].body).toEqual({ size: '16gb' });
  });

  it('refuses sizes PC Place lacks', async () => {
    const api = fakeApi({});
    await expect(pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create({ sizeClass: '3xl' })).rejects.toThrow();
    expect(api.calls).toHaveLength(0);
  });

  it('declares lifetime, pause and command limit in metadata', () => {
    const meta = pcplaceMetadata();
    expect(meta.name).toBe('pcplace');
    expect(meta.sandbox.lifetime).toMatchObject({ unbounded: true });
    expect(meta.sandbox.pause).toEqual({ memory: true });
    expect(meta.sandbox.commandLimit).toEqual({ maxMs: 270_000, defaultMs: 60_000 });
  });
});

describe('instances', () => {
  it('creates a PC and waits until it is running', async () => {
    vi.useFakeTimers();
    try {
      const api = fakeApi({
        'POST /v1/pcs': ok({ name: 'my-box', state: 'creating' }),
        'GET /v1/pcs/my-box': (_b, n) => [200, view(n < 3 ? 'creating' : 'running')],
        'POST /v1/pcs/my-box/exec': ok({ exit_code: 0, timed_out: false, stdout: '', stderr: '' }),
      });
      const provider = pcplace({ apiKey: 'pcp_x', fetch: api.fetch, size: '2gb' });
      const made = provider.instances.create({ name: 'my-box', envs: { GREETING: 'hi "there"' } });
      await vi.runAllTimersAsync();
      const instance = await made;
      expect(instance.instanceId).toBe('my-box');
      expect(api.calls[0].body).toEqual({ size: '2gb', name: 'my-box' });
      const env = api.calls.find((c) => c.url.endsWith('/exec'))!;
      expect(env.body.command).toBe('cat >> ~/.profile');
      expect(env.body.stdin).toContain('export GREETING="hi \\"there\\""');
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes a PC that failed to be made', async () => {
    const api = fakeApi({
      'POST /v1/pcs': ok({ name: 'my-box', state: 'creating' }),
      'GET /v1/pcs/my-box': ok(view('failed', { error: 'out of disk' })),
      'DELETE /v1/pcs/my-box': ok({ name: 'my-box', deleted: true }),
    });
    await expect(pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create()).rejects.toThrow(/out of disk/);
    expect(api.calls.at(-1)?.method).toBe('DELETE');
  });

  it('deletes the PC when its environment cannot be set', async () => {
    const api = fakeApi({
      'POST /v1/pcs': ok({ name: 'my-box', state: 'creating' }),
      'GET /v1/pcs/my-box': ok(view('running')),
      'POST /v1/pcs/my-box/exec': ok({ exit_code: 1, timed_out: false, stdout: '', stderr: 'disk full' }),
      'DELETE /v1/pcs/my-box': ok({ name: 'my-box', deleted: true }),
    });
    await expect(pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create({ envs: { A: '1' } })).rejects.toThrow(/disk full/);
    expect(api.calls.at(-1)?.method).toBe('DELETE');
  });

  it('names a PC it could not delete yet', async () => {
    const api = fakeApi({
      'POST /v1/pcs': ok({ name: 'my-box', state: 'creating' }),
      'GET /v1/pcs/my-box': ok(view('creating')),
      'DELETE /v1/pcs/my-box': () => [409, { error: 'my-box is still being made' }],
    });
    await expect(pcplace({ apiKey: 'pcp_x', fetch: api.fetch, readyTimeoutMs: 1 }).instances.create()).rejects.toThrow(/destroy\('my-box'\)/);
  });

  it('passes the pay link when the account needs a card', async () => {
    const api = fakeApi({ 'POST /v1/pcs': () => [402, { error: 'add a card first', pay_url: 'https://pc.place/api/pay?c=abc' }] });
    const error = await pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String(error.message)).toMatch(/add a card first/);
  });

  it('checks env names before making a PC', async () => {
    const api = fakeApi({});
    await expect(pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create({ envs: { 'BAD-NAME': '1' } })).rejects.toThrow(/BAD-NAME/);
    expect(api.calls).toHaveLength(0);
  });

  it('refuses templates and snapshots', async () => {
    const api = fakeApi({});
    await expect(pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.create({ templateId: 'x' })).rejects.toThrow(/templates/);
  });

  it('returns null for an unknown PC and ignores deleting one twice', async () => {
    const api = fakeApi({});
    const provider = pcplace({ apiKey: 'pcp_x', fetch: api.fetch });
    expect(await provider.instances.getById('nope')).toBeNull();
    await expect(provider.instances.destroy('nope')).resolves.toBeUndefined();
  });

  it('lists PCs', async () => {
    const api = fakeApi({ 'GET /v1/pcs': ok({ pcs: [view('running'), view('paused', { name: 'other', desktop: 'https://other.on.pc.place' })] }) });
    const list = await pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.list();
    expect(list.map((s) => s.instanceId)).toEqual(['my-box', 'other']);
  });
});

describe('a running PC', () => {
  async function connected(routes: Record<string, (body: any, n: number) => [number, unknown]> = {}) {
    const api = fakeApi({ 'GET /v1/pcs/my-box': ok(view('running', { host_name: 'pc-7f3a', desktop: 'https://pc-7f3a.on.pc.place' })), ...routes });
    const instance = await pcplace({ apiKey: 'pcp_x', fetch: api.fetch }).instances.getById('my-box');
    return { api, instance: instance! };
  }

  it('runs a command with cwd, env and timeout', async () => {
    const { api, instance } = await connected({
      'POST /v1/pcs/my-box/exec': ok({ exit_code: 3, timed_out: false, stdout: 'out', stderr: 'err' }),
    });
    const result = await instance.runCommand('echo $A', { cwd: '/tmp', env: { A: '1' }, timeout: 1500 });
    expect(result).toMatchObject({ stdout: 'out', stderr: 'err', exitCode: 3 });
    expect(api.calls.at(-1)?.body).toEqual({ command: 'export A="1"\necho $A', timeout: 2, cwd: '/tmp' });
  });

  it('reports a timed-out command with exit code 124', async () => {
    const { instance } = await connected({ 'POST /v1/pcs/my-box/exec': ok({ exit_code: null, timed_out: true, stdout: '', stderr: '' }) });
    expect((await instance.runCommand('sleep 999')).exitCode).toBe(124);
  });

  it('caps a command at 270 s and reports a killed one as a failure', async () => {
    const { api, instance } = await connected({ 'POST /v1/pcs/my-box/exec': ok({ exit_code: null, timed_out: false, stdout: '', stderr: '' }) });
    expect((await instance.runCommand('make', { timeout: 900_000 })).exitCode).toBe(1);
    expect(api.calls.at(-1)?.body.timeout).toBe(270);
  });

  it('detaches a background command', async () => {
    const { api, instance } = await connected({ 'POST /v1/pcs/my-box/exec': ok({ exit_code: 0, timed_out: false, stdout: '', stderr: '' }) });
    await instance.runCommand('python3 -m http.server 8000', { background: true });
    expect(api.calls.at(-1)?.body.command).toBe('setsid nohup bash -lc "python3 -m http.server 8000" </dev/null >/dev/null 2>&1 &');
  });

  it('throws when the API refuses a command', async () => {
    const { instance } = await connected({ 'POST /v1/pcs/my-box/exec': () => [409, { error: 'my-box is paused: start it first' }] });
    await expect(instance.runCommand('ls')).rejects.toBeInstanceOf(PcplaceApiError);
  });

  it('gives public port URLs on the PC host', async () => {
    const { instance } = await connected();
    expect(await instance.getUrl({ port: 3000 })).toBe('https://3000-pc-7f3a.on.pc.place');
    expect(await instance.getUrl({ port: 8080, protocol: 'wss' })).toBe('wss://8080-pc-7f3a.on.pc.place');
  });

  it('maps states', () => {
    expect(infoStatus('running')).toBe('running');
    expect(infoStatus('paused')).toBe('stopped');
    expect(infoStatus('creating')).toBe('stopped');
    expect(infoStatus('failed')).toBe('error');
  });

  it('writes and reads files through exec', async () => {
    const { api, instance } = await connected({
      'POST /v1/pcs/my-box/exec': (b) => [200, { exit_code: 0, timed_out: false, stdout: b.command.includes('base64') ? Buffer.from('héllo').toString('base64') : '', stderr: '' }],
    });
    await instance.filesystem.writeFile('/home/pc/a b.txt', 'héllo');
    expect(api.calls.at(-1)?.body).toMatchObject({ command: 'mkdir -p -- "$(dirname -- "/home/pc/a b.txt")" && cat > "/home/pc/a b.txt"', stdin: 'héllo' });
    expect(await instance.filesystem.readFile('/home/pc/a b.txt')).toBe('héllo');
    expect(api.calls.at(-1)?.body.command).toContain('base64 -w0 -- "$f"');
  });

  it('lists a directory', async () => {
    const { instance } = await connected({ 'POST /v1/pcs/my-box/exec': ok({ exit_code: 0, timed_out: false, stdout: 'd\t4096\tsrc\0f\t12\tREADME.md\0', stderr: '' }) });
    expect(await instance.filesystem.readdir('/home/pc')).toEqual([
      { name: 'src', type: 'directory', size: 4096 },
      { name: 'README.md', type: 'file', size: 12 },
    ]);
  });

  it('pauses and resumes', async () => {
    let started = false;
    let agentUp = false;
    const { api, instance } = await connected({
      'POST /v1/pcs/my-box/pause': ok(view('paused')),
      'POST /v1/pcs/my-box/start': () => {
        started = true;
        return [200, view('running')];
      },
      // Right after a resume the PC's agent needs a moment before it runs commands.
      'POST /v1/pcs/my-box/exec': () => {
        if (started && !agentUp) {
          agentUp = true;
          return [200, { exit_code: 255, timed_out: false, stdout: '', stderr: "Error: VM agent isn't currently running" }];
        }
        return [200, { exit_code: 0, timed_out: false, stdout: '', stderr: '' }];
      },
    });
    vi.useFakeTimers();
    try {
      await instance.pause!();
      const resumed = instance.resume!();
      await vi.runAllTimersAsync();
      await resumed;
    } finally {
      vi.useRealTimers();
    }
    const paths = api.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    expect(paths.slice(paths.indexOf('POST /v1/pcs/my-box/pause'))).toEqual([
      'POST /v1/pcs/my-box/pause',
      'POST /v1/pcs/my-box/start',
      'POST /v1/pcs/my-box/exec',
      'POST /v1/pcs/my-box/exec',
    ]);
  });
});
