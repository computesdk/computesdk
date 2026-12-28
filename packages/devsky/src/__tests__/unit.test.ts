import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEVSKY_SIZES,
  DEVSKY_UPLOAD_MAX_BYTES,
  devsky,
  devskyMetadata,
  infoStatus,
  wrapCommand,
  DevskyApiError,
} from '../index';

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
};

function mockFetch(responses: Array<{ status?: number; body?: unknown }>) {
  const calls: Call[] = [];
  const queue = [...responses];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const raw = init.body;
      let body: unknown = raw;
      if (typeof raw === 'string') {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      // The framework probes for an egress router pointer after getById; this
      // adapter has no such router, so answer that probe outside the queue.
      if (String(url).endsWith('/exec') && typeof (body as { command?: unknown } | null)?.command === 'string'
        && (body as { command: string }).command.includes('computesdk-egress')) {
        return new Response(JSON.stringify({ ok: true, output: '', exit_code: 1 }), { status: 200 });
      }
      calls.push({
        url: String(url),
        method: init.method ?? 'GET',
        headers: (init.headers ?? {}) as Record<string, string>,
        body,
      });
      const next = queue.shift() ?? { status: 200, body: {} };
      return new Response(next.body === undefined ? '' : JSON.stringify(next.body), { status: next.status ?? 200 });
    }),
  );
  return calls;
}

const config = { apiKey: 'dv_sk_test', baseUrl: 'https://devsky.test/api/agent/' };
const base = 'https://devsky.test/api/agent';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Devsky config and metadata', () => {
  it('requires an API key and supports the environment fallback', async () => {
    vi.stubEnv('DEVSKY_API_KEY', '');
    mockFetch([]);
    await expect(devsky({}).instances.list()).rejects.toThrow(/DEVSKY_API_KEY/);

    vi.stubEnv('DEVSKY_API_KEY', 'dv_sk_env');
    vi.stubEnv('DEVSKY_BASE_URL', 'https://env.devsky.test/api/agent/');
    const calls = mockFetch([{ body: { ok: true, sandboxes: [] } }]);
    await devsky({}).instances.list();
    expect(calls[0]).toMatchObject({
      url: 'https://env.devsky.test/api/agent/sandboxes',
      headers: { Authorization: 'Bearer dv_sk_env' },
    });
  });

  it('rejects invalid default sizes and egress modes before networking', async () => {
    const calls = mockFetch([]);
    await expect(devsky({ ...config, size: 'giant' as never }).instances.create()).rejects.toThrow(/Unknown Devsky size/);
    await expect(devsky({ ...config, egress: 'closed' as never }).instances.create()).rejects.toThrow(/Unknown Devsky egress/);
    expect(calls).toHaveLength(0);
  });

  it('declares the four fixed sizes and maps lg/xl/2xl/3xl onto them', () => {
    expect(Object.keys(DEVSKY_SIZES)).toEqual(['lg', 'xl', '2xl', '3xl']);
    const sizes = devsky(config).sizes;
    expect(sizes.resolve('lg')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'small' },
      resolved: { vcpus: 4, memoryMiB: 8192, diskMiB: 30720 },
    });
    expect(sizes.resolve('3xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'huge' },
      resolved: { vcpus: 32, memoryMiB: 65536, diskMiB: 245760 },
    });
    expect(sizes.resolve('md')).toMatchObject({ status: 'unsupported' });
    expect(sizes.resolve('lg', { snapshotId: 'snap' } as never)).toMatchObject({ status: 'unsupported' });
  });

  it('rejects a native size or other native resource fields alongside sizeClass', async () => {
    const calls = mockFetch([]);
    await expect(devsky(config).instances.create({ sizeClass: 'lg', size: 'small' } as never))
      .rejects.toThrow(/cannot combine sizeClass/);
    await expect(devsky(config).instances.create({ sizeClass: 'lg', cpu: 4 } as never))
      .rejects.toThrow(/cannot combine sizeClass/);
    expect(calls).toHaveLength(0);
  });

  it('matches the metadata entry to the adapter declarations', () => {
    const meta = devskyMetadata(config);
    const full = devsky(config);
    expect(meta.name).toBe('devsky');
    expect(meta.sandbox.lifetime).toEqual(full.sandbox.lifetime);
    expect(meta.sandbox.commandLimit).toEqual(full.sandbox.commandLimit);
    expect(meta.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(meta.sandbox.commandLimit).toEqual({ maxMs: 300_000 });
    expect(meta.sizes.resolve('xl')).toEqual(full.sizes.resolve('xl'));
  });

  it('maps API statuses to ComputeSDK statuses', () => {
    expect(infoStatus('running')).toBe('running');
    expect(infoStatus('saved')).toBe('stopped');
    expect(infoStatus('arrêtée')).toBe('stopped');
    expect(infoStatus('failed')).toBe('error');
    expect(infoStatus(undefined)).toBe('stopped');
  });
});

