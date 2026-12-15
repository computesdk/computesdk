import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { tangle } from '../index';

it('coordinates overlapping creates per provider and releases the slots after refusal', async () => {
  const pending: ServerResponse[] = [];
  const seen = new Map<string, (string | undefined)[]>();
  const reject = (res: ServerResponse) => res.writeHead(400, { 'content-type': 'application/json' })
    .end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Recorded create' }));
  let collecting = true;
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/sandboxes') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    const key = req.headers.authorization!;
    const slots = seen.get(key) ?? [];
    slots.push(req.headers['x-sandbox-create-client-slot'] as string | undefined);
    seen.set(key, slots);
    if (!collecting) {
      reject(res);
      return;
    }
    pending.push(res);
    if (pending.length === 9) {
      collecting = false;
      pending.forEach(reject);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const first = tangle({ apiKey: 'first', baseUrl });
    const second = tangle({ apiKey: 'second', baseUrl });
    const refusal = { code: 'VALIDATION_ERROR' };
    await Promise.all([
      ...Array.from({ length: 8 }, () => expect(first.instances.create({})).rejects.toMatchObject(refusal)),
      expect(second.instances.create({})).rejects.toMatchObject(refusal),
    ]);
    expect(seen.get('Bearer first')?.sort()).toEqual(['2', '3', '4', '5', '6', '7', '8', undefined]);
    expect(seen.get('Bearer second')).toEqual([undefined]);
    await expect(first.instances.create({})).rejects.toMatchObject(refusal);
    expect(seen.get('Bearer first')?.slice(-1)).toEqual([undefined]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, rejectClose) => server.close(error => error ? rejectClose(error) : resolve()));
  }
});
