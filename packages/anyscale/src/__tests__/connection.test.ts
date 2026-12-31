import { create, toBinary } from '@bufbuild/protobuf';
import { encodeEnvelope } from '@connectrpc/connect/protocol';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import type { GrpcTransportOptions, Http2SessionManager } from '@connectrpc/connect-node';
import { once } from 'node:events';
import { createServer } from 'node:http2';
import type { Http2Server, ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExitReason, SandboxHandleSchema, SandboxSession } from '../gen/anyscale/sandbox/v1/sbxapi_pb';
import { anyscale } from '../index';
import type { AnyscaleConfig } from '../index';
// The production client over real HTTP/2 connections: only TLS is left out.
vi.mock('@connectrpc/connect-node', async (importActual) => {
  const actual = await importActual<typeof import('@connectrpc/connect-node')>();
  const withoutTls = (url: string) => url.replace('https:', 'http:');
  return {
    ...actual,
    Http2SessionManager: class extends actual.Http2SessionManager {
      constructor(...[url, ...options]: ConstructorParameters<typeof Http2SessionManager>) { super(withoutTls(String(url)), ...options); }
    },
    createGrpcTransport: (options: GrpcTransportOptions) => actual.createGrpcTransport({ ...options, baseUrl: withoutTls(options.baseUrl) }),
  };
});
const open: Array<Http2Server | ServerHttp2Session> = [];
/** Starts `server` until the test ends; returns its host:port. */
async function listen(server: Http2Server): Promise<string> {
  open.push(server);
  server.on('session', (connection) => open.push(connection));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** A gateway that names `sessionEndpoint` in Create's headers, then answers with the handle once `started` resolves. */
function gateway(sessionEndpoint: string, started: Promise<unknown>): Promise<string> {
  const handle = toBinary(SandboxHandleSchema, create(SandboxHandleSchema, { sandboxId: 'sb-1', sessionEndpoint, token: 'session-token' }));
  return listen(createServer().on('stream', async (stream) => {
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
    stream.respond({ 'content-type': 'application/grpc', 'sbx-session-endpoint': sessionEndpoint }, { waitForTrailers: true });
    await started;
    stream.end(encodeEnvelope(0, handle));
  }));
}
const createSandbox = (endpoint: string, config: AnyscaleConfig = {}) =>
  anyscale({ token: 'caller-token', endpoint, createMaxWaitMs: 0, ...config }).instances.create();
afterEach(() => {
  for (const each of open.splice(0).reverse()) 'destroy' in each ? each.destroy() : each.close();
});
describe('the session endpoint in the create headers', () => {
  it('is connected to while the sandbox starts, and commands run on that connection', async () => {
    const sessions = createServer(connectNodeAdapter({
      routes: ({ service }) => service(SandboxSession, {
        async *exec() { yield { output: { case: 'exit', value: { reason: ExitReason.EXITED } } }; },
      }),
    }));
    let connections = 0;
    sessions.on('session', () => { connections++; });
    // The create is answered only once the connection is there.
    const sandbox = await createSandbox(await gateway(await listen(sessions), once(sessions, 'session')));
    expect((await sandbox.runCommand('true')).exitCode).toBe(0);
    expect(connections).toBe(1);
  });
  it('fails no create when it refuses the connection: the first command reports it', async () => {
    const sandbox = await createSandbox(await gateway('127.0.0.1:1', Promise.resolve()));
    await expect(sandbox.runCommand('true')).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
  });
});
describe('the HTTP/2 windows', () => {
  it('let a server send megabytes before it hears back, on every connection', async () => {
    const connections: ServerHttp2Session[] = [];
    const sessions = createServer(connectNodeAdapter({
      routes: ({ service }) => service(SandboxSession, {
        async *exec() { yield { output: { case: 'exit', value: { reason: ExitReason.EXITED } } }; },
      }),
    })).on('session', (connection) => connections.push(connection));
    const sandbox = await createSandbox(await gateway(await listen(sessions), Promise.resolve()));
    for (const count of [1, 2]) {
      // Repeated because the client may still be using the connection just closed.
      await vi.waitFor(async () => expect((await sandbox.runCommand('true')).exitCode).toBe(0));
      expect(connections).toHaveLength(count);
      const connection = connections[count - 1];
      expect(connection.remoteSettings.initialWindowSize).toBe(16 * 1024 * 1024);
      await vi.waitFor(() => expect(connection.state.remoteWindowSize).toBeGreaterThan(8 * 1024 * 1024));
      connection.close();
      await once(connection, 'close');
    }
  });
});
describe('maxResponseBytes', () => {
  it('cancels a command whose output passes it', async () => {
    const piece = new Uint8Array(64 * 1024);
    let cancelled: Promise<unknown> | undefined;
    const sessions = createServer(connectNodeAdapter({
      routes: ({ service }) => service(SandboxSession, {
        async *exec(_requests, { signal }) {
          cancelled = once(signal, 'abort');
          for (let sent = 0; sent <= 1024 * 1024; sent += piece.length) yield { output: { case: 'stdout', value: piece } };
          await cancelled;
        },
      }),
    }));
    const sandbox = await createSandbox(await gateway(await listen(sessions), Promise.resolve()), { maxResponseBytes: 1024 * 1024 });
    await expect(sandbox.runCommand('yes')).rejects.toMatchObject({ reason: 'RESOURCE_EXHAUSTED' });
    await cancelled;
  });
});
