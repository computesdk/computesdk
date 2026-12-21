import { BriqOperationError } from '@briq-cloud/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IMAGE } from '../launcher';

type Row = {
  id: string;
  name: string;
  image: string;
  size: string;
  state: string;
  labels: Record<string, string>;
  volume: { mount: string; gb: number } | null;
  forkedFrom: string | null;
  createdAt: string;
};

const world = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  copied: 'disk' as string,
  forkState: 'running' as string,
  failStatus: 0,
  failStop: false,
  failDelete: false,
  requests: [] as Array<{ method: string; path: string; body: any }>,
  natives: [] as Array<{ image: string }>,
  files: { read: vi.fn(), write: vi.fn(), mkdir: vi.fn(), stat: vi.fn(), remove: vi.fn(), list: vi.fn() },
  run: vi.fn(),
  destroys: [] as string[],
  next: 0,
}));

vi.mock('@briq-cloud/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@briq-cloud/sdk')>()),
  nativeSandbox: (options: { image: string }) => {
    world.natives.push({ image: options.image });
    return {
      create: async (input: { labels: Record<string, string> }) => {
        const row = add({ image: options.image, labels: { ...input.labels, 'briq/computesdk-provider': '1' } });
        return strip(row);
      },
      connect: async (id: string) => {
        const row = world.rows.get(id) as Row | undefined;
        if (!row || row.image !== options.image) throw new BriqOperationError('not_found', 'not found');
        return strip(row);
      },
      list: async () => [...world.rows.values()].map((r) => strip(r as Row)),
      destroy: async (id: string) => {
        // As the native backend: a briq of another image is absent to it, and nothing is sent.
        if ((world.rows.get(id) as Row | undefined)?.image !== options.image) return;
        world.destroys.push(id);
        world.rows.delete(id);
      },
      run: (...args: unknown[]) => world.run(options.image, ...args),
      files: world.files,
    };
  },
}));

const strip = (row: Row) => ({
  id: row.id,
  labels: Object.fromEntries(Object.entries(row.labels).filter(([k]) => k !== 'briq/computesdk-provider')),
  state: row.state,
  createdAt: Date.parse(row.createdAt),
});

