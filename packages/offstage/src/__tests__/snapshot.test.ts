import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offstage } from '../index';
import { offstageMetadata } from '../metadata';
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
  afterEach(async () => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); await api.close(); });

  it('captures a live source by id, reads its metadata, lists and deletes it', async () => {
    const snapshots = provider().snapshot!;
    expect(snapshots.capabilities).toEqual({
      scope: 'volume', path: '.', source: 'kept', destroysSource: false,
      memory: false, fork: true, readiness: 'eventual',
    });
    expect(offstageMetadata().snapshot.capabilities).toEqual(snapshots.capabilities);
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
    api.reply(json(201, { id: SOURCE }), failure(409, 'sandbox-not-ready', 'pending'),
      json(200, { state: 'pending' }), json(201, SNAP),
      json(200, { snapshots: [SNAP] }));
    await compute.snapshot!.create(source.instanceId);
    await compute.snapshot!.list({ instanceId: source.instanceId });
    expect(routes()).toEqual([
      'POST /v1/sandboxes', 'POST /v1/sandboxes/sbx_source/snapshots',
      'GET /v1/sandboxes/sbx_source', 'POST /v1/sandboxes/sbx_source/snapshots',
      'GET /v1/snapshots?sourceSandboxId=sbx_source',
    ]);
    expect(api.requests[1].headers['idempotency-key']).toBe(api.requests[3].headers['idempotency-key']);
  });

  it('waits 250 ms before retrying capture when the source already reports ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timers = vi.fn(globalThis.setTimeout);
    vi.stubGlobal('setTimeout', timers);
    api.reply(failure(409, 'sandbox-not-ready', 'pending'), json(200, { state: 'ready' }), json(201, SNAP));
    const capture = provider().snapshot!.create(SOURCE);
    await until(() => api.requests.length > 2 || timers.mock.calls.some(([, ms]) => ms === 250));
    await vi.advanceTimersByTimeAsync(249);
    expect(api.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await capture).id).toBe(SNAP.id);
    expect(api.requests).toHaveLength(3);
    expect(api.requests[2].headers['idempotency-key']).toBe(api.requests[0].headers['idempotency-key']);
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
      json(200, { ...SNAP, state: 'capturing' }));
    await expect(snapshots.create(SOURCE)).rejects.toMatchObject({ code: 'snapshot-name-busy' });
    await expect(snapshots.waitUntilReady!(SNAP.id)).rejects.toThrow(/bad capture/);
    await expect(snapshots.waitUntilReady!(SNAP.id, { timeoutMs: 50 })).rejects.toThrow(/not ready/);
    await expect(snapshots.create(SOURCE, { metadata: { x: 'unsupported' } })).rejects.toThrow(/metadata/);
    expect(api.requests).toHaveLength(3);
  });

  it('stops capture when the pending source has closed', async () => {
    api.reply(failure(409, 'sandbox-not-ready', 'closed'), json(200, { state: 'closed' }));
    await expect(provider().snapshot!.create(SOURCE)).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(routes()).toEqual(['POST /v1/sandboxes/sbx_source/snapshots', 'GET /v1/sandboxes/sbx_source']);
  });

  it('deletes only the accepted capture on metadata failure and preserves both errors if cleanup fails', async () => {
    const snapshots = provider().snapshot!;
    for (const cleanupFails of [false, true]) {
      api.reply(json(202, { snapshotId: SNAP.id }), failure(503, 'metadata-failed', 'busy'),
        cleanupFails ? failure(500, 'cleanup-failed', 'busy') : { status: 204 });
      await expect(snapshots.create(SOURCE, { name: 'build' })).rejects.toMatchObject({
        snapshotId: SNAP.id, status: 503, code: 'metadata-failed',
        ...(cleanupFails ? { cleanupError: { code: 'cleanup-failed' } } : {}),
      });
      expect(routes().slice(-3)).toEqual([
        'POST /v1/sandboxes/sbx_source/snapshots', 'GET /v1/snapshots/snp_one', 'DELETE /v1/snapshots/snp_one',
      ]);
    }
  });

  it('never deletes a different ID returned by an invalid metadata response', async () => {
    api.reply(json(202, { snapshotId: SNAP.id }), json(200, { ...SNAP, id: 'snp_unrelated' }), { status: 204 });
    await expect(provider().snapshot!.create(SOURCE)).rejects.toThrow(/invalid snapshot metadata/);
    expect(routes().slice(-1)).toEqual(['DELETE /v1/snapshots/snp_one']);
  });

  it('waits through a temporary loss of the source cache', async () => {
    const snapshots = provider().snapshot!;
    const unavailable = json(200, { ...SNAP, state: 'unavailable' });
    api.reply(json(202, { snapshotId: SNAP.id }), unavailable, unavailable, json(200, SNAP));
    const accepted = await snapshots.create(SOURCE);
    await snapshots.waitUntilReady!(accepted.id);
    expect(api.requests).toHaveLength(4);
  });

  it.each([
    ['snapshot-too-large', 413], ['snapshot-disk-space', 503], ['snapshot-bytes-limit', 429],
  ] as const)('preserves %s status for asynchronous captures', async (code, status) => {
    const snapshots = provider().snapshot!;
    const failed = json(200, { ...SNAP, state: 'failed', errorCode: code, error: 'failed' });
    api.reply(json(202, { snapshotId: SNAP.id }), failed, { status: 204 }, failed);
    await expect(snapshots.create(SOURCE)).rejects.toMatchObject({ code, status, snapshotId: SNAP.id });
    await expect(snapshots.waitUntilReady!(SNAP.id)).rejects.toMatchObject({ code, status });
  });

  it('enforces the readiness deadline during a retry delay and a stalled GET', async () => {
    api.reply(failure(429, 'rate-limit', 'busy', {}, { 'retry-after': '1' }), () => {});
    for (let i = 1; i <= 2; i++) {
      const start = Date.now();
      await expect(provider().snapshot!.waitUntilReady!(SNAP.id, { timeoutMs: 100 })).rejects.toThrow(/not ready/);
      expect(Date.now() - start).toBeLessThan(900);
      expect(api.requests).toHaveLength(i);
    }
  });

  it('does not allocate a clone after cancellation during a rate-limit wait', async () => {
    api.reply(failure(429, 'rate-limit', 'busy', {}, { 'retry-after': '1' }), json(201, RESTORED));
    const controller = new AbortController();
    const create = provider().instances.create({ snapshotId: SNAP.id, signal: controller.signal });
    await until(() => api.requests.length === 1);
    await sleep(50);
    controller.abort();
    await expect(create).rejects.toMatchObject({ name: 'AbortError' });
    await sleep(1100);
    expect(routes()).toEqual(['POST /v1/sandboxes']);
  });

  it('reclaims an accepted restore when cancellation races its POST response', async () => {
    const controller = new AbortController();
    api.reply((_seen, stream) => {
      controller.abort();
      stream.respond({ ':status': 201 });
      stream.end(JSON.stringify(RESTORED));
    }, { status: 204 });
    await expect(provider().instances.create({ snapshotId: SNAP.id, signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    await until(() => api.requests.length === 2);
    expect(routes()).toEqual(['POST /v1/sandboxes', 'DELETE /v1/sandboxes/sbx_restored']);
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

  it('keeps a healthy restore through a restarting gateway', async () => {
    api.reply(json(201, { ...RESTORED, state: 'pending' }), { status: 503, text: 'restarting' }, json(200, RESTORED));
    const clone = await provider().instances.create({ snapshotId: SNAP.id });
    expect(clone.instanceId).toBe(RESTORED.id);
    expect(routes()).toEqual(['POST /v1/sandboxes', 'GET /v1/sandboxes/sbx_restored', 'GET /v1/sandboxes/sbx_restored']);
  });

  it('retries a restore with one key while the gateway and local snapshot cache recover', async () => {
    api.reply({ status: 502 }, failure(409, 'snapshot-not-ready', 'unavailable'), json(201, RESTORED));
    const clone = await provider().instances.create({ snapshotId: SNAP.id });
    expect(clone.instanceId).toBe(RESTORED.id);
    expect(routes()).toEqual(Array(3).fill('POST /v1/sandboxes'));
    expect(api.requests[0].headers['idempotency-key']).toBeTruthy();
    expect(new Set(api.requests.map(r => r.headers['idempotency-key'])).size).toBe(1);
    expect(new Set(api.requests.map(r => r.body)).size).toBe(1);
  });

  it('does not retry coded gateway errors, unrelated conflicts or fresh creates with a snapshot error', async () => {
    const compute = provider();
    api.reply(failure(503, 'http-error', 'coded'), failure(409, 'name-taken', 'conflict'),
      failure(409, 'snapshot-not-ready', 'unexpected'));
    await expect(compute.instances.create({ snapshotId: SNAP.id })).rejects.toMatchObject({ detail: 'coded' });
    await expect(compute.instances.create({ snapshotId: SNAP.id })).rejects.toMatchObject({ code: 'name-taken' });
    await expect(compute.instances.create()).rejects.toMatchObject({ code: 'snapshot-not-ready' });
    expect(api.requests).toHaveLength(3);
  });

  it('keeps an accepted capture through a gateway timeout on its metadata read', async () => {
    api.reply(json(202, { snapshotId: SNAP.id }), { status: 504 }, json(200, SNAP));
    expect((await provider().snapshot!.create(SOURCE)).id).toBe(SNAP.id);
    expect(routes().slice(1)).toEqual(Array(2).fill('GET /v1/snapshots/snp_one'));
  });

  it('retries a temporary gateway error during cleanup and preserves the original error', async () => {
    api.reply(json(201, { ...RESTORED, state: 'pending' }), failure(503, 'restore-failed', 'failed'),
      { status: 503 }, { status: 204 });
    await expect(provider().instances.create({ snapshotId: SNAP.id })).rejects.toMatchObject({ code: 'restore-failed' });
    expect(routes().slice(2)).toEqual(Array(2).fill('DELETE /v1/sandboxes/sbx_restored'));
  });

  it('limits restart retries and surfaces the last error', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    api.reply({ status: 502 }, { status: 504 });
    const create = provider().instances.create({ snapshotId: SNAP.id });
    await until(() => api.requests.length === 1 && vi.getTimerCount() > 0);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(create).rejects.toMatchObject({ status: 504 });
    expect(api.requests).toHaveLength(2);
  });

  it('reports the pending source error when the slot wait expires', async () => {
    const slot = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(slot.signal);
    api.reply(failure(409, 'sandbox-not-ready', 'pending'), json(200, { state: 'pending' }));
    const capture = provider().snapshot!.create(SOURCE);
    await until(() => api.requests.length === 2);
    await sleep(20);
    slot.abort(new DOMException('expired', 'TimeoutError'));
    await expect(capture).rejects.toMatchObject({ status: 409, code: 'sandbox-not-ready', detail: 'pending' });
  });

  it('checks fast restores after 50 ms and accepts the advertised root as cwd', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.reply(json(201, { ...RESTORED, state: 'pending' }), json(200, RESTORED),
      json(200, { commandId: 'cmd_1', state: 'finished', exitCode: 0 }));
    const creating = provider().sandbox.create({ snapshotId: SNAP.id });
    await until(() => api.requests.length === 1 && vi.getTimerCount() > 0);
    await vi.advanceTimersByTimeAsync(50);
    const clone = await creating;
    await clone.runCommand('pwd', { cwd: '.' });
    expect(JSON.parse(api.requests[2].body)).toEqual({ cmd: 'pwd' });
  });

  it('waits for cleanup when a restore outlives its deadline during the create POST', async () => {
    let deleted = false;
    api.reply({ status: 201, json: RESTORED, delayMs: 120 }, (_request, stream) => {
      deleted = true;
      stream.respond({ ':status': 204 });
      stream.end();
    });
    await expect(provider().sandbox.create({ snapshotId: SNAP.id, restoreTimeoutMs: 50 }))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(deleted).toBe(true);
    expect(routes()).toEqual(['POST /v1/sandboxes', 'DELETE /v1/sandboxes/sbx_restored']);
    expect(JSON.parse(api.requests[0].body)).toEqual({ snapshotId: SNAP.id });
  });

  it('rejects invalid restore deadlines before creating a sandbox', async () => {
    await expect(provider(true).instances.create({ restoreTimeoutMs: 50 })).rejects.toThrow(/restoreTimeoutMs/);
    await expect(provider().instances.create({ snapshotId: SNAP.id, restoreTimeoutMs: 0 })).rejects.toThrow(/restoreTimeoutMs/);
    expect(api.requests).toHaveLength(0);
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
      code: 'server-error', sandboxId: RESTORED.id, cleanupError: { code: 'cleanup-failed' },
    });
    expect(routes()).toEqual([
      'POST /v1/sandboxes', 'POST /v1/sandboxes', 'GET /v1/sandboxes/sbx_restored', 'DELETE /v1/sandboxes/sbx_restored',
    ]);
  });
});
