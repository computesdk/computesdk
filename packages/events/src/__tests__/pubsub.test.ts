import * as net from 'net';
import { describe, expect, it } from 'vitest';
import { EventsPubSubClient } from '../pubsub';
import { EventsPubSubError } from '../errors';

/** A port that was free a moment ago, so connections to it are refused. */
async function refusedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo;
      server.close(() => resolve(address.port));
    });
  });
}

/** Run `run` against a one-shot server that replies `reply` to the first command. */
async function withReplyingServer(
  reply: string,
  run: (client: EventsPubSubClient) => Promise<void>
): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('data', () => socket.write(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const client = new EventsPubSubClient({
    host: '127.0.0.1',
    port,
    accessToken: 'test-token',
    sandboxId: 'sb_1',
    autoReconnect: false,
  });
  try {
    await run(client);
  } finally {
    await client.disconnect();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('EventsPubSubClient error handling', () => {
  it('rejects connect() on a refused port instead of crashing without an error listener', async () => {
    const client = new EventsPubSubClient({
      host: '127.0.0.1',
      port: await refusedPort(),
      accessToken: 'test-token',
      sandboxId: 'sb_1',
      autoReconnect: false,
    });

    await expect(client.connect()).rejects.toThrow(EventsPubSubError);
    expect(client.getState()).toBe('error');
  });

  it('still notifies error listeners on a refused connection', async () => {
    const client = new EventsPubSubClient({
      host: '127.0.0.1',
      port: await refusedPort(),
      accessToken: 'test-token',
      sandboxId: 'sb_1',
      autoReconnect: false,
    });
    const seen: Error[] = [];
    client.on('error', (error) => seen.push(error));

    await expect(client.connect()).rejects.toThrow(EventsPubSubError);
    expect(seen).toHaveLength(1);
  });

  it('resolves connect() after +OK and reports the connected state', async () => {
    await withReplyingServer('+OK\r\n', async (client) => {
      await client.connect();
      expect(client.getState()).toBe('connected');
    });
  });

  it('rejects connect() on -ERR without crashing when no error listener is attached', async () => {
    await withReplyingServer('-ERR bad token\r\n', async (client) => {
      await expect(client.connect()).rejects.toThrow('bad token');
      expect(client.getState()).toBe('disconnected');
    });
  });
});
