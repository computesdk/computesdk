import { runProviderTestSuite } from '@computesdk/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { goldenhoop, GoldenHoopMutationUnknownError } from '../index';

const sandboxId = '7ee468d5-1e71-4b77-8a27-48ae9d33c235';
const otherId = '8ee468d5-1e71-4b77-8a27-48ae9d33c235';
const operationId = 'fffe2faa-8a06-49e7-a126-e59e0c5562bc';
const executionId = '1a94160d-cc0f-42c5-9d8b-470d09fa4184';
const config = {
  baseUrl: 'http://127.0.0.1:18087/gh',
  apiToken: 'fake-goldenhoop-token-for-unit-tests',
  profile: 'local-gvisor',
  image: 'node:22-bookworm-slim',
};

const liveRequested = process.env.GOLDENHOOP_RUN_INTEGRATION === '1' ||
  process.env.COMPUTESDK_REQUIRE_INTEGRATION === '1';
const live = liveRequested && !!(
  process.env.GOLDENHOOP_ENDPOINT && process.env.GOLDENHOOP_API_TOKEN &&
  process.env.GOLDENHOOP_PROFILE && process.env.GOLDENHOOP_IMAGE
);

if (liveRequested && !live) throw new Error('GoldenHoop live tests require all four GoldenHoop environment settings');

runProviderTestSuite({
  name: 'goldenhoop',
  provider: goldenhoop(live ? {} : config),
  skipIntegration: !live,
  supportsGetUrl: false,
  supportsFilesystem: true,
  filesystemBasePath: '/workspace',
  expectProcessRuntime: { streaming: 'native' },
  failFastOnCreateError: true,
});

function sandbox(state = 'running', cleanup = 'not_required', id = sandboxId) {
  return {
    id,
    state,
    cleanup,
    profile: config.profile,
    image: config.image,
    created_at: '2026-01-01T00:00:00Z',
    expires_at: '2026-01-01T00:30:00Z',
  };
}

function operation(state: string) {
  return { id: operationId, resource_id: sandboxId, state };
}

function frame(sequence: number, kind: string, data: object) {
  return [
    'event: execution',
    `id: ${executionId}:${sequence}`,
    `data: ${JSON.stringify({ sequence, execution_id: executionId, kind, data })}`,
    '',
    '',
  ].join('\r\n');
}

function completed(sequence: number, fields: object = {}) {
  return frame(sequence, 'completed', {
    id: executionId,
    sandbox_id: sandboxId,
    state: 'succeeded',
    exit_code: 0,
    cleanup: 'complete',
    output_truncated: false,
    ...fields,
  });
}

function chunk(sequence: number, kind: 'stdout' | 'stderr', bytes: Buffer) {
  return frame(sequence, kind, { encoding: 'base64', data: bytes.toString('base64') });
}

function stream(text: string) {
  return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
}

function mockApi(...responses: Response[]) {
  const fetch = vi.fn<Parameters<typeof globalThis.fetch>, Promise<Response>>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function interruptedResponse() {
  let sentPrefix = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (sentPrefix) {
        controller.error(new TypeError('connection interrupted'));
      } else {
        sentPrefix = true;
        controller.enqueue(new TextEncoder().encode('{"id":'));
      }
    },
  }), { status: 202 });
}

