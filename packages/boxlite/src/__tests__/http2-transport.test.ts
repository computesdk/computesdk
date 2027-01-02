import * as http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STREAM_TIMEOUT_MS, requestHttp2 } from '../http2';

/**
 * Module-level tests for the shared HTTP/2 session-pool transport. These call
 * requestHttp2 directly (doFetch routes API-mocking tests through their
 * globalThis.fetch stub via the NATIVE_FETCH stub check, so the transport is
 * otherwise unexercised): pool
 * acquisition, the retry/no-replay rules, and the stream inactivity timeout.
 *
 * Coverage boundary: nghttp2 hands a server RST that arrives after response
 * data to the reader as a clean stream end (rstCode stays 0), so a mid-body
 * reset cannot be asserted here; the no-replay rule is pinned with an
 * immediate RST after the stream id is assigned, and stalled streams with the
 * injected timeout. The null-return fallbacks (no node:http2, non-h2 ALPN,
 * proxy env) need non-HTTPS endpoints and stay out of these in-process tests.
 */

const servers: Array<() => Promise<void>> = [];
let pem: { key: Buffer; cert: Buffer };
let tlsEnvBackup: string | undefined;
let certDir: string;

interface StartedH2Server {
  origin: string;
  close: () => Promise<void>;
}

/** Stops accepting, then drops the pooled client sessions so module teardown stays deterministic. */
function closeServer(server: net.Server | http2.Http2SecureServer): Promise<void> {
  return new Promise((resolve) => {
    (server as { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function startH2Server(
  handler: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void,
): Promise<StartedH2Server> {
  const srv = http2.createSecureServer({ key: pem.key, cert: pem.cert });
  srv.on('stream', handler);
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (srv.address() as AddressInfo).port;
  servers.push(() => closeServer(srv));
  return { origin: `https://127.0.0.1:${port}`, close: () => closeServer(srv) };
}

async function listenTcpDestroyer(): Promise<{ port: number; close: () => Promise<void>; conns: () => number }> {
  let conns = 0;
  const srv = net.createServer((socket) => {
    conns++;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (srv.address() as AddressInfo).port;
  servers.push(() => closeServer(srv));
  return { port, close: () => closeServer(srv), conns: () => conns };
}

beforeAll(() => {
  tlsEnvBackup = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxlite-h2-'));
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  const res = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=localhost'],
    { stdio: 'ignore' },
  );
  if (res.error || res.status !== 0) throw new Error(`openssl failed to generate a self-signed certificate: ${res.error ?? res.status}`);
  pem = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}, 30_000);

afterAll(async () => {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = tlsEnvBackup ?? '1';
  await Promise.allSettled(servers.map((close) => close()));
  fs.rmSync(certDir, { recursive: true, force: true });
});

describe('boxlite http2 transport', () => {
  it('pins the stream inactivity bound above the 300s server-side exec maximum', () => {
    // index.ts caps sync exec at 300s and the server streams frames the whole
    // time, so the bound must stay above it; tembo's finding asked for a
    // finite bound on stalled streams instead of the previous unbounded wait.
    expect(STREAM_TIMEOUT_MS).toBe(310_000);
    expect(STREAM_TIMEOUT_MS).toBeGreaterThan(300_000);
  });

  it('carries GET and POST with bodies through the pooled session', async () => {
    const server = await startH2Server((stream, headers) => {
      stream.on('error', () => {});
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(`${String(headers[':method'])}:${String(headers[':path'])}`);
    });
    const get = await requestHttp2(http2, server.origin, '/get?a=1', 'GET', {});
    expect(get?.status).toBe(200);
    expect(get?.ok).toBe(true);
    expect(get?.text).toBe('GET:/get?a=1');
    expect(get?.headers.get('content-type')).toBe('application/json');

    const post = await requestHttp2(http2, server.origin, '/post', 'POST', { authorization: 'Bearer t' }, '{"x":1}');
    expect(post?.status).toBe(200);
    expect(post?.text).toBe('POST:/post');
  }, 15_000);

  it('retries a failed dial once, then throws instead of looping', async () => {
    const destroyer = await listenTcpDestroyer();
    const attempt = requestHttp2(http2, `https://127.0.0.1:${destroyer.port}`, '/', 'GET', {});
    // Each attempt opens one TCP connection, which the listener destroys, so
    // exactly two connections means: unsent-dial failure, one retry, then throw.
    await expect(attempt).rejects.toThrow();
    expect(destroyer.conns()).toBe(2);
  }, 15_000);

  it('retries a REFUSED_STREAM reset once and delivers the retried response', async () => {
    const seen: string[] = [];
    const server = await startH2Server((stream, headers) => {
      stream.on('error', () => {});
      seen.push(String(headers[':path']));
      if (seen.length === 1) {
        stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
      } else {
        stream.respond({ ':status': 200, 'content-type': 'text/plain' });
        stream.end('served-on-retry');
      }
    });
    const res = await requestHttp2(http2, server.origin, '/retry-me', 'GET', {});
    expect(res?.status).toBe(200);
    expect(res?.text).toBe('served-on-retry');
    expect(seen).toEqual(['/retry-me', '/retry-me']);
  }, 15_000);

  it('never replays a request whose stream id was already assigned', async () => {
    const seen: string[] = [];
    const server = await startH2Server((stream, headers) => {
      stream.on('error', () => {});
      seen.push(String(headers[':path']));
      stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
    });
    const err: unknown = await requestHttp2(http2, server.origin, '/rst', 'GET', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toMatch(/NGHTTP2_INTERNAL_ERROR/);
    expect(seen).toEqual(['/rst']);
  }, 15_000);

  it('times out a stalled stream without retrying or poisoning the pool', async () => {
    const seen: string[] = [];
    const server = await startH2Server((stream, headers) => {
      stream.on('error', () => {});
      seen.push(String(headers[':path']));
      if (seen.length >= 2) {
        stream.respond({ ':status': 200 });
        stream.end('after-timeout');
      }
    });
    const stalled = requestHttp2(http2, server.origin, '/stall', 'GET', {}, undefined, true, 200);
    await expect(stalled).rejects.toThrow('BoxLite HTTP/2 stream timed out (no frames for 200ms)');
    // A timeout may have reached the server: no retry may have been issued.
    expect(seen).toEqual(['/stall']);

    // The pool entry must survive the timeout and serve the next request.
    const followUp = await requestHttp2(http2, server.origin, '/next', 'GET', {});
    expect(followUp?.status).toBe(200);
    expect(followUp?.text).toBe('after-timeout');
    expect(seen).toEqual(['/stall', '/next']);
  }, 15_000);
});
