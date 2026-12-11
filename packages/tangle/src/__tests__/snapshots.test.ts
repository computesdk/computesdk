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
  const snapshot = { sandboxId, snapshotId, createdAt, tags: [] as string[] };
  const ready = { status: 'running', filesystemIncarnationReadiness: 'ready', filesystemIncarnationProvenance: 'fresh',
    filesystemIncarnationId: '11111111-1111-4111-8111-111111111111', createdAt, capabilities: [],
    connection: { runtimeUrl: 'http://127.0.0.1:1' } };
  let sourcePresent = true;
  let deleteStatus = 200;
  let complete = true;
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
      res.end(JSON.stringify({ snapshots: [snapshot], complete }));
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
    expect(writer.snapshot?.capabilities).toMatchObject({ scope: 'volume', memory: false, path: '/home/agent', destroysSource: false });
    const captured = await writer.snapshot!.create(sandboxId, { name, scope: 'full' });
    expect(captures).toHaveLength(1);
    expect(captured.metadata?.name).toBe(name);
    sourcePresent = false;
    const reader = tangle(config);
    const [listed] = await reader.snapshot!.list({ instanceId: sandboxId });
    expect(listed.id).toBe(captured.id);
    expect(listed.metadata?.name).toBe(name);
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