function add(init: Partial<Row>): Row {
  const id = `bq_fake${++world.next}`;
  const row: Row = {
    id,
    name: init.name ?? `oc-${id}`,
    image: IMAGE,
    size: 'small',
    state: 'running',
    labels: { 'briq/computesdk-provider': '1' },
    volume: null,
    forkedFrom: null,
    createdAt: new Date().toISOString(),
    ...init,
  };
  world.rows.set(id, row);
  return row;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fake: typeof fetch = async (url, init) => {
  const path = new URL(String(url)).pathname;
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  world.requests.push({ method, path, body });
  const [, , , id, action] = path.split('/');
  if (method === 'POST' && path === '/v1/briqs') {
    const row = add({ ...body.spec, labels: body.spec.labels ?? {} });
    return json({ briqs: [row], outputs: {}, recipe: null, costLine: '', ready: true }, 201);
  }
  if (method === 'POST' && action === 'fork') {
    const source = world.rows.get(id!) as Row;
    const { id: _id, ...rest } = source;
    const row = add({ ...rest, name: body.name, state: world.forkState, forkedFrom: source.id });
    return json({ briqs: [row], copied: { [row.id]: world.copied }, outputs: {}, stack: 'default', skipped: [], costLine: '' }, 201);
  }
  if (method === 'POST' && action === 'stop') {
    if (world.failStop) return json({ error: { code: 'conflict', message: 'not running' } }, 409);
    const row = world.rows.get(id!) as Row;
    if (row.state !== 'running') return json({ error: { code: 'conflict', message: 'not running' } }, 409);
    row.state = 'stopped';
    return json({ briq: row });
  }
  if (method === 'DELETE') {
    if (world.failDelete) return json({ error: { code: 'unavailable', message: 'down' } }, 503);
    const row = world.rows.get(id!) as Row | undefined;
    world.rows.delete(id!);
    return json({ briq: { ...row, state: 'destroyed' } });
  }
  if (method === 'GET' && id) {
    if (world.failStatus) return json({ error: { code: 'unavailable', message: 'down' } }, world.failStatus);
    const row = world.rows.get(id);
    if (row && (row as Row).state === 'creating') (row as Row).state = 'running';
    return row ? json({ briq: row, costLine: '' }) : json({ error: { code: 'not_found', message: 'gone' } }, 404);
  }
  if (method === 'GET') return json({ briqs: [...world.rows.values()], costLine: '' });
  return json({ error: { code: 'unsupported', message: path } }, 400);
};

import { briq } from '../index';

const provider = () => briq({ apiKey: 'fixture', fetch: fake });

beforeEach(() => {
  world.rows.clear();
  world.requests.length = 0;
  world.natives.length = 0;
  world.destroys.length = 0;
  world.copied = 'disk';
  world.forkState = 'running';
  world.failStatus = 0;
  world.failStop = false;
  world.failDelete = false;
  world.next = 0;
  Object.values(world.files).forEach((f) => f.mockReset());
  world.run.mockReset();
});

describe('relative paths', () => {
  it('resolve against the instance directory, like its commands', async () => {
    world.files.write.mockResolvedValue(undefined);
    world.files.mkdir.mockResolvedValue(undefined);
    const compute = provider();
    const a = await compute.instances.create();
    await a.filesystem.writeFile('bench/a.txt', 'x');
    await a.filesystem.mkdir('bench/dir');
    await a.filesystem.writeFile('/abs/b.txt', 'y');
    expect(world.files.write.mock.calls.map((c) => c[1])).toEqual(['/workspace/bench/a.txt', '/abs/b.txt']);
    expect(world.files.mkdir.mock.calls.map((c) => c[1])).toContain('/workspace/bench/dir');
    const b = await compute.instances.create({ directory: '/srv/app' });
    await b.filesystem.writeFile('c.txt', 'z');
    expect(world.files.write.mock.calls.at(-1)?.[1]).toBe('/srv/app/c.txt');
  });

  it('read through a symbolic link, which the file transfer never follows', async () => {
    const compute = provider();
    const a = await compute.instances.create();
    world.files.read.mockImplementation(async (_id: string, path: string) => {
      if (path === '/workspace/link') throw new BriqOperationError('file_not_found', 'no');
      return new TextEncoder().encode(`at ${path}`);
    });
    world.run.mockImplementation(async (_image: string, _id: string, input: any) => {
      expect(input.cmd).toEqual(['readlink', '-f', '--', '/workspace/link']);
      input.onChunk({ stream: 'stdout', text: '/workspace/real\n' });
      return { exitCode: 0, timedOut: false };
    });
    expect(await a.filesystem.readFile('link')).toBe('at /workspace/real');
  });

  it('read the target whose name ends in a space', async () => {
    const compute = provider();
    const a = await compute.instances.create();
    world.files.read.mockImplementation(async (_id: string, path: string) => {
      if (path === '/workspace/link') throw new BriqOperationError('file_not_found', 'no');
      return new TextEncoder().encode(`at ${path}|`);
    });
    world.run.mockImplementation(async (_i: string, _id: string, input: any) => {
      input.onChunk({ stream: 'stdout', text: '/workspace/real \n' });
      return { exitCode: 0, timedOut: false };
    });
    expect(await a.filesystem.readFile('link')).toBe('at /workspace/real |');
  });

  it('refuse a link target the transport could not carry', async () => {
    const compute = provider();
    const a = await compute.instances.create();
    world.files.read.mockRejectedValue(new BriqOperationError('file_not_found', 'no'));
    for (const text of ['/workspace/re\uFFFDl\n', '/workspace/real']) {
      world.run.mockImplementation(async (_i: string, _id: string, input: any) => {
        input.onChunk({ stream: 'stdout', text });
        return { exitCode: 0, timedOut: false };
      });
      await expect(a.filesystem.readFile('link')).rejects.toMatchObject({ code: 'file_not_found' });
    }
    expect(world.files.read).toHaveBeenCalledTimes(2);
  });

  it('keep a missing file missing', async () => {
    const compute = provider();
    const a = await compute.instances.create();
    world.files.read.mockRejectedValue(new BriqOperationError('file_not_found', 'no'));
    world.run.mockImplementation(async (_i: string, _id: string, input: any) => {
      input.onChunk({ stream: 'stdout', text: '/workspace/nope\n' });
      return { exitCode: 0, timedOut: false };
    });
    await expect(a.filesystem.readFile('nope')).rejects.toMatchObject({ code: 'file_not_found' });
  });
});

describe('image', () => {
  it('boots the OCI image asked for and runs commands through the backend of that image', async () => {
    world.run.mockResolvedValue({ exitCode: 0, timedOut: false });
    const compute = provider();
    const a = await compute.instances.create({ image: 'ubuntu:24.04' } as never);
    expect(world.natives.map((n) => n.image)).toContain('ubuntu:24.04');
    await a.runCommand('cat /etc/os-release');
    expect(world.run.mock.calls.at(-1)?.[0]).toBe('ubuntu:24.04');
    await compute.instances.create();
    await (await compute.instances.create()).runCommand('true');
    expect(world.run.mock.calls.at(-1)?.[0]).toBe(IMAGE);
  });

  it('refuses anything that is not an image reference', async () => {
    const compute = provider();
    await expect(compute.instances.create({ image: 'a b' } as never)).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(compute.instances.create({ image: 'ubuntu', snapshotVolume: true } as never)).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

describe('after a reconnect', () => {
  const ids = (instances: Array<{ instanceId: string }>) => instances.map((i) => i.instanceId);

  it('find an image sandbox again by id, and run a command in it through its image', async () => {
    world.run.mockResolvedValue({ exitCode: 0, timedOut: false });
    const a = await provider().instances.create({ image: 'ubuntu:24.04' } as never);
    const found = await provider().instances.getById(a.instanceId);
    expect(found?.instanceId).toBe(a.instanceId);
    await found!.runCommand('true');
    expect(world.run.mock.calls.at(-1)?.[0]).toBe('ubuntu:24.04');
  });

  it('list the sandboxes of every image, and run a command in a listed one through its image', async () => {
    world.run.mockResolvedValue({ exitCode: 0, timedOut: false });
    const first = provider();
    const plain = await first.instances.create();
    const other = await first.instances.create({ image: 'ubuntu:24.04' } as never);
    const listed = await provider().instances.list();
    expect(ids(listed)).toEqual([plain.instanceId, other.instanceId]);
    await listed[1]!.runCommand('true');
    expect(world.run.mock.calls.at(-1)?.[0]).toBe('ubuntu:24.04');
    await listed[0]!.runCommand('true');
    expect(world.run.mock.calls.at(-1)?.[0]).toBe(IMAGE);
  });

  it('never hand back a briq without the provider label, or one that is destroyed', async () => {
    const foreign = [add({ labels: {} }), add({ labels: {}, image: 'ubuntu:24.04' }), add({ state: 'destroyed' })];
    const compute = provider();
    for (const row of foreign) expect(await compute.instances.getById(row.id)).toBeNull();
    expect(await compute.instances.getById('bq_missing')).toBeNull();
    expect(await compute.instances.list()).toEqual([]);
    expect(world.natives.map((n) => n.image)).toEqual([IMAGE]);
  });

  it('do not report a sandbox as absent when its status could not be read', async () => {
    const row = add({});
    for (const [status, code] of [[503, 'unavailable'], [401, 'auth'], [429, 'quota'], [422, 'invalid_argument']] as const) {
      world.failStatus = status;
      await expect(provider().instances.getById(row.id)).rejects.toMatchObject({ code });
    }
  });
});

describe('destroy after the image of a sandbox changed', () => {
  it('send the DELETE through the image now on the row', async () => {
    const a = await provider().instances.create({ image: 'ubuntu:24.04' } as never);
    const compute = provider();
    await compute.instances.list();
    (world.rows.get(a.instanceId) as Row).image = IMAGE;
    await compute.instances.destroy(a.instanceId);
    expect(world.destroys).toContain(a.instanceId);
  });

  it('send it for a sandbox created here, whichever images its row has had', async () => {
    for (const [from, to] of [[IMAGE, 'ubuntu:24.04'], ['ubuntu:24.04', IMAGE]] as const) {
      const compute = provider();
      const a = await compute.instances.create({ image: from } as never);
      const row = world.rows.get(a.instanceId) as Row;
      row.image = to;
      await compute.instances.list();
      row.image = from;
      await compute.instances.destroy(a.instanceId);
      expect(world.destroys).toContain(a.instanceId);
    }
  });
});

describe('snapshots', () => {
  it('declare a disk copy without /tmp that keeps the source', () => {
    const { capabilities } = provider().snapshot!;
    expect(capabilities).toMatchObject({
      scope: 'rootfs',
      excludes: ['/tmp', '/run', '/dev', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf'],
      memory: false,
      destroysSource: false,
      source: 'kept',
      createOptions: { snapshotVolume: true },
    });
  });

  it('create a sandbox with a /workspace volume, snapshot it as a stopped fork and restore a fork of that', async () => {
    const compute = provider();
    const source = await compute.instances.create({ snapshotVolume: true } as never);
    const created = world.requests.find((r) => r.method === 'POST' && r.path === '/v1/briqs')!;
    expect(created.body.spec).toMatchObject({
      image: IMAGE,
      volume: { mount: '/workspace', gb: 2 },
      labels: { 'briq/computesdk-provider': '1', 'briq/computesdk-snapshot-source': '1' },
    });
    expect(created.body.spec.name).not.toMatch(/^snap-/);

    const snapshot = await compute.snapshot!.create(source.instanceId, { name: 'x' });
    expect(snapshot.id).not.toBe(source.instanceId);
    const stored = world.rows.get(snapshot.id) as Row;
    expect(stored.name).toMatch(/^snap-fake1-[0-9a-f]{8}$/);
    expect(stored.state).toBe('stopped');
    expect((world.rows.get(source.instanceId) as Row).state).toBe('running');

    expect((await compute.snapshot!.list({ instanceId: source.instanceId })).map((s) => s.id)).toEqual([snapshot.id]);

    const restored = await compute.instances.create({ snapshotId: snapshot.id } as never);
    expect(restored.instanceId).not.toBe(snapshot.id);
    expect((world.rows.get(snapshot.id) as Row).state).toBe('stopped');
    expect((world.rows.get(restored.instanceId) as Row).forkedFrom).toBe(snapshot.id);

    await compute.snapshot!.delete(snapshot.id);
    expect(world.rows.has(snapshot.id)).toBe(false);
    await compute.snapshot!.delete(snapshot.id);
  });

  it('refuse a source without the volume, and discard a fork that did not copy the disk', async () => {
    const compute = provider();
    const plain = await compute.instances.create();
    await expect(compute.snapshot!.create(plain.instanceId)).rejects.toMatchObject({ code: 'unsupported' });

    const source = await compute.instances.create({ snapshotVolume: true } as never);
    world.copied = 'config';
    const before = world.rows.size;
    await expect(compute.snapshot!.create(source.instanceId)).rejects.toMatchObject({ code: 'unsupported' });
    expect(world.rows.size).toBe(before);
  });

  it('restore only a snapshot, at its own size, without new environment', async () => {
    const compute = provider();
    const source = await compute.instances.create({ snapshotVolume: true } as never);
    await expect(compute.instances.create({ snapshotId: source.instanceId } as never)).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    const snapshot = await compute.snapshot!.create(source.instanceId);
    await expect(compute.instances.create({ snapshotId: snapshot.id, size: 'large' } as never)).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(
      compute.instances.create({ snapshotId: snapshot.id, envs: { A: 'b' } } as never),
    ).rejects.toMatchObject({ code: 'unsupported' });
    await expect(compute.instances.create({ snapshotId: 'bq_missing' } as never)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  const volumeSource = async (compute = provider()) => ({
    compute,
    source: await compute.instances.create({ snapshotVolume: true } as never),
  });
  const deletes = () => world.requests.filter((r) => r.method === 'DELETE').length;

  it('never take an ordinary sandbox for a snapshot, whatever its name', async () => {
    const compute = provider();
    const ordinary = add({ name: 'snap-ordinary', volume: { mount: '/workspace', gb: 2 } });
    const withLabel = add({
      name: 'snap-labelled',
      volume: { mount: '/workspace', gb: 2 },
      labels: { 'briq/computesdk-provider': '1', 'briq/computesdk-snapshot-source': '1' },
      state: 'stopped',
    });
    expect(await compute.snapshot!.list()).toEqual([]);
    for (const row of [ordinary, withLabel]) {
      await expect(compute.snapshot!.delete(row.id)).rejects.toMatchObject({ code: 'invalid_argument' });
      await expect(compute.instances.create({ snapshotId: row.id } as never)).rejects.toMatchObject({
        code: 'invalid_argument',
      });
    }
    expect(deletes()).toBe(0);
    await expect(compute.instances.create({ name: 'snap-mine' })).rejects.toMatchObject({ code: 'invalid_argument' });
  });

  it('do not take a running snapshot row for a ready one', async () => {
    const { compute, source } = await volumeSource();
    const snapshot = await compute.snapshot!.create(source.instanceId);
    (world.rows.get(snapshot.id) as Row).state = 'running';
    expect(await compute.snapshot!.list()).toEqual([]);
    await expect(compute.instances.create({ snapshotId: snapshot.id } as never)).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('delete is not a success when the status could not be read, and is one when the briq is gone', async () => {
    const { compute, source } = await volumeSource();
    const snapshot = await compute.snapshot!.create(source.instanceId);
    world.failStatus = 503;
    await expect(compute.snapshot!.delete(snapshot.id)).rejects.toBeTruthy();
    expect(deletes()).toBe(0);
    world.failStatus = 0;
    await compute.snapshot!.delete('bq_gone');
    expect(deletes()).toBe(0);
  });

  it('wait for a fork that is still starting before stopping it', async () => {
    const { compute, source } = await volumeSource();
    world.forkState = 'creating';
    world.requests.length = 0;
    const snapshot = await compute.snapshot!.create(source.instanceId);
    expect((world.rows.get(snapshot.id) as Row).state).toBe('stopped');
    const child = world.requests.filter((r) => r.path.includes(snapshot.id));
    const stop = child.findIndex((r) => r.method === 'POST' && r.path.endsWith('/stop'));
    expect(child.slice(0, stop).some((r) => r.method === 'GET')).toBe(true);
  });

  it('say so, with the id, when a failed fork could not be cleaned up', async () => {
    const { compute, source } = await volumeSource();
    world.failStop = true;
    world.failDelete = true;
    const error = await compute.snapshot!.create(source.instanceId).catch((e) => e);
    expect(error).toMatchObject({ code: 'outcome_unknown' });
    const left = [...world.rows.values()].find((r) => (r as Row).name.startsWith('snap-')) as Row;
    expect(left).toBeTruthy();
    expect(String(error.message)).toContain(left.id);
  });

  it('give back the original error when the cleanup is confirmed', async () => {
    const { compute, source } = await volumeSource();
    world.failStop = true;
    const error = await compute.snapshot!.create(source.instanceId).catch((e) => e);
    expect(error).toMatchObject({ code: 'conflict' });
    expect([...world.rows.values()].filter((r) => (r as Row).name.startsWith('snap-'))).toEqual([]);
  });

  it('keep snapshots out of the instances, and the sandbox they came from in', async () => {
    const { compute, source } = await volumeSource();
    const snapshot = await compute.snapshot!.create(source.instanceId);
    expect((await compute.instances.list()).map((i) => i.instanceId)).toEqual([source.instanceId]);
    expect(await compute.instances.getById(snapshot.id)).toBeNull();
    expect((await compute.instances.getById(source.instanceId))?.instanceId).toBe(source.instanceId);
  });

  it('destroy a custom-image sandbox by id from a provider that did not create it', async () => {
    world.run.mockResolvedValue({ exitCode: 0, timedOut: false });
    const first = provider();
    const a = await first.instances.create({ image: 'ubuntu:24.04' } as never);
    const second = provider();
    await second.instances.destroy(a.instanceId);
    expect(world.rows.has(a.instanceId)).toBe(false);
    expect(world.destroys).toContain(a.instanceId);
  });

  it('do not take an ordinary fork of a snapshot, which keeps its name, for one', async () => {
    const { compute, source } = await volumeSource();
    const snapshot = await compute.snapshot!.create(source.instanceId);
    const { id: _id, ...rest } = world.rows.get(snapshot.id) as Row;
    const workload = add({ ...rest, forkedFrom: snapshot.id, state: 'stopped' });
    expect(workload.name).toBe((world.rows.get(snapshot.id) as Row).name);
    expect((await compute.snapshot!.list()).map((s) => s.id)).toEqual([snapshot.id]);
    await expect(compute.snapshot!.delete(workload.id)).rejects.toMatchObject({ code: 'invalid_argument' });
    await expect(compute.instances.create({ snapshotId: workload.id } as never)).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    expect(world.rows.has(workload.id)).toBe(true);
  });

  it('refuse to destroy a snapshot as an instance, and read an absolute path as the transfer does', async () => {
    const { compute, source } = await volumeSource();
    const snapshot = await compute.snapshot!.create(source.instanceId);
    await expect(compute.instances.destroy(snapshot.id)).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(world.rows.has(snapshot.id)).toBe(true);
    world.files.read.mockResolvedValue(new TextEncoder().encode('x'));
    await source.filesystem.readFile('/workspace/hop/../note');
    expect(world.files.read.mock.calls.at(-1)?.[1]).toBe('/workspace/note');
  });

  it('list the snapshots of the sandbox asked for, by either spelling, up to the limit', async () => {
    const compute = provider();
    const a = await compute.instances.create({ snapshotVolume: true } as never);
    const b = await compute.instances.create({ snapshotVolume: true } as never);
    const [a1, a2] = [await compute.snapshot!.create(a.instanceId), await compute.snapshot!.create(a.instanceId)];
    const b1 = await compute.snapshot!.create(b.instanceId);
    const ids = async (options: object) => (await compute.snapshot!.list(options as never)).map((s) => s.id);
    expect((await ids({ sandboxId: a.instanceId })).sort()).toEqual([a1.id, a2.id].sort());
    expect(await ids({ instanceId: b.instanceId })).toEqual([b1.id]);
    expect(await ids({ instanceId: a.instanceId, limit: 1 })).toHaveLength(1);
    expect(await ids({})).toHaveLength(3);
  });

  it('list, restore and delete a snapshot taken on the image of another release', async () => {
    const earlier = 'ghcr.io/briq-cloud/sandbox@sha256:' + '0'.repeat(64);
    world.run.mockResolvedValue({ exitCode: 0, timedOut: false });
    const { compute: first, source } = await volumeSource();
    (world.rows.get(source.instanceId) as Row).image = earlier;
    const snapshot = await first.snapshot!.create(source.instanceId);
    expect((world.rows.get(snapshot.id) as Row).image).toBe(earlier);

    const compute = provider();
    expect((await compute.snapshot!.list()).map((s) => s.id)).toEqual([snapshot.id]);
    expect(await compute.instances.getById(snapshot.id)).toBeNull();
    expect((await compute.instances.list()).map((i) => i.instanceId)).toEqual([source.instanceId]);
    await expect(compute.instances.destroy(snapshot.id)).rejects.toMatchObject({ code: 'invalid_argument' });

    const restored = await provider().instances.create({ snapshotId: snapshot.id } as never);
    await restored.runCommand('true');
    expect(world.run.mock.calls.at(-1)?.[0]).toBe(earlier);

    await provider().snapshot!.delete(snapshot.id);
    expect(world.destroys).toContain(snapshot.id);
    expect(world.rows.has(snapshot.id)).toBe(false);
  });

  it('refuse to delete a live briq that is not a snapshot, even from another image', async () => {
    const compute = provider();
    world.run.mockResolvedValue({ exitCode: 0, timedOut: false });
    const other = await compute.instances.create({ image: 'ubuntu:24.04' } as never);
    const raw = add({ labels: {} });
    for (const id of [other.instanceId, raw.id])
      await expect(compute.snapshot!.delete(id)).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(deletes()).toBe(0);
  });
});
