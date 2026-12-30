import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeSessions, rawRequest, ResponseTooLargeError } from '../client';

// A local h2c server: /big streams 4 KiB without content-length, /declared announces 4 KiB.
describe('rawRequest response limit', () => {
  let server: http2.Http2Server;
  let origin: string;

  beforeAll(async () => {
    server = http2.createServer();
    server.on('stream', (stream, headers) => {
      const body = Buffer.alloc(4096, 0x61);
      if (headers[':path'] === '/declared') {
        stream.respond({ ':status': 200, 'content-length': String(body.length) });
      } else {
        stream.respond({ ':status': 200 });
      }
      stream.on('error', () => { /* client cancelled */ });
      stream.write(body.subarray(0, 2048));
      stream.end(body.subarray(2048));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    closeSessions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns a body within the limit', async () => {
    const res = await rawRequest(origin, 'GET', '/big', { maxResponseBytes: 8192 });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(4096);
  });

  it('aborts a streamed body over the limit', async () => {
    await expect(rawRequest(origin, 'GET', '/big', { maxResponseBytes: 1024 })).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('aborts on a declared content-length over the limit', async () => {
    await expect(rawRequest(origin, 'GET', '/declared', { maxResponseBytes: 1024 })).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});
