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
  it('declares a 24 hour lifetime cap that cannot be extended', () => {
    expect(provider().sandbox.lifetime).toEqual({ maxMs: 86_400_000, extendable: false });
  });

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
    expect((await sbx.runCommand('true', { timeout: 10_000 })).stdout).toBe('ok');
  });

  it('waits for ready and retries an exec answered 409 while the host starts', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(409, { error: 'still starting', reason: 'starting' }),
      () => json(200, { ...SBX, state: 'ready' }),
      () => json(200, { id: 1, state: 'done', exitCode: 0, stdout: 'ok' }),
    ]);
    const sbx = await provider().instances.create();
    expect((await sbx.runCommand('true', { timeout: 10_000 })).stdout).toBe('ok');
    expect(calls[2].url).toContain('?waitFor=ready&timeout=45');
  });

  it('returns 124 when the API kills a command at its timeout', async () => {
    const calls = mockFetch([() => json(201, SBX), () => json(200, { id: 1, state: 'done', exitCode: 137, stdout: 'partial', durationMs: 2_000 })]);
    const sbx = await provider().instances.create();
    const result = await sbx.runCommand('sleep 99', { timeout: 2_000 });
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
    expect((calls[1].body as { timeoutSeconds: number }).timeoutSeconds).toBe(2);
  });

  it('keeps a 137 from a command that died before its timeout', async () => {
    mockFetch([() => json(201, SBX), () => json(200, { id: 1, state: 'done', exitCode: 137, durationMs: 100 })]);
    const sbx = await provider().instances.create();
    expect((await sbx.runCommand('kill -9 $$', { timeout: 60_000 })).exitCode).toBe(137);
  });

  it('runs a command with no timeout, or one over 600 s, as a shell job instead of one capped exec', async () => {
    for (const timeout of [undefined, 3_600_000]) {
      const calls = mockFetch([() => json(201, SBX), () => json(200, { id: 1, state: 'done', exitCode: 1, stderr: 'stop' })]);
      const sbx = await provider().instances.create();
      await sbx.runCommand('make build', timeout === undefined ? {} : { timeout }).catch(() => {});
      const body = calls[1].body as { command: string };
      expect(body.command).not.toBe('make build');
      vi.unstubAllGlobals();
    }
  });

  it('reports a command that could not run', async () => {
    mockFetch([() => json(201, SBX), () => json(200, { id: 1, state: 'failed', error: 'sandbox failed' })]);
    const sbx = await provider().instances.create();
    await expect(sbx.runCommand('true', { timeout: 10_000 })).rejects.toThrow(/sandbox failed/);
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

  it('stops after one retry when a ready sandbox keeps answering 409', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(409, { error: 'a snapshot is in progress', reason: 'snapshot_in_progress' }),
      () => json(200, { ...SBX, state: 'ready' }),
      () => json(409, { error: 'a snapshot is in progress', reason: 'snapshot_in_progress' }),
      () => json(200, { ...SBX, state: 'ready' }),
    ]);
    const sbx = await provider().instances.create();
    await expect(sbx.filesystem.writeFile('/tmp/x', 'hi')).rejects.toThrow(/409/);
    // create, write, wait, one retry, wait: then the error surfaces instead of spinning until the deadline.
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'GET', 'PUT', 'GET']);
  });

  it('gets a signed preview URL by default and hands the same one out again', async () => {
    const url = `https://3000-${SBX.id}.sbx.example/?bp_preview=abc.secret`;
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const calls = mockFetch([() => json(201, SBX), () => json(200, { id: 'abc', port: 3000, public: false, url, token: 'abc.secret', expiresAt })]);
    const sbx = await provider().instances.create();
    expect(await sbx.getUrl({ port: 3000 })).toBe(url);
    expect(await sbx.getUrl({ port: 3000, protocol: 'wss' })).toBe(url.replace('https:', 'wss:'));
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe('POST');
    expect(calls[1].url).toBe(`https://api.example/api/v1/sandboxes/${SBX.id}/ports/3000/url`);
    expect(calls[1].body).toEqual({ public: false });
  });

  it('asks for a public URL only when told to', async () => {
    const url = `https://8080-${SBX.id}.sbx.example/`;
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const calls = mockFetch([() => json(201, SBX), () => json(200, { id: 'public', port: 8080, public: true, url, expiresAt })]);
    const sbx = await provider().instances.create();
    expect(await sbx.getUrl({ port: 8080, public: true })).toBe(url);
    expect(calls[1].body).toEqual({ public: true });
    await expect(sbx.getUrl({ port: 8080, public: true, newToken: true })).rejects.toThrow(/no token/);
  });

  it('newToken makes a new signed URL and revokes the port\'s earlier ones', async () => {
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const view = (id: string) => ({ id, port: 3000, public: false, url: `https://3000-x.sbx.example/?bp_preview=${id}.s`, token: `${id}.s`, expiresAt });
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(200, view('old')),
      () => json(200, view('new')),
      () =>
        json(200, {
          urls: [
            { id: 'old', port: 3000, public: false },
            { id: 'new', port: 3000, public: false },
            { id: 'public', port: 3000, public: true },
            { id: 'other', port: 4000, public: false },
          ],
        }),
      () => json(200, { revoked: 1 }),
    ]);
    const sbx = await provider().instances.create();
    expect(await sbx.getUrl({ port: 3000 })).toContain('bp_preview=old');
    expect(await sbx.getUrl({ port: 3000, newToken: true })).toContain('bp_preview=new');
    expect(calls.slice(2).map((c) => `${c.method} ${c.url.replace('https://api.example/api/v1', '')}`)).toEqual([
      `POST /sandboxes/${SBX.id}/ports/3000/url`,
      `GET /sandboxes/${SBX.id}/urls`,
      `DELETE /sandboxes/${SBX.id}/ports/3000/url?id=old`,
    ]);
  });

  it('creates from a snapshot without a template or default size', async () => {
    const calls = mockFetch([() => json(201, SBX)]);
    await provider().instances.create({ snapshotId: 'snap-1', templateId: 'default', name: 'from-snap' });
    expect(calls[0].body).toEqual({ snapshotId: 'snap-1', name: 'from-snap' });
  });

  it('retries a create from a snapshot that is not ready, with a new idempotency key', async () => {
    const calls = mockFetch([
      () => json(409, { error: 'not ready', reason: 'snapshot_not_ready' }, { 'Retry-After': '1' }),
      () => json(201, SBX),
    ]);
    const sbx = await provider().instances.create({ snapshotId: 'snap-1' });
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls[1].headers['Idempotency-Key']).not.toBe(calls[0].headers['Idempotency-Key']);
  });

  it('does not retry a create from a failed snapshot', async () => {
    mockFetch([() => json(409, { error: 'failed', reason: 'snapshot_failed' })]);
    await expect(provider().instances.create({ snapshotId: 'snap-1' })).rejects.toThrow(/snapshot_failed/);
  });

  const SNAP = { id: 'snap-1', state: 'ready', sourceSandboxId: SBX.id, memory: true, bytes: 42, createdAt: '2026-12-08T10:00:00Z' };

  it('snapshots a sandbox, mapping scope disk to memory false', async () => {
    const calls = mockFetch([() => json(201, SNAP), () => json(201, { ...SNAP, memory: false })]);
    const p = provider();
    const full = await p.snapshot!.create(SBX.id, { name: 'deps', metadata: { run: '7' } });
    expect(full).toMatchObject({ id: 'snap-1', provider: 'buildpulse', metadata: { state: 'ready', memory: true, sourceSandboxId: SBX.id } });
    expect(calls[0].url).toBe(`https://api.example/api/v1/sandboxes/${SBX.id}/snapshots`);
    expect(calls[0].body).toEqual({ name: 'deps', metadata: { run: '7' }, waitSeconds: 45 });
    const disk = await p.snapshot!.create(SBX.id, { scope: 'disk' });
    expect(calls[1].body).toEqual({ memory: false, waitSeconds: 45 });
    expect((disk as { metadata: { memory: boolean } }).metadata.memory).toBe(false);
  });

  it('waits for a starting sandbox before snapshotting it, but not past another 409', async () => {
    const calls = mockFetch([
      () => json(409, { error: 'starting', reason: 'starting' }),
      () => json(200, { ...SBX, state: 'ready' }),
      () => json(201, SNAP),
      () => json(409, { error: 'busy', reason: 'snapshot_in_progress' }),
    ]);
    const p = provider();
    expect((await p.snapshot!.create(SBX.id)).id).toBe('snap-1');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'POST']);
    await expect(p.snapshot!.create(SBX.id)).rejects.toThrow(/snapshot_in_progress/);
  });

  it('deletes a failed snapshot and throws', async () => {
    const calls = mockFetch([() => json(201, { ...SNAP, state: 'failed', failure: 'disk full' }), () => json(200, { ...SNAP, state: 'deleted' })]);
    await expect(provider().snapshot!.create(SBX.id)).rejects.toThrow(/disk full/);
    expect(calls[1].method).toBe('DELETE');
    expect(calls[1].url).toBe('https://api.example/api/v1/snapshots/snap-1');
  });

  it('lists, waits for and deletes snapshots', async () => {
    const calls = mockFetch([
      () => json(200, { snapshots: [SNAP, { ...SNAP, id: 'snap-2' }], totalBytes: 84 }),
      () => json(200, { ...SNAP, state: 'creating' }),
      () => json(200, SNAP),
      () => json(404, { error: 'not found', reason: 'snapshot_not_found' }),
    ]);
    const p = provider();
    const rows = await p.snapshot!.list({ instanceId: SBX.id, limit: 1 });
    expect(rows.map((r: { id: string }) => r.id)).toEqual(['snap-1']);
    expect(calls[0].url).toBe(`https://api.example/api/v1/snapshots?sandboxId=${SBX.id}`);
    await p.snapshot!.waitUntilReady!('snap-1', { timeoutMs: 60_000 });
    expect(calls[1].url).toBe('https://api.example/api/v1/snapshots/snap-1?waitFor=ready&timeout=45');
    await p.snapshot!.delete('snap-1');
    expect(calls[3].method).toBe('DELETE');
  });

  it('waitUntilReady throws for a failed snapshot', async () => {
    mockFetch([() => json(200, { ...SNAP, state: 'failed', failure: 'boom' })]);
    await expect(provider().snapshot!.waitUntilReady!('snap-1')).rejects.toThrow(/failed: boom/);
  });

  it('maps md to x64-2x and rules out other sizes', () => {
    const p = provider();
    expect(p.sizes.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { size: 'x64-2x' } });
    expect(p.sizes.resolve('lg').status).toBe('unsupported');
  });
});
