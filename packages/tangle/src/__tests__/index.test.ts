import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { expect, it } from 'vitest';
import { tangle } from '../index';

runProviderTestSuite({
  name: 'tangle',
  provider: tangle({}),
  supportsFilesystem: true,
  // Live output and interactive processes are not qualified for this package yet.
  supportsStreaming: false,
  supportsProcesses: false,
  skipIntegration: !process.env.TANGLE_API_KEY,
});

it('sends explicit agent and runtime choices on create and preserves the server defaults', async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/sandboxes') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Test receiver recorded the create request.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const defaults = tangle({ apiKey: 'test-only', baseUrl });
    const commands = tangle({ apiKey: 'test-only', baseUrl, agent: false, runtimeBackend: 'docker' });
    const refusal = { status: 400, code: 'VALIDATION_ERROR' };
    await expect(defaults.instances.create({})).rejects.toMatchObject(refusal);
    await expect(defaults.instances.create({ agent: false, runtimeBackend: 'docker' })).rejects.toMatchObject(refusal);
    await expect(commands.instances.create({})).rejects.toMatchObject(refusal);
    await expect(commands.instances.create({ agent: true, runtimeBackend: 'firecracker' })).rejects.toMatchObject(refusal);
    await expect(defaults.instances.create({ agent: 'false' })).rejects.toThrow(/agent must be a boolean/);
    await expect(commands.instances.create({ runtimeBackend: 'unrecognized' })).rejects.toThrow(/runtimeBackend/);
    await expect(commands.instances.create({ runtime: 'node' })).rejects.toThrow(/does not map runtime names/);
    expect(requests).toHaveLength(4);
    expect(requests[0]).not.toHaveProperty('agent');
    expect(requests[0]).not.toHaveProperty('runtime');
    expect(requests.slice(1).map(request => request.agent)).toEqual([false, false, true]);
    expect(requests.slice(1).map(request => request.runtime)).toEqual(['docker', 'docker', 'firecracker']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('asks for a root sandbox only when user is root, and refuses any other user before the create', async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/sandboxes') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Test receiver recorded the create request.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const defaults = tangle({ apiKey: 'test-only', baseUrl });
    const root = tangle({ apiKey: 'test-only', baseUrl, user: 'root' });
    const refusal = { status: 400, code: 'VALIDATION_ERROR' };
    await expect(defaults.instances.create({})).rejects.toMatchObject(refusal);
    await expect(defaults.instances.create({ user: 'root' })).rejects.toMatchObject(refusal);
    await expect(root.instances.create({})).rejects.toMatchObject(refusal);
    await expect(defaults.instances.create({ user: 'postgres' })).rejects.toThrow(/user must be 'root'/);
    await expect(root.instances.create({ user: '' })).rejects.toThrow(/user must be 'root'/);
    expect(requests).toHaveLength(3);
    expect(requests[0]).not.toHaveProperty('privilege');
    expect(requests.slice(1).map(request => request.privilege)).toEqual(['rootless', 'rootless']);
    for (const request of requests) expect(request).not.toHaveProperty('user');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('sends a timeout as both the lifetime and the idle window, so an idle box lives to its timeout', async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/sandboxes') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Test receiver recorded the create request.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const refusal = { status: 400, code: 'VALIDATION_ERROR' };
    const provider = tangle({ apiKey: 'test-only', baseUrl });
    const configured = tangle({ apiKey: 'test-only', baseUrl, timeout: 600_000 });
    await expect(provider.instances.create({ timeout: 86_400_000 })).rejects.toMatchObject(refusal);
    await expect(provider.instances.create({ timeout: 1_500 })).rejects.toMatchObject(refusal);
    await expect(configured.instances.create({})).rejects.toMatchObject(refusal);
    await expect(provider.instances.create({})).rejects.toMatchObject(refusal);
    expect(requests).toHaveLength(4);
    expect(requests.slice(0, 3).map(request => [request.maxLifetimeSeconds, request.idleTimeoutSeconds])).toEqual([
      [86_400, 86_400],
      [2, 2],
      [600, 600],
    ]);
    // With no timeout the platform keeps its own lifetime and idle defaults.
    expect(requests[3]).not.toHaveProperty('maxLifetimeSeconds');
    expect(requests[3]).not.toHaveProperty('idleTimeoutSeconds');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('creates, reads, lists and deletes volumes, and waits out a volume its last sandbox still holds', async () => {
  const requests: string[] = [];
  const bodies: unknown[] = [];
  const row = { id: 'vol_0123456789abcdef01234567', name: 'bench', sizeBytes: 10 * 1024 ** 3, storedBytes: 0, attachedSandboxId: null, createdAt: '2026-12-16T00:00:00.000Z' };
  let deletes = 0;
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (chunks.length) bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST' && req.url === '/v1/volumes') return json(201, { volume: row });
    if (req.method === 'GET' && req.url === `/v1/volumes/${row.id}`) return json(200, { volume: row });
    if (req.method === 'GET' && req.url === '/v1/volumes/missing') return json(404, { code: 'VOLUME_NOT_FOUND' });
    if (req.method === 'GET' && req.url === '/v1/volumes') return json(200, { volumes: [row] });
    // The first delete finds the volume still attached while its sandbox's delete saves the bytes.
    if (req.method === 'DELETE' && req.url === `/v1/volumes/${row.id}`) {
      deletes += 1;
      return deletes === 1 ? json(409, { code: 'VOLUME_ATTACHED' }) : json(200, { success: true });
    }
    json(404, { code: 'NOT_FOUND' });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const volume = tangle({ apiKey: 'test-only', baseUrl }).volume;
    if (!volume) throw new Error('the tangle provider declares volume methods');
    const created = await volume.create({ name: 'bench' });
    expect(created).toMatchObject({ ...row, createdAt: new Date(row.createdAt) });
    await volume.create({ name: 'sized', sizeBytes: 1024 ** 3 });
    expect(bodies).toEqual([{ name: 'bench' }, { name: 'sized', sizeBytes: 1024 ** 3 }]);
    expect((await volume.get(row.id))?.id).toBe(row.id);
    expect(await volume.get('missing')).toBeNull();
    expect((await volume.list()).map(v => v.id)).toEqual([row.id]);
    await volume.delete(row.id);
    expect(deletes).toBe(2);
    await expect(volume.delete('missing')).resolves.toBeUndefined();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it('mounts by id or name, refuses read-only locally and surfaces an active writer without retry', async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/sandboxes') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (requests.length === 2) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'VOLUME_ATTACHED', message: 'The volume is attached to another sandbox.' }));
      return;
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Test receiver recorded the create request.' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const provider = tangle({ apiKey: 'test-only', baseUrl });
    await expect(provider.instances.create({
      volumes: [
        { volume: { id: 'vol_0123456789abcdef01234567', name: 'bench' }, mountPath: '/mnt/bench-volume' },
        { volume: 'cache', mountPath: '/data/cache' },
      ],
    })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(requests).toHaveLength(1);
    expect(requests[0].volumes).toEqual([
      { volumeId: 'vol_0123456789abcdef01234567', mountPath: '/mnt/bench-volume' },
      { volumeId: 'cache', mountPath: '/data/cache' },
    ]);
    await expect(provider.instances.create({
      volumes: [{ volume: 'cache', mountPath: '/data/cache', readOnly: true }],
    })).rejects.toThrow('Tangle volumes mount read-write only.');
    expect(requests).toHaveLength(1);
    await expect(provider.instances.create({
      volumes: [{ volume: 'cache', mountPath: '/data/cache' }],
    })).rejects.toMatchObject({ status: 409, code: 'VOLUME_ATTACHED', volumeHeld: true });
    expect(requests).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
