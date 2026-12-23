import { beforeEach, describe, expect, it, vi } from 'vitest';

// The SDK is replaced wholesale: these tests make no network calls.
const sdk = vi.hoisted(() => {
  const HOME = 'https://api.platinum.dev';
  const US_EAST = 'https://us-east.api.platinum.dev';
  class PlatinumError extends Error {
    constructor(message: string, readonly status = 0, readonly body?: unknown, readonly code?: string) { super(message); }
  }
  class NotFoundError extends PlatinumError {
    constructor(message: string) { super(message, 404); }
  }
  class VolumeBusyError extends PlatinumError {
    readonly mounts: unknown[];
    constructor(mounts: unknown[]) {
      super('DELETE /v1/volumes/v → 409 [volume_busy]: the volume is mounted; detach it first', 409, { mounts }, 'volume_busy');
      this.mounts = mounts;
    }
  }
  const row = (id: string, state = 'running', extra: Record<string, unknown> = {}) => ({
    id, state, name: null, hostId: 'host-1', placedPool: 'general', api_url: undefined as string | undefined,
    createdAt: '2026-11-18T00:00:00.000Z', templateId: 'tpl_1', templateName: 'csdk-node22',
    region: 'eu-west', cpu: 2, ramMb: 4096, diskGb: 10, ...extra,
  });
  // Sandbox rows by id, for tests that need a particular one; others are running, in the default region.
  const rows = new Map<string, ReturnType<typeof row>>();
  const rowOf = (id: string) => rows.get(id)
    ?? (id.startsWith('sbx_us') ? row(id, 'running', { api_url: US_EAST, region: 'us-east' }) : row(id, id === 'sbx_gone' ? 'deleted' : 'running'));

  // One guest filesystem shared by every sandbox handle: enough to round-trip files.
  const disk = new Map<string, Uint8Array>();
  const readRangeImpl = async (path: string, opts: { offset: number; length: number }) => {
    const all = disk.get(path);
    if (!all) throw new NotFoundError(`${path} not found`);
    const data = all.slice(opts.offset, opts.offset + opts.length);
    return { data, totalBytes: all.byteLength, eof: opts.offset + data.byteLength >= all.byteLength };
  };
  const files = {
    readRange: vi.fn(readRangeImpl),
    write: vi.fn(async (path: string, body: Uint8Array) => { disk.set(path, new Uint8Array(body)); }),
    mkdir: vi.fn(async (_path: string) => {}),
    list: vi.fn(async (path: string) => [...disk.keys()]
      .filter((p) => p.startsWith(`${path}/`))
      .map((p) => ({ name: p.slice(path.length + 1), size: disk.get(p)!.byteLength, mode: 0o644, is_dir: false }))),
    exists: vi.fn(async (path: string) => disk.has(path)),
    delete: vi.fn(async (path: string, _opts?: { recurse?: boolean }) => {
      if (!disk.has(path)) throw new NotFoundError(`${path} not found`);
      disk.delete(path);
    }),
  };
  const exec = vi.fn(async (_cmd: string | string[], _opts?: unknown) => ({ stdout: 'v22.11.0\n', stderr: '', exit_code: 0 } as Record<string, unknown>));
  const expose = vi.fn(async (port: number) => ({ url: `https://${port}-abc.sbx.platinum.dev/?t=tok`, port }));
  const stop = vi.fn(async (_id: string, _origin: string, _opts?: unknown) => ({ id: 'x', state: 'stopped', memory_saved: true } as Record<string, unknown>));
  const resume = vi.fn(async (_id: string, _origin: string, _opts?: unknown) => {});
  const waitState = vi.fn(async (id: string, _origin: string, _target: string, _opts?: unknown) => rowOf(id));

  // Snapshots live on the control plane of their sandbox's region: id -> that origin.
  const held = new Map<string, string>();
  const snapshotPost = vi.fn(async (origin: string, sandboxId: string, _opts?: unknown) => {
    const id = `snap_${sandboxId}`;
    held.set(id, origin);
    return { id, size_bytes: 1024, took_ms: 7 } as Record<string, unknown>;
  });
  const fromSnapshotPost = vi.fn(async (origin: string, snapshotId: string, _opts?: unknown) => {
    if (held.get(snapshotId) !== origin) throw new NotFoundError('snapshot not found');
    return { id: `sbx_from_${snapshotId}`, state: 'running' } as Record<string, unknown>;
  });
  const listSnapshots = vi.fn(async (sandbox: { id: string; client: { apiUrl: string } }) => [
    ...[...held].filter(([id, origin]) => id === `snap_${sandbox.id}` && origin === sandbox.client.apiUrl)
      .map(([id]) => ({ id, sandboxId: sandbox.id, sizeBytes: 1024, createdAt: '2026-12-01T00:00:00.000Z', durable: false, kind: 'user' })),
    // What a fork or clone leaves behind: no kind, and from-snapshot answers 404 for it.
    { id: `snap_fork_${sandbox.id}`, sandboxId: sandbox.id, createdAt: '2026-12-01T00:00:00.000Z', kind: null },
  ]);

  class Sandbox {
    constructor(readonly client: Platinum, readonly id: string, readonly init?: unknown) {}
    name = null;
    hostId = 'host-1';
    placedPool = 'general';
    exec = exec;
    expose = expose;
    exposedUrl = () => null;
    files = files;
    refresh = async () => {
      const r = rowOf(this.id);
      if (r.state === 'deleted' && this.id !== 'sbx_gone') throw new NotFoundError('sandbox not found');
      return this.id === 'sbx_failed' ? { ...r, state: 'failed-start' } : r;
    };
    listSnapshots = () => listSnapshots(this);
    stop = (opts?: unknown) => stop(this.id, this.client.apiUrl, opts);
    resume = (opts?: unknown) => resume(this.id, this.client.apiUrl, opts);
    waitState = (target: string, opts?: unknown) => waitState(this.id, this.client.apiUrl, target, opts);
  }

  const clients: Array<{ token: string; apiUrl?: string; regionalRouting?: boolean }> = [];
  /** The api_url the API answers a create with, to which the SDK pins the new handle. */
  const place = { createdIn: undefined as string | undefined };
  const create = vi.fn(async function (this: Platinum, _spec: Record<string, unknown>, _opts?: unknown): Promise<Sandbox> {
    return new Sandbox(this.forOrigin(place.createdIn), 'sbx_1');
  });
  const get = vi.fn(async (id: string, _origin?: string) => {
    if (id === 'sbx_missing') throw new NotFoundError('not found');
    return rowOf(id);
  });
  const del = vi.fn(async (id: string, _origin?: string) => {
    if (id === 'sbx_missing') throw new NotFoundError('not found');
    if (id === 'sbx_error') throw new Error('server error');
  });
  const update = vi.fn(async (id: string, _patch: Record<string, unknown>, _origin?: string) => rowOf(id));
  const snapshotGet = vi.fn(async (origin: string, id: string) => {
    if (held.get(id) !== origin) throw new NotFoundError('snapshot not found');
    return { id, sandboxId: 'sbx_x', sandbox_deleted: false };
  });
  const snapshotDelete = vi.fn(async (origin: string, id: string) => {
    if (held.get(id) !== origin) throw new NotFoundError('snapshot not found');
    held.delete(id);
    return { id, deleted: true };
  });

  const volumes = new Map<string, { id: string; name: string }>();
  // An SDK Volume: its client (and the key in it) must not reach callers.
  const volumeHandle = (data: { id: string; name: string }) => ({
    ...data, client: { token: 'pt_secret' }, toJSON: () => ({ ...data, kind: 'volume' }),
  });
  const volumeCreate = vi.fn(async (name: string) => {
    const volume = { id: `vol_${volumes.size + 1}_${name}`, name };
    volumes.set(volume.id, volume);
    return volumeHandle(volume);
  });
  const volumeGet = vi.fn(async (idOrName: string) => {
    if (idOrName === 'vol_us') throw new PlatinumError('409 [volume_in_other_region]', 409, {}, 'volume_in_other_region');
    const volume = [...volumes.values()].find((v) => v.id === idOrName || v.name === idOrName);
    if (!volume) throw new NotFoundError('volume not found');
    return volumeHandle(volume);
  });
  const volumeDelete = vi.fn(async (idOrName: string, _opts?: { missingOk?: boolean }) => {
    for (const v of volumes.values()) if (v.id === idOrName || v.name === idOrName) volumes.delete(v.id);
  });
  const volumeList = vi.fn((_opts?: unknown) => ({
    async *[Symbol.asyncIterator]() { for (const v of volumes.values()) yield volumeHandle(v); },
  }));

  // Templates are global: one table, whatever host answers.
  const templateRows = new Map<string, Record<string, unknown>>();
  const templateFromImage = vi.fn(async (body: Record<string, unknown>) => {
    const name = String(body.name);
    const failed = name.startsWith('broken');
    const id = `tpl_${name}`;
    templateRows.set(id, {
      id, name, version: '1.0.0', state: failed ? 'failed' : 'ready', image: body.image, orgId: 'org_1',
      defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 2, createdAt: '2026-12-11T00:00:00.000Z',
      buildLogs: failed ? 'STEP 2/3: RUN apt-get install nope\nE: Unable to locate package nope' : null,
    });
    return { id, name, image: body.image, state: 'building' };
  });
  const templates = {
    get: vi.fn(async (id: string) => {
      const found = templateRows.get(id);
      if (!found) throw new NotFoundError('template not found');
      return found;
    }),
    list: vi.fn(async () => [
      ...templateRows.values(),
      { id: 'tpl_base', name: 'pt-base', version: '1.0.0', state: 'ready', orgId: null, global: true, createdAt: '2026-01-01T00:00:00.000Z' },
    ]),
    delete: vi.fn(async (id: string) => {
      if (!templateRows.delete(id)) throw new NotFoundError('template not found');
    }),
  };

  class VolumeMountSpec {
    constructor(readonly volume: string, readonly subdirPath = '', readonly isReadOnly = false) {}
    readOnly() { return new VolumeMountSpec(this.volume, this.subdirPath, true); }
  }

  class Platinum {
    readonly apiUrl: string;
    private readonly origins = new Map<string, Platinum>();
    constructor(opts: { token: string; apiUrl?: string; regionalRouting?: boolean }, pinned = false) {
      this.apiUrl = opts.apiUrl ?? HOME;
      if (!pinned) clients.push(opts);
    }
    // Like the SDK: any *.platinum.dev origin is pinnable, whatever deployment this client is for.
    forOrigin(origin?: string | null): Platinum {
      if (!origin || origin === this.apiUrl) return this;
      let pinned = this.origins.get(origin);
      if (!pinned) this.origins.set(origin, pinned = new Platinum({ token: 'pinned', apiUrl: origin }, true));
      return pinned;
    }
    async request(method: string, path: string, _body?: unknown, opts?: { query?: Record<string, unknown>; timeoutMs?: number }) {
      if (method === 'POST' && path === '/v1/sandboxes/from-snapshot') return fromSnapshotPost(this.apiUrl, (_body as { snapshot_id: string }).snapshot_id, opts);
      const snap = /^\/v1\/sandboxes\/([^/]+)\/snapshot$/.exec(path);
      if (method === 'POST' && snap) return snapshotPost(this.apiUrl, decodeURIComponent(snap[1]), opts);
      if (method === 'POST' && path === '/v1/templates/from-image') return templateFromImage(_body as Record<string, unknown>);
      throw new Error(`unexpected ${method} ${path}`);
    }
    sandboxes = {
      create: create.bind(this),
      get: (id: string) => get(id, this.apiUrl),
      delete: (id: string) => del(id, this.apiUrl),
      update: (id: string, patch: Record<string, unknown>) => update(id, patch, this.apiUrl),
      iterate: async function* () { yield row('sbx_a'); yield row('sbx_b', 'deleted'); yield row('sbx_c', 'stopped'); },
    };
    snapshots = {
      get: (id: string) => snapshotGet(this.apiUrl, id),
      delete: (id: string) => snapshotDelete(this.apiUrl, id),
    };
    volumes = { create: volumeCreate, get: volumeGet, list: volumeList, delete: volumeDelete };
    templates = templates;
  }

  return {
    HOME, US_EAST, PlatinumError, NotFoundError, VolumeBusyError, Platinum, Sandbox, VolumeMountSpec, clients, rows, row,
    create, get, del, update, exec, expose, stop, resume, waitState, disk, files, readRangeImpl, place, held, snapshotPost, fromSnapshotPost,
    snapshotGet, snapshotDelete, volumes, volumeCreate, volumeDelete, templateRows, templateFromImage, templates,
  };
});

