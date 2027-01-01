/**
 * Prime Intellect adapter against a local stub of Prime's control plane and
 * sandbox gateway (no API keys, no real sandboxes).
 */
import type http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectServerStream, encodeStartRequest } from '../connect';
import {
  apiError,
  commandStreamBackstopMs,
  createBody,
  expiresAt,
  infoStatus,
  notRunningError,
  parseErrorBody,
  primeIntellect,
  primeIntellectGpuAvailability,
  PrimeIntellectApiError,
  PrimeIntellectCapacityError,
  PrimeIntellectGpuNotEnabledError,
  PrimeIntellectSandboxNotRunningError,
  resolveConfig,
} from '../index';
import type { PrimeIntellectSandboxData } from '../index';
import {
  decodeStartRequest, endEvent, endOfStream, json, keepaliveEvent, sandbox, startEvent, startStub,
  stderrEvent, stdoutEvent, stream,
} from './stub';
import type { Handler, RecordedRequest, Stub } from './stub';

const ID = 'sbxabcdefghijklmnopqrstuvw';
const stubs: Stub[] = [];

afterEach(async () => {
  while (stubs.length > 0) await stubs.pop()!.close();
});

/**
 * A Prime world: sandbox CRUD, gateway auth, and a gateway whose Start handler
 * and file handlers the test supplies. Anything else goes to `extra`.
 */
async function world(opts: {
  created?: Record<string, unknown>;
  get?: (count: number) => Record<string, unknown> | null;
  start?: (req: RecordedRequest, res: http.ServerResponse) => void;
  extra?: Handler;
} = {}): Promise<Stub> {
  let gets = 0;
  const stub: Stub = await startStub(async (req, res) => {
    const p = req.path;
    if (req.method === 'POST' && p === '/api/v1/sandbox') return json(res, 201, sandbox({ ...opts.created, name: req.json?.name }));
    if (req.method === 'GET' && p === `/api/v1/sandbox/${ID}`) {
      const data = opts.get ? opts.get(++gets) : sandbox(opts.created);
      return data ? json(res, 200, data) : json(res, 404, { detail: 'Sandbox not found' });
    }
    if (req.method === 'DELETE' && p === `/api/v1/sandbox/${ID}`) return json(res, 200, { success: true, message: 'deleted' });
    if (req.method === 'POST' && p === `/api/v1/sandbox/${ID}/auth`) {
      return json(res, 200, { token: 'gw-token', gateway_url: `${stub.baseUrl}/gw/`, user_ns: 'ns', job_id: 'job', expires_at: new Date(Date.now() + 30 * 60_000).toISOString() });
    }
    if (p === '/gw/ns/job/command_session.CommandSession/Start') {
      if (opts.start) return opts.start(req, res);
      return stream(res, [startEvent(7), stdoutEvent('hi\n', 1), endEvent(0), endOfStream()]);
    }
    if (opts.extra) return opts.extra(req, res);
    return json(res, 404, { detail: `no route ${req.method} ${p}` });
  });
  stubs.push(stub);
  return stub;
}

const provider = (stub: Stub, extra: Record<string, unknown> = {}) => primeIntellect({ apiKey: 'pit_test', baseUrl: stub.baseUrl, ...extra });

