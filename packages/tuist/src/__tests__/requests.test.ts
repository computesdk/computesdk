/**
 * Request shaping against a stubbed fetch, so it runs without credentials.
 *
 * Ways the adapter could go wrong, each covered below:
 * - A size class boots a shape other than the one declared, or a Linux class is
 *   left at the default quarter-vCPU-per-GiB guarantee instead of its vCPUs.
 * - xs/sm (1 vCPU) or 2xl/3xl claimed on Linux, or a non-8-vCPU class on macOS.
 * - sizeClass combined with native vcpus silently picks one.
 * - `timeout` sent as milliseconds where the API takes `lifetime_seconds`, or
 *   outside the API's 5 minute to 24 hour range.
 * - create `envs` dropped from later commands, or env/cwd applied only to the
 *   first part of a compound command.
 * - A missing sandbox throws from getById/destroy instead of null/no-op.
 * - A create from a snapshot sends fields the snapshot fixes (the API refuses
 *   them), or a snapshot list stops at its first page or ignores instanceId.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tuist } from '../index';
import { tuistMetadata } from '../metadata';

const record = (body: Record<string, unknown> = {}) => ({
  id: '11111111-1111-1111-1111-111111111111',
  state: 'running',
  platform: body.platform ?? 'linux',
  template: 'default',
  vcpus: 16,
  memory_mb: body.memory_mb ?? 4096,
  workspace_gb: 10,
  inserted_at: '2026-12-10T00:00:00Z',
});

function stubApi() {
  const calls: Array<{ method: string; url: string; body: any }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: String(url), body });
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/sandboxes') && method === 'POST') return Response.json(record(body), { status: 201 });
    if (path.endsWith('/exec')) return Response.json({ stdout: 'ok\n', stderr: '', exit_code: 0 });
    if (path.includes('/missing')) return Response.json({ code: 'not_found', message: 'Sandbox not found.' }, { status: 404 });
    return new Response(null, { status: 204 });
  });
  return { calls, provider: tuist({ token: 'tuist_test', accountHandle: 'acme', baseUrl: 'https://tuist.test', fetch: fetch as unknown as typeof globalThis.fetch }) };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Tuist size classes', () => {
  it('lists Linux md/lg/xl and macOS xl only, without credentials', () => {
    vi.stubEnv('TUIST_TOKEN', '');
    const supported = (platform?: 'darwin') =>
      tuist({ platform }).sizes.list().filter((r) => r.status === 'supported').map((r) => r.requested.sizeClass);
    expect(supported()).toEqual(['md', 'lg', 'xl']);
    expect(supported('darwin')).toEqual(['xl']);
  });

  it.each([['md', 2, 4096], ['lg', 4, 8192], ['xl', 8, 16384]] as const)(
    'creates %s with its vCPUs guaranteed',
    async (sizeClass, vcpus, memory) => {
      const { calls, provider } = stubApi();
      await provider.instances.create({ sizeClass });
      expect(calls[0].body).toMatchObject({ platform: 'linux', vcpus, memory_mb: memory, guaranteed_vcpus: vcpus });
      expect(calls[0].body).not.toHaveProperty('sizeClass');
    },
  );

  it('creates macOS xl as the 8 vCPU, 16 GiB shape', async () => {
    const { calls, provider } = stubApi();
    await provider.instances.create({ sizeClass: 'xl', platform: 'darwin' } as any);
    expect(calls[0].body).toEqual({ platform: 'darwin', vcpus: 8, memory_mb: 16384, wait_for_capacity: false });
  });

  it.each([
    [{ sizeClass: 'sm' }, 'unsupported'],
    [{ sizeClass: '2xl' }, 'unsupported'],
    [{ sizeClass: 'lg', platform: 'darwin' }, 'unsupported'],
    [{ sizeClass: 'md', vcpus: 2 }, 'conflict'],
  ])('rejects %j with %s before any request', async (options, code) => {
    const { calls, provider } = stubApi();
    await expect(provider.instances.create(options as any)).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(0);
  });
});

describe('Tuist operating systems', () => {
  // Ways `os` could go wrong here: macOS boots Linux (the native `platform` not
  // set), the metadata entry needs credentials or says something the provider
  // doesn't, a macOS size is resolved as the Linux shape, or `os` and a native
  // `platform` that disagree silently pick one.
  it('declares Linux and macOS from the metadata entry, without credentials', () => {
    vi.stubEnv('TUIST_TOKEN', '');
    expect(tuistMetadata().os.list()).toEqual(['linux', 'macos']);
    expect(tuistMetadata({ platform: 'darwin' }).os.list()).toEqual(['macos', 'linux']);
    expect(tuistMetadata().sizes.resolve('xl', { os: 'macos' })).toMatchObject({ status: 'supported', resolved: { vcpus: 8, memoryMiB: 16384 } });
    expect(tuistMetadata().sizes.resolve('lg', { os: 'macos' })).toMatchObject({ status: 'unsupported' });
    expect(tuistMetadata().sizes.resolve('lg')).toMatchObject({ status: 'supported' });
  });

  it('boots macOS for os macos, with the macOS shape for a size', async () => {
    const { calls, provider } = stubApi();
    await provider.instances.create({ os: 'macos' });
    expect(calls[0].body).toEqual({ platform: 'darwin', wait_for_capacity: false });
    await provider.instances.create({ os: 'macos', sizeClass: 'xl' });
    expect(calls[1].body).toEqual({ platform: 'darwin', vcpus: 8, memory_mb: 16384, wait_for_capacity: false });
  });

  it.each([
    [{ os: 'macos', sizeClass: 'lg' }, 'unsupported'],
    [{ os: 'linux', platform: 'darwin' }, 'conflict'],
  ])('rejects %j with %s before any request', async (options, code) => {
    const { calls, provider } = stubApi();
    await expect(provider.instances.create(options as any)).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(0);
  });
});

describe('Tuist requests', () => {
  it('returns the tokened port URL and sets the requested visibility each time', async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push(`${init.method ?? 'GET'} ${url}`);
      if (String(url).endsWith('/sandboxes')) return Response.json(record(), { status: 201 });
      return Response.json({
        url: 'https://p3000-abc.tuist.run',
        access_url: 'https://p3000-abc.tuist.run/?tuist_port_token=secret',
      });
    });
    const provider = tuist({ token: 't', accountHandle: 'acme', baseUrl: 'https://tuist.test', fetch: fetch as unknown as typeof globalThis.fetch });
    const sandbox = await provider.instances.create();
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://p3000-abc.tuist.run/?tuist_port_token=secret');
    expect(await sandbox.getUrl({ port: 3000, protocol: 'wss', public: true, newToken: true })).toBe(
      'wss://p3000-abc.tuist.run/?tuist_port_token=secret',
    );
    expect(calls.slice(1)).toEqual([
      'PUT https://tuist.test/api/accounts/acme/sandboxes/11111111-1111-1111-1111-111111111111/ports/3000?visibility=members',
      'PUT https://tuist.test/api/accounts/acme/sandboxes/11111111-1111-1111-1111-111111111111/ports/3000?visibility=public&rotate_token=true',
    ]);
  });

  it('sends name as is and only string metadata as labels', async () => {
    const { calls, provider } = stubApi();
    await provider.instances.create({ name: 'Bench-1', metadata: { run: '42', attempt: 3, tag: 'x' } });
    await provider.instances.create({ metadata: { attempt: 3 } });
    expect(calls[0].body).toMatchObject({ name: 'Bench-1', labels: { run: '42', tag: 'x' } });
    expect(calls[1].body).not.toHaveProperty('name');
    expect(calls[1].body).not.toHaveProperty('labels');
  });

  it('reports a taken name as already existing without retrying', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ code: 'name_taken', message: 'Name "bench" is used by sandbox 2222.' }, { status: 409 }),
    );
    const provider = tuist({ token: 't', accountHandle: 'acme', fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(provider.instances.create({ name: 'bench' })).rejects.toMatchObject({
      status: 409,
      code: 'name_taken',
      message: expect.stringMatching(/"bench" already exists.*sandbox 2222/),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends timeout as a lifetime in seconds within the API range', async () => {
    const { calls, provider } = stubApi();
    await provider.instances.create({ timeout: 90_000 });
    await provider.instances.create({ timeout: 3_600_000 });
    await provider.instances.create({ timeout: 7 * 86_400_000 });
    expect(calls.map((c) => c.body.lifetime_seconds)).toEqual([300, 3600, 86400]);
  });

  it('applies create envs and per-command env and cwd to the whole command', async () => {
    const { calls, provider } = stubApi();
    const sandbox = await provider.instances.create({ envs: { A: 'one' } });
    await sandbox.runCommand('echo $A; echo $B', { env: { B: 'x y' }, cwd: '/tmp' });
    const exec = calls.find((c) => c.url.endsWith('/exec'))!;
    expect(exec.url).toBe('https://tuist.test/api/accounts/acme/sandboxes/11111111-1111-1111-1111-111111111111/exec');
    expect(exec.body.command).toBe('export A="one"; export B="x y"; cd "/tmp" || exit 1; echo $A; echo $B');
  });

  it('fails fast on a full fleet or limit so ComputeSDK can fall back, and retries only the per-minute limit', async () => {
    const statuses = [
      [429, 'rate_limited', '0'],
      [429, 'account_limit', '300'],
    ] as const;
    let n = 0;
    const bodies: any[] = [];
    const fetch = vi.fn(async (_url: string, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      const [status, code, retryAfter] = statuses[Math.min(n++, statuses.length - 1)];
      return Response.json({ code, message: code }, { status, headers: { 'retry-after': retryAfter } });
    });
    const provider = tuist({ token: 't', accountHandle: 'acme', fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(provider.instances.create()).rejects.toMatchObject({ status: 429, code: 'account_limit' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(bodies.every((b) => b.wait_for_capacity === false)).toBe(true);
    let waitBody: any;
    const waiting = tuist({
      token: 't',
      accountHandle: 'acme',
      waitForCapacity: true,
      fetch: (async (_url: string, init: RequestInit = {}) => {
        waitBody = JSON.parse(String(init.body));
        return Response.json(record(), { status: 201 });
      }) as unknown as typeof globalThis.fetch,
    });
    await waiting.instances.create();
    expect(waitBody.wait_for_capacity).toBe(true);
  });

  it('answers null and no-op for a sandbox that does not exist', async () => {
    const { provider } = stubApi();
    expect(await provider.instances.getById('missing')).toBeNull();
    await expect(provider.instances.destroy('missing')).resolves.toBeUndefined();
  });
});

describe('Tuist snapshots', () => {
  const snap = (id: string, sandbox_id: string, status = 'ready') => ({
    id, name: null, sandbox_id, platform: 'linux', template: 'default', workspace_gb: 10,
    status, size_bytes: 1024, created_at: '2026-12-11T00:00:00Z', expires_at: '2026-12-18T00:00:00Z',
  });

  function stubSnapshots() {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    let reads = 0;
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const { pathname, searchParams } = new URL(String(url));
      const path = pathname.replace('/api/accounts/acme/sandboxes', '');
      calls.push({ method, path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      if (method === 'POST' && path === '') return Response.json(record(), { status: 201 });
      if (method === 'POST' && path.endsWith('/snapshots')) return Response.json(snap('s-new', 'sb-1', 'saving'), { status: 201 });
      if (method === 'GET' && path === '/snapshots') {
        const page = Number(searchParams.get('page'));
        return Response.json({
          snapshots: page === 1 ? [snap('s-1', 'sb-1'), snap('s-2', 'sb-2')] : [snap('s-3', 'sb-1')],
          pagination_metadata: { has_next_page: page === 1 },
        });
      }
      if (method === 'GET' && path === '/snapshots/s-new') return Response.json(snap('s-new', 'sb-1', ++reads < 2 ? 'saving' : 'ready'));
      if (path === '/snapshots/gone') return Response.json({ code: 'not_found', message: 'Not found.' }, { status: 404 });
      return new Response(null, { status: 204 });
    });
    const provider = tuist({ token: 't', accountHandle: 'acme', baseUrl: 'https://tuist.test', fetch: fetch as unknown as typeof globalThis.fetch });
    return { calls, provider, reads: () => reads };
  }

  it('creates a sandbox from a snapshot without the fields the snapshot fixes', async () => {
    const { calls, provider } = stubSnapshots();
    await provider.instances.create({ snapshotId: 's-1', timeout: 600_000 });
    expect(calls[0].body).toEqual({ snapshot_id: 's-1', lifetime_seconds: 600, wait_for_capacity: false });
    await expect(provider.instances.create({ snapshotId: 's-1', templateId: 'default' })).rejects.toThrow(/templateId/);
    expect(calls).toHaveLength(1);
  });

  it('snapshots an instance by name, waits until ready, lists across pages and deletes idempotently', async () => {
    const { calls, provider: p, reads } = stubSnapshots();
    const provider = { snapshot: p.snapshot! };
    const created = await provider.snapshot.create('sb-1', { name: 'base', metadata: { a: 'b' } });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/sb-1/snapshots', body: { name: 'base' } });
    expect(created).toMatchObject({ id: 's-new', provider: 'tuist', metadata: { instanceId: 'sb-1', status: 'saving' } });

    await provider.snapshot.waitUntilReady!('s-new', { timeoutMs: 10_000 });
    expect(reads()).toBe(2);

    expect((await provider.snapshot.list()).map((s) => s.id)).toEqual(['s-1', 's-2', 's-3']);
    expect((await provider.snapshot.list({ instanceId: 'sb-1' })).map((s) => s.id)).toEqual(['s-1', 's-3']);
    expect((await provider.snapshot.list({ limit: 1 })).map((s) => s.id)).toEqual(['s-1']);

    await provider.snapshot.delete('s-1');
    await expect(provider.snapshot.delete('gone')).resolves.toBeUndefined();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/snapshots/s-1', '/snapshots/gone']);
  });
});