vi.mock('@platinum-dev/sdk', () => ({
  DEFAULT_API_URL: sdk.HOME,
  KNOWN_REGIONAL_HOSTS: { 'us-east': sdk.US_EAST, 'eu-west': sdk.HOME },
  PlatinumError: sdk.PlatinumError,
  NotFoundError: sdk.NotFoundError,
  VolumeBusyError: sdk.VolumeBusyError,
  Platinum: sdk.Platinum,
  Sandbox: sdk.Sandbox,
  VolumeMountSpec: sdk.VolumeMountSpec,
}));

import { platinum } from '../index';

const provider = () => platinum({ apiKey: 'pt_test' });
const MiB = 1024 * 1024;

beforeEach(() => {
  vi.clearAllMocks();
  sdk.clients.length = 0;
  sdk.disk.clear();
  sdk.rows.clear();
  sdk.files.readRange.mockImplementation(sdk.readRangeImpl);
  vi.stubEnv('PLATINUM_API_KEY', '');
  vi.stubEnv('PT_TOKEN', '');
  vi.stubEnv('PLATINUM_API_URL', '');
  vi.stubEnv('PT_API_URL', '');
});

describe('Platinum provider (mock-only)', () => {
  it('needs an API key from config or the environment', async () => {
    await expect(platinum({}).instances.create()).rejects.toThrow(/Missing Platinum API key/);
    vi.stubEnv('PT_TOKEN', 'pt_fallback');
    await platinum({}).instances.create();
    vi.stubEnv('PLATINUM_API_KEY', 'pt_env');
    await platinum({}).instances.create();
    await provider().instances.create();
    expect(sdk.clients.map(c => c.token)).toEqual(['pt_fallback', 'pt_env', 'pt_test']);
  });

  it('maps create options onto the sandbox spec and waits for running', async () => {
    const sandbox = await platinum({ apiKey: 'pt_test', timeout: 90_000 }).instances.create({
      templateId: 'csdk-node22', envs: { A: '1' }, name: 'bench-1', metadata: { run: 'x' },
      cpu: 2, ram_mb: 1024, region: 'eu-west', runtime: 'node', namespace: 'ignored',
    });
    expect(sandbox.sandboxId).toBe('sbx_1');
    expect(sdk.create).toHaveBeenCalledWith(
      { template: 'csdk-node22', env: { A: '1' }, name: 'bench-1', metadata: { run: 'x' }, cpu: 2, ram_mb: 1024, region: 'eu-west' },
      { waitForRunning: true, waitTimeoutMs: 90_000, signal: undefined },
    );
  });

  it('boots an image or the configured template, and never both silently', async () => {
    await platinum({ apiKey: 'pt_test', template: 'csdk-node22' }).instances.create();
    expect(sdk.create.mock.calls[0][0]).toEqual({ template: 'csdk-node22' });
    await platinum({ apiKey: 'pt_test', template: 'csdk-node22' }).instances.create({ image: 'node:22-slim' });
    expect(sdk.create.mock.calls[1][0]).toEqual({ image: { base_image: 'node:22-slim' } });
    await provider().instances.create({ image: 'node:22-slim', templateId: 'other' });
    expect(sdk.create.mock.calls[2][0]).toEqual({ image: { base_image: 'node:22-slim' }, template: 'other' });
  });

  it("sends Platinum's own create options, known or not, to the API as given", async () => {
    await provider().instances.create({
      timeout: 60_000, gpus: 1, network: { denyOut: ['0.0.0.0/0'] }, auto_resume: false, ttl_seconds: 900,
      a_future_field: { enabled: true }, cpu: 2, ram_mb: 2048, region: 'eu-west', pool: 'general',
    });
    expect(sdk.create.mock.calls[0][0]).toEqual({
      // ttl_seconds came from timeout, and the caller's own ttl_seconds replaced it: theirs is the last word.
      ttl_seconds: 900, gpus: 1, network: { denyOut: ['0.0.0.0/0'] }, auto_resume: false,
      a_future_field: { enabled: true }, cpu: 2, ram_mb: 2048, region: 'eu-west', pool: 'general',
    });
    sdk.create.mockClear();
    const inline = { base_image: 'python:3.13-slim', steps: [{ op: 'pip', packages: ['numpy'] }] };
    await provider().instances.create({ image: inline as never });
    expect(sdk.create.mock.calls[0][0]).toEqual({ image: inline });
  });

  it('never sends a ComputeSDK option to the API', async () => {
    await provider().instances.create({
      runtime: 'node', namespace: 'team', directory: '/work', ephemeral: true, egress: 'none', sandboxId: 'sbx_other',
      instanceId: 'sbx_other', provider: 'platinum', kind: 'sandbox', signal: new AbortController().signal,
      cpuLimit: 2, cpus: 2, vcpus: 2, memory: 4096, memoryMiB: 4096, memMiB: 4096, memoryMb: 4096, diskMiB: 1, diskMb: 1,
      resources: { vcpus: 2 }, launch_parameters: { resource_size_request: 'SMALL' }, deploymentPlan: 'nano', size: 'large', vmTier: 2,
    } as never);
    expect(sdk.create.mock.calls[0][0]).toEqual({});
  });

  it('maps timeout to the exact lifetime, at least 60 s, and passes one past 24 h through', async () => {
    const ttlFor = async (timeout: number) => {
      sdk.create.mockClear();
      await provider().instances.create({ timeout });
      return sdk.create.mock.calls[0][0].ttl_seconds;
    };
    expect(await ttlFor(240_000)).toBe(240);
    expect(await ttlFor(240_001)).toBe(241); // rounded up: never sooner than asked
    expect(await ttlFor(10_000)).toBe(60); // the API's minimum
    expect(await ttlFor(24 * 3600_000)).toBe(86_400);
    await expect(provider().instances.create({ timeout: 0 })).rejects.toMatchObject({ code: 'invalid' });
    expect(await ttlFor(24 * 3600_000 + 1000)).toBe(86_401); // Platinum judges it
  });

  it('declares a lifetime of at most 24 h that can be extended', () => {
    expect(provider().sandbox.lifetime).toEqual({ maxMs: 86_400_000, extendable: true });
  });

  it('declares its command limit: 30 s by default, clamped to 85 s', () => {
    expect(provider().sandbox.commandLimit).toEqual({ maxMs: 85_000, defaultMs: 30_000 });
    expect(provider().instances.commandLimit).toEqual({ maxMs: 85_000, defaultMs: 30_000 });
  });

  it('moves the current expires_at ms later, and never shortens or adds a lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const p = provider();
      const soon = new Date(Date.now() + 60_000).toISOString();
      sdk.rows.set('sbx_soon', sdk.row('sbx_soon', 'running', { expires_at: soon }));
      await (await p.instances.getById('sbx_soon'))!.extendLifetime!(600_000);
      expect(sdk.update).toHaveBeenCalledWith('sbx_soon', { ttl_seconds: 660 }, sdk.HOME);

      // An hour left, extended 10 minutes: 70 minutes, not cut to 10.
      sdk.update.mockClear();
      const later = new Date(Date.now() + 3600_000).toISOString();
      sdk.rows.set('sbx_later', sdk.row('sbx_later', 'running', { expires_at: later }));
      await (await p.instances.getById('sbx_later'))!.extendLifetime!(600_000);
      expect(sdk.update).toHaveBeenCalledWith('sbx_later', { ttl_seconds: 4200 }, sdk.HOME);

      sdk.update.mockClear();
      await (await p.instances.getById('sbx_forever'))!.extendLifetime!(600_000); // no lifetime at all
      expect(sdk.update).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports expires_at as getExpiresAt, null without one, and extend sends what is left of it plus ms', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const p = provider();
      const due = new Date(Date.now() + 120_000);
      sdk.rows.set('sbx_due', sdk.row('sbx_due', 'running', { expires_at: due.toISOString() }));
      const sandbox = (await p.instances.getById('sbx_due'))!;
      const expires = await sandbox.getExpiresAt!();
      expect(expires).toEqual(due);
      await sandbox.extendLifetime!(60_000);
      expect(Date.now() + (sdk.update.mock.lastCall![1] as { ttl_seconds: number }).ttl_seconds * 1000).toBe(expires!.getTime() + 60_000);
      expect(await (await p.instances.getById('sbx_forever'))!.getExpiresAt!()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a hard lifetime in getInfo', async () => {
    sdk.rows.set('sbx_ttl', sdk.row('sbx_ttl', 'running', { expires_at: '2026-11-18T00:05:00.000Z' }));
    const withTtl = await provider().instances.getById('sbx_ttl');
    expect(await withTtl!.getInfo()).toMatchObject({ timeout: 300_000, metadata: { expiresAt: '2026-11-18T00:05:00.000Z' } });
  });

  it('maps sm-xl to per-create cpu/ram_mb and leaves xs/2xl unknown', async () => {
    const sizes = provider().sizes;
    expect(sizes.list().filter(r => r.status === 'supported').map(r => r.requested.sizeClass)).toEqual(['sm', 'md', 'lg', 'xl']);
    expect(sizes.resolve('xs').status).toBe('unknown');
    expect(sizes.resolve('2xl').status).toBe('unknown');

    const sandbox = await provider().instances.create({ sizeClass: 'xl', templateId: 'csdk-node22' });
    expect(sdk.create.mock.calls[0][0]).toEqual({ template: 'csdk-node22', cpu: 8, ram_mb: 16384 });
    expect(sandbox.sizing).toMatchObject({ requested: { sizeClass: 'xl' }, resolved: { vcpus: 8, memoryMiB: 16384 } });
  });

  it.each([{ sizeClass: 'md', ram_mb: 2048 }, { sizeClass: 'md', cpu: 2 }, { sizeClass: '2xl' }])(
    'rejects %j without creating', async (options) => {
      await expect(provider().instances.create(options as never)).rejects.toMatchObject({ name: 'InstanceSizeError', fallback: false });
      expect(sdk.create).not.toHaveBeenCalled();
    },
  );

  it('runs commands through exec and returns stdout, stderr and the exit code', async () => {
    const sandbox = await provider().instances.create();
    const result = await sandbox.runCommand('node -v');
    expect(result).toMatchObject({ stdout: 'v22.11.0\n', stderr: '', exitCode: 0 });
    expect(typeof result.durationMs).toBe('number');
    expect(sdk.exec).toHaveBeenCalledWith('node -v', { timeoutMs: undefined });

    sdk.exec.mockResolvedValueOnce({ stdout: '', stderr: '', exit_code: 124, error: 'timed out' });
    expect(await sandbox.runCommand('sleep 100', { timeout: 1000 })).toMatchObject({ stderr: 'timed out', exitCode: 124 });
    expect(sdk.exec).toHaveBeenLastCalledWith('sleep 100', { timeoutMs: 1000 });
  });

  it('applies cwd, env and background in the shell command', async () => {
    const sandbox = await provider().instances.create();
    await sandbox.runCommand('echo $A && pwd', { cwd: '/srv/my app', env: { A: 'x"y' } });
    expect(sdk.exec.mock.calls[0][0]).toBe('cd "/srv/my app" && export A="x\\"y" && echo $A && pwd');
    await sandbox.runCommand('sleep 5', { background: true });
    expect(sdk.exec.mock.calls[1][0]).toBe('setsid nohup sh -c "sleep 5" >/dev/null 2>&1 </dev/null &');
    await expect(sandbox.runCommand('true', { env: { 'BAD-KEY': '1' } })).rejects.toThrow(/Invalid environment variable name/);
  });

  it('gets by id, treating missing and deleted sandboxes as absent', async () => {
    expect((await provider().instances.getById('sbx_42'))?.sandboxId).toBe('sbx_42');
    expect(await provider().instances.getById('sbx_missing')).toBeNull();
    expect(await provider().instances.getById('sbx_gone')).toBeNull();
  });

  it('lists live sandboxes only', async () => {
    const listed = await provider().instances.list();
    expect(listed.map(s => s.sandboxId)).toEqual(['sbx_a', 'sbx_c']);
  });

  it('destroys by id with one DELETE, ignoring an already deleted sandbox but not other errors', async () => {
    await provider().instances.destroy('sbx_1');
    await provider().instances.destroy('sbx_missing');
    expect(sdk.del).toHaveBeenCalledWith('sbx_1', sdk.HOME);
    expect(sdk.del).toHaveBeenCalledTimes(2);
    expect(sdk.get).not.toHaveBeenCalled();
    await expect(provider().instances.destroy('sbx_error')).rejects.toThrow(/server error/);
  });

  it('reports info and preview URLs', async () => {
    const running = await provider().instances.getById('sbx_42');
    expect(await running!.getInfo()).toMatchObject({ id: 'sbx_42', provider: 'platinum', status: 'running', timeout: 0, metadata: { cpu: 2, ramMb: 4096 } });
    const failed = await provider().instances.getById('sbx_failed');
    expect((await failed!.getInfo()).status).toBe('error');
    expect(await running!.getUrl({ port: 3000 })).toBe('https://3000-abc.sbx.platinum.dev/?t=tok');
    expect(await running!.getUrl({ port: 3000, protocol: 'wss' })).toBe('wss://3000-abc.sbx.platinum.dev/?t=tok');
  });
});

