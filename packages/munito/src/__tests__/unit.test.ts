import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyExecEventLine,
  createBody,
  infoStatus,
  munito,
  MunitoApiError,
  resolveConfig,
} from '../index';
import type { MunitoSandboxData } from '../index';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const servers: http.Server[] = [];

async function startStub(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    requests.push(recorded);
    await handler(recorded, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sandboxFixture(overrides: Partial<MunitoSandboxData> = {}): MunitoSandboxData {
  return {
    id: 'sbx_abc123',
    object: 'sandbox',
    status: 'running',
    template: 'base',
    size: 'default',
    vcpus: 2,
    memory_mib: 4096,
    disk_gib: 10,
    cpu_kind: 'eco',
    internet: true,
    persistent: false,
    metadata: {},
    created_at: 1_750_000_000,
    started_at: 1_750_000_001,
    expires_at: 1_750_003_600,
    ended_at: null,
    end_reason: null,
    public_ports: [],
    hostname: null,
    ...overrides,
  };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('resolveConfig', () => {
  it('throws a helpful error when apiKey is missing', () => {
    const saved = process.env.MUNITO_API_KEY;
    delete process.env.MUNITO_API_KEY;
    try {
      expect(() => resolveConfig({})).toThrow(/Missing Munito AI API key/);
    } finally {
      if (saved !== undefined) process.env.MUNITO_API_KEY = saved;
    }
  });

  it('strips trailing slashes and validates numeric bounds', () => {
    const auth = resolveConfig({ apiKey: 'mto_key', baseUrl: 'https://api.eu.munito.ai///' });
    expect(auth.baseUrl).toBe('https://api.eu.munito.ai');
    expect(() => resolveConfig({ apiKey: 'mto_key', signedUrlExpiresInSeconds: 30 })).toThrow(/signedUrlExpiresInSeconds/);
    expect(() => resolveConfig({ apiKey: 'mto_key', readyTimeoutMs: 0 })).toThrow(/readyTimeoutMs/);
    expect(() => resolveConfig({ apiKey: 'mto_key', maxResponseBytes: -1 })).toThrow(/maxResponseBytes/);
  });
});

describe('createBody', () => {
  it('defaults internet to true and maps template, size, disk, ports, envs, and metadata', () => {
    const body = createBody(
      { template: 'ubuntu', cpuKind: 'standard' },
      {
        size: 'large',
        disk_gib: 40,
        timeout: 1_800_000,
        envs: { NODE_ENV: 'test' },
        metadata: { run: 42, owner: 'ci' },
        ports: [8080, 3000],
      } as never,
    );
    expect(body).toEqual({
      template: 'ubuntu',
      size: 'large',
      disk_gib: 40,
      cpu_kind: 'standard',
      timeout: 1800,
      internet: true,
      env: { NODE_ENV: 'test' },
      metadata: { run: '42', owner: 'ci' },
      public_ports: [3000, 8080],
    });
  });

  it('maps cross-provider ephemeral and auto-enables persistent for timeouts over 24 h', () => {
    const long = createBody({}, { timeout: 72 * 3_600_000 });
    expect(long.persistent).toBe(true);
    expect(long.timeout).toBe(72 * 3600);

    const optOut = createBody({ persistent: false }, { timeout: 72 * 3_600_000 });
    expect(optOut.persistent).toBe(false);

    expect(createBody({}, { ephemeral: false }).persistent).toBe(true);
    expect(createBody({ persistent: true }, { ephemeral: true }).persistent).toBe(false);
    expect(createBody({}, { ephemeral: true, persistent: true } as never).persistent).toBe(true);
  });

  it('leaves internet unset when gpu is requested unless explicitly passed', () => {
    const gpuBody = createBody({}, { gpu: '1xL40S' } as never);
    expect(gpuBody.gpu).toBe('1xL40S');
    expect(gpuBody.internet).toBeUndefined();

    const airgapped = createBody({}, { internet: false } as never);
    expect(airgapped.internet).toBe(false);
  });

  it('rejects unsupported snapshotId/image and invalid size combinations', () => {
    expect(() => createBody({}, { snapshotId: 'snap_1' })).toThrow(/snapshotId/);
    expect(() => createBody({}, { image: 'node:22' })).toThrow(/templates/);
    expect(() => createBody({}, { size: 'small', vcpus: 2 } as never)).toThrow(/not both/);
    expect(() => createBody({}, { size: 'giant' } as never)).toThrow(/Unknown Munito size/);
    expect(() => createBody({}, { vcpus: 4 } as never)).toThrow(/both `vcpus` and `memory_mib`/);
    expect(() => createBody({}, { disk_gib: 200 } as never)).toThrow(/disk_gib/);
  });
});

describe('infoStatus and applyExecEventLine', () => {
  it('maps Munito lifecycle statuses', () => {
    expect(infoStatus(sandboxFixture({ status: 'running' }))).toBe('running');
    expect(infoStatus(sandboxFixture({ status: 'pending' }))).toBe('running');
    expect(infoStatus(sandboxFixture({ status: 'paused' }))).toBe('stopped');
    expect(infoStatus(sandboxFixture({ status: 'stopped' }))).toBe('stopped');
    expect(infoStatus(sandboxFixture({ status: 'failed' }))).toBe('error');
  });

  it('parses NDJSON stream events and enforces maxBytes', () => {
    const out: string[] = [];
    const err: string[] = [];
    const state = { stdout: '', stderr: '', totalBytes: 0, timedOut: false };
    applyExecEventLine('{"type":"stdout","data":"hi\\n"}', state, 1024, {
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });
    applyExecEventLine('{"type":"stderr","data":"warn\\n"}', state, 1024, {
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });
    applyExecEventLine('{"type":"exit","exit_code":0,"duration_ms":12,"timed_out":false}', state, 1024);
    expect(out).toEqual(['hi\n']);
    expect(err).toEqual(['warn\n']);
    expect(state).toMatchObject({ stdout: 'hi\n', stderr: 'warn\n', exitCode: 0, durationMs: 12, timedOut: false });

    expect(() =>
      applyExecEventLine('{"type":"error","error":{"code":"sandbox_not_running","message":"stopped"}}', state, 1024),
    ).toThrow(/stopped/);
    expect(() =>
      applyExecEventLine('{"type":"stdout","data":"0123456789"}', { stdout: '', stderr: '', totalBytes: 0, timedOut: false }, 5),
    ).toThrow(/maxResponseBytes/);
  });
});

describe('munito adapter HTTP contract', () => {
  it('creates (polling pending -> running), lists with pagination filtering stopped, gets, and destroys', async () => {
    let polls = 0;
    const { baseUrl, requests } = await startStub((req, res) => {
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes') {
        return json(res, 201, sandboxFixture({ id: 'sbx_new', status: 'pending' }));
      }
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes/sbx_new') {
        polls += 1;
        return json(res, 200, sandboxFixture({ id: 'sbx_new', status: polls >= 1 ? 'running' : 'pending' }));
      }
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes/sbx_stopped') {
        return json(res, 200, sandboxFixture({ id: 'sbx_stopped', status: 'stopped', end_reason: 'deleted' }));
      }
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes/sbx_missing') {
        return json(res, 404, { detail: 'not found' });
      }
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes?limit=100') {
        return json(res, 200, {
          data: [
            sandboxFixture({ id: 'sbx_1', status: 'running' }),
            sandboxFixture({ id: 'sbx_dead', status: 'stopped' }),
          ],
          has_more: true,
        });
      }
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes?limit=100&after=sbx_dead') {
        return json(res, 200, {
          data: [sandboxFixture({ id: 'sbx_2', status: 'paused', persistent: true })],
          has_more: false,
        });
      }
      if (req.method === 'DELETE' && req.url.startsWith('/sandboxes/v1/sandboxes/')) {
        res.writeHead(204);
        res.end();
        return;
      }
      json(res, 500, { detail: `unexpected ${req.method} ${req.url}` });
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl });
    const sb = await provider.instances.create({ sizeClass: 'md' });
    expect(sb.sandboxId).toBe('sbx_new');
    expect(sb.sizing).toMatchObject({
      requested: { sizeClass: 'md', vcpus: 2, memoryMiB: 4096 },
      resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 10240 },
    });

    const createReq = requests[0]!;
    expect(createReq.headers.authorization).toBe('Bearer mto_test');
    expect(createReq.headers['idempotency-key']).toBeUndefined();
    expect(JSON.parse(createReq.body)).toMatchObject({ size: 'default', internet: true });

    expect(await provider.instances.getById('sbx_stopped')).toBeNull();
    expect(await provider.instances.getById('sbx_missing')).toBeNull();

    const listed = await provider.instances.list();
    expect(listed.map((s) => s.sandboxId)).toEqual(['sbx_1', 'sbx_2']);

    await sb.destroy();
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/sandboxes/v1/sandboxes/sbx_new')).toBe(true);
  });

  it('forwards explicit idempotencyKey on create when provided', async () => {
    const { baseUrl, requests } = await startStub((req, res) => {
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes') {
        return json(res, 201, sandboxFixture({ id: 'sbx_idem' }));
      }
      json(res, 404, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl });
    await provider.instances.create({ idempotencyKey: 'req-123' } as never);
    await provider.instances.create({ idempotency_key: 'req-456' } as never);
    expect(requests.map((r) => r.headers['idempotency-key'])).toEqual(['req-123', 'req-456']);
  });

  it('throws if list pagination cursor stops advancing', async () => {
    const { baseUrl } = await startStub((req, res) => {
      if (req.method === 'GET' && req.url.startsWith('/sandboxes/v1/sandboxes')) {
        return json(res, 200, { data: [sandboxFixture({ id: 'sbx_stuck' })], has_more: true });
      }
      json(res, 404, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl });
    await expect(provider.instances.list()).rejects.toThrow(/cursor did not advance/);
  });

  it('cleans up sandbox if it fails while starting', async () => {
    const { baseUrl, requests } = await startStub((req, res) => {
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes') {
        return json(res, 201, sandboxFixture({ id: 'sbx_bad', status: 'pending' }));
      }
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes/sbx_bad') {
        return json(res, 200, sandboxFixture({ id: 'sbx_bad', status: 'failed' }));
      }
      if (req.method === 'DELETE' && req.url === '/sandboxes/v1/sandboxes/sbx_bad') {
        res.writeHead(204);
        res.end();
        return;
      }
      json(res, 500, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl });
    await expect(provider.instances.create()).rejects.toThrow(/failed to start/);
    expect(requests.some((r) => r.method === 'DELETE' && r.url === '/sandboxes/v1/sandboxes/sbx_bad')).toBe(true);
  });

  it('runs foreground, timed-out, background, and native NDJSON streaming commands', async () => {
    const { baseUrl, requests } = await startStub(async (req, res) => {
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes') {
        return json(res, 201, sandboxFixture());
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/exec') {
        const body = JSON.parse(req.body) as { command: string; stream: boolean };
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write('{"type":"stdout","data":"one\\n"}\n');
          await new Promise((r) => setTimeout(r, 25));
          res.write('{"type":"stderr","data":"err\\n"}\n');
          res.write('{"type":"stdout","data":"two\\n"}\n');
          res.write('{"type":"exit","exit_code":0,"duration_ms":30,"timed_out":false}\n');
          res.end();
          return;
        }
        if (body.command === 'slow') {
          return json(res, 200, { exit_code: 0, stdout: '', stderr: '', duration_ms: 5000, timed_out: true, truncated: false });
        }
        return json(res, 200, { exit_code: 0, stdout: 'hello\n', stderr: '', duration_ms: 8, timed_out: false, truncated: false });
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/commands') {
        return json(res, 201, { id: 'cmd_1', status: 'running' });
      }
      json(res, 404, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl });
    const sb = await provider.instances.create();

    const fg = await sb.runCommand('echo hello', { cwd: '/tmp', env: { A: '1' } });
    expect(fg).toEqual({ stdout: 'hello\n', stderr: '', exitCode: 0, durationMs: 8 });
    const fgReq = JSON.parse(requests[1]!.body);
    expect(fgReq).toMatchObject({ command: 'echo hello', cwd: '/tmp', env: { A: '1' }, stream: false });

    const timedOut = await sb.runCommand('slow', { timeout: 5_000 });
    expect(timedOut.exitCode).toBe(124);

    const bg = await sb.runCommand('sleep 10', { background: true, cwd: '/workspace' });
    expect(bg.exitCode).toBe(0);
    expect(requests.some((r) => r.url === '/sandboxes/v1/sandboxes/sbx_abc123/commands')).toBe(true);

    const chunks: string[] = [];
    const errs: string[] = [];
    const streamed = await sb.runCommand('stream-me', {
      onStdout: (c) => chunks.push(c),
      onStderr: (c) => errs.push(c),
    });
    expect(streamed).toEqual({ stdout: 'one\ntwo\n', stderr: 'err\n', exitCode: 0, durationMs: 30 });
    expect(chunks).toEqual(['one\n', 'two\n']);
    expect(errs).toEqual(['err\n']);
  });

  it('supports getUrl (public, private signed, wss), getExpiresAt, extendLifetime, pause, and resume', async () => {
    let current = sandboxFixture({ persistent: true, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    const { baseUrl, requests } = await startStub((req, res) => {
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes') return json(res, 201, current);
      if (req.method === 'GET' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123') return json(res, 200, current);
      if (req.method === 'PUT' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/ports/3000') {
        return json(res, 200, { port: 3000, public: true, url: 'https://3000-sbx_abc123.sandbox.munito.ai' });
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/ports/8080/url') {
        return json(res, 200, { port: 8080, url: 'https://8080-sbx_abc123.sandbox.munito.ai/?token=sig', expires_at: current.expires_at });
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/timeout') {
        const { timeout } = JSON.parse(req.body) as { timeout: number };
        current = { ...current, expires_at: Math.floor(Date.now() / 1000) + timeout };
        return json(res, 200, current);
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/pause') {
        current = { ...current, status: 'paused' };
        return json(res, 200, current);
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/resume') {
        current = { ...current, status: 'running' };
        return json(res, 200, current);
      }
      json(res, 404, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl, signedUrlExpiresInSeconds: 1800 });
    const sb = await provider.instances.create({ persistent: true } as never);

    expect(await sb.getUrl({ port: 3000 })).toBe('https://3000-sbx_abc123.sandbox.munito.ai');
    expect(await sb.getUrl({ port: 3000, protocol: 'wss' })).toBe('wss://3000-sbx_abc123.sandbox.munito.ai');
    expect(await sb.getUrl({ port: 8080, public: false } as never)).toBe('https://8080-sbx_abc123.sandbox.munito.ai/?token=sig');
    const signReq = requests.find((r) => r.url.endsWith('/ports/8080/url'))!;
    expect(JSON.parse(signReq.body)).toEqual({ expires_in: 1800 });

    const before = await sb.getExpiresAt!();
    await sb.extendLifetime!(600_000);
    const after = await sb.getExpiresAt!();
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after!.getTime() - before!.getTime()).toBeGreaterThanOrEqual(590_000);

    await sb.pause!();
    expect((await sb.getInfo()).status).toBe('stopped');
    await sb.resume!();
    expect((await sb.getInfo()).status).toBe('running');
  });

  it('uses native filesystem endpoints and caps readFile by maxResponseBytes', async () => {
    const files = new Map<string, string>();
    const { baseUrl } = await startStub((req, res) => {
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes') return json(res, 201, sandboxFixture());
      if (req.url.startsWith('/sandboxes/v1/sandboxes/sbx_abc123/files/content?')) {
        const path = new URL(req.url, 'http://localhost').searchParams.get('path')!;
        if (req.method === 'PUT') {
          files.set(path, req.body);
          return json(res, 200, { name: path.split('/').pop(), path, type: 'file', size: req.body.length, mode: 0o644, modified_at: 1_750_000_000 });
        }
        if (req.method === 'GET') {
          if (!files.has(path)) return json(res, 404, { detail: 'no such file', code: 'not_found' });
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(files.get(path));
          return;
        }
      }
      if (req.method === 'GET' && req.url.startsWith('/sandboxes/v1/sandboxes/sbx_abc123/files?')) {
        const path = new URL(req.url, 'http://localhost').searchParams.get('path')!;
        if (path === '/huge') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write('{"data":[');
          const entry = JSON.stringify({
            name: 'file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
            path: '/huge/file-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
            type: 'file',
            size: 1,
            mode: 0o644,
            modified_at: 1_750_000_000,
          });
          for (let i = 0; i < 40; i += 1) {
            if (res.destroyed) break;
            res.write(`${i > 0 ? ',' : ''}${entry}`);
          }
          if (!res.destroyed) res.end(']}');
          return;
        }
        return json(res, 200, {
          data: [
            { name: 'a.txt', path: '/tmp/a.txt', type: 'file', size: 5, mode: 0o644, modified_at: 1_750_000_000 },
            { name: 'sub', path: '/tmp/sub', type: 'directory', size: 0, mode: 0o755, modified_at: 1_750_000_000 },
          ],
        });
      }
      if (req.method === 'DELETE' && req.url.startsWith('/sandboxes/v1/sandboxes/sbx_abc123/files?')) {
        const path = new URL(req.url, 'http://localhost').searchParams.get('path')!;
        files.delete(path);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/sandboxes/sbx_abc123/exec') {
        const { command } = JSON.parse(req.body) as { command: string };
        if (command === 'echo big') {
          return json(res, 200, { exit_code: 0, stdout: 'y'.repeat(2048), stderr: '', duration_ms: 2, timed_out: false, truncated: false });
        }
        const exitCode = command.startsWith('test -e') ? (files.has('/tmp/a.txt') ? 0 : 1) : 0;
        return json(res, 200, { exit_code: exitCode, stdout: '', stderr: '', duration_ms: 2, timed_out: false, truncated: false });
      }
      json(res, 404, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl, maxResponseBytes: 1024 });
    const sb = await provider.instances.create();

    await sb.filesystem.writeFile('/tmp/a.txt', 'hello');
    expect(await sb.filesystem.readFile('/tmp/a.txt')).toBe('hello');
    expect(await sb.filesystem.exists('/tmp/a.txt')).toBe(true);

    const entries = await sb.filesystem.readdir('/tmp');
    expect(entries.map((e) => [e.name, e.type])).toEqual([
      ['a.txt', 'file'],
      ['sub', 'directory'],
    ]);

    await sb.filesystem.writeFile('/tmp/big.txt', 'x'.repeat(2048));
    await expect(sb.filesystem.readFile('/tmp/big.txt')).rejects.toThrow(/maxResponseBytes/);
    await expect(sb.filesystem.readdir('/huge')).rejects.toThrow(/maxResponseBytes/);

    await sb.filesystem.remove('/tmp/a.txt');
    await expect(sb.filesystem.readFile('/tmp/a.txt')).rejects.toBeInstanceOf(MunitoApiError);

    // Also verify postExec enforces maxResponseBytes cleanly with no unhandled errors.
    await expect(sb.runCommand('echo big')).rejects.toThrow(/maxResponseBytes/);
  });

  it('lists built-in + custom templates, creates custom templates, and protects built-ins on delete', async () => {
    const { baseUrl } = await startStub((req, res) => {
      if (req.method === 'GET' && req.url === '/sandboxes/v1/templates') {
        return json(res, 200, {
          data: [{ id: 'tpl_1', name: 'my-node', status: 'ready', image: 'node:22-slim', version: 1, created_at: 1_750_000_000 }],
        });
      }
      if (req.method === 'POST' && req.url === '/sandboxes/v1/templates') {
        const body = JSON.parse(req.body) as { name: string; image: string };
        return json(res, 201, { id: 'tpl_2', name: body.name, status: 'building', image: body.image, version: 1, created_at: 1_750_000_000 });
      }
      if (req.method === 'DELETE' && req.url === '/sandboxes/v1/templates/tpl_1') {
        res.writeHead(204);
        res.end();
        return;
      }
      json(res, 404, {});
    });

    const provider = munito({ apiKey: 'mto_test', baseUrl });
    const list = await provider.template!.list();
    expect(list.map((t) => t.name)).toEqual(['base', 'ubuntu', 'agent', 'desktop', 'ci', 'my-node']);

    const limited = await provider.template!.list({ limit: 2 });
    expect(limited).toHaveLength(2);

    const created = await provider.template!.create({ name: 'py', image: 'python:3.12-slim' } as never);
    expect(created).toMatchObject({ id: 'tpl_2', name: 'py', status: 'building', builtin: false });

    await expect(provider.template!.create({ name: 'no-img' })).rejects.toThrow(/image/);
    await expect(provider.template!.delete('base')).rejects.toThrow(/built-in/);
    await expect(provider.template!.delete('tpl_1')).resolves.toBeUndefined();
  });
});
