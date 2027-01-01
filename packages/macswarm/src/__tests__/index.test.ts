import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_SIZE_PROFILES, InstanceSizeError, type InstanceSizeClass } from 'computesdk';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { macswarm, MacswarmError } from '../index';
import { macswarmMetadata } from '../metadata';

runProviderTestSuite({
  name: 'macswarm',
  provider: macswarm({}),
  supportsFilesystem: true,
  supportsGetUrl: false,
  skipIntegration: !process.env.MACSWARM_API_KEY,
});

type Call = { method: string; url: URL; body: any; headers: Record<string, string> };

const API = 'https://api.macswarm.test';
const SBX = 'sbx_test1';
const RECORD = {
  id: SBX,
  status: 'running',
  createdAt: '2026-12-30T10:00:00.000Z',
  expiresAt: '2026-12-30T10:15:00.000Z',
  metadata: {},
  isolated: false,
};
const EXEC_OK = { stdout: 'v24.1.0\n', stderr: '', exitCode: 0, durationMs: 12, truncated: false, timedOut: false };

let calls: Call[];
let routes: Array<(call: Call) => Response | undefined | Promise<Response | undefined>>;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function failure(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { error: { code, message } }, headers);
}

function headerMap(init: RequestInit): Record<string, string> {
  const raw = init.headers ?? {};
  if (typeof Headers !== 'undefined' && raw instanceof Headers) {
    const out: Record<string, string> = {};
    raw.forEach((value, key) => { out[key.toLowerCase()] = value; });
    return out;
  }
  if (Array.isArray(raw)) return Object.fromEntries(raw);
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.toLowerCase(), String(value)]));
}