describe('Platinum regional routing (mock-only)', () => {
  it("sends a regional sandbox's calls straight to its own control plane", async () => {
    const p = provider();
    expect(sdk.clients).toHaveLength(0);
    const sandbox = await p.instances.getById('sbx_us_1'); // its row says api_url = us-east
    expect(sdk.clients[0]).toMatchObject({ apiUrl: sdk.HOME, regionalRouting: true });
    expect((sandbox!.getInstance() as unknown as { client: { apiUrl: string } }).client.apiUrl).toBe(sdk.US_EAST);
    await sandbox!.pause!();
    await sandbox!.resume!();
    expect(sdk.stop).toHaveBeenCalledWith('sbx_us_1', sdk.US_EAST, { waitTimeoutMs: 120_000 });
    expect(sdk.resume).toHaveBeenCalledWith('sbx_us_1', sdk.US_EAST, { waitTimeoutMs: 120_000 });
    await p.instances.destroy('sbx_us_1');
    expect(sdk.del).toHaveBeenCalledWith('sbx_us_1', sdk.US_EAST);
  });

  it('keeps every call of another deployment on its own apiUrl', async () => {
    const DEV = 'https://api-dev.platinum.dev';
    const p = platinum({ apiKey: 'pt_dev', apiUrl: `${DEV}/` });
    // A row or a create naming a production host must not take the key there.
    const sandbox = await p.instances.getById('sbx_us_dev');
    expect(sdk.clients[0]).toMatchObject({ apiUrl: DEV, regionalRouting: false });
    expect((sandbox!.getInstance() as unknown as { client: { apiUrl: string } }).client.apiUrl).toBe(DEV);
    sdk.place.createdIn = sdk.US_EAST;
    try {
      const created = await p.instances.create();
      expect((created.getInstance() as unknown as { client: { apiUrl: string } }).client.apiUrl).toBe(DEV);
    } finally {
      sdk.place.createdIn = undefined;
    }
    await p.snapshot!.create('sbx_us_dev');
    await p.snapshot!.delete('snap_never_seen');
    await p.instances.destroy('sbx_us_dev');
    expect(sdk.snapshotPost.mock.calls.map(([origin]) => origin)).toEqual([DEV]);
    expect(sdk.snapshotGet.mock.calls.map(([origin]) => origin)).toEqual([]);
    expect(sdk.snapshotDelete.mock.calls.map(([origin]) => origin)).toEqual([DEV]);
    expect(sdk.del.mock.calls.map(([, origin]) => origin)).toEqual([DEV]);
    sdk.held.delete('snap_sbx_us_dev');
  });
});

