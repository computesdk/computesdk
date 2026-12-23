import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { offstage } from '../index';
import { failure, json, startApi, until, type FakeApi } from './fake-api';

const SOURCE = 'sbx_source';
const SNAP = {
  id: 'snp_one', sourceSandboxId: SOURCE, state: 'local', name: 'build',
  session: 'gui', createdAt: 1793000000000, expiresAt: 1795592000000, bytes: 123,
};
const RESTORED = { id: 'sbx_restored', session: 'gui', state: 'ready', snapshotId: SNAP.id };

describe('Offstage snapshots (local API)', () => {
  let api: FakeApi;
  const provider = (lazyCreate = false) => offstage({ apiKey: 'sk_offstage_test', baseUrl: api.url, lazyCreate });
  const routes = () => api.requests.map(({ method, path }) => `${method} ${path}`);

  beforeEach(async () => { api = await startApi(); });
  afterEach(async () => { await api.close(); });

  it('captures a live source by id, reads its metadata, lists and deletes it', async () => {
    const snapshots = provider().snapshot!;
    expect(snapshots.capabilities).toEqual({
      scope: 'volume', path: '.', source: 'kept', destroysSource: false,
      memory: false, fork: true, readiness: 'eventual',
    });
    api.reply(json(201, SNAP), json(200, SNAP), json(200, { snapshots: [SNAP, { ...SNAP, id: 'snp_two' }] }), { status: 204 });
    const result = await snapshots.create(SOURCE, { name: 'build', scope: 'full' });
    expect(result).toMatchObject({
      id: SNAP.id, provider: 'offstage', createdAt: new Date(SNAP.createdAt),
      metadata: { name: 'build', state: 'local', sourceSandboxId: SOURCE, bytes: 123 },
    });
    await snapshots.waitUntilReady!(result.id);
    expect(await snapshots.list({ instanceId: SOURCE, limit: 1 })).toEqual([result]);
    await snapshots.delete(result.id);
    expect(routes()).toEqual([
      'POST /v1/sandboxes/sbx_source/snapshots', 'GET /v1/snapshots/snp_one',
      'GET /v1/snapshots?sourceSandboxId=sbx_source', 'DELETE /v1/snapshots/snp_one',
    ]);
    expect(JSON.parse(api.requests[0].body)).toEqual({ name: 'build' });
    expect(api.requests[0].headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('resolves a lazy source and reuses its capture key while waiting for a slot', async () => {
    const compute = provider(true);
    const source = await compute.instances.create();
    expect(await compute.snapshot!.list({ instanceId: source.instanceId })).toEqual([]);
    expect(api.requests).toHaveLength(0);
    api.reply(json(201, { id: SOURCE }), failure(409, 'sandbox-not-ready', 'pending'), json(201, SNAP),
      json(200, { snapshots: [SNAP] }));
    await compute.snapshot!.create(source.instanceId);
    await compute.snapshot!.list({ instanceId: source.instanceId });
    expect(routes()).toEqual([
      'POST /v1/sandboxes', 'POST /v1/sandboxes/sbx_source/snapshots', 'POST /v1/sandboxes/sbx_source/snapshots',
      'GET /v1/snapshots?sourceSandboxId=sbx_source',
    ]);
    expect(api.requests[1].headers['idempotency-key']).toBe(api.requests[2].headers['idempotency-key']);
  });

  it('follows asynchronous capture until a usable copy exists', async () => {
    const snapshots = provider().snapshot!;
    const pending = { ...SNAP, state: 'capturing' };
    api.reply(json(202, { snapshotId: SNAP.id }), json(200, pending), json(200, pending), json(200, { ...SNAP, state: 'durable' }));
    const result = await snapshots.create(SOURCE);
    expect(result.metadata?.state).toBe('capturing');
    await snapshots.waitUntilReady!(result.id);
    expect(routes().slice(1)).toEqual(Array(3).fill('GET /v1/snapshots/snp_one'));
  });

  it('reports capture errors, terminal states and timeouts without restoring', async () => {
    const snapshots = provider().snapshot!;
    api.reply(failure(409, 'snapshot-name-busy', 'busy'), json(200, { ...SNAP, state: 'failed', error: 'bad capture' }),
      json(200, { ...SNAP, state: 'unavailable' }), json(200, { ...SNAP, state: 'capturing' }));
    await expect(snapshots.create(SOURCE)).rejects.toMatchObject({ code: 'snapshot-name-busy' });
    await expect(snapshots.waitUntilReady!(SNAP.id)).rejects.toThrow(/bad capture/);
    await expect(snapshots.waitUntilReady!(SNAP.id)).rejects.toMatchObject({ code: 'snapshot-unavailable' });
    await expect(snapshots.waitUntilReady!(SNAP.id, { timeoutMs: 50 })).rejects.toThrow(/not ready/);
    await expect(snapshots.create(SOURCE, { metadata: { x: 'unsupported' } })).rejects.toThrow(/metadata/);
    expect(api.requests).toHaveLength(4);
  });

  it('waits for restore readiness, inherits the saved session and reads from the relocated workspace', async () => {
    const compute = provider(true);
    api.reply(json(201, { ...RESTORED, state: 'pending' }), json(200, RESTORED), { status: 200, text: 'original' });
    const clone = await compute.sandbox.create({ snapshotId: SNAP.id, timeout: 60000, name: 'clone' });
    expect(clone.getInstance()).toMatchObject(RESTORED);
    expect(await clone.filesystem.readFile('./files/marker.txt')).toBe('original');
    expect(JSON.parse(api.requests[0].body)).toEqual({ snapshotId: SNAP.id, timeoutMs: 60000, name: 'clone' });
    expect(routes()).toEqual([
      'POST /v1/sandboxes', 'GET /v1/sandboxes/sbx_restored', 'GET /v1/sandboxes/sbx_restored/files?path=.%2Ffiles%2Fmarker.txt',
    ]);
  });

  it('fans out to distinct instances and independently verifies their files', async () => {
    const compute = provider();
    api.reply(json(201, { ...RESTORED, id: 'sbx_a' }), json(201, { ...RESTORED, id: 'sbx_b' }),
      { status: 200, text: 'saved' }, { status: 200, text: 'saved' });
    const clones = await Promise.all([1, 2].map(() => compute.instances.create({ session: 'gui', snapshotId: SNAP.id })));
    expect(new Set(clones.map(s => s.instanceId))).toEqual(new Set(['sbx_a', 'sbx_b']));
    expect(await Promise.all(clones.map(s => s.filesystem.readFile('marker.txt')))).toEqual(['saved', 'saved']);
    expect(new Set(api.requests.slice(0, 2).map(r => r.headers['idempotency-key'])).size).toBe(2);
    for (const r of api.requests.slice(0, 2)) expect(JSON.parse(r.body)).toEqual({ session: 'gui', snapshotId: SNAP.id });
  });

  it('never posts a cancelled restore and cleans up one aborted while polling', async () => {
    const compute = provider();
    const cancelled = AbortSignal.abort();
    await expect(compute.instances.create({ snapshotId: SNAP.id, signal: cancelled })).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.requests).toHaveLength(0);

    const controller = new AbortController();
    api.reply(json(201, { ...RESTORED, state: 'pending' }), (_seen, stream) => {
      controller.abort();
      stream.respond({ ':status': 200 });
      stream.end(JSON.stringify(RESTORED));
    }, { status: 204 });
    await expect(compute.instances.create({ snapshotId: SNAP.id, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => api.requests.length === 3);
    expect(routes()).toEqual([
      'POST /v1/sandboxes', 'GET /v1/sandboxes/sbx_restored', 'DELETE /v1/sandboxes/sbx_restored',
    ]);
  });

  it('rejects a failed restore and cleans up a pending one if polling fails', async () => {
    const compute = provider();
    api.reply(json(201, { ...RESTORED, state: 'closed', closeReason: 'restore-failed' }),
      json(201, { ...RESTORED, state: 'pending' }), failure(500, 'server-error', 'failed'), failure(503, 'cleanup-failed', 'unable to delete'));
    await expect(compute.instances.create({ snapshotId: SNAP.id })).rejects.toThrow(/restore-failed/);
    await expect(compute.instances.create({ snapshotId: SNAP.id })).rejects.toMatchObject({
      code: 'server-error', cleanupError: { code: 'cleanup-failed' },
    });
    expect(routes()).toEqual([
      'POST /v1/sandboxes', 'POST /v1/sandboxes', 'GET /v1/sandboxes/sbx_restored', 'DELETE /v1/sandboxes/sbx_restored',
    ]);
  });
});