beforeEach(() => {
  calls = [];
  routes = [];
  vi.stubGlobal('fetch', vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = headerMap(init);
    const raw = init.body;
    const body = typeof raw === 'string' && (headers['content-type'] ?? '').includes('application/json') ? JSON.parse(raw) : raw;
    const call = { method: (init.method ?? 'GET').toUpperCase(), url, body, headers };
    calls.push(call);
    for (const route of routes) {
      const answer = await route(call);
      if (answer) return answer;
    }
    throw new Error(`unrouted ${call.method} ${url.pathname}${url.search}`);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const provider = (config: Record<string, unknown> = {}) => macswarm({ apiKey: 'msk_live_test', baseUrl: API, ...config });
const on = (method: string, path: string | RegExp, answer: (call: Call) => Response | Promise<Response>) =>
  routes.push((call) =>
    call.method === method && (typeof path === 'string' ? call.url.pathname === path : path.test(call.url.pathname)) ? answer(call) : undefined);

async function created(record: Record<string, unknown> = RECORD) {
  on('POST', '/v1/sandboxes', () => json(201, record));
  return provider().sandbox.create();
}

describe('MacSwarm provider (mocked API)', () => {
  it('declares a 15 min default, 8 h max, not extendable', () => {
    expect(provider().sandbox.lifetime).toEqual({ defaultMs: 900_000, maxMs: 28_800_000, extendable: false });
    expect(macswarmMetadata().sandbox.lifetime).toEqual({ defaultMs: 900_000, maxMs: 28_800_000, extendable: false });
  });

  it('declares its command limit: 2 min by default, 1 h at most', () => {
    expect(provider().sandbox.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 120_000 });
    expect(macswarmMetadata().sandbox.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 120_000 });
  });

  it('boots macOS only: os macos creates as usual, os linux is refused before any request', async () => {
    expect(provider().os.list()).toEqual(['macos']);
    expect(macswarmMetadata().os.list()).toEqual(['macos']);
    on('POST', '/v1/sandboxes', () => json(201, RECORD));
    await provider().sandbox.create({ os: 'macos' });
    expect(calls[0].body).toEqual({});
    await expect(provider().sandbox.create({ os: 'linux' })).rejects.toMatchObject({ name: 'InstanceOsError', code: 'unsupported' });
    expect(calls).toHaveLength(1);
  });

  describe('create', () => {
    it('returns at once when the sandbox is already running', async () => {
      const sandbox = await created();
      expect(sandbox.sandboxId).toBe(SBX);
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe('POST');
      expect(calls[0].url.pathname).toBe('/v1/sandboxes');
      expect(calls[0].headers.authorization).toBe('Bearer msk_live_test');
      expect(calls[0].headers['content-type']).toBe('application/json');
    });

    it('polls GET until a starting sandbox is running', async () => {
      let gets = 0;
      on('POST', '/v1/sandboxes', () => json(201, { ...RECORD, status: 'starting' }));
      on('GET', `/v1/sandboxes/${SBX}`, () => {
        gets += 1;
        return json(200, { ...RECORD, status: gets < 2 ? 'starting' : 'running' });
      });
      const sandbox = await provider({ pollIntervalMs: 1, readyTimeoutMs: 5_000 }).sandbox.create();
      expect(sandbox.sandboxId).toBe(SBX);
      expect(gets).toBe(2);
    });

    it('maps create timeout from milliseconds to seconds, and config timeout as seconds', async () => {
      on('POST', '/v1/sandboxes', () => json(201, RECORD));
      await provider().sandbox.create({ timeout: 120_000 });
      expect(calls[0].body).toEqual({ timeout: 120 });
      await provider({ timeout: 600 }).sandbox.create();
      expect(calls[1].body).toEqual({ timeout: 600 });
      await provider({ timeout: 600 }).sandbox.create({ timeout: 90_000 });
      expect(calls[2].body).toEqual({ timeout: 90 });
    });

    it('sends metadata and isolated when given', async () => {
      on('POST', '/v1/sandboxes', () => json(201, RECORD));
      await provider({ isolated: true }).sandbox.create({ metadata: { job: 'ios' } });
      expect(calls[0].body).toEqual({ metadata: { job: 'ios' }, isolated: true });
    });

    it('reads the key and URL from the environment', async () => {
      vi.stubEnv('MACSWARM_API_KEY', 'msk_live_env');
      vi.stubEnv('MACSWARM_API_URL', `${API}/`);
      on('POST', '/v1/sandboxes', () => json(201, RECORD));
      await macswarm({}).sandbox.create();
      expect(calls[0].url.origin).toBe(API);
      expect(calls[0].headers.authorization).toBe('Bearer msk_live_env');
    });

    it('fails without a key before calling the API', async () => {
      vi.stubEnv('MACSWARM_API_KEY', '');
      await expect(macswarm({ baseUrl: API }).sandbox.create()).rejects.toThrow(/Missing MacSwarm API key[\s\S]*MACSWARM_API_KEY/);
      expect(calls).toHaveLength(0);
    });

    it('destroys a sandbox that never becomes running', async () => {
      on('POST', '/v1/sandboxes', () => json(201, { ...RECORD, status: 'starting' }));
      on('GET', `/v1/sandboxes/${SBX}`, () => json(200, { ...RECORD, status: 'starting' }));
      on('DELETE', `/v1/sandboxes/${SBX}`, () => new Response(null, { status: 204 }));
      await expect(provider({ pollIntervalMs: 1, readyTimeoutMs: 5 }).sandbox.create()).rejects.toThrow(/was not running/);
      expect(calls.some((call) => call.method === 'DELETE')).toBe(true);
    });
  });

  describe('runCommand', () => {
    it('posts the command and returns stdout, stderr and exitCode', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => json(200, EXEC_OK));
      const result = await sandbox.runCommand('node -v');
      expect(result).toMatchObject({ stdout: 'v24.1.0\n', stderr: '', exitCode: 0 });
      expect(calls[1].body).toEqual({ command: 'node -v' });
    });

    it('maps cwd, env and timeout milliseconds to seconds', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => json(200, EXEC_OK));
      await sandbox.runCommand('swift build', { cwd: '/tmp/app', env: { CI: '1' }, timeout: 60_000 });
      expect(calls[1].body).toEqual({ command: 'swift build', cwd: '/tmp/app', env: { CI: '1' }, timeout: 60 });
    });

    it('starts a background command and normalizes a null exitCode to 0', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => json(200, { stdout: '', stderr: '', exitCode: null, started: true, pid: 42, logPath: '/tmp/log' }));
      expect(await sandbox.runCommand('sleep 5', { background: true })).toMatchObject({ stdout: '', stderr: '', exitCode: 0 });
      expect(calls[1].body).toEqual({ command: 'sleep 5', background: true });
    });

    it('reports a command killed at its timeout as exit code 124', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => json(200, { ...EXEC_OK, exitCode: null, timedOut: true, stdout: 'partial' }));
      expect(await sandbox.runCommand('sleep 600', { timeout: 1000 })).toMatchObject({ exitCode: 124, stdout: 'partial', timedOut: true });
    });

    it('retries exec on 409 sandbox_not_ready using Retry-After', async () => {
      const sandbox = await created();
      let attempts = 0;
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => {
        attempts += 1;
        return attempts === 1 ? failure(409, 'sandbox_not_ready', 'still starting', { 'Retry-After': '0' }) : json(200, EXEC_OK);
      });
      expect((await sandbox.runCommand('node -v')).exitCode).toBe(0);
      expect(attempts).toBe(2);
    });
  });

  describe('errors', () => {
    it('surfaces the error envelope: status, code and message', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => failure(400, 'invalid_request', 'unknown field'));
      const error = await sandbox.runCommand('true').catch((e) => e);
      expect(error).toBeInstanceOf(MacswarmError);
      expect(error).toMatchObject({ status: 400, code: 'invalid_request', detail: 'unknown field' });
      expect(error.message).toBe('MacSwarm 400 invalid_request: unknown field');
    });

    it('reports a failure whose body is not JSON', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => new Response('<html>bad gateway</html>', { status: 502 }));
      await expect(sandbox.runCommand('true')).rejects.toThrow(/MacSwarm 502 http_error/);
    });
  });

  describe('filesystem', () => {
    it('writes a path with PUT JSON and reads it with GET encoding=utf8', async () => {
      const sandbox = await created();
      on('PUT', `/v1/sandboxes/${SBX}/files`, () => json(200, { path: '/tmp/hello.swift', size: 14 }));
      on('GET', `/v1/sandboxes/${SBX}/files`, (call) => {
        expect(call.url.searchParams.get('path')).toBe('/tmp/hello.swift');
        expect(call.url.searchParams.get('encoding')).toBe('utf8');
        return json(200, { path: '/tmp/hello.swift', encoding: 'utf8', content: 'print("hello")', size: 14 });
      });
      await sandbox.filesystem.writeFile('/tmp/hello.swift', 'print("hello")');
      expect(calls[1].body).toEqual({ path: '/tmp/hello.swift', content: 'print("hello")', encoding: 'utf8' });
      expect(await sandbox.filesystem.readFile('/tmp/hello.swift')).toBe('print("hello")');
    });

    it('throws when the file does not exist', async () => {
      const sandbox = await created();
      on('GET', `/v1/sandboxes/${SBX}/files`, () => failure(404, 'file_not_found', 'missing.txt is not a file'));
      await expect(sandbox.filesystem.readFile('/tmp/missing.txt')).rejects.toThrow(/MacSwarm 404 file_not_found/);
    });

    it('deletes a file through the files route', async () => {
      const sandbox = await created();
      on('DELETE', `/v1/sandboxes/${SBX}/files`, () => new Response(null, { status: 204 }));
      await sandbox.filesystem.remove('/tmp/a.txt');
      expect(calls[1].method).toBe('DELETE');
      expect(calls[1].url.searchParams.get('path')).toBe('/tmp/a.txt');
    });

    it('removes a directory with rm -rf after the files route refuses it', async () => {
      const sandbox = await created();
      on('DELETE', `/v1/sandboxes/${SBX}/files`, () => failure(400, 'is_a_directory', 'path is a directory'));
      on('POST', `/v1/sandboxes/${SBX}/exec`, () => json(200, { ...EXEC_OK, stdout: '' }));
      await sandbox.filesystem.remove('/tmp/dir');
      expect(calls[2].body.command).toBe('rm -rf -- "/tmp/dir"');
    });

    it('runs mkdir, exists and readdir through the shell with quoted paths', async () => {
      const sandbox = await created();
      on('POST', `/v1/sandboxes/${SBX}/exec`, (call) => {
        if (String(call.body.command).startsWith('find ')) {
          return json(200, {
            ...EXEC_OK,
            stdout: 'Regular File\t8\t1793000000\t/tmp/src/file1.txt\nDirectory\t96\t1793000100\t/tmp/src/sub dir\n',
          });
        }
        if (String(call.body.command).startsWith('test ')) return json(200, { ...EXEC_OK, exitCode: 1, stdout: '' });
        return json(200, { ...EXEC_OK, stdout: '' });
      });
      await sandbox.filesystem.mkdir('/tmp/a $b/c');
      expect(await sandbox.filesystem.exists('/tmp/a "b"')).toBe(false);
      const entries = await sandbox.filesystem.readdir('/tmp/src');
      expect(calls.slice(1).map((call) => call.body.command)).toEqual([
        'mkdir -p -- "/tmp/a \\$b/c"',
        'test -e "/tmp/a \\"b\\""',
        `find "/tmp/src" -mindepth 1 -maxdepth 1 -exec stat -f '%HT%t%z%t%m%t%N' {} +`,
      ]);
      expect(entries).toEqual([
        { name: 'file1.txt', type: 'file', size: 8, modified: new Date(1793000000000) },
        { name: 'sub dir', type: 'directory', size: 96, modified: new Date(1793000100000) },
      ]);
    });
  });

  describe('lifecycle', () => {
    it('getById returns the sandbox, or null on 404', async () => {
      on('GET', `/v1/sandboxes/${SBX}`, () => json(200, RECORD));
      on('GET', '/v1/sandboxes/sbx_gone', () => failure(404, 'not_found', 'no such sandbox'));
      expect((await provider().sandbox.getById(SBX))?.sandboxId).toBe(SBX);
      expect(await provider().sandbox.getById('sbx_gone')).toBeNull();
    });

    it('list returns active sandboxes', async () => {
      on('GET', '/v1/sandboxes', () => json(200, { sandboxes: [{ ...RECORD, id: 'sbx_a' }, { ...RECORD, id: 'sbx_b' }] }));
      const sandboxes = await provider().sandbox.list();
      expect(sandboxes.map((s) => s.sandboxId)).toEqual(['sbx_a', 'sbx_b']);
    });

    it('destroy deletes the sandbox and accepts one that is already gone', async () => {
      on('DELETE', `/v1/sandboxes/${SBX}`, () => new Response(null, { status: 204 }));
      on('DELETE', '/v1/sandboxes/sbx_gone', () => failure(404, 'not_found', 'no such sandbox'));
      await provider().sandbox.destroy(SBX);
      await provider().sandbox.destroy('sbx_gone');
      expect(calls.map((call) => [call.method, call.url.pathname])).toEqual([
        ['DELETE', `/v1/sandboxes/${SBX}`],
        ['DELETE', '/v1/sandboxes/sbx_gone'],
      ]);
    });

    it('getInfo maps the sandbox record', async () => {
      const sandbox = await created();
      on('GET', `/v1/sandboxes/${SBX}`, () => json(200, RECORD));
      expect(await sandbox.getInfo()).toMatchObject({
        id: SBX,
        provider: 'macswarm',
        status: 'running',
        createdAt: new Date(RECORD.createdAt),
        timeout: 900_000,
      });
    });

    it('getUrl throws: sandboxes expose no ports', async () => {
      const sandbox = await created();
      await expect(sandbox.getUrl({ port: 3000 })).rejects.toThrow(/does not support getUrl/);
    });
  });

  describe('standard sizes', () => {
    const CLASSES = Object.keys(INSTANCE_SIZE_PROFILES) as InstanceSizeClass[];

    it.each(CLASSES)('resolves %s as unsupported with the fixed-shape reason', (sizeClass) => {
      const resolution = provider().sizes.resolve(sizeClass);
      expect(resolution.status).toBe('unsupported');
      expect((resolution as { reason: string }).reason).toMatch(/one fixed shape.*no CPU, memory or disk fields/);
    });

    it('refuses create({ sizeClass }) without calling the API', async () => {
      const error = await provider().sandbox.create({ sizeClass: 'md' }).catch((e) => e);
      expect(error).toBeInstanceOf(InstanceSizeError);
      expect(error.code).toBe('unsupported');
      expect(calls).toHaveLength(0);
    });
  });
});