describe('Platinum pause and resume (mock-only)', () => {
  it('declares that a pause keeps memory', () => {
    expect(provider().sandbox.pause).toEqual({ memory: true });
  });

  it('fails a pause whose host kept only the disk, and says why a pause was refused', async () => {
    const sandbox = await provider().instances.getById('sbx_42');
    sdk.stop.mockResolvedValueOnce({ id: 'sbx_42', state: 'stopped', memory_saved: false });
    await expect(sandbox!.pause!()).rejects.toThrow(/saved only the disk/);
    sdk.stop.mockRejectedValueOnce(new sdk.PlatinumError('409', 409, { state: 'stopped' }, 'sandbox_not_running'));
    await expect(sandbox!.pause!()).rejects.toThrow('Platinum sandbox sbx_42 is stopped; only a running sandbox can be paused.');
  });
});

describe('Platinum filesystem (mock-only)', () => {
  it('round-trips a file through the files API, byte for byte', async () => {
    const sandbox = await provider().instances.create();
    await sandbox.filesystem.mkdir('/work');
    await sandbox.filesystem.writeFile('/work/hello.txt', '﻿héllo');
    expect(sdk.files.write).toHaveBeenCalledTimes(1);
    expect(sdk.exec).not.toHaveBeenCalled();
    expect(await sandbox.filesystem.readFile('/work/hello.txt')).toBe('﻿héllo'); // the BOM is content
    expect(sdk.files.readRange).toHaveBeenCalledTimes(1);
    expect(sdk.files.mkdir).toHaveBeenCalledWith('/work');
  });

  it("hands a big file to the SDK's write in one call", async () => {
    const sandbox = await provider().instances.create();
    await sandbox.filesystem.writeFile('/data/big.txt', 'x'.repeat(40 * MiB));
    expect(sdk.files.write).toHaveBeenCalledTimes(1);
    expect((sdk.files.write.mock.calls[0][1] as Uint8Array).byteLength).toBe(40 * MiB);
  });

  it('reads a big file in parallel windows', async () => {
    const sandbox = await provider().instances.create();
    // 40 MiB, different in every KiB, so a window out of place shows.
    const content = Array.from({ length: 40 * 1024 }, (_, i) => String(i % 7).repeat(1024)).join('');
    sdk.disk.set('/data/big.txt', new TextEncoder().encode(content));
    expect(await sandbox.filesystem.readFile('/data/big.txt')).toBe(content);
    expect(sdk.files.readRange.mock.calls.map(([, opts]) => opts)).toEqual([
      { offset: 0, length: 16 * MiB }, { offset: 16 * MiB, length: 16 * MiB }, { offset: 32 * MiB, length: 8 * MiB },
    ]);
  });

  it('reads again when the file changes during a read, and gives up when it keeps changing', async () => {
    const sandbox = await provider().instances.create();
    const path = '/data/log.txt';
    sdk.disk.set(path, new Uint8Array(20 * MiB).fill(65));
    // The file grows once between the first window and the second.
    sdk.files.readRange.mockImplementationOnce(async (p: string, opts: { offset: number; length: number }) => {
      const all = sdk.disk.get(p)!;
      sdk.disk.set(p, new Uint8Array(21 * MiB).fill(65));
      return { data: all.slice(opts.offset, opts.offset + opts.length), totalBytes: all.byteLength, eof: false };
    });
    expect((await sandbox.filesystem.readFile(path)).length).toBe(21 * MiB);
    expect(sdk.files.readRange).toHaveBeenCalledTimes(4); // 2 windows, then 2 again

    sdk.files.readRange.mockClear();
    let size = 20 * MiB;
    sdk.files.readRange.mockImplementation(async (_p: string, opts: { offset: number; length: number }) => {
      size += 1; // grows under every window
      return { data: new Uint8Array(Math.min(opts.length, size - opts.offset)), totalBytes: size, eof: false };
    });
    await expect(sandbox.filesystem.readFile(path)).rejects.toThrow(/changed while it was read, 3 times in a row/);
  });

  it('lists, checks and removes files, treating a missing path as removed', async () => {
    const sandbox = await provider().instances.create();
    await sandbox.filesystem.writeFile('/srv/a.txt', 'abc');
    expect(await sandbox.filesystem.readdir('/srv')).toEqual([{ name: 'a.txt', type: 'file', size: 3 }]);
    expect(await sandbox.filesystem.exists('/srv/a.txt')).toBe(true);
    await sandbox.filesystem.remove('/srv/a.txt');
    expect(sdk.files.delete).toHaveBeenCalledWith('/srv/a.txt', { recurse: true });
    expect(await sandbox.filesystem.exists('/srv/a.txt')).toBe(false);
    await sandbox.filesystem.remove('/srv/a.txt');
  });
});