describe('config', () => {
  it('reads PRIME_API_KEY / PRIME_TEAM_ID and strips a trailing slash', () => {
    const saved = { key: process.env.PRIME_API_KEY, team: process.env.PRIME_TEAM_ID };
    process.env.PRIME_API_KEY = 'pit_env';
    process.env.PRIME_TEAM_ID = 'team_1';
    try {
      expect(resolveConfig({ baseUrl: 'https://x.test/' })).toEqual({ apiKey: 'pit_env', baseUrl: 'https://x.test', teamId: 'team_1' });
      process.env.PRIME_TEAM_ID = '';
      expect(resolveConfig({})).toEqual({ apiKey: 'pit_env', baseUrl: 'https://api.primeintellect.ai' });
    } finally {
      if (saved.key === undefined) delete process.env.PRIME_API_KEY; else process.env.PRIME_API_KEY = saved.key;
      if (saved.team === undefined) delete process.env.PRIME_TEAM_ID; else process.env.PRIME_TEAM_ID = saved.team;
    }
  });

  it('explains how to get a key when none is set', () => {
    const saved = process.env.PRIME_API_KEY;
    delete process.env.PRIME_API_KEY;
    try {
      expect(() => resolveConfig({})).toThrow(/PRIME_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.PRIME_API_KEY = saved;
    }
  });
});

describe('createBody', () => {
  it('fills name, image, disk, lifetime, open egress, vm and an idempotency key', () => {
    const body = createBody({}, {});
    expect(body).toMatchObject({ docker_image: 'node:22', disk_size_gb: 32, timeout_minutes: 60, network_denylist: [], vm: true });
    expect(body.name).toMatch(/^computesdk-[0-9a-f]{8}$/);
    expect(body.idempotency_key).toMatch(/^[0-9a-f]{32}$/);
    expect(body).not.toHaveProperty('gpu_count');
  });

  it('maps image, envs, timeout (rounded up to minutes), name and team', () => {
    const body = createBody({ image: 'python:3.12' }, { image: 'alpine:3.20', envs: { A: '1' }, timeout: 90_001, name: 'job' } as any, 'team_9');
    expect(body).toMatchObject({ docker_image: 'alpine:3.20', environment_vars: { A: '1' }, timeout_minutes: 2, name: 'job', team_id: 'team_9' });
  });

  it('keeps the caller egress policy, or Prime deny-all with internet: false', () => {
    expect(createBody({}, { network_allowlist: ['pypi.org'] } as any)).toMatchObject({ network_allowlist: ['pypi.org'] });
    expect(createBody({}, { network_allowlist: ['pypi.org'] } as any)).not.toHaveProperty('network_denylist');
    const closed = createBody({ internet: false }, {});
    expect(closed).not.toHaveProperty('network_denylist');
    expect(closed).not.toHaveProperty('network_allowlist');
  });

  it('refuses templateId/snapshotId (Prime boots images)', () => {
    expect(() => createBody({}, { templateId: 't' })).toThrow(/image/);
    expect(() => createBody({}, { snapshotId: 's' })).toThrow(/image/);
  });

  it('sends a native on-demand GPU request with spot: false', () => {
    expect(createBody({}, { gpu_count: 1, gpu_type: 'H100_80GB' } as any)).toMatchObject({ gpu_count: 1, gpu_type: 'H100_80GB', spot: false });
  });
});

describe('lifecycle', () => {
  it('creates, waits for RUNNING, and returns the instance', async () => {
    let gets = 0;
    const stub = await world({ created: { status: 'PENDING' }, get: () => (++gets, sandbox({ status: gets > 1 ? 'RUNNING' : 'PROVISIONING' })) });
    const instance = await provider(stub).instances.create({ timeout: 600_000 });
    expect(instance.instanceId).toBe(ID);
    const create = stub.requests.find(r => r.method === 'POST' && r.path === '/api/v1/sandbox')!;
    expect(create.headers.authorization).toBe('Bearer pit_test');
    expect(create.json).toMatchObject({ timeout_minutes: 10, vm: true, docker_image: 'node:22' });
    expect(gets).toBe(2);
  }, 10_000);

  it('deletes a sandbox that fails to start and throws its error', async () => {
    const stub = await world({ created: { status: 'ERROR', errorType: 'IMAGE_UNBOOTABLE', errorMessage: 'no init' } });
    await expect(provider(stub).instances.create()).rejects.toMatchObject({
      name: 'PrimeIntellectSandboxNotRunningError', message: expect.stringContaining('IMAGE_UNBOOTABLE'),
    });
    expect(stub.requests.some(r => r.method === 'DELETE' && r.path === `/api/v1/sandbox/${ID}`)).toBe(true);
  });

  it('getById returns null for a missing or terminated sandbox', async () => {
    const missing = await world({ get: () => null });
    expect(await provider(missing).instances.getById(ID)).toBeNull();
    const gone = await world({ get: () => sandbox({ status: 'TERMINATED' }) });
    expect(await provider(gone).instances.getById(ID)).toBeNull();
    const live = await world();
    expect((await provider(live).instances.getById(ID))?.instanceId).toBe(ID);
  });

  it('lists active sandboxes across cursor pages', async () => {
    const stub = await world({
      extra: (req, res) => {
        if (req.method === 'GET' && req.path === '/api/v1/sandbox') {
          if (!req.query.get('cursor')) return json(res, 200, { sandboxes: [sandbox({ id: 'sbxaaaaaaaaaaaaaaaaaaaaaaaa' })], page: 1, per_page: 100, has_next: true, next_cursor: 'c2' });
          return json(res, 200, { sandboxes: [sandbox({ id: 'sbxbbbbbbbbbbbbbbbbbbbbbbbb' }), sandbox({ id: 'sbxcccccccccccccccccccccccc', status: 'TERMINATED' })], page: 2, per_page: 100, hasNext: false });
        }
        return json(res, 404, {});
      },
    });
    const list = await provider(stub, { teamId: 'team_1' }).instances.list();
    expect(list.map(s => s.instanceId)).toEqual(['sbxaaaaaaaaaaaaaaaaaaaaaaaa', 'sbxbbbbbbbbbbbbbbbbbbbbbbbb']);
    const first = stub.requests.find(r => r.path === '/api/v1/sandbox' && r.method === 'GET')!;
    expect(Object.fromEntries(first.query)).toMatchObject({ is_active: 'true', per_page: '100', team_id: 'team_1', page: '1' });
  });

  it('destroy deletes the sandbox, treats 404 as done, and drops the port network', async () => {
    const stub = await world({
      extra: (req, res) => {
        if (req.method === 'GET' && req.path === '/api/v1/sandbox/networks') return json(res, 200, { networks: [{ id: 'net1', name: `computesdk-${ID}`, rules: [] }] });
        if (req.method === 'DELETE' && req.path === '/api/v1/sandbox/networks/net1') return json(res, 200, {});
        return json(res, 404, { detail: 'nope' });
      },
    });
    await provider(stub).instances.destroy(ID);
    await provider(stub).instances.destroy('sbxmissingmissingmissing0');
    expect(stub.requests.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual([
      `/api/v1/sandbox/${ID}`, '/api/v1/sandbox/networks/net1', '/api/v1/sandbox/sbxmissingmissingmissing0',
    ]);
  });

  it('getInfo reports status, lifetime and GPU/preemption metadata', async () => {
    let preempted = false;
    const gpu = { gpuCount: 1, gpuType: 'RTX_PRO_6000B_96GB' };
    const stub = await world({
      created: gpu,
      get: () => sandbox(preempted ? { ...gpu, status: 'TERMINATED', errorType: 'PREEMPTED', terminationReason: 'platform_interrupted' } : gpu),
    });
    const instance = await provider(stub).instances.create({ gpuClass: { model: 'rtx-pro-6000', spot: true } });
    expect(instance.gpuPlacement).toMatchObject({ model: 'rtx-pro-6000', count: 1, preemptible: true });
    const running = await instance.getInfo();
    expect(running).toMatchObject({ provider: 'prime-intellect', status: 'running', timeout: 3_600_000 });
    expect(running.metadata).toMatchObject({ gpuCount: 1, gpuType: 'RTX_PRO_6000B_96GB', gpuModel: 'rtx-pro-6000', spot: true });
    preempted = true;
    const info = await instance.getInfo();
    expect(info.status).toBe('stopped');
    expect(info.metadata).toMatchObject({ errorType: 'PREEMPTED', terminationReason: 'platform_interrupted', preempted: true });
    expect(infoStatus({ status: 'ERROR' })).toBe('error');
    expect(infoStatus({ status: 'PENDING' })).toBe('running');
    expect(infoStatus({ status: 'PAUSED' })).toBe('stopped');
  });

  it('expiresAt counts timeoutMinutes from startedAt; negative means none', () => {
    expect(expiresAt(sandbox() as unknown as PrimeIntellectSandboxData)?.toISOString()).toBe('2027-01-01T01:00:10.000Z');
    expect(expiresAt(sandbox({ timeoutMinutes: -1 }) as unknown as PrimeIntellectSandboxData)).toBeNull();
  });

  it('extendLifetime adds to the total lifetime with PUT /timeout', async () => {
    const stub = await world({
      extra: (req, res) => {
        if (req.method === 'PUT' && req.path === `/api/v1/sandbox/${ID}/timeout`) return json(res, 200, sandbox({ timeoutMinutes: req.json.timeout_minutes }));
        return json(res, 404, {});
      },
    });
    const instance = await provider(stub).instances.create();
    await instance.extendLifetime!(30 * 60_000 + 1);
    expect(stub.requests.find(r => r.method === 'PUT')!.json).toEqual({ timeout_minutes: 60 + 31 });
    expect(await instance.getExpiresAt!()).toBeInstanceOf(Date);
  });

  it('pause refuses a GPU sandbox before calling Prime', async () => {
    const stub = await world({ created: { gpuCount: 1, gpuType: 'H100_80GB' } });
    const instance = await provider(stub).instances.create({ gpuClass: { model: 'h100', spot: true } });
    await expect(instance.pause!()).rejects.toThrow(/cannot pause a GPU sandbox/);
    expect(stub.requests.some(r => r.path.endsWith('/pause'))).toBe(false);
  });

  it('pause and resume wait for PAUSED and RUNNING', async () => {
    let state = 'RUNNING';
    const stub = await world({
      get: () => sandbox({ status: state }),
      extra: (req, res) => {
        if (req.path === `/api/v1/sandbox/${ID}/pause`) { state = 'PAUSED'; return json(res, 200, {}); }
        if (req.path === `/api/v1/sandbox/${ID}/resume`) { state = 'RUNNING'; return json(res, 200, {}); }
        return json(res, 404, {});
      },
    });
    const instance = await provider(stub).instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(stub.requests.filter(r => r.method === 'POST').map(r => r.path)).toEqual(['/api/v1/sandbox', `/api/v1/sandbox/${ID}/pause`, `/api/v1/sandbox/${ID}/resume`]);
  });
});

describe('commands (ConnectRPC CommandSession/Start)', () => {
  it('sends a Connect server-stream request and assembles stdout, stderr and the exit code', async () => {
    let seen: RecordedRequest | undefined;
    const stub = await world({
      start: (req, res) => {
        seen = req;
        stream(res, [startEvent(42), keepaliveEvent(), stdoutEvent('out-1 ', 1), stderrEvent('warn', 2), stdoutEvent('out-2', 3), endEvent(3), endOfStream()]);
      },
    });
    const instance = await provider(stub).instances.create();
    const result = await instance.runCommand('echo hi', { cwd: '/tmp', env: { FOO: 'bar' }, timeout: 12_345 });
    expect(result).toMatchObject({ stdout: 'out-1 out-2', stderr: 'warn', exitCode: 3 });
    expect(result.timedOut).toBeUndefined();
    expect(seen!.headers).toMatchObject({
      'content-type': 'application/connect+proto', 'connect-protocol-version': '1', 'connect-timeout-ms': '12345', authorization: 'Bearer gw-token',
    });
    const start = decodeStartRequest(seen!.body);
    expect(start.cmd).toBe('/bin/sh');
    expect(start.args[0]).toBe('-c');
    expect(start.args[1]).toContain('command -v bash');
    expect(start.args.slice(2)).toEqual(['sh', 'echo hi']);
    expect(start).toMatchObject({ envs: { FOO: 'bar' }, cwd: '/tmp', stdin: 0, afterSequence: 0 });
    expect(start.sessionUuid).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('decodes a negative exit code', async () => {
    const stub = await world({ start: (_req, res) => stream(res, [endEvent(-9), endOfStream()]) });
    const instance = await provider(stub).instances.create();
    expect((await instance.runCommand('kill -9 $$')).exitCode).toBe(-9);
  });

  it('defaults the command deadline to commandTimeoutMs', async () => {
    let timeout: string | undefined;
    const stub = await world({ start: (req, res) => { timeout = String(req.headers['connect-timeout-ms']); stream(res, [endEvent(0), endOfStream()]); } });
    await (await provider(stub).instances.create()).runCommand('true');
    expect(timeout).toBe('300000');
    await (await provider(stub, { commandTimeoutMs: 5_000 }).instances.create()).runCommand('true');
    expect(timeout).toBe('5000');
  });

  it('reports a timeout kill as exit 124 with timedOut', async () => {
    const stub = await world({ start: (_req, res) => stream(res, [stdoutEvent('partial', 1), endEvent(-15, { killCause: 1 }), endOfStream()]) });
    const result = await (await provider(stub).instances.create()).runCommand('sleep 99', { timeout: 1_000 });
    expect(result).toMatchObject({ exitCode: 124, timedOut: true, stdout: 'partial' });
  });

  it('flags truncated output', async () => {
    const stub = await world({ start: (_req, res) => stream(res, [endEvent(0, { truncated: true }), endOfStream()]) });
    expect((await (await provider(stub).instances.create()).runCommand('yes')).truncated).toBe(true);
  });

  it('runs a background command detached and returns at once', async () => {
    let start: ReturnType<typeof decodeStartRequest> | undefined;
    const stub = await world({ start: (req, res) => { start = decodeStartRequest(req.body); stream(res, [endEvent(0), endOfStream()]); } });
    const result = await (await provider(stub).instances.create()).runCommand('sleep 5', { background: true });
    expect(result.exitCode).toBe(0);
    expect(start!.args[3]).toBe('nohup sh -c "sleep 5" >/dev/null 2>&1 &');
  });

  it('refreshes the gateway token once on unauthenticated', async () => {
    let calls = 0;
    const stub = await world({
      start: (_req, res) => {
        calls++;
        if (calls === 1) return json(res, 401, { code: 'unauthenticated', message: 'token expired' });
        return stream(res, [stdoutEvent('ok', 1), endEvent(0), endOfStream()]);
      },
    });
    const result = await (await provider(stub).instances.create()).runCommand('echo ok');
    expect(result.stdout).toBe('ok');
    expect(stub.requests.filter(r => r.path === `/api/v1/sandbox/${ID}/auth`)).toHaveLength(2);
  });

  it('refreshes the token on a JSON 401 the gateway words as { error: "unauthorized" }', async () => {
    let calls = 0;
    const stub = await world({
      start: (_req, res) => {
        calls++;
        if (calls === 1) return json(res, 401, { error: 'unauthorized', message: 'token expired' });
        return stream(res, [stdoutEvent('ok', 1), endEvent(0), endOfStream()]);
      },
    });
    const result = await (await provider(stub).instances.create()).runCommand('echo ok');
    expect(result.stdout).toBe('ok');
    expect(calls).toBe(2);
    expect(stub.requests.filter(r => r.path === `/api/v1/sandbox/${ID}/auth`)).toHaveLength(2);
  });

  it('maps a failed unauthenticated retry through the sandbox state (preemption)', async () => {
    let calls = 0;
    const gpu = { gpuCount: 1, gpuType: 'H100_80GB' };
    const stub = await world({
      created: gpu,
      get: () => (calls >= 2 ? sandbox({ ...gpu, status: 'TERMINATED', errorType: 'PREEMPTED', terminationReason: 'platform_interrupted' }) : sandbox(gpu)),
      start: (_req, res) => {
        calls++;
        if (calls === 1) return json(res, 401, { code: 'unauthenticated', message: 'token expired' });
        return json(res, 404, { code: 'not_found', message: 'sandbox gone' });
      },
    });
    const instance = await provider(stub).instances.create({ gpuClass: { model: 'h100', spot: true } });
    const error = await instance.runCommand('python train.py').catch(e => e);
    expect(error).toBeInstanceOf(PrimeIntellectSandboxNotRunningError);
    expect(error).toMatchObject({ preempted: true, errorType: 'PREEMPTED' });
  });

  it('maps a retry the gateway still rejects to a PrimeIntellectApiError, not a raw ConnectRpcError', async () => {
    const stub = await world({ start: (_req, res) => json(res, 401, { code: 'unauthenticated', message: 'still expired' }) });
    const error = await (await provider(stub).instances.create()).runCommand('true').catch(e => e);
    expect(error).toBeInstanceOf(PrimeIntellectApiError);
    expect(error).toMatchObject({ status: 401, code: 'unauthenticated', message: expect.stringContaining('still expired') });
  });

  it('bounds the stream with a client-side signal past the command deadline, clamped to a timer', async () => {
    expect(commandStreamBackstopMs(12_345)).toBe(42_345);
    expect(commandStreamBackstopMs(9_999_999_999)).toBe(2_147_483_647);
    expect(commandStreamBackstopMs(2_147_483_647)).toBe(2_147_483_647);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const stub = await world();
      const instance = await provider(stub).instances.create();
      await instance.runCommand('true', { timeout: 12_345 });
      await instance.runCommand('true', { timeout: 9_999_999_999 });
      const args = timeout.mock.calls.map(call => call[0]);
      expect(args).toContain(42_345);
      expect(args).toContain(2_147_483_647);
      expect(args.every(ms => ms <= 2_147_483_647)).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  it('gives up on a stalled stream when the backstop fires, as a retryable command_stream_timeout', async () => {
    const stub = await world({
      // Headers and one event, then nothing: no end-of-stream ever comes.
      start: (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/connect+proto' }); res.write(startEvent(1)); },
    });
    const instance = await provider(stub).instances.create({ timeout: 600_000 });
    const real = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => real(ms === commandStreamBackstopMs(1_000) ? 100 : ms));
    try {
      const started = Date.now();
      const error = await instance.runCommand('sleep 999', { timeout: 1_000 }).catch(e => e);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(error).toBeInstanceOf(PrimeIntellectApiError);
      expect(error).toMatchObject({ status: 504, code: 'command_stream_timeout', retryable: true });
    } finally {
      timeout.mockRestore();
    }
  });

  it('connectServerStream rejects cleanly when its signal aborts mid-stream', async () => {
    const stub = await startStub((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/connect+proto' }); res.write(keepaliveEvent()); });
    stubs.push(stub);
    const events: string[] = [];
    const error = await connectServerStream({
      url: `${stub.baseUrl}/command_session.CommandSession/Start`, token: 't', timeoutMs: 1_000, userAgent: 'test',
      request: encodeStartRequest({ cmd: '/bin/sh', args: [], sessionUuid: 'u' }),
      onEvent: event => events.push(event.kind), signal: AbortSignal.timeout(100),
    }).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(['AbortError', 'TimeoutError']).toContain(error.name);
    expect(events).toEqual(['keepalive']);
  });

  it('turns a Connect end-of-stream error into an API error', async () => {
    const stub = await world({ start: (_req, res) => stream(res, [endOfStream({ code: 'internal', message: 'sandboxd crashed' })]) });
    await expect((await provider(stub).instances.create()).runCommand('true')).rejects.toMatchObject({ name: 'PrimeIntellectApiError', message: expect.stringContaining('sandboxd crashed') });
  });

  it('reports a preempted spot sandbox when the command stream is cut', async () => {
    let preempted = false;
    const stub = await world({
      created: { gpuCount: 1, gpuType: 'H100_80GB' },
      get: () => (preempted
        ? sandbox({ status: 'TERMINATED', gpuCount: 1, gpuType: 'H100_80GB', errorType: 'PREEMPTED', terminationReason: 'platform_interrupted' })
        : sandbox({ gpuCount: 1, gpuType: 'H100_80GB' })),
      start: (_req, res) => { preempted = true; json(res, 404, { code: 'not_found', message: 'sandbox gone' }); },
    });
    const instance = await provider(stub).instances.create({ gpuClass: { model: 'h100', spot: true } });
    const error = await instance.runCommand('python train.py').catch(e => e);
    expect(error).toBeInstanceOf(PrimeIntellectSandboxNotRunningError);
    expect(error).toMatchObject({ preempted: true, errorType: 'PREEMPTED', message: expect.stringContaining('preempted spot sandbox') });
    expect(error.message).toContain('1x H100_80GB (spot)');
  });
});

describe('filesystem', () => {
  it('writes through multipart /upload and reads through /download', async () => {
    const files = new Map<string, string>();
    const stub = await world({
      extra: (req, res) => {
        if (req.path === '/gw/ns/job/upload' && req.method === 'POST') {
          const text = req.body.toString('utf8');
          const content = text.split('\r\n\r\n')[1]!.split('\r\n--')[0]!;
          files.set(req.query.get('path')!, content);
          return json(res, 200, { success: true, path: req.query.get('path'), size: content.length, timestamp: 'now' });
        }
        if (req.path === '/gw/ns/job/download' && req.method === 'GET') {
          const content = files.get(req.query.get('path')!);
          if (content === undefined) return json(res, 404, { detail: 'File not found' });
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          return res.end(content);
        }
        return json(res, 404, {});
      },
    });
    const instance = await provider(stub).instances.create();
    await instance.filesystem.writeFile('/work/a b.txt', 'hello\nworld');
    const upload = stub.requests.find(r => r.path === '/gw/ns/job/upload')!;
    expect(upload.headers.authorization).toBe('Bearer gw-token');
    expect(upload.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(Object.fromEntries(upload.query)).toEqual({ path: '/work/a b.txt', sandbox_id: ID });
    expect(await instance.filesystem.readFile('/work/a b.txt')).toBe('hello\nworld');
    await expect(instance.filesystem.readFile('/missing')).rejects.toThrow(/not found/i);
  });

  it('maps a full disk (507) to a clear error', async () => {
    const stub = await world({ extra: (_req, res) => json(res, 507, { error: 'disk_full', message: 'no space' }) });
    const instance = await provider(stub).instances.create();
    await expect(instance.filesystem.writeFile('/x', 'y')).rejects.toThrow(/disk is full/);
  });

  it('runs mkdir/exists/remove as shell commands', async () => {
    const commands: string[] = [];
    const stub = await world({
      start: (req, res) => {
        const command = decodeStartRequest(req.body).args[3]!;
        commands.push(command);
        stream(res, [...(command.includes('echo yes') ? [stdoutEvent('yes\n', 1)] : []), endEvent(0), endOfStream()]);
      },
    });
    const instance = await provider(stub).instances.create();
    await instance.filesystem.mkdir('/work/dir');
    expect(await instance.filesystem.exists('/work/dir')).toBe(true);
    await instance.filesystem.remove('/work/dir');
    expect(commands.join('\n')).toMatch(/mkdir -p/);
    expect(commands.join('\n')).toMatch(/rm -rf/);
  });
});

describe('ports (networks)', () => {
  it('exposes a port with an internet rule on a per-sandbox network, keeping existing rules', async () => {
    let rules: any[] = [{ from: 'tag:a', to: 'tag:b', ports: [5432] }];
    let created = false;
    const stub = await world({
      extra: (req, res) => {
        if (req.method === 'GET' && req.path === '/api/v1/sandbox/networks') return json(res, 200, { networks: created ? [{ id: 'net1', name: `computesdk-${ID}`, rules }] : [] });
        if (req.method === 'POST' && req.path === '/api/v1/sandbox/networks') { created = true; return json(res, 201, { id: 'net1', name: req.json.name, rules: req.json.rules }); }
        if (req.method === 'PUT' && req.path === `/api/v1/sandbox/networks/net1/members/${ID}`) return json(res, 200, { sandbox_id: ID, tags: req.json.tags, synced: false });
        if (req.method === 'GET' && req.path === '/api/v1/sandbox/networks/net1') return json(res, 200, { id: 'net1', name: `computesdk-${ID}`, rules });
        if (req.method === 'PUT' && req.path === '/api/v1/sandbox/networks/net1/rules') { rules = req.json.rules; return json(res, 200, { id: 'net1', rules }); }
        return json(res, 404, {});
      },
    });
    const instance = await provider(stub).instances.create();
    expect(await instance.getUrl({ port: 8080 })).toBe(`https://8080-${ID}.sandbox-v2-prod.pinfra.io`);
    expect(await instance.getUrl({ port: 3000, protocol: 'wss' })).toBe(`wss://3000-${ID}.sandbox-v2-prod.pinfra.io`);
    expect(rules).toEqual([{ from: 'tag:a', to: 'tag:b', ports: [5432] }, { from: 'internet', to: 'tag:computesdk-public', ports: [3000, 8080] }]);
    expect(stub.requests.filter(r => r.method === 'POST' && r.path === '/api/v1/sandbox/networks')).toHaveLength(1);
    const member = stub.requests.find(r => r.path.includes('/members/'))!;
    expect(member.json).toEqual({ tags: ['computesdk-public'] });
  });

  it('refuses reserved and invalid ports', async () => {
    const stub = await world();
    const instance = await provider(stub).instances.create();
    await expect(instance.getUrl({ port: 2222 })).rejects.toThrow(/reserves port 2222/);
    await expect(instance.getUrl({ port: 0 })).rejects.toThrow(/Invalid port/);
  });
});

describe('error classification', () => {
  it('parses every documented error body shape', () => {
    expect(parseErrorBody(JSON.stringify({ error: { code: 'quota_exceeded', message: 'too many', request_id: 'r1', retryable: false }, detail: 'too many' })))
      .toEqual({ code: 'quota_exceeded', message: 'too many', requestId: 'r1', retryable: false });
    expect(parseErrorBody(JSON.stringify({ detail: 'Sandbox not found' }))).toEqual({ message: 'Sandbox not found', code: undefined });
    expect(parseErrorBody(JSON.stringify({ detail: 'gpu_on_demand_beta_required' }))).toMatchObject({ code: 'gpu_on_demand_beta_required' });
    expect(parseErrorBody(JSON.stringify({ detail: [{ loc: ['body', 'gpu_type'], msg: 'bad enum' }] })).message).toBe('body.gpu_type: bad enum');
    expect(parseErrorBody(JSON.stringify({ errors: [{ param: 'cpu_cores', details: 'too big' }] })).message).toBe('cpu_cores: too big');
    expect(parseErrorBody(JSON.stringify({ error: 'sandbox_terminated', message: 'gone' }))).toEqual({ code: 'sandbox_terminated', message: 'gone' });
    expect(parseErrorBody('<html>bad gateway</html>').message).toBe('<html>bad gateway</html>');
  });

  it('maps 403 gpu_on_demand_beta_required to a typed account refusal', () => {
    for (const body of [{ error: { code: 'gpu_on_demand_beta_required', message: 'beta', request_id: 'r' }, detail: 'beta' }, { detail: 'gpu_on_demand_beta_required' }]) {
      const error = apiError(403, JSON.stringify(body), 'create sandbox');
      expect(error).toBeInstanceOf(PrimeIntellectGpuNotEnabledError);
      expect(error).toMatchObject({ status: 403, code: 'gpu_on_demand_beta_required', fallback: false });
      expect(error.message).toMatch(/not enabled on this account/);
      expect(error.message).toMatch(/spot: true/);
    }
  });

  it('maps a 503 at capacity to a capacity error, and a plain 503 to an outage-shaped error', () => {
    const capacity = apiError(503, JSON.stringify({ error: { code: 'at_capacity', message: 'Sandbox cluster is at capacity', request_id: 'r' }, detail: '' }), 'create sandbox');
    expect(capacity).toBeInstanceOf(PrimeIntellectCapacityError);
    expect(capacity.message).toMatch(/has no capacity available/);
    const outage = apiError(503, JSON.stringify({ detail: 'Service Unavailable' }), 'create sandbox');
    expect(outage).not.toBeInstanceOf(PrimeIntellectCapacityError);
    expect(outage).toMatchObject({ status: 503, retryable: true });
  });

  it('words a hard 429 quota as an account limit', () => {
    const error = apiError(429, JSON.stringify({ error: { code: 'resource_limit_exceeded', message: 'GPU cap 2', request_id: 'r' }, detail: '' }), 'create sandbox');
    expect(error.message).toMatch(/account limit reached \(resource_limit_exceeded\)/);
    expect(error).toMatchObject({ status: 429, retryable: false });
  });

  it('maps a PLACEMENT_FAILED GPU sandbox to "no GPU capacity"', () => {
    const error = notRunningError(sandbox({ status: 'ERROR', gpuCount: 2, gpuType: 'H200_141GB', spot: true, errorType: 'PLACEMENT_FAILED', errorMessage: 'No capacity was available' }) as any);
    expect(error).toBeInstanceOf(PrimeIntellectCapacityError);
    expect(error.message).toMatch(/has no GPU capacity available for 2x H200_141GB \(spot\)/);
    const cpu = notRunningError(sandbox({ status: 'ERROR', errorType: 'PLACEMENT_TIMEOUT' }) as any);
    expect(cpu.message).toMatch(/has no capacity available for sandbox/);
  });

  // The platform's router (benchmarks-platform lib/providers/placement.ts) reads these
  // phrases; the patterns below are copied from PROVIDER_CAPACITY_PATTERNS and
  // ACCOUNT_LIMIT_PATTERNS so a rewording here that would break routing fails a test.
  const CAPACITY = [
    /\bno\s+(?:[\w-]+\s+){0,3}capacity\b|\bout\s+of\s+capacity\b|\binsufficient\s+capacity\b|\bcapacity\s+(?:unavailable|exhausted|exceeded)\b/i,
  ];
  const ACCOUNT = [
    /\bquota\s+exceeded\b|\bexceeds?\s+(?:your\s+|account\s+|plan\s+|tier\s+|org\s+|maximum\s+|max\s+)?(?:quota|limit|allowance|tier|plan)\b/i,
    /\b(?:account|plan|tier|org|vcpu|cpu|memory|ram|concurrency|sandbox)\s+limit\b/i,
    /\bunauthorized\b|\bforbidden\b|\b401\b|\b402\b|\b403\b|\bpermission\s+denied\b|\binvalid\s+(?:api|key|token|credential)\b/i,
  ];
  const text = (error: PrimeIntellectApiError) => `${error.code ?? ''} ${error.message}`;

  it('capacity messages read as capacity, never as an account limit', () => {
    const errors = [
      notRunningError(sandbox({ status: 'ERROR', gpuCount: 8, gpuType: 'RTX_PRO_6000B_96GB', spot: false, errorType: 'PLACEMENT_FAILED', errorMessage: 'No capacity was available to start this sandbox. Retry later.' }) as any),
      notRunningError(sandbox({ status: 'ERROR', errorType: 'PLACEMENT_NO_CAPACITY' }) as any),
      apiError(503, JSON.stringify({ detail: 'at capacity' }), 'create sandbox'),
      new PrimeIntellectCapacityError(`Prime Intellect has no GPU capacity available for 1x H100_80GB on sandbox ${ID}: still PENDING after 600 s`),
    ];
    for (const error of errors) {
      expect(CAPACITY.some(p => p.test(text(error))), error.message).toBe(true);
      expect(ACCOUNT.some(p => p.test(text(error))), error.message).toBe(false);
    }
  });

  it('the on-demand beta refusal and hard quotas read as account problems', () => {
    const beta = apiError(403, JSON.stringify({ detail: 'gpu_on_demand_beta_required' }), 'create sandbox');
    const quota = apiError(429, JSON.stringify({ error: { code: 'sandbox_limit_exceeded', message: 'max', request_id: 'r' }, detail: '' }), 'create sandbox');
    for (const error of [beta, quota]) expect(ACCOUNT.some(p => p.test(text(error))), error.message).toBe(true);
  });

  it('create surfaces the typed errors', async () => {
    const stub = await startStub((req, res) => json(res, 403, { error: { code: 'gpu_on_demand_beta_required', message: 'On-demand GPUs are in beta', request_id: 'req_1' }, detail: 'On-demand GPUs are in beta' }));
    stubs.push(stub);
    await expect(provider(stub).instances.create({ gpuClass: { model: 'h100' } })).rejects.toBeInstanceOf(PrimeIntellectGpuNotEnabledError);
    expect(stub.requests[0]!.json).toMatchObject({ gpu_count: 1, gpu_type: 'H100_80GB', spot: false });
  });

  it('a GPU create still PENDING at the ready deadline is a capacity miss (and is deleted)', async () => {
    const stub = await world({ created: { status: 'PENDING', gpuCount: 1, gpuType: 'A100_80GB' } });
    const error = await provider(stub, { readyTimeoutMs: 1 }).instances.create({ gpuClass: { model: 'a100-80', spot: true } }).catch(e => e);
    expect(error).toBeInstanceOf(PrimeIntellectCapacityError);
    expect(error.message).toMatch(/no GPU capacity available for 1x A100_80GB \(spot\)/);
    expect(stub.requests.some(r => r.method === 'DELETE')).toBe(true);
  });

  it('a CPU create past the ready deadline is a retryable timeout, not capacity', async () => {
    const stub = await world({ created: { status: 'PROVISIONING' } });
    const error = await provider(stub, { readyTimeoutMs: 1 }).instances.create().catch(e => e);
    expect(error).toBeInstanceOf(PrimeIntellectApiError);
    expect(error).not.toBeInstanceOf(PrimeIntellectCapacityError);
    expect(error).toMatchObject({ code: 'ready_timeout', retryable: true });
  });
});

describe('GPU availability', () => {
  it('queries /gpu-availability with the canonical type and maps models', async () => {
    const stub = await startStub((_req, res) => json(res, 200, { gpus: [
      { gpu_type: 'H100_80GB', available: true, sxm: true },
      { gpu_type: 'RTX_PRO_6000B_96GB', available: false, sxm: false },
      { gpu_type: 'B200_180GB', available: true, sxm: true },
    ] }));
    stubs.push(stub);
    const all = await primeIntellectGpuAvailability({ apiKey: 'k', baseUrl: stub.baseUrl, teamId: 't1' }, { count: 2, spot: true });
    expect(all).toEqual([
      { gpuType: 'H100_80GB', model: 'h100', available: true, sxm: true },
      { gpuType: 'RTX_PRO_6000B_96GB', model: 'rtx-pro-6000', available: false, sxm: false },
      { gpuType: 'B200_180GB', available: true, sxm: true },
    ]);
    expect(Object.fromEntries(stub.requests[0]!.query)).toEqual({ gpu_count: '2', spot: 'true', team_id: 't1' });
    await primeIntellectGpuAvailability({ apiKey: 'k', baseUrl: stub.baseUrl }, { model: 'rtx-pro-6000' });
    expect(stub.requests[1]!.query.get('gpu_type')).toBe('RTX_PRO_6000B_96GB');
    expect(await primeIntellectGpuAvailability({ apiKey: 'k', baseUrl: stub.baseUrl }, { model: 't4' })).toEqual([]);
    expect(stub.requests).toHaveLength(2);
  });
});
