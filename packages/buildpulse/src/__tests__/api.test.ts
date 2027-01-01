import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildpulse } from '../index';

type Call = { method: string; url: string; body?: unknown; headers: Record<string, string> };

// What a create that waited answers: the sandbox ready.
const SBX = { id: '11111111-2222-3333-4444-555555555555', size: 'x64-2x', state: 'ready', createdAt: '2026-12-07T18:00:00Z' };

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** Answers each request with the next response from `answers` and records it. */
function mockFetch(answers: Array<(c: Call) => Response | Promise<Response>>) {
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
  it('declares a 24 hour maximum lifetime that cannot be extended', () => {
    expect(provider().sandbox.lifetime).toEqual({ maxMs: 86_400_000, extendable: false });
  });

  it('creates with the bearer token and maps options', async () => {
    const calls = mockFetch([() => json(201, SBX)]);
    const sbx = await provider().instances.create({ name: 'bench', timeout: 90_000, metadata: { run: 7 } });
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls[0].url).toBe('https://api.example/api/v1/sandboxes');
    expect(calls[0].headers.Authorization).toBe('Bearer bp_test');
    expect(calls[0].headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].body).toEqual({ size: 'x64-2x', name: 'bench', timeoutSeconds: 90, metadata: { run: '7' }, waitSeconds: 45 });
  });

  it('waits for a sandbox still starting after the create wait', async () => {
    const calls = mockFetch([() => json(201, { ...SBX, state: 'starting' }), () => json(200, { ...SBX, state: 'starting' }), () => json(200, SBX)]);
    const sbx = await provider().instances.create();
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET']);
    expect(calls[1].url).toBe(`https://api.example/api/v1/sandboxes/${SBX.id}?waitFor=ready&timeout=45`);
  });

  it('deletes a sandbox that fails while create waits for it', async () => {
    const calls = mockFetch([
      () => json(201, { ...SBX, state: 'starting' }),
      () => json(200, { ...SBX, state: 'failed', failure: 'host lost' }),
      () => json(200, { ...SBX, state: 'deleting' }),
    ]);
    await expect(provider().instances.create()).rejects.toThrow(/host lost/);
    expect(calls[2].method).toBe('DELETE');
  });

  it('deletes the sandbox and throws when it is not ready within readyTimeoutMs', async () => {
    const calls = mockFetch([
      () => json(201, { ...SBX, state: 'starting' }),
      // The API holds each wait; here the first one outlasts the 1 s floor.
      async () => (await new Promise((r) => setTimeout(r, 1_100)), json(200, { ...SBX, state: 'starting' })),
      () => json(200, { ...SBX, state: 'deleting' }),
    ]);
    // 500 ms: the POST does not use up the budget, so the ready poll goes out (its timeout floors at 1 s).
    const p = buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example', readyTimeoutMs: 500 });
    await expect(p.instances.create()).rejects.toThrow(/not ready/);
    expect(calls[1].url).toContain('?waitFor=ready&timeout=1');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'DELETE']);
  });

  it('deletes a sandbox that comes back ready only after capacity retries ran past readyTimeoutMs', async () => {
    const calls = mockFetch([
      () => json(503, { error: 'no capacity' }, { 'Retry-After': '1' }),
      () => json(201, SBX),
      () => json(200, { ...SBX, state: 'deleting' }),
    ]);
    const p = buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example', readyTimeoutMs: 50 });
    await expect(p.instances.create()).rejects.toThrow(/not ready within/);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'DELETE']);
    expect(calls[2].url).toContain(SBX.id);
  });

  it('answers at once with waitForReady false', async () => {
    const calls = mockFetch([() => json(201, { ...SBX, state: 'starting' })]);
    const sbx = await buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example', waitForReady: false }).instances.create();
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls[0].body).toEqual({ size: 'x64-2x' });
  });

  it('places by region: create option, then config, then BUILDPULSE_SANDBOX_REGION', async () => {
    const calls = mockFetch([() => json(201, SBX), () => json(201, SBX), () => json(201, SBX), () => json(201, SBX)]);
    await provider().instances.create({ region: 'eu-central-1' } as never);
    await buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example', region: 'us-east-1' }).instances.create();
    vi.stubEnv('BUILDPULSE_SANDBOX_REGION', 'us-east-1');
    await provider().instances.create();
    vi.unstubAllEnvs();
    await provider().instances.create();
    expect(calls.map((c) => (c.body as { region?: string }).region)).toEqual(['eu-central-1', 'us-east-1', 'us-east-1', undefined]);
  });

  it('declares its regions and maps regionClass to a region', async () => {
    const p = provider();
    expect(p.regions.support()).toMatchObject({ placement: 'selectable', regions: { 'us-west': ['us-west-2'], 'us-east': ['us-east-1'], 'eu-central': ['eu-central-1'] } });
    expect(p.regions.resolve('us-east')).toMatchObject({ status: 'supported', region: 'us-east-1', nativeOptions: { region: 'us-east-1' } });
    expect(p.regions.resolve('ap').status).toBe('unsupported');
    expect(p.regions.support({ snapshotId: 'snap-1' }).placement).toBe('unknown');
  });

  it('pauses until paused and resumes until ready', async () => {
    const calls = mockFetch([
      () => json(201, SBX),
      () => json(202, { ...SBX, state: 'pausing' }),
      () => json(200, { ...SBX, state: 'pausing' }),
      () => json(200, { ...SBX, state: 'paused' }),
      () => json(202, { ...SBX, state: 'resuming' }),
      () => json(200, SBX),
    ]);
    const sbx = await provider().instances.create();
    await sbx.pause!();
    await sbx.resume!();
    expect(calls.slice(1).map((c) => `${c.method} ${c.url.replace('https://api.example/api/v1', '')}`)).toEqual([
      `POST /sandboxes/${SBX.id}/pause`,
      `GET /sandboxes/${SBX.id}`,
      `GET /sandboxes/${SBX.id}`,
      `POST /sandboxes/${SBX.id}/resume`,
      `GET /sandboxes/${SBX.id}?waitFor=ready&timeout=45`,
    ]);
    expect(provider().sandbox.pause).toEqual({ memory: true });
  });

  it('retries a 503 create with the same idempotency key', async () => {
    const calls = mockFetch([() => json(503, { error: 'no capacity' }, { 'Retry-After': '1' }), () => json(201, SBX)]);
    const sbx = await provider().instances.create();
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['Idempotency-Key']).toBe(calls[0].headers['Idempotency-Key']);
  });

  it('retries a 429 create after Retry-After with the same idempotency key', async () => {
    const calls = mockFetch([() => json(429, { error: 'limit', reason: 'create_rate_limited' }, { 'Retry-After': '1' }), () => json(201, SBX)]);
    const start = Date.now();
    const sbx = await provider().instances.create();
    expect(sbx.instanceId).toBe(SBX.id);
    expect(Date.now() - start).toBeGreaterThanOrEqual(1000);
    expect(calls[1].headers['Idempotency-Key']).toBe(calls[0].headers['Idempotency-Key']);
  });

  it('retries a 429 on other calls too', async () => {
    const calls = mockFetch([() => json(201, SBX), () => json(429, { error: 'slow down' }, { 'Retry-After': '1' }), () => json(200, { id: 1, state: 'done', exitCode: 0, stdout: 'ok' })]);
    const sbx = await provider().instances.create();
    expect((await sbx.runCommand('true')).stdout).toBe('ok');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'POST']);
  });

  it('does not retry other client errors', async () => {
    mockFetch([() => json(400, { error: 'bad', reason: 'bad_size' })]);
    await expect(provider().instances.create({ size: 'x64-3x' } as never)).rejects.toThrow(/400/);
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
    expect(calls[0].body).toEqual({ snapshotId: 'snap-1', name: 'from-snap', waitSeconds: 45 });
  });

  it('creates from an image reference, without a template, and waits out its first build', async () => {
    const calls = mockFetch([
      () => json(409, { error: 'not ready', reason: 'image_not_ready' }, { 'Retry-After': '1' }),
      () => json(201, SBX),
    ]);
    const sbx = await provider().instances.create({ image: 'ubuntu:24.04', templateId: 'default' } as never);
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls[1].body).toEqual({ image: 'ubuntu:24.04', size: 'x64-2x', waitSeconds: 45 });
    expect(calls[1].headers['Idempotency-Key']).not.toBe(calls[0].headers['Idempotency-Key']);
    await expect(provider().instances.create({ image: 'ubuntu:24.04', snapshotId: 'snap-1' } as never)).rejects.toThrow(
      /image or snapshotId/,
    );
    await expect(provider().instances.create({ image: 42 } as never)).rejects.toThrow(/image reference/);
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

  it('maps every size class to an x64 size', () => {
    const p = provider();
    const sizes = Object.fromEntries(
      ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'].map((c) => [c, (p.sizes.resolve(c as never) as { nativeOptions?: { size: string } }).nativeOptions?.size]),
    );
    expect(sizes).toEqual({ xs: 'x64-1x', sm: 'x64-1x', md: 'x64-2x', lg: 'x64-4x', xl: 'x64-8x', '2xl': 'x64-16x', '3xl': 'x64-32x' });
    expect(p.sizes.resolve('xs')).toMatchObject({ status: 'supported', resolved: { vcpus: 1, memoryMiB: 2048 } });
    expect(p.sizes.resolve('md', { snapshotId: 'snap-1' }).status).toBe('unsupported');
  });

  it('creates the size a sizeClass names, and the region a regionClass names', async () => {
    const calls = mockFetch([() => json(201, { ...SBX, size: 'x64-8x' })]);
    await provider().instances.create({ sizeClass: 'xl', regionClass: 'us-east' });
    expect(calls[0].body).toMatchObject({ size: 'x64-8x', region: 'us-east-1' });
  });
});

