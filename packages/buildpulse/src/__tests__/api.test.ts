import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildpulse } from '../index';

type Call = { method: string; url: string; body?: unknown; headers: Record<string, string> };

const SBX = { id: '11111111-2222-3333-4444-555555555555', size: 'x64-2x', state: 'starting', createdAt: '2026-12-07T18:00:00Z' };

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** Answers each request with the next response from `answers` and records it. */
function mockFetch(answers: Array<(c: Call) => Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const body = typeof init.body === 'string' && init.method !== 'PUT' ? JSON.parse(init.body) : init.body;
      const c: Call = { method: init.method ?? 'GET', url, body, headers: init.headers as Record<string, string> };
      calls.push(c);
      const next = answers.shift();
      if (!next) throw new Error(`unexpected ${c.method} ${url}`);
      return next(c);
    }),
  );
  return calls;
}

const provider = () => buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example' });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('buildpulse api mapping', () => {
  it('creates with the bearer token and maps options', async () => {
    const calls = mockFetch([() => json(201, SBX)]);
    const sbx = await provider().instances.create({ name: 'bench', timeout: 90_000, metadata: { run: 7 } });
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls[0].url).toBe('https://api.example/api/v1/sandboxes');
    expect(calls[0].headers.Authorization).toBe('Bearer bp_test');
    expect(calls[0].headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].body).toEqual({ size: 'x64-2x', name: 'bench', timeoutSeconds: 90, metadata: { run: '7' } });
  });

  it('retries a 503 create with the same idempotency key', async () => {
    const calls = mockFetch([() => json(503, { error: 'no capacity' }, { 'Retry-After': '1' }), () => json(201, SBX)]);
    const sbx = await provider().instances.create();
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['Idempotency-Key']).toBe(calls[0].headers['Idempotency-Key']);
  });

  it('does not retry a 429', async () => {
    mockFetch([() => json(429, { error: 'limit', reason: 'create_rate_limited' }, { 'Retry-After': '5' })]);
    await expect(provider().instances.create()).rejects.toThrow(/429/);
  });

  it('runs a command, polling a 202 until it is done', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(202, { id: 4, state: 'delivered' }),
      () => json(200, { id: 4, state: 'done', exitCode: 3, stdout: 'hi\n', stderr: 'oops' }),
    ]);
    const sbx = await provider().instances.create({ envs: { A: '1' } });
    const result = await sbx.runCommand('echo hi', { env: { B: '2' }, cwd: '/root', timeout: 30_000 });
    expect(result).toMatchObject({ exitCode: 3, stdout: 'hi\n', stderr: 'oops' });
    expect(calls[1].body).toEqual({ command: 'echo hi', cwd: '/root', env: { A: '1', B: '2' }, timeoutSeconds: 30, waitSeconds: 45 });
    expect(calls[2].url).toBe(`https://api.example/api/v1/sandboxes/${SBX.id}/commands/4?waitSeconds=45`);
  });

  it('parses an exec answer that starts with keep-alive newlines', async () => {
    mockFetch([() => json(201, SBX), () => new Response('\n\n\n{"id":1,"state":"done","exitCode":0,"stdout":"ok"}', { status: 200 })]);
    const sbx = await provider().instances.create();
    expect((await sbx.runCommand('true')).stdout).toBe('ok');
  });

  it('waits for ready and retries an exec answered 409 while the host starts', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(409, { error: 'still starting', reason: 'starting' }),
      () => json(200, { ...SBX, state: 'ready' }),
      () => json(200, { id: 1, state: 'done', exitCode: 0, stdout: 'ok' }),
    ]);
    const sbx = await provider().instances.create();
    expect((await sbx.runCommand('true')).stdout).toBe('ok');
    expect(calls[2].url).toContain('?waitFor=ready&timeout=45');
  });

  it('reports a command that could not run', async () => {
    mockFetch([() => json(201, SBX), () => json(200, { id: 1, state: 'failed', error: 'sandbox failed' })]);
    const sbx = await provider().instances.create();
    await expect(sbx.runCommand('true')).rejects.toThrow(/sandbox failed/);
  });

  it('getById is null for a missing or deleted sandbox', async () => {
    mockFetch([() => json(404, { error: 'not found' }), () => json(200, { ...SBX, state: 'deleted' })]);
    expect(await provider().instances.getById(SBX.id)).toBeNull();
    expect(await provider().instances.getById(SBX.id)).toBeNull();
  });

  it('moves files through the files endpoint', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(200, { id: 2, state: 'done', bytes: 5 }),
      () => new Response('hello', { status: 200 }),
    ]);
    const sbx = await provider().instances.create();
    await sbx.filesystem.writeFile('/tmp/a b.txt', 'hello');
    expect(await sbx.filesystem.readFile('/tmp/a b.txt')).toBe('hello');
    expect(calls[1].method).toBe('PUT');
    expect(calls[1].url).toBe(`https://api.example/api/v1/sandboxes/${SBX.id}/files?path=%2Ftmp%2Fa%20b.txt`);
    expect(calls[1].body).toBe('hello');
    expect(calls[1].headers['Content-Type']).toBe('application/octet-stream');
  });

  it('waits for ready and retries a file write answered 409 while the sandbox starts', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(409, { error: 'sandbox is not in a state that allows this' }),
      () => json(200, { ...SBX, state: 'ready' }),
      () => json(200, { id: 2, state: 'done', bytes: 2 }),
    ]);
    const sbx = await provider().instances.create();
    await sbx.filesystem.writeFile('/tmp/x', 'hi');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'GET', 'PUT']);
  });

  it('does not retry a 409 on a sandbox that will not become ready', async () => {
    mockFetch([() => json(201, SBX), () => json(409, { error: 'paused' }), () => json(200, { ...SBX, state: 'paused' })]);
    const sbx = await provider().instances.create();
    await expect(sbx.filesystem.writeFile('/tmp/x', 'hi')).rejects.toThrow(/409/);
  });

  it('maps md to x64-2x and rules out other sizes', () => {
    const p = provider();
    expect(p.sizes.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { size: 'x64-2x' } });
    expect(p.sizes.resolve('lg').status).toBe('unsupported');
  });
});
