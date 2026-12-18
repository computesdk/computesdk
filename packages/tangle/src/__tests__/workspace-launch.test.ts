import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { compute } from 'computesdk';
import { expect, it, vi } from 'vitest';
import { tangle, type TangleCreateOptions } from '../index';

const workspace = { name: 'alice' };
const backend = { profile: { harness: 'opencode', workspace } } as const;
const confirmed = { ...workspace, id: '00000000-0000-4000-8000-000000000002' };
const created = { outcome: 'created', idempotencyKeyApplied: true };
const replayed = { outcome: 'idempotent_replay', idempotencyKeyApplied: true };

async function receiver() {
  const requests: Record<string, unknown>[] = [];
  const deletes: string[] = [];
  const reply = {
    id: 'sandbox-test', status: 'running', createdAt: new Date().toISOString(), capabilities: [],
    filesystemIncarnationId: '00000000-0000-4000-8000-000000000001',
    filesystemIncarnationProvenance: 'fresh', filesystemIncarnationReadiness: 'ready',
    connection: { runtimeUrl: 'http://127.0.0.1:1' },
    workspace: undefined as unknown, createReceipt: undefined as unknown,
  };
  const server = createServer(async (req, res) => {
    const route = new URL(req.url!, 'http://localhost').pathname;
    const send = (status: number, data: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (req.method === 'POST' && route === '/v1/sandboxes') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      return send(201, reply);
    }
    if (req.method === 'DELETE' && route === '/v1/sandboxes/sandbox-test') {
      deletes.push(route);
      return send(200, { id: reply.id, success: true, outcome: 'destroyed', removal: 'complete' });
    }
    if (req.method === 'GET' && route === '/v1/sandboxes/sandbox-test') return send(200, reply);
    send(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>(done => server.close(() => done()));
  };
  return { provider: tangle({ baseUrl, apiKey: 'test-only' }), requests, reply, deletes, close };
}

it('keeps the default and selects a durable workspace directly or through an inline profile', async () => {
  const { provider, requests, reply, close } = await receiver();
  try {
    await provider.instances.create({ image: 'node:22' });
    expect(requests[0]).toEqual({ name: expect.any(String), environment: 'node:22', idempotencyKey: expect.any(String) });
    reply.workspace = confirmed;
    reply.createReceipt = { ...created, ownerContext: 'isolated' };
    const direct: TangleCreateOptions = { workspace, cwd: './checkout', agent: false };
    await provider.instances.create(direct);
    await provider.sandbox.create({ backend, cwd: 'checkout', ownerContext: 'isolated' });
    await provider.instances.create({ workspace, backend, snapshotId: 'source:capture' });
    expect(requests).toHaveLength(4);
    expect(requests[1]).toMatchObject({ workspace, cwd: 'checkout', agent: false });
    expect(requests[1]).not.toHaveProperty('backend');
    expect(requests[2]).toMatchObject({ workspace, backend, cwd: 'checkout', ownerContext: 'isolated' });
    expect(requests[3]).toMatchObject({ workspace, backend, fromSandboxId: 'source', fromSnapshot: 'capture' });
  } finally { await close(); }
});

it('pauses by stopping the native sandbox and resumes the same sandbox', async () => {
  const { provider, close } = await receiver();
  try {
    const sandbox = await provider.sandbox.create();
    const native = sandbox.getInstance();
    const stop = vi.spyOn(native, 'stop').mockResolvedValue();
    const resume = vi.spyOn(native, 'resume').mockResolvedValue();
    expect(provider.sandbox.pause).toEqual({ memory: false });
    await sandbox.pause!();
    await sandbox.resume!();
    expect(stop).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
  } finally { await close(); }
});

it('refuses conflicts, invalid paths and non-durable launches before sending a request', async () => {
  const { provider, requests, close } = await receiver();
  try {
    await expect(provider.instances.create({ workspace: { name: 'bob' }, backend })).rejects.toThrow(/same workspace/);
    await expect(provider.instances.create({ workspace: { name: '../bob' } })).rejects.toThrow();
    await expect(provider.instances.create({ workspace, cwd: '../bob' })).rejects.toThrow();
    await expect(provider.instances.create({ workspace, ephemeral: true })).rejects.toThrow(/durable/);
    await expect(provider.instances.create({ backend, bare: true })).rejects.toThrow(/durable/);
    // @ts-expect-error JavaScript callers must also receive a local error.
    await expect(provider.instances.create({ ownerContext: 'unknown' })).rejects.toThrow(/ownerContext/);
    expect(requests).toHaveLength(0);
  } finally { await close(); }
});

it('does not retry an unconfirmed workspace and only cleans up proven allocations', async () => {
  const { provider, requests, reply, deletes, close } = await receiver();
  try {
    for (const [selection, receipt, callerKey, owned] of [
      [undefined, created, false, true],
      [{ ...confirmed, name: 'bob' }, created, true, true],
      [{ ...confirmed, name: 'bob' }, replayed, false, false],
      [undefined, replayed, true, false],
      [{ name: 'alice' }, undefined, false, false],
      [undefined, { outcome: 'created' }, true, false],
    ] as const) {
      reply.workspace = selection;
      reply.createReceipt = receipt;
      const idempotencyKey = callerKey ? 'caller-' + requests.length : undefined;
      const sent = requests.length;
      const cleaned = deletes.length;
      await expect(provider.instances.create({ workspace, idempotencyKey })).rejects.toMatchObject({
        status: 502, retryable: false, resourceId: reply.id, idempotencyKey: idempotencyKey ?? expect.any(String),
      });
      expect(requests.length - sent).toBe(1);
      expect(deletes.length - cleaned).toBe(owned ? 1 : 0);
    }
  } finally { await close(); }
});

it('does not delete a replay on a later startup failure even with a provider-generated key', async () => {
  const { provider, requests, reply, deletes, close } = await receiver();
  try {
    reply.workspace = confirmed;
    reply.status = 'stopped';
    reply.createReceipt = replayed;
    await expect(provider.instances.create({ workspace })).rejects.toThrow(/stopped/);
    expect(deletes).toHaveLength(0);
    reply.createReceipt = created;
    await expect(provider.instances.create({ workspace })).rejects.toThrow(/stopped/);
    expect(deletes).toHaveLength(1);
    expect(requests).toHaveLength(2);
    reply.createReceipt = undefined;
    await expect(provider.instances.create({})).rejects.toThrow(/stopped/);
    expect(deletes).toHaveLength(2);
    await expect(provider.instances.create({ idempotencyKey: 'caller-owned' })).rejects.toThrow(/stopped/);
    expect(deletes).toHaveLength(2);
  } finally { await close(); }
});

it('requires isolated owner context when requested even without a named workspace', async () => {
  const { provider, requests, reply, deletes, close } = await receiver();
  try {
    const options = { ownerContext: 'isolated' } as const;
    reply.createReceipt = { ...replayed, ownerContext: 'inherit' };
    await expect(provider.instances.create(options)).rejects.toMatchObject({ code: 'SANDBOX_ISOLATION_UNVERIFIED' });
    expect(deletes).toHaveLength(0);
    reply.createReceipt = { ...created, ownerContext: 'isolated' };
    await provider.instances.create(options);
    expect(requests.map(r => r.ownerContext)).toEqual(['isolated', 'isolated']);
    expect(requests[1]).not.toHaveProperty('workspace');
  } finally { await close(); }
});

it('forwards a plain profile and cwd independently of selection', async () => {
  const { provider, requests, close } = await receiver();
  try {
    const profile = { harness: 'opencode' } as const;
    await provider.instances.create({ backend: { profile } });
    await provider.instances.create({ cwd: './checkout' });
    expect(requests[0]).toMatchObject({ backend: { profile } });
    expect(requests[1]).toMatchObject({ cwd: 'checkout' });
    for (const request of requests) expect(request).not.toHaveProperty('workspace');
  } finally { await close(); }
});

it('keeps workspace failures out of the multi-provider fallback path', async () => {
  const { provider, requests, close } = await receiver();
  try {
    const other = { ...provider, name: 'second' };
    const routed = compute({ providers: [provider, other], fallbackOnError: true });
    await expect(routed.instances.create({ workspace })).rejects.toMatchObject({ status: 502, fallback: false });
    expect(requests).toHaveLength(1);
    await expect(routed.instances.create({ workspace: { name: 'bob' }, backend })).rejects.toMatchObject({ fallback: false });
    expect(requests).toHaveLength(1);
  } finally { await close(); }
});

it('keeps replays out of the factory cancellation and egress cleanup paths', async () => {
  const { provider, requests, reply, deletes, close } = await receiver();
  try {
    reply.workspace = confirmed;
    reply.createReceipt = replayed;
    const options = { workspace, idempotencyKey: 'owned-by-previous-call' };
    const egress = { injectorUrl: 'invalid', credentialedHosts: ['example.invalid'] };
    await expect(provider.instances.create({ ...options, egress })).rejects.toMatchObject({ resourceId: reply.id });
    await expect(provider.instances.create({ ...options, signal: new AbortController().signal })).rejects.toMatchObject({ resourceId: reply.id });
    await provider.instances.create(options);
    expect(deletes).toHaveLength(0);
    reply.createReceipt = created;
    await expect(provider.instances.create({ workspace, egress })).rejects.toThrow(/egress/);
    expect(deletes).toHaveLength(1);
    expect(requests).toHaveLength(4);
  } finally { await close(); }
});