describe('Platinum snapshots (mock-only)', () => {
  it('declares disk snapshots that keep the source, fork and are ready on return', () => {
    expect(provider().snapshot!.capabilities).toEqual({
      scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', excludes: ['/tmp'], fork: true, readiness: 'immediate',
    });
  });

  it('creates, lists, restores from and deletes a snapshot', async () => {
    const p = provider();
    const source = await p.instances.getById('sbx_snapsrc');
    const snapshot = await p.snapshot!.create(source!.sandboxId, { name: 'before', metadata: { step: '1' } });
    expect(snapshot).toMatchObject({
      id: 'snap_sbx_snapsrc', provider: 'platinum', metadata: { name: 'before', step: '1', sandboxId: 'sbx_snapsrc', sizeBytes: 1024, tookMs: 7 },
    });
    // One POST, given time to outlast the API's 180 s hold; the sandbox's origin was known from getById.
    expect(sdk.snapshotPost).toHaveBeenCalledWith(sdk.HOME, 'sbx_snapsrc', { timeoutMs: 210_000 });
    expect(sdk.get).toHaveBeenCalledTimes(1);

    // Only user snapshots: a fork's row is not one from-snapshot takes.
    expect(await p.snapshot!.list({ instanceId: 'sbx_snapsrc' })).toEqual([{
      id: 'snap_sbx_snapsrc', provider: 'platinum', createdAt: new Date('2026-12-01T00:00:00.000Z'),
      metadata: { sandboxId: 'sbx_snapsrc', sizeBytes: 1024, durable: false },
    }]);

    // Nothing to set first: one POST that the API holds until the sandbox runs.
    const restored = await p.instances.create({ snapshotId: snapshot.id });
    expect(restored.sandboxId).toBe('sbx_from_snap_sbx_snapsrc');
    expect(sdk.fromSnapshotPost).toHaveBeenCalledWith(sdk.HOME, 'snap_sbx_snapsrc', {
      query: { wait_for_state: 'running', wait_timeout_ms: 60_000 }, timeoutMs: 90_000, signal: undefined,
    });
    expect(sdk.update).not.toHaveBeenCalled();
    expect(sdk.waitState).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();

    await p.snapshot!.delete(snapshot.id);
    expect(sdk.held.has(snapshot.id)).toBe(false);
    await p.snapshot!.delete(snapshot.id); // already gone
  });

  it('sets the lifetime and name of a sandbox from a snapshot before it boots', async () => {
    sdk.held.set('snap_ttl', sdk.HOME);
    sdk.fromSnapshotPost.mockResolvedValueOnce({ id: 'sbx_from_snap_ttl', state: 'resuming' });
    const restored = await provider().instances.create({ snapshotId: 'snap_ttl', name: 'restored', timeout: 240_000 });
    expect(restored.sandboxId).toBe('sbx_from_snap_ttl');
    expect(sdk.fromSnapshotPost).toHaveBeenCalledWith(sdk.HOME, 'snap_ttl', { signal: undefined });
    expect(sdk.update).toHaveBeenCalledWith('sbx_from_snap_ttl', { name: 'restored', ttl_seconds: 240 }, sdk.HOME);
    expect(sdk.update.mock.invocationCallOrder[0]).toBeLessThan(sdk.waitState.mock.invocationCallOrder[0]);
    expect(sdk.waitState).toHaveBeenCalledWith('sbx_from_snap_ttl', sdk.HOME, 'running', expect.objectContaining({ timeoutMs: expect.any(Number) }));
    const { timeoutMs } = sdk.waitState.mock.calls[0][3] as { timeoutMs: number };
    expect(timeoutMs).toBeGreaterThan(110_000); // the restore's own 120 s budget, less the time already spent
    expect(timeoutMs).toBeLessThanOrEqual(120_000);
    sdk.held.delete('snap_ttl');
  });

  it('deletes a sandbox from a snapshot that does not come up, or whose name cannot be set', async () => {
    sdk.held.set('snap_bad', sdk.HOME);
    sdk.fromSnapshotPost.mockResolvedValueOnce({ id: 'sbx_from_snap_bad', state: 'resuming' });
    sdk.waitState.mockRejectedValueOnce(new Error('timed out waiting for running'));
    await expect(provider().instances.create({ snapshotId: 'snap_bad', timeout: 600_000 })).rejects.toThrow(/timed out/);
    expect(sdk.del).toHaveBeenCalledWith('sbx_from_snap_bad', sdk.HOME);

    sdk.del.mockClear();
    sdk.update.mockRejectedValueOnce(new Error('name taken'));
    await expect(provider().instances.create({ snapshotId: 'snap_bad', name: 'taken' })).rejects.toThrow(/name taken/);
    expect(sdk.del).toHaveBeenCalledWith('sbx_from_snap_bad', sdk.HOME);
    sdk.held.delete('snap_bad');
  });

  it("lists the organization's snapshots by walking its live sandboxes", async () => {
    const p = provider();
    await p.snapshot!.create('sbx_a');
    await p.snapshot!.create('sbx_c');
    const listed = await p.snapshot!.list();
    expect(listed.map((s) => s.id).sort()).toEqual(['snap_sbx_a', 'snap_sbx_c']);
    expect(await p.snapshot!.list({ limit: 1 })).toHaveLength(1);
    await p.snapshot!.delete('snap_sbx_a');
    await p.snapshot!.delete('snap_sbx_c');
  });

  it("addresses a regional sandbox's snapshot at its own control plane", async () => {
    const p = provider();
    await p.snapshot!.create('sbx_us_snap'); // its row says api_url = us-east
    expect(sdk.held.get('snap_sbx_us_snap')).toBe(sdk.US_EAST);

    await p.instances.create({ snapshotId: 'snap_sbx_us_snap' });
    expect(sdk.fromSnapshotPost.mock.calls[0][0]).toBe(sdk.US_EAST);
    await p.snapshot!.delete('snap_sbx_us_snap');
    expect(sdk.snapshotDelete).toHaveBeenCalledWith(sdk.US_EAST, 'snap_sbx_us_snap');
    expect(sdk.held.has('snap_sbx_us_snap')).toBe(false);
  });

  it("restores a snapshot with the region it is in, as a config that pins every create's region gives it", async () => {
    sdk.held.set('snap_pinned', sdk.US_EAST);
    const restored = await provider().instances.create({ snapshotId: 'snap_pinned', region: 'us-east' });
    expect(restored.instanceId).toBe('sbx_from_snap_pinned');
    expect(sdk.fromSnapshotPost.mock.calls[0][0]).toBe(sdk.US_EAST);
    expect(sdk.update).not.toHaveBeenCalled(); // the region is not a field of the new sandbox
    sdk.held.delete('snap_pinned');
  });

  it('refuses a region other than the snapshot\'s, before anything is made', async () => {
    sdk.held.set('snap_pinned_eu', sdk.HOME);
    await expect(provider().instances.create({ snapshotId: 'snap_pinned_eu', region: 'us-east' }))
      .rejects.toThrow(/snapshot snap_pinned_eu is in eu-west, so region us-east cannot be combined/);
    expect(sdk.fromSnapshotPost).not.toHaveBeenCalled();
    sdk.held.delete('snap_pinned_eu');
  });

  it('answers a snapshot no region has with the restore\'s not-found, not a region it is not in', async () => {
    await expect(provider().instances.create({ snapshotId: 'snap_missing', region: 'us-east' }))
      .rejects.toThrow(/snapshot not found/);
    expect(sdk.fromSnapshotPost).toHaveBeenCalledTimes(1);
  });

  it('finds a snapshot this process never saw on the region that holds it', async () => {
    sdk.held.set('snap_elsewhere', sdk.US_EAST);
    await provider().instances.create({ snapshotId: 'snap_elsewhere' });
    expect(sdk.snapshotGet.mock.calls.map(([origin]) => origin)).toEqual([sdk.HOME, sdk.US_EAST]);
    expect(sdk.fromSnapshotPost.mock.calls[0][0]).toBe(sdk.US_EAST);
    sdk.held.delete('snap_elsewhere');
  });

  it("adds the host's reason to a failed snapshot", async () => {
    sdk.snapshotPost.mockRejectedValueOnce(
      new sdk.PlatinumError('POST /v1/sandboxes/sbx_42/snapshot → 500: snapshot failed', 500, { error: 'snapshot failed', detail: 'disk full' }),
    );
    await expect(provider().snapshot!.create('sbx_42')).rejects.toThrow('POST /v1/sandboxes/sbx_42/snapshot → 500: snapshot failed (disk full)');
  });

  it('waits for a snapshot that outlasts the hold, and stops at once when its sandbox is gone', async () => {
    vi.useFakeTimers();
    try {
      sdk.snapshotPost.mockResolvedValueOnce({ id: 'snap_slow', state: 'in_progress' });
      const created = provider().snapshot!.create('sbx_slow');
      await vi.advanceTimersByTimeAsync(3_000);
      sdk.held.set('snap_slow', sdk.HOME); // the host finished; its row exists now
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await created).id).toBe('snap_slow');

      sdk.snapshotPost.mockResolvedValueOnce({ id: 'snap_lost', state: 'in_progress' });
      const lost = provider().snapshot!.create('sbx_lost');
      const failed = expect(lost).rejects.toThrow('Platinum snapshot snap_lost of sbx_lost cannot complete: the sandbox is deleted.');
      sdk.rows.set('sbx_lost', sdk.row('sbx_lost', 'deleted'));
      await vi.advanceTimersByTimeAsync(3_000);
      await failed;
    } finally {
      vi.useRealTimers();
      sdk.held.delete('snap_slow');
    }
  });

  it('refuses create options a sandbox from a snapshot cannot take, without creating', async () => {
    await expect(provider().instances.create({ snapshotId: 'snap_x', templateId: 'csdk-node22', cpu: 4 }))
      .rejects.toThrow(/templateId, cpu cannot be combined with snapshotId/);
    await expect(provider().instances.create({ snapshotId: 'snap_x', volumes: [{ volume: 'v', mountPath: '/v' }] }))
      .rejects.toThrow(/volumes cannot be combined with snapshotId/);
    expect(sdk.fromSnapshotPost).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it('refuses a Platinum option a sandbox from a snapshot cannot take, and sets the ones it can', async () => {
    await expect(provider().instances.create({ snapshotId: 'snap_x', gpus: 1, network: { denyOut: [] } }))
      .rejects.toThrow(/gpus, network cannot be combined with snapshotId/);
    expect(sdk.fromSnapshotPost).not.toHaveBeenCalled();

    sdk.held.set('snap_patch', sdk.HOME);
    sdk.fromSnapshotPost.mockResolvedValueOnce({ id: 'sbx_from_snap_patch', state: 'resuming' });
    await provider().instances.create({ snapshotId: 'snap_patch', ttl_seconds: 900, auto_resume: false });
    expect(sdk.update).toHaveBeenCalledWith('sbx_from_snap_patch', { ttl_seconds: 900, auto_resume: false }, sdk.HOME);
    sdk.held.delete('snap_patch');
  });
});