describe('buildpulse volumes', () => {
  const VOL_ID = '0198c1d2-3e4f-8a02-9b6c-7d8e9f0a1b2c';
  const VOL = {
    id: VOL_ID,
    region: 'us-east-1',
    name: 'cache',
    sizeGb: 10,
    state: 'available',
    attachedTo: null,
    mountPath: null,
    storedBytes: 0,
    usedBytes: 0,
    createdAt: '2026-12-15T18:00:00Z',
    lastAttachedAt: null,
    lastCheckpointAt: null,
    lastDetach: 'clean',
  };
  const IN_USE = { error: "volume cache is still in use: its last sandbox's data is being saved; retry in a few seconds", reason: 'volume_detaching' };

  it('creates a volume by name and returns its handle', async () => {
    const calls = mockFetch([() => json(201, VOL)]);
    const volume = await provider().volume!.create({ name: 'cache' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('https://api.example/api/v1/volumes');
    expect(calls[0].headers.Authorization).toBe('Bearer bp_test');
    expect(calls[0].body).toEqual({ name: 'cache' });
    expect(volume).toMatchObject({ id: VOL_ID, name: 'cache', sizeGb: 10, sizeBytes: 10 * 2 ** 30, region: 'us-east-1', state: 'available' });
    expect(volume.native).toEqual(VOL);
  });

  it('rounds sizeBytes up to whole GiB, takes sizeGb as is, and sends the region', async () => {
    const calls = mockFetch([() => json(201, VOL), () => json(201, VOL), () => json(201, VOL), () => json(201, VOL)]);
    const p = provider();
    await p.volume!.create({ name: 'a', sizeBytes: 5 * 2 ** 30 + 1 });
    await p.volume!.create({ name: 'b', sizeBytes: 1 });
    await p.volume!.create({ name: 'c', sizeGb: 20, region: 'eu-central-1' });
    await buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example', region: 'us-east-1' }).volume!.create({ name: 'd' });
    expect(calls.map((c) => c.body)).toEqual([
      { name: 'a', sizeGb: 6 },
      { name: 'b', sizeGb: 1 },
      { name: 'c', sizeGb: 20, region: 'eu-central-1' },
      { name: 'd', region: 'us-east-1' },
    ]);
  });

  it('refuses a size that is not a positive number', async () => {
    mockFetch([]);
    await expect(provider().volume!.create({ name: 'e', sizeGb: 0 })).rejects.toThrow(/positive number/);
  });

  it('mounts volumes at create from a handle, an id or a name', async () => {
    const calls = mockFetch([() => json(201, VOL), () => json(201, SBX)]);
    const p = provider();
    const volume = await p.volume!.create({ name: 'cache' });
    await p.instances.create({
      volumes: [
        { volume, mountPath: '/data' },
        { volume: 'models', mountPath: '/models' },
      ],
    });
    expect(calls[1].url).toBe('https://api.example/api/v1/sandboxes');
    expect(calls[1].body).toEqual({
      size: 'x64-2x',
      volumes: [
        { volumeId: VOL_ID, mountPath: '/data' },
        { volumeId: 'models', mountPath: '/models' },
      ],
      waitSeconds: 45,
    });
  });

  it('does not force the default region when a volume is given by id', async () => {
    const calls = mockFetch([() => json(201, SBX), () => json(201, SBX), () => json(201, SBX), () => json(201, SBX)]);
    const p = buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example', region: 'us-west-2' });
    await p.instances.create({ volumes: [{ volume: { id: VOL_ID, name: 'cache' }, mountPath: '/data' }] });
    await p.instances.create({ volumes: [{ volume: VOL_ID, mountPath: '/data' }] });
    // By name the volume is looked up in the region the sandbox is created in: the normal rule.
    await p.instances.create({ volumes: [{ volume: 'cache', mountPath: '/data' }] });
    // A region on the create itself is always sent.
    await p.instances.create({ region: 'us-east-1', volumes: [{ volume: VOL_ID, mountPath: '/data' }] });
    expect(calls.map((c) => (c.body as { region?: string }).region)).toEqual([undefined, undefined, 'us-west-2', 'us-east-1']);
  });

  it('fails at once, marked volumeHeld, when another sandbox has the volume', async () => {
    const calls = mockFetch([
      () => json(409, { error: 'volume cache is in use by sandbox s1; a volume mounts in one sandbox at a time', reason: 'volume_in_use' }),
    ]);
    const p = buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example' });
    await expect(p.instances.create({ volumes: [{ volume: 'cache', mountPath: '/data' }] })).rejects.toMatchObject({
      reason: 'volume_in_use',
      volumeHeld: true,
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses a readOnly mount, a relative mountPath and more than four volumes before calling the API', async () => {
    mockFetch([]);
    const p = provider();
    await expect(p.instances.create({ volumes: [{ volume: 'cache', mountPath: '/data', readOnly: true }] })).rejects.toThrow(/readOnly is not supported/);
    await expect(p.instances.create({ volumes: [{ volume: 'cache', mountPath: 'data' }] })).rejects.toThrow(/absolute mountPath/);
    const five = [1, 2, 3, 4, 5].map((n) => ({ volume: `v${n}`, mountPath: `/v${n}` }));
    await expect(p.instances.create({ volumes: five })).rejects.toThrow(/at most 4 volumes/);
  });

  it('gets a volume by id or name; null when it is not found or deleted', async () => {
    const calls = mockFetch([
      () => json(200, VOL),
      () => json(404, { error: 'not found', reason: 'volume_not_found' }),
      () => json(200, { ...VOL, state: 'deleted' }),
    ]);
    const p = provider();
    expect((await p.volume!.get('cache'))?.id).toBe(VOL_ID);
    expect(calls[0].url).toBe('https://api.example/api/v1/volumes/cache');
    expect(await p.volume!.get('gone')).toBeNull();
    expect(await p.volume!.get(VOL_ID)).toBeNull();
  });

  it('lists live volumes', async () => {
    const calls = mockFetch([
      () => json(200, { volumes: [VOL, { ...VOL, id: 'v-2', name: 'old', state: 'deleted' }, { ...VOL, id: 'v-3', name: 'models', state: 'attached', attachedTo: SBX.id }], totalGb: 20, limits: {} }),
    ]);
    const rows = await provider().volume!.list!();
    expect(calls[0].url).toBe('https://api.example/api/v1/volumes');
    expect(rows.map((r) => r.name)).toEqual(['cache', 'models']);
    expect(rows[1].attachedTo).toBe(SBX.id);
  });

  it('retries a delete refused while the volume is still in use', async () => {
    const calls = mockFetch([() => json(409, IN_USE), () => json(200, { ...VOL, state: 'deleted' })]);
    await provider().volume!.delete(VOL_ID);
    expect(calls.map((c) => c.method)).toEqual(['DELETE', 'DELETE']);
    expect(calls[1].url).toBe(`https://api.example/api/v1/volumes/${VOL_ID}`);
  });

  it('counts a volume that is already gone as deleted, and surfaces any other refusal', async () => {
    const calls = mockFetch([() => json(404, { error: 'not found', reason: 'volume_not_found' }), () => json(403, { error: 'volumes are disabled', reason: 'volumes_disabled' })]);
    const p = provider();
    await expect(p.volume!.delete('cache')).resolves.toBeUndefined();
    await expect(p.volume!.delete('cache')).rejects.toThrow(/volumes_disabled/);
    expect(calls).toHaveLength(2);
  });

  it('retries a create whose volume is still being released by its last sandbox', async () => {
    const calls = mockFetch([() => json(409, IN_USE), () => json(201, SBX)]);
    const sbx = await provider().instances.create({ volumes: [{ volume: 'cache', mountPath: '/data' }] });
    expect(sbx.instanceId).toBe(SBX.id);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST']);
    expect(calls[1].headers['Idempotency-Key']).not.toBe(calls[0].headers['Idempotency-Key']);
  }, 15_000);
});
