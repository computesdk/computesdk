import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sprites } from '../index';

// Uses real sockets: connection pooling is Node's, so mocks can't show it.
describe.skipIf(typeof WebSocket !== 'function')('S2 connection reuse', () => {
  let server: Server;
  const sockets = new Set<Socket>();
  afterEach(() => { for (const socket of sockets) socket.destroy(); server.close(); });

  it('runs the first command on the connection create() used', async () => {
    const used: [string, Socket][] = [];
    server = createServer((req, res) => {
      used.push(['create', req.socket]);
      req.resume().on('end', () => res.writeHead(201).end(JSON.stringify({ name: 's2', backend: 'sprites_2' })));
    });
    server.on('connection', (socket) => { sockets.add(socket); });
    server.on('upgrade', (req, socket) => {
      used.push(['command', socket as Socket]);
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.write(Buffer.from([0x82, 2, 3, 0])); // binary message: exit status 0
      socket.on('error', () => undefined).on('data', () => socket.end());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const { port } = server.address() as AddressInfo;
    const sandbox = await sprites({ apiKey: 't', baseUrl: `http://127.0.0.1:${port}/v1` }).sandbox.create();
    expect((await sandbox.runCommand('node -v')).exitCode).toBe(0);

    expect(used.map(([what]) => what)).toEqual(['create', 'command']);
    expect(used[1][1]).toBe(used[0][1]);
  });
});
