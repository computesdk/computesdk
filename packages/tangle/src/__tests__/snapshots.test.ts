import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { tangle } from '../index';

it('restores and deletes a workspace through a new client after the source is gone', async () => {
  const sandboxId = 'sandbox-us1-source';
  const snapshotId = 'ab'.repeat(32);
  const createdAt = '2026-11-15T09:30:30.000Z';
  const name = 'build: release/東京';
  const snapshot = { sandboxId, snapshotId, createdAt, tags: [] as string[], remoteSync: 'pending', sandboxExists: true };
  const ready = { status: 'running', filesystemIncarnationReadiness: 'ready', filesystemIncarnationProvenance: 'fresh',
    filesystemIncarnationId: '11111111-1111-4111-8111-111111111111', createdAt, capabilities: [],
    connection: { runtimeUrl: 'http://127.0.0.1:1' } };
  let sourcePresent = true;
  let deleteStatus = 200;
  let complete = true;
  let reads = 0;
  const restores: Record<string, unknown>[] = [];
  const captures: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/v1/sandboxes/' + sandboxId && sourcePresent) {
      res.end(JSON.stringify({ id: sandboxId, ...ready }));
    } else if (req.method === 'POST' && url.pathname === '/v1/sandboxes/' + sandboxId + '/snapshots' && sourcePresent) {
      captures.push(body);
      if (!body.tags.every((tag: string) => /^[A-Za-z0-9._-]{1,128}$/.test(tag))) {
        res.writeHead(400).end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Invalid snapshot tag' }));
        return;
      }
      snapshot.tags = body.tags;
      res.end(JSON.stringify(snapshot));
    } else if (req.method === 'GET' && url.pathname === '/v1/snapshots' && url.searchParams.get('sandboxId') === sandboxId) {
      reads++;
      // Retiring the source can leave a gap in the account listing. Partial results can still prove membership.
      const rows = reads === 1 ? [] : reads === 2 ? [{ ...snapshot, sandboxId: 'other', remoteSync: 'synced' }, snapshot]
        : [{ ...snapshot, sandboxExists: sourcePresent, remoteSync: 'synced' }];
      res.end(JSON.stringify({ snapshots: rows, complete: reads === 3 ? false : complete }));
    } else if (req.method === 'POST' && url.pathname === '/v1/sandboxes') {
      restores.push(body);
      res.end(JSON.stringify({ id: 'restored-' + restores.length, ...ready }));
    } else if (req.method === 'GET' && /^\/v1\/sandboxes\/restored-\d+$/.test(url.pathname)) {
      res.end(JSON.stringify({ id: url.pathname.split('/').pop(), ...ready }));
    } else if (req.method === 'DELETE' && url.pathname === '/v1/sandboxes/' + sandboxId + '/snapshots/' + snapshotId) {
      res.writeHead(deleteStatus).end(JSON.stringify({ outcome: 'deleted' }));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const config = { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, apiKey: 'test-only', agent: false };
    const writer = tangle(config);
    expect(writer.snapshot?.capabilities).toMatchObject({ scope: 'volume', memory: false, path: '/home/agent', destroysSource: false, readiness: 'eventual' });
    const captured = await writer.snapshot!.create(sandboxId, { name, scope: 'full' });
    expect(captures).toHaveLength(1);
    expect(captured.metadata).toMatchObject({ name, remoteSync: 'pending' });
    sourcePresent = false;
    const reader = tangle(config);
    await reader.snapshot!.waitUntilReady!(captured.id, { timeoutMs: 4_000 });
    expect(reads).toBe(3);
    const [listed] = await reader.snapshot!.list({ instanceId: sandboxId });
    expect(listed.id).toBe(captured.id);
    expect(listed.metadata).toMatchObject({ name, remoteSync: 'synced' });
    const children = await Promise.all([0, 1].map(() => reader.instances.create({ snapshotId: listed.id, cpu: 2 })));
    expect(new Set(children.map(child => child.instanceId)).size).toBe(2);
    expect(restores).toHaveLength(2);
    for (const request of restores) expect(request).toMatchObject({ agent: false, fromSnapshot: snapshotId, fromSandboxId: sandboxId, resources: { cpuCores: 2 } });
    await expect(reader.instances.create({ snapshotId: '../outside' })).rejects.toThrow(/snapshot ID/);
    await expect(reader.instances.create({ snapshotId: listed.id, templateId: 'other' })).rejects.toThrow(/one Tangle create source/);
    expect(restores).toHaveLength(2);
    complete = false;
    await expect(reader.snapshot!.list({ instanceId: sandboxId })).rejects.toThrow(/could not list all/);
    await reader.snapshot!.delete(listed.id);
    deleteStatus = 409;
    await expect(reader.snapshot!.delete(listed.id)).rejects.toThrow(/409/);
    deleteStatus = 404;
    await reader.snapshot!.delete(listed.id);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('requires positive remote readiness, bounds stalled reads and surfaces permanent failures', async () => {
  const id = 'source:capture';
  const snapshot = { sandboxId: 'source', snapshotId: 'capture', createdAt: new Date().toISOString(), tags: [] };
  let status = 200;
  let exists = true;
  let state: string | undefined = 'synced';
  let stall = false;
  let unavailable = 0;
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    expect(req.url).toBe('/v1/snapshots?sandboxId=source');
    expect(req.headers.authorization).toBe('Bearer test-only');
    if (unavailable > 0) {
      unavailable--;
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: 'No snapshot service answered; retry the listing' }));
      return;
    }
    if (stall) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      return;
    }
    res.writeHead(status).end(JSON.stringify({ complete: true, snapshots: [{ ...snapshot, sandboxExists: exists, remoteSync: state }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const reader = tangle({ baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, apiKey: 'test-only' });
    const wait = reader.snapshot!.waitUntilReady!;
    await expect(wait('../invalid')).rejects.toThrow(/snapshot ID/);
    await expect(wait(id, { timeoutMs: 0 })).rejects.toThrow(/timeoutMs/);
    expect(calls).toBe(0);
    await wait(id);
    expect(calls).toBe(1);
    unavailable = 4; // Outlast one native GET's retry window.
    await wait(id, { timeoutMs: 12_000 });
    expect(unavailable).toBe(0);
    state = 'failed';
    await expect(wait(id)).rejects.toThrow(/remote sync failed/i);
    state = undefined;
    await expect(wait(id, { timeoutMs: 90 })).rejects.toThrow(/timed out/i);
    exists = false; // Retained rows come from the owner's remote repository.
    await wait(id);
    status = 403;
    await expect(wait(id)).rejects.toThrow(/403/);
    status = 200;
    stall = true;
    await expect(wait(id, { timeoutMs: 120 })).rejects.toThrow(/timed out/i);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}, 15_000);

it('lists all customer captures when only platform backups were excluded, and refuses partial or unknown coverage', async () => {
  const source = 'source';
  const makeRow = (snapshotId: string, countsTowardLimit: boolean) => ({
    sandboxId: source, snapshotId, countsTowardLimit, sandboxExists: false, createdAt: new Date().toISOString(), tags: [],
  });
  const service = makeRow('service-periodic', false);
  const customer = makeRow('customer', true);
  let inventory = [service, customer];
  let extra: Record<string, unknown> = {};
  const queries: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    queries.push(req.url!);
    const all = url.searchParams.get('includePlatform') === 'true';
    const omitted = all ? 0 : inventory.filter(row => !row.countsTowardLimit).length;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      snapshots: all ? inventory : inventory.filter(row => row.countsTowardLimit), complete: omitted === 0,
      retryable: false, olderNotListed: 0, excluded: { platform: { count: omitted, bytes: 69_330 } }, ...extra,
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const reader = tangle({ baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, apiKey: 'test-only' });
    const list = () => reader.snapshot!.list({ instanceId: source });
    expect((await list()).map(row => row.id)).toEqual(['source:customer']);
    inventory = [service];
    expect(await list()).toEqual([]);
    for (extra of [{ complete: undefined }, { complete: true, retryable: true }, { complete: true, olderNotListed: 1 },
      { retryable: true }, { olderNotListed: 1 }, { retryable: undefined },
      { olderNotListed: undefined }, { excluded: undefined }, { excluded: { platform: { count: 0 } } }]) {
      await expect(list()).rejects.toThrow(/could not list all/);
    }
    expect(new Set(queries)).toEqual(new Set(['/v1/snapshots?sandboxId=source']));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it.skipIf(!process.env.TANGLE_API_KEY)('retains captured bytes after source deletion', async () => {
  const writer = tangle({ agent: false });
  const reader = tangle({ agent: false });
  const file = writer.snapshot!.capabilities!.path + '/snapshot-proof.txt';
  const source = await writer.instances.create({ timeout: 900_000 });
  let sourceRemoved = false;
  try {
    await source.filesystem.writeFile(file, 'before capture\n');
    const snapshot = await writer.snapshot!.create(source.instanceId, { name: 'ComputeSDK proof', scope: 'full' });
    try {
      await reader.snapshot!.waitUntilReady!(snapshot.id, { timeoutMs: 120_000 });
      await source.filesystem.writeFile(file, 'after capture\n');
      await source.destroy();
      sourceRemoved = true;
      const restored = await reader.instances.create({ snapshotId: snapshot.id, timeout: 900_000 });
      try {
        expect(await restored.filesystem.readFile(file)).toBe('before capture\n');
      } finally {
        await restored.destroy();
      }
    } finally {
      await reader.snapshot!.delete(snapshot.id);
    }
  } finally {
    if (!sourceRemoved) await source.destroy();
  }
}, 300_000);
