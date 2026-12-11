import { beforeEach, describe, expect, it, vi } from 'vitest';

// The SDK is replaced wholesale: these tests make no network calls.
const sdk = vi.hoisted(() => {
  const HOME = 'https://api.platinum.dev';
  const US_EAST = 'https://us-east.api.platinum.dev';
  class NotFoundError extends Error {}
  const row = (id: string, state = 'running', extra: Record<string, unknown> = {}) => ({
    id, state, name: null, hostId: 'host-1', placedPool: 'general', api_url: undefined as string | undefined,
    createdAt: '2026-11-18T00:00:00.000Z', templateId: 'tpl_1', templateName: 'csdk-node22',
    region: 'eu-west', cpu: 2, ramMb: 4096, diskGb: 10, ...extra,
  });

  // One guest filesystem shared by every sandbox handle: enough to round-trip files.
  const disk = new Map<string, Uint8Array>();
  const bytesOf = (body: Uint8Array | string) => (typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body));
  const files = {
    read: vi.fn(async (path: string) => disk.get(path) ?? new Uint8Array()),
    readRange: vi.fn(async (path: string, opts: { offset: number; length: number }) => {
      const all = disk.get(path);
      if (!all) throw new NotFoundError(`${path} not found`);
      const data = all.slice(opts.offset, opts.offset + opts.length);
      return { data, totalBytes: all.byteLength, eof: opts.offset + data.byteLength >= all.byteLength };
    }),
    write: vi.fn(async (path: string, body: Uint8Array | string) => { disk.set(path, bytesOf(body)); }),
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
  // A guest that runs the two argv forms the provider sends, and answers any shell command with node's version.
  const exec = vi.fn(async (cmd: string | string[], _opts?: unknown) => {
    if (Array.isArray(cmd) && cmd[0] === 'rm') {
      for (const p of cmd.slice(3)) disk.delete(p);
      return { stdout: '', stderr: '', exit_code: 0 } as Record<string, unknown>;
    }
    if (Array.isArray(cmd) && cmd[0] === 'sh') {
      const [out, ...parts] = cmd.slice(4);
      if (parts.some((p) => !disk.has(p))) return { stdout: '', stderr: 'missing part', exit_code: 1 } as Record<string, unknown>;
      const joined = new Uint8Array(parts.reduce((n, p) => n + disk.get(p)!.byteLength, 0));
      let at = 0;
      for (const p of parts) { joined.set(disk.get(p)!, at); at += disk.get(p)!.byteLength; disk.delete(p); }
      disk.set(out, joined);
      return { stdout: '', stderr: '', exit_code: 0 } as Record<string, unknown>;
    }
    return { stdout: 'v22.11.0\n', stderr: '', exit_code: 0 } as Record<string, unknown>;
  });
  const expose = vi.fn(async (port: number) => ({ url: `https://${port}-abc.sbx.platinum.dev/?t=tok`, port }));
  const pause = vi.fn(async (_id: string, _origin: string, _opts?: unknown) => {});
  const resume = vi.fn(async (_id: string, _origin: string, _opts?: unknown) => {});

  // Snapshots live on the control plane of their sandbox's region: id -> that origin.
  const held = new Map<string, string>();
  const takeSnapshot = vi.fn(async (sandbox: { id: string; client: { apiUrl: string } }) => {
    const id = `snp_${sandbox.id}`;
    held.set(id, sandbox.client.apiUrl);
    return { id, size_bytes: 1024, took_ms: 7 } as Record<string, unknown>;
  });
  const listSnapshots = vi.fn(async (sandbox: { id: string; client: { apiUrl: string } }) => [...held]
    .filter(([id, origin]) => id === `snp_${sandbox.id}` && origin === sandbox.client.apiUrl)
    .map(([id]) => ({ id, sandboxId: sandbox.id, sizeBytes: 1024, createdAt: '2026-12-01T00:00:00.000Z', durable: false })));

  class Sandbox {
    constructor(readonly client: { apiUrl: string; sandboxes: Record<string, any> }, readonly id: string, readonly init?: unknown) {}
    exec = exec;
    expose = expose;
    exposedUrl = () => null;
    files = files;
    refresh = async () => row(this.id, this.id === 'sbx_failed' ? 'failed-start' : 'running',
      this.id === 'sbx_ttl' ? { expires_at: '2026-11-18T00:05:00.000Z' } : {});
    snapshot = () => takeSnapshot(this);
    listSnapshots = () => listSnapshots(this);
    pause = (opts?: unknown) => pause(this.id, this.client.apiUrl, opts);
    resume = (opts?: unknown) => resume(this.id, this.client.apiUrl, opts);
  }

  const clients: Array<{ token: string; apiUrl?: string }> = [];
  const create = vi.fn(async function (this: Platinum, _spec: Record<string, unknown>, _opts?: unknown): Promise<Sandbox> {
    return new Sandbox(this, 'sbx_1');
  });
  const get = vi.fn(async (id: string) => {
    if (id === 'sbx_missing') throw new NotFoundError('not found');
    if (id.startsWith('sbx_us')) return row(id, 'running', { api_url: US_EAST, region: 'us-east' });
    return row(id, id === 'sbx_gone' ? 'deleted' : 'running');
  });
  const del = vi.fn(async (id: string, _origin?: string) => {
    if (id === 'sbx_missing') throw new NotFoundError('not found');
    if (id === 'sbx_error') throw new Error('server error');
  });
  const update = vi.fn(async (id: string, _patch: Record<string, unknown>) => row(id));
  const fromSnapshot = vi.fn(async (origin: string, client: unknown, snapshotId: string, _opts?: unknown) => {
    if (held.get(snapshotId) !== origin) throw new NotFoundError('snapshot not found');
    return new Sandbox(client as Platinum, `sbx_from_${snapshotId}`);
  });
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
  const volumeCreate = vi.fn(async (name: string) => {
    const volume = { id: `vol_${volumes.size + 1}`, name };
    volumes.set(volume.id, volume);
    return volume;
  });
  const volumeGet = vi.fn(async (idOrName: string) => {
    const volume = [...volumes.values()].find((v) => v.id === idOrName || v.name === idOrName);
    if (!volume) throw new NotFoundError('volume not found');
    return volume;
  });
  const volumeDelete = vi.fn(async (idOrName: string, _opts?: { missingOk?: boolean }) => {
    for (const v of volumes.values()) if (v.id === idOrName || v.name === idOrName) volumes.delete(v.id);
  });
  const volumeList = vi.fn((_opts?: unknown) => ({
    async *[Symbol.asyncIterator]() { yield* volumes.values(); },
  }));

  class VolumeMountSpec {
    constructor(readonly volume: string, readonly subdirPath = '', readonly isReadOnly = false) {}
    readOnly() { return new VolumeMountSpec(this.volume, this.subdirPath, true); }
  }

  class Platinum {
    readonly apiUrl: string;
    private readonly origins = new Map<string, Platinum>();
    constructor(opts: { token: string; apiUrl?: string }, pinned = false) {
      this.apiUrl = opts.apiUrl ?? HOME;
      if (!pinned) clients.push(opts);
    }
    forOrigin(origin?: string | null): Platinum {
      if (!origin || origin === this.apiUrl) return this;
      let pinned = this.origins.get(origin);
      if (!pinned) this.origins.set(origin, pinned = new Platinum({ token: 'pinned', apiUrl: origin }, true));
      return pinned;
    }
    sandboxes = {
      create: create.bind(this), get, update,
      delete: (id: string) => del(id, this.apiUrl),
      fromSnapshot: (id: string, opts?: unknown) => fromSnapshot(this.apiUrl, this, id, opts),
      iterate: async function* () { yield row('sbx_a'); yield row('sbx_b', 'deleted'); yield row('sbx_c', 'stopped'); },
    };
    snapshots = {
      get: (id: string) => snapshotGet(this.apiUrl, id),
      delete: (id: string) => snapshotDelete(this.apiUrl, id),
    };
    volumes = { create: volumeCreate, get: volumeGet, list: volumeList, delete: volumeDelete };
  }

  return {
    HOME, US_EAST, NotFoundError, Platinum, Sandbox, VolumeMountSpec, clients, create, get, del, update, exec, expose, pause, resume,
    disk, files, held, takeSnapshot, fromSnapshot, snapshotGet, snapshotDelete, volumes, volumeCreate, volumeDelete,
  };
});