describe('Devsky instances', () => {
  it('creates with size, env, egress, setup script and idempotency key', async () => {
    const calls = mockFetch([{
      body: {
        ok: true,
        name: 'warm-7',
        status: 'running',
        size: 'small',
        ip: '203.0.113.10',
        ssh: 'ssh devsky@203.0.113.10',
        terminal: 'https://devsky.cloud/terminal/7',
        free: false,
        cost_usd: 0.01,
      },
    }]);
    const sandbox = await devsky({ ...config, size: 'small' }).instances.create({
      envs: { FOO: 'bar' },
      egress: 'locked',
      setupScript: 'apt-get update',
      idempotencyKey: 'idem-1',
    } as never);
    expect(sandbox.instanceId).toBe('warm-7');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: `${base}/sandboxes`,
      method: 'POST',
      headers: {
        Authorization: 'Bearer dv_sk_test',
        'Idempotency-Key': 'idem-1',
      },
      body: {
        size: 'small',
        env: { FOO: 'bar' },
        egress: 'locked',
        setup_script: 'apt-get update',
      },
    });
  });

  it('maps sizeClass through the factory into the native size', async () => {
    const calls = mockFetch([{ body: { ok: true, name: 'warm-2', status: 'running' } }]);
    await devsky(config).instances.create({ sizeClass: 'xl' });
    expect(calls[0].body).toEqual({ size: 'medium' });
  });

  it('refuses snapshots, templates and custom images before networking', async () => {
    const calls = mockFetch([]);
    for (const options of [{ snapshotId: 's' }, { templateId: 't' }, { image: 'debian:12' }]) {
      await expect(devsky(config).instances.create(options as never)).rejects.toThrow(/Debian 13/);
    }
    expect(calls).toHaveLength(0);
  });

  it('lists and looks up sandboxes, and treats 404 as absent', async () => {
    const calls = mockFetch([
      { body: { ok: true, sandboxes: [
        { name: 'warm-1', status: 'running', vcpus: 4, ram_mb: 8192, disk_gb: 30 },
        { name: 'warm-2', status: 'saved' },
      ] } },
      { body: { ok: true, sandbox: { name: 'warm-1', status: 'running', size: 'small' }, terminal: 'https://term' } },
      { status: 404, body: { error: 'sandbox not found', code: 'not_found' } },
    ]);
    const provider = devsky(config);
    const rows = await provider.instances.list();
    expect(rows.map((row) => row.instanceId)).toEqual(['warm-1', 'warm-2']);
    const found = await provider.instances.getById('warm-1');
    expect(found?.instanceId).toBe('warm-1');
    expect((found?.getInstance() as any).terminal).toBe('https://term');
    expect(await provider.instances.getById('warm-404')).toBeNull();
    // getById triggers the framework's router pointer probe; ignore it.
    const realCalls = calls.filter((call) => !(typeof call.body?.command === 'string' && call.body.command.includes('computesdk-egress')));
    expect(realCalls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${base}/sandboxes`,
      `GET ${base}/sandboxes/warm-1`,
      `GET ${base}/sandboxes/warm-404`,
    ]);
  });

  it('stops a sandbox through the stop route and ignores 404 on destroy', async () => {
    const calls = mockFetch([{ body: { ok: true, balance_usd: 1 } }, { status: 404, body: { error: 'not found' } }]);
    const provider = devsky(config);
    await provider.instances.destroy('warm-1');
    await provider.instances.destroy('warm-gone');
    expect(calls[0]).toMatchObject({
      url: `${base}/sandboxes/warm-1/stop`,
      method: 'POST',
      body: { keep: false },
    });
  });

  it('reports sandbox info and maps missing sandboxes to stopped', async () => {
    mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, sandbox: { name: 'warm-1', status: 'running', size: 'small', os: 'debian', vcpus: 4, ram_mb: 8192, disk_gb: 30, ip: '203.0.113.10', free: false, state: null, next_charge_in: 1200 }, terminal: 'https://term' } },
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { status: 404, body: { error: 'not found' } },
    ]);
    const provider = devsky(config);
    const sandbox = await provider.instances.create();
    const info = await sandbox.getInfo();
    expect(info).toMatchObject({
      id: 'warm-1',
      provider: 'devsky',
      status: 'running',
      timeout: 0,
      metadata: {
        size: 'small',
        os: 'debian',
        vcpus: 4,
        ramMb: 8192,
        diskGb: 30,
        ip: '203.0.113.10',
        free: false,
        nextChargeInSeconds: 1200,
        terminal: 'https://term',
      },
    });
    const again = await provider.instances.create();
    expect((await again.getInfo()).status).toBe('stopped');
  });

  it('does not expose port preview URLs', async () => {
    mockFetch([{ body: { ok: true, name: 'warm-1', status: 'running' } }]);
    const sandbox = await devsky(config).instances.create();
    await expect(sandbox.getUrl({ port: 3000 })).rejects.toThrow(/does not expose port preview URLs/);
  });
});

describe('Devsky commands', () => {
  it('posts exec and returns output, exit code and truncation notice', async () => {
    const calls = mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, name: 'warm-1', command: 'echo hi', output: 'hi\n', exit_code: 0, truncated: false } },
      { body: { ok: true, name: 'warm-1', command: 'yes', output: 'x'.repeat(10), exit_code: 0, truncated: true } },
    ]);
    const sandbox = await devsky(config).instances.create();
    const result = await sandbox.runCommand('echo hi');
    expect(result).toMatchObject({ stdout: 'hi\n', stderr: '', exitCode: 0 });
    expect(typeof result.durationMs).toBe('number');
    expect(calls[1]).toMatchObject({
      url: `${base}/sandboxes/warm-1/exec`,
      method: 'POST',
      body: { command: 'echo hi' },
    });
    const truncated = await sandbox.runCommand('yes');
    expect(truncated.exitCode).toBe(0);
    expect(truncated.stderr).toMatch(/truncated command output at 256 KiB/);
  });

  it('wraps env, cwd, background and shorter timeouts for the shell', () => {
    expect(wrapCommand('echo hi', { env: { FOO: 'bar baz' }, cwd: '/tmp' }))
      .toBe('cd "/tmp" && export FOO="bar baz" && echo hi');
    expect(wrapCommand('sleep 60', { background: true }))
      .toBe('nohup sh -c "sleep 60" >/dev/null 2>&1 &');
    expect(wrapCommand('sleep 60', { timeout: 5_000 }))
      .toBe('timeout 5s sh -c "sleep 60"');
    expect(wrapCommand('sleep 60', { timeout: 600_000 })).toBe('sleep 60');
    expect(() => wrapCommand('true', { env: { 'BAD-NAME': 'x' } })).toThrow(/Invalid environment variable/);
    const quoted = wrapCommand('cat "/tmp/a b/$(x)"', { env: { VALUE: 'a $HOME `id` "q"' } });
    expect(quoted).toContain('\\$HOME');
    expect(quoted).toContain('\\`id\\`');
    expect(quoted).toContain('\\"q\\"');
  });

  it('rejects commands longer than the API limit and surfaces API errors', async () => {
    const calls = mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { status: 403, body: { error: 'missing vm:write scope', code: 'insufficient_scope' } },
    ]);
    const sandbox = await devsky(config).instances.create();
    await expect(sandbox.runCommand('x'.repeat(7801))).rejects.toThrow(/7800 characters/);
    expect(calls).toHaveLength(1);
    const error = await sandbox.runCommand('echo hi').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DevskyApiError);
    expect(error).toMatchObject({
      name: 'DevskyApiError',
      status: 403,
      code: 'insufficient_scope',
    });
  });

  it('falls back to exit code 1 when the API returns null exit_code', async () => {
    const calls = mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, output: 'partial', exit_code: null } },
    ]);
    const sandbox = await devsky(config).instances.create();
    const result = await sandbox.runCommand('sleep 400');
    expect(result.exitCode).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe('Devsky filesystem', () => {
  it('writes through the upload endpoint and rejects files above 16 MiB', async () => {
    const calls = mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, name: 'warm-1', path: '/tmp/hello.txt' } },
    ]);
    const sandbox = await devsky(config).instances.create();
    await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hello');
    expect(calls[1]).toMatchObject({
      url: `${base}/sandboxes/warm-1/files`,
      method: 'POST',
      body: { path: '/tmp/hello.txt', content: 'hello' },
    });
    await expect(sandbox.filesystem.writeFile('/tmp/big', 'x'.repeat(DEVSKY_UPLOAD_MAX_BYTES + 1)))
      .rejects.toThrow(/16 MiB|16777216/);
    expect(calls).toHaveLength(2);
  });

  it('reads, creates, lists, checks and removes paths via shell commands', async () => {
    const calls = mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, output: 'hello', exit_code: 0 } },
      { body: { ok: true, output: '', exit_code: 0 } },
      { body: { ok: true, output: 'd\t0\t1700000000\tsub\nf\t12\t1700000001\tnotes.txt\n', exit_code: 0 } },
      { body: { ok: true, output: '', exit_code: 1 } },
      { body: { ok: true, output: '', exit_code: 0 } },
    ]);
    const sandbox = await devsky(config).instances.create();
    await expect(sandbox.filesystem.readFile('/tmp/a b.txt')).resolves.toBe('hello');
    expect(calls[1].body.command).toBe('cat "/tmp/a b.txt"');
    await sandbox.filesystem.mkdir('/tmp/dir');
    expect(calls[2].body.command).toBe('mkdir -p "/tmp/dir"');
    const entries = await sandbox.filesystem.readdir('/tmp/dir');
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ name: 'sub', type: 'directory', size: 0 });
    expect(entries[1]).toMatchObject({ name: 'notes.txt', type: 'file', size: 12 });
    expect(entries[1].modified).toBeInstanceOf(Date);
    expect(await sandbox.filesystem.exists('/tmp/dir')).toBe(false);
    expect(calls[4].body.command).toBe('test -e "/tmp/dir"');
    await sandbox.filesystem.remove('/tmp/dir');
    expect(calls[5].body.command).toBe('rm -rf "/tmp/dir"');
  });

  it('reports read and shell command failures with the API output', async () => {
    mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, output: 'cat: /tmp/missing: No such file or directory', exit_code: 1 } },
      { body: { ok: true, output: 'mkdir: cannot create', exit_code: 1 } },
    ]);
    const sandbox = await devsky(config).instances.create();
    await expect(sandbox.filesystem.readFile('/tmp/missing')).rejects.toThrow(/Failed to read \/tmp\/missing/);
    await expect(sandbox.filesystem.mkdir('/tmp/dir')).rejects.toThrow(/Failed to create \/tmp\/dir: mkdir: cannot create/);
  });

  it('fails readFile loudly when the file exceeds the command output cap', async () => {
    mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, output: 'partial', exit_code: 0, truncated: true } },
    ]);
    const sandbox = await devsky(config).instances.create();
    await expect(sandbox.filesystem.readFile('/tmp/huge')).rejects.toThrow(
      /file exceeds Devsky's 256 KiB command output cap/,
    );
  });

  it('quotes leading-dash and shell-metacharacter paths literally', async () => {
    const calls = mockFetch([
      { body: { ok: true, name: 'warm-1', status: 'running' } },
      { body: { ok: true, output: '', exit_code: 0 } },
    ]);
    const sandbox = await devsky(config).instances.create();
    await sandbox.filesystem.mkdir('-rf $() `x`');
    expect(calls[1].body.command).toBe('mkdir -p "./-rf \\$() \\`x\\`"');
  });
});