describe('Platinum volumes (mock-only)', () => {
  it('creates, gets, lists and deletes volumes, returning plain data', async () => {
    const p = provider();
    const volume = await p.volume!.create({ name: 'data-vol' });
    expect(volume).toEqual({ id: expect.stringMatching(/^vol_/), name: 'data-vol', native: { id: volume.id, name: 'data-vol', kind: 'volume' } });
    expect(JSON.stringify(volume)).not.toContain('pt_secret');
    expect(sdk.volumeCreate).toHaveBeenCalledWith('data-vol', { type: 'block' });
    expect((await p.volume!.get('data-vol'))?.id).toBe(volume.id);
    expect(await p.volume!.get('vol_us')).toBeNull(); // in another region
    expect((await p.volume!.list()).map((v) => v.name)).toContain('data-vol');
    await p.volume!.delete(volume.id);
    expect(sdk.volumeDelete).toHaveBeenCalledWith(volume.id, { missingOk: true });
    expect(await p.volume!.get('data-vol')).toBeNull();
  });

  it('fails a delete at once while a live sandbox holds the volume, and waits out a destroyed one', async () => {
    const p = provider();
    sdk.volumeDelete.mockRejectedValueOnce(new sdk.VolumeBusyError([{ sandbox_id: 'sbx_live', state: 'mounted' }]));
    await expect(p.volume!.delete('held')).rejects.toThrow(/volume_busy/);
    expect(sdk.volumeDelete).toHaveBeenCalledTimes(1);
    sdk.volumeDelete.mockRejectedValueOnce(new sdk.PlatinumError('409 [volume_in_use]', 409, {}, 'volume_in_use'));
    await expect(p.volume!.delete('exclusive')).rejects.toThrow(/volume_in_use/);
    expect(sdk.volumeDelete).toHaveBeenCalledTimes(2);

    vi.useFakeTimers();
    try {
      sdk.volumeDelete.mockClear();
      sdk.volumeDelete.mockRejectedValueOnce(new sdk.VolumeBusyError([{ sandbox_id: 'sbx_gone', state: 'unmounting' }]));
      const deleted = p.volume!.delete('released');
      await vi.advanceTimersByTimeAsync(3_000);
      await deleted;
      expect(sdk.volumeDelete).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('mounts what volume.create returned, or a name, at create', async () => {
    const p = provider();
    const volume = await p.volume!.create({ name: 'data-mount' });
    await p.instances.create({
      volumes: [
        { volume, mountPath: '/mnt/data' },
        { volume: 'shared-ref', mountPath: '/ref', readOnly: true },
      ],
    });
    const spec = sdk.create.mock.calls[0][0];
    expect(spec.volumes).toEqual({
      '/mnt/data': volume.id,
      '/ref': expect.objectContaining({ volume: 'shared-ref', isReadOnly: true }),
    });
    await p.volume!.delete(volume.id);
  });

  it('makes a block volume unless told otherwise, and passes Platinum volume options through', async () => {
    await provider().volume!.create({ name: 'v-default', sizeBytes: 1 << 30, mountPath: '/data' });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-default', { type: 'block' });
    await provider().volume!.create({ name: 'v-shared', type: 'sharedfs' });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-shared', { type: 'sharedfs' });
    await platinum({ apiKey: 'pt_test', volumeType: 'sharedfs' }).volume!.create({ name: 'v-config' });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-config', { type: 'sharedfs' });
    // syncMode and retention ask the API for a block volume themselves; no type is added beside them.
    await provider().volume!.create({ name: 'v-git', syncMode: 'git' });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-git', { syncMode: 'git' });
    await expect(provider().volume!.create({ name: 'v-bad', type: 'nfs' })).rejects.toThrow(/Unknown Platinum volume type "nfs"/);
    // A configured sharedfs never rides along with syncMode or retention (the API refuses sharedfs with either).
    await platinum({ apiKey: 'pt_test', volumeType: 'sharedfs' }).volume!.create({ name: 'v-git2', syncMode: 'git' });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-git2', { syncMode: 'git' });
    const retention = { mode: 'window', days: 7 };
    await provider().volume!.create({ name: 'v-ret', retention });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-ret', { retention });
    const source = { provider: 's3', bucket: 'b' };
    await provider().volume!.create({ name: 'v-src', source });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-src', { source, type: 'block' });
    // Empty values are not options: the SDK drops them, so they must not stop the block default either.
    await provider().volume!.create({ name: 'v-empty', syncMode: '', retention: null });
    expect(sdk.volumeCreate).toHaveBeenLastCalledWith('v-empty', { type: 'block' });
  });

  it('sends a create again while a just-destroyed sandbox is still saving to its volume (409 volume_flushing)', async () => {
    const flushing = new sdk.PlatinumError('POST /v1/sandboxes → 409 [volume_flushing]: retry shortly', 409,
      { code: 'volume_flushing', retry_after: 0.01 }, 'volume_flushing');
    sdk.create.mockRejectedValueOnce(flushing).mockRejectedValueOnce(flushing);
    const before = sdk.create.mock.calls.length;
    const { instanceId } = await provider().instances.create({ volumes: [{ volume: 'data', mountPath: '/data' }] });
    expect(instanceId).toBe('sbx_1');
    expect(sdk.create.mock.calls.length - before).toBe(3);
    // Any other refusal is not retried.
    const calls = sdk.create.mock.calls.length;
    sdk.create.mockRejectedValueOnce(new sdk.PlatinumError('404 [volume_not_found]', 404, {}, 'volume_not_found'));
    await expect(provider().instances.create({ volumes: [{ volume: 'data', mountPath: '/data' }] })).rejects.toThrow(/volume_not_found/);
    expect(sdk.create.mock.calls.length - calls).toBe(1);
  });

  it("passes Platinum's own volumes map through and refuses two volumes on one path", async () => {
    await provider().instances.create({ volumes: { '/data': 'vol_native' } as never });
    expect(sdk.create.mock.calls[0][0].volumes).toEqual({ '/data': 'vol_native' });
    await expect(provider().instances.create({ volumes: [{ volume: {}, mountPath: '/x' }] }))
      .rejects.toThrow(/names no volume id or name/);
    await expect(provider().instances.create({
      volumes: [{ volume: 'a', mountPath: '/data' }, { volume: 'b', mountPath: '/data' }],
    })).rejects.toThrow(/Two volumes have the mount path \/data/);
  });
});

describe('Platinum templates (mock-only)', () => {
  it('builds a template from an image and waits for it to be ready', async () => {
    const template = await provider().template!.create({ name: 'node22', image: 'node:22-slim', default_cpu: 2, a_future_field: 1 } as never);
    // `entrypoint: 'none'` unless the caller names one; other build fields go as given.
    expect(sdk.templateFromImage).toHaveBeenCalledWith({ entrypoint: 'none', default_cpu: 2, a_future_field: 1, name: 'node22', image: 'node:22-slim' });
    expect(template).toEqual({
      id: 'tpl_node22', name: 'node22', provider: 'platinum', state: 'ready', version: '1.0.0', image: 'node:22-slim',
      region: undefined, defaultCpu: 1, defaultRamMb: 512, defaultDiskGb: 2, global: false, createdAt: new Date('2026-12-11T00:00:00.000Z'),
    });
    await provider().template!.create({ name: 'server', image: 'node:22-slim', entrypoint: 'node server.js' } as never);
    expect(sdk.templateFromImage).toHaveBeenLastCalledWith(expect.objectContaining({ entrypoint: 'node server.js' }));
  });

  it("fails a build with the build's own log, and refuses what Platinum templates do not have", async () => {
    await expect(provider().template!.create({ name: 'broken', image: 'node:22-slim' } as never))
      .rejects.toThrow(/Platinum template broken \(tpl_broken\) failed to build:\nSTEP 2\/3.*\nE: Unable to locate package nope/);
    await expect(provider().template!.create({ name: 'x' })).rejects.toThrow(/pass `image`/);
    await expect(provider().template!.create({ name: 'x', image: 'node:22-slim', description: 'd' } as never))
      .rejects.toThrow(/no description or metadata/);
  });

  it('lists templates, global ones included, and deletes by id', async () => {
    await provider().template!.create({ name: 'listed', image: 'node:22-slim' } as never);
    const listed = await provider().template!.list();
    expect(listed.map((t) => [t.name, t.global])).toEqual(expect.arrayContaining([['listed', false], ['pt-base', true]]));
    expect(await provider().template!.list({ limit: 1 })).toHaveLength(1);
    await provider().template!.delete('tpl_listed');
    expect(sdk.templates.delete).toHaveBeenCalledWith('tpl_listed');
    await provider().template!.delete('tpl_listed'); // already gone
  });
});