vi.mock('@platinum-dev/sdk', () => ({
  NotFoundError: sdk.NotFoundError,
  Platinum: sdk.Platinum,
  Sandbox: sdk.Sandbox,
  VolumeMountSpec: sdk.VolumeMountSpec,
  KNOWN_REGIONAL_HOSTS: { 'us-east': sdk.US_EAST, 'eu-west': sdk.HOME },
  MAX_EXEC_TIMEOUT_MS: 85_000,
}));

import { platinum } from '../index';

const provider = () => platinum({ apiKey: 'pt_test' });
const MiB = 1024 * 1024;

beforeEach(() => {
  vi.clearAllMocks();
  sdk.clients.length = 0;
  sdk.disk.clear();
  vi.stubEnv('PLATINUM_API_KEY', '');
  vi.stubEnv('PT_TOKEN', '');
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

  it('maps timeout to a hard lifetime with slack, and sets none past 24 h', async () => {
    const ttlFor = async (timeout: number) => {
      sdk.create.mockClear();
      await provider().instances.create({ timeout });
      return sdk.create.mock.calls[0][0].ttl_seconds;
    };
    expect(await ttlFor(240_000)).toBe(300); // 240 s + a quarter
    expect(await ttlFor(10_000)).toBe(60); // the API's minimum
    expect(await ttlFor(1_500)).toBe(60);
    expect(await ttlFor(20 * 3600_000)).toBe(20 * 3600 + 7200); // slack capped at 2 h
    expect(await ttlFor(22 * 3600_000)).toBe(86_400);
    expect(await ttlFor(22 * 3600_000 + 1000)).toBeUndefined(); // would pass 24 h: no lifetime, not a cut
    expect(await ttlFor(0)).toBeUndefined();
  });

  it('reports a hard lifetime in getInfo', async () => {
    const withTtl = await provider().instances.getById('sbx_ttl');
    expect(await withTtl!.getInfo()).toMatchObject({ timeout: 300_000, metadata: { expiresAt: '2026-11-18T00:05:00.000Z' } });
  });

  it('lets no environment variable steer placement or size', async () => {
    for (const [key, value] of Object.entries({
      CSDK_PT_POOL: 'fast', CSDK_PT_POOL_FALLBACK: 'any', CSDK_PT_CPU: '4', CSDK_PT_RAM_MB: '8192', CSDK_PT_REGION: 'us-east',
    })) vi.stubEnv(key, value);
    await platinum({ apiKey: 'pt_test', template: 'csdk-node22' }).instances.create();
    expect(sdk.create.mock.calls[0][0]).toEqual({ template: 'csdk-node22' });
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

  it('destroys by id, ignoring an already deleted sandbox but not other errors', async () => {
    await provider().instances.destroy('sbx_1');
    await provider().instances.destroy('sbx_missing');
    expect(sdk.del).toHaveBeenCalledWith('sbx_1', sdk.HOME);
    await expect(provider().instances.destroy('sbx_error')).rejects.toThrow(/server error/);
  });

  it("sends a regional sandbox's calls straight to its own control plane", async () => {
    const p = provider();
    const sandbox = await p.instances.getById('sbx_us_destroy'); // its row says api_url = us-east
    expect((sandbox!.getInstance() as unknown as { client: { apiUrl: string } }).client.apiUrl).toBe(sdk.US_EAST);
    await sandbox!.pause!();
    await sandbox!.resume!();
    expect(sdk.pause).toHaveBeenCalledWith('sbx_us_destroy', sdk.US_EAST, { waitTimeoutMs: 120_000 });
    expect(sdk.resume).toHaveBeenCalledWith('sbx_us_destroy', sdk.US_EAST, { waitTimeoutMs: 120_000 });
    await p.instances.destroy('sbx_us_destroy');
    expect(sdk.del).toHaveBeenCalledWith('sbx_us_destroy', sdk.US_EAST);
    // Once destroyed, the id is forgotten: a later destroy goes to the default host.
    await p.instances.destroy('sbx_us_destroy');
    expect(sdk.del).toHaveBeenLastCalledWith('sbx_us_destroy', sdk.HOME);
  });

  it('pauses and resumes with memory kept', () => {
    expect(provider().sandbox.pause).toEqual({ memory: true });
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

describe('Platinum filesystem (mock-only)', () => {
  it('round-trips a small file in one request each way', async () => {
    const sandbox = await provider().instances.create();
    await sandbox.filesystem.mkdir('/work');
    await sandbox.filesystem.writeFile('/work/hello.txt', 'héllo');
    expect(sdk.files.write).toHaveBeenCalledTimes(1);
    expect(sdk.exec).not.toHaveBeenCalled();
    expect(await sandbox.filesystem.readFile('/work/hello.txt')).toBe('héllo');
    expect(sdk.files.readRange).toHaveBeenCalledTimes(1);
    expect(sdk.files.mkdir).toHaveBeenCalledWith('/work');
  });

  it('writes a big file in parts joined in the guest, and reads it back in parallel windows', async () => {
    const sandbox = await provider().instances.create();
    // 40 MiB, different in every KiB, so a part or window out of place shows.
    const content = Array.from({ length: 40 * 1024 }, (_, i) => String(i % 7).repeat(1024)).join('');
    await sandbox.filesystem.writeFile('/data/big.txt', content);

    const parts = sdk.files.write.mock.calls.map(([path]) => path as string);
    expect(parts).toHaveLength(3); // 16 + 16 + 8 MiB
    for (const part of parts) expect(part).toMatch(/^\/data\/\.ptpart-[a-z0-9]+-[0-2]$/);
    expect(sdk.files.write.mock.calls.map(([, body]) => (body as Uint8Array).byteLength)).toEqual([16 * MiB, 16 * MiB, 8 * MiB]);
    const join = sdk.exec.mock.calls.at(-1)!;
    expect(join[0]).toEqual(['sh', '-c', expect.stringContaining('cat --'), 'sh', '/data/big.txt', ...parts]);
    expect(join[1]).toEqual({ timeoutMs: 85_000 });
    expect([...sdk.disk.keys()]).toEqual(['/data/big.txt']); // parts removed

    expect(await sandbox.filesystem.readFile('/data/big.txt')).toBe(content);
    expect(sdk.files.readRange.mock.calls.map(([, opts]) => opts)).toEqual([
      { offset: 0, length: 16 * MiB }, { offset: 16 * MiB, length: 16 * MiB }, { offset: 32 * MiB, length: 8 * MiB },
    ]);
  });

  it('removes uploaded parts when a part fails, and reports a failed join', async () => {
    const sandbox = await provider().instances.create();
    const content = 'x'.repeat(40 * MiB);
    sdk.files.write.mockImplementationOnce(async () => { throw new Error('edge 502'); });
    await expect(sandbox.filesystem.writeFile('/data/big.txt', content)).rejects.toThrow(/edge 502/);
    expect(sdk.exec.mock.calls.at(-1)![0]).toEqual(expect.arrayContaining(['rm', '-f', '--']));
    expect([...sdk.disk.keys()]).toEqual([]);

    sdk.exec.mockResolvedValueOnce({ stdout: '', stderr: 'No space left on device', exit_code: 1 });
    await expect(sandbox.filesystem.writeFile('/data/big.txt', content)).rejects.toThrow(/Joining 3 parts of \/data\/big.txt failed \(exit 1\): No space left/);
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
  it('declares disk snapshots that keep the source and fork', () => {
    expect(provider().snapshot!.capabilities).toEqual({
      scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', excludes: ['/tmp'], fork: true, readiness: 'immediate',
    });
  });

  it('creates, lists, restores from and deletes a snapshot', async () => {
    const p = provider();
    const source = await p.instances.getById('sbx_snapsrc');
    const snapshot = await p.snapshot!.create(source!.sandboxId, { name: 'before', metadata: { step: '1' } });
    expect(snapshot).toMatchObject({
      id: 'snp_sbx_snapsrc', provider: 'platinum', metadata: { name: 'before', step: '1', sandboxId: 'sbx_snapsrc', sizeBytes: 1024, tookMs: 7 },
    });
    expect(sdk.get).toHaveBeenCalledTimes(1); // getById; the snapshot reused the sandbox's known origin

    expect(await p.snapshot!.list({ instanceId: 'sbx_snapsrc' })).toEqual([{
      id: 'snp_sbx_snapsrc', provider: 'platinum', createdAt: new Date('2026-12-01T00:00:00.000Z'),
      metadata: { sandboxId: 'sbx_snapsrc', sizeBytes: 1024, durable: false },
    }]);

    const restored = await p.instances.create({ snapshotId: snapshot.id, name: 'restored', timeout: 240_000 });
    expect(restored.sandboxId).toBe('sbx_from_snp_sbx_snapsrc');
    expect(sdk.fromSnapshot).toHaveBeenCalledWith(sdk.HOME, expect.anything(), 'snp_sbx_snapsrc', { waitForRunning: true, waitTimeoutMs: undefined, signal: undefined });
    // from-snapshot takes only the id; the name and lifetime follow in one update.
    expect(sdk.update).toHaveBeenCalledWith('sbx_from_snp_sbx_snapsrc', { name: 'restored', ttl_seconds: 300 });
    expect(sdk.create).not.toHaveBeenCalled();

    await p.snapshot!.delete(snapshot.id);
    expect(sdk.held.has(snapshot.id)).toBe(false);
    await p.snapshot!.delete(snapshot.id); // already gone
  });

  it("lists the organization's snapshots by walking its live sandboxes", async () => {
    const p = provider();
    await p.snapshot!.create('sbx_a');
    await p.snapshot!.create('sbx_c');
    const listed = await p.snapshot!.list();
    expect(listed.map((s) => s.id).sort()).toEqual(['snp_sbx_a', 'snp_sbx_c']);
    expect(await p.snapshot!.list({ limit: 1 })).toHaveLength(1);
    await p.snapshot!.delete('snp_sbx_a');
    await p.snapshot!.delete('snp_sbx_c');
  });

  it("addresses a regional sandbox's snapshot at its own control plane", async () => {
    const p = provider();
    await p.snapshot!.create('sbx_us_1'); // its row says api_url = us-east
    expect(sdk.held.get('snp_sbx_us_1')).toBe(sdk.US_EAST);

    await p.instances.create({ snapshotId: 'snp_sbx_us_1' });
    expect(sdk.fromSnapshot.mock.calls[0][0]).toBe(sdk.US_EAST);
    await p.snapshot!.delete('snp_sbx_us_1');
    expect(sdk.snapshotDelete).toHaveBeenCalledWith(sdk.US_EAST, 'snp_sbx_us_1');
    expect(sdk.held.has('snp_sbx_us_1')).toBe(false);
  });

  it('finds a snapshot this process never saw on the region that holds it', async () => {
    sdk.held.set('snp_elsewhere', sdk.US_EAST);
    await provider().instances.create({ snapshotId: 'snp_elsewhere' });
    expect(sdk.snapshotGet.mock.calls.map(([origin]) => origin)).toEqual([sdk.HOME, sdk.US_EAST]);
    expect(sdk.fromSnapshot.mock.calls[0][0]).toBe(sdk.US_EAST);
    sdk.held.delete('snp_elsewhere');
  });

  it('waits for a snapshot the API answered still in progress', async () => {
    vi.useFakeTimers();
    try {
      sdk.takeSnapshot.mockImplementationOnce(async () => ({ id: 'snp_slow', state: 'in_progress' }));
      const created = provider().snapshot!.create('sbx_slow');
      await vi.advanceTimersByTimeAsync(2_000);
      sdk.held.set('snp_slow', sdk.HOME); // the host finished; its row exists now
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await created).id).toBe('snp_slow');
      expect(sdk.snapshotGet.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
      sdk.held.delete('snp_slow');
    }
  });

  it('refuses create options a sandbox from a snapshot cannot take, without creating', async () => {
    await expect(provider().instances.create({ snapshotId: 'snp_x', templateId: 'csdk-node22', cpu: 4 }))
      .rejects.toThrow(/templateId, cpu cannot be combined with snapshotId/);
    await expect(provider().instances.create({ snapshotId: 'snp_x', volumes: [{ volume: 'v', mountPath: '/v' }] }))
      .rejects.toThrow(/volumes cannot be combined with snapshotId/);
    expect(sdk.fromSnapshot).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it('deletes a restored sandbox whose name could not be set', async () => {
    sdk.held.set('snp_named', sdk.HOME);
    sdk.update.mockRejectedValueOnce(new Error('name taken'));
    await expect(provider().instances.create({ snapshotId: 'snp_named', name: 'taken' })).rejects.toThrow(/name taken/);
    expect(sdk.del).toHaveBeenCalledWith('sbx_from_snp_named', sdk.HOME);
    sdk.held.delete('snp_named');
  });
});

describe('Platinum volumes (mock-only)', () => {
  it('creates, gets, lists and deletes volumes', async () => {
    const p = provider();
    const volume = await p.volume!.create({ name: 'bench-vol' });
    expect(volume).toMatchObject({ id: expect.stringMatching(/^vol_/), name: 'bench-vol', native: { name: 'bench-vol' } });
    expect(sdk.volumeCreate).toHaveBeenCalledWith('bench-vol');
    expect((await p.volume!.get('bench-vol'))?.id).toBe(volume.id);
    expect((await p.volume!.list()).map((v) => v.name)).toContain('bench-vol');
    await p.volume!.delete(volume.id);
    expect(sdk.volumeDelete).toHaveBeenCalledWith(volume.id, { missingOk: true });
    expect(await p.volume!.get('bench-vol')).toBeNull();
  });

  it('mounts what volume.create returned, or a name, at create', async () => {
    const p = provider();
    const volume = await p.volume!.create({ name: 'bench-mount' });
    await p.instances.create({
      volumes: [
        { volume, mountPath: '/mnt/bench-volume' },
        { volume: 'shared-ref', mountPath: '/ref', readOnly: true },
      ],
    });
    const spec = sdk.create.mock.calls[0][0];
    expect(spec.volumes).toEqual({
      '/mnt/bench-volume': volume.id,
      '/ref': expect.objectContaining({ volume: 'shared-ref', isReadOnly: true }),
    });
    await p.volume!.delete(volume.id);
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