async function reconnect() {
  const result = await goldenhoop(config).instances.getById(sandboxId);
  if (!result) throw new Error('Expected test sandbox');
  return result;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('GoldenHoop REST adapter', () => {
  it('requires TLS for non-loopback hosts and rejects credentials in URLs', () => {
    expect(() => goldenhoop({ ...config, baseUrl: 'http://sandbox.example' })).toThrow(/HTTPS/);
    expect(() => goldenhoop({ ...config, baseUrl: 'https://user:pass@sandbox.example' })).toThrow(/credentials/);
    expect(() => goldenhoop({ ...config, baseUrl: 'https://sandbox.example/gh' })).not.toThrow();
  });

  it('waits for provisioning and collection, and hides collected records from list and lookup', async () => {
    const fetch = mockApi(
      Response.json({ sandbox: sandbox('pending'), operation: operation('pending') }, { status: 202 }),
      Response.json(operation('succeeded')),
      Response.json(sandbox()),
      Response.json(sandbox()),
      Response.json(operation('pending'), { status: 202 }),
      Response.json(operation('succeeded')),
      Response.json(sandbox('terminated', 'pending')),
      Response.json(sandbox('terminated', 'complete')),
      Response.json(sandbox('terminated', 'complete')),
      Response.json({ items: [sandbox('terminated', 'complete')], next_cursor: sandboxId }),
      Response.json({ items: [sandbox('running', 'not_required', otherId)], next_cursor: null }),
      Response.json(sandbox('terminated', 'complete')),
    );
    const provider = goldenhoop(config);
    const instance = await provider.instances.create({ timeout: 2000 });
    expect(instance.instanceId).toBe(sandboxId);
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    const create = fetch.mock.calls[0][1];
    expect(JSON.parse(String(create?.body))).toEqual({ profile: config.profile, image: config.image, ttl_seconds: 2 });
    const createKey = new Headers(create?.headers).get('idempotency-key');
    expect(createKey).toMatch(/^[0-9a-f-]+$/);
    await instance.destroy();
    const termination = fetch.mock.calls[4][1];
    expect(termination?.method).toBe('DELETE');
    expect(new Headers(termination?.headers).get('idempotency-key')).not.toBe(createKey);
    expect(await provider.instances.getById(sandboxId)).toBeNull();
    expect((await provider.instances.list()).map((item) => item.instanceId)).toEqual([otherId]);
    expect(String(fetch.mock.calls[10][0])).toContain(`after=${sandboxId}`);
    await provider.instances.destroy(sandboxId);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  });

  it('recovers accepted create and command responses with stable bodies and keys', async () => {
    const fetch = vi.fn<Parameters<typeof globalThis.fetch>, Promise<Response>>();
    const accepted = new Map<string, { body: string; response: object }>();
    let created = 0;
    let executed = 0;
    fetch.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === 'POST') {
        const key = new Headers(init.headers).get('idempotency-key');
        expect(key).toBeTruthy();
        if (!key) throw new Error('Test expected an idempotency key');
        const body = String(init.body);
        const prior = accepted.get(key);
        if (prior) {
          expect(body).toBe(prior.body);
          return Response.json(prior.response, { status: 202 });
        }
        const isCommand = path.endsWith('/commands');
        if (isCommand) executed += 1;
        else created += 1;
        const response = isCommand
          ? { id: executionId, sandbox_id: sandboxId }
          : { sandbox: sandbox('pending'), operation: operation('succeeded') };
        accepted.set(key, { body, response });
        return interruptedResponse();
      }
      if (path.endsWith('/events')) return stream(completed(1));
      return Response.json(sandbox());
    });
    vi.stubGlobal('fetch', fetch);
    const instance = await goldenhoop(config).instances.create();
    expect(instance.instanceId).toBe(sandboxId);
    expect((await instance.runCommand('true')).exitCode).toBe(0);
    expect([created, executed]).toEqual([1, 1]);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(4);
  });

  it('reports a recoverable correlation key after bounded response loss', async () => {
    const fetch = vi.fn<Parameters<typeof globalThis.fetch>, Promise<Response>>()
      .mockRejectedValue(new TypeError('connection reset'));
    vi.stubGlobal('fetch', fetch);
    const outcome = await goldenhoop(config).instances.create().catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(GoldenHoopMutationUnknownError);
    expect(fetch).toHaveBeenCalledTimes(3);
    const keys = fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('idempotency-key'));
    expect(new Set(keys).size).toBe(1);
    expect(outcome).toMatchObject({ idempotencyKey: keys[0] });
    expect(String(outcome)).not.toContain(config.apiToken);
  });

  it.each([401, 403, 409])('returns HTTP %s without replaying the request', async (status) => {
    const fetch = mockApi(new Response(null, { status }));
    await expect(goldenhoop(config).instances.create()).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('resumes output from the last complete frame without a second command POST', async () => {
    const utf8 = Buffer.from('你好');
    const command = `node -e 'process.stdout.write(process.argv[1])' 'a b "$x"; literal'`;
    const fetch = mockApi(
      Response.json(sandbox()),
      Response.json({ id: executionId, sandbox_id: sandboxId }, { status: 202 }),
      stream(chunk(1, 'stdout', utf8.subarray(0, 2)) + 'event: execution\r\nid: incomplete'),
      stream(chunk(2, 'stdout', utf8.subarray(2)) + chunk(3, 'stderr', Buffer.from('stderr\n')) +
        completed(4, { state: 'failed', exit_code: 7 })),
    );
    const instance = await reconnect();
    const received: string[] = [];
    const result = await instance.runCommand(command, { cwd: '/workspace', onStdout: (text) => received.push(text) });
    expect(result).toMatchObject({ stdout: '你好', stderr: 'stderr\n', exitCode: 7 });
    expect(result.durationMs).toBeGreaterThan(0);
    expect(received.join('')).toBe(result.stdout);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({
      argv: ['/bin/sh', '-c', command],
      cwd: '/workspace',
    });
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('authorization')).toBe(`Bearer ${config.apiToken}`);
    expect(String(fetch.mock.calls[1][1]?.body)).not.toContain(config.apiToken);
    expect(new Headers(fetch.mock.calls[3][1]?.headers).get('last-event-id')).toBe(`${executionId}:1`);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it.each([
    ['missing exit code', completed(1, { exit_code: null }), /confirmed command exit/],
    ['truncated output', completed(1, { output_truncated: true }), /truncated/],
    ['uncollected execution', completed(1, { cleanup: 'pending' }), /cleanup/],
    ['wrong event identity', completed(1).replace(`${executionId}:1`, `${otherId}:1`), /identity or sequence/],
    ['a confirmed timeout', completed(1, { state: 'timed_out', exit_code: null }), /timed out/],
    ['a confirmed cancellation', completed(1, { state: 'cancelled', exit_code: null }), /cancelled/],
  ] as const)('rejects %s', async (_label, output, error) => {
    mockApi(
      Response.json(sandbox()),
      Response.json({ id: executionId, sandbox_id: sandboxId }, { status: 202 }),
      stream(output),
    );
    await expect((await reconnect()).runCommand('echo hello')).rejects.toThrow(error);
  });

  it('rejects a stream that never delivers a completed event', async () => {
    const fetch = mockApi(
      Response.json(sandbox()),
      Response.json({ id: executionId, sandbox_id: sandboxId }, { status: 202 }),
      stream(''), stream(''), stream(''),
    );
    await expect((await reconnect()).runCommand('echo hello')).rejects.toThrow(/without a confirmed result/);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('reports unsupported background mode and port URLs before issuing a request', async () => {
    const fetch = mockApi(Response.json(sandbox()));
    const instance = await reconnect();
    await expect(instance.runCommand('echo hello', { background: true })).rejects.toThrow(/background mode/);
    await expect(instance.getUrl({ port: 3000 })).rejects.toThrow(/published port/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects subsecond command timeouts before dispatch and the egress option with its SDK prefix', async () => {
    const fetch = mockApi(Response.json(sandbox()));
    const instance = await reconnect();
    await expect(instance.runCommand('sleep 0.2', { timeout: 50 })).rejects.toThrow(/whole seconds/);
    await expect(instance.runCommand('pwd', { cwd: '/tmp' })).rejects.toThrow(/workspace/);
    await expect(goldenhoop(config).instances.create({ egress: 'open' })).rejects.toThrow(/^egress:/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps workspace paths and binary payloads on the native file API', async () => {
    const data = Buffer.from('workspace data ✓\n', 'utf8');
    const fetch = mockApi(
      Response.json(sandbox()),
      new Response(null, { status: 204 }),
      Response.json({ data_base64: data.toString('base64') }),
      Response.json([{ path: 'file & name.txt', kind: 'file', size: data.length }]),
      Response.json([{ path: 'file & name.txt', kind: 'file', size: data.length }]),
    );
    const instance = await reconnect();
    await instance.filesystem.writeFile('/workspace/file & name.txt', data.toString());
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
      path: 'file & name.txt',
      data_base64: data.toString('base64'),
    });
    expect(await instance.filesystem.readFile('file & name.txt')).toBe(data.toString());
    expect(new URL(String(fetch.mock.calls[2][0])).searchParams.get('path')).toBe('file & name.txt');
    expect(await instance.filesystem.readdir('/workspace/')).toEqual([{ name: 'file & name.txt', type: 'file', size: data.length }]);
    expect(await instance.filesystem.readdir('/workspace')).toEqual([{ name: 'file & name.txt', type: 'file', size: data.length }]);
    expect(fetch.mock.calls[3][0]).toBe(fetch.mock.calls[4][0]);
    await expect(instance.filesystem.readFile('../outside.txt')).rejects.toThrow(/workspace/);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
