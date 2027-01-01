import { execFile } from 'node:child_process';
import * as http2 from 'node:http2';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { once } from 'node:events';
import {
  X509Certificate,
  createHash,
  generateKeyPairSync,
  hash,
  randomBytes,
  sign,
} from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import * as zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AmberClient,
  AmberSandbox,
  amberTestHooks,
  connectPinnedDoor,
  zstdCodec,
  type AmberConfig,
  type PlacementAnswer,
} from '../client.js';
import { amber, amberProviderTestHooks } from '../index.js';

const KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIOTbTwwAlJk4opVf0IHZfWYKA7dBeIcelSMqg6Oh5CI3
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBMTCB5KADAgECAhRx6VuQaC/TCnmAbIaP1d6DmXb9zzAFBgMrZXAwFDESMBAG
A1UEAwwJZG9vci50ZXN0MB4XDTI2MTIwOTAxMjAyOFoXDTM2MTIwNjAxMjAyOFow
FDESMBAGA1UEAwwJZG9vci50ZXN0MCowBQYDK2VwAyEA/4+GNsrkk10f6iUJsXQX
ZMEQ/DiilqL7uBWOPsxp1wijSDBGMB0GA1UdDgQWBBSff7kS67uje+8eLlGFce9P
8myn7DAPBgNVHRMBAf8EBTADAQH/MBQGA1UdEQQNMAuCCWRvb3IudGVzdDAFBgMr
ZXADQQAsKXpINjS7egadA0uqzrKSY0AtkwV5f9nKD0zKUZW18dLln/m2AjEIPL7f
sBGVdt8iFP3TSb5ssQgoq5k9D4UC
-----END CERTIFICATE-----`;
const BOX_ID = 'box_aaaaaaaaaaaaaaaa';
const CHILD_ID = 'box_bbbbbbbbbbbbbbbb';
const certificate = new X509Certificate(CERT);
const CERT_PIN = createHash('sha256')
  .update(certificate.publicKey.export({ format: 'der', type: 'spki' }))
  .digest();
const placementKeyPair = generateKeyPairSync('ed25519');
const placementPublicDer = placementKeyPair.publicKey.export({ format: 'der', type: 'spki' });
const placementPublicRaw = placementPublicDer.subarray(placementPublicDer.length - 32);
const placementKid = `pk_${createHash('sha256').update(placementPublicRaw).digest().subarray(0, 8).toString('hex')}`;
const openServers: tls.Server[] = [];
// No test dials the live site ahead of its calls: the HTTP/2 site tests turn this on where they test it.
amberTestHooks.sitePool.settings.prewarm = false;
/** Sockets the test servers took. A client keeps a socket after a stream in a body, so the end of a test ends them. */
const openSockets = new Set<tls.TLSSocket>();

afterEach(async () => {
  for (const socket of openSockets) socket.destroy();
  openSockets.clear();
  await Promise.all(openServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function listen(handler?: (socket: tls.TLSSocket) => void): Promise<{ server: tls.Server; port: number }> {
  const server = tls.createServer({ key: KEY, cert: CERT, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, handler);
  server.on('secureConnection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, port: (server.address() as { port: number }).port };
}

function placement(port: number, pin = CERT_PIN, nextPin?: Buffer): PlacementAnswer {
  const now = Math.floor(Date.now() / 1000);
  return {
    kid: 'pk_0000000000000000',
    iat: now - 1,
    exp: now + 300,
    sid: BOX_ID,
    sname: 'door.test',
    gen: 1,
    mid: 'machine_test',
    host: '127.0.0.1',
    port,
    pin,
    nextPin,
  };
}

function signedPlacement(port: number, id = BOX_ID, mid = 'machine_test'): { token: string; keys: string } {
  const encode = amberTestHooks.cborEncode;
  const protectedBytes = encode(new Map<never, never>([[1, -8], [4, Buffer.from(placementKid)]] as never));
  const now = Math.floor(Date.now() / 1000);
  const claims = encode(new Map<never, never>([
    ['v', 1],
    ['typ', 'placement'],
    ['alg', 'Ed25519'],
    ['iss', 'https://sandbox.agent.cloud'],
    ['kid', placementKid],
    ['iat', now - 1],
    ['exp', now + 300],
    ['sid', id],
    ['sname', 'door.test'],
    ['gen', 1],
    ['mid', mid],
    ['addr', `127.0.0.1:${port}`],
    ['pin', CERT_PIN],
  ] as never));
  const toSign = encode(['Signature1', protectedBytes, Buffer.from('amber-pass-v1:placement'), claims] as never);
  const signature = sign(null, toSign, placementKeyPair.privateKey);
  const token = encode({
    tag: 18,
    value: [protectedBytes, new Map(), claims, signature],
  } as never).toString('base64url');
  return { token, keys: `${placementKid}:${placementPublicRaw.toString('hex')}` };
}

function trackedBoxId(index: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let value = index;
  let suffix = '';
  for (let digit = 0; digit < 16; digit += 1) {
    suffix = `${alphabet[value % alphabet.length]}${suffix}`;
    value = Math.floor(value / alphabet.length);
  }
  return `box_${suffix}`;
}

function frame(kind: number, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header[0] = kind;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

describe('Amber local configuration and redaction', () => {
  it('does not touch door settings when explicit config supplies the key and site', () => {
    const resolved = amberTestHooks.resolveAmberConfigWithDoor({
      apiKey: 'explicit-key',
      siteUrl: 'https://explicit.example',
    }, () => {
      throw new Error('door settings must not be read');
    });
    expect(resolved.apiKey).toBe('explicit-key');
    expect(resolved.siteUrl).toBe('https://explicit.example');
  });

  it('fails closed on writable or symlinked door configuration', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'computesdk-amber-door-'));
    const amberDir = join(root, '.amber');
    const doorPath = join(amberDir, 'door');
    try {
      fs.mkdirSync(amberDir, { mode: 0o700 });
      fs.writeFileSync(doorPath, 'AMBER_SITE_URL=https://staging.example\n', { mode: 0o600 });
      expect(amberTestHooks.doorSettings(doorPath)).toEqual({ AMBER_SITE_URL: 'https://staging.example' });

      fs.chmodSync(doorPath, 0o666);
      expect(() => amberTestHooks.doorSettings(doorPath)).toThrow(/must not be group or world writable/);
      fs.chmodSync(doorPath, 0o620);
      expect(() => amberTestHooks.doorSettings(doorPath)).toThrow(/must not be group or world writable/);
      fs.chmodSync(doorPath, 0o600);

      fs.chmodSync(amberDir, 0o777);
      expect(() => amberTestHooks.doorSettings(doorPath)).toThrow(/must not be group or world writable/);
      fs.chmodSync(amberDir, 0o700);

      const target = join(root, 'door-target');
      fs.writeFileSync(target, 'AMBER_SITE_URL=https://untrusted.example\n', { mode: 0o600 });
      fs.unlinkSync(doorPath);
      fs.symlinkSync(target, doorPath);
      expect(() => amberTestHooks.doorSettings(doorPath)).toThrow(/could not be opened safely/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('requires both door file and parent ownership', () => {
    const file = { uid: 501, mode: 0o100600, isFile: () => true, isDirectory: () => false };
    const parent = { uid: 501, mode: 0o040700, isFile: () => false, isDirectory: () => true };
    expect(() => amberTestHooks.verifyDoorTrust(file, parent, 501)).not.toThrow();
    expect(() => amberTestHooks.verifyDoorTrust({ ...file, uid: 0 }, parent, 501)).toThrow(/owned by/);
    expect(() => amberTestHooks.verifyDoorTrust(file, { ...parent, uid: 0 }, 501)).toThrow(/owned by/);
  });

  it('fails closed without POSIX ownership or symlink protections', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'computesdk-amber-platform-'));
    const doorPath = join(root, 'door');
    const missingPath = join(root, 'missing');
    try {
      fs.writeFileSync(doorPath, 'AMBER_SITE_URL=https://staging.example\n', { mode: 0o600 });
      expect(amberTestHooks.doorSettings(missingPath, { getuid: null })).toEqual({});
      expect(amberTestHooks.doorSettings(missingPath, { noFollowFlag: 0 })).toEqual({});
      expect(() => amberTestHooks.doorSettings(doorPath, { getuid: null })).toThrow(/POSIX ownership/);
      expect(() => amberTestHooks.doorSettings(doorPath, { noFollowFlag: 0 })).toThrow(/POSIX ownership/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('redacts secrets and infrastructure from thrown client errors', () => {
    const key = `amber_${'a'.repeat(23)}-`;
    const pin = 'a'.repeat(64);
    let thrown: Error | undefined;
    try {
      throw amberTestHooks.safeError(
        `Bearer bearer-secret AmberPass pass-secret failed at us1.sandbox.ac0.app on 192.0.2.10:443 [2001:db8::1]:8443 with ${key} ${pin}`,
        502,
        `amk_${'b'.repeat(20)}`,
      );
    } catch (error) {
      thrown = error as Error & { code?: string };
    }
    expect(thrown?.message).toContain('[redacted]');
    expect(thrown?.message).not.toMatch(/bearer-secret|pass-secret|ac0\.app|192\.0\.2\.10|2001:db8|amber_|a{64}/);
    expect((thrown as Error & { code?: string }).code).toBe('internal');
    expect(amberTestHooks.normalizeErrorCode('moved')).toBe('moved');
    expect(amberTestHooks.normalizeErrorCode('../../secret')).toBe('internal');
    expect(amberTestHooks.normalizeErrorCode('A'.repeat(65))).toBe('internal');
    expect(amberTestHooks.normalizeErrorCode(key)).toBe('internal');
    expect(amberTestHooks.normalizeErrorCode(pin)).toBe('internal');
    expect(amberTestHooks.normalizeErrorCode('us1.sandbox.ac0.app')).toBe('internal');
    expect(
      amberTestHooks.sanitizeErrorText('header X-Amber-Session-Pass: secret_token_123/abc+= and x-amber-session-pass: second~token failed'),
    ).toBe('header X-Amber-Session-Pass: [redacted] and X-Amber-Session-Pass: [redacted] failed');
  });
});

describe('Amber placement and Door verification', () => {
  it('accepts the signed primary SPKI pin and configures 2 MiB TLS socket high-water marks', async () => {
    const { port } = await listen();
    const socket = await connectPinnedDoor(placement(port));
    expect(socket.getProtocol()).toBe('TLSv1.3');
    expect(socket.writableHighWaterMark).toBe(2 * 1024 * 1024);
    expect(socket.readableHighWaterMark).toBe(2 * 1024 * 1024);
    socket.destroy();
  });

  it('accepts next_pin during certificate rotation', async () => {
    const { port } = await listen();
    const socket = await connectPinnedDoor(placement(port, Buffer.alloc(32, 7), CERT_PIN));
    expect(socket.authorized).toBe(false);
    socket.destroy();
  });

  it('resumes a TLS 1.3 session and checks the current signed pins before returning the socket', async () => {
    let received = 0;
    const { port } = await listen((socket) => socket.on('data', (chunk) => { received += chunk.length; }));
    const first = await connectPinnedDoor(placement(port));
    try {
      await once(first, 'session', { signal: AbortSignal.timeout(2_000) });
    } finally {
      first.destroy();
    }

    const resumed = await connectPinnedDoor(placement(port, Buffer.alloc(32, 7), CERT_PIN));
    expect(resumed.isSessionReused()).toBe(true);
    resumed.destroy();

    await expect(connectPinnedDoor(placement(port, Buffer.alloc(32, 7)))).rejects.toThrow(/did not match/);
    expect(received).toBe(0);
    const fresh = await connectPinnedDoor(placement(port));
    expect(fresh.isSessionReused()).toBe(false);
    fresh.destroy();
  });

  it('sends zero application bytes when the pin is wrong and redacts endpoint details', async () => {
    let bytes = 0;
    const { port } = await listen((socket) => socket.on('data', (chunk) => { bytes += chunk.length; }));
    const wrong = Buffer.alloc(32, 9);
    await expect(connectPinnedDoor(placement(port, wrong))).rejects.toThrow(/no request was sent/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bytes).toBe(0);
    try {
      await connectPinnedDoor(placement(port, wrong));
    } catch (error) {
      expect(String(error)).not.toContain('127.0.0.1');
      expect(String(error)).not.toContain(wrong.toString('hex'));
    }
  });

  it('rejects a certificate outside its validity dates', () => {
    expect(() => amberTestHooks.verifyDoorCertificate(certificate.raw, CERT_PIN, undefined, new Date('2040-01-01T00:00:00Z')))
      .toThrow(/validity window/);
  });

  it('rejects a tampered COSE Sign1 placement', () => {
    const valid = signedPlacement(443);
    const tampered = Buffer.from(valid.token, 'base64url');
    tampered[tampered.length - 1] ^= 1;
    expect(() => amberTestHooks.verifyPlacementToken(tampered.toString('base64url'), BOX_ID, valid.keys))
      .toThrow(/Invalid placement token/);
  });
});

describe('Amber session refresh', () => {
  it('refreshes placement once after a moved response', async () => {
    let boxRequests = 0;
    const { port } = await listen((socket) => {
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        for (;;) {
          const headEnd = buffered.indexOf('\r\n\r\n');
          if (headEnd < 0) return;
          const head = buffered.subarray(0, headEnd).toString('ascii');
          const length = Number(/\r\nContent-Length: (\d+)/i.exec(`\r\n${head}`)?.[1] ?? 0);
          if (buffered.length < headEnd + 4 + length) return;
          buffered = buffered.subarray(headEnd + 4 + length);
          const first = head.split('\r\n', 1)[0];
          if (first === 'POST /v1/sessions HTTP/1.1') {
            socket.write('HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
          } else if (first === `GET /v1/boxes/${BOX_ID} HTTP/1.1`) {
            boxRequests += 1;
            const body = boxRequests === 1
              ? JSON.stringify({ error: { code: 'moved' } })
              : JSON.stringify({ data: { id: BOX_ID, state: 'running' } });
            const status = boxRequests === 1 ? '409 Conflict' : '200 OK';
            socket.write(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
          }
        }
      });
    });
    const signed = signedPlacement(port);
    let siteGets = 0;
    const apiKey = `amber_${'k'.repeat(24)}`;
    const client = new AmberClient({
      apiKey,
      siteUrl: 'https://explicit.example',
      passPubkeys: signed.keys,
      prewarmSessions: 0,
    }, {
      siteRequest: async () => {
        siteGets += 1;
        return { placement_token: signed.token, session_pass: `session-${siteGets}`, sandbox: { id: BOX_ID } };
      },
    });
    const sandbox = await client.get(BOX_ID);
    expect(sandbox?.id).toBe(BOX_ID);
    expect(boxRequests).toBe(2);
    expect(siteGets).toBe(2);
    const clientText = inspect(client, { depth: 10, showHidden: true });
    const sandboxText = inspect(sandbox, { depth: 10, showHidden: true });
    for (const text of [clientText, sandboxText]) {
      expect(text).not.toContain(apiKey);
      expect(text).not.toContain('session-2');
      expect(text).not.toContain('door.test');
      expect(text).not.toContain('127.0.0.1');
    }
  });

  it('removes a site allocation when host creation fails', async () => {
    const signed = signedPlacement(443);
    const calls: string[] = [];
    const client = new AmberClient({
      apiKey: 'test',
      siteUrl: 'https://explicit.example',
      size: 'l',
      passPubkeys: signed.keys,
    }, {
      siteRequest: async (method, target, body) => {
        calls.push(`${method} ${target}`);
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          expect(body?.size).toBe('l');
          return {
            placement_token: signed.token,
            create_pass: 'create-pass',
            session_pass: 'session-pass',
            sandbox: { id: BOX_ID },
          };
        }
        if (method === 'DELETE' && target === `/api/v1/sandboxes/${BOX_ID}`) return {};
        throw new Error(`Unexpected site request: ${method} ${target}`);
      },
      connectDoor: async () => {
        throw new Error('host unavailable');
      },
    });

    await expect(client.create()).rejects.toThrow(/no request was sent/);
    expect(calls).toEqual([
      'POST /api/v1/sandboxes',
      `DELETE /api/v1/sandboxes/${BOX_ID}`,
    ]);
  });

  it('sweeps a fork allocation after an ambiguous site failure', async () => {
    const calls: string[] = [];
    let requestLabel = '';
    const client = new AmberClient({ apiKey: 'test', siteUrl: 'https://explicit.example' }, {
      siteRequest: async (method, target, body) => {
        calls.push(`${method} ${target}`);
        if (method === 'POST' && target === `/api/v1/sandboxes/${BOX_ID}/fork`) {
          const labels = body?.labels as Record<string, string>;
          requestLabel = labels.computesdk_req;
          expect(requestLabel).toMatch(/^[0-9a-f]{24}$/);
          expect(requestLabel).not.toBe('caller-value');
          expect(labels.team).toBe('sdk');
          throw amberTestHooks.safeError('gateway timeout', 504, 'gateway_timeout');
        }
        if (method === 'GET' && target === `/api/v1/sandboxes?label=computesdk_req=${requestLabel}`) {
          return { sandboxes: [{ id: CHILD_ID, labels: { computesdk_req: requestLabel } }] };
        }
        if (method === 'DELETE' && target === `/api/v1/sandboxes/${CHILD_ID}`) return {};
        throw new Error(`Unexpected site request: ${method} ${target}`);
      },
    });

    await expect(client.fork(BOX_ID, {
      labels: { team: 'sdk', computesdk_req: 'caller-value' },
    })).rejects.toThrow(/gateway timeout/);
    expect(calls).toEqual([
      `POST /api/v1/sandboxes/${BOX_ID}/fork`,
      `GET /api/v1/sandboxes?label=computesdk_req=${requestLabel}`,
      `DELETE /api/v1/sandboxes/${CHILD_ID}`,
    ]);
  });

  it('does not replay exec after a post-send connection loss', async () => {
    let execRequests = 0;
    const { port } = await listen((socket) => {
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        for (;;) {
          const headEnd = buffered.indexOf('\r\n\r\n');
          if (headEnd < 0) return;
          const head = buffered.subarray(0, headEnd).toString('ascii');
          const length = Number(/\r\nContent-Length: (\d+)/i.exec(`\r\n${head}`)?.[1] ?? 0);
          if (buffered.length < headEnd + 4 + length) return;
          buffered = buffered.subarray(headEnd + 4 + length);
          const first = head.split('\r\n', 1)[0];
          if (first === 'POST /v1/sessions HTTP/1.1') {
            socket.write('HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
          } else if (first === `POST /v1/boxes/${BOX_ID}/exec HTTP/1.1`) {
            execRequests += 1;
            socket.destroy();
            return;
          }
        }
      });
    });
    const signed = signedPlacement(port);
    let siteGets = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async () => {
        siteGets += 1;
        return { placement_token: signed.token, session_pass: 'session', sandbox: { id: BOX_ID } };
      },
    });

    await expect(client.exec(BOX_ID, 'echo once')).rejects.toThrow(/connection closed/);
    expect(execRequests).toBe(1);
    expect(siteGets).toBe(1);
  });

  it('drops at once a stream whose answer ends whole with no End frame', async () => {
    const { port } = await listen((socket) => {
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        for (;;) {
          const headEnd = buffered.indexOf('\r\n\r\n');
          if (headEnd < 0) return;
          const head = buffered.subarray(0, headEnd).toString('ascii');
          const length = Number(/\r\nContent-Length: (\d+)/i.exec(`\r\n${head}`)?.[1] ?? 0);
          if (buffered.length < headEnd + 4 + length) return;
          buffered = buffered.subarray(headEnd + 4 + length);
          const first = head.split('\r\n', 1)[0];
          if (first === 'POST /v1/sessions HTTP/1.1') {
            socket.write('HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
          } else if (first === `POST /v1/boxes/${BOX_ID}/exec HTTP/1.1`) {
            const out = frame(4, Buffer.from('partial'));
            socket.write(Buffer.concat([
              Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/x-amber-frames\r\nTransfer-Encoding: chunked\r\n\r\n'),
              Buffer.from(`${out.length.toString(16)}\r\n`), out, Buffer.from('\r\n'),
              Buffer.from('0\r\n\r\n'),
            ]));
          }
        }
      });
    });
    const signed = signedPlacement(port);
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async () => ({ placement_token: signed.token, session_pass: 'session', sandbox: { id: BOX_ID } }),
      stallTimeoutMs: 60_000,
    });
    try {
      const started = Date.now();
      await expect(client.exec(BOX_ID, 'echo partial')).rejects.toMatchObject({ code: 'stream_dropped' });
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      client.close();
    }
  });

  it('decodes streamed UTF-8 across stdout frame boundaries', async () => {
    const output = Buffer.from('hello 🚀 world', 'utf8');
    const split = Buffer.byteLength('hello ', 'utf8') + 2;
    const { port } = await listen((socket) => {
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        for (;;) {
          const headEnd = buffered.indexOf('\r\n\r\n');
          if (headEnd < 0) return;
          const head = buffered.subarray(0, headEnd).toString('ascii');
          const length = Number(/\r\nContent-Length: (\d+)/i.exec(`\r\n${head}`)?.[1] ?? 0);
          if (buffered.length < headEnd + 4 + length) return;
          buffered = buffered.subarray(headEnd + 4 + length);
          const first = head.split('\r\n', 1)[0];
          if (first === 'POST /v1/sessions HTTP/1.1') {
            socket.write('HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
          } else if (first === `POST /v1/boxes/${BOX_ID}/exec HTTP/1.1`) {
            const frames = Buffer.concat([
              frame(4, output.subarray(0, split)),
              frame(4, output.subarray(split)),
              frame(6, Buffer.from(JSON.stringify({ exit_code: 0, duration_ms: 1 }))),
            ]);
            // Frames in the body come back in chunks of 3 bytes, so the chunks cut the frames and the characters too.
            const chunks: Buffer[] = [];
            for (let at = 0; at < frames.length; at += 3) {
              const piece = frames.subarray(at, at + 3);
              chunks.push(Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n'));
            }
            socket.write(Buffer.concat([
              Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/x-amber-frames\r\nTransfer-Encoding: chunked\r\n\r\n'),
              ...chunks,
              Buffer.from('0\r\n\r\n'),
            ]));
          }
        }
      });
    });
    const signed = signedPlacement(port);
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async () => ({
        placement_token: signed.token,
        session_pass: 'session',
        sandbox: { id: BOX_ID },
      }),
    });
    const chunks: string[] = [];

    const result = await client.exec(BOX_ID, 'printf output', {
      onStdout: (chunk) => chunks.push(chunk),
    });

    expect(chunks.join('')).toBe('hello 🚀 world');
    expect(chunks.join('')).not.toContain('\uFFFD');
    expect(result.stdout).toBe('hello 🚀 world');
  });
});

describe('Amber provider mapping', () => {
  it('maps standard sizes to Amber discrete microVM sizes', () => {
    const provider = amber({ apiKey: 'test' });
    const native = (size: 'xs' | 'sm' | 'md' | 'lg' | 'xl') => {
      const resolved = provider.sizes.resolve(size);
      expect(resolved.status).toBe('supported');
      return resolved.status === 'supported' ? resolved.nativeOptions : undefined;
    };
    expect(native('xs')).toEqual({ size: 'mu' });
    expect(native('sm')).toEqual({ size: 'mu' });
    expect(native('md')).toEqual({ size: 's' });
    expect(native('lg')).toEqual({ size: 'm' });
    expect(native('xl')).toEqual({ size: 'l' });
    expect(provider.sizes.resolve('2xl')).toMatchObject({
      status: 'unsupported',
      reason: 'Amber Level 0 max discrete microVM size is l (8 vCPUs / 16 GiB).',
    });
    expect(provider.sizes.resolve('3xl')).toMatchObject({
      status: 'unsupported',
      reason: 'Amber Level 0 max discrete microVM size is l (8 vCPUs / 16 GiB).',
    });
  });

  it('quotes filesystem paths and makes leading dashes positional', () => {
    expect(amberProviderTestHooks.shellArg('-odd name$')).toBe('"./-odd name\\$"');
    const entries = amberProviderTestHooks.parseDirectory('f\t7\t1700000000.5\tname\twith\ttabs\0d\t0\t1700000001\tdir name\0');
    expect(entries.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: 'name\twith\ttabs', type: 'file' },
      { name: 'dir name', type: 'directory' },
    ]);
  });

  it('gives egress "none" the network with no way out, never the model-gateway network', () => {
    const map = (options: Record<string, unknown>) => amberProviderTestHooks.amberCreateOptions({ apiKey: 'test' }, options);
    expect(map({ egress: 'none' }).network).toBe('none');
    expect(map({ network: 'none' }).network).toBe('none');
    expect(map({ egress: 'public' }).network).toBe('public');
    expect(map({}).network).toBeUndefined();
    expect(() => map({ egress: 'none', network: 'public' })).toThrow(/conflicts/);
    expect(() => map({ network: 'trusted' })).toThrow(/must be "none", "public", or "default"/);
    expect(() => new AmberClient({ apiKey: 'test', network: 'trusted' as 'none' })).toThrow(/Amber network must be/);
  });

  it('rejects explicit network overrides when snapshotId requests a fork', () => {
    expect(() => amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test' },
      { snapshotId: BOX_ID, network: 'public' },
    )).toThrow(/inherit their parent network mode/);
    expect(() => amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test' },
      { snapshotId: BOX_ID, egress: 'public' },
    )).toThrow(/inherit their parent network mode/);
    expect(() => amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', network: 'public' },
      { snapshotId: BOX_ID },
    )).not.toThrow();
  });

  it('inherits a fork size unless the create call explicitly overrides it', () => {
    expect(amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', size: 'l' },
      { snapshotId: BOX_ID },
    ).size).toBeUndefined();
    expect(amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', size: 'l' },
      { snapshotId: BOX_ID, size: 's' },
    ).size).toBe('s');
    expect(amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', size: 'l' },
    ).size).toBe('l');
  });

  it('inherits create envs and lets command envs override them', async () => {
    const exec = vi.fn().mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    });
    const rawClient: Record<string, unknown> = {
      exec,
    };
    const client = rawClient as unknown as AmberClient;
    rawClient.create = vi.fn(async (_options, defaultEnvs) => (
      new AmberSandbox(client, { id: BOX_ID }, defaultEnvs)
    ));
    const envs = { FOO: 'default', SHARED: 'default' };
    const { instance } = await amberProviderTestHooks.createAmberInstance(
      { apiKey: 'test' },
      { envs },
      client,
    );
    envs.FOO = 'changed';

    await instance.exec('env', { env: { SHARED: 'command', BAR: 'command' } });

    expect(exec).toHaveBeenCalledWith(BOX_ID, 'env', {
      env: { FOO: 'default', SHARED: 'command', BAR: 'command' },
    });
  });

  it('preserves a pre-aborted create signal reason without allocating', async () => {
    const client = {
      create: vi.fn(),
      fork: vi.fn(),
    } as unknown as AmberClient;
    const controller = new AbortController();
    const reason = new Error('cancel create');
    controller.abort(reason);

    await expect(amberProviderTestHooks.createAmberInstance(
      { apiKey: 'test' },
      { signal: controller.signal },
      client,
    )).rejects.toBe(reason);
    expect(client.create).not.toHaveBeenCalled();
    expect(client.fork).not.toHaveBeenCalled();
  });

  it('deletes a sandbox that finishes allocating after create is aborted', async () => {
    const destroy = vi.fn().mockResolvedValue(undefined);
    const sandbox = { id: CHILD_ID, destroy } as unknown as AmberSandbox;
    let finishCreate!: (sandbox: AmberSandbox) => void;
    const client = {
      create: vi.fn(() => new Promise<AmberSandbox>((resolve) => {
        finishCreate = resolve;
      })),
    } as unknown as AmberClient;
    const controller = new AbortController();
    const reason = new Error('cancel during create');
    const creating = amberProviderTestHooks.createAmberInstance(
      { apiKey: 'test' },
      { signal: controller.signal },
      client,
    );

    controller.abort(reason);
    finishCreate(sandbox);

    await expect(creating).rejects.toBe(reason);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('destroys an existing wrapper with its original client after environment credentials rotate', async () => {
    const previousKey = process.env.AMBER_API_KEY;
    const previousSite = process.env.AMBER_SITE_URL;
    const createClients: AmberClient[] = [];
    const destroyClients: AmberClient[] = [];
    let createCount = 0;
    let failedOriginalDestroy = false;
    const create = vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      createClients.push(this);
      const id = createCount === 0 ? BOX_ID : CHILD_ID;
      createCount += 1;
      return new AmberSandbox(this, { id });
    });
    const destroy = vi.spyOn(AmberClient.prototype, 'destroy').mockImplementation(async function (this: AmberClient) {
      destroyClients.push(this);
      if (this === createClients[0] && !failedOriginalDestroy) {
        failedOriginalDestroy = true;
        throw new Error('transient destroy failure');
      }
    });
    try {
      const shared = {};
      process.env.AMBER_API_KEY = 'owner-key-a';
      process.env.AMBER_SITE_URL = 'https://owner-a.example';
      const originalProvider = amber(shared);

      process.env.AMBER_API_KEY = 'owner-key-b';
      process.env.AMBER_SITE_URL = 'https://owner-b.example';
      const rotatedProvider = amber(shared);
      const original = await originalProvider.sandbox.create();
      await rotatedProvider.sandbox.create();

      expect(createClients).toHaveLength(2);
      expect(createClients[1]).not.toBe(createClients[0]);
      await rotatedProvider.sandbox.destroy(original.sandboxId);
      expect(destroyClients).toEqual([createClients[1]]);
      await expect(original.destroy()).rejects.toThrow('transient destroy failure');
      await original.destroy();
      expect(destroyClients).toEqual([createClients[1], createClients[0], createClients[0]]);
      expect(destroyClients[1]).not.toBe(createClients[1]);
    } finally {
      create.mockRestore();
      destroy.mockRestore();
      if (previousKey === undefined) delete process.env.AMBER_API_KEY;
      else process.env.AMBER_API_KEY = previousKey;
      if (previousSite === undefined) delete process.env.AMBER_SITE_URL;
      else process.env.AMBER_SITE_URL = previousSite;
    }
  });

  it('does not read accessor-backed config while constructing a provider', async () => {
    let reads = 0;
    let key = 'lazy-accessor-key-a';
    const createClients: AmberClient[] = [];
    const config = Object.defineProperties({}, {
      apiKey: {
        enumerable: true,
        get: () => {
          reads += 1;
          return key;
        },
      },
      siteUrl: { enumerable: true, value: 'https://lazy-accessor.example' },
    }) as AmberConfig;
    const create = vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      createClients.push(this);
      return new AmberSandbox(this, { id: BOX_ID });
    });
    try {
      const first = amber(config);
      expect(reads).toBe(0);
      await first.sandbox.create();
      expect(reads).toBe(2);

      key = 'lazy-accessor-key-b';
      const second = amber(config);
      expect(reads).toBe(2);
      await second.sandbox.create();
      expect(reads).toBe(4);
      expect(createClients[1]).not.toBe(createClients[0]);
    } finally {
      create.mockRestore();
    }
  });

  it('shares a serial client when credentials appear after provider construction', async () => {
    const previousKey = process.env.AMBER_API_KEY;
    const createClients: AmberClient[] = [];
    const create = vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      createClients.push(this);
      return new AmberSandbox(this, { id: BOX_ID });
    });
    try {
      delete process.env.AMBER_API_KEY;
      const first = amber({ processRuntime: 'shell' });
      const second = amber({ processRuntime: 'shell' });

      process.env.AMBER_API_KEY = 'late-serial-key';
      await first.sandbox.create();
      await second.sandbox.create();

      expect(createClients).toHaveLength(2);
      expect(createClients[1]).toBe(createClients[0]);
    } finally {
      create.mockRestore();
      if (previousKey === undefined) delete process.env.AMBER_API_KEY;
      else process.env.AMBER_API_KEY = previousKey;
    }
  });

  it('keeps sandbox and snapshot cleanup bound across 5000 later creates', async () => {
    const previousKey = process.env.AMBER_API_KEY;
    const previousSite = process.env.AMBER_SITE_URL;
    const createClients: AmberClient[] = [];
    const forkClients: AmberClient[] = [];
    const listClients: AmberClient[] = [];
    const destroyClients: AmberClient[] = [];
    let createCount = 0;
    const create = vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient) {
      createClients.push(this);
      const id = createCount === 0 ? BOX_ID : trackedBoxId(createCount + 1);
      createCount += 1;
      return new AmberSandbox(this, { id });
    });
    const fork = vi.spyOn(AmberClient.prototype, 'fork').mockImplementation(async function (this: AmberClient) {
      forkClients.push(this);
      return new AmberSandbox(this, {
        id: CHILD_ID,
        labels: { 'computesdk.snapshot': 'true', 'computesdk.source_id': BOX_ID },
      });
    });
    const list = vi.spyOn(AmberClient.prototype, 'list').mockImplementation(async function (this: AmberClient) {
      listClients.push(this);
      return [new AmberSandbox(this, {
        id: CHILD_ID,
        labels: { 'computesdk.snapshot': 'true', 'computesdk.source_id': BOX_ID },
      })];
    });
    const destroy = vi.spyOn(AmberClient.prototype, 'destroy').mockImplementation(async function (this: AmberClient) {
      destroyClients.push(this);
    });
    try {
      process.env.AMBER_API_KEY = 'retained-key-a';
      process.env.AMBER_SITE_URL = 'https://retained-a.example';
      const originalProvider = amber({});
      const original = await originalProvider.sandbox.create();
      const snapshot = await originalProvider.snapshot!.create(original.sandboxId);

      process.env.AMBER_API_KEY = 'retained-key-b';
      process.env.AMBER_SITE_URL = 'https://retained-b.example';
      const churnProvider = amber({});
      await Promise.all(Array.from({ length: 5_000 }, () => churnProvider.sandbox.create()));

      const originalClient = createClients[0];
      expect(new Set(createClients.slice(1))).toEqual(new Set([createClients[1]]));
      expect(createClients[1]).not.toBe(originalClient);
      expect(forkClients).toEqual([originalClient]);
      await original.destroy();
      await originalProvider.snapshot!.delete(snapshot.id);
      // The original client made the snapshot and still knows it: so the delete needs no list.
      expect(listClients).toEqual([]);
      expect(destroyClients).toEqual([originalClient, originalClient]);
    } finally {
      create.mockRestore();
      fork.mockRestore();
      list.mockRestore();
      destroy.mockRestore();
      if (previousKey === undefined) delete process.env.AMBER_API_KEY;
      else process.env.AMBER_API_KEY = previousKey;
      if (previousSite === undefined) delete process.env.AMBER_SITE_URL;
      else process.env.AMBER_SITE_URL = previousSite;
    }
  });
});

// 200 KiB that differ at every offset, served in frames of 16 KiB.
const DATA = Buffer.concat(Array.from({ length: 6400 }, (_, i) => createHash('sha256').update(String(i)).digest()));
const CHANGED = Buffer.from(DATA).reverse();
const SWITCH = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: amber-frames\r\nConnection: Upgrade\r\n\r\n';
const sha = (data: Buffer) => hash('sha256', data);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** zstd as the fake Door uses it, straight from node:zlib: Node 22.15 and later has it. */
const zstdLib = zlib as unknown as {
  zstdCompressSync?: (data: Buffer) => Buffer;
  zstdDecompressSync?: (data: Buffer) => Buffer;
};
const NODE_HAS_ZSTD = zstdCodec(zlib) !== undefined;
/** A slice as a host packs it: one zstd frame behind 0x01 when that is smaller, else 0x00 and the bytes. */
function refPack(plain: Buffer): Buffer {
  const squeezed = zstdLib.zstdCompressSync!(plain);
  return 1 + squeezed.length < plain.length ? Buffer.concat([Buffer.from([1]), squeezed]) : Buffer.concat([Buffer.from([0]), plain]);
}
function refUnpack(payload: Buffer): Buffer {
  if (payload[0] === 0) return payload.subarray(1);
  if (payload[0] === 1) return zstdLib.zstdDecompressSync!(payload.subarray(1));
  throw new Error(`mode ${payload[0]}`);
}
/** Base64 text of random bytes: six bits in each byte, as a file of keys or encoded data has. */
const base64Of = (bytes: number) => Buffer.from(randomBytes(bytes).toString('base64'));
/** A zstd frame of one raw block, with a window of its own of 2^`log` bytes. */
function handMadeFrame(log: number, content: Buffer): Buffer {
  const block = (content.length << 3) | 1;
  return Buffer.concat([
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, (log - 10) << 3, block & 0xff, (block >> 8) & 0xff, (block >> 16) & 0xff]),
    content,
  ]);
}

/** What goes wrong on one copy-out stream of the fake Door. */
interface CopyFault {
  /** Sends this many bytes in whole frames, then half a frame, then closes. */
  dropAfter?: number;
  /** Sends this many bytes, then nothing until the caller leaves. */
  stallAfter?: number;
  /** After this many bytes, sends only empty keepalive frames for a while. */
  quietAfter?: number;
  quietForMs?: number;
  keepaliveEveryMs?: number;
  /** The file changes (or, with null, goes away) before the stream starts. */
  replaceWith?: Buffer | null;
  /** After `endErrorAfter` bytes (default 0), sends an End frame with this error code. */
  endError?: string;
  endErrorAfter?: number;
  /** The plain bytes of the first frames, in order, before frames of the usual size. */
  pieces?: number[];
}

interface FakeDoor {
  port: number;
  connections: number;
  maxUnproven: number;
  requests: Array<{ method: string; target: string; body: Record<string, unknown>; headers: Record<string, string> }>;
  file: Buffer | null;
  /** How the Door answers `offset`: it resumes, its host refuses it (400 usage), or its agent ignores it. */
  mode: 'resume' | 'old_host' | 'old_agent';
  /** How a changed file is reported: the host's code, or the agent's copy helper. */
  mismatchShape: 'code' | 'copy_failed';
  /** The offset that the End of a stream asked from byte 0 reports, if any. */
  fullEndOffset: number | undefined;
  faults: CopyFault[];
  execEnd: Record<string, unknown>;
  /** How long a command takes before its End frame, with no frames before it. */
  execDelayMs: number;
  /** Stdout frames a command sends before its End frame. */
  execStdout: string[];
  /** Sockets to the Door that are still open. */
  open: number;
  sessionDelayMs: number;
  createDelayMs: number;
  /** Ends a reused socket at its first session request, with no reply. */
  dropReusedSession: boolean;
  /** Ends a reused socket at its first create request after spending any inline session pass, with no reply. */
  dropReusedCreate: boolean;
  /** Refuses a session pass it has read before with 401, as the real Door does. */
  singleUsePasses: boolean;
  /** Whether /copy-in stalls (default) or verifies frames and replies with End. */
  copyInMode: 'stall' | 'verify';
  /** Number of input frames observed by /copy-in when copyInMode === 'verify'. */
  copyInChunks: number;
  /** In verify mode, the End of /copy-in reports a digest of other bytes. */
  copyInWrongDigest: boolean;
  /** Called when /copy-in is asked for, before the Door answers. */
  onCopyIn: (() => void) | undefined;
  /** Whether /v1/sessions hangs indefinitely without replying. */
  hangSessions: boolean;
  /** Simulates sequence-91 inline session binding on POST /v1/boxes and /fork via X-Amber-Session-Pass. */
  bindSessionOnCreate: boolean;
  /** Rejects box session operations on sockets that do not hold a bound session. */
  requireBoundSession: boolean;
  /** Sends Connection: close on POST /v1/boxes replies. */
  closeOnCreate: boolean;
  /** Simulates a hanging Door on DELETE /v1/boxes/{id}. */
  hangDelete: boolean;
  /** Waits this long before it answers DELETE /v1/boxes/{id}. */
  deleteDelayMs: number;
  /** DELETE /v1/boxes/{id} requests answered so far. */
  deletesAnswered: number;
  /** Refuses this many POST /v1/boxes with a 409, as a host that still holds the volume, or cannot take it yet. */
  refuseCreates: number;
  /** The code of those refusals. */
  refuseCode: 'volume_in_use' | 'moved';
  /** Sandbox ID returned by POST /v1/boxes (defaults to BOX_ID). */
  createBoxId: string;
  /** Sandbox IDs returned by consecutive POST /v1/boxes requests. */
  createBoxIds?: string[];
  /** Current per-box lifecycle state served by GET /v1/boxes/{id}. */
  boxStates: Map<string, string>;
  /** Optional override for GET /v1/boxes/{id} payload. */
  boxGetData?: (id: string, state: string) => Record<string, unknown>;
  boxGetReplyEnding?: 'close' | 'extra-bytes';
  /** When true, echoes requested `body.person` in POST /v1/boxes response `data`. */
  confirmPersonOnCreate?: boolean;
  /** Takes a stream's frames in its request body (PLC-22). False answers as a Door older than PLC-22. */
  framesInBody: boolean;
  /** Takes a chunked `Content-Type: application/x-amber-frames` POST stream (HOST-F). False answers 400, 413 answers 413. */
  chunkedFramesInBody: boolean | 413;
  /** Children of a fork batch that the host refuses, by ID: their status and error code. */
  forkBatchErrors?: Map<string, { status: number; code: string }>;
  /** The host's refusal of a whole fork batch, with its error code and `data.started`; 'close' ends the connection. */
  forkBatchRefusal?: { status: number; code: string; started?: boolean } | 'close';
  /** How long the host takes to answer a fork batch. */
  forkBatchDelayMs?: number;
  holdForkReply?: (answer: () => void) => void;
  /** Says `fork_batch: true` in each create and fork answer, as a Level 0 host that takes `fork-batch` does. */
  forkBatch?: boolean;
  /** Says `copy_zstd: true` in its answers to creates and forks, to sessions, or to both, as a host that takes it. */
  copyZstd?: 'create' | 'session' | 'both';
  /** Refuses `compression` on a copy with 400, as a host from before copy_zstd does, as after a rollback. 'close' also ends the connection. */
  refuseCompression?: boolean | 'close';
  /** Answers the next streams, one each, with a 409 moved or a switch demand (PLC-22), and ends the connection. */
  streamRefusals?: Array<'moved' | 'switch'>;
  /** The input payloads of packed copy-ins, as they came. */
  copyInPayloads: Buffer[];
  /** The bytes of the Stdout frames of packed copy-outs, headers included. */
  copyOutWire: number;
  /** Stdout payloads that a packed copy-out sends as they are, in place of the file, before its End. */
  copyOutPayloads?: Buffer[];
}

/** Where a stream of the fake Door writes: the socket after a 101, or the chunked body of a 200 (PLC-22). */
interface StreamOut {
  write(data: Buffer | string): unknown;
  end(data?: Buffer): unknown;
}

/** Writes a stream into the chunked body of a 200, as the Door does for frames in a body. The End frame ends it. */
function chunkedOut(socket: tls.TLSSocket): StreamOut {
  const chunk = (data: Buffer) => Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n')]);
  return {
    write: (data) => {
      if (data === SWITCH) {
        return socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/x-amber-frames\r\nTransfer-Encoding: chunked\r\n\r\n');
      }
      const bytes = Buffer.from(data);
      socket.write(chunk(bytes));
      return bytes[0] === 6 ? socket.write('0\r\n\r\n') : true;
    },
    // A cut stream: the answer ends with no last chunk.
    end: (data) => (data ? socket.end(chunk(data)) : socket.end()),
  };
}

/** The frames of a request body: the start's JSON and the input. */
function bodyFrames(raw: Buffer): { start: Record<string, unknown>; input: Buffer; pieces: Buffer[] } {
  let start: Record<string, unknown> = {};
  const input: Buffer[] = [];
  for (let at = 0; at + 5 <= raw.length;) {
    const kind = raw[at];
    const length = raw.readUInt32BE(at + 1);
    const payload = raw.subarray(at + 5, at + 5 + length);
    if (kind === 1) start = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
    if (kind === 2) input.push(payload);
    at += 5 + length;
  }
  return { start, input: Buffer.concat(input), pieces: input };
}

async function fakeDoor(setup: Partial<FakeDoor> = {}): Promise<FakeDoor> {
  const door: FakeDoor = {
    port: 0,
    connections: 0,
    maxUnproven: 0,
    requests: [],
    file: DATA,
    mode: 'resume',
    mismatchShape: 'code',
    fullEndOffset: undefined,
    faults: [],
    execEnd: { exit_code: 0, duration_ms: 1 },
    execDelayMs: 0,
    execStdout: [],
    open: 0,
    sessionDelayMs: 0,
    createDelayMs: 0,
    dropReusedSession: false,
    dropReusedCreate: false,
    singleUsePasses: false,
    copyInMode: 'stall',
    copyInChunks: 0,
    copyInWrongDigest: false,
    onCopyIn: undefined,
    hangSessions: false,
    bindSessionOnCreate: false,
    requireBoundSession: false,
    closeOnCreate: false,
    hangDelete: false,
    deleteDelayMs: 0,
    deletesAnswered: 0,
    refuseCreates: 0,
    refuseCode: 'volume_in_use',
    createBoxId: BOX_ID,
    boxStates: new Map<string, string>(),
    framesInBody: true,
    chunkedFramesInBody: true,
    copyInPayloads: [],
    copyOutWire: 0,
    ...setup,
  };
  const saysZstd = (on: 'create' | 'session') => (door.copyZstd === on || door.copyZstd === 'both' ? { copy_zstd: true } : {});
  let unproven = 0;
  let createBoxIndex = 0;
  const spent = new Set<string>();
  const serveCopyOut = (socket: tls.TLSSocket, out: StreamOut, body: Record<string, unknown>): boolean => {
    const fault = door.faults.shift() ?? {};
    if ('replaceWith' in fault) door.file = fault.replaceWith ?? null;
    const resumed = 'offset' in body;
    if (resumed && door.mode === 'old_host') {
      const json = JSON.stringify({ error: { code: 'usage', message: 'copyOut does not take "offset"' } });
      socket.write(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`);
      return false;
    }
    out.write(SWITCH);
    const packs = body.compression === 'zstd';
    void (async () => {
      const file = door.file;
      if (packs && door.copyOutPayloads && file) {
        for (const payload of door.copyOutPayloads) out.write(frame(4, Buffer.from(payload)));
        out.write(frame(6, Buffer.from(JSON.stringify({ size: file.length, sha256: sha(file) }))));
        return;
      }
      if (!file) {
        out.write(frame(6, Buffer.from(JSON.stringify({ error: { code: 'copy_failed', message: 'not found' } }))));
        return;
      }
      let start = 0;
      if (resumed && door.mode === 'resume') {
        const offset = body.offset;
        if (typeof offset !== 'number' || offset <= 0 || offset > file.length || sha(file.subarray(0, offset)) !== body.prefix_sha256) {
          const error = door.mismatchShape === 'copy_failed'
            ? { code: 'copy_failed', message: '/home/agent/out.bin: prefix_mismatch: the file changed' }
            : { code: 'prefix_mismatch', message: 'the file changed' };
          out.write(frame(6, Buffer.from(JSON.stringify({ error }))));
          return;
        }
        start = offset;
      }
      const rest = file.subarray(start);
      let sent = 0;
      let quieted = false;
      const step = packs ? 65_535 : 16_384;
      const pieces = [...(fault.pieces ?? [])];
      for (let at = 0, size = pieces.shift() ?? step; at < rest.length; at += size, size = pieces.shift() ?? step) {
        if (fault.endError !== undefined && sent >= (fault.endErrorAfter ?? 0)) {
          out.write(frame(6, Buffer.from(JSON.stringify({ error: { code: fault.endError, message: 'host says no' } }))));
          return;
        }
        if (fault.dropAfter !== undefined && sent >= fault.dropAfter) {
          // Half a frame, then the connection ends. `end` flushes what was written first, as a peer that closed would.
          out.end(Buffer.from([4, 0, 0, 64, 0, 1, 2]));
          return;
        }
        if (fault.stallAfter !== undefined && sent >= fault.stallAfter) return;
        if (fault.quietAfter !== undefined && sent >= fault.quietAfter && !quieted) {
          quieted = true;
          for (let quiet = 0; quiet < (fault.quietForMs ?? 0); quiet += fault.keepaliveEveryMs ?? 100) {
            out.write(frame(4));
            await pause(fault.keepaliveEveryMs ?? 100);
          }
        }
        const piece = rest.subarray(at, at + size);
        const payload = Buffer.from(packs ? refPack(piece) : piece);
        if (packs) door.copyOutWire += 5 + payload.length;
        out.write(frame(4, payload));
        sent += piece.length;
      }
      const echo = resumed ? (door.mode === 'resume' ? start : undefined) : door.fullEndOffset;
      const end = { size: rest.length, sha256: sha(rest), ...(echo !== undefined ? { offset: echo } : {}) };
      out.write(frame(6, Buffer.from(JSON.stringify(end))));
    })();
    return true;
  };
  const { port } = await listen((socket) => {
    door.connections += 1;
    door.open += 1;
    socket.on('close', () => {
      door.open -= 1;
    });
    unproven += 1;
    door.maxUnproven = Math.max(door.maxUnproven, unproven);
    let proven = false;
    const prove = () => {
      if (proven) return;
      proven = true;
      unproven -= 1;
    };
    socket.on('close', prove);
    socket.on('error', () => undefined);
    let onSocket = 0;
    let buffered: Buffer = Buffer.alloc(0);
    let upgraded = false;
    let socketSessionBound = false;
    let activeChunked: ((bytes: Buffer) => Buffer | 'closed' | undefined) | undefined;
    socket.on('data', (chunk) => {
      if (upgraded) return;
      buffered = Buffer.concat([buffered, chunk]);
      while (!upgraded) {
        if (activeChunked) {
          const pending = buffered;
          buffered = Buffer.alloc(0);
          const next = activeChunked(pending);
          if (next === 'closed' || next === undefined) return;
          buffered = next;
          activeChunked = undefined;
          continue;
        }
        const headEnd = buffered.indexOf('\r\n\r\n');
        if (headEnd < 0) return;
        const head = buffered.subarray(0, headEnd).toString('ascii');
        const headLines = head.split('\r\n');
        const [method, target] = headLines[0].split(' ');
        const headers: Record<string, string> = {};
        for (const line of headLines.slice(1)) {
          const at = line.indexOf(':');
          if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
        }
        const isReqChunked = headers['transfer-encoding']?.toLowerCase() === 'chunked';
        if (isReqChunked) {
          buffered = buffered.subarray(headEnd + 4);
          let chunkState: 'size' | 'data' | 'crlf' | 'trailer' | 'done' = 'size';
          let chunkLeft = 0;
          let chunkBuf: Buffer = Buffer.alloc(0);
          let frameBuf: Buffer = Buffer.alloc(0);
          let started = false;
          let packedIn = false;
          let inputEnded = false;
          const received: Buffer[] = [];
          const out = chunkedOut(socket);
          const feedChunked = (incoming: Buffer): Buffer | 'closed' | undefined => {
            if (incoming.length) {
              chunkBuf = chunkBuf.length ? Buffer.concat([chunkBuf, incoming]) : incoming;
            }
            let at = 0;
            const decodedPieces: Buffer[] = [];
            while (at < chunkBuf.length && chunkState !== 'done') {
              if (chunkState === 'data') {
                const take = Math.min(chunkLeft, chunkBuf.length - at);
                decodedPieces.push(chunkBuf.subarray(at, at + take));
                at += take;
                chunkLeft -= take;
                if (chunkLeft === 0) chunkState = 'crlf';
              } else if (chunkState === 'crlf') {
                if (chunkBuf.length - at < 2) break;
                at += 2;
                chunkState = 'size';
              } else {
                const lineEnd = chunkBuf.indexOf('\r\n', at, 'ascii');
                if (lineEnd < 0) break;
                const line = chunkBuf.toString('ascii', at, lineEnd);
                at = lineEnd + 2;
                if (chunkState === 'trailer') {
                  if (!line) chunkState = 'done';
                  continue;
                }
                chunkLeft = Number.parseInt(line.split(';', 1)[0].trim(), 16);
                chunkState = chunkLeft === 0 ? 'trailer' : 'data';
              }
            }
            const leftover = at < chunkBuf.length ? Buffer.from(chunkBuf.subarray(at)) : Buffer.alloc(0);
            chunkBuf = leftover;
            if (decodedPieces.length) {
              const joined = Buffer.concat(decodedPieces);
              if (started) door.copyInChunks += 1;
              frameBuf = frameBuf.length ? Buffer.concat([frameBuf, joined]) : joined;
            }
            if (!started) {
              if (frameBuf.length < 5) return undefined;
              const startLen = frameBuf.readUInt32BE(1);
              if (frameBuf.length < 5 + startLen) return undefined;
              const startJson = frameBuf.subarray(5, 5 + startLen).toString('utf8');
              frameBuf = frameBuf.subarray(5 + startLen);
              const body = JSON.parse(startJson) as Record<string, unknown>;
              onSocket += 1;
              door.requests.push({ method, target, body, headers });
              const streamOp = /\/(exec|copy-in|copy-out)$/.exec(target)?.[1];
              if (!door.chunkedFramesInBody || door.chunkedFramesInBody === 413) {
                prove();
                const tooLarge = door.chunkedFramesInBody === 413;
                const json = JSON.stringify({
                  error: {
                    code: 'usage',
                    message: tooLarge
                      ? "the request's body is over 65536 bytes"
                      : 'the request has `Transfer-Encoding` or `Expect`, which the API does not take',
                  },
                });
                const status = tooLarge ? '413 Payload Too Large' : '400 Bad Request';
                socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
                return 'closed';
              }
              if (streamOp && !door.framesInBody) {
                prove();
                const json = JSON.stringify({
                  error: {
                    code: 'usage',
                    message: `${streamOp} streams frames: send \`Connection: Upgrade\` and \`Upgrade: amber-frames\`, and send no frame before the 101`,
                  },
                });
                socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
                return 'closed';
              }
              if (streamOp && door.streamRefusals?.length) {
                prove();
                const moved = door.streamRefusals.shift() === 'moved';
                const json = JSON.stringify(moved
                  ? { error: { code: 'moved', message: 'The sandbox moved.' } }
                  : { error: { code: 'usage', message: `${streamOp} streams frames: send \`Connection: Upgrade\` and \`Upgrade: amber-frames\`, and send no frame before the 101` } });
                const status = moved ? '409 Conflict' : '400 Bad Request';
                socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
                return 'closed';
              }
              if (streamOp && door.refuseCompression && 'compression' in body) {
                prove();
                const op = streamOp === 'copy-in' ? 'copyIn' : 'copyOut';
                const json = JSON.stringify({ error: { code: 'usage', message: `${op} does not take "compression"; it takes path, user` } });
                socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
                return 'closed';
              }
              if (door.requireBoundSession && !socketSessionBound) {
                prove();
                socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
                return 'closed';
              }
              prove();
              started = true;
              packedIn = body.compression === 'zstd';
              door.onCopyIn?.();
              out.write(SWITCH);
            }
            while (frameBuf.length >= 5) {
              const kind = frameBuf[0];
              const len = frameBuf.readUInt32BE(1);
              if (frameBuf.length < 5 + len) break;
              const payload = Buffer.from(frameBuf.subarray(5, 5 + len));
              frameBuf = frameBuf.subarray(5 + len);
              if (kind === 2) {
                if (packedIn && payload.length) door.copyInPayloads.push(payload);
                received.push(packedIn && payload.length ? refUnpack(payload) : payload);
              } else if (kind === 3) {
                inputEnded = true;
              }
            }
            if (chunkState === 'done') {
              if (inputEnded && door.copyInMode === 'verify') {
                const full = Buffer.concat(received);
                const digest = sha(door.copyInWrongDigest ? Buffer.concat([full, Buffer.from('x')]) : full);
                out.write(frame(6, Buffer.from(JSON.stringify({ size: full.length, sha256: digest }))));
              }
              return chunkBuf;
            }
            return undefined;
          };
          const initial = feedChunked(buffered);
          buffered = Buffer.alloc(0);
          if (initial === 'closed') return;
          if (initial === undefined) {
            activeChunked = feedChunked;
            return;
          }
          buffered = initial;
          continue;
        }
        const length = Number(/\r\nContent-Length: (\d+)/i.exec(`\r\n${head}`)?.[1] ?? 0);
        if (buffered.length < headEnd + 4 + length) return;
        const raw = Buffer.from(buffered.subarray(headEnd + 4, headEnd + 4 + length));
        buffered = buffered.subarray(headEnd + 4 + length);
        const inBody = headers['content-type'] === 'application/x-amber-frames';
        const framed = inBody ? bodyFrames(raw) : undefined;
        const body = framed ? framed.start : raw.length ? JSON.parse(raw.toString('utf8')) as Record<string, unknown> : {};
        const out: StreamOut = inBody
          ? chunkedOut(socket)
          : { write: (data) => socket.write(data), end: (data) => (data ? socket.end(data) : socket.end()) };
        onSocket += 1;
        door.requests.push({ method, target, body, headers });
        const streamOp = /\/(exec|copy-in|copy-out)$/.exec(target)?.[1];
        if (inBody && streamOp && !door.framesInBody) {
          // A Door older than PLC-22 passes the request on, and the service asks for a switch to frames.
          prove();
          const json = JSON.stringify({
            error: {
              code: 'usage',
              message: `${streamOp} streams frames: send \`Connection: Upgrade\` and \`Upgrade: amber-frames\`, and send no frame before the 101`,
            },
          });
          socket.write(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`);
          continue;
        }
        if (streamOp && door.streamRefusals?.length) {
          prove();
          const moved = door.streamRefusals.shift() === 'moved';
          const json = JSON.stringify(moved
            ? { error: { code: 'moved', message: 'The sandbox moved.' } }
            : { error: { code: 'usage', message: `${streamOp} streams frames: send \`Connection: Upgrade\` and \`Upgrade: amber-frames\`, and send no frame before the 101` } });
          const status = moved ? '409 Conflict' : '400 Bad Request';
          socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
          return;
        }
        if (streamOp && door.refuseCompression && 'compression' in body) {
          prove();
          const op = streamOp === 'copy-in' ? 'copyIn' : 'copyOut';
          const json = JSON.stringify({ error: { code: 'usage', message: `${op} does not take "compression"; it takes path, user` } });
          const connection = door.refuseCompression === 'close' ? 'close' : 'keep-alive';
          const text = `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: ${connection}\r\n\r\n${json}`;
          if (connection === 'close') {
            socket.end(text);
            return;
          }
          socket.write(text);
          continue;
        }
        if (method === 'POST' && target === '/v1/sessions') {
          if (socketSessionBound) {
            prove();
            const conflict = JSON.stringify({ error: { code: 'usage', message: 'this connection already holds a bound session' } });
            socket.write(`HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(conflict)}\r\nConnection: close\r\n\r\n${conflict}`);
            continue;
          }
          const pass = /\r\nAuthorization: AmberPass (\S+)/i.exec(head)?.[1] ?? '';
          if (door.singleUsePasses && spent.has(pass)) {
            prove();
            socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
            continue;
          }
          spent.add(pass);
          if (door.dropReusedSession && onSocket > 1) {
            door.dropReusedSession = false;
            socket.destroy();
            return;
          }
          if (door.hangSessions) {
            return;
          }
          const reply = () => {
            prove();
            socketSessionBound = true;
            const said = saysZstd('session');
            const json = 'copy_zstd' in said ? JSON.stringify({ data: { session_id: 'sess_aaaaaaaaaaaaaaaa', ...said } }) : '';
            socket.write(`HTTP/1.1 201 Created\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`);
          };
          if (door.sessionDelayMs) setTimeout(reply, door.sessionDelayMs);
          else reply();
        } else if (method === 'POST' && target === '/v1/boxes' && door.dropReusedCreate && onSocket > 1) {
          door.dropReusedCreate = false;
          const inlinePass = headers['x-amber-session-pass'];
          if (inlinePass) spent.add(inlinePass);
          socket.destroy();
          return;
        } else if (method === 'POST' && target === '/v1/boxes' && door.refuseCreates > 0) {
          door.refuseCreates -= 1;
          prove();
          const json = JSON.stringify({ error: { code: door.refuseCode, message: 'The volume cannot be attached here now.' } });
          socket.write(`HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`);
        } else if (method === 'POST' && target === '/v1/boxes') {
          // A create pass that names its box (`create-pass:<id>`) makes that box, as a fork pass does.
          const named = /^AmberPass create-pass:(box_[a-z2-7]{16})$/.exec(headers.authorization ?? '')?.[1];
          const id = named ?? door.createBoxIds?.[createBoxIndex++] ?? door.createBoxId;
          const reply = () => {
            prove();
            const inlinePass = headers['x-amber-session-pass'];
            let boundHeader = '';
            if (door.bindSessionOnCreate && inlinePass && (!door.singleUsePasses || !spent.has(inlinePass))) {
              spent.add(inlinePass);
              socketSessionBound = true;
              boundHeader = 'X-Amber-Session-Bound: 1\r\n';
            }
            door.boxStates.set(id, 'running');
            const json = JSON.stringify({
              data: {
                id,
                state: 'running',
                ...(typeof body.name === 'string' ? { name: body.name } : {}),
                ...(door.confirmPersonOnCreate && body.person ? { person: body.person } : {}),
                ...(door.forkBatch ? { fork_batch: true } : {}),
                ...saysZstd('create'),
              },
            });
            const connection = door.closeOnCreate ? 'close' : 'keep-alive';
            socket.write(`HTTP/1.1 201 Created\r\n${boundHeader}Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: ${connection}\r\n\r\n${json}`);
            if (door.closeOnCreate) socket.end();
          };
          if (door.createDelayMs) setTimeout(reply, door.createDelayMs);
          else reply();
        } else if (method === 'POST' && /^\/v1\/boxes\/box_[a-z2-7]{16}\/fork-batch$/.test(target)) {
          prove();
          const refusal = door.forkBatchRefusal;
          if (refusal === 'close') {
            socket.destroy();
            return;
          }
          let json: string;
          let status = '200 OK';
          if (refusal) {
            const error = {
              code: refusal.code, message: 'the host refused the batch', fix: 'check the children', retryable: false,
              ...(refusal.started !== undefined ? { data: { started: refusal.started } } : {}),
            };
            json = JSON.stringify({ error });
            status = `${refusal.status} Refused`;
          } else {
            const forks = (body.forks as Array<{ fork_pass: string }>).map(({ fork_pass: pass }) => {
              const id = pass.split(':')[1] ?? CHILD_ID;
              const refused = door.forkBatchErrors?.get(id);
              if (refused) return { id, status: refused.status, error: { code: refused.code, message: 'the host refused this fork' } };
              door.boxStates.set(id, 'running');
              return { id, status: 201, data: { id, state: 'running', ...(door.forkBatch ? { fork_batch: true } : {}), ...saysZstd('create') } };
            });
            json = JSON.stringify({ data: { forks } });
          }
          const answer = () => socket.write(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`);
          if (door.holdForkReply) door.holdForkReply(answer);
          else if (door.forkBatchDelayMs) setTimeout(answer, door.forkBatchDelayMs);
          else answer();
        } else if (method === 'POST' && /^\/v1\/boxes\/box_[a-z2-7]{16}\/fork$/.test(target)) {
          prove();
          const inlinePass = headers['x-amber-session-pass'];
          let boundHeader = '';
          if (door.bindSessionOnCreate && inlinePass && (!door.singleUsePasses || !spent.has(inlinePass))) {
            spent.add(inlinePass);
            socketSessionBound = true;
            boundHeader = 'X-Amber-Session-Bound: 1\r\n';
          }
          const forkedId = /^AmberPass fork-pass:(box_[a-z2-7]{16})$/.exec(headers.authorization ?? '')?.[1] ?? CHILD_ID;
          door.boxStates.set(forkedId, 'running');
          const json = JSON.stringify({
            data: {
              id: forkedId,
              state: 'running',
              ...(typeof body.name === 'string' ? { name: body.name } : {}),
              ...(door.forkBatch ? { fork_batch: true } : {}),
              ...saysZstd('create'),
            },
          });
          const answer = () => { socket.write(`HTTP/1.1 201 Created\r\n${boundHeader}Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`); };
          if (door.holdForkReply) door.holdForkReply(answer);
          else answer();
        } else if (method === 'DELETE' && /^\/v1\/boxes\/box_[a-z2-7]{16}$/.test(target)) {
          prove();
          if (door.hangDelete) return;
          const answer = () => {
            door.deletesAnswered += 1;
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n');
          };
          if (door.deleteDelayMs) setTimeout(answer, door.deleteDelayMs);
          else answer();
        } else if (door.requireBoundSession && !socketSessionBound) {
          prove();
          socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        } else if (method === 'GET' && /^\/v1\/boxes\/box_[a-z2-7]{16}$/.test(target)) {
          prove();
          const boxTargetId = target.split('/')[3];
          const state = door.boxStates.get(boxTargetId) ?? 'running';
          const data = door.boxGetData
            ? door.boxGetData(boxTargetId, state)
            : { id: boxTargetId, state, created_at: '2026-12-10T00:00:00Z' };
          const json = JSON.stringify({ data });
          const connection = door.boxGetReplyEnding === 'close' ? 'close' : 'keep-alive';
          const extra = door.boxGetReplyEnding === 'extra-bytes' ? 'unexpected data' : '';
          socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: ${connection}\r\n\r\n${json}${extra}`);
          if (door.boxGetReplyEnding === 'close') socket.end();
        } else if (method === 'POST' && /^\/v1\/boxes\/box_[a-z2-7]{16}\/(pause|resume)$/.test(target)) {
          prove();
          const [, , , boxTargetId, action] = target.split('/');
          const state = action === 'pause' ? 'suspended' : 'running';
          door.boxStates.set(boxTargetId, state);
          const json = JSON.stringify({ data: { id: boxTargetId, state } });
          socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: keep-alive\r\n\r\n${json}`);
        } else if (target === `/v1/boxes/${BOX_ID}/copy-out`) {
          upgraded = serveCopyOut(socket, out, body) && !inBody;
        } else if (/^\/v1\/boxes\/box_[a-z2-7]{16}\/copy-in$/.test(target)) {
          door.onCopyIn?.();
          upgraded = !inBody;
          out.write(SWITCH);
          const packedIn = body.compression === 'zstd';
          if (door.copyInMode === 'verify' && framed) {
            door.copyInChunks += 1;
            if (packedIn) door.copyInPayloads.push(...framed.pieces);
            const input = packedIn ? Buffer.concat(framed.pieces.map(refUnpack)) : framed.input;
            const digest = sha(door.copyInWrongDigest ? Buffer.concat([input, Buffer.from('x')]) : input);
            out.write(frame(6, Buffer.from(JSON.stringify({ size: input.length, sha256: digest }))));
          } else if (door.copyInMode === 'verify') {
            let rx = Buffer.alloc(0);
            const received: Buffer[] = [];
            socket.on('data', (frameChunk: Buffer) => {
              door.copyInChunks += 1;
              rx = Buffer.concat([rx, frameChunk]);
              while (rx.length >= 5) {
                const kind = rx[0];
                const len = rx.readUInt32BE(1);
                if (rx.length < 5 + len) return;
                const payload = Buffer.from(rx.subarray(5, 5 + len));
                rx = rx.subarray(5 + len);
                if (kind === 2) {
                  if (packedIn && payload.length) door.copyInPayloads.push(payload);
                  received.push(packedIn && payload.length ? refUnpack(payload) : payload);
                } else if (kind === 3) {
                  const full = Buffer.concat(received);
                  const digest = sha(door.copyInWrongDigest ? Buffer.concat([full, Buffer.from('x')]) : full);
                  socket.write(frame(6, Buffer.from(JSON.stringify({ size: full.length, sha256: digest }))));
                  return;
                }
              }
            });
          }
        } else if (/^\/v1\/boxes\/box_[a-z2-7]{16}\/exec$/.test(target)) {
          upgraded = !inBody;
          out.write(SWITCH);
          for (const text of door.execStdout) out.write(frame(4, Buffer.from(text)));
          const end = () => out.write(frame(6, Buffer.from(JSON.stringify(door.execEnd))));
          if (door.execDelayMs) setTimeout(end, door.execDelayMs);
          else end();
        }
      }
    });
  });
  door.port = port;
  return door;
}

function doorClient(
  door: FakeDoor,
  dependencies: Record<string, unknown> = {},
  timeout?: number,
  prewarmSessions = 0,
): AmberClient {
  const signed = signedPlacement(door.port);
  return new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, timeout, prewarmSessions }, {
    siteRequest: async (method, target) => {
      if (method === 'POST' && target === '/api/v1/sandboxes') {
        return { placement_token: signed.token, create_pass: 'create', session_pass: 'session', sandbox: { id: BOX_ID } };
      }
      if (method === 'DELETE') return { placement_token: signed.token, delete_pass: 'delete' };
      return { placement_token: signed.token, session_pass: 'session', sandbox: { id: BOX_ID } };
    },
    copyRetryDelaysMs: [0, 0, 0],
    ...dependencies,
  });
}

function offsetsAsked(door: FakeDoor): Array<unknown> {
  return door.requests.filter((request) => request.target.endsWith('/copy-out')).map((request) => request.body.offset);
}

describe('Amber command timeouts', () => {
  it('sends whole positive timeouts, and reads zero or less as no timeout', async () => {
    const door = await fakeDoor({ execEnd: { timed_out: true, duration_ms: 2_000 } });
    const client = doorClient(door);
    expect((await client.exec(BOX_ID, 'sleep 10', { timeoutMs: 2_000 })).exitCode).toBe(124);
    await client.exec(BOX_ID, 'true', { timeoutMs: 2_400.2 });
    await client.exec(BOX_ID, 'true', { timeoutMs: 0 });
    await client.exec(BOX_ID, 'true', { timeoutMs: -5 });
    await client.exec(BOX_ID, 'true');
    const sent = door.requests.filter((request) => request.target.endsWith('/exec')).map((request) => request.body);
    expect(sent.map((body) => body.timeout_ms)).toEqual([2_000, 2_401, undefined, undefined, undefined]);
    expect(sent.every((body, index) => index < 2 || !('timeout_ms' in body))).toBe(true);
  });

  it('lets a command with no timeout run past the client timeout', async () => {
    const door = await fakeDoor({ execDelayMs: 600 });
    expect((await doorClient(door, {}, 200).exec(BOX_ID, 'sleep 0.6')).exitCode).toBe(0);
    expect((await doorClient(door, {}, 200).exec(BOX_ID, 'sleep 0.6', { timeoutMs: 0 })).exitCode).toBe(0);
  });

  it('rejects a command with the error its output callback threw, and closes the stream', async () => {
    const door = await fakeDoor({ execStdout: ['one', 'two'], execDelayMs: 200 });
    const broke = new Error('caller callback broke');
    const seen: string[] = [];
    const run = doorClient(door).exec(BOX_ID, 'echo', {
      onStdout: (text) => {
        seen.push(text);
        throw broke;
      },
    });
    await expect(run).rejects.toBe(broke);
    expect(seen).toHaveLength(1);
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('gives up a command whose stream goes silent', async () => {
    const door = await fakeDoor({ execDelayMs: 1_000 });
    await expect(doorClient(door, { stallTimeoutMs: 300 }).exec(BOX_ID, 'sleep 1'))
      .rejects.toMatchObject({ code: 'stream_stalled' });
  });
});

describe('Amber downloads that survive a broken stream', () => {
  it('resumes a broken download where it broke', async () => {
    const door = await fakeDoor({ faults: [{ dropAfter: 65_536 }] });
    expect((await doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
    const asked = door.requests.filter((request) => request.target.endsWith('/copy-out')).map((request) => request.body);
    expect(asked).toEqual([
      { path: '/home/agent/out.bin' },
      { path: '/home/agent/out.bin', offset: 65_536, prefix_sha256: sha(DATA.subarray(0, 65_536)) },
    ]);
  });

  it.each(['old_host', 'old_agent'] as const)('gets the whole file again, and asks no more resumes, from an %s', async (mode) => {
    const door = await fakeDoor({ mode, faults: [{ dropAfter: 65_536 }, {}, { dropAfter: 32_768 }] });
    expect((await doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
    expect(offsetsAsked(door)).toEqual([undefined, 65_536, undefined, undefined]);
  });

  it.each(['code', 'copy_failed'] as const)('copies a file that changed again from byte 0 (%s)', async (mismatchShape) => {
    const door = await fakeDoor({ mismatchShape, faults: [{ dropAfter: 65_536 }, { replaceWith: CHANGED }] });
    expect((await doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).equals(CHANGED)).toBe(true);
    expect(offsetsAsked(door)).toEqual([undefined, 65_536, undefined]);
  });

  it('takes a whole-file stream whose End says it began at byte 0', async () => {
    const door = await fakeDoor({ fullEndOffset: 0 });
    expect((await doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
  });

  it('refuses a stream asked from byte 0 whose End says it began later', async () => {
    const door = await fakeDoor({ fullEndOffset: 4_096 });
    await expect(doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin'))
      .rejects.toThrow('Amber copy-out integrity check failed');
    expect(offsetsAsked(door)).toEqual([undefined]);
  });

  it('copies again when the host ends a first stream with service_restarting', async () => {
    const door = await fakeDoor({ faults: [{ endError: 'service_restarting' }] });
    expect((await doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
    expect(offsetsAsked(door)).toEqual([undefined, undefined]);
  });

  it('resumes when the host ends a resumed stream with service_restarting', async () => {
    const door = await fakeDoor({ faults: [{ dropAfter: 65_536 }, { endError: 'service_restarting', endErrorAfter: 16_384 }] });
    expect((await doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
    expect(offsetsAsked(door)).toEqual([undefined, 65_536, 81_920]);
  });

  it('gives up at once on an End error that is not a restart', async () => {
    const door = await fakeDoor({ faults: [{ endError: 'copy_failed', endErrorAfter: 16_384 }] });
    await expect(doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).rejects.toMatchObject({ code: 'copy_failed' });
    expect(offsetsAsked(door)).toEqual([undefined]);
  });

  it('does not start again when a resumed copy fails for another reason', async () => {
    const door = await fakeDoor({ faults: [{ dropAfter: 65_536 }, { replaceWith: null }] });
    await expect(doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).rejects.toMatchObject({ code: 'copy_failed' });
    expect(offsetsAsked(door)).toEqual([undefined, 65_536]);
  });

  it('gives up after four streams in all, whether they resume or start again', async () => {
    const drop = { dropAfter: 16_384 };
    const door = await fakeDoor({
      faults: [drop, { replaceWith: CHANGED }, drop, { replaceWith: DATA }, drop, { replaceWith: CHANGED }, drop],
    });
    await expect(doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).rejects.toMatchObject({ code: 'prefix_mismatch' });
    expect(offsetsAsked(door)).toEqual([undefined, 16_384, undefined, 16_384]);
  });

  it('gives up after four broken streams', async () => {
    const door = await fakeDoor({ faults: Array(4).fill({ dropAfter: 16_384 }) });
    await expect(doorClient(door).copyOut(BOX_ID, '/home/agent/out.bin')).rejects.toMatchObject({ code: 'stream_dropped' });
    expect(offsetsAsked(door)).toEqual([undefined, 16_384, 32_768, 49_152]);
  });

  it('drops a silent stream and resumes it', async () => {
    const door = await fakeDoor({ faults: [{ stallAfter: 32_768 }] });
    const began = Date.now();
    expect((await doorClient(door, { stallTimeoutMs: 300 }).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
    expect(Date.now() - began).toBeLessThan(4_000);
    expect(offsetsAsked(door)).toEqual([undefined, 32_768]);
  });

  it('raises when every stream stays silent, instead of hanging', async () => {
    const door = await fakeDoor({ faults: Array(4).fill({ stallAfter: 0 }) });
    await expect(doorClient(door, { stallTimeoutMs: 200 }).copyOut(BOX_ID, '/home/agent/out.bin'))
      .rejects.toMatchObject({ code: 'stream_stalled' });
    expect(offsetsAsked(door)).toHaveLength(4);
  });

  it('counts keepalive frames as signs of life', async () => {
    const door = await fakeDoor({ faults: [{ quietAfter: 16_384, quietForMs: 1_200, keepaliveEveryMs: 100 }] });
    expect((await doorClient(door, { stallTimeoutMs: 300 }).copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
    expect(offsetsAsked(door)).toEqual([undefined]);
  });

  it('drops a silent upload instead of hanging', async () => {
    const door = await fakeDoor();
    await expect(doorClient(door, { stallTimeoutMs: 300 }).copyIn(BOX_ID, '/home/agent/in.bin', Buffer.from('x')))
      .rejects.toMatchObject({ code: 'stream_stalled' });
  });

  it('turns on TCP_NODELAY and TCP keepalive for every Door socket', async () => {
    const noDelay = vi.spyOn(net.Socket.prototype, 'setNoDelay');
    const keepAlive = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
    const { port } = await listen();
    const socket = await connectPinnedDoor(placement(port));
    socket.destroy();
    expect(noDelay).toHaveBeenCalledWith(true);
    expect(keepAlive).toHaveBeenCalledWith(true, 15_000);
    noDelay.mockRestore();
    keepAlive.mockRestore();
  });

  it('coalesces upload frames with INPUT_END and verifies large multi-batch copy-in and copy-out streams', async () => {
    const door = await fakeDoor({ copyInMode: 'verify' });
    const client = doorClient(door);
    const small = Buffer.alloc(40 * 1024, 0x61);
    await client.copyIn(BOX_ID, '/tmp/small.bin', small);
    const large = Buffer.alloc(700 * 1024, 0x62);
    await client.copyIn(BOX_ID, '/tmp/large.bin', large);
    // Download a 200 KiB payload through the O(1) chunk-queue FrameDecoder.
    const downloaded = await client.copyOut(BOX_ID, '/home/agent/out.bin');
    expect(downloaded.equals(DATA)).toBe(true);
    client.close();
  });

  it('hashes an upload batch by batch from the bytes that went to the socket, each byte once, and checks the End against it', async () => {
    const door = await fakeDoor({ copyInMode: 'verify' });
    const client = doorClient(door);
    const hashes = Object.getPrototypeOf(createHash('sha256')) as { update: (...args: unknown[]) => unknown };
    const original = hashes.update;
    const update = vi.spyOn(hashes, 'update');
    try {
      for (const size of [40 * 1024, 32 * 1024 * 1024]) {
        const data = Buffer.allocUnsafe(size);
        for (let i = 0; i < size; i += 1) data[i] = i % 251;
        door.copyInChunks = 0;
        // Each piece the client hashed once the Door got the copy-in, whether it was read from `data` itself, and the
        // frames the Door had then. The session's own hashing comes before.
        let asked = false;
        door.onCopyIn = () => {
          asked = true;
        };
        const seen: Array<{ piece: Buffer; fromData: boolean; framesAtDoor: number }> = [];
        update.mockImplementation(function (this: unknown, ...args: unknown[]) {
          const piece = args[0];
          if (asked && Buffer.isBuffer(piece)) seen.push({ piece, fromData: piece.buffer === data.buffer, framesAtDoor: door.copyInChunks });
          return original.apply(this, args);
        });
        await client.copyIn(BOX_ID, '/tmp/up.bin', data);
        // Each byte is hashed once, in order, and all of them are: from the bytes made for the socket, not from `data`.
        expect(seen.some((each) => each.fromData)).toBe(false);
        expect(Buffer.concat(seen.map((each) => each.piece)).equals(data)).toBe(true);
        if (size > 64 * 1024) {
          // The large file is hashed in batches, and its end only after the Door had read frames of it.
          expect(seen.length).toBeGreaterThan(1);
          expect(seen.at(-1)!.framesAtDoor).toBeGreaterThan(0);
        } else {
          // A stream in a request body is hashed whole once the Door took it.
          expect(seen).toHaveLength(1);
        }
      }
    } finally {
      door.onCopyIn = undefined;
      update.mockRestore();
      client.close();
    }
  });

  it('checks a copy-in against the bytes that went, when the caller changes its buffer during the call', async () => {
    const door = await fakeDoor({ copyInMode: 'verify' });
    const client = doorClient(door);
    try {
      for (const size of [40 * 1024, 2 * 1024 * 1024]) {
        const data = Buffer.alloc(size, 0x65);
        door.onCopyIn = () => data.fill(0x66);
        await expect(client.copyIn(BOX_ID, '/tmp/up.bin', data)).resolves.toBeUndefined();
      }
    } finally {
      door.onCopyIn = undefined;
      client.close();
    }
  });

  it('fails a copy-in whose End reports the digest of other bytes, in a body and in frames', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyInWrongDigest: true });
    const client = doorClient(door);
    try {
      for (const size of [1024, 2 * 1024 * 1024]) {
        await expect(client.copyIn(BOX_ID, '/tmp/up.bin', Buffer.alloc(size, 0x64)))
          .rejects.toThrow('Amber copy-in integrity check failed');
      }
    } finally {
      client.close();
    }
  });
});

describe('Amber Door connections', () => {
  it('runs the first command on the socket that made the sandbox, and the next one too after a stream in a body', async () => {
    for (const framesInBody of [true, false]) {
      const door = await fakeDoor({ framesInBody });
      const client = doorClient(door);
      const sandbox = await client.create({ network: 'none' });
      expect(door.requests.find((request) => request.target === '/v1/boxes')?.body.network).toBe('none');
      await sandbox.exec('true');
      expect(door.connections).toBe(1);
      await sandbox.exec('true');
      // A switch to frames uses up its socket. A stream in a body leaves it for the next request (PLC-22).
      expect(door.connections).toBe(framesInBody ? 1 : 2);
      client.close();
    }
  });

  it('sends a small stream with its frames in the body, and keeps its socket and session for the next request', async () => {
    const door = await fakeDoor({ execStdout: ['one ', 'two'], copyInMode: 'verify' });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      const first = await sandbox.exec('echo one two', { env: { A: '1' } });
      expect(first).toMatchObject({ stdout: 'one two', exitCode: 0 });
      await sandbox.copyIn('/home/agent/small.txt', Buffer.from('small'));
      expect((await sandbox.copyOut('/home/agent/out.bin')).equals(DATA)).toBe(true);
      await sandbox.pause();
      await sandbox.exec('true');
      expect(door.connections).toBe(1);
      expect(door.requests.filter(({ target }) => target === '/v1/sessions')).toHaveLength(1);
      const streams = door.requests.filter(({ target }) => /\/(exec|copy-in|copy-out)$/.test(target));
      expect(streams).toHaveLength(4);
      for (const { headers } of streams) {
        expect(headers['content-type']).toBe('application/x-amber-frames');
        expect(headers).not.toHaveProperty('upgrade');
      }
      expect(streams[0].body).toEqual({ argv: ['sh', '-c', 'echo one two'], env: { A: '1' } });
    } finally {
      client.close();
    }
  });

  it('streams large uploads over keep-alive chunked POST on HOST-F Doors, falls back cleanly on 400/413 pre-HOST-F Doors, and switches on pre-PLC-22 Doors', async () => {
    const hostF = await fakeDoor({ copyInMode: 'verify', bindSessionOnCreate: true });
    const hostFClient = doorClient(hostF);
    try {
      const sandbox = await hostFClient.create();
      const first = Buffer.alloc(128 * 1024, 7);
      const second = randomBytes(300 * 1024);
      await sandbox.copyIn('/home/agent/big-1.bin', first);
      await sandbox.copyIn('/home/agent/big-2.bin', second);
      expect((await sandbox.exec('true')).exitCode).toBe(0);
      const copies = hostF.requests.filter(({ target }) => target.endsWith('/copy-in'));
      expect(copies).toHaveLength(2);
      for (const copy of copies) {
        expect(copy.headers['content-type']).toBe('application/x-amber-frames');
        expect(copy.headers['transfer-encoding']).toBe('chunked');
        expect(copy.headers).not.toHaveProperty('upgrade');
        expect(copy.headers).not.toHaveProperty('content-length');
      }
      expect(hostF.connections).toBe(1);
      expect(amberTestHooks.clientState(hostFClient).chunkedFrameDoors).toBe(1);
    } finally {
      hostFClient.close();
    }

    for (const mode of [false, 413] as const) {
      const preHostF = await fakeDoor({ copyInMode: 'verify', chunkedFramesInBody: mode });
      const preClient = doorClient(preHostF);
      try {
        const sandbox = await preClient.create();
        await sandbox.copyIn('/home/agent/big-a.bin', Buffer.alloc(96 * 1024, 3));
        await sandbox.copyIn('/home/agent/big-b.bin', Buffer.alloc(96 * 1024, 4));
        expect((await sandbox.exec('true')).exitCode).toBe(0);
        const copies = preHostF.requests.filter(({ target }) => target.endsWith('/copy-in'));
        expect(copies.map(({ headers }) => headers.upgrade ?? headers['transfer-encoding'])).toEqual([
          'chunked',
          'amber-frames',
          'amber-frames',
        ]);
        // Small PLC-22 operations still use unary framesInBody on the keep-alive session.
        const execReq = preHostF.requests.find(({ target }) => target.endsWith('/exec'));
        expect(execReq?.headers['content-type']).toBe('application/x-amber-frames');
        expect(execReq?.headers).not.toHaveProperty('upgrade');
        expect(amberTestHooks.clientState(preClient).noChunkedFrameDoors).toBe(1);
      } finally {
        preClient.close();
      }
    }

    // 10 concurrent large uploads against a pre-HOST-F Door send only 1 single-flight chunked probe.
    const burstPreHostF = await fakeDoor({ copyInMode: 'verify', chunkedFramesInBody: 413, singleUsePasses: true });
    const burstSigned = signedPlacement(burstPreHostF.port);
    let burstPassSeq = 0;
    const burstClient = new AmberClient({ apiKey: 'test', passPubkeys: burstSigned.keys, prewarmSessions: 0 }, {
      siteRequest: async (_method, target) => {
        const asked = Number(new URL(target, 'https://site.test').searchParams.get('sessions') ?? 1);
        const passes = Array.from({ length: asked }, () => `burst-pass-${++burstPassSeq}`);
        return {
          placement_token: burstSigned.token,
          sandbox: { id: BOX_ID, state: 'running' },
          session_pass: passes[0],
          session_passes: passes,
        };
      },
    });
    try {
      const payload = Buffer.alloc(96 * 1024, 9);
      await Promise.all(Array.from({ length: 10 }, (_, idx) => burstClient.copyIn(BOX_ID, `/tmp/b-${idx}.bin`, payload)));
      const copyReqs = burstPreHostF.requests.filter(({ target }) => target.endsWith('/copy-in'));
      expect(copyReqs.filter(({ headers }) => headers['transfer-encoding'] === 'chunked')).toHaveLength(1);
      expect(copyReqs.filter(({ headers }) => headers.upgrade === 'amber-frames')).toHaveLength(10);
    } finally {
      burstClient.close();
    }

    const older = await fakeDoor({ framesInBody: false, execStdout: ['old'] });
    const olderClient = doorClient(older);
    try {
      const sandbox = await olderClient.create();
      expect((await sandbox.exec('echo old')).stdout).toBe('old');
      expect((await sandbox.exec('echo old')).stdout).toBe('old');
      const execs = older.requests.filter(({ target }) => target.endsWith('/exec'));
      // The first stream asks once with frames in the body, is told to switch, and switches on the same socket.
      expect(execs.map(({ headers }) => headers.upgrade ?? headers['content-type'])).toEqual([
        'application/x-amber-frames',
        'amber-frames',
        'amber-frames',
      ]);
      expect(older.connections).toBe(2);
    } finally {
      olderClient.close();
    }
  });

  it('preserves unbound host-keyed Door sockets across destroy and closes them on client.close()', async () => {
    const door = await fakeDoor();
    const client = doorClient(door);
    const kept = vi.spyOn(AmberClient.prototype as unknown as { keepDoor: () => void }, 'keepDoor');
    try {
      const unused = await client.create();
      expect(door.open).toBe(1);
      expect(kept).toHaveBeenCalledTimes(1);
      await unused.destroy();
      await vi.waitFor(() => expect(door.deletesAnswered).toBe(1));
      // DELETE reuses the warm unbound create socket and returns it to `#idleDoors` for the next sandbox on this host.
      expect(door.connections).toBe(1);
      expect(kept).toHaveBeenCalledTimes(2);
      expect(door.open).toBe(1);
      const used = await client.create();
      await used.exec('true');
      expect(door.connections).toBe(1);
      await used.destroy();
      await vi.waitFor(() => expect(door.requests.filter((request) => request.method === 'DELETE' && request.target === `/v1/boxes/${BOX_ID}`)).toHaveLength(2));
      expect(door.connections).toBe(2);
      expect(door.open).toBe(1);
    } finally {
      kept.mockRestore();
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('reuses a pooled unbound Door socket for DELETE and parks it for subsequent creates on the same host', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async (method) => (method === 'DELETE'
        ? { placement_token: signed.token, delete_pass: 'delete' }
        : { placement_token: signed.token, create_pass: 'create', sandbox: { id: BOX_ID } }),
    });
    try {
      const sandbox = await client.create();
      expect(door.open).toBe(1);
      await sandbox.destroy();
      await vi.waitFor(() => expect(door.deletesAnswered).toBe(1));
      expect(door.connections).toBe(1);
      expect(door.open).toBe(1);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('keeps the unbound idle create socket across destroy when the site sends no host delete, until client.close()', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async (method) => (method === 'DELETE'
        ? {}
        : { placement_token: signed.token, create_pass: 'create', session_pass: 'session', sandbox: { id: BOX_ID } }),
    });
    try {
      const sandbox = await client.create();
      expect(door.open).toBe(1);
      await sandbox.destroy();
      expect(door.open).toBe(1);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('reuses warm Door TLS sockets across 5 sequential 1-RTT create -> exec -> destroy sandboxes and lets Node exit cleanly', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => trackedBoxId(4_100 + i));
    const door = await fakeDoor({ bindSessionOnCreate: true, singleUsePasses: true, createBoxIds: ids });
    let createIdx = 0;
    const keys = signedPlacement(door.port).keys;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions: 0 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          const id = ids[createIdx++]!;
          return {
            placement_token: signedPlacement(door.port, id).token,
            create_pass: `create-pass:${id}`,
            session_pass: `sess-${id}`,
            sandbox: { id, state: 'placing' },
          };
        }
        const id = decodeURIComponent(target.split('/').pop()!);
        return {
          placement_token: signedPlacement(door.port, id).token,
          delete_pass: `del-${id}`,
        };
      },
    });
    try {
      for (let i = 0; i < ids.length; i += 1) {
        const sb = await client.create();
        expect(amberTestHooks.clientState(client).idleDoors).toBe(0);
        expect((await sb.exec('true')).exitCode).toBe(0);
        await sb.destroy();
        await vi.waitFor(() => expect(amberTestHooks.clientState(client).idleDoors).toBe(1));
      }
      // Sandbox 1 dialed 1 foreground create socket; each destroy's background DELETE parked a warm unbound socket that
      // the next sandbox's 1-RTT `POST /v1/boxes` + `X-Amber-Session-Pass` consumed directly (0 foreground create dials
      // on sandboxes 2..5, 6 total TLS connections instead of 10, and 0 `/v1/sessions` round trips).
      expect(door.connections).toBe(6);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('fetches a new session pass when a dropped pooled socket may have spent the first', async () => {
    const door = await fakeDoor({ dropReusedSession: true, singleUsePasses: true });
    const signed = signedPlacement(door.port);
    let passes = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async (method, target) => (method === 'POST' && target === '/api/v1/sandboxes'
        ? { placement_token: signed.token, create_pass: 'create', sandbox: { id: BOX_ID } }
        : { placement_token: signed.token, session_pass: `session-${passes++}`, sandbox: { id: BOX_ID } }),
    });
    const sandbox = await client.create();
    expect((await sandbox.exec('true')).exitCode).toBe(0);
    // The pooled socket spent session-0 and dropped, its replay got 401, and session-1 came from the site.
    expect(door.requests.filter((request) => request.target === '/v1/sessions')).toHaveLength(3);
    expect(passes).toBe(2);
  });

  it('marks the create session seed spent when a pooled create socket drops before replying and redials without X-Amber-Session-Bound', async () => {
    for (const prewarmSessions of [0, 1]) {
      const firstId = trackedBoxId(4_200 + prewarmSessions * 10);
      const secondId = trackedBoxId(4_201 + prewarmSessions * 10);
      const thirdId = trackedBoxId(4_202 + prewarmSessions * 10);
      const door = await fakeDoor({ bindSessionOnCreate: true, singleUsePasses: true });
      const keys = signedPlacement(door.port).keys;
      const ids = [firstId, secondId, thirdId];
      let createIdx = 0;
      let getPassSeq = 0;
      const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions }, {
        siteRequest: async (method, target) => {
          if (method === 'POST' && target === '/api/v1/sandboxes') {
            const id = ids[createIdx++]!;
            return {
              placement_token: signedPlacement(door.port, id).token,
              create_pass: `create-pass:${id}`,
              session_pass: `create-seed-${id}`,
              sandbox: { id, state: 'placing' },
            };
          }
          if (method === 'DELETE') {
            const id = decodeURIComponent(target.split('/').pop()!);
            return {
              placement_token: signedPlacement(door.port, id).token,
              delete_pass: `del-${id}`,
            };
          }
          const id = decodeURIComponent(target.split('?')[0]!.split('/').pop()!);
          return {
            placement_token: signedPlacement(door.port, id).token,
            session_pass: `fresh-seed-${id}-${++getPassSeq}`,
            sandbox: { id, state: 'running' },
          };
        },
      });
      try {
        // Park one warm unbound Door socket in `#idleDoors` via destroy's background DELETE.
        const first = await client.create();
        await first.destroy();
        await vi.waitFor(() => expect(amberTestHooks.clientState(client).idleDoors).toBe(1));

        // 1. Pooled create drops (`no_reply`) after spending `create-seed-${secondId}`, then succeeds on redial
        //    without `X-Amber-Session-Bound: 1`; `seed.used` is marked true so `exec` uses an unspent pass directly.
        door.dropReusedCreate = true;
        const second = await client.create();
        expect((await second.exec('true')).exitCode).toBe(0);
        expect(door.requests.filter((r) => r.target === '/v1/sessions').map((r) => r.headers.authorization)).toEqual([
          `AmberPass fresh-seed-${secondId}-1`,
        ]);

        // 2. Pooled create drops (`no_reply`) after spending `create-seed-${thirdId}`, then fails (409) on redial
        //    without `X-Amber-Session-Bound: 1`; a subsequent `exec` likewise fetches an unspent pass directly.
        await second.destroy();
        await vi.waitFor(() => expect(amberTestHooks.clientState(client).idleDoors).toBe(1));
        door.dropReusedCreate = true;
        door.refuseCreates = 1;
        await expect(client.create()).rejects.toMatchObject({ status: 409 });
        expect((await client.exec(thirdId, 'true')).exitCode).toBe(0);
        expect(door.requests.filter((r) => r.target === '/v1/sessions').map((r) => r.headers.authorization)).toEqual([
          `AmberPass fresh-seed-${secondId}-1`,
          `AmberPass fresh-seed-${thirdId}-2`,
        ]);
      } finally {
        client.close();
      }
      await vi.waitFor(() => expect(door.open).toBe(0));
    }
  });

  it('keeps at most 128 idle sockets to one Door host across all its boxes', async () => {
    const server = net.createServer((socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const client = new AmberClient({ apiKey: 'test' }, { siteRequest: vi.fn() });
    const keep = (client as unknown as { keepDoor(placement: unknown, socket: unknown): void }).keepDoor.bind(client);
    const placement = (sname: string, onPort = port) => ({
      kid: 'k', iat: 0, exp: 0, sid: 's', gen: 1, mid: 'm', sname, host: '127.0.0.1', port: onPort, pin: Buffer.alloc(32),
    });
    const connect = () => new Promise<net.Socket>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
    });
    const parked: net.Socket[] = [];
    for (let n = 0; n < 132; n += 1) {
      const socket = await connect();
      parked.push(socket);
      keep(placement(`box-${n}.door`), socket);
    }
    expect(parked.filter((socket) => !socket.destroyed)).toHaveLength(128);
    expect(parked.slice(0, 4).every((socket) => socket.destroyed)).toBe(true);
    // Another Door host has a budget of its own.
    const elsewhere = await connect();
    keep(placement('box-x.door', port + 1), elsewhere);
    expect(elsewhere.destroyed).toBe(false);
    expect(parked.filter((socket) => !socket.destroyed)).toHaveLength(128);
    for (const socket of [...parked, elsewhere]) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  it('shares the 128-socket budget per Door host across clients, but never their sockets', async () => {
    const server = net.createServer((socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    type Pool = { keepDoor(placement: unknown, socket: unknown): void; takeIdleDoor(placement: unknown): unknown };
    const first = new AmberClient({ apiKey: 'first' }, { siteRequest: vi.fn() }) as unknown as Pool;
    const second = new AmberClient({ apiKey: 'second' }, { siteRequest: vi.fn() }) as unknown as Pool;
    const placement = (sname: string) => ({
      kid: 'k', iat: 0, exp: 0, sid: 's', gen: 1, mid: 'm', sname, host: '127.0.0.1', port, pin: Buffer.alloc(32),
    });
    const connect = () => new Promise<net.Socket>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => resolve(socket));
    });
    const parked: net.Socket[] = [];
    for (const [name, client] of [['a', first], ['b', second]] as const) {
      for (let n = 0; n < 66; n += 1) {
        const socket = await connect();
        parked.push(socket);
        client.keepDoor(placement(`${name}-${n}.door`), socket);
      }
    }
    expect(parked.filter((socket) => !socket.destroyed)).toHaveLength(128);
    expect(parked.slice(0, 4).every((socket) => socket.destroyed)).toBe(true);
    // A socket taken for use leaves the budget, so parking one more closes nothing, least of all the one in use.
    expect(first.takeIdleDoor(placement('a-4.door'))).toBe(parked[4]);
    const extra = await connect();
    parked.push(extra);
    second.keepDoor(placement('b-66.door'), extra);
    expect(parked[4].destroyed).toBe(false);
    expect(parked.filter((socket) => !socket.destroyed)).toHaveLength(129);
    // A client never takes a socket that another client parked.
    expect(second.takeIdleDoor(placement('a-9.door'))).toBeUndefined();
    expect(first.takeIdleDoor(placement('a-9.door'))).toBe(parked[9]);
    for (const socket of parked) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  it('dials again once when a pooled socket ends before any reply', async () => {
    const door = await fakeDoor({ dropReusedSession: true });
    const sandbox = await doorClient(door).create();
    expect((await sandbox.exec('true')).exitCode).toBe(0);
    expect(door.connections).toBe(2);
    expect(door.requests.filter((request) => request.target === '/v1/sessions')).toHaveLength(2);
  });

  it('refuses a network option on a native fork before asking the site', async () => {
    const siteRequest = vi.fn();
    const client = new AmberClient({ apiKey: 'test' }, { siteRequest });
    await expect(client.fork(BOX_ID, { network: 'none' } as never))
      .rejects.toThrow("Amber forks keep their parent's network mode");
    expect(siteRequest).not.toHaveBeenCalled();
  });

  it('holds fresh dials to one Door to 24 until each is proven', async () => {
    // Each command takes longer than a short operation waits for a lane, so each binds a session of its own.
    const door = await fakeDoor({ sessionDelayMs: 40, execDelayMs: 600 });
    const client = doorClient(door);
    await Promise.all(Array.from({ length: 36 }, () => client.exec(BOX_ID, 'true')));
    expect(door.connections).toBe(36);
    expect(door.maxUnproven).toBeGreaterThan(6);
    expect(door.maxUnproven).toBeLessThanOrEqual(24);
  });

  it('shares one client across 100 separately-created equivalent provider configs', () => {
    const clients = new Set(Array.from({ length: 100 }, () => (
      amberProviderTestHooks.clientFor({ apiKey: 'burst-cache-test', network: 'public' })
    )));
    expect(clients.size).toBe(1);
  });

  it('keeps accessor configs out of the normalized client cache', () => {
    let reads = 0;
    const config = Object.defineProperties({}, {
      apiKey: {
        enumerable: true,
        get: () => {
          reads += 1;
          return reads <= 2 ? 'getter-key-a' : 'getter-key-b';
        },
      },
      siteUrl: { enumerable: true, value: 'https://getter-cache.example' },
    }) as AmberConfig;

    const accessorClient = amberProviderTestHooks.clientFor(config);
    expect(reads).toBe(2);
    expect(amberProviderTestHooks.clientFor({
      apiKey: 'getter-key-a',
      siteUrl: 'https://getter-cache.example',
    })).not.toBe(accessorClient);
    expect(amberProviderTestHooks.clientFor({
      apiKey: 'getter-key-b',
      siteUrl: 'https://getter-cache.example',
    })).not.toBe(accessorClient);
  });

  it('resolves an environment-backed config again after the API key rotates', () => {
    const previousKey = process.env.AMBER_API_KEY;
    const previousSite = process.env.AMBER_SITE_URL;
    const config = {};
    try {
      process.env.AMBER_SITE_URL = 'https://env-cache.example';
      process.env.AMBER_API_KEY = 'env-key-a';
      const first = amberProviderTestHooks.clientFor(config);
      process.env.AMBER_API_KEY = 'env-key-b';
      expect(amberProviderTestHooks.clientFor(config)).not.toBe(first);
    } finally {
      if (previousKey === undefined) delete process.env.AMBER_API_KEY;
      else process.env.AMBER_API_KEY = previousKey;
      if (previousSite === undefined) delete process.env.AMBER_SITE_URL;
      else process.env.AMBER_SITE_URL = previousSite;
    }
  });

  it('separates every security-relevant resolved config field in the client cache', () => {
    const base: AmberConfig = {
      apiKey: 'fields-key-a',
      siteUrl: 'https://fields-a.example',
      network: 'default',
      size: 'm',
      ttlSeconds: 123,
      prewarmSessions: 2,
      timeout: 4_321,
      passPubkeys: 'fields-pubkeys-a',
    };
    const configs: AmberConfig[] = [
      base,
      { ...base, siteUrl: 'https://fields-b.example' },
      { ...base, apiKey: 'fields-key-b' },
      { ...base, network: 'public' },
      { ...base, size: 'l' },
      { ...base, ttlSeconds: 124 },
      { ...base, prewarmSessions: 3 },
      { ...base, timeout: 4_322 },
      { ...base, passPubkeys: 'fields-pubkeys-b' },
      { ...base, person: null },
      { ...base, person: { name: 'amber', home: '/home/amber' } },
      { ...base, person: { name: 'rc', home: '/Users/rc' } },
      { ...base, person: { name: 'amber', home: '/workspace/amber' } },
    ];
    expect(new Set(configs.map((config) => amberProviderTestHooks.clientFor(config))).size).toBe(configs.length);
  });
});

describe('Amber session passes and lanes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * A client whose site answers `GET /api/v1/sandboxes/{id}` with new passes `pass-1`, `pass-2` and on. With
   * `?sessions=N` it gives N in `session_passes`, as the site does, unless `many` is false, as a site from before it.
   */
  function passClient(
    door: FakeDoor,
    answer: { many?: boolean; expiresAt?: () => number | undefined; gate?: () => Promise<void>; prewarmSessions?: number } = {},
  ) {
    const signed = signedPlacement(door.port);
    const gets: string[] = [];
    let n = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: answer.prewarmSessions ?? 0 }, {
      siteRequest: async (method, target) => {
        if (method !== 'GET') return {};
        gets.push(target);
        await answer.gate?.();
        const asked = new URL(target, 'https://site.test').searchParams.get('sessions');
        const many = asked !== null && answer.many !== false;
        const passes = Array.from({ length: many ? Number(asked) : 1 }, () => `pass-${++n}`);
        const expiresAt = answer.expiresAt ? answer.expiresAt() : Math.floor(Date.now() / 1_000) + 300;
        return {
          placement_token: signed.token,
          sandbox: { id: BOX_ID, state: 'running' },
          session_pass: passes[0],
          ...(many ? { session_passes: passes, ...(expiresAt === undefined ? {} : { session_pass_expires_at: expiresAt }) } : {}),
        };
      },
    });
    return { client, gets };
  }
  const binds = (door: FakeDoor) => door.requests.filter((r) => r.target === '/v1/sessions').map((r) => r.headers.authorization);
  const upload = Buffer.alloc(100 * 1024, 0x67);
  const uploads = (client: AmberClient, n: number) => Promise.all(Array.from({ length: n }, (_, i) => client.copyIn(BOX_ID, `/tmp/up${i}.bin`, upload)));

  it('asks the site once, with ?sessions=10, for 10 uploads that start together, and binds each with a pass of its own', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const { client, gets } = passClient(door);
    try {
      await uploads(client, 10);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=10`]);
      expect(binds(door)).toHaveLength(10);
      expect(new Set(binds(door)).size).toBe(10);
    } finally {
      client.close();
    }
  });

  /** Like `passClient`, on a Door already known to switch to frames so each upload consumes its session socket. */
  async function switchPassClient(
    door: FakeDoor,
    answer: { many?: boolean; expiresAt?: () => number | undefined; gate?: () => Promise<void>; prewarmSessions?: number } = {},
  ) {
    door.framesInBody = false;
    const built = passClient(door, answer);
    // Teach the client once that this Door predates PLC-22, then reset site/Door counters to test pass refills cleanly.
    const prevPrewarm = door.execEnd;
    door.execEnd = { exit_code: 0, duration_ms: 1 };
    await built.client.exec(BOX_ID, 'true');
    door.execEnd = prevPrewarm;
    await vi.waitFor(() => expect(amberTestHooks.clientState(built.client).activeBoxOps).toBe(0));
    built.gets.length = 0;
    door.requests.length = 0;
    return built;
  }

  it('reuses one bound session and one TLS connection across 16 sequential large uploads on a HOST-F Door', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const { client, gets } = passClient(door, { prewarmSessions: 0 });
    try {
      expect(await uploadsInTurn(client, gets, 16)).toEqual([1]);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}`]);
      expect(binds(door)).toEqual(['AmberPass pass-1']);
      expect(door.connections).toBe(1);
    } finally {
      client.close();
    }
  });

  it('asks plainly for one caller, and holds the passes beyond the callers of a shared request for the next ones', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const { client, gets } = await switchPassClient(door);
    try {
      await uploads(client, 1);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}`]);
      await uploads(client, 2);
      await uploads(client, 2);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}`, `/api/v1/sandboxes/${BOX_ID}?sessions=4`]);
      expect(binds(door)).toHaveLength(5);
      expect(new Set(binds(door)).size).toBe(5);
    } finally {
      client.close();
    }
  });

  it('spends no held pass past its expiry: the site\'s less 60 s, or 240 s after it came', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    let expiresAt: number | undefined = Math.floor(Date.now() / 1_000) + 30;
    const { client, gets } = await switchPassClient(door, { expiresAt: () => expiresAt });
    try {
      await uploads(client, 2);
      await uploads(client, 1);
      // The site said the passes end in 30 s: the two held ones are within the margin, so the next upload asks again.
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=4`, `/api/v1/sandboxes/${BOX_ID}`]);
      gets.length = 0;
      expiresAt = undefined;
      await uploads(client, 2);
      await uploads(client, 1);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=4`]);
      const now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now + 241_000);
      await uploads(client, 1);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=4`, `/api/v1/sandboxes/${BOX_ID}`]);
    } finally {
      client.close();
    }
  });

  it('asks alone, as before, once the site gives one pass for ?sessions=N', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const { client, gets } = await switchPassClient(door, { many: false });
    try {
      await uploads(client, 3);
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=4`, `/api/v1/sandboxes/${BOX_ID}`, `/api/v1/sandboxes/${BOX_ID}`]);
      gets.length = 0;
      await uploads(client, 3);
      expect(gets).toEqual(Array(3).fill(`/api/v1/sandboxes/${BOX_ID}`));
      expect(new Set(binds(door)).size).toBe(6);
    } finally {
      client.close();
    }
  });

  /** The client's private acquireSeed, to drive callers of a shared request directly. */
  type Seeds = {
    acquireSeed: (
      id: string,
      timeoutMs: number,
      background?: boolean,
      signal?: AbortSignal,
      repeatUpload?: boolean,
    ) => Promise<{ seed: { pass: string } } | null>;
  };
  const plainGet = `/api/v1/sandboxes/${BOX_ID}`;
  const groupGet = `/api/v1/sandboxes/${BOX_ID}?sessions=4`;

  /**
   * Runs `n` uploads that each switch to frames, one after another, each once the prewarm of the one before it settled.
   * Answers the upload after which each site request came, in order.
   */
  async function uploadsInTurn(client: AmberClient, gets: string[], n: number): Promise<number[]> {
    const askedAfter: number[] = [];
    for (let i = 1; i <= n; i += 1) {
      const before = gets.length;
      await client.copyIn(BOX_ID, `/tmp/up${i}.bin`, upload);
      await vi.waitFor(() => expect(amberTestHooks.clientState(client).activeBoxOps).toBe(0));
      for (let k = before; k < gets.length; k += 1) askedAfter.push(i);
    }
    return askedAfter;
  }

  it('asks plainly for the prewarm of an upload with no other upload in the last 60 s', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const { client, gets } = await switchPassClient(door, { prewarmSessions: 1 });
    try {
      // switchPassClient's exec prewarmed 1 session; drain that prewarmed session first so upload counts start clean.
      client.close();
    } finally {
      // Replaced below with prewarmSessions: 1 after pre-seeding switchOnlyDoors.
    }
    const door2 = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const seeded = passClient(door2, { prewarmSessions: 1 });
    try {
      door2.framesInBody = false;
      // Mark the machine switch-only without leaving a prewarmed session parked.
      (seeded.client as unknown as { close: () => void });
      await seeded.client.copyIn(BOX_ID, '/tmp/seed.bin', Buffer.from('x'));
      await vi.waitFor(() => expect(amberTestHooks.clientState(seeded.client).activeBoxOps).toBe(0));
      // Drain the session prewarmed after seed.bin by advancing past REPEAT_UPLOAD_MS and resetting observations.
      const real = performance.now.bind(performance);
      let offsetMs = 61_000;
      vi.spyOn(performance, 'now').mockImplementation(() => real() + offsetMs);
      seeded.gets.length = 0;
      door2.requests.length = 0;
      // Upload 1 uses the prewarmed session from seed.bin and triggers a lone prewarm (1 plainGet).
      expect(await uploadsInTurn(seeded.client, seeded.gets, 1)).toEqual([1]);
      expect(seeded.gets).toEqual([plainGet]);
      // 61 s later the next upload uses that prewarmed session and prewarms plainly again; the immediate next upload is a repeat upload (?sessions=4).
      offsetMs += 61_000;
      expect(await uploadsInTurn(seeded.client, seeded.gets, 2)).toEqual([1, 2]);
      expect(seeded.gets).toEqual([plainGet, plainGet, groupGet]);
      expect(new Set(binds(door2)).size).toBe(binds(door2).length);
    } finally {
      seeded.client.close();
    }
  });

  it('asks for 4 passes in the prewarms of repeat uploads: at uploads 2, 6, 10 and 14 of 16', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true, chunkedFramesInBody: false });
    const { client, gets } = passClient(door, { prewarmSessions: 1 });
    try {
      // Upload 1 probes chunked POST once on the pre-HOST-F Door, falls back cleanly to 101 Upgrade, and prewarms 1 pass.
      // Subsequent repeat uploads ask for ?sessions=4 at uploads 2, 6, 10 and 14.
      expect(await uploadsInTurn(client, gets, 16)).toEqual([1, 1, 1, 2, 6, 10, 14]);
      expect(gets).toEqual([plainGet, plainGet, plainGet, groupGet, groupGet, groupGet, groupGet]);
      expect(binds(door)).toHaveLength(18);
      expect(new Set(binds(door)).size).toBe(18);
    } finally {
      client.close();
    }
  });

  it('asks alone in the prewarms of repeat uploads once the site gives one pass for ?sessions=N', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true, chunkedFramesInBody: false });
    const { client, gets } = passClient(door, { prewarmSessions: 1, many: false });
    try {
      expect(await uploadsInTurn(client, gets, 5)).toEqual([1, 1, 1, 2, 3, 4, 5]);
      expect(gets).toEqual([plainGet, plainGet, plainGet, groupGet, plainGet, plainGet, plainGet]);
    } finally {
      client.close();
    }
  });

  it('asks alone for each upload when prewarms are off on a pre-HOST-F Door, however often uploads come', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', singleUsePasses: true });
    const { client, gets } = await switchPassClient(door, { prewarmSessions: 0 });
    try {
      expect(await uploadsInTurn(client, gets, 16)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
      expect(gets).toEqual(Array(16).fill(plainGet));
    } finally {
      client.close();
    }
  });

  it('holds no pass for the prewarm of a repeat upload to a cold sandbox, and learns nothing of the site from it', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const gets: string[] = [];
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 1 }, {
      siteRequest: async (method, target) => {
        gets.push(target);
        const asked = Number(new URL(target, 'https://site.test').searchParams.get('sessions') ?? 1);
        const passes = Array.from({ length: asked }, (_, i) => `pass-${gets.length}-${i}`);
        return { placement_token: signed.token, session_pass: passes[0], session_passes: passes, wake_pass: 'wake', sandbox: { id: BOX_ID, state: 'cold' } };
      },
    });
    const seeds = client as unknown as Seeds;
    try {
      expect(await seeds.acquireSeed(BOX_ID, 5_000, true, undefined, true)).toBeNull();
      expect(await seeds.acquireSeed(BOX_ID, 5_000, true, undefined, true)).toBeNull();
      expect(gets).toEqual([groupGet, groupGet]);
      expect(amberTestHooks.clientState(client).sessionSeeds).toBe(0);
      expect(door.connections).toBe(0);
    } finally {
      client.close();
    }
  });

  it('holds none of the passes of a request whose last waiter left, by its signal or by its timeout', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const gets: string[] = [];
    const gates: Array<() => void> = [];
    let answered = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async (method, target) => {
        gets.push(target);
        const n = gets.length;
        await new Promise<void>((resolve) => gates.push(resolve));
        answered += 1;
        const asked = Number(new URL(target, 'https://site.test').searchParams.get('sessions') ?? 1);
        const passes = Array.from({ length: asked }, (_, i) => `pass-${n}-${i}`);
        return { placement_token: signed.token, session_pass: passes[0], session_passes: passes, sandbox: { id: BOX_ID, state: 'running' } };
      },
    });
    const seeds = client as unknown as Seeds;
    try {
      const controller = new AbortController();
      const aborted = seeds.acquireSeed(BOX_ID, 5_000, true, controller.signal, true);
      await vi.waitFor(() => expect(gets).toEqual([groupGet]));
      controller.abort();
      await expect(aborted).rejects.toThrow('Amber site request aborted');
      gates[0]!();
      await vi.waitFor(() => expect(answered).toBe(1));
      await pause(10);
      expect(amberTestHooks.clientState(client).sessionSeeds).toBe(0);
      const timedOut = seeds.acquireSeed(BOX_ID, 50, true, undefined, true).catch((error: unknown) => error);
      await vi.waitFor(() => expect(gets).toEqual([groupGet, groupGet]));
      expect(await timedOut).toMatchObject({ message: 'Amber site request timed out' });
      gates[1]!();
      await vi.waitFor(() => expect(answered).toBe(2));
      await pause(10);
      expect(amberTestHooks.clientState(client).sessionSeeds).toBe(0);
      // No pass was held: the next caller asks the site again.
      const next = seeds.acquireSeed(BOX_ID, 5_000);
      await vi.waitFor(() => expect(gets).toEqual([groupGet, groupGet, plainGet]));
      gates[2]!();
      expect((await next)!.seed.pass).toBe('pass-3-0');
    } finally {
      for (const open of gates) open();
      client.close();
    }
  });

  it('sends no request for passes and dials no Door once the client closes: before, in the same turn, and while one is out', async () => {
    const door = await fakeDoor();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const signals: AbortSignal[] = [];
    const prototype = AmberClient.prototype as unknown as { requestSite: (...args: unknown[]) => Promise<unknown> };
    const requestSite = prototype.requestSite;
    vi.spyOn(prototype, 'requestSite').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (args[0] === 'GET') signals.push(args[3] as AbortSignal);
      return requestSite.apply(this, args);
    });
    try {
      // Closed before the call.
      const before = passClient(door);
      before.client.close();
      await expect(before.client.exec(BOX_ID, 'true')).rejects.toThrow('Amber client is closed');
      expect(before.gets).toEqual([]);
      // Closed in the same turn, before the shared request goes out.
      const queued = passClient(door);
      const outcomes = Promise.allSettled([queued.client.exec(BOX_ID, 'true'), queued.client.copyIn(BOX_ID, '/tmp/a', upload)]);
      queued.client.close();
      for (const outcome of await outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber client is closed' } });
      expect(queued.gets).toEqual([]);
      // Closed while the shared request is out: it is aborted, and its answer goes to no one.
      const during = passClient(door, { gate: () => gate });
      const waiting = Promise.allSettled([
        during.client.exec(BOX_ID, 'true'),
        during.client.copyIn(BOX_ID, '/tmp/a', upload),
        (during.client as unknown as Seeds).acquireSeed(BOX_ID, 5_000, true),
      ]);
      await vi.waitFor(() => expect(during.gets).toHaveLength(1));
      during.client.close();
      const [command, copy, prewarm] = await waiting;
      expect(command).toMatchObject({ status: 'rejected', reason: { message: 'Amber client is closed' } });
      expect(copy).toMatchObject({ status: 'rejected', reason: { message: 'Amber client is closed' } });
      expect(prewarm).toEqual({ status: 'fulfilled', value: null });
      expect(signals.at(-1)!.aborted).toBe(true);
      open();
      await pause(50);
      expect(during.gets).toHaveLength(1);
      expect(door.connections).toBe(0);
    } finally {
      open();
    }
  });

  it('starts a new request for a caller that comes while one is out, and serves callers in the foreground before prewarms', async () => {
    const door = await fakeDoor();
    const gates: Array<() => void> = [];
    let many = true;
    const signed = signedPlacement(door.port);
    const gets: string[] = [];
    let n = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async (method, target) => {
        gets.push(target);
        await new Promise<void>((resolve) => gates.push(resolve));
        const asked = new URL(target, 'https://site.test').searchParams.get('sessions');
        const passes = Array.from({ length: asked !== null && many ? Number(asked) : 1 }, () => `pass-${++n}`);
        return {
          placement_token: signed.token,
          sandbox: { id: BOX_ID, state: 'running' },
          session_pass: passes[0],
          ...(asked !== null && many ? { session_passes: passes } : {}),
        };
      },
    });
    const seeds = client as unknown as Seeds;
    try {
      const first = seeds.acquireSeed(BOX_ID, 5_000, true);
      await vi.waitFor(() => expect(gets).toHaveLength(1));
      // The first request is out: a caller now starts its own, and never waits behind the prewarm's.
      const second = seeds.acquireSeed(BOX_ID, 5_000);
      await vi.waitFor(() => expect(gets).toHaveLength(2));
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}`, `/api/v1/sandboxes/${BOX_ID}`]);
      gates[1]!();
      expect((await second)!.seed.pass).toBe('pass-1');
      gates[0]!();
      expect((await first)!.seed.pass).toBe('pass-2');
      // A site that gives one pass: the caller in the foreground gets it, though the prewarm came first.
      many = false;
      const prewarm = seeds.acquireSeed(BOX_ID, 5_000, true);
      const command = seeds.acquireSeed(BOX_ID, 5_000);
      await vi.waitFor(() => expect(gets).toHaveLength(3));
      expect(gets[2]).toBe(`/api/v1/sandboxes/${BOX_ID}?sessions=4`);
      gates[2]!();
      expect((await command)!.seed.pass).toBe('pass-3');
      // The prewarm asks again, alone.
      await vi.waitFor(() => expect(gets).toHaveLength(4));
      expect(gets[3]).toBe(`/api/v1/sandboxes/${BOX_ID}`);
      gates[3]!();
      expect((await prewarm)!.seed.pass).toBe('pass-4');
    } finally {
      for (const open of gates) open();
      client.close();
    }
  });

  it('holds no pass of a cold sandbox, so a later prewarm binds no session on it', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const gets: string[] = [];
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 1 }, {
      siteRequest: async (method, target) => {
        gets.push(target);
        return {
          placement_token: signed.token,
          session_pass: `pass-${gets.length}`,
          wake_pass: 'wake',
          sandbox: { id: BOX_ID, state: 'cold' },
        };
      },
    });
    const prewarm = (client as unknown as { schedulePrewarm: (id: string, n?: number) => void }).schedulePrewarm.bind(client);
    try {
      for (const asked of [1, 2]) {
        prewarm(BOX_ID, 1);
        await vi.waitFor(() => expect(gets).toHaveLength(asked));
        await vi.waitFor(() => expect(amberTestHooks.clientState(client).activeBoxOps).toBe(0));
      }
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
      expect(door.connections).toBe(0);
    } finally {
      client.close();
    }
  });

  it('hands over no session that is not healthy: the waiter stays to bind its own', () => {
    const client = new AmberClient({ apiKey: 'test' }, { siteRequest: async () => ({}) });
    const lanes = { epoch: 0, active: 1, waiting: [vi.fn()] };
    const socket = new tls.TLSSocket(new net.Socket());
    socket.destroy();
    const placement = { exp: Math.floor(Date.now() / 1000) + 300 };
    const handOff = (client as unknown as { handOff: (id: string, lanes: unknown, bound: unknown) => boolean }).handOff.bind(client);
    expect(handOff(BOX_ID, lanes, { socket, placement, fromCache: true })).toBe(false);
    expect(lanes.waiting).toHaveLength(1);
    expect(lanes.waiting[0]).not.toHaveBeenCalled();
    client.close();
  });

  it('lets a caller that leaves a shared request leave it to the others, and aborts it when the last one leaves', async () => {
    const door = await fakeDoor();
    let open!: () => void;
    let gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { client, gets } = passClient(door, { gate: () => gate });
    const signals: AbortSignal[] = [];
    const prototype = AmberClient.prototype as unknown as { requestSite: (...args: unknown[]) => Promise<unknown> };
    const requestSite = prototype.requestSite;
    vi.spyOn(prototype, 'requestSite').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (args[0] === 'GET') signals.push(args[3] as AbortSignal);
      return requestSite.apply(this, args);
    });
    const seeds = client as unknown as Seeds;
    try {
      const leaving = new AbortController();
      const first = seeds.acquireSeed(BOX_ID, 5_000, true, leaving.signal);
      const second = seeds.acquireSeed(BOX_ID, 5_000);
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      leaving.abort();
      await expect(first).rejects.toThrow('Amber site request aborted');
      expect(signals[0]!.aborted).toBe(false);
      open();
      expect((await second)!.seed.pass).toBe('pass-1');
      expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=4`]);
      // A caller alone on its request aborts it when it leaves.
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const other = trackedBoxId(1);
      const last = new AbortController();
      const alone = seeds.acquireSeed(other, 5_000, true, last.signal);
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      last.abort();
      await expect(alone).rejects.toThrow('Amber site request aborted');
      expect(signals[1]!.aborted).toBe(true);
    } finally {
      open();
      client.close();
    }
  });

  for (const prewarmSessions of [0, 1]) {
    it(`serves 11 short reads of one sandbox that start together on at most 2 sessions (prewarm ${prewarmSessions})`, async () => {
      const door = await fakeDoor({ singleUsePasses: true });
      const { client, gets } = passClient(door, { prewarmSessions });
      try {
        const reads = await Promise.all(Array.from({ length: 11 }, () => client.copyOut(BOX_ID, '/home/agent/out.bin')));
        for (const read of reads) expect(read.equals(DATA)).toBe(true);
        expect(binds(door).length).toBeLessThanOrEqual(2);
        expect(gets).toEqual([`/api/v1/sandboxes/${BOX_ID}?sessions=4`]);
        const commands = await Promise.all(Array.from({ length: 11 }, () => client.exec(BOX_ID, 'true')));
        expect(commands.every((result) => result.exitCode === 0)).toBe(true);
        await pause(50);
        expect(binds(door).length).toBeLessThanOrEqual(2);
      } finally {
        client.close();
      }
    });
  }

  it('binds a session of its own for a short operation that waits 250 ms for a busy lane', async () => {
    const door = await fakeDoor({ singleUsePasses: true, execDelayMs: 600 });
    const { client } = passClient(door);
    try {
      const started = Date.now();
      const timings = await Promise.all(Array.from({ length: 3 }, () => client.exec(BOX_ID, 'sleep').then(() => Date.now() - started)));
      expect(binds(door)).toHaveLength(3);
      // The third waited for a lane, not for a command to end.
      expect(Math.max(...timings)).toBeLessThan(600 + 250 + 400);
    } finally {
      client.close();
    }
  });

  it('drops a sandbox\'s prewarm that waits for a slot when a command binds a session of its own', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => trackedBoxId(300 + i));
    const door = await fakeDoor({ createBoxIds: ids });
    const keys = signedPlacement(door.port, ids[0]).keys;
    const tokens = new Map(ids.map((id) => [id, signedPlacement(door.port, id).token]));
    let made = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const gets: string[] = [];
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions: 1 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST') {
          const id = ids[made++]!;
          return { placement_token: tokens.get(id), create_pass: `create-${id}`, sandbox: { id, state: 'running' } };
        }
        if (method !== 'GET') return {};
        gets.push(target);
        const id = target.split('/').pop()!.split('?')[0]!;
        // The prewarms of the first four hold the 4 prewarm slots until the gate opens.
        if (id !== ids[4]) await gate;
        return { placement_token: tokens.get(id), session_pass: `session-${id}-${gets.length}`, sandbox: { id, state: 'running' } };
      },
    });
    try {
      for (const id of ids) {
        const sandbox = await client.create();
        expect(sandbox.id).toBe(id);
      }
      await vi.waitFor(() => expect(gets).toHaveLength(4));
      // The fifth sandbox's prewarm waits for a slot: the command binds its own session, and the prewarm goes.
      expect((await client.exec(ids[4]!, 'true')).exitCode).toBe(0);
      open();
      await pause(100);
      expect(gets.filter((target) => target.includes(ids[4]!))).toHaveLength(1);
    } finally {
      open();
      client.close();
    }
  });
});

describe('Amber session prewarming', () => {
  it('validates prewarmSessions config bounds and defaults to 1', () => {
    expect(amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', siteUrl: 'https://explicit.example' }, () => ({})).prewarmSessions).toBe(1);
    expect(amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', siteUrl: 'https://explicit.example', prewarmSessions: 0 }, () => ({})).prewarmSessions).toBe(0);
    expect(() => amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', siteUrl: 'https://explicit.example', prewarmSessions: -1 }, () => ({}))).toThrow(/prewarmSessions/);
    expect(() => amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', siteUrl: 'https://explicit.example', prewarmSessions: 9 }, () => ({}))).toThrow(/prewarmSessions/);
  });

  it.each([undefined, 1])('adapts prewarm for 33 tracked boxes with prewarmSessions=%s', async (prewarmSessions) => {
    const ids = Array.from({ length: 33 }, (_, index) => trackedBoxId(index + 1));
    // A switch to frames uses up its socket, which is what this test is about: so the Door is one from before PLC-22.
    const door = await fakeDoor({ createBoxIds: ids, bindSessionOnCreate: true, framesInBody: false });
    const keys = signedPlacement(door.port).keys;
    const get = vi.fn();
    let index = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions }, {
      siteRequest: async (method, target) => {
        if (method === 'DELETE') return {};
        const id = method === 'POST' ? ids[index++] : target.split('/').pop()!;
        if (method === 'GET') get(id);
        return {
          sandbox: { id },
          placement_token: signedPlacement(door.port, id).token,
          create_pass: 'create',
          session_pass: `session-${id}`,
        };
      },
    });
    try {
      const sandboxes = [];
      for (let index = 0; index < ids.length; index += 1) sandboxes.push(await client.create());
      await sandboxes.at(-1)!.exec('true');
      if (prewarmSessions === undefined) {
        expect(get).not.toHaveBeenCalled();
        await sandboxes[0].destroy();
        await sandboxes[1].exec('true');
        await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
        expect(get).toHaveBeenCalledWith(ids[1]);
      } else {
        await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
        expect(get).toHaveBeenCalledWith(ids.at(-1));
      }
    } finally {
      client.close();
    }
  });

  it.each([
    ['amber', 'root', 'root', '/home/amber'],
    ['root', 'amber', undefined, undefined],
  ] as const)('bounds session caches on a %s client without losing the %s override', async (user, override, commandUser, cwd) => {
    const ids = Array.from({ length: 2_050 }, (_, index) => trackedBoxId(index + 1));
    const [firstId, defaultId] = ids;
    const person = { name: 'amber', home: '/home/amber' };
    const door = await fakeDoor({ createBoxIds: ids });
    const keys = signedPlacement(door.port).keys;
    let createIndex = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions: 0, user, person }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          const id = ids[createIndex];
          createIndex += 1;
          return {
            placement_token: signedPlacement(door.port, id).token,
            create_pass: `create-${createIndex}`,
            session_pass: `session-${createIndex}`,
            sandbox: { id, state: 'running' },
          };
        }
        if (method === 'POST' && target === `/api/v1/sandboxes/${firstId}/fork`) {
          return { placement_token: signedPlacement(door.port, CHILD_ID).token, fork_pass: 'fork', session_pass: 'child', sandbox: { id: CHILD_ID } };
        }
        if (method === 'GET') {
          const id = target.split('/').at(-1);
          if (id === firstId || id === defaultId) {
            return { placement_token: signedPlacement(door.port, id).token, session_pass: `session-${id}`, sandbox: { id } };
          }
        }
        if (method === 'DELETE') return {};
        throw new Error(`unexpected site request: ${method} ${target}`);
      },
    });
    try {
      const first = await client.create({ user: override, person });
      await client.create();
      for (let i = 2; i < ids.length; i += 1) await client.create();
      expect(amberTestHooks.clientState(client).sessionSeeds).toBe(2_048);

      await first.exec('true');
      await client.exec(first.id, 'true');
      const child = await client.fork(first.id);
      expect(child.homeDirKnown).toBe(true);
      expect(child.homeDir).toBe(person.home);
      await child.exec('true');
      await client.exec(first.id, 'true', { cwd: '/tmp' });
      await client.exec(defaultId, 'true');
      const execs = door.requests.filter(({ target }) => target.endsWith('/exec'));
      expect(execs.map(({ body }) => [body.user, body.cwd])).toEqual([
        [commandUser, cwd],
        [commandUser, cwd],
        [commandUser, cwd],
        [commandUser, '/tmp'],
        user === 'root' ? ['root', person.home] : [undefined, undefined],
      ]);

      await child.destroy();
      for (const id of ids) await client.destroy(id);
      const state = amberTestHooks.clientState(client);
      expect(state.sessionSeeds).toBe(0);
      expect(state.boxEpochs).toBeLessThanOrEqual(2_048);
    } finally {
      client.close();
    }
  }, 60_000);

  it('protects the epoch of a command that waits for its pass while pruning, and advances it after reuse', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    let resolveSeed!: (value: Record<string, unknown>) => void;
    let seedRequests = 0;
    const pendingSeed = new Promise<Record<string, unknown>>((resolve) => {
      resolveSeed = resolve;
    });
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        if (method === 'GET' && target === `/api/v1/sandboxes/${BOX_ID}`) {
          seedRequests += 1;
          return pendingSeed;
        }
        if (method === 'DELETE') return {};
        throw new Error(`unexpected site request: ${method} ${target}`);
      },
    });
    let command: Promise<unknown> | undefined;
    try {
      await client.create();
      // The command waits for its pass across the destroy: it holds the sandbox's epoch until it ends.
      command = client.exec(BOX_ID, 'true').catch((error: unknown) => error);
      await vi.waitFor(() => {
        expect(seedRequests).toBe(1);
        expect(amberTestHooks.clientState(client).activeBoxOps).toBe(1);
      });

      await client.destroy(BOX_ID);
      const invalidatedEpoch = amberTestHooks.clientState(client, BOX_ID).epoch;
      expect(invalidatedEpoch).toBeTypeOf('number');
      for (let index = 1; index <= 2_050; index += 1) await client.destroy(trackedBoxId(index));

      const underPressure = amberTestHooks.clientState(client, BOX_ID);
      expect(underPressure.activeBoxOps).toBe(1);
      expect(underPressure.epoch).toBe(invalidatedEpoch);
      expect(underPressure.boxEpochs).toBeLessThanOrEqual(2_048);

      resolveSeed({});
      expect(await command).toMatchObject({ message: 'Amber site returned incomplete session credentials' });
      await vi.waitFor(() => expect(amberTestHooks.clientState(client).activeBoxOps).toBe(0));
      await client.destroy(BOX_ID);
      expect(amberTestHooks.clientState(client, BOX_ID).epoch).toBeGreaterThan(invalidatedEpoch!);
    } finally {
      resolveSeed({});
      await command;
      client.close();
    }
  });

  it('drops a prewarm that waits for its pass when its sandbox is destroyed', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    let resolveSeed!: (value: Record<string, unknown>) => void;
    const pendingSeed = new Promise<Record<string, unknown>>((resolve) => {
      resolveSeed = resolve;
    });
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 1 }, {
      siteRequest: async (method) => {
        if (method === 'POST') return { placement_token: signed.token, create_pass: 'create', sandbox: { id: BOX_ID, state: 'running' } };
        if (method === 'GET') return pendingSeed;
        return {};
      },
    });
    try {
      await client.create();
      await vi.waitFor(() => expect(amberTestHooks.clientState(client).activeBoxOps).toBe(1));
      await client.destroy(BOX_ID);
      await vi.waitFor(() => expect(amberTestHooks.clientState(client).activeBoxOps).toBe(0));
    } finally {
      resolveSeed({});
      client.close();
    }
  });

  it('keeps first-exec TTI free of site GETs, then replenishes one session after the stream finishes', async () => {
    // A switch to frames uses up its socket, which is what this test is about: so the Door is one from before PLC-22.
    const door = await fakeDoor({ singleUsePasses: true, execDelayMs: 80, framesInBody: false });
    const signed = signedPlacement(door.port);
    let seq = 0;
    let siteGets = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            session_pass: `session-${seq++}`,
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        if (method === 'DELETE') return { placement_token: signed.token, delete_pass: 'delete' };
        siteGets += 1;
        return {
          placement_token: signed.token,
          session_pass: `session-${seq++}`,
          sandbox: { id: BOX_ID, state: 'running' },
        };
      },
    });
    try {
      const sandbox = await client.create();
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(1));
      expect(door.open).toBe(1);
      expect(siteGets).toBe(0);
      expect(door.connections).toBe(1);

      const firstExec = sandbox.exec('true');
      await vi.waitFor(() => expect(door.requests.some((r) => r.target === `/v1/boxes/${BOX_ID}/exec`)).toBe(true));
      await pause(20);
      expect(siteGets).toBe(0);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(1);

      const res = await firstExec;
      expect(res.exitCode).toBe(0);
      await vi.waitFor(() => expect(siteGets).toBe(1));
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(2));
      expect(door.open).toBe(1);

      await sandbox.destroy();
      await vi.waitFor(() => expect(door.deletesAnswered).toBe(1));
      expect(door.open).toBe(1);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('never wakes sleeping or cold sandboxes during background prewarm', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    let siteGets = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 2 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        siteGets += 1;
        return {
          placement_token: signed.token,
          wake_pass: 'wake-secret',
          session_pass: 'session-should-not-bind',
          sandbox: { id: BOX_ID, state: 'sleeping' },
        };
      },
    });
    try {
      await client.create();
      await vi.waitFor(() => expect(siteGets).toBe(1));
      await pause(30);
      // Only the create request hit the Door; background prewarm never bound /v1/sessions on a sleeping box.
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('shares the 128-socket per-Door-host idle budget with prewarmed sessions', async () => {
    // A switch to frames uses up its socket, which is what this test is about: so the Door is one from before PLC-22.
    const door = await fakeDoor({ framesInBody: false });
    const signed = signedPlacement(door.port);
    let seq = 0;
    const clients: AmberClient[] = [];
    const sandboxes: AmberSandbox[] = [];
    try {
      // Each create stages one session. First use expands every client to its configured target of eight (18 * 8 = 144 > 128).
      for (let i = 0; i < 18; i += 1) {
        const client = new AmberClient({ apiKey: `test-${i}`, passPubkeys: signed.keys, prewarmSessions: 8 }, {
          siteRequest: async (method, target) => {
            if (method === 'POST' && target === '/api/v1/sandboxes') {
              return {
                placement_token: signed.token,
                create_pass: 'create',
                session_pass: `session-${seq++}`,
                sandbox: { id: BOX_ID, state: 'running' },
              };
            }
            return {
              placement_token: signed.token,
              session_pass: `session-${seq++}`,
              sandbox: { id: BOX_ID, state: 'running' },
            };
          },
        });
        clients.push(client);
        sandboxes.push(await client.create());
      }
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions').length).toBe(18));
      await Promise.all(sandboxes.map((sandbox) => sandbox.exec('true')));
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions').length).toBe(162));
      await pause(30);
      expect(door.open).toBeLessThanOrEqual(128);
    } finally {
      for (const client of clients) client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('aborts in-flight prewarm sockets immediately on close() against a hanging Door', async () => {
    const door = await fakeDoor({ hangSessions: true });
    const signed = signedPlacement(door.port);
    let seq = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 2, timeout: 10_000 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            session_pass: `session-${seq++}`,
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        return {
          placement_token: signed.token,
          session_pass: `session-${seq++}`,
          sandbox: { id: BOX_ID, state: 'running' },
        };
      },
    });
    try {
      await client.create();
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions').length).toBeGreaterThanOrEqual(1));
      const t0 = Date.now();
      client.close();
      await vi.waitFor(() => expect(door.open).toBe(0));
      expect(Date.now() - t0).toBeLessThan(200);
    } finally {
      client.close();
    }
  });

  it('respects a single caller timeout on a claimed started prewarm', async () => {
    const door = await fakeDoor({ hangSessions: true });
    const signed = signedPlacement(door.port);
    let seq = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 1, timeout: 220 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            session_pass: `session-${seq++}`,
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        return {
          placement_token: signed.token,
          session_pass: `session-${seq++}`,
          sandbox: { id: BOX_ID, state: 'running' },
        };
      },
    });
    try {
      await client.create();
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions').length).toBe(1));
      const t0 = Date.now();
      await expect(client.exec(BOX_ID, 'true')).rejects.toThrow(/timed out/);
      const elapsed = Date.now() - t0;
      // Single caller budget (~220ms), never doubled to ~440ms+.
      expect(elapsed).toBeLessThan(380);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('does not dispatch POST /v1/sessions when sessionSeed crosses the caller deadline after a failed prewarm', async () => {
    const door = await fakeDoor({ hangSessions: true });
    const signed = signedPlacement(door.port);
    let seq = 0;
    let siteGets = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 1, timeout: 150 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            session_pass: `session-${seq++}`,
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        siteGets += 1;
        // Cross the caller's remaining deadline while fetching a fresh session seed.
        await pause(180);
        return {
          placement_token: signed.token,
          session_pass: `session-${seq++}`,
          sandbox: { id: BOX_ID, state: 'running' },
        };
      },
    });
    try {
      await client.create();
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions').length).toBe(1));
      // Wait briefly so the hanging prewarm finishes (times out to null) right before exec's deadline,
      // forcing boundSession into sessionSeed which then crosses deadlineMs.
      await pause(40);
      await expect(client.exec(BOX_ID, 'true')).rejects.toThrow(/timed out/);
      expect(siteGets).toBe(1);
      // Zero late POST /v1/sessions may be dispatched after sessionSeed crosses deadlineMs.
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(1);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('bounds waiting for occupied unproven Door slots by caller deadline and sends zero late POST /v1/sessions', async () => {
    const door = await fakeDoor({ sessionDelayMs: 600 });
    const blocker = doorClient(door, {}, 5_000, 0);
    const caller = doorClient(door, {}, 100, 0);
    try {
      // Occupy all 24 unproven per-Door dial slots for 600ms.
      const occupiers = Array.from({ length: 24 }, () => blocker.exec(BOX_ID, 'true'));
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions').length).toBe(24));

      // A 25th caller with a 100ms budget must time out waiting for a slot and never dispatch a 25th /v1/sessions
      // even after the 24 occupying calls finish and release their slots.
      const t0 = Date.now();
      await expect(caller.exec(BOX_ID, 'true')).rejects.toThrow(/timed out/);
      expect(Date.now() - t0).toBeLessThan(300);

      await Promise.all(occupiers);
      await pause(30);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(24);
    } finally {
      caller.close();
      blocker.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('never claims a queued unstarted prewarm when global prewarm slots are saturated', async () => {
    const hangingIds = [
      BOX_ID,
      'box_cccccccccccccccc',
      'box_dddddddddddddddd',
      'box_eeeeeeeeeeeeeeee',
    ];
    const hangingDoor = await fakeDoor({ hangSessions: true, createBoxIds: hangingIds });
    const fastDoor = await fakeDoor({ createBoxId: CHILD_ID });
    const pair = generateKeyPairSync('ed25519');
    const pubDer = pair.publicKey.export({ format: 'der', type: 'spki' });
    const pubRaw = pubDer.subarray(pubDer.length - 32);
    const kid = `pk_${createHash('sha256').update(pubRaw).digest().subarray(0, 8).toString('hex')}`;
    const encode = amberTestHooks.cborEncode;
    const signFor = (id: string, port: number): string => {
      const protectedBytes = encode(new Map<never, never>([[1, -8], [4, Buffer.from(kid)]] as never));
      const now = Math.floor(Date.now() / 1000);
      const claims = encode(new Map<never, never>([
        ['v', 1], ['typ', 'placement'], ['alg', 'Ed25519'], ['iss', 'https://sandbox.agent.cloud'],
        ['kid', kid], ['iat', now - 1], ['exp', now + 300], ['sid', id], ['sname', 'door.test'],
        ['gen', 1], ['mid', 'machine_test'], ['addr', `127.0.0.1:${port}`], ['pin', CERT_PIN],
      ] as never));
      const toSign = encode(['Signature1', protectedBytes, Buffer.from('amber-pass-v1:placement'), claims] as never);
      return encode({ tag: 18, value: [protectedBytes, new Map(), claims, sign(null, toSign, pair.privateKey)] } as never).toString('base64url');
    };
    const keys = `${kid}:${pubRaw.toString('hex')}`;
    let createIndex = 0;
    let passSeq = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions: 4, timeout: 10_000 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          const id = hangingIds[createIndex] ?? CHILD_ID;
          const port = createIndex < hangingIds.length ? hangingDoor.port : fastDoor.port;
          createIndex += 1;
          return {
            placement_token: signFor(id, port),
            create_pass: `create-${id}`,
            session_pass: `session-${passSeq++}`,
            sandbox: { id, state: 'running' },
          };
        }
        const id = decodeURIComponent(target.split('/').pop() ?? CHILD_ID);
        const port = id === CHILD_ID ? fastDoor.port : hangingDoor.port;
        return {
          placement_token: signFor(id, port),
          session_pass: `session-${passSeq++}`,
          sandbox: { id, state: 'running' },
        };
      },
    });
    try {
      // Saturate all 4 client prewarm slots with one staged session for each hanging sandbox.
      for (let i = 0; i < hangingIds.length; i += 1) await client.create();
      await vi.waitFor(() => expect(hangingDoor.requests.filter((r) => r.target === '/v1/sessions').length).toBe(4));
      // This sandbox's staged prewarm is queued behind the 4 saturated slots (started === false).
      const fastBox = await client.create();
      const t0 = Date.now();
      const res = await fastBox.exec('true');
      expect(res.exitCode).toBe(0);
      // Foreground exec must skip the queued unstarted prewarm and dial directly instead of stalling for 10s.
      expect(Date.now() - t0).toBeLessThan(1_000);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(hangingDoor.open).toBe(0));
    await vi.waitFor(() => expect(fastDoor.open).toBe(0));
  });

  it('skips background prewarming for persistent/snapshot forks (ttlSeconds: null or prewarm: false)', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const childSigned = signedPlacement(door.port);
    // Re-sign placement token for CHILD_ID
    const pair = generateKeyPairSync('ed25519');
    const pubDer = pair.publicKey.export({ format: 'der', type: 'spki' });
    const pubRaw = pubDer.subarray(pubDer.length - 32);
    const kid = `pk_${createHash('sha256').update(pubRaw).digest().subarray(0, 8).toString('hex')}`;
    const encode = amberTestHooks.cborEncode;
    const protectedBytes = encode(new Map<never, never>([[1, -8], [4, Buffer.from(kid)]] as never));
    const now = Math.floor(Date.now() / 1000);
    const claims = encode(new Map<never, never>([
      ['v', 1], ['typ', 'placement'], ['alg', 'Ed25519'], ['iss', 'https://sandbox.agent.cloud'],
      ['kid', kid], ['iat', now - 1], ['exp', now + 300], ['sid', CHILD_ID], ['sname', 'door.test'],
      ['gen', 1], ['mid', 'machine_test'], ['addr', `127.0.0.1:${door.port}`], ['pin', CERT_PIN],
    ] as never));
    const toSign = encode(['Signature1', protectedBytes, Buffer.from('amber-pass-v1:placement'), claims] as never);
    const childToken = encode({ tag: 18, value: [protectedBytes, new Map(), claims, sign(null, toSign, pair.privateKey)] } as never).toString('base64url');
    const keys = `${signed.keys},${kid}:${pubRaw.toString('hex')}`;
    let siteGets = 0;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys, prewarmSessions: 3 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === `/api/v1/sandboxes/${BOX_ID}/fork`) {
          return {
            placement_token: childToken,
            fork_pass: 'fork-pass',
            session_pass: 'child-session',
            sandbox: { id: CHILD_ID, state: 'running' },
          };
        }
        siteGets += 1;
        return { placement_token: childSigned.token, session_pass: 'unexpected', sandbox: { id: CHILD_ID } };
      },
    });
    try {
      await client.fork(BOX_ID, { ttlSeconds: null });
      await client.fork(BOX_ID, { ttlSeconds: 3_600, prewarm: false });
      await pause(40);
      expect(siteGets).toBe(0);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
      expect(door.open).toBe(0);
    } finally {
      client.close();
    }
  });
});

describe('Amber bound HTTP sessions', () => {
  it('reuses the same bound socket for pause, resume, and a following framed copy', async () => {
    const door = await fakeDoor({ bindSessionOnCreate: true, requireBoundSession: true });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      expect((await sandbox.pause()).state).toBe('suspended');
      expect((await sandbox.resume()).state).toBe('running');
      expect(await sandbox.copyOut('/tmp/file')).toEqual(DATA);
      expect(door.connections).toBe(1);
      expect(door.requests.filter((request) => request.target === '/v1/sessions')).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  it.each(['close', 'extra-bytes'] as const)('discards the bound socket after a reply with %s', async (boxGetReplyEnding) => {
    const door = await fakeDoor({ bindSessionOnCreate: true, requireBoundSession: true, boxGetReplyEnding });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      await sandbox.refresh();
      expect((await sandbox.pause()).state).toBe('suspended');
      expect(door.connections).toBe(2);
      expect(door.requests.filter((request) => request.target === '/v1/sessions')).toHaveLength(1);
    } finally {
      client.close();
    }
  });
});

describe('Amber snapshots', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const box = (id: string, labels?: Record<string, string>) => new AmberSandbox({} as AmberClient, {
    id,
    labels,
    state: 'sleeping',
    created_at: '2026-12-09T07:00:00.000Z',
  });

  it('says what a snapshot keeps: the disk, not the processes or the RAM-backed mounts', () => {
    expect(amber({ apiKey: 'test' }).snapshot?.capabilities).toEqual({
      scope: 'rootfs',
      memory: false,
      destroysSource: false,
      source: 'kept',
      excludes: ['/tmp', '/run', '/dev/shm'],
      fork: true,
      readiness: 'immediate',
    });
  });

  it('makes a snapshot as a labelled fork with no lease', async () => {
    const fork = vi.spyOn(AmberClient.prototype, 'fork')
      .mockImplementation(async (_parent, options) => box(CHILD_ID, options?.labels));
    const provider = amber({ apiKey: 'test' });
    const made = await provider.snapshot!.create(BOX_ID, {
      name: 'snap-1',
      // A caller in plain JavaScript can pass other values. Only text becomes a label.
      metadata: { team: 'sdk', count: 3 } as unknown as Record<string, string>,
    });
    expect(fork).toHaveBeenCalledWith(BOX_ID, {
      labels: {
        team: 'sdk',
        'computesdk.snapshot': 'true',
        'computesdk.source_id': BOX_ID,
        'computesdk.snapshot_name': 'snap-1',
      },
      ttlSeconds: null,
      prewarm: false,
    });
    expect(made).toMatchObject({ id: CHILD_ID, provider: 'amber', metadata: { name: 'snap-1', sourceId: BOX_ID } });
    await provider.snapshot!.create(BOX_ID, { name: 'not a label' });
    expect(fork.mock.calls[1][1]?.labels).not.toHaveProperty('computesdk.snapshot_name');
  });

  it('leaves out metadata the site would refuse, and stays within 16 labels', async () => {
    const fork = vi.spyOn(AmberClient.prototype, 'fork')
      .mockImplementation(async (_parent, options) => box(CHILD_ID, options?.labels));
    const metadata: Record<string, string> = JSON.parse(
      '{"bad key":"x","ok":"two words","computesdk.snapshot":"false","__proto__":"a","constructor":"b","prototype":"c",'
      + '"toString":"kept","valueOf":"kept","first-copy":"any"}',
    );
    for (let n = 0; n < 20; n += 1) metadata[`k${n}`] = `v${n}`;
    await amber({ apiKey: 'test' }).snapshot!.create(BOX_ID, { name: 'snap-1', metadata });
    const labels = fork.mock.calls[0][1]!.labels!;
    expect(labels).not.toHaveProperty('bad key');
    expect(labels).not.toHaveProperty('ok');
    expect(labels['computesdk.snapshot']).toBe('true');
    for (const key of ['__proto__', 'constructor', 'prototype', 'first-copy']) {
      expect(Object.prototype.hasOwnProperty.call(labels, key)).toBe(false);
    }
    // Keys that only an inherited property shares are ordinary labels.
    expect(labels.toString).toBe('kept');
    expect(labels.valueOf).toBe('kept');
    expect(Object.keys(labels).filter((key) => /^k\d+$/.test(key))).toEqual(Array.from({ length: 10 }, (_, n) => `k${n}`));
    // fork() adds its own request label, which makes 16.
    expect(Object.keys(labels)).toHaveLength(15);
  });

  it('lists snapshots apart from sandboxes, by source when asked', async () => {
    const other = 'box_cccccccccccccccc';
    vi.spyOn(AmberClient.prototype, 'list').mockResolvedValue([
      box(BOX_ID, { team: 'sdk' }),
      box(CHILD_ID, { 'computesdk.snapshot': 'true', 'computesdk.source_id': BOX_ID }),
      box(other, { 'computesdk.snapshot': 'true', 'computesdk.source_id': 'box_dddddddddddddddd' }),
    ]);
    const provider = amber({ apiKey: 'test' });
    expect((await provider.snapshot!.list()).map((snapshot) => snapshot.id)).toEqual([CHILD_ID, other]);
    expect((await provider.snapshot!.list({ instanceId: BOX_ID })).map((snapshot) => snapshot.id)).toEqual([CHILD_ID]);
    expect((await provider.snapshot!.list({ limit: 1 })).map((snapshot) => snapshot.id)).toEqual([CHILD_ID]);
    expect((await provider.sandbox.list()).map((sandbox) => sandbox.sandboxId)).toEqual([BOX_ID]);
  });

  // Each delete test has a client of its own: a client that made or listed a snapshot deletes it with no list.
  it('deletes a snapshot by deleting its sandbox', async () => {
    const list = vi.spyOn(AmberClient.prototype, 'list').mockResolvedValue([box(BOX_ID), box(CHILD_ID, { 'computesdk.snapshot': 'true' })]);
    const destroy = vi.spyOn(AmberClient.prototype, 'destroy').mockResolvedValue(undefined);
    await amber({ apiKey: 'snapshot-delete' }).snapshot!.delete(CHILD_ID);
    expect(list).toHaveBeenCalledWith({ 'computesdk.snapshot': 'true' });
    expect(destroy).toHaveBeenCalledWith(CHILD_ID);
  });

  it('refuses to delete a live sandbox through snapshot.delete', async () => {
    vi.spyOn(AmberClient.prototype, 'list').mockResolvedValue([box(BOX_ID), box(CHILD_ID, { team: 'sdk' })]);
    const destroy = vi.spyOn(AmberClient.prototype, 'destroy').mockResolvedValue(undefined);
    await amber({ apiKey: 'snapshot-delete-live' }).snapshot!.delete(BOX_ID);
    await amber({ apiKey: 'snapshot-delete-live' }).snapshot!.delete(CHILD_ID);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('deletes a snapshot that the client made or listed with no list first, and checks any other id', async () => {
    const other = 'box_cccccccccccccccc';
    vi.spyOn(AmberClient.prototype, 'fork').mockResolvedValue(box(CHILD_ID, { 'computesdk.snapshot': 'true' }));
    const list = vi.spyOn(AmberClient.prototype, 'list').mockResolvedValue([box(BOX_ID), box(other, { 'computesdk.snapshot': 'true' })]);
    const destroy = vi.spyOn(AmberClient.prototype, 'destroy').mockResolvedValue(undefined);
    const provider = amber({ apiKey: 'snapshot-delete-known' });
    const made = await provider.snapshot!.create(BOX_ID);
    await provider.snapshot!.delete(made.id);
    expect(list).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenLastCalledWith(CHILD_ID);
    await provider.snapshot!.list();
    list.mockClear();
    await provider.snapshot!.delete(other);
    expect(list).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenLastCalledWith(other);
    // A sandbox that the client never saw as a snapshot is checked, and left alone.
    await provider.snapshot!.delete(BOX_ID);
    expect(list).toHaveBeenCalledWith({ 'computesdk.snapshot': 'true' });
    expect(destroy).not.toHaveBeenCalledWith(BOX_ID);
  });

  it('forgets a known snapshot when the client destroys it, and when it closes', async () => {
    const client = new AmberClient({ apiKey: 'test' }, { siteRequest: async () => ({}) });
    client.rememberKnownSnapshot(CHILD_ID);
    client.rememberKnownSnapshot(BOX_ID);
    await client.destroy(CHILD_ID);
    expect(client.isKnownSnapshot(CHILD_ID)).toBe(false);
    expect(client.isKnownSnapshot(BOX_ID)).toBe(true);
    client.close();
    expect(client.isKnownSnapshot(BOX_ID)).toBe(false);
  });

  it('does nothing when the snapshot is already gone', async () => {
    vi.spyOn(AmberClient.prototype, 'list').mockResolvedValue([box(BOX_ID)]);
    const destroy = vi.spyOn(AmberClient.prototype, 'destroy').mockResolvedValue(undefined);
    await expect(amber({ apiKey: 'snapshot-delete-gone' }).snapshot!.delete(CHILD_ID)).resolves.toBeUndefined();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('restores a snapshot with a standard size under a provider-level network', async () => {
    const fork = vi.spyOn(AmberClient.prototype, 'fork').mockResolvedValue(box(CHILD_ID));
    const restored = await amber({ apiKey: 'test', network: 'public' }).sandbox.create({ sizeClass: 'sm', snapshotId: BOX_ID });
    expect(restored.sandboxId).toBe(CHILD_ID);
    expect(fork).toHaveBeenCalledWith(BOX_ID, expect.objectContaining({ size: 'mu' }), undefined);
    expect(fork.mock.calls[0][1]).not.toHaveProperty('network');
    expect(fork.mock.calls[0][1]).not.toHaveProperty('template');
  });

  it('gives a restore the one-hour lease, not the snapshot\'s lack of one', async () => {
    const fork = vi.spyOn(AmberClient.prototype, 'fork').mockResolvedValue(box(CHILD_ID));
    await amber({ apiKey: 'test' }).sandbox.create({ snapshotId: BOX_ID });
    await amber({ apiKey: 'test' }).sandbox.create({ snapshotId: BOX_ID, timeout: 120_000 });
    await amber({ apiKey: 'test', ttlSeconds: 600 }).sandbox.create({ snapshotId: BOX_ID });
    await amber({ apiKey: 'test', ttlSeconds: null }).sandbox.create({ snapshotId: BOX_ID });
    expect(fork.mock.calls.map((call) => call[1]?.ttlSeconds)).toEqual([3_600, 120, 600, null]);
  });

  it('streams output callbacks through the native command stream, with no daemon', async () => {
    vi.spyOn(AmberClient.prototype, 'create').mockResolvedValue(box(BOX_ID));
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockImplementation(async (_command, options) => {
      options?.onStdout?.('one\n');
      options?.onStderr?.('warn\n');
      return { stdout: 'one\n', stderr: 'warn\n', exitCode: 0, durationMs: 1 } as never;
    });
    const sandbox = await amber({ apiKey: 'test' }).sandbox.create();
    const out: string[] = [];
    const err: string[] = [];
    const result = await sandbox.runCommand('echo one', { cwd: '/tmp', timeout: 5_000, onStdout: (t) => out.push(t), onStderr: (t) => err.push(t) });
    expect(result.exitCode).toBe(0);
    expect(out).toEqual(['one\n']);
    expect(err).toEqual(['warn\n']);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('echo one', expect.objectContaining({ cwd: '/tmp', timeoutMs: 5_000 }));
  });

  it('reports no command timeout, because a command with none has no deadline', async () => {
    vi.spyOn(AmberClient.prototype, 'create').mockResolvedValue(box(BOX_ID));
    vi.spyOn(AmberSandbox.prototype, 'refresh').mockResolvedValue({ id: BOX_ID, state: 'running' } as never);
    const sandbox = await amber({ apiKey: 'test' }).sandbox.create();
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });
});

describe('Amber filesystem writes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function made() {
    vi.spyOn(AmberClient.prototype, 'create').mockResolvedValue(new AmberSandbox({} as AmberClient, { id: BOX_ID }));
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, durationMs: 1 });
    const copyIn = vi.spyOn(AmberSandbox.prototype, 'copyIn').mockResolvedValue(undefined);
    const sandbox = await amber({ apiKey: 'test' }).sandbox.create();
    exec.mockClear();
    return { sandbox, exec, copyIn };
  }

  it('delegates parent creation to a single copy for every write', async () => {
    const { sandbox, exec, copyIn } = await made();
    await sandbox.filesystem.mkdir('/work/data');
    await sandbox.filesystem.writeFile('/work/data/a.txt', 'a');
    await sandbox.filesystem.writeFile('/work/b.txt', 'b');
    await sandbox.filesystem.writeFile('/tmp/c.txt', 'c');
    await sandbox.filesystem.writeFile('/var/tmp/c2.txt', 'c2');
    await sandbox.filesystem.writeFile('/home/agent/c3.txt', 'c3');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(copyIn).toHaveBeenCalledTimes(5);
    await sandbox.filesystem.writeFile('/elsewhere/d.txt', 'd');
    await sandbox.filesystem.writeFile('/elsewhere/e.txt', 'e');
    expect(exec).toHaveBeenCalledTimes(1);
    await sandbox.filesystem.remove('/work');
    await sandbox.filesystem.writeFile('/work/data/f.txt', 'f');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(copyIn).toHaveBeenCalledTimes(8);
    expect(copyIn.mock.calls.every(([, , options]) => options?.createParents === true)).toBe(true);
    expect(exec.mock.calls.map((call) => call[0])).toEqual([
      'mkdir -p -- "/work/data"',
      'rm -rf -- "/work"',
    ]);
  });

  it('reads every relative path from the directory commands run in', async () => {
    const { sandbox, exec, copyIn } = await made();
    const copyOut = vi.spyOn(AmberSandbox.prototype, 'copyOut').mockResolvedValue(Buffer.from('x'));
    await sandbox.filesystem.mkdir('bench/fs-amber');
    await sandbox.filesystem.writeFile('bench/fs-amber/.probe', 'x');
    await sandbox.filesystem.readFile('bench/fs-amber/.probe');
    await sandbox.filesystem.exists('bench/fs-amber/.probe');
    await sandbox.filesystem.readdir('bench/fs-amber').catch(() => undefined);
    await sandbox.filesystem.remove('./bench/../bench/fs-amber');
    expect(copyIn).toHaveBeenCalledWith('/home/agent/bench/fs-amber/.probe', Buffer.from('x'), { createParents: true });
    expect(copyOut).toHaveBeenCalledWith('/home/agent/bench/fs-amber/.probe');
    expect(exec.mock.calls.map((call) => call[0].split(' 2>')[0])).toEqual([
      'mkdir -p -- "/home/agent/bench/fs-amber"',
      'test -e "/home/agent/bench/fs-amber/.probe"',
      'cd "/home/agent/bench/fs-amber"',
      'rm -rf -- "/home/agent/bench/fs-amber"',
    ]);
  });

  it('propagates copy errors without a shell retry', async () => {
    const { sandbox, exec, copyIn } = await made();
    copyIn.mockRejectedValueOnce(Object.assign(new Error('Amber sandbox operation failed (copy_failed)'), { code: 'copy_failed' }));
    await expect(sandbox.filesystem.writeFile('/work/a.txt', 'a')).rejects.toMatchObject({ code: 'copy_failed' });
    expect(copyIn).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('Amber Wave A + sequence-91 client capabilities', () => {
  it('provisions a named user and forwards finite leases to the Door while omitting a persistent lease', async () => {
    const door = await fakeDoor();
    const client = doorClient(door);
    try {
      const sandbox = await client.create({ user: ' build_user ', ttlSeconds: 240 });
      expect(sandbox.homeDir).toBe('/home/build_user');
      await client.create({ ttlSeconds: null });
      await expect(client.create({ ttlSeconds: Infinity })).rejects.toThrow(/ttlSeconds/);
      await expect(client.create({ user: 'broken name' })).rejects.toThrow(/Amber user must match/);
      const creates = door.requests.filter(({ target }) => target === '/v1/boxes');
      expect(creates).toHaveLength(2);
      expect(creates[0].body).toMatchObject({
        person: { name: 'build_user', home: '/home/build_user' },
        ttl_seconds: 240,
      });
      expect(creates[1].body).not.toHaveProperty('ttl_seconds');
      expect(creates[1].body).not.toHaveProperty('person');
    } finally {
      client.close();
    }
  });

  it('runs the commands of a sandbox made with user root as root, in the home of its person', async () => {
    const door = await fakeDoor({ copyInMode: 'verify' });
    const client = doorClient(door);
    try {
      const sandbox = await client.create({ user: 'root', person: { name: 'amber', home: '/home/amber' } });
      expect(sandbox.homeDir).toBe('/home/amber');
      await sandbox.exec('id -u');
      await sandbox.exec('pwd', { cwd: '/tmp' });
      await expect(sandbox.exec('sleep 9', { background: true })).rejects.toThrow(/root only when it is not in the background/);
      await sandbox.copyIn('/home/amber/a.txt', Buffer.from('a'));
      const created = door.requests.find(({ target }) => target === '/v1/boxes');
      expect(created?.body.person).toEqual({ name: 'amber', home: '/home/amber' });
      expect(created?.body).not.toHaveProperty('user');
      expect(door.requests.filter(({ target }) => target.endsWith('/exec')).map(({ body }) => body)).toEqual([
        { argv: ['sh', '-c', 'id -u'], user: 'root', cwd: '/home/amber' },
        { argv: ['sh', '-c', 'pwd'], cwd: '/tmp', user: 'root' },
      ]);
      // The copies take no root: they run as the box's own user.
      expect(door.requests.find(({ target }) => target.endsWith('/copy-in'))?.body).not.toHaveProperty('user');
    } finally {
      client.close();
    }
  });

  it('learns the home of a sandbox it did not make as the sandbox\'s own user, on a client set to root', async () => {
    const door = await fakeDoor({ execStdout: ['/home/amber\n'] });
    const signed = signedPlacement(door.port);
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0, user: 'root' }, {
      siteRequest: async () => ({ placement_token: signed.token, session_pass: 'session', sandbox: { id: BOX_ID } }),
    });
    try {
      const sandbox = (await client.get(BOX_ID))!;
      expect(sandbox.homeDirKnown).toBe(false);
      expect(await sandbox.resolveHomeDir()).toBe('/home/amber');
      await sandbox.exec('id -u');
      const execs = door.requests.filter(({ target }) => target.endsWith('/exec')).map(({ body }) => body);
      expect(execs).toEqual([
        { argv: ['sh', '-c', 'pwd'] },
        // Once the home is known, root's commands start there, where the copies and relative paths go.
        { argv: ['sh', '-c', 'id -u'], user: 'root', cwd: '/home/amber' },
      ]);
    } finally {
      client.close();
    }
  });

  it.each([1, 2])('keeps the root command home when the parent is deleted before %i fork replies arrive', async (count) => {
    const door = await fakeDoor({ forkBatch: count > 1, bindSessionOnCreate: true });
    const reply = new Promise<() => void>((resolve) => { door.holdForkReply = resolve; });
    const parent = signedPlacement(door.port);
    let n = 0;
    const client = doorClient(door, {
      siteRequest: async (method: string, target: string, body?: Record<string, unknown>) => {
        if (method === 'DELETE') return {};
        if (target.endsWith('/fork')) {
          const fork = () => {
            const id = trackedBoxId(1000 + n++);
            return {
              sandbox: { id, state: 'running', labels: body?.labels },
              placement_token: signedPlacement(door.port, id).token,
              fork_pass: 'fork-pass:' + id, session_pass: 'child-' + id,
            };
          };
          return body?.count ? { forks: Array.from({ length: Number(body.count) }, fork) } : fork();
        }
        return { placement_token: parent.token, create_pass: 'create', session_pass: 'parent', sandbox: { id: BOX_ID } };
      },
    });
    try {
      const box = await client.create({ user: 'root', person: { name: 'alice', home: '/home/alice' } });
      const pending = Promise.all(Array.from({ length: count }, () => client.fork(box.id)));
      const release = await reply;
      expect(door.boxStates.get(trackedBoxId(1000 + count - 1))).toBe('running');
      await box.destroy();
      release();
      const children = await pending;
      for (const child of children) await child.exec('pwd');
      const commands = door.requests.filter(r => r.target.endsWith('/exec'));
      expect(commands.map(({ body }) => [body.user, body.cwd])).toEqual(children.map(() => ['root', '/home/alice']));
    } finally {
      client.close();
    }
  });

  it('keeps the home of a root fork of an unknown sandbox unset until it is learned', async () => {
    const door = await fakeDoor({ execStdout: ['/home/custom\n'] });
    const child = signedPlacement(door.port, CHILD_ID);
    const client = doorClient(door, {
      siteRequest: async (method: string) => ({
        placement_token: child.token,
        ...(method === 'POST' ? { fork_pass: 'fork' } : {}),
        session_pass: 'child',
        sandbox: { id: CHILD_ID },
      }),
    });
    try {
      const sandbox = await client.fork(BOX_ID, { user: 'root' });
      expect(sandbox.homeDirKnown).toBe(false);
      await client.exec(sandbox.id, 'true');
      expect(await sandbox.resolveHomeDir()).toBe('/home/custom');
      await client.exec(sandbox.id, 'true');
      const execs = door.requests.filter(({ target }) => target.endsWith('/exec'));
      expect(execs.map(({ body }) => [body.user, body.cwd])).toEqual([
        ['root', undefined],
        [undefined, undefined],
        ['root', '/home/custom'],
      ]);
    } finally {
      client.close();
    }
  });

  it('runs the commands of a fork of a root sandbox, and of a client set to root, as root', async () => {
    const door = await fakeDoor();
    const signed = signedPlacement(door.port);
    const child = signedPlacement(door.port, CHILD_ID);
    const client = doorClient(door, {
      siteRequest: async (method: string, target: string) => {
        if (method === 'POST' && target === `/api/v1/sandboxes/${BOX_ID}/fork`) {
          return { placement_token: child.token, fork_pass: 'fork', session_pass: 'session', sandbox: { id: CHILD_ID } };
        }
        if (method === 'POST') {
          return { placement_token: signed.token, create_pass: 'create', session_pass: 'session', sandbox: { id: BOX_ID } };
        }
        const id = target.includes(CHILD_ID) ? CHILD_ID : BOX_ID;
        return { placement_token: id === CHILD_ID ? child.token : signed.token, session_pass: 'session', sandbox: { id } };
      },
    });
    const rooted = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys, prewarmSessions: 0, user: 'root' }, {
      siteRequest: async () => ({ placement_token: signed.token, session_pass: 'session', sandbox: { id: BOX_ID } }),
    });
    try {
      const parent = await client.create({ user: 'root' });
      await (await client.fork(parent.id)).exec('id -u');
      await rooted.exec(BOX_ID, 'id -u');
      await expect(client.fork(BOX_ID, { user: 'agent' } as never)).rejects.toThrow(/takes only user "root"/);
      const execs = door.requests.filter(({ target }) => target.endsWith('/exec'));
      expect(execs.map(({ target, body }) => [target, body.user, body.cwd])).toEqual([
        [`/v1/boxes/${CHILD_ID}/exec`, 'root', '/home/agent'],
        // A client set to root that did not make the sandbox does not know its home, so root starts in its own.
        [`/v1/boxes/${BOX_ID}/exec`, 'root', undefined],
      ]);
    } finally {
      client.close();
      rooted.close();
    }
  });

  it.each([200, 404])('keeps the sandbox command user and home until a final %i delete', async (status) => {
    const door = await fakeDoor();
    const parent = signedPlacement(door.port);
    const child = signedPlacement(door.port, CHILD_ID);
    let deletes = 0;
    const client = doorClient(door, {
      siteRequest: async (method: string, target: string) => {
        if (method === 'DELETE') {
          deletes += 1;
          if (deletes === 1) throw amberTestHooks.safeError('unavailable', 503, 'internal');
          if (status === 404) throw amberTestHooks.safeError('gone', 404, 'not_found');
          return {};
        }
        if (target.endsWith('/fork')) {
          return { placement_token: child.token, fork_pass: 'fork', session_pass: 'child', sandbox: { id: CHILD_ID } };
        }
        return { placement_token: parent.token, create_pass: 'create', session_pass: 'parent', sandbox: { id: BOX_ID } };
      },
    });
    try {
      const sandbox = await client.create({ user: 'root', person: { name: 'amber', home: '/home/amber' } });
      await expect(sandbox.destroy()).rejects.toMatchObject({ status: 503 });
      await client.exec(sandbox.id, 'pwd');
      await (await client.fork(sandbox.id)).exec('pwd');
      await sandbox.destroy();

      // The fake Site can attach the same ID again to exercise the client's state after the confirmed deletion.
      await client.exec(sandbox.id, 'pwd');
      const execs = door.requests.filter(({ target }) => target.endsWith('/exec'));
      expect(execs.map(({ body }) => [body.user, body.cwd])).toEqual([
        ['root', '/home/amber'],
        ['root', '/home/amber'],
        [undefined, undefined],
      ]);
    } finally {
      client.close();
    }
  });

  it('defaults control-plane and Door timeout to 120_000 ms for burst workloads', () => {
    const resolved = amberTestHooks.resolveAmberConfigWithDoor(
      { apiKey: 'test', siteUrl: 'https://explicit.example' },
      () => ({}),
    );
    expect(resolved.timeoutMs).toBe(120_000);
  });

  it('validates person strictly fail-closed matching amber_api::rules and reserved system roots', async () => {
    for (const good of [
      { name: 'amber', home: '/home/amber' },
      { name: 'rc', home: '/Users/rc' },
      { name: '_rc', home: '/workspace/rc' },
      { name: 'rc-2_a', home: '/opt/amber' },
      { name: 'a'.repeat(32), home: `/${'a'.repeat(254)}` },
    ]) {
      expect(amberTestHooks.validateAmberPerson(good)).toEqual(good);
    }

    const forbiddenRoots = [
      'bin', 'boot', 'dev', 'etc', 'lib', 'lib64', 'proc', 'root',
      'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var',
    ];
    for (const root of forbiddenRoots) {
      expect(() => amberTestHooks.validateAmberPerson({ name: 'amber', home: `/${root}` })).toThrow(/person\.home/);
      expect(() => amberTestHooks.validateAmberPerson({ name: 'amber', home: `/${root}/amber` })).toThrow(/person\.home/);
    }

    for (const bad of [
      null,
      undefined,
      'amber',
      [],
      { name: 'amber', home: '/home/amber', extra: true },
      { name: 'root', home: '/home/amber' },
      { name: 'agent', home: '/home/amber' },
      { name: 'owner', home: '/home/amber' },
      { name: '', home: '/home/amber' },
      { name: 'Amber', home: '/home/amber' },
      { name: '1amber', home: '/home/amber' },
      { name: '-amber', home: '/home/amber' },
      { name: 'amber.1', home: '/home/amber' },
      { name: 'r\u00e9', home: '/home/amber' },
      { name: 'a'.repeat(33), home: '/home/amber' },
      { name: 'amber', home: '' },
      { name: 'amber', home: '/' },
      { name: 'amber', home: 'home/amber' },
      { name: 'amber', home: '/home/amber/' },
      { name: 'amber', home: '/home//amber' },
      { name: 'amber', home: '/home/./amber' },
      { name: 'amber', home: '/home/../amber' },
      { name: 'amber', home: '/home/amber\0x' },
      { name: 'amber', home: '/home/amber:x' },
      { name: 'amber', home: '/home/amber\nx' },
      { name: 'amber', home: '/home/amber\rx' },
      { name: 'amber', home: '/home/amber\tx' },
      { name: 'amber', home: '/home/amber\x7fx' },
      { name: 'amber', home: '/home/amber\x85x' },
      { name: 'amber', home: '/home/amber\ud800' },
      { name: 'amber', home: '/home/amber\ud800x' },
      { name: 'amber', home: '/home/\udfffamber' },
      { name: 'amber', home: `/${'a'.repeat(255)}` },
    ]) {
      expect(() => amberTestHooks.validateAmberPerson(bad)).toThrow();
    }

    const siteRequest = vi.fn();
    const client = new AmberClient({ apiKey: 'test' }, { siteRequest });
    await expect(client.create({ person: { name: 'root', home: '/home/amber' } }))
      .rejects.toThrow(/person\.name/);
    await expect(client.fork(BOX_ID, { person: { name: 'amber', home: '/home/amber' } } as never))
      .rejects.toThrow(/fork\(\) does not take a person option/);
    expect(siteRequest).not.toHaveBeenCalled();
  });

  it('forwards configured or per-create person to POST /v1/boxes, confirms homeDir on 201 Created, and lazily probes external sandboxes', async () => {
    const thirdId = 'box_cccccccccccccccc';
    const externalId = 'box_dddddddddddddddd';
    const door = await fakeDoor({
      bindSessionOnCreate: true,
      requireBoundSession: true,
      createBoxIds: [BOX_ID, CHILD_ID, thirdId],
    });
    const signed = signedPlacement(door.port, BOX_ID);
    const childSigned = signedPlacement(door.port, CHILD_ID);
    const thirdSigned = signedPlacement(door.port, thirdId);
    const externalSigned = signedPlacement(door.port, externalId);
    const ids = [
      { id: BOX_ID, token: signed.token },
      { id: CHILD_ID, token: childSigned.token },
      { id: thirdId, token: thirdSigned.token },
      { id: externalId, token: externalSigned.token },
    ];
    let idx = 0;
    const siteBodies: Array<Record<string, unknown> | undefined> = [];
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: signed.keys,
      prewarmSessions: 0,
      person: { name: 'amber', home: '/home/amber' },
    }, {
      siteRequest: async (method, target, body) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          siteBodies.push(body);
          const current = ids[idx++];
          return {
            placement_token: current.token,
            create_pass: `create-${idx}`,
            session_pass: `session-${idx}`,
            sandbox: { id: current.id, state: 'running' },
          };
        }
        const match = ids.find((entry) => target.includes(entry.id)) ?? ids[0];
        return {
          placement_token: match.token,
          session_pass: `session-extra-${idx++}`,
          sandbox: { id: match.id, state: 'running' },
        };
      },
    });
    try {
      const first = await client.create({ name: 'box-one' });
      const second = await client.create({ name: 'box-two', person: null });
      const third = await client.create({ name: 'box-three', person: { name: 'rc', home: '/Users/rc' } });

      // 201 Created from POST /v1/boxes authoritatively confirms `person.home` with 0 pwd probes!
      expect(first.name).toBe('box-one');
      expect(first.homeDirKnown).toBe(true);
      expect(first.homeDir).toBe('/home/amber');
      await expect(first.resolveHomeDir()).resolves.toBe('/home/amber');

      expect(second.name).toBe('box-two');
      expect(second.homeDirKnown).toBe(true);
      expect(second.homeDir).toBe('/home/agent');
      await expect(second.resolveHomeDir()).resolves.toBe('/home/agent');

      expect(third.name).toBe('box-three');
      expect(third.homeDirKnown).toBe(true);
      expect(third.homeDir).toBe('/Users/rc');
      await expect(third.resolveHomeDir()).resolves.toBe('/Users/rc');
      expect(door.requests.filter((r) => r.target.endsWith('/exec'))).toHaveLength(0);

      // External out-of-process sandbox fetched via get() starts unconfirmed (homeDirKnown === false) and probes pwd once lazily.
      const external = await client.get(externalId);
      expect(external).not.toBeNull();
      expect(external!.homeDirKnown).toBe(false);
      door.execStdout = ['/Users/rc\n'];
      await expect(external!.resolveHomeDir()).resolves.toBe('/Users/rc');
      expect(external!.homeDirKnown).toBe(true);
      expect(external!.homeDir).toBe('/Users/rc');
      await expect(external!.resolveHomeDir()).resolves.toBe('/Users/rc');
      expect(door.requests.filter((r) => r.target.endsWith('/exec'))).toHaveLength(1);

      // Site allocation payload never carries microVM person paths.
      expect(siteBodies.every((b) => b !== undefined && !('person' in b))).toBe(true);
      const creates = door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes');
      expect(creates.map((r) => r.body.person)).toEqual([
        { name: 'amber', home: '/home/amber' },
        undefined,
        { name: 'rc', home: '/Users/rc' },
      ]);
    } finally {
      client.close();
    }
  });

  it('binds X-Amber-Session-Pass in 1 RTT on sequence-91 create & fork and skips extra /v1/sessions', async () => {
    // A switch to frames uses up its socket, which is what this test is about: so the Door is one from before PLC-22.
    const door = await fakeDoor({
      bindSessionOnCreate: true,
      requireBoundSession: true,
      singleUsePasses: true,
      framesInBody: false,
    });
    const parentSigned = signedPlacement(door.port, BOX_ID);
    const childSigned = signedPlacement(door.port, CHILD_ID);
    let passSeq = 0;
    let siteGets = 0;
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: parentSigned.keys,
      prewarmSessions: 2,
    }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: parentSigned.token,
            create_pass: 'create-pass',
            session_pass: `inline-create-${passSeq++}`,
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        if (method === 'POST' && target === `/api/v1/sandboxes/${BOX_ID}/fork`) {
          return {
            placement_token: childSigned.token,
            fork_pass: 'fork-pass',
            session_pass: `inline-fork-${passSeq++}`,
            sandbox: { id: CHILD_ID, state: 'running' },
          };
        }
        siteGets += 1;
        const id = target.endsWith(CHILD_ID) ? CHILD_ID : BOX_ID;
        return {
          placement_token: id === CHILD_ID ? childSigned.token : parentSigned.token,
          session_pass: `replenish-${passSeq++}`,
          sandbox: { id, state: 'running' },
        };
      },
    });
    try {
      const parent = await client.create();
      await pause(30);
      // Zero POST /v1/sessions and zero site GETs after create: the create socket is already bound!
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
      expect(door.requests[0]?.headers['x-amber-session-pass']).toBe('inline-create-0');
      expect(siteGets).toBe(0);
      expect(door.connections).toBe(1);

      const firstExec = await parent.exec('true');
      expect(firstExec.exitCode).toBe(0);
      // First exec ran directly on the bound create socket (still 1 connection before background replenish).
      await vi.waitFor(() => expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(2));
      expect(siteGets).toBe(2);

      // Fork also binds X-Amber-Session-Pass in 1 RTT and runs its first exec without POST /v1/sessions.
      const sessionsBeforeFork = door.requests.filter((r) => r.target === '/v1/sessions').length;
      const child = await parent.fork({ name: 'forked-child' });
      expect(child.name).toBe('forked-child');
      const forkReq = door.requests.find((r) => r.target === `/v1/boxes/${BOX_ID}/fork`);
      expect(forkReq?.headers['x-amber-session-pass']).toBe('inline-fork-3');
      await pause(30);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(sessionsBeforeFork);
      expect((await child.exec('true')).exitCode).toBe(0);
    } finally {
      client.close();
    }
  });

  it('reuses the inline-bound create socket even when prewarmSessions is 0, and marks seed used on Connection: close', async () => {
    const door = await fakeDoor({
      bindSessionOnCreate: true,
      requireBoundSession: true,
      singleUsePasses: true,
    });
    const client = doorClient(door, {}, undefined, 0);
    try {
      const sandbox = await client.create();
      expect((await sandbox.exec('true')).exitCode).toBe(0);
      expect(door.connections).toBe(1);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
    } finally {
      client.close();
    }

    // If a sequence-91 Door binds the pass but closes the socket, seed.used is still marked true so exec fetches a fresh pass.
    const closingDoor = await fakeDoor({
      bindSessionOnCreate: true,
      requireBoundSession: true,
      singleUsePasses: true,
      closeOnCreate: true,
    });
    const signed = signedPlacement(closingDoor.port);
    let siteGets = 0;
    const closingClient = new AmberClient({
      apiKey: 'test',
      passPubkeys: signed.keys,
      prewarmSessions: 0,
    }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            session_pass: 'spent-on-create',
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        siteGets += 1;
        return {
          placement_token: signed.token,
          session_pass: `fresh-${siteGets}`,
          sandbox: { id: BOX_ID, state: 'running' },
        };
      },
    });
    try {
      const sandbox = await closingClient.create();
      expect((await sandbox.exec('true')).exitCode).toBe(0);
      expect(siteGets).toBe(1);
      expect(closingDoor.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(1);
    } finally {
      closingClient.close();
    }
  });

  it('supports explicit pause(), polling/zero-RTT waitUntilPaused(), resume(), and preserves size/name across pause, resume, and refresh', async () => {
    const door = await fakeDoor({ bindSessionOnCreate: true, requireBoundSession: true });
    const signed = signedPlacement(door.port, BOX_ID);
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: signed.keys,
      prewarmSessions: 0,
    }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: signed.token,
            create_pass: 'create',
            session_pass: 'session-create',
            sandbox: {
              id: BOX_ID,
              state: 'running',
              size: 'm',
              name: 'pausable-box',
              expires_at: '2026-12-10T01:00:00Z',
            },
          };
        }
        return { placement_token: signed.token, session_pass: 'session-next', sandbox: { id: BOX_ID } };
      },
    });
    try {
      await expect(client.pause('bad_id')).rejects.toThrow(/invalid sandbox ID/);
      await expect(client.resume('bad_id')).rejects.toThrow(/invalid sandbox ID/);

      const sandbox = await client.create({ name: 'pausable-box', size: 'm' });
      expect(sandbox.name).toBe('pausable-box');
      expect(sandbox.data.size).toBe('m');
      expect(sandbox.data.expires_at).toBe('2026-12-10T01:00:00Z');

      await expect(sandbox.waitUntilPaused({ timeoutMs: -1 })).rejects.toThrow(/timeoutMs/);
      await expect(sandbox.waitUntilPaused({ pollIntervalMs: 0 })).rejects.toThrow(/pollIntervalMs/);

      // Calling waitUntilPaused() while running polls until deadline and throws a timeout error.
      await expect(sandbox.waitUntilPaused({ timeoutMs: 35, pollIntervalMs: 10 }))
        .rejects.toThrow('Amber timed out waiting for sandbox to pause');
      const timeoutPolls = door.requests.filter((r) => r.method === 'GET' && r.target === `/v1/boxes/${BOX_ID}`).length;
      expect(timeoutPolls).toBeGreaterThanOrEqual(2);
      // Host GET reply carried created_at and omitted expires_at, size, and name: expires_at clears while size & name survive!
      expect(sandbox.name).toBe('pausable-box');
      expect(sandbox.data.size).toBe('m');
      expect(sandbox.data.expires_at).toBeUndefined();

      const paused = await sandbox.pause();
      expect(paused.state).toBe('suspended');
      expect(paused.size).toBe('m');
      expect(paused.name).toBe('pausable-box');
      expect(sandbox.name).toBe('pausable-box');
      expect(sandbox.data.size).toBe('m');

      // Zero extra Door RTTs when already known 'suspended' OR 'paused'!
      const requestsBeforeWait = door.requests.length;
      const waited = await sandbox.waitUntilPaused();
      expect(waited.state).toBe('suspended');
      expect(waited.size).toBe('m');
      expect(waited.name).toBe('pausable-box');
      const pausedStateSandbox = new AmberSandbox(client, { id: BOX_ID, state: 'paused', size: 's', name: 'already-paused' });
      const waitedPaused = await pausedStateSandbox.waitUntilPaused();
      expect(waitedPaused.state).toBe('paused');
      expect(waitedPaused.size).toBe('s');
      expect(door.requests).toHaveLength(requestsBeforeWait);

      const resumed = await sandbox.resume();
      expect(resumed.state).toBe('running');
      expect(resumed.size).toBe('m');
      expect(resumed.name).toBe('pausable-box');
      expect(sandbox.name).toBe('pausable-box');
      expect(sandbox.data.size).toBe('m');

      // Multi-poll transition: running -> running -> suspended (and then running -> paused).
      let pollCount = 0;
      door.boxGetData = (id) => {
        pollCount += 1;
        return {
          id,
          state: pollCount < 3 ? 'running' : 'suspended',
          created_at: '2026-12-10T00:00:00Z',
        };
      };
      const getsBeforeMultiPoll = door.requests.filter((r) => r.method === 'GET' && r.target === `/v1/boxes/${BOX_ID}`).length;
      const autoPaused = await sandbox.waitUntilPaused({ timeoutMs: 2_000, pollIntervalMs: 10 });
      expect(autoPaused.state).toBe('suspended');
      expect(autoPaused.size).toBe('m');
      expect(autoPaused.name).toBe('pausable-box');
      expect(
        door.requests.filter((r) => r.method === 'GET' && r.target === `/v1/boxes/${BOX_ID}`).length - getsBeforeMultiPoll,
      ).toBe(3);

      await sandbox.resume();
      let pausedPollCount = 0;
      door.boxGetData = (id) => {
        pausedPollCount += 1;
        return {
          id,
          state: pausedPollCount < 2 ? 'running' : 'paused',
          created_at: '2026-12-10T00:00:00Z',
        };
      };
      const transitionedToPaused = await sandbox.waitUntilPaused({ timeoutMs: 2_000, pollIntervalMs: 10 });
      expect(transitionedToPaused.state).toBe('paused');

      // Terminal state ('deleting') fails fast without waiting for timeoutMs.
      await sandbox.resume();
      door.boxGetData = (id) => ({ id, state: 'deleting', created_at: '2026-12-10T00:00:00Z' });
      const failFastStart = Date.now();
      await expect(sandbox.waitUntilPaused({ timeoutMs: 5_000, pollIntervalMs: 50 }))
        .rejects.toThrow('Amber sandbox cannot pause from terminal state "deleting"');
      expect(Date.now() - failFastStart).toBeLessThan(300);

      const lifecycleCalls = door.requests.filter((r) => r.target.endsWith('/pause') || r.target.endsWith('/resume'));
      expect(lifecycleCalls.map((r) => ({ method: r.method, target: r.target, body: r.body }))).toEqual([
        { method: 'POST', target: `/v1/boxes/${BOX_ID}/pause`, body: {} },
        { method: 'POST', target: `/v1/boxes/${BOX_ID}/resume`, body: {} },
        { method: 'POST', target: `/v1/boxes/${BOX_ID}/resume`, body: {} },
        { method: 'POST', target: `/v1/boxes/${BOX_ID}/resume`, body: {} },
      ]);
    } finally {
      client.close();
    }
  });

  it('caps background destroy() Door DELETEs to 2 per Door so a burst of 8 hanging destroys never blocks foreground create()', async () => {
    const burstIds = Array.from({ length: 8 }, (_, idx) => trackedBoxId(idx + 1));
    const fgId = trackedBoxId(99);
    const door = await fakeDoor({
      hangDelete: true,
      createBoxIds: [fgId],
    });
    const tokens = new Map<string, string>();
    let sharedKeys = '';
    for (const id of [...burstIds, fgId]) {
      const signed = signedPlacement(door.port, id);
      tokens.set(id, signed.token);
      sharedKeys = signed.keys;
    }
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: sharedKeys,
      timeout: 2_000,
      prewarmSessions: 0,
    }, {
      siteRequest: async (method, target) => {
        if (method === 'DELETE' && target.startsWith('/api/v1/sandboxes/')) {
          const id = decodeURIComponent(target.slice('/api/v1/sandboxes/'.length));
          return { placement_token: tokens.get(id), delete_pass: `del-${id}` };
        }
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: tokens.get(fgId),
            create_pass: 'create-fg',
            session_pass: 'session-fg',
            sandbox: { id: fgId, state: 'running' },
          };
        }
        return {};
      },
    });
    try {
      await Promise.all(burstIds.map((id) => client.destroy(id)));
      await vi.waitFor(() => expect(
        door.requests.filter((r) => r.method === 'DELETE'),
      ).toHaveLength(2));

      // Only 2 of 24 unproven Door slots are occupied by hanging background DELETEs; foreground create() finishes immediately!
      const started = Date.now();
      const fg = await client.create({ name: 'foreground-box' });
      const elapsed = Date.now() - started;
      expect(fg.id).toBe(fgId);
      expect(fg.name).toBe('foreground-box');
      expect(elapsed).toBeLessThan(500);
      expect(door.requests.filter((r) => r.method === 'DELETE')).toHaveLength(2);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('fails closed on non-zero or forbidden pwd in resolveHomeDir() and never poisons #boxHomes or fork_of', async () => {
    const siblingId = 'box_eeeeeeeeeeeeeeee';
    const inheritedChildId = 'box_ffffffffffffffff';
    const door = await fakeDoor({ bindSessionOnCreate: true, requireBoundSession: true });
    const parentSigned = signedPlacement(door.port, BOX_ID);
    const childSigned = signedPlacement(door.port, CHILD_ID);
    const siblingSigned = signedPlacement(door.port, siblingId);
    const inheritedSigned = signedPlacement(door.port, inheritedChildId);
    const tokenFor = (id: string) => (
      id === CHILD_ID
        ? childSigned.token
        : id === siblingId
          ? siblingSigned.token
          : id === inheritedChildId
            ? inheritedSigned.token
            : parentSigned.token
    );
    let passSeq = 0;
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: parentSigned.keys,
      prewarmSessions: 0,
    }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return {
            placement_token: parentSigned.token,
            create_pass: 'create',
            session_pass: `pass-${passSeq++}`,
            sandbox: { id: BOX_ID, state: 'running' },
          };
        }
        if (method === 'GET' && target === '/api/v1/sandboxes') {
          return { sandboxes: [{ id: inheritedChildId, state: 'running', fork_of: BOX_ID }] };
        }
        const id = target.includes(CHILD_ID)
          ? CHILD_ID
          : target.includes(siblingId)
            ? siblingId
            : target.includes(inheritedChildId)
              ? inheritedChildId
              : BOX_ID;
        return {
          placement_token: tokenFor(id),
          session_pass: `pass-${passSeq++}`,
          sandbox: { id, state: 'running' },
        };
      },
    });
    try {
      // 1. Transient non-zero pwd exit throws fail-closed without caching /home/agent, so retry succeeds.
      door.execEnd = { exit_code: 1, duration_ms: 1 };
      door.execStdout = [];
      const unknownChild = new AmberSandbox(client, { id: CHILD_ID, fork_of: BOX_ID }, {}, null);
      await expect(unknownChild.resolveHomeDir()).rejects.toThrow('Amber could not resolve sandbox home directory');
      expect(amberTestHooks.clientState(client).boxHomes).toBe(0);

      // 2. Untrusted child reporting forbidden /etc, /root, colon, or multiline pwd fails closed and never poisons fork_of!
      door.execEnd = { exit_code: 0, duration_ms: 1 };
      for (const maliciousOut of ['/etc\n', '/root\n', '/home/amber:x\n', '/home/amber\n/etc\n', '/home/amber\r\n']) {
        door.execStdout = [maliciousOut];
        await expect(unknownChild.resolveHomeDir()).rejects.toThrow('Amber could not resolve sandbox home directory');
        expect(amberTestHooks.clientState(client).boxHomes).toBe(0);
      }

      // 3. Valid /home/amber\n succeeds and records ONLY CHILD_ID (never parent BOX_ID!).
      door.execStdout = ['/home/amber\n'];
      await expect(unknownChild.resolveHomeDir()).resolves.toBe('/home/amber');
      expect(amberTestHooks.clientState(client).boxHomes).toBe(1);

      // Sibling of BOX_ID does NOT inherit CHILD_ID's probed home because BOX_ID was never written by CHILD_ID!
      door.boxGetData = (id, state) => ({ id, state, fork_of: BOX_ID, created_at: '2026-12-10T00:00:00Z' });
      door.execStdout = ['/home/agent\n'];
      const fetchedSibling = await client.get(siblingId);
      expect(fetchedSibling).not.toBeNull();
      await expect(fetchedSibling!.resolveHomeDir()).resolves.toBe('/home/agent');

      // 4. Parent->child inheritance DOES apply on get() and list() when parent BOX_ID was created with a known person.
      const execCallsBefore = door.requests.filter((r) => r.target.endsWith('/exec')).length;
      const createdParent = await client.create({ person: { name: 'rc', home: '/Users/rc' } });
      expect(createdParent.homeDirKnown).toBe(true);
      expect(createdParent.homeDir).toBe('/Users/rc');
      const listed = await client.list();
      expect(listed[0]?.id).toBe(inheritedChildId);
      expect(listed[0]?.homeDir).toBe('/Users/rc');
      await expect(listed[0]!.resolveHomeDir()).resolves.toBe('/Users/rc');
      const fetchedInherited = await client.get(inheritedChildId);
      expect(fetchedInherited?.homeDir).toBe('/Users/rc');
      await expect(fetchedInherited!.resolveHomeDir()).resolves.toBe('/Users/rc');
      expect(door.requests.filter((r) => r.target.endsWith('/exec'))).toHaveLength(execCallsBefore);
    } finally {
      client.close();
    }
  });

  it('returns from destroy() immediately without waiting for hanging Door cleanup and unrefs background sockets', async () => {
    const door = await fakeDoor({ hangDelete: true });
    const unrefSpy = vi.spyOn(net.Socket.prototype, 'unref');
    const client = doorClient(door, {}, 60_000, 0);
    try {
      const sandbox = await client.create();
      unrefSpy.mockClear();
      const started = Date.now();
      await sandbox.destroy();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(100);
      await vi.waitFor(() => expect(unrefSpy).toHaveBeenCalled());
      await vi.waitFor(() => expect(
        door.requests.some((r) => r.method === 'DELETE' && r.target === `/v1/boxes/${BOX_ID}`),
      ).toBe(true));
    } finally {
      unrefSpy.mockRestore();
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('includes create_parents: true on copyIn only when explicitly requested (sequence-90 safe by default)', async () => {
    const door = await fakeDoor({ copyInMode: 'verify' });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      await sandbox.copyIn('/home/agent/a.txt', Buffer.from('a'));
      await sandbox.copyIn('/home/agent/b.txt', Buffer.from('b'), { createParents: false });
      await sandbox.copyIn('/home/agent/deep/c.txt', Buffer.from('c'), { createParents: true });

      const copies = door.requests.filter((r) => r.target === `/v1/boxes/${BOX_ID}/copy-in`).map((r) => r.body);
      expect(copies).toEqual([
        { path: '/home/agent/a.txt' },
        { path: '/home/agent/b.txt' },
        { path: '/home/agent/deep/c.txt', create_parents: true },
      ]);
      expect('create_parents' in copies[0]).toBe(false);
      expect('create_parents' in copies[1]).toBe(false);
    } finally {
      client.close();
    }
  });

  it('completes a concurrent 24-box Door create burst in one unproven wave without 6-way serialization or 16-socket idle eviction', async () => {
    const burstIds = Array.from({ length: 24 }, (_, idx) => trackedBoxId(idx + 200));
    const door = await fakeDoor({
      bindSessionOnCreate: true,
      requireBoundSession: true,
      singleUsePasses: true,
      createDelayMs: 250,
      createBoxIds: burstIds,
    });
    const tokens = new Map<string, string>();
    let sharedKeys = '';
    for (const id of burstIds) {
      const signed = signedPlacement(door.port, id);
      tokens.set(id, signed.token);
      sharedKeys = signed.keys;
    }
    let nextIdx = 0;
    const siteCalls: string[] = [];
    const place = (create: Record<string, unknown>) => {
      const id = burstIds[nextIdx++];
      return {
        placement_token: tokens.get(id),
        create_pass: `create-${id}`,
        session_pass: `session-${id}`,
        sandbox: { id, state: 'running', labels: create.labels },
      };
    };
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: sharedKeys,
      prewarmSessions: 0,
    }, {
      siteRequest: async (method, target, body) => {
        siteCalls.push(`${method} ${target}`);
        if (method === 'POST' && target === '/api/v1/sandboxes') return place(body!);
        throw new Error(`unexpected site call ${method} ${target}`);
      },
    });
    try {
      const sandboxes = await Promise.all(burstIds.map((_, idx) => client.create({ name: `burst-${idx}` })));
      expect(sandboxes).toHaveLength(24);
      // Each create asked the site alone and made its own Door call.
      expect(siteCalls).toEqual(Array(24).fill('POST /api/v1/sandboxes'));
      // All 24 POST /v1/boxes dials proceed concurrently in a single wave (no 6-slot serialization)
      // and all 24 pre-bound 1-RTT create sockets remain parked (no 16-socket per-host eviction).
      expect(door.maxUnproven).toBe(24);
      expect(door.connections).toBe(24);
      expect(door.open).toBe(24);

      const results = await Promise.all(sandboxes.map((sandbox) => sandbox.exec('true')));
      expect(results.every((res) => res.exitCode === 0)).toBe(true);
      expect(door.requests.filter((r) => r.target === '/v1/sessions')).toHaveLength(0);
      expect(door.connections).toBe(24);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });

  it('sends template to the site only when given, gives the host box-<size> by default, and rejects invalid template slugs', async () => {
    const firstId = trackedBoxId(301);
    const secondId = trackedBoxId(302);
    const thirdId = trackedBoxId(303);
    const door = await fakeDoor({ createBoxIds: [firstId, secondId, thirdId] });
    const firstSigned = signedPlacement(door.port, firstId);
    const secondSigned = signedPlacement(door.port, secondId);
    const thirdSigned = signedPlacement(door.port, thirdId);
    const siteBodies: Array<Record<string, unknown>> = [];
    let idx = 0;
    const client = new AmberClient({
      apiKey: 'test',
      passPubkeys: firstSigned.keys,
      prewarmSessions: 0,
    }, {
      siteRequest: async (method, target, body) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          siteBodies.push({ ...body });
          const current = [
            { id: firstId, token: firstSigned.token },
            { id: secondId, token: secondSigned.token },
            { id: thirdId, token: thirdSigned.token },
          ][idx++];
          return {
            placement_token: current.token,
            create_pass: `create-${current.id}`,
            session_pass: `session-${current.id}`,
            sandbox: { id: current.id, state: 'running' },
          };
        }
        return {};
      },
    });
    try {
      await client.create({ name: 'default-box' });
      await client.create({ name: 'oci-box', template: 'ubuntu-24-04' });
      await client.create({ name: 'small-box', size: 's' });

      expect(siteBodies).toHaveLength(3);
      expect('template' in siteBodies[0]).toBe(false);
      expect(siteBodies[1].template).toBe('ubuntu-24-04');
      expect('template' in siteBodies[2]).toBe(false);

      const hostCreates = door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes');
      expect(hostCreates).toHaveLength(3);
      expect(hostCreates[0].body.template).toBe('box-mu');
      expect(hostCreates[1].body.template).toBe('ubuntu-24-04');
      expect(hostCreates[2].body.template).toBe('box-s');

      for (const bad of [
        '',
        '   ',
        '.ubuntu',
        'ubuntu.24',
        'ubuntu-24.04',
        '../ubuntu',
        'ubuntu/24.04',
        'ubuntu 24',
        `a${'b'.repeat(64)}`,
        123 as unknown as string,
      ]) {
        await expect(client.create({ template: bad })).rejects.toThrow('Amber template must match');
      }
      await expect(client.fork(firstId, { template: 'ubuntu-24-04' } as never))
        .rejects.toThrow("Amber forks keep their parent's disk image");
      // Invalid calls fail closed before sending any site or Door request.
      expect(siteBodies).toHaveLength(3);
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(3);
    } finally {
      client.close();
    }
    await vi.waitFor(() => expect(door.open).toBe(0));
  });
});

describe('Amber volumes', () => {
  const VOLUME_ID = 'vol_aaaaaaaaaaaaaaaa';
  const bind = { id: VOLUME_ID, mount_path: '/data', mode: 'rw', size_gib: 4, expect_new: true };
  const shown = {
    id: VOLUME_ID, name: 'cache', labels: {}, size_gib: 4, state: 'new', attached: [], stored_bytes: null,
    created_at: '2026-12-12T22:00:00.000Z',
  };
  type SiteCall = { method: string; target: string; body?: Record<string, unknown> };

  /**
   * A client whose site places each create with these binds, a fresh create pass each time, and keeps its calls.
   * `failDeletes` site deletes fail with a 503 first. With `siteShowsVolume`, the site's view of the sandbox, in its
   * session and delete replies, says the sandbox holds the volume.
   */
  function volumeClient(
    door: FakeDoor,
    binds: unknown[] | null = [bind],
    options: { failDeletes?: number; siteShowsVolume?: boolean } = {},
  ) {
    const signed = signedPlacement(door.port);
    const child = signedPlacement(door.port, CHILD_ID);
    const site: SiteCall[] = [];
    let creates = 0;
    let failDeletes = options.failDeletes ?? 0;
    const view = { id: BOX_ID, ...(options.siteShowsVolume ? { volumes: [{ id: VOLUME_ID, mount_path: '/data', mode: 'rw' }] } : {}) };
    const client = new AmberClient({ apiKey: 'test', passPubkeys: `${signed.keys}`, prewarmSessions: 0 }, {
      siteRequest: async (method: string, target: string, body?: Record<string, unknown>) => {
        site.push({ method, target, body });
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          creates += 1;
          return {
            placement_token: signed.token, create_pass: `create-${creates}`, session_pass: 'session', sandbox: { id: BOX_ID },
            ...(binds === null ? {} : { volume_binds: binds }),
          };
        }
        if (method === 'POST' && target === `/api/v1/sandboxes/${BOX_ID}/fork`) {
          return { placement_token: child.token, fork_pass: 'fork', session_pass: 'session', sandbox: { id: CHILD_ID } };
        }
        if (method === 'DELETE') {
          if (failDeletes > 0) {
            failDeletes -= 1;
            throw amberTestHooks.safeError('unavailable', 503, 'internal');
          }
          return { placement_token: signed.token, delete_pass: 'delete', ...(options.siteShowsVolume ? { sandbox: view } : {}) };
        }
        if (method === 'GET' && target === '/api/v1/sandboxes') {
          return { sandboxes: [{ id: BOX_ID, volumes: [{ id: VOLUME_ID, mount_path: '/data', mode: 'rw' }] }] };
        }
        return { placement_token: signed.token, session_pass: 'session', sandbox: view };
      },
    });
    return { client, site };
  }

  it('sends the site the volume, and the Door the site\'s bind field for field', async () => {
    const door = await fakeDoor();
    const { client, site } = volumeClient(door);
    try {
      await client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] });
      expect(site[0].body?.volumes).toEqual([{ id: VOLUME_ID, mount_path: '/data', mode: 'rw' }]);
      expect(door.requests.find((r) => r.target === '/v1/boxes')?.body.volumes).toEqual([bind]);
      expect(client.holdsVolume(BOX_ID)).toBe(true);
    } finally {
      client.close();
    }
  });

  it('refuses a create whose site bound no volume, and deletes the placed sandbox', async () => {
    const door = await fakeDoor();
    const { client, site } = volumeClient(door, null);
    try {
      await expect(client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data', mode: 'ro' }] }))
        .rejects.toThrow(/did not bind/);
      expect(door.requests.filter((r) => r.target === '/v1/boxes')).toHaveLength(0);
      expect(site.map((call) => `${call.method} ${call.target}`)).toContain(`DELETE /api/v1/sandboxes/${BOX_ID}`);
      expect(client.holdsVolume(BOX_ID)).toBe(false);
    } finally {
      client.close();
    }
  });

  it('refuses two volumes, a relative mount path and an ID that is not a volume, before it asks the site', async () => {
    const door = await fakeDoor();
    const { client, site } = volumeClient(door);
    try {
      const mount = { id: VOLUME_ID, mountPath: '/data' };
      await expect(client.create({ volumes: [mount, { ...mount, mountPath: '/more' }] })).rejects.toThrow(/one volume at most/);
      await expect(client.create({ volumes: [{ ...mount, mountPath: 'data' }] })).rejects.toThrow(/absolute path/);
      await expect(client.create({ volumes: [{ ...mount, id: 'cache' }] })).rejects.toThrow(/volume ID/);
      expect(site).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  it('waits for the Door to delete a sandbox that holds a volume, and not one that holds none', async () => {
    const door = await fakeDoor({ deleteDelayMs: 150 });
    const { client } = volumeClient(door);
    try {
      const held = await client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] });
      await held.destroy();
      // The host gives the volume back before it answers (VOL-22): so the volume is free when destroy returns.
      expect(door.deletesAnswered).toBe(1);
      expect(client.holdsVolume(BOX_ID)).toBe(false);
      const plain = await client.create();
      await plain.destroy();
      expect(door.deletesAnswered).toBe(1);
      await vi.waitFor(() => expect(door.deletesAnswered).toBe(2));
    } finally {
      client.close();
    }
  });

  it('keeps the volume mark when the site delete fails, so destroy tried again still waits', async () => {
    const door = await fakeDoor({ deleteDelayMs: 150 });
    const { client } = volumeClient(door, [bind], { failDeletes: 1 });
    try {
      const held = await client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] });
      await expect(held.destroy()).rejects.toMatchObject({ status: 503 });
      expect(client.holdsVolume(BOX_ID)).toBe(true);
      await held.destroy();
      expect(door.deletesAnswered).toBe(1);
      expect(client.holdsVolume(BOX_ID)).toBe(false);
    } finally {
      client.close();
    }
  });

  it('waits for the Door when the site\'s delete says a sandbox this client did not make held a volume', async () => {
    const door = await fakeDoor({ deleteDelayMs: 150 });
    const { client } = volumeClient(door, [bind], { siteShowsVolume: true });
    try {
      expect(client.holdsVolume(BOX_ID)).toBe(false);
      await client.destroy(BOX_ID);
      expect(door.deletesAnswered).toBe(1);
    } finally {
      client.close();
    }
  });

  it('learns from the site\'s session reply that a sandbox holds a volume, because the Door\'s view leaves it out', async () => {
    const door = await fakeDoor();
    const { client } = volumeClient(door, [bind], { siteShowsVolume: true });
    try {
      await client.boxInfo(BOX_ID);
      expect(client.holdsVolume(BOX_ID)).toBe(true);
    } finally {
      client.close();
    }
  });

  it('keeps Node running while destroy waits for the Door, and only then', async () => {
    const door = await fakeDoor();
    const { client } = volumeClient(door);
    const request = vi.spyOn(AmberClient.prototype as unknown as { hostPassRequest: (...args: unknown[]) => Promise<unknown> }, 'hostPassRequest');
    const deletes = () => request.mock.calls
      .filter((call) => call[2] === 'DELETE')
      .map((call) => (call[7] as { unrefSocket?: boolean }).unrefSocket);
    try {
      await (await client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] })).destroy();
      expect(deletes()).toEqual([false]);
      await (await client.create()).destroy();
      await vi.waitFor(() => expect(deletes()).toEqual([false, true]));
    } finally {
      request.mockRestore();
      client.close();
    }
  });

  it('knows a listed sandbox holds a volume, so its delete waits too', async () => {
    const door = await fakeDoor();
    const { client } = volumeClient(door);
    try {
      expect(client.holdsVolume(BOX_ID)).toBe(false);
      await client.list();
      expect(client.holdsVolume(BOX_ID)).toBe(true);
    } finally {
      client.close();
    }
  });

  it('asks the site again for a new pass when the host still holds the volume', async () => {
    const door = await fakeDoor({ refuseCreates: 1 });
    const { client, site } = volumeClient(door);
    try {
      await client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] });
      const creates = door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes');
      // The host spends a create pass before it refuses: so each try carries its own.
      expect(creates.map((r) => r.headers.authorization)).toEqual(['AmberPass create-1', 'AmberPass create-2']);
      expect(site.map((call) => `${call.method} ${call.target}`)).toEqual([
        'POST /api/v1/sandboxes',
        `DELETE /api/v1/sandboxes/${BOX_ID}`,
        'POST /api/v1/sandboxes',
      ]);
      // The refused create keeps its sandbox ID on the host: so the next try is a new request, with a new name.
      const [first, second] = site.filter((call) => call.method === 'POST').map((call) => call.body!);
      expect((first.labels as Record<string, string>).computesdk_req).not.toBe((second.labels as Record<string, string>).computesdk_req);
      expect(first.name).not.toBe(second.name);
      expect(client.holdsVolume(BOX_ID)).toBe(true);
    } finally {
      client.close();
    }
  });

  it('gives up after six tries, and never tries again a create with no volume', async () => {
    const door = await fakeDoor({ refuseCreates: 10 });
    const { client } = volumeClient(door);
    try {
      await expect(client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] })).rejects.toMatchObject({ code: 'volume_in_use' });
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(6);
      await expect(client.create()).rejects.toMatchObject({ code: 'volume_in_use' });
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(7);
    } finally {
      client.close();
    }
  });

  it('tries once only when the create\'s timeout is not a number', async () => {
    const door = await fakeDoor({ refuseCreates: 3 });
    const { client } = volumeClient(door);
    try {
      await expect(client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }], readyTimeoutMs: Number.NaN }))
        .rejects.toMatchObject({ code: 'volume_in_use' });
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it('asks the site again after a host that cannot take the volume yet answers moved', async () => {
    const door = await fakeDoor({ refuseCreates: 1, refuseCode: 'moved' });
    const { client, site } = volumeClient(door);
    try {
      const started = Date.now();
      await client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
      const creates = door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes');
      expect(creates.map((r) => r.headers.authorization)).toEqual(['AmberPass create-1', 'AmberPass create-2']);
      expect(site.map((call) => `${call.method} ${call.target}`)).toEqual([
        'POST /api/v1/sandboxes',
        `DELETE /api/v1/sandboxes/${BOX_ID}`,
        'POST /api/v1/sandboxes',
      ]);
    } finally {
      client.close();
    }
  });

  it('stops asking again for a moved volume when the next wait would pass the create\'s timeout', async () => {
    const door = await fakeDoor({ refuseCreates: 10, refuseCode: 'moved' });
    const { client } = volumeClient(door);
    try {
      // Tries at 0 s and 1 s. The next wait, 2 s, would end past 1.5 s.
      await expect(client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }], readyTimeoutMs: 1_500 }))
        .rejects.toMatchObject({ code: 'moved' });
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(2);
      // A create with no volume is never asked again.
      door.refuseCreates = 1;
      await expect(client.create()).rejects.toMatchObject({ code: 'moved' });
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(3);
    } finally {
      client.close();
    }
  });

  it('marks a site refusal of a held volume, so that no one waits for it', async () => {
    const client = new AmberClient({ apiKey: 'test', siteUrl: 'https://explicit.example' }, {
      siteRequest: async (method, target) => {
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          throw amberTestHooks.safeError(`${VOLUME_ID} is attached to ${BOX_ID}.`, 409, 'volume_in_use');
        }
        return { sandboxes: [] };
      },
    });
    await expect(client.create({ volumes: [{ id: VOLUME_ID, mountPath: '/data' }] }))
      .rejects.toMatchObject({ code: 'volume_in_use', volumeHeld: true });
  });

  it('forks without the parent\'s volume only when asked, and says so to the site and the Door', async () => {
    const door = await fakeDoor();
    const { client, site } = volumeClient(door);
    try {
      await client.fork(BOX_ID, { ttlSeconds: null, prewarm: false });
      await client.fork(BOX_ID, { ttlSeconds: null, prewarm: false, detachVolumes: true });
      const forks = site.filter((call) => call.target === `/api/v1/sandboxes/${BOX_ID}/fork`);
      expect(forks.map((call) => call.body?.detach_volumes)).toEqual([undefined, true]);
      const hostForks = door.requests.filter((r) => r.target === `/v1/boxes/${BOX_ID}/fork`);
      expect(hostForks.map((r) => r.body.detach_volumes)).toEqual([undefined, true]);
    } finally {
      client.close();
    }
  });

  it('makes, reads, lists and deletes volumes through the site', async () => {
    const calls: SiteCall[] = [];
    const client = new AmberClient({ apiKey: 'test', siteUrl: 'https://explicit.example' }, {
      siteRequest: async (method, target, body) => {
        calls.push({ method, target, body });
        if (target === `/api/v1/volumes/vol_bbbbbbbbbbbbbbbb`) throw amberTestHooks.safeError('gone', 404, 'not_found');
        if (method === 'GET' && target.startsWith('/api/v1/volumes?')) return { volumes: [shown, { id: 'not-a-volume' }] };
        return shown;
      },
    });
    expect(await client.createVolume({ sizeGib: 4, name: 'cache', labels: { team: 'sdk' } })).toEqual(shown);
    expect(await client.getVolume(VOLUME_ID)).toEqual(shown);
    expect(await client.getVolume('vol_bbbbbbbbbbbbbbbb')).toBeNull();
    expect(await client.listVolumes({ team: 'sdk' })).toEqual([shown]);
    expect(await client.deleteVolume(VOLUME_ID)).toEqual(shown);
    expect(calls).toEqual([
      { method: 'POST', target: '/api/v1/volumes', body: { size_gib: 4, name: 'cache', labels: { team: 'sdk' } } },
      { method: 'GET', target: `/api/v1/volumes/${VOLUME_ID}`, body: undefined },
      { method: 'GET', target: '/api/v1/volumes/vol_bbbbbbbbbbbbbbbb', body: undefined },
      { method: 'GET', target: '/api/v1/volumes?label=team%3Dsdk', body: undefined },
      { method: 'DELETE', target: `/api/v1/volumes/${VOLUME_ID}`, body: undefined },
    ]);
    await expect(client.createVolume({ sizeGib: 65 })).rejects.toThrow(/1 through 64/);
    await expect(client.createVolume({ sizeGib: 1.5 })).rejects.toThrow(/1 through 64/);
    await expect(client.deleteVolume('../sandboxes')).rejects.toThrow(/volume ID/);
    expect(calls).toHaveLength(5);
  });

  it('marks a delete of a volume that a sandbox holds, so that no one waits for it, but not a busy one', async () => {
    let code = 'volume_in_use';
    const client = new AmberClient({ apiKey: 'test', siteUrl: 'https://explicit.example' }, {
      siteRequest: async () => {
        throw amberTestHooks.safeError(`Amber site request failed (409, ${code})`, 409, code);
      },
    });
    await expect(client.deleteVolume(VOLUME_ID)).rejects.toMatchObject({ code: 'volume_in_use', volumeHeld: true });
    code = 'busy';
    const busy = await client.deleteVolume(VOLUME_ID).catch((error: unknown) => error);
    expect(busy).toMatchObject({ code: 'busy' });
    expect(busy).not.toHaveProperty('volumeHeld');
  });
});

describe('AmberClient fork batches', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * A client whose site places each fork as a new child on `mid`, answering the nth fork after `delayMs(n)`. Each
   * child's fork pass names it (`fork-pass:<id>`), so the fake Door makes that child. The client first makes BOX_ID,
   * on a host that says it takes `fork-batch`, unless `parent` says the host does not (`plain`) or the client never
   * made BOX_ID (`unknown`).
   *
   * A counted site call (`count`) is refused with 400 by default, so that each fork asks alone and the host's wave
   * meets the site's single answers. `counts: 'take'` answers it as the site does, and a function answers it in place.
   */
  async function batchClient(
    door: FakeDoor,
    delayMs: (n: number) => number = () => 0,
    siteFails: (n: number) => boolean = () => false,
    { parent = 'batch', mid = 'machine_test', counts = 'refuse' }: {
      parent?: 'batch' | 'plain' | 'unknown';
      mid?: string;
      counts?: 'refuse' | 'take' | ((body: Record<string, unknown>, fork: () => Record<string, unknown>) => unknown);
    } = {},
  ) {
    const site: Array<{ method: string; target: string; body?: Record<string, unknown> }> = [];
    let forks = 0;
    const keys = signedPlacement(door.port).keys;
    const client = new AmberClient({ apiKey: 'test', passPubkeys: keys }, {
      siteRequest: async (method, target, body) => {
        site.push({ method, target, body });
        if (method === 'POST' && target === '/api/v1/sandboxes') {
          return { placement_token: signedPlacement(door.port).token, create_pass: 'create', sandbox: { id: BOX_ID } };
        }
        if (method === 'POST' && /^\/api\/v1\/sandboxes\/box_[a-z2-7]{16}\/fork$/.test(target) && body?.count !== undefined) {
          if (counts === 'refuse') throw amberTestHooks.safeError('Amber site request failed (400, bad_request)', 400, 'bad_request');
          const fork = () => {
            const n = forks++;
            const id = trackedBoxId(1_000 + n);
            return {
              placement_token: signedPlacement(door.port, id, mid).token,
              fork_pass: `fork-pass:${id}`,
              session_pass: `child-session-${n}`,
              sandbox: { id, state: 'running', labels: body.labels },
            };
          };
          if (counts === 'take') return { forks: Array.from({ length: body.count as number }, fork) };
          return await counts(body, fork) as Record<string, unknown>;
        }
        if (method === 'POST' && /^\/api\/v1\/sandboxes\/box_[a-z2-7]{16}\/fork$/.test(target)) {
          const n = forks++;
          const id = trackedBoxId(1_000 + n);
          await pause(delayMs(n));
          if (siteFails(n)) throw amberTestHooks.safeError('Amber site request failed (409, conflict)', 409, 'conflict');
          return {
            placement_token: signedPlacement(door.port, id, mid).token,
            fork_pass: `fork-pass:${id}`,
            session_pass: `child-session-${n}`,
            sandbox: { id, state: 'running', labels: body?.labels },
          };
        }
        return {};
      },
    });
    const prewarmed = vi.spyOn(AmberClient.prototype as unknown as { schedulePrewarm: (id: string, n?: number) => void }, 'schedulePrewarm')
      .mockImplementation(() => undefined);
    door.forkBatch = parent === 'batch';
    if (parent !== 'unknown') {
      expect((await client.create()).id).toBe(BOX_ID);
      prewarmed.mockClear();
      site.length = 0;
    }
    return { client, site, prewarmed };
  }
  const batches = (door: FakeDoor) => door.requests.filter((r) => r.target === `/v1/boxes/${BOX_ID}/fork-batch`);
  const alone = (door: FakeDoor) => door.requests.filter((r) => r.target === `/v1/boxes/${BOX_ID}/fork`);
  const childIds = (from: number, count: number) => Array.from({ length: count }, (_, i) => trackedBoxId(1_000 + from + i));

  it('sends 5 forks that start together as one fork-batch, even when the site answers them a few ms apart', async () => {
    const door = await fakeDoor();
    // The site answers the 5 forks 0, 3, 6, 9 and 12 ms after they start.
    const { client, prewarmed } = await batchClient(door, (n) => n * 3);
    try {
      const children = await Promise.all(Array.from({ length: 5 }, () => client.fork(BOX_ID)));
      const ids = childIds(0, 5);
      expect(children.map((child) => child.id)).toEqual(ids);
      expect(alone(door)).toHaveLength(0);
      const [batch, ...more] = batches(door);
      expect(more).toHaveLength(0);
      // Authorized by the first pass, with every pass in the body, and no idempotency key: the passes are single-use.
      expect(batch.headers.authorization).toBe(`AmberPass fork-pass:${ids[0]}`);
      expect(batch.headers['idempotency-key']).toBeUndefined();
      expect(batch.headers['x-amber-session-pass']).toBeUndefined();
      const sent = batch.body.forks as Array<{ fork_pass: string; options: { labels: Record<string, string> } }>;
      expect(sent.map((fork) => fork.fork_pass)).toEqual(ids.map((id) => `fork-pass:${id}`));
      expect(sent.every((fork) => Object.keys(fork).sort().join() === 'fork_pass,options')).toBe(true);
      expect(new Set(sent.map((fork) => fork.options.labels.computesdk_req)).size).toBe(5);
      // No session was bound on the batch's socket, so each child gets one session made ahead.
      expect(prewarmed.mock.calls).toEqual(ids.map((id) => [id, 1]));
    } finally {
      client.close();
    }
  });

  it('fails only the fork that the host refused in a batch, and deletes that one on the site', async () => {
    const door = await fakeDoor();
    const ids = childIds(0, 3);
    door.forkBatchErrors = new Map([[ids[1], { status: 503, code: 'busy' }]]);
    const { client, site } = await batchClient(door);
    try {
      const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
      expect((outcomes[0] as PromiseFulfilledResult<{ id: string }>).value.id).toBe(ids[0]);
      expect((outcomes[2] as PromiseFulfilledResult<{ id: string }>).value.id).toBe(ids[2]);
      expect((outcomes[1] as PromiseRejectedResult).reason).toMatchObject({ status: 503, code: 'busy' });
      expect(batches(door)).toHaveLength(1);
      expect(site.filter((call) => call.method === 'DELETE').map((call) => call.target)).toEqual([`/api/v1/sandboxes/${ids[1]}`]);
    } finally {
      client.close();
    }
  });

  it('keeps one fork, and a fork with a name, on the single call with its session bound to the socket', async () => {
    const door = await fakeDoor({ bindSessionOnCreate: true });
    const { client, prewarmed } = await batchClient(door);
    try {
      expect((await client.fork(BOX_ID)).id).toBe(childIds(0, 1)[0]);
      await Promise.all([client.fork(BOX_ID, { name: 'one' }), client.fork(BOX_ID, { name: 'two' })]);
      expect(batches(door)).toHaveLength(0);
      const singles = alone(door);
      expect(singles).toHaveLength(3);
      for (const request of singles) {
        expect(request.headers['idempotency-key']).toMatch(/^[0-9a-f]{24}$/);
        expect(request.headers['x-amber-session-pass']).toMatch(/^child-session-\d$/);
      }
      // Each session was bound on its fork's socket, so none is made ahead.
      expect(prewarmed).not.toHaveBeenCalled();
    } finally {
      client.close();
    }
  });

  it('splits 40 forks that start together into batches of 32 and 8', async () => {
    const door = await fakeDoor();
    const { client } = await batchClient(door);
    try {
      const children = await Promise.all(Array.from({ length: 40 }, () => client.fork(BOX_ID)));
      expect(children.map((child) => child.id)).toEqual(childIds(0, 40));
      expect(batches(door).map((r) => (r.body.forks as unknown[]).length)).toEqual([32, 8]);
      expect(alone(door)).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  for (const refusal of [
    { status: 413, code: 'too_large' },
    { status: 400, code: 'usage' },
    { status: 503, code: 'busy', started: false },
  ]) {
    it(`sends each fork alone with its own pass when the host refuses the whole batch before a spend: ${JSON.stringify(refusal)}`, async () => {
      const door = await fakeDoor({ forkBatchRefusal: refusal });
      const { client, site } = await batchClient(door);
      try {
        const children = await Promise.all(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
        const ids = childIds(0, 3);
        expect(children.map((child) => child.id)).toEqual(ids);
        expect(batches(door)).toHaveLength(1);
        expect(alone(door).map((r) => r.headers.authorization).sort()).toEqual(ids.map((id) => `AmberPass fork-pass:${id}`).sort());
        expect(site.filter((call) => call.method === 'DELETE')).toHaveLength(0);
      } finally {
        client.close();
      }
    });
  }

  for (const refusal of [
    { status: 404, code: 'not_found' },
    { status: 405, code: 'method_not_allowed' },
    { status: 503, code: 'busy' },
    { status: 503, code: 'busy', started: true },
    { status: 401, code: 'unauthorized' },
    { status: 409, code: 'moved' },
  ]) {
    it(`fails each fork without sending its pass again when a batch refusal can follow a spend: ${JSON.stringify(refusal)}`, async () => {
      const door = await fakeDoor({ forkBatchRefusal: refusal });
      const { client, site } = await batchClient(door);
      try {
        const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
        for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: { status: refusal.status, code: refusal.code } });
        expect(alone(door)).toHaveLength(0);
        expect(site.filter((call) => call.method === 'DELETE').map((call) => call.target).sort())
          .toEqual(childIds(0, 3).map((id) => `/api/v1/sandboxes/${id}`).sort());
      } finally {
        client.close();
      }
    });
  }

  it('sends the other forks of a wave as soon as a sibling\'s site call fails, with no wait for it', async () => {
    const door = await fakeDoor();
    // The second fork's site call fails after 5 ms; the others are placed at once.
    const { client } = await batchClient(door, (n) => (n === 1 ? 5 : 0), (n) => n === 1);
    try {
      const started = Date.now();
      const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
      expect((outcomes[1] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      expect(batches(door).map((r) => (r.body.forks as Array<{ fork_pass: string }>).map((f) => f.fork_pass)))
        .toEqual([[0, 2].map((n) => `fork-pass:${trackedBoxId(1_000 + n)}`)]);
      expect(alone(door)).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  it('fails the ready forks of a wave when the client closes during their wait', async () => {
    const door = await fakeDoor();
    // The first fork is ready at once and waits for the second, whose site answer comes 200 ms later.
    const { client, site } = await batchClient(door, (n) => (n === 1 ? 200 : 0));
    const outcomes = Promise.allSettled([client.fork(BOX_ID), client.fork(BOX_ID)]);
    await pause(5);
    client.close();
    const [first] = await outcomes;
    expect(first).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/closed before the fork reached its host/) } });
    expect(batches(door)).toHaveLength(0);
    expect(site.filter((call) => call.method === 'DELETE').map((call) => call.target)).toContain(`/api/v1/sandboxes/${trackedBoxId(1_000)}`);
  });

  it('fails each fork of a batch that got no answer, and deletes each on the site', async () => {
    const door = await fakeDoor({ forkBatchRefusal: 'close' });
    const { client, site } = await batchClient(door);
    try {
      const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'rejected', 'rejected']);
      // A pass may be spent with no answer, so no fork is sent again.
      expect(alone(door)).toHaveLength(0);
      expect(site.filter((call) => call.method === 'DELETE').map((call) => call.target).sort())
        .toEqual(childIds(0, 3).map((id) => `/api/v1/sandboxes/${id}`).sort());
    } finally {
      client.close();
    }
  });

  for (const parent of ['plain', 'unknown'] as const) {
    it(`keeps forks that start together on single calls when the parent's host never said it takes batches: ${parent}`, async () => {
      const door = await fakeDoor();
      const { client } = await batchClient(door, () => 0, () => false, { parent });
      try {
        const children = await Promise.all(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
        expect(children.map((child) => child.id)).toEqual(childIds(0, 3));
        expect(batches(door)).toHaveLength(0);
        expect(alone(door)).toHaveLength(3);
      } finally {
        client.close();
      }
    });
  }

  it('sends a fork alone when the site places it on another machine than the one that said it takes batches', async () => {
    const door = await fakeDoor();
    const { client } = await batchClient(door, () => 0, () => false, { mid: 'machine_other' });
    try {
      await Promise.all(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      expect(batches(door)).toHaveLength(0);
      expect(alone(door)).toHaveLength(3);
    } finally {
      client.close();
    }
  });

  it('learns from a fork\'s answer that its host takes batches, so restores of a snapshot go as one batch', async () => {
    const door = await fakeDoor();
    // The client never made BOX_ID, so the snapshot itself is a single fork. Its answer says `fork_batch: true`.
    const { client } = await batchClient(door, () => 0, () => false, { parent: 'unknown' });
    door.forkBatch = true;
    try {
      const snapshot = await client.fork(BOX_ID, { ttlSeconds: null, prewarm: false });
      await Promise.all(Array.from({ length: 3 }, () => client.fork(snapshot.id)));
      const fromSnapshot = door.requests.filter((r) => r.target === `/v1/boxes/${snapshot.id}/fork-batch`);
      expect(fromSnapshot.map((r) => (r.body.forks as unknown[]).length)).toEqual([3]);
    } finally {
      client.close();
    }
  });

  it('sends the next forks alone after the host answers a batch with 404', async () => {
    const door = await fakeDoor({ forkBatchRefusal: { status: 404, code: 'not_found' } });
    const { client } = await batchClient(door);
    try {
      await Promise.allSettled(Array.from({ length: 2 }, () => client.fork(BOX_ID)));
      door.forkBatchRefusal = undefined;
      await Promise.all(Array.from({ length: 2 }, () => client.fork(BOX_ID)));
      expect(batches(door)).toHaveLength(1);
      expect(alone(door)).toHaveLength(2);
    } finally {
      client.close();
    }
  });

  it('learns copy_zstd from the answer to a fork that goes alone', async () => {
    const door = await fakeDoor();
    const { client } = await batchClient(door);
    try {
      expect(amberTestHooks.clientState(client).copyZstdDoors).toBe(0);
      door.copyZstd = 'create';
      await client.fork(BOX_ID);
      expect(alone(door)).toHaveLength(1);
      expect(batches(door)).toHaveLength(0);
      expect(amberTestHooks.clientState(client).copyZstdDoors).toBe(1);
    } finally {
      client.close();
    }
  });

  it('learns copy_zstd from the answer to a fork-batch', async () => {
    const door = await fakeDoor();
    const { client } = await batchClient(door);
    try {
      expect(amberTestHooks.clientState(client).copyZstdDoors).toBe(0);
      door.copyZstd = 'create';
      await Promise.all(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      expect(alone(door)).toHaveLength(0);
      expect(batches(door)).toHaveLength(1);
      expect(amberTestHooks.clientState(client).copyZstdDoors).toBe(1);
    } finally {
      client.close();
    }
  });

  it('refuses a ready timeout that is not a whole number from 1 to 300000 before it asks the site, and the other forks of the wave go on', async () => {
    const door = await fakeDoor();
    const { client, site } = await batchClient(door);
    try {
      for (const readyTimeoutMs of [0, 1.5, 300_001, Number.NaN, 1n, '5000']) {
        await expect(client.fork(BOX_ID, { readyTimeoutMs: readyTimeoutMs as number }))
          .rejects.toThrow('Amber readyTimeoutMs must be an integer from 1 through 300000');
      }
      expect(site).toHaveLength(0);
      const outcomes = await Promise.allSettled([
        client.fork(BOX_ID),
        client.fork(BOX_ID, { readyTimeoutMs: 1n as unknown as number }),
        client.fork(BOX_ID, { readyTimeoutMs: 300_000 }),
        client.fork(BOX_ID),
      ]);
      expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
      // The fork with 300000 ms goes alone, as a batch takes 60000 ms at most.
      expect(batches(door).map((r) => (r.body.forks as unknown[]).length)).toEqual([2]);
      expect(alone(door)).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it('fails each fork of a wave, rather than leaving it waiting, when its batch cannot be prepared', async () => {
    const door = await fakeDoor();
    const { client, site } = await batchClient(door);
    const byteLength = Buffer.byteLength.bind(Buffer);
    vi.spyOn(Buffer, 'byteLength').mockImplementation(((value: string, encoding?: BufferEncoding) => {
      if (typeof value === 'string' && value.includes('"fork_pass"')) throw new Error('the batch could not be measured');
      return byteLength(value, encoding);
    }) as typeof Buffer.byteLength);
    try {
      const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'the batch could not be measured' } });
      }
      expect(batches(door)).toHaveLength(0);
      expect(alone(door)).toHaveLength(0);
      expect(site.filter((call) => call.method === 'DELETE').map((call) => call.target).sort())
        .toEqual(childIds(0, 3).map((id) => `/api/v1/sandboxes/${id}`).sort());
    } finally {
      client.close();
    }
  });

  it('fails the forks of a batch refused before a spend, rather than sending them alone, once the client closed', async () => {
    const door = await fakeDoor({ forkBatchRefusal: { status: 400, code: 'usage' }, forkBatchDelayMs: 100 });
    const { client } = await batchClient(door);
    const outcomes = Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
    for (let waited = 0; batches(door).length === 0 && waited < 2_000; waited += 5) await pause(5);
    expect(batches(door)).toHaveLength(1);
    client.close();
    for (const outcome of await outcomes) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/closed before the fork reached its host/) } });
    }
    expect(alone(door)).toHaveLength(0);
  });

  describe('counted site calls', () => {
    type Call = { method: string; target: string; body?: Record<string, unknown> };
    const posts = (site: Call[]) => site.filter((call) => call.method === 'POST');
    const counted = (site: Call[]) => posts(site).filter((call) => call.body?.count !== undefined);
    const labelOf = (call: Call) => (call.body!.labels as Record<string, string>).computesdk_req;
    /** The labels that the client looked for on the site after a failure (reconcileAllocation). */
    const lookedFor = (site: Call[]) => site.filter((call) => call.method === 'GET').map((call) => call.target.split('computesdk_req=')[1]);
    const doorForks = (door: FakeDoor) => door.requests.filter((r) => r.target.startsWith(`/v1/boxes/${BOX_ID}/fork`));
    const refusal = (status: number, code: string) => amberTestHooks.safeError(`Amber site request failed (${status}, ${code})`, status, code);

    it('asks the site for 5 forks that start together in one call, and sends them to the host in one fork-batch', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { counts: 'take' });
      try {
        const children = await Promise.all(Array.from({ length: 5 }, () => client.fork(BOX_ID)));
        const ids = childIds(0, 5);
        expect(children.map((child) => child.id)).toEqual(ids);
        expect(posts(site)).toHaveLength(1);
        expect(posts(site)[0]!.target).toBe(`/api/v1/sandboxes/${BOX_ID}/fork`);
        expect(posts(site)[0]!.body).toEqual({ count: 5, labels: { computesdk_req: expect.stringMatching(/^[0-9a-f]{24}$/) } });
        expect(alone(door)).toHaveLength(0);
        const [batch, ...more] = batches(door);
        expect(more).toHaveLength(0);
        const sent = batch!.body.forks as Array<{ fork_pass: string; options: { labels: Record<string, string> } }>;
        expect(sent.map((fork) => fork.fork_pass)).toEqual(ids.map((id) => `fork-pass:${id}`));
        expect(sent.every((fork) => fork.options.labels.computesdk_req === labelOf(posts(site)[0]!))).toBe(true);
        expect(lookedFor(site)).toEqual([]);
      } finally {
        client.close();
      }
    });

    it('asks once for each size and lease, and sends alone a fork with labels, a name, or no other fork like it', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { counts: 'take' });
      try {
        await Promise.all([
          client.fork(BOX_ID),
          client.fork(BOX_ID, { size: 's', ttlSeconds: 600 }),
          client.fork(BOX_ID),
          client.fork(BOX_ID, { size: 's', ttlSeconds: 600 }),
          client.fork(BOX_ID, { size: 's' }),
          client.fork(BOX_ID, { labels: { team: 'a' } }),
          client.fork(BOX_ID, { labels: { team: 'a' } }),
          client.fork(BOX_ID, { name: 'named' }),
        ]);
        const bodies = counted(site).map(({ body }) => ({ ...body, labels: undefined }));
        expect(bodies).toEqual([{ count: 2, labels: undefined }, { count: 2, size: 's', ttl_seconds: 600, labels: undefined }]);
        expect(posts(site).length - counted(site).length).toBe(4);
        expect(batches(door).flatMap((batch) => batch.body.forks as unknown[])).toHaveLength(7);
      } finally {
        client.close();
      }
    });

    for (const [status, code] of [[429, 'limit_reached'], [503, 'no_room'], [400, 'bad_request'], [422, 'unprocessable']] as const) {
      it(`asks for each fork alone after the site refused the call before it placed any (${status} ${code})`, async () => {
        const door = await fakeDoor();
        // Alone, the fifth fork does not fit.
        const { client, site } = await batchClient(door, undefined, (n) => n === 4, {
          counts: () => {
            throw refusal(status, code);
          },
        });
        try {
          const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => client.fork(BOX_ID)));
          expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
          const singles = posts(site).filter((call) => call.body?.count === undefined);
          expect(counted(site)).toHaveLength(1);
          expect(singles).toHaveLength(5);
          expect(new Set(singles.map(labelOf)).size).toBe(5);
          expect(lookedFor(site)).toEqual([labelOf(singles[4]!)]);
          expect(batches(door).flatMap((batch) => batch.body.forks as unknown[])).toHaveLength(4);
        } finally {
          client.close();
        }
      });
    }

    for (const [what, failure, looks] of [
      ['503 internal', refusal(503, 'internal'), 1],
      ['409 conflict', refusal(409, 'conflict'), 1],
      ['no answer', amberTestHooks.safeError('Amber site could not be reached'), 2],
    ] as const) {
      it(`never asks again after a call that may have placed forks (${what}): it deletes what the call placed, and each fork fails`, async () => {
        const door = await fakeDoor();
        const { client, site } = await batchClient(door, undefined, undefined, {
          counts: () => {
            throw failure;
          },
        });
        try {
          const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
          for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: failure });
          expect(posts(site)).toHaveLength(1);
          expect(lookedFor(site)).toEqual(Array(looks).fill(labelOf(posts(site)[0]!)));
          expect(doorForks(door)).toHaveLength(0);
        } finally {
          client.close();
        }
      });
    }

    type Forks = Array<Record<string, unknown> & { sandbox?: Record<string, unknown> }>;
    for (const [what, spoil] of [
      ['one fork short', (forks: Forks) => forks.slice(1)],
      ['a sandbox twice', (forks: Forks) => [forks[0], forks[0], forks[2]]],
      ['another label', (forks: Forks) => [{ ...forks[0], sandbox: { ...forks[0]!.sandbox, labels: { computesdk_req: 'other' } } }, ...forks.slice(1)]],
      ['no fork pass', (forks: Forks) => [forks[0], forks[1], { ...forks[2], fork_pass: undefined }]],
      ['no sandbox id', (forks: Forks) => [forks[0], { ...forks[1], sandbox: { state: 'running' } }, forks[2]]],
      ['the parent', (forks: Forks) => [forks[0], { ...forks[1], sandbox: { ...forks[1]!.sandbox, id: BOX_ID } }, forks[2]]],
    ] as const) {
      it(`fails each fork, and deletes what the call placed, when the answer does not match the call (${what})`, async () => {
        const door = await fakeDoor();
        const { client, site } = await batchClient(door, undefined, undefined, {
          counts: (body, fork) => ({ forks: spoil(Array.from({ length: body.count as number }, fork) as Forks) }),
        });
        try {
          const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
          for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: { status: 502, code: 'bad_reply' } });
          expect(lookedFor(site)).toEqual([labelOf(posts(site)[0]!)]);
          expect(site.filter((call) => call.method === 'DELETE')).toEqual([]);
          expect(doorForks(door)).toHaveLength(0);
        } finally {
          client.close();
        }
      });
    }

    it('lets the other forks of the wave go to the host before a failed call looks for what it placed', async () => {
      const door = await fakeDoor();
      const proto = AmberClient.prototype as unknown as {
        forkOnHost: (...args: unknown[]) => Promise<void>;
        reconcileAllocation: (...args: unknown[]) => Promise<void>;
      };
      const toHost = vi.spyOn(proto, 'forkOnHost');
      const sweep = proto.reconcileAllocation;
      const sentAtLook: number[] = [];
      vi.spyOn(proto, 'reconcileAllocation').mockImplementation(function (this: unknown, ...args: unknown[]) {
        sentAtLook.push(toHost.mock.calls.length);
        return sweep.apply(this, args);
      });
      const { client, site } = await batchClient(door, undefined, undefined, {
        counts: async () => {
          await pause(5);
          throw amberTestHooks.safeError('Amber site could not be reached');
        },
      });
      try {
        // The fork with labels is placed alone at once and waits in the wave for the 2 counted forks, which fail 5 ms later.
        const outcomes = await Promise.allSettled([
          client.fork(BOX_ID, { labels: { team: 'a' } }),
          client.fork(BOX_ID),
          client.fork(BOX_ID),
        ]);
        expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
        expect(sentAtLook).toEqual([1]);
        expect(lookedFor(site)).toHaveLength(2);
        // The counted forks left the wave before their look: so the host call did not wait for the wave's 15 ms.
        expect(toHost.mock.calls).toHaveLength(1);
      } finally {
        client.close();
      }
    });

    it('gives the one fork that a site from before count made to the first fork, and asks for the others alone, then and from then on', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { counts: (_body, fork) => fork() });
      try {
        const first = await Promise.all(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
        await Promise.all(Array.from({ length: 2 }, () => client.fork(BOX_ID)));
        expect(first[0]!.id).toBe(trackedBoxId(1_000));
        expect(counted(site)).toHaveLength(1);
        expect(posts(site)).toHaveLength(5);
        expect(lookedFor(site)).toEqual([]);
        expect(site.filter((call) => call.method === 'DELETE')).toEqual([]);
      } finally {
        client.close();
      }
    });

    it('fails each fork, and still asks with count, when the one fork of an answer does not verify', async () => {
      const door = await fakeDoor();
      let spoil = true;
      const { client, site } = await batchClient(door, undefined, undefined, {
        counts: (body, fork) => {
          if (!spoil) return { forks: Array.from({ length: body.count as number }, fork) };
          spoil = false;
          return { sandbox: {} };
        },
      });
      try {
        const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
        for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: { status: 502, code: 'bad_reply' } });
        expect(posts(site)).toHaveLength(1);
        expect(lookedFor(site)).toEqual([labelOf(posts(site)[0]!)]);
        await Promise.all(Array.from({ length: 2 }, () => client.fork(BOX_ID)));
        expect(counted(site).map((call) => call.body!.count)).toEqual([3, 2]);
      } finally {
        client.close();
      }
    });

    it('refuses labels that are not an object and a lease that is not a whole number before the fork joins its wave', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { counts: 'take' });
      try {
        await expect(client.fork(BOX_ID, { labels: null as unknown as Record<string, string> })).rejects.toThrow('Amber labels must be an object');
        await expect(client.fork(BOX_ID, { ttlSeconds: 'null' as unknown as number })).rejects
          .toThrow('Amber ttlSeconds must be null or an integer from 1 through 604800');
        expect(site).toHaveLength(0);
        await Promise.all(Array.from({ length: 5 }, () => client.fork(BOX_ID)));
        expect(counted(site).map((call) => call.body!.count)).toEqual([5]);
        expect(batches(door).map((batch) => (batch.body.forks as unknown[]).length)).toEqual([5]);
      } finally {
        client.close();
      }
    });

    it('fails only the fork that the host refused, and deletes only that fork on the site', async () => {
      const door = await fakeDoor();
      const ids = childIds(0, 3);
      door.forkBatchErrors = new Map([[ids[1]!, { status: 503, code: 'busy' }]]);
      const { client, site } = await batchClient(door, undefined, undefined, { counts: 'take' });
      try {
        const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
        expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
        expect(site.filter((call) => call.method === 'DELETE').map((call) => call.target)).toEqual([`/api/v1/sandboxes/${ids[1]}`]);
        expect(lookedFor(site)).toEqual([]);
      } finally {
        client.close();
      }
    });

    it('asks for 40 forks in calls of 32 and 8', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { counts: 'take' });
      try {
        await Promise.all(Array.from({ length: 40 }, () => client.fork(BOX_ID)));
        expect(counted(site).map((call) => call.body!.count)).toEqual([32, 8]);
        expect(batches(door).flatMap((batch) => batch.body.forks as unknown[])).toHaveLength(40);
      } finally {
        client.close();
      }
    });

    it('fails the forks of a turn, with no site call, when the client closes before they are sent', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { counts: 'take' });
      const outcomes = Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      client.close();
      for (const outcome of await outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber client closed before the fork reached the site' } });
      }
      expect(posts(site)).toHaveLength(0);
    });

    it('fails the forks of a refused call, rather than asking for each alone, once the client closed', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, {
        counts: async () => {
          await pause(50);
          throw refusal(429, 'limit_reached');
        },
      });
      const outcomes = Promise.allSettled(Array.from({ length: 3 }, () => client.fork(BOX_ID)));
      await pause(10);
      client.close();
      for (const outcome of await outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber client closed before the fork reached the site' } });
      }
      expect(posts(site)).toHaveLength(1);
    });

    it('asks for the restores of a snapshot in one call', async () => {
      const door = await fakeDoor();
      const { client, site } = await batchClient(door, undefined, undefined, { parent: 'unknown', counts: 'take' });
      door.forkBatch = true;
      try {
        const snapshot = await client.fork(BOX_ID, { ttlSeconds: null, prewarm: false });
        site.length = 0;
        await Promise.all(Array.from({ length: 5 }, () => client.fork(snapshot.id)));
        expect(posts(site).map((call) => [call.target, call.body!.count])).toEqual([[`/api/v1/sandboxes/${snapshot.id}/fork`, 5]]);
        const fromSnapshot = door.requests.filter((r) => r.target === `/v1/boxes/${snapshot.id}/fork-batch`);
        expect(fromSnapshot.map((r) => (r.body.forks as unknown[]).length)).toEqual([5]);
      } finally {
        client.close();
      }
    });
  });
});

describe('AmberClient creates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type SiteCall = { method: string; target: string; body?: Record<string, unknown> };
  /**
   * A client whose site places each create as a new sandbox of the fake Door, with a create pass that names it.
   * `answer` answers a create in place of the site, which by default places it.
   */
  function createClient(
    door: FakeDoor,
    answer?: (create: Record<string, unknown>, place: (create: Record<string, unknown>) => Record<string, unknown>) => unknown,
  ) {
    const site: SiteCall[] = [];
    let n = 0;
    const place = (create: Record<string, unknown>) => {
      const id = trackedBoxId(2_000 + n++);
      return { placement_token: signedPlacement(door.port, id).token, create_pass: `create-pass:${id}`, sandbox: { id, state: 'running', labels: create.labels } };
    };
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signedPlacement(door.port).keys }, {
      siteRequest: async (method, target, body) => {
        site.push({ method, target, body });
        if (method === 'POST' && target === '/api/v1/sandboxes') return (answer ? await answer(body!, place) : place(body!)) as Record<string, unknown>;
        if (method === 'GET') return { sandboxes: [] };
        return {};
      },
    });
    vi.spyOn(AmberClient.prototype as unknown as { schedulePrewarm: (id: string, n?: number) => void }, 'schedulePrewarm')
      .mockImplementation(() => undefined);
    return { client, site };
  }
  const posts = (site: SiteCall[]) => site.filter((call) => call.method === 'POST').map((call) => call.target);
  const labelOf = (create: Record<string, unknown>) => (create.labels as Record<string, string>).computesdk_req;
  /** The labels that the client looked for on the site after a create failed (reconcileAllocation). */
  const lookedFor = (site: SiteCall[]) => site.filter((call) => call.method === 'GET').map((call) => call.target.split('computesdk_req=')[1]);
  const refusal = (status: number, code: string) => amberTestHooks.safeError(`Amber site request failed (${status}, ${code})`, status, code);
  const many = <T,>(n: number, make: () => Promise<T>) => Promise.allSettled(Array.from({ length: n }, make));

  it('sends each create of a turn alone, as POST /api/v1/sandboxes with the body it had, and makes each on its Door', async () => {
    const door = await fakeDoor();
    const { client, site } = createClient(door);
    try {
      const made = await Promise.all(Array.from({ length: 5 }, () => client.create()));
      expect(posts(site)).toEqual(Array(5).fill('/api/v1/sandboxes'));
      for (const call of site) expect(Object.keys(call.body!).sort()).toEqual(['labels', 'name', 'size', 'ttl_seconds']);
      expect(new Set(site.map((call) => labelOf(call.body!))).size).toBe(5);
      expect(made.map((sandbox) => sandbox.id).sort()).toEqual(Array.from({ length: 5 }, (_, i) => trackedBoxId(2_000 + i)).sort());
      const doorCreates = door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes');
      expect(doorCreates.map((r) => r.headers.authorization).sort()).toEqual(made.map((sandbox) => `AmberPass create-pass:${sandbox.id}`).sort());
    } finally {
      client.close();
    }
  });

  it('looks for the sandbox of a refused create only when the refusal can come after a placement', async () => {
    const door = await fakeDoor();
    const refusals = [refusal(429, 'limit_reached'), refusal(503, 'no_room'), refusal(400, 'bad_request'), refusal(500, 'internal')];
    let n = 0;
    let afterPlacement = '';
    const { client, site } = createClient(door, (create, place) => {
      const refused = refusals[n++];
      if (!refused) return place(create);
      if (refused.status === 500) afterPlacement = labelOf(create);
      throw refused;
    });
    try {
      const outcomes = await many(6, () => client.create());
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(2);
      const reasons = outcomes.flatMap((o) => (o.status === 'rejected' ? [o.reason as { status: number; code: string }] : []));
      expect(reasons.map(({ status, code }) => `${status} ${code}`).sort())
        .toEqual(['400 bad_request', '429 limit_reached', '500 internal', '503 no_room']);
      expect(door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes')).toHaveLength(2);
      // Only the 500 can come after a placement: the refusals before one need no look for their sandbox.
      expect(lookedFor(site)).toEqual([afterPlacement]);
    } finally {
      client.close();
    }
  });

  for (const [what, failure, looks] of [
    ['503', amberTestHooks.safeError('Amber site request failed (503, internal)', 503, 'internal'), 1],
    ['no answer', amberTestHooks.safeError('Amber site could not be reached'), 2],
  ] as const) {
    it(`fails a create that may have been placed (${what}), sends it only once, and looks for its sandbox by its label`, async () => {
      const door = await fakeDoor();
      const { client, site } = createClient(door, () => {
        throw failure;
      });
      try {
        const outcomes = await many(3, () => client.create());
        for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: failure });
        expect(posts(site)).toEqual(Array(3).fill('/api/v1/sandboxes'));
        // With no answer, a look that found nothing looks once more: the site can commit after the connection broke.
        const labels = site.filter((call) => call.method === 'POST').map((call) => labelOf(call.body!));
        expect(lookedFor(site).sort()).toEqual(labels.flatMap((label) => Array(looks).fill(label)).sort());
        expect(door.requests.filter((r) => r.target === '/v1/boxes')).toHaveLength(0);
      } finally {
        client.close();
      }
    });
  }

  it('fails a create whose body cannot be sent, with no site call and no look for its sandbox', async () => {
    const door = await fakeDoor();
    const { client, site } = createClient(door);
    try {
      const outcomes = await Promise.allSettled([
        client.create(),
        client.create({ labels: { bad: 1n as unknown as string } }),
        client.create(),
      ]);
      expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
      expect(posts(site)).toEqual(Array(2).fill('/api/v1/sandboxes'));
      expect(lookedFor(site)).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('looks for the sandboxes of creates with no answer at most 8 at a time, and deletes one that the site placed late', async () => {
    let label0 = '';
    let now = 0;
    let most = 0;
    const looks: string[] = [];
    const deletes: string[] = [];
    const late = trackedBoxId(5_000);
    const failure = amberTestHooks.safeError('Amber site could not be reached');
    const client = new AmberClient({ apiKey: 'test', prewarmSessions: 0 }, {
      siteRequest: async (method, target, body) => {
        if (method === 'POST') {
          label0 ||= labelOf(body!);
          throw failure;
        }
        if (method === 'DELETE') {
          deletes.push(target);
          return {};
        }
        const label = target.split('computesdk_req=')[1]!;
        now += 1;
        most = Math.max(most, now);
        await pause(5);
        now -= 1;
        looks.push(label);
        // The site placed the first create after the connection broke: the second look finds it.
        const placedLate = label === label0 && looks.filter((each) => each === label).length === 2;
        return { sandboxes: placedLate ? [{ id: late, labels: { computesdk_req: label } }] : [] };
      },
    });
    try {
      const outcomes = await many(20, () => client.create());
      for (const outcome of outcomes) expect(outcome).toMatchObject({ status: 'rejected', reason: failure });
      expect(most).toBe(8);
      expect(looks).toHaveLength(40);
      expect(deletes).toEqual([`/api/v1/sandboxes/${late}`]);
    } finally {
      client.close();
    }
  });

  it('does not look again for a sandbox once the client closed during the wait', async () => {
    const looks: string[] = [];
    const client = new AmberClient({ apiKey: 'test', prewarmSessions: 0 }, {
      siteRequest: async (method, target) => {
        if (method === 'POST') throw amberTestHooks.safeError('Amber site could not be reached');
        looks.push(target);
        return { sandboxes: [] };
      },
    });
    const started = Date.now();
    const outcome = client.create().catch((error: unknown) => error);
    await pause(30);
    client.close();
    expect(await outcome).toMatchObject({ message: 'Amber site could not be reached' });
    expect(Date.now() - started).toBeLessThan(140);
    await pause(200);
    expect(looks).toHaveLength(1);
  });

  describe('through a local HTTPS site', () => {
    type Seen = { method: string; target: string; body?: Record<string, unknown> };
    afterEach(() => {
      const options = amberTestHooks.siteAgent.options as Record<string, unknown>;
      delete options.ca;
      delete options.lookup;
      amberTestHooks.siteAgent.destroy();
    });
    /** A site on this machine, reached as door.test through the client's own HTTPS agent, which trusts its CERT. */
    async function localSite(answer: (seen: Seen, res: import('node:http').ServerResponse) => void) {
      const seen: Seen[] = [];
      const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
        const parts: Buffer[] = [];
        req.on('data', (part: Buffer) => parts.push(part));
        req.on('end', () => {
          const raw = Buffer.concat(parts).toString();
          const call = { method: req.method!, target: req.url!, body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined };
          seen.push(call);
          answer(call, res);
        });
      });
      server.on('secureConnection', (socket) => {
        openSockets.add(socket);
        socket.on('close', () => openSockets.delete(socket));
      });
      openServers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      Object.assign(amberTestHooks.siteAgent.options as Record<string, unknown>, {
        ca: CERT,
        lookup: (_host: string, options: { all?: boolean }, done: (...args: unknown[]) => void) => (options?.all
          ? done(null, [{ address: '127.0.0.1', family: 4 }])
          : done(null, '127.0.0.1', 4)),
      });
      const client = new AmberClient({
        apiKey: 'test',
        siteUrl: `https://door.test:${(server.address() as { port: number }).port}`,
        prewarmSessions: 0,
      });
      return { client, seen };
    }
    const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    it('fails a create at once, sends it only once, and looks for its sandbox, when the answer is cut after its head', async () => {
      const { client, seen } = await localSite((call, res) => {
        if (call.method === 'POST') {
          res.writeHead(201, { 'content-type': 'application/json', 'content-length': '8192' });
          res.write('{"sandbox":');
          setTimeout(() => res.socket?.destroy(), 10);
          return;
        }
        json(res, 200, { sandboxes: [] });
      });
      try {
        const started = Date.now();
        const outcomes = await many(3, () => client.create());
        expect(Date.now() - started).toBeLessThan(2_000);
        for (const outcome of outcomes) {
          expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber site response ended before it was complete' } });
          expect(((outcome as PromiseRejectedResult).reason as { status?: number }).status).toBeUndefined();
        }
        const posted = seen.filter((call) => call.method === 'POST');
        expect(posted.map((call) => call.target)).toEqual(Array(3).fill('/api/v1/sandboxes'));
        const labels = posted.map((call) => labelOf(call.body!));
        const looked = seen.filter((call) => call.method === 'GET').map((call) => decodeURIComponent(call.target).split('computesdk_req=')[1]);
        expect(looked.sort()).toEqual([...labels, ...labels].sort());
      } finally {
        client.close();
      }
    });

    it('keeps the status of a refusal whose body is not JSON', async () => {
      const { client } = await localSite((call, res) => {
        if (call.method === 'GET') return json(res, 200, { sandboxes: [] });
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html>Bad gateway</html>');
      });
      try {
        await expect(client.create()).rejects.toMatchObject({ status: 502, code: 'unknown' });
      } finally {
        client.close();
      }
    });
  });
});

describe('Amber site over HTTP/2', () => {
  type Call = {
    method: string;
    target: string;
    body?: Record<string, unknown>;
    headers: http2.IncomingHttpHeaders;
    /** The site connection that carried it, numbered from 0 in the order they opened. */
    connection: number;
    stream: http2.ServerHttp2Stream;
  };
  type SiteCaller = {
    requestSite(
      method: string,
      target: string,
      body?: Record<string, unknown>,
      signal?: AbortSignal,
      timeoutMs?: number,
    ): Promise<unknown>;
  };
  const pool = amberTestHooks.sitePool;
  const { NGHTTP2_CANCEL, NGHTTP2_INTERNAL_ERROR, NGHTTP2_NO_ERROR, NGHTTP2_REFUSED_STREAM } = http2.constants;
  afterEach(() => {
    const options = amberTestHooks.siteAgent.options as Record<string, unknown>;
    delete options.ca;
    delete options.lookup;
    amberTestHooks.siteAgent.destroy();
    pool.reset();
    Object.assign(pool.settings, { maxStreams: 100, maxConnections: 8, idleMs: 90_000, zeroLimitWaitMs: 50, prewarm: false });
  });

  /** Points the site dial and SITE_AGENT at this machine for door.test, and trusts the test CERT. */
  function trustLocalSite(): void {
    Object.assign(amberTestHooks.siteAgent.options as Record<string, unknown>, {
      ca: CERT,
      lookup: (_host: string, options: { all?: boolean }, done: (...args: unknown[]) => void) => (options?.all
        ? done(null, [{ address: '127.0.0.1', family: 4 }])
        : done(null, '127.0.0.1', 4)),
    });
  }

  async function listening(server: net.Server): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return (server.address() as net.AddressInfo).port;
  }

  /** A site on this machine that speaks only h2, reached as door.test. `answer` gets each call once its body is in. */
  async function h2Site(
    answer: (call: Call, calls: Call[]) => void,
    settings?: http2.Settings,
    later?: (call: Call) => void,
  ) {
    const calls: Call[] = [];
    const numbers = new WeakMap<object, number>();
    let connections = 0;
    const server = http2.createSecureServer({ key: KEY, cert: CERT, allowHTTP1: false, settings });
    server.on('secureConnection', (socket: tls.TLSSocket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    server.on('session', (session) => {
      numbers.set(session, connections);
      connections += 1;
    });
    server.on('stream', (stream, headers) => {
      const parts: Buffer[] = [];
      stream.on('error', () => undefined);
      stream.on('data', (part: Buffer) => parts.push(part));
      stream.on('end', () => {
        const raw = Buffer.concat(parts).toString();
        const call: Call = {
          method: String(headers[':method']),
          target: String(headers[':path']),
          body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined,
          headers,
          connection: numbers.get(stream.session as object) ?? -1,
          stream,
        };
        calls.push(call);
        if (later && call.connection > 0) later(call);
        else answer(call, calls);
      });
    });
    openServers.push(server);
    const port = await listening(server);
    trustLocalSite();
    const siteUrl = `https://door.test:${port}`;
    return {
      server,
      calls,
      siteUrl,
      connections: () => connections,
      client: (config: AmberConfig = {}) => new AmberClient({ apiKey: 'test', siteUrl, prewarmSessions: 0, ...config }),
    };
  }

  function reply(stream: http2.ServerHttp2Stream, status: number, body: unknown): void {
    if (stream.closed || stream.destroyed) return;
    stream.respond({ ':status': status, 'content-type': 'application/json' });
    stream.end(JSON.stringify(body));
  }

  const lease = `/api/v1/sandboxes/${BOX_ID}/lease`;
  // Origins that the tests before these left in the pool, as HTTP/1.1 sites, do not count here.
  beforeEach(() => pool.reset());

  it('sends 100 calls at once as streams of one TLS connection, the one a new client dialed ahead', async () => {
    pool.settings.prewarm = true;
    const site = await h2Site((_call, calls) => {
      // No call is answered before all 100 are open at once.
      if (calls.length === 100) for (const each of calls) reply(each.stream, 200, {});
    });
    const client = site.client({ prewarmSite: true });
    try {
      expect(pool.state()).toEqual([{ origin: site.siteUrl, http1: false, dialing: true, streams: [] }]);
      await Promise.all(Array.from({ length: 100 }, () => client.extendLease(BOX_ID, 60)));
      expect(site.connections()).toBe(1);
      expect(site.calls).toHaveLength(100);
      for (const call of site.calls) {
        expect(call).toMatchObject({ method: 'POST', target: lease, body: { ttl_seconds: 60 }, connection: 0 });
        expect(call.headers).toMatchObject({
          // The bare host, as HTTP/1.1 sends it in Host, not Node's `host:443`.
          ':authority': new URL(site.siteUrl).host,
          authorization: 'Bearer test',
          'content-type': 'application/json',
          'user-agent': 'computesdk-amber',
        });
      }
      // Each stream gives its place back when it closes, just after its answer.
      await vi.waitFor(() => expect(pool.state()).toEqual([{ origin: site.siteUrl, http1: false, dialing: false, streams: [0] }]));
    } finally {
      client.close();
    }
  });

  it('opens another connection only when each one carries its most streams, and one dial serves every waiting call', async () => {
    pool.settings.maxStreams = 5;
    const site = await h2Site((_call, calls) => {
      if (calls.length === 12) for (const each of calls) reply(each.stream, 200, {});
    });
    const client = site.client();
    try {
      await Promise.all(Array.from({ length: 12 }, () => client.extendLease(BOX_ID, 60)));
      expect(site.connections()).toBe(3);
      const per = [0, 1, 2].map((n) => site.calls.filter((call) => call.connection === n).length);
      expect(per).toEqual([5, 5, 2]);
    } finally {
      client.close();
    }
  });

  it('keeps to the site\'s own stream limit when it is under 100', async () => {
    pool.settings.prewarm = true;
    let acknowledged = false;
    const site = await h2Site((_call, calls) => {
      if (calls.length === 6) for (const each of calls) reply(each.stream, 200, {});
    }, { maxConcurrentStreams: 5 });
    site.server.on('session', (session) => session.once('localSettings', () => {
      acknowledged = true;
    }));
    const client = site.client({ prewarmSite: true });
    try {
      // The client acknowledged the site's SETTINGS on the connection it dialed ahead, so it knows the limit.
      await vi.waitFor(() => expect(acknowledged).toBe(true));
      await Promise.all(Array.from({ length: 6 }, () => client.extendLease(BOX_ID, 60)));
      expect(site.connections()).toBe(2);
      expect(site.calls.filter((call) => call.connection === 0)).toHaveLength(5);
    } finally {
      client.close();
    }
  });

  it('sends a call that the site refused unread once more, and only once, so a create refused twice is never looked for', async () => {
    let refusals = 1;
    const site = await h2Site((call) => {
      if (call.method === 'POST' && refusals > 0) {
        refusals -= 1;
        call.stream.close(NGHTTP2_REFUSED_STREAM);
        return;
      }
      reply(call.stream, 200, { sandboxes: [] });
    });
    const client = site.client();
    try {
      await client.extendLease(BOX_ID, 60);
      expect(site.calls.map((call) => call.target)).toEqual([lease, lease]);
      refusals = 3;
      const failed = await client.create().catch((error: unknown) => error);
      expect(failed).toMatchObject({ name: 'AmberError', message: 'Amber site could not be reached' });
      await pause(200);
      // Two creates went, both refused unread, and no sweep looked for a sandbox that the site never placed.
      expect(site.calls.slice(2).map((call) => `${call.method} ${call.target}`)).toEqual([
        'POST /api/v1/sandboxes',
        'POST /api/v1/sandboxes',
      ]);
      expect(refusals).toBe(1);
    } finally {
      client.close();
    }
  });

  it('moves a call that a GOAWAY left unread to a new connection', async () => {
    const site = await h2Site((call, calls) => {
      // The site reads the first stream, then says GOAWAY with that stream as its last: the second one is unread.
      if (calls.length !== 2) return;
      call.stream.session?.goaway(NGHTTP2_NO_ERROR, calls[0].stream.id);
      reply(calls[0].stream, 200, {});
    }, undefined, (call) => call.connection > 0 && reply(call.stream, 200, {}));
    const client = site.client();
    try {
      await Promise.all([client.extendLease(BOX_ID, 60), client.extendLease(BOX_ID, 60)]);
      expect(site.calls.map((call) => call.connection)).toEqual([0, 0, 1]);
      expect(site.connections()).toBe(2);
      await vi.waitFor(() => expect(pool.state()[0].streams).toEqual([0]));
    } finally {
      client.close();
    }
  });

  it('never sends a call again once the site may have read it, and a create cut after its head looks for its sandbox', async () => {
    const site = await h2Site((call) => {
      if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
      if (call.target === '/api/v1/sandboxes') {
        call.stream.respond({ ':status': 201, 'content-type': 'application/json', 'content-length': '8192' });
        call.stream.write('{"sandbox":');
        setTimeout(() => call.stream.close(NGHTTP2_INTERNAL_ERROR), 10);
        return;
      }
      call.stream.close(NGHTTP2_INTERNAL_ERROR);
    });
    const client = site.client();
    try {
      await expect(client.extendLease(BOX_ID, 60)).rejects.toMatchObject({ message: 'Amber site could not be reached' });
      const failed = await client.create().catch((error: unknown) => error);
      expect(failed).toMatchObject({ message: 'Amber site response ended before it was complete' });
      expect((failed as { status?: number }).status).toBeUndefined();
      const posts = site.calls.filter((call) => call.method === 'POST');
      expect(posts.map((call) => call.target)).toEqual([lease, '/api/v1/sandboxes']);
      const label = (posts[1].body!.labels as Record<string, string>).computesdk_req;
      const looked = site.calls.filter((call) => call.method === 'GET');
      expect(looked.length).toBeGreaterThan(0);
      for (const call of looked) expect(decodeURIComponent(call.target)).toContain(`computesdk_req=${label}`);
    } finally {
      client.close();
    }
  });

  it('never takes an answer that a reset cut for a whole one, even when its bytes so far are valid JSON', async () => {
    const site = await h2Site((call) => {
      call.stream.respond({ ':status': 200, 'content-type': 'application/json' });
      call.stream.write('{}');
      // A reset with no END_STREAM, after the first bytes reached the client.
      setTimeout(() => call.stream.destroy(new Error('cut')), 20);
    });
    const client = site.client();
    try {
      await expect(client.extendLease(BOX_ID, 60)).rejects.toMatchObject({
        message: 'Amber site response ended before it was complete',
      });
      expect(site.calls).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it('aborts, times out and caps an answer as the HTTP/1.1 path does, and keeps the connection for the next call', async () => {
    const resets: Array<[string, number]> = [];
    const site = await h2Site((call) => {
      call.stream.on('close', () => resets.push([call.target, call.stream.rstCode]));
      if (call.target === '/big') {
        call.stream.respond({ ':status': 200, 'content-type': 'application/json' });
        call.stream.write(Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
      } else if (call.target === '/ok') {
        reply(call.stream, 200, { ok: true });
      } else if (call.target === '/refused') {
        reply(call.stream, 503, { error: { code: 'no_room' } });
      } else if (call.target === '/plain') {
        call.stream.respond({ ':status': 502, 'content-type': 'text/html' });
        call.stream.end('<html>Bad gateway</html>');
      }
      // '/hang' never answers.
    });
    const client = site.client({ timeout: 300 });
    const request = (target: string, signal?: AbortSignal) =>
      (client as unknown as SiteCaller).requestSite('GET', target, undefined, signal);
    try {
      const controller = new AbortController();
      const aborted = request('/hang', controller.signal);
      await vi.waitFor(() => expect(site.calls).toHaveLength(1));
      controller.abort();
      await expect(aborted).rejects.toMatchObject({ message: 'Amber site request aborted' });
      const started = Date.now();
      await expect(request('/hang')).rejects.toMatchObject({ message: 'Amber site request timed out' });
      expect(Date.now() - started).toBeLessThan(2_000);
      await expect(request('/big')).rejects.toMatchObject({ message: 'Amber site response is too large' });
      await expect(request('/refused')).rejects.toMatchObject({ status: 503, code: 'no_room' });
      await expect(request('/plain')).rejects.toMatchObject({ status: 502, code: 'unknown' });
      await expect(request('/ok')).resolves.toEqual({ ok: true });
      expect(site.connections()).toBe(1);
      // The client cancels each stream that it gave up on: the two hung ones and the one that grew too large.
      await vi.waitFor(() => expect(resets).toHaveLength(6));
      expect(resets.filter(([, code]) => code === NGHTTP2_CANCEL).map(([target]) => target).sort())
        .toEqual(['/big', '/hang', '/hang']);
    } finally {
      client.close();
    }
  });

  it('never resends a stream at or below the last stream of a GOAWAY with an error code, and the create looks for its sandbox', async () => {
    const site = await h2Site((call) => {
      if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
      // The site read this create, then ends the connection with code 7: Node gives the open stream rstCode 7 too.
      call.stream.session?.goaway(NGHTTP2_REFUSED_STREAM, call.stream.id);
    });
    const client = site.client();
    try {
      const failed = await client.create().catch((error: unknown) => error);
      expect(failed).toMatchObject({ message: 'Amber site could not be reached' });
      expect((failed as { status?: number }).status).toBeUndefined();
      const posts = site.calls.filter((call) => call.method === 'POST');
      expect(posts.map((call) => call.target)).toEqual(['/api/v1/sandboxes']);
      const label = (posts[0].body!.labels as Record<string, string>).computesdk_req;
      const looked = site.calls.filter((call) => call.method === 'GET');
      expect(looked.length).toBeGreaterThan(0);
      for (const call of looked) expect(decodeURIComponent(call.target)).toContain(`computesdk_req=${label}`);
    } finally {
      client.close();
    }
  });

  it('fails a clean reset before any head with no status, and an answer short of its content-length as a cut one', async () => {
    const site = await h2Site((call) => {
      if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
      if (call.target === lease) {
        // RST_STREAM(NO_ERROR) with no head: Node still ends the stream, as if it had an empty answer.
        call.stream.close(NGHTTP2_NO_ERROR);
        return;
      }
      call.stream.respond({ ':status': 201, 'content-type': 'application/json', 'content-length': '100' });
      // Valid JSON so far, then RST_STREAM(NO_ERROR) with no END_STREAM.
      call.stream.write('{"sandbox":{}}');
      setTimeout(() => call.stream.destroy(), 20);
    });
    const client = site.client();
    try {
      const reset = await client.extendLease(BOX_ID, 60).catch((error: unknown) => error);
      expect(reset).toMatchObject({ message: 'Amber site could not be reached' });
      expect((reset as { status?: number }).status).toBeUndefined();
      const cut = await client.create().catch((error: unknown) => error);
      expect(cut).toMatchObject({ message: 'Amber site response ended before it was complete' });
      expect((cut as { status?: number }).status).toBeUndefined();
      expect(site.calls.filter((call) => call.method === 'POST').map((call) => call.target))
        .toEqual([lease, '/api/v1/sandboxes']);
      expect(site.calls.filter((call) => call.method === 'GET').length).toBeGreaterThan(0);
    } finally {
      client.close();
    }
  });

  it('keeps to maxConnections, where a call waits for a free stream within its own time', async () => {
    pool.settings.maxStreams = 1;
    pool.settings.maxConnections = 2;
    const site = await h2Site((call) => setTimeout(() => reply(call.stream, 200, {}), 20));
    const client = site.client();
    try {
      await Promise.all(Array.from({ length: 5 }, () => client.extendLease(BOX_ID, 60)));
      expect(site.calls).toHaveLength(5);
      expect(site.connections()).toBe(2);
    } finally {
      client.close();
    }
  });

  it('fails each create of a turn at once, as never sent, when the dial fails, with no second dial', async () => {
    let attempts = 0;
    const gone = net.createServer((socket) => {
      attempts += 1;
      socket.destroy();
    });
    openServers.push(gone as unknown as tls.Server);
    const port = await listening(gone);
    trustLocalSite();
    const client = new AmberClient({ apiKey: 'test', siteUrl: `https://door.test:${port}`, prewarmSessions: 0 });
    try {
      const outcomes = await Promise.allSettled([client.create(), client.create(), client.create()]);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber site could not be reached' } });
      }
      await pause(200);
      // One dial for the whole turn, and no sweep: nothing of these creates went out.
      expect(attempts).toBe(1);
      await expect(client.create()).rejects.toMatchObject({ message: 'Amber site could not be reached' });
      await pause(200);
      expect(attempts).toBe(2);
    } finally {
      client.close();
    }
  });

  it('gives a site that allows no stream none, and the calls fail within their own time', async () => {
    pool.settings.prewarm = true;
    pool.settings.maxConnections = 3;
    let acknowledged = 0;
    const site = await h2Site(() => undefined, { maxConcurrentStreams: 0 });
    site.server.on('session', (session) => session.once('localSettings', () => {
      acknowledged += 1;
    }));
    const client = site.client({ prewarmSite: true, timeout: 400 });
    try {
      await vi.waitFor(() => expect(acknowledged).toBe(1));
      const started = Date.now();
      const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => client.extendLease(BOX_ID, 60)));
      expect(Date.now() - started).toBeLessThan(3_000);
      // The connection dialed ahead, whose limit of 0 is known, takes no call, so the calls go to a new one. When the
      // site's 0 reaches that one, nghttp2 refuses each queued stream: each call goes once more, on a third, and then
      // fails as never sent.
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber site could not be reached' } });
      }
      expect(site.connections()).toBe(3);
      expect(site.calls).toEqual([]);
    } finally {
      client.close();
    }
  });

  it('wakes a call at once when the site raises a stream limit of 0, on the connection it has', async () => {
    pool.settings.prewarm = true;
    pool.settings.maxConnections = 1;
    // So long that only the site's new SETTINGS can wake the call in time.
    pool.settings.zeroLimitWaitMs = 10_000;
    const sessions: http2.ServerHttp2Session[] = [];
    let shut = false;
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    site.server.on('session', (session) => {
      sessions.push(session);
      session.on('localSettings', (settings) => {
        if (settings.maxConcurrentStreams === 0) shut = true;
      });
      session.settings({ maxConcurrentStreams: 0 });
    });
    const client = site.client({ prewarmSite: true });
    try {
      await vi.waitFor(() => expect(shut).toBe(true));
      const started = Date.now();
      const call = client.extendLease(BOX_ID, 60);
      await pause(50);
      expect(site.calls).toEqual([]);
      sessions[0]!.settings({ maxConcurrentStreams: 1 });
      await call;
      expect(Date.now() - started).toBeLessThan(2_000);
      expect([site.connections(), site.calls.length]).toEqual([1, 1]);
    } finally {
      client.close();
    }
  });

  it('fails a call fast, as never sent, at a site whose every connection allows no stream', async () => {
    pool.settings.prewarm = true;
    pool.settings.maxConnections = 1;
    let acknowledged = 0;
    const site = await h2Site(() => undefined, { maxConcurrentStreams: 0 });
    site.server.on('session', (session) => session.once('localSettings', () => {
      acknowledged += 1;
    }));
    const client = site.client({ prewarmSite: true, timeout: 10_000 });
    try {
      await vi.waitFor(() => expect(acknowledged).toBe(1));
      const started = Date.now();
      await expect(client.extendLease(BOX_ID, 60)).rejects.toMatchObject({ message: 'Amber site could not be reached' });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(site.calls).toEqual([]);
      // The call ends after three connections, and the last one stays in the pool.
      expect(site.connections()).toBe(3);
      expect(pool.state().map((entry) => entry.streams)).toEqual([[0]]);
    } finally {
      client.close();
    }
  });

  it('drops no connection for a call whose own time ran out, while a call with more time waits on it', async () => {
    pool.settings.prewarm = true;
    pool.settings.maxConnections = 1;
    // So long that the short call's time runs out first, in its wait.
    pool.settings.zeroLimitWaitMs = 10_000;
    const sessions: http2.ServerHttp2Session[] = [];
    let shut = false;
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    site.server.on('session', (session) => {
      sessions.push(session);
      session.on('localSettings', (settings) => {
        if (settings.maxConcurrentStreams === 0) shut = true;
      });
      session.settings({ maxConcurrentStreams: 0 });
    });
    const client = site.client({ prewarmSite: true });
    const caller = client as unknown as SiteCaller;
    try {
      await vi.waitFor(() => expect(shut).toBe(true));
      const long = caller.requestSite('POST', lease, { ttl_seconds: 60 }, undefined, 5_000);
      await expect(caller.requestSite('POST', lease, { ttl_seconds: 60 }, undefined, 20))
        .rejects.toMatchObject({ message: 'Amber site request timed out' });
      sessions[0]!.settings({ maxConcurrentStreams: 1 });
      await expect(long).resolves.toEqual({});
      expect([site.connections(), site.calls.length]).toEqual([1, 1]);
    } finally {
      client.close();
    }
  });

  it('closes a connection whose limit fell to 0 and dials a new one, when no stream of the pool can free', async () => {
    pool.settings.prewarm = true;
    pool.settings.maxConnections = 1;
    let first: http2.ServerHttp2Session | undefined;
    let shut = false;
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    site.server.on('session', (session) => {
      if (first) return;
      first = session;
      session.on('localSettings', (settings) => {
        if (settings.maxConcurrentStreams === 0) shut = true;
      });
      session.settings({ maxConcurrentStreams: 0 });
    });
    const client = site.client({ prewarmSite: true });
    try {
      await vi.waitFor(() => expect(shut).toBe(true));
      const started = Date.now();
      await client.extendLease(BOX_ID, 60);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(site.connections()).toBe(2);
      expect(site.calls.map((call) => call.connection)).toEqual([1]);
      await vi.waitFor(() => expect(first!.closed || first!.destroyed).toBe(true));
    } finally {
      client.close();
    }
  });

  it('keeps a dial that a call with a short timeout started for the calls that wait longer', async () => {
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    const port = Number(new URL(site.siteUrl).port);
    // A TCP relay that holds each connection for 300 ms before it reaches the site.
    const relay = net.createServer((inbound) => {
      inbound.on('error', () => undefined);
      openSockets.add(inbound as tls.TLSSocket);
      setTimeout(() => {
        const out = net.connect(port, '127.0.0.1');
        out.on('error', () => undefined);
        openSockets.add(out as tls.TLSSocket);
        inbound.pipe(out).pipe(inbound);
      }, 300);
    });
    openServers.push(relay as unknown as tls.Server);
    const relayPort = await listening(relay);
    const client = new AmberClient({ apiKey: 'test', siteUrl: `https://door.test:${relayPort}`, prewarmSessions: 0 });
    const caller = client as unknown as SiteCaller;
    try {
      const short = caller.requestSite('POST', lease, { ttl_seconds: 60 }, undefined, 50);
      const long = caller.requestSite('POST', lease, { ttl_seconds: 60 }, undefined, 5_000);
      await expect(short).rejects.toMatchObject({ message: 'Amber site request timed out' });
      await expect(long).resolves.toEqual({});
      expect(site.connections()).toBe(1);
      expect(site.calls).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it('never reuses a connection verified under another CA', async () => {
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    const client = site.client();
    try {
      await client.extendLease(BOX_ID, 60);
      expect(site.connections()).toBe(1);
      // A public root CA, which did not sign the site's certificate.
      (amberTestHooks.siteAgent.options as Record<string, unknown>).ca = tls.rootCertificates[0];
      await expect(client.extendLease(BOX_ID, 60)).rejects.toMatchObject({ message: 'Amber site could not be reached' });
      expect(site.calls).toHaveLength(1);
      expect(site.connections()).toBe(1);
    } finally {
      client.close();
    }
  });

  it('dials ahead when amber() is made with prewarmSite: true', async () => {
    pool.settings.prewarm = true;
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    amber({ apiKey: 'test-factory', siteUrl: site.siteUrl, prewarmSessions: 0, prewarmSite: true });
    await vi.waitFor(() => expect(site.connections()).toBe(1));
    expect(site.calls).toEqual([]);
  });

  it('keeps at most 64 origins, and ends the one used least recently', async () => {
    pool.settings.prewarm = true;
    const gone = net.createServer();
    const deadPort = await listening(gone);
    await new Promise<void>((resolve) => gone.close(() => resolve()));
    trustLocalSite();
    const warm = (n: number) => new AmberClient({
      apiKey: 'test', siteUrl: `https://o${n}.test:${deadPort}`, prewarmSessions: 0, prewarmSite: true,
    }).close();
    for (let n = 0; n < 64; n += 1) warm(n);
    // The first origin is used again, so the second is the one used least recently.
    warm(0);
    warm(64);
    const origins = pool.state().map((entry) => new URL(entry.origin).hostname);
    expect(origins).toHaveLength(64);
    expect(origins).toContain('o0.test');
    expect(origins).not.toContain('o1.test');
    expect(origins.at(-1)).toBe('o64.test');
  });

  it('ends an HTTP/1.1 call at its deadline, even while its answer trickles in', async () => {
    const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      // A byte every 30 ms: the socket never goes quiet for the call's whole time.
      const tick = setInterval(() => res.write(' '), 30);
      res.on('close', () => clearInterval(tick));
    });
    server.on('secureConnection', (socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    openServers.push(server);
    const siteUrl = `https://door.test:${await listening(server)}`;
    trustLocalSite();
    const client = new AmberClient({ apiKey: 'test', siteUrl, prewarmSessions: 0, timeout: 300 });
    try {
      const started = Date.now();
      await expect(client.extendLease(BOX_ID, 60)).rejects.toMatchObject({ message: 'Amber site request timed out' });
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      client.close();
    }
  });

  it('clears the clock of an HTTP/1.1 call that is aborted', async () => {
    const server = https.createServer({ key: KEY, cert: CERT }, (req) => req.resume());
    server.on('secureConnection', (socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    openServers.push(server);
    let heard = 0;
    server.on('request', () => {
      heard += 1;
    });
    const siteUrl = `https://door.test:${await listening(server)}`;
    trustLocalSite();
    const client = new AmberClient({ apiKey: 'test', siteUrl, prewarmSessions: 0 });
    const caller = client as unknown as SiteCaller;
    const clocks: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const set = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      const timer = realSetTimeout(run, ms);
      // The call's time, less what passed before each timer was armed.
      if (ms !== undefined && ms > 120_000 && ms <= 123_456) clocks.push(timer);
      return timer;
    }) as typeof setTimeout);
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const controller = new AbortController();
      const call = caller.requestSite('POST', lease, { ttl_seconds: 60 }, controller.signal, 123_456);
      await vi.waitFor(() => expect(heard).toBe(1));
      controller.abort();
      await expect(call).rejects.toMatchObject({ message: 'Amber site request aborted' });
      // The dial's wait and the call's own clock: each timer armed for the call's time is cleared once it ends.
      expect(clocks.length).toBeGreaterThan(0);
      for (const clock of clocks) expect(cleared).toHaveBeenCalledWith(clock);
    } finally {
      set.mockRestore();
      cleared.mockRestore();
      client.close();
    }
  });

  it('sends its calls through the HTTP/1.1 agent when the site does not offer h2', async () => {
    pool.settings.prewarm = true;
    const versions: string[] = [];
    const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
      versions.push(req.httpVersion);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    server.on('secureConnection', (socket) => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    openServers.push(server);
    const siteUrl = `https://door.test:${await listening(server)}`;
    trustLocalSite();
    const client = new AmberClient({ apiKey: 'test', siteUrl, prewarmSessions: 0, prewarmSite: true });
    try {
      await Promise.all(Array.from({ length: 3 }, () => client.extendLease(BOX_ID, 60)));
      expect(versions).toEqual(['1.1', '1.1', '1.1']);
      expect(pool.state()).toEqual([{ origin: siteUrl, http1: true, dialing: false, streams: [] }]);
    } finally {
      client.close();
    }
  });

  it('dials ahead for the production site or prewarmSite: true, never on this machine or with a fake site', async () => {
    expect(amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test' }, () => ({})).prewarmSite).toBe(true);
    expect(amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', prewarmSite: false }, () => ({})).prewarmSite).toBe(false);
    expect(amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', siteUrl: 'https://door.test' }, () => ({})).prewarmSite)
      .toBe(false);
    expect(() => amberTestHooks.resolveAmberConfigWithDoor({ apiKey: 'test', prewarmSite: 'yes' as unknown as boolean }, () => ({})))
      .toThrow('Amber prewarmSite must be true or false');
    pool.settings.prewarm = true;
    const site = await h2Site((call) => reply(call.stream, 200, {}));
    const { port } = new URL(site.siteUrl);
    new AmberClient({ apiKey: 'test', siteUrl: site.siteUrl, prewarmSessions: 0 }).close();
    new AmberClient({ apiKey: 'test', siteUrl: `https://localhost:${port}`, prewarmSessions: 0, prewarmSite: true }).close();
    new AmberClient({ apiKey: 'test', siteUrl: `https://127.0.0.1:${port}`, prewarmSessions: 0, prewarmSite: true }).close();
    new AmberClient({ apiKey: 'test', siteUrl: site.siteUrl, prewarmSessions: 0, prewarmSite: true }, { siteRequest: async () => ({}) }).close();
    await pause(100);
    expect(site.connections()).toBe(0);
    expect(pool.state()).toEqual([]);
    new AmberClient({ apiKey: 'test', siteUrl: site.siteUrl, prewarmSessions: 0, prewarmSite: true }).close();
    await vi.waitFor(() => expect(site.connections()).toBe(1));

    const gone = net.createServer();
    const deadPort = await listening(gone);
    await new Promise<void>((resolve) => gone.close(() => resolve()));
    const offline = new AmberClient({ apiKey: 'test', siteUrl: `https://door.test:${deadPort}`, prewarmSessions: 0, prewarmSite: true });
    try {
      await vi.waitFor(() => expect(pool.state().find((entry) => entry.origin.endsWith(`:${deadPort}`))).toEqual(
        { origin: `https://door.test:${deadPort}`, http1: false, dialing: false, streams: [] },
      ));
      await expect(offline.extendLease(BOX_ID, 60)).rejects.toMatchObject({ message: 'Amber site could not be reached' });
    } finally {
      offline.close();
    }
  });

  it('lets Node exit while a connection idles, and while a dial ahead is still out', async () => {
    const ts = (await import('typescript')).default;
    const dir = fs.mkdtempSync(join(tmpdir(), 'amber-site-h2-'));
    try {
      const source = fs.readFileSync(join(__dirname, '..', 'client.ts'), 'utf8');
      const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      fs.writeFileSync(join(dir, 'client.mjs'), compiled.outputText);
      fs.writeFileSync(join(dir, 'child.mjs'), [
        "import { AmberClient, amberTestHooks } from './client.mjs';",
        'const [port, mode] = process.argv.slice(2);',
        'Object.assign(amberTestHooks.siteAgent.options, {',
        '  ca: process.env.SITE_CA,',
        "  lookup: (_host, options, done) => (options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)),",
        '});',
        "const client = new AmberClient({ apiKey: 'test', siteUrl: `https://door.test:${port}`, prewarmSessions: 0, prewarmSite: true });",
        `if (mode === 'call') await client.extendLease('${BOX_ID}', 60);`,
        "import { writeSync } from 'node:fs';",
        "process.on('exit', () => writeSync(1, JSON.stringify(amberTestHooks.sitePool.state())));",
      ].join('\n'));
      const run = (port: number, mode: string) => new Promise<{ ms: number; out: string }>((resolve, reject) => {
        const started = Date.now();
        execFile(process.execPath, [join(dir, 'child.mjs'), String(port), mode], {
          env: { ...process.env, SITE_CA: CERT },
          timeout: 20_000,
        }, (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}\n${stderr}`));
          else resolve({ ms: Date.now() - started, out: stdout });
        });
      });

      const site = await h2Site((call) => reply(call.stream, 200, {}));
      const port = Number(new URL(site.siteUrl).port);
      const called = await run(port, 'call');
      expect(JSON.parse(called.out)).toEqual([{ origin: site.siteUrl, http1: false, dialing: false, streams: [0] }]);
      expect(site.calls).toHaveLength(1);
      expect(called.ms).toBeLessThan(10_000);

      // A site that takes the TCP connection and never answers TLS: the dial ahead is still out when the script ends.
      const silent = net.createServer((socket) => {
        socket.on('error', () => undefined);
        openSockets.add(socket as tls.TLSSocket);
      });
      openServers.push(silent as unknown as tls.Server);
      const silentPort = await listening(silent);
      const warmed = await run(silentPort, 'warm');
      expect(JSON.parse(warmed.out)).toEqual([
        { origin: `https://door.test:${silentPort}`, http1: false, dialing: true, streams: [] },
      ]);
      expect(warmed.ms).toBeLessThan(10_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  describe('creates of one turn', () => {
    const noRoom = { error: { code: 'no_room', message: 'No room.' } };
    const labelOf = (body: unknown) => ((body as Record<string, unknown>).labels as Record<string, string>).computesdk_req;
    const asked = (calls: Call[]) => calls.map((call) => `${call.method} ${call.target}`);
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('go as batch calls of about equal size, at most 100, and a create alone goes as before', async () => {
      const site = await h2Site((call) => {
        if (call.target === '/api/v1/sandboxes/batch') {
          const creates = call.body!.creates as unknown[];
          reply(call.stream, 200, { results: creates.map(() => ({ status: 503, body: noRoom })) });
        } else if (call.method === 'POST') {
          reply(call.stream, 503, noRoom);
        } else {
          reply(call.stream, 200, { sandboxes: [] });
        }
      });
      const client = site.client();
      try {
        await expect(client.create()).rejects.toMatchObject({ status: 503, code: 'no_room' });
        expect(asked(site.calls)).toEqual(['POST /api/v1/sandboxes']);

        const hundred = await Promise.allSettled(Array.from({ length: 100 }, () => client.create()));
        for (const outcome of hundred) {
          expect(outcome).toMatchObject({ status: 'rejected', reason: { status: 503, code: 'no_room', name: 'AmberError' } });
        }
        const batch = site.calls[1];
        expect(asked(site.calls.slice(1))).toEqual(['POST /api/v1/sandboxes/batch']);
        const bodies = batch.body!.creates as Record<string, unknown>[];
        expect(bodies).toHaveLength(100);
        for (const body of bodies) expect(Object.keys(body).sort()).toEqual(['labels', 'name', 'size', 'ttl_seconds']);
        expect(new Set(bodies.map(labelOf)).size).toBe(100);

        const many = await Promise.allSettled(Array.from({ length: 101 }, () => client.create()));
        expect(many.every((outcome) => outcome.status === 'rejected')).toBe(true);
        const batches = site.calls.slice(2);
        expect(asked(batches)).toEqual(Array(2).fill('POST /api/v1/sandboxes/batch'));
        expect(batches.map((call) => (call.body!.creates as unknown[]).length)).toEqual([51, 50]);
        expect(site.connections()).toBe(1);
      } finally {
        client.close();
      }
    });

    it('give each create its own result: a placed one goes on to its Door, and a failure looks only for its own sandbox', async () => {
      vi.spyOn(AmberClient.prototype as unknown as { schedulePrewarm: (id: string, n?: number) => void }, 'schedulePrewarm')
        .mockImplementation(() => undefined);
      const door = await fakeDoor();
      const placedId = trackedBoxId(3_000);
      const site = await h2Site((call) => {
        if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
        const [first, second, third] = call.body!.creates as Record<string, unknown>[];
        reply(call.stream, 200, { results: [
          {
            status: 201,
            body: {
              placement_token: signedPlacement(door.port, placedId).token,
              create_pass: `create-pass:${placedId}`,
              sandbox: { id: placedId, state: 'running', labels: first.labels },
            },
          },
          { status: 422, body: { error: { code: 'bad_request', message: 'No.' } } },
          { status: 500, body: { error: { code: 'internal', message: 'Something went wrong.' } } },
        ] });
        expect([second, third].every((body) => typeof labelOf(body) === 'string')).toBe(true);
      });
      const client = site.client({ passPubkeys: signedPlacement(door.port).keys });
      try {
        const [made, badRequest, internal] = await Promise.allSettled(Array.from({ length: 3 }, () => client.create()));
        expect(made).toMatchObject({ status: 'fulfilled', value: { id: placedId } });
        expect(badRequest).toMatchObject({ status: 'rejected', reason: { status: 422, code: 'bad_request' } });
        expect(internal).toMatchObject({ status: 'rejected', reason: { status: 500, code: 'internal' } });
        const creates = site.calls[0].body!.creates as Record<string, unknown>[];
        const looked = site.calls.filter((call) => call.method === 'GET')
          .map((call) => decodeURIComponent(call.target).split('computesdk_req=')[1]);
        expect([...new Set(looked)]).toEqual([labelOf(creates[2])]);
        const doorCreates = door.requests.filter((r) => r.method === 'POST' && r.target === '/v1/boxes');
        expect(doorCreates.map((r) => r.headers.authorization)).toEqual([`AmberPass create-pass:${placedId}`]);
      } finally {
        client.close();
      }
    });

    it('go alone when the site has no batch route, then and from then on', async () => {
      const site = await h2Site((call) => {
        if (call.target === '/api/v1/sandboxes/batch') return reply(call.stream, 404, { error: { code: 'not_found' } });
        if (call.method === 'POST') return reply(call.stream, 503, noRoom);
        reply(call.stream, 200, { sandboxes: [] });
      });
      const client = site.client();
      try {
        const first = await Promise.allSettled(Array.from({ length: 3 }, () => client.create()));
        expect(first.every((outcome) => outcome.status === 'rejected' && (outcome.reason as { code?: string }).code === 'no_room'))
          .toBe(true);
        await Promise.allSettled(Array.from({ length: 2 }, () => client.create()));
        expect(asked(site.calls)).toEqual([
          'POST /api/v1/sandboxes/batch',
          ...Array(5).fill('POST /api/v1/sandboxes'),
        ]);
        const batched = (site.calls[0].body!.creates as unknown[]).map(labelOf);
        expect(site.calls.slice(1, 4).map((call) => labelOf(call.body)).sort()).toEqual([...batched].sort());
      } finally {
        client.close();
      }
    });

    it('fail every create of a batch that the site answered inconsistently, and each looks only for its own sandbox', async () => {
      let shape = '';
      const site = await h2Site((call) => {
        if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
        const [a, b] = (call.body!.creates as Record<string, unknown>[]).map((body) => body.labels);
        const placed = (id: string, labels: unknown) => ({ status: 201, body: { sandbox: { id, state: 'placing', labels } } });
        const one = 'box_aaaaaaaaaaaaaaaa';
        const two = 'box_bbbbbbbbbbbbbbbb';
        const results: Record<string, unknown[]> = {
          duplicate: [placed(one, a), placed(one, b)],
          swapped: [placed(one, b), placed(two, a)],
          noStatus: [{ status: 0, body: {} }, placed(two, b)],
          notObject: [{ status: 201, body: 'not an object' }, placed(two, b)],
          badId: [placed('box_bad', a), placed(two, b)],
        };
        reply(call.stream, 200, { results: results[shape] });
      });
      const client = site.client();
      try {
        for (shape of ['duplicate', 'swapped', 'noStatus', 'notObject', 'badId']) {
          const before = site.calls.length;
          const outcomes = await Promise.allSettled([client.create(), client.create()]);
          for (const outcome of outcomes) {
            expect(outcome).toMatchObject({
              status: 'rejected',
              reason: { message: 'Amber site returned an inconsistent create batch' },
            });
            expect(((outcome as PromiseRejectedResult).reason as { status?: number }).status).toBeUndefined();
          }
          const calls = site.calls.slice(before);
          expect(asked(calls.filter((call) => call.method === 'POST'))).toEqual(['POST /api/v1/sandboxes/batch']);
          const labels = (calls[0].body!.creates as unknown[]).map(labelOf);
          const looked = calls.filter((call) => call.method === 'GET')
            .map((call) => decodeURIComponent(call.target).split('computesdk_req=')[1]);
          expect([...new Set(looked)].sort()).toEqual([...labels].sort());
          // No create took a sandbox that the batch named, so none deleted one.
          expect(calls.filter((call) => call.method === 'DELETE')).toEqual([]);
        }
      } finally {
        client.close();
      }
    });

    it('fail creates that wait for their turn when the client closes, with nothing sent and nothing looked for', async () => {
      const site = await h2Site((call) => reply(call.stream, 200, { sandboxes: [] }));
      const client = site.client();
      const waiting = [client.create(), client.create(), client.create()];
      client.close();
      const outcomes = await Promise.allSettled(waiting);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber client is closed' } });
      }
      await expect(client.create()).rejects.toMatchObject({ message: 'Amber client is closed' });
      await pause(200);
      expect(site.calls).toEqual([]);
      expect(site.connections()).toBe(0);
    });

    it('keep the batches of two clients apart on the one connection they share', async () => {
      const site = await h2Site((call) => {
        if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
        reply(call.stream, 200, { results: (call.body!.creates as unknown[]).map(() => ({ status: 503, body: noRoom })) });
      });
      const first = site.client({ apiKey: 'key-first' });
      const second = site.client({ apiKey: 'key-second' });
      try {
        await Promise.allSettled([first.create(), second.create(), first.create(), second.create(), first.create()]);
        const batches = site.calls.filter((call) => call.target === '/api/v1/sandboxes/batch');
        expect(batches.map((call) => [call.headers.authorization, (call.body!.creates as unknown[]).length]).sort())
          .toEqual([['Bearer key-first', 3], ['Bearer key-second', 2]]);
        expect(site.connections()).toBe(1);
      } finally {
        first.close();
        second.close();
      }
    });

    it('send nothing for a create that waits for a stream when its client closes, and leave the other client alone', async () => {
      pool.settings.maxStreams = 1;
      pool.settings.maxConnections = 1;
      let release: () => void = () => undefined;
      const site = await h2Site((call) => {
        if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
        // The first create holds the one stream until the test lets it go.
        release = () => reply(call.stream, 503, noRoom);
      });
      const first = site.client();
      const second = site.client();
      try {
        const held = first.create();
        await vi.waitFor(() => expect(site.calls).toHaveLength(1));
        const waiting = second.create();
        await pause(50);
        second.close();
        await expect(waiting).rejects.toMatchObject({ message: 'Amber client is closed' });
        release();
        await expect(held).rejects.toMatchObject({ status: 503, code: 'no_room' });
        await pause(100);
        expect(asked(site.calls)).toEqual(['POST /api/v1/sandboxes']);
      } finally {
        first.close();
        second.close();
      }
    });

    it('send nothing for the creates alone that wait for a stream when the client closes, and warn of nothing', async () => {
      pool.settings.maxStreams = 1;
      pool.settings.maxConnections = 1;
      let release: () => void = () => undefined;
      const site = await h2Site((call) => {
        if (call.target === '/api/v1/sandboxes/batch') return reply(call.stream, 404, { error: { code: 'not_found' } });
        // The first create alone holds the one stream until the test lets it go.
        if (call.method === 'POST') {
          release = () => reply(call.stream, 503, noRoom);
          return;
        }
        reply(call.stream, 200, { sandboxes: [] });
      });
      const warnings: Error[] = [];
      const warned = (warning: Error) => warnings.push(warning);
      process.on('warning', warned);
      const client = site.client();
      try {
        // Two creates of one turn learn that the site has no batch route, and then go alone.
        const learned = [client.create(), client.create()];
        await vi.waitFor(() => expect(asked(site.calls)).toEqual(['POST /api/v1/sandboxes/batch', 'POST /api/v1/sandboxes']));
        // More than the 10 listeners on one signal after which Node 20 warns, each on the client's close.
        const waiting = Array.from({ length: 12 }, () => client.create());
        await pause(100);
        client.close();
        const ended = await Promise.allSettled(waiting);
        for (const outcome of ended) {
          expect(outcome).toMatchObject({ status: 'rejected', reason: { message: 'Amber client is closed' } });
        }
        release();
        const reasons = (await Promise.allSettled(learned))
          .map((outcome) => ((outcome as PromiseRejectedResult).reason as { message: string; code?: string }));
        expect(reasons.map((reason) => reason.code ?? reason.message).sort()).toEqual(['Amber client is closed', 'no_room']);
        await pause(100);
        expect(asked(site.calls)).toEqual(['POST /api/v1/sandboxes/batch', 'POST /api/v1/sandboxes']);
        expect(warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning')).toEqual([]);
      } finally {
        process.off('warning', warned);
        client.close();
      }
    });

    it('send nothing for a create that waits for an HTTP/1.1 socket when its client closes', async () => {
      const agent = amberTestHooks.siteAgent as https.Agent;
      const limit = agent.maxSockets;
      agent.maxSockets = 1;
      let posts = 0;
      let release: () => void = () => undefined;
      const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
        req.resume();
        if (req.method !== 'POST') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ sandboxes: [] }));
          return;
        }
        posts += 1;
        // The first create holds the one socket until the test lets it go.
        release = () => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify(noRoom));
        };
      });
      server.on('secureConnection', (socket) => {
        openSockets.add(socket);
        socket.on('close', () => openSockets.delete(socket));
      });
      openServers.push(server);
      const siteUrl = `https://door.test:${await listening(server)}`;
      trustLocalSite();
      const client = new AmberClient({ apiKey: 'test', siteUrl, prewarmSessions: 0 });
      try {
        const held = client.create();
        await vi.waitFor(() => expect(posts).toBe(1));
        const queued = client.create();
        await pause(50);
        client.close();
        await expect(queued).rejects.toMatchObject({ message: 'Amber client is closed' });
        release();
        await expect(held).rejects.toMatchObject({ status: 503, code: 'no_room' });
        await pause(100);
        expect(posts).toBe(1);
      } finally {
        agent.maxSockets = limit;
        client.close();
      }
    });

    it('fail each create of a batch cut before its answer, never send one again, and each looks for its own sandbox', async () => {
      const site = await h2Site((call) => {
        if (call.method === 'GET') return reply(call.stream, 200, { sandboxes: [] });
        call.stream.close(NGHTTP2_INTERNAL_ERROR);
      });
      const client = site.client();
      try {
        const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () => client.create()));
        const reasons = outcomes.map((outcome) => (outcome as PromiseRejectedResult).reason as { message: string; status?: number });
        expect(reasons.map((reason) => [reason.message, reason.status])).toEqual(
          Array(3).fill(['Amber site could not be reached', undefined]),
        );
        expect(new Set(reasons).size).toBe(3);
        const posts = site.calls.filter((call) => call.method === 'POST');
        expect(posts.map((call) => call.target)).toEqual(['/api/v1/sandboxes/batch']);
        const labels = (posts[0].body!.creates as unknown[]).map(labelOf);
        const looked = site.calls.filter((call) => call.method === 'GET')
          .map((call) => decodeURIComponent(call.target).split('computesdk_req=')[1]);
        expect(looked.sort()).toEqual([...labels, ...labels].sort());
      } finally {
        client.close();
      }
    });
  });
});

describe('copy_zstd', () => {
  it('finds zstd in node:zlib at run time, and goes without it where a part is missing', () => {
    expect(zstdCodec({})).toBeUndefined();
    const parts = { zstdCompressSync: () => Buffer.alloc(0), zstdDecompressSync: () => Buffer.alloc(0) };
    expect(zstdCodec({ ...parts, constants: {} })).toBeUndefined();
    expect(zstdCodec({ ...parts, constants: { ZSTD_c_compressionLevel: 100, ZSTD_c_windowLog: 101 } })).toBeUndefined();
    expect(zstdCodec({ zstdCompressSync: parts.zstdCompressSync, constants: zlib.constants })).toBeUndefined();
    const [major, minor] = process.versions.node.split('.').map(Number);
    expect(zstdCodec(zlib) !== undefined).toBe(major > 22 || (major === 22 && minor >= 15));
  });

  it('stays dormant on a Door that never said copy_zstd: no copy asks for compression', async () => {
    const door = await fakeDoor({ copyInMode: 'verify' });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      await sandbox.copyIn('/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61));
      await sandbox.copyIn('/home/agent/b.txt', Buffer.alloc(300 * 1024, 0x62));
      expect((await sandbox.copyOut('/home/agent/out.bin')).equals(DATA)).toBe(true);
      const copies = door.requests.filter(({ target }) => /\/copy-(in|out)$/.test(target));
      expect(copies).toHaveLength(3);
      for (const { body } of copies) expect(body).not.toHaveProperty('compression');
      expect(door.copyInPayloads).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  it('fails with a message, not a bare error, when the Door answers moved on both sessions', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', streamRefusals: ['moved', 'moved'] });
    const client = doorClient(door);
    try {
      const error = await client.copyIn(BOX_ID, '/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61)).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ name: 'AmberError', message: 'Amber sandbox moved while refreshing its session' });
      expect(door.requests.filter(({ target }) => target.endsWith('/copy-in'))).toHaveLength(2);
    } finally {
      client.close();
    }
  });

  it('leaves zstd off where the Node that runs has none, whatever the Door says', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'both' });
    const client = doorClient(door, { zstd: null });
    try {
      await client.copyIn(BOX_ID, '/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61));
      expect((await client.copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
      for (const { body } of door.requests.filter(({ target }) => /\/copy-(in|out)$/.test(target))) {
        expect(body).not.toHaveProperty('compression');
      }
    } finally {
      client.close();
    }
  });
});

describe.runIf(NODE_HAS_ZSTD)('copy_zstd with zstd in node:zlib', () => {
  const codec = zstdCodec(zlib)!;

  it('packs and unpacks slices as the host relay does', () => {
    const text = base64Of(49_152).subarray(0, 65_535);
    const packed = codec.pack(text);
    expect(packed[0]).toBe(1);
    expect(packed.length).toBeLessThan(text.length);
    expect(codec.unpack(packed)!.equals(text)).toBe(true);
    // The host unpacks it with libzstd: its own unpacker reads the same frame.
    expect(refUnpack(packed).equals(text)).toBe(true);
    const random = randomBytes(65_535);
    expect(codec.pack(random)[0]).toBe(0);
    expect(codec.pack(random).length).toBe(65_536);
    for (const tiny of [Buffer.from('a'), Buffer.from('ab'), Buffer.from('aaa')]) {
      expect(codec.pack(tiny)).toEqual(Buffer.concat([Buffer.from([0]), tiny]));
      expect(codec.unpack(codec.pack(tiny))!.equals(tiny)).toBe(true);
    }
    // A frame with a window of exactly 64 KiB is taken.
    expect(codec.unpack(Buffer.concat([Buffer.from([1]), handMadeFrame(16, Buffer.from('window'))]))).toEqual(Buffer.from('window'));
  });

  it('refuses a packed stdout payload that breaks the rules', () => {
    const text = base64Of(3_000);
    const squeezed = zstdLib.zstdCompressSync!(text.subarray(0, 1_000));
    const wide = handMadeFrame(17, text.subarray(0, 1_000));
    // A frame zstd itself reads, whose window alone is too large.
    expect(zstdLib.zstdDecompressSync!(wide).equals(text.subarray(0, 1_000))).toBe(true);
    const cases: Array<[string, Buffer]> = [
      ['an unknown mode', Buffer.from([2, 1, 2, 3])],
      ['a raw payload with nothing in it', Buffer.from([0])],
      ['a mode byte with nothing after it', Buffer.from([1])],
      ['a zstd frame cut short', Buffer.concat([Buffer.from([1]), squeezed.subarray(0, -1)])],
      ['bytes after the zstd frame', Buffer.concat([Buffer.from([1]), squeezed, Buffer.from([0])])],
      ['two zstd frames', Buffer.concat([Buffer.from([1]), squeezed, squeezed])],
      ['a zstd frame of more than 65,535 bytes', Buffer.concat([Buffer.from([1]), zstdLib.zstdCompressSync!(Buffer.alloc(65_536))])],
      ['a zstd frame of nothing', Buffer.concat([Buffer.from([1]), zstdLib.zstdCompressSync!(Buffer.alloc(0))])],
      ['a window over 64 KiB', Buffer.concat([Buffer.from([1]), wide])],
      ['a skippable frame', Buffer.from([1, 0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0])],
      ['bytes that are not zstd', Buffer.concat([Buffer.from([1]), Buffer.from('plain text, not zstd')])],
    ];
    for (const [what, payload] of cases) expect(codec.unpack(payload), what).toBeUndefined();
  });

  it('learns copy_zstd from a create answer, and sends a file that packs small in one request body', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'create', bindSessionOnCreate: true });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      // 100 KiB that packs to a few dozen bytes, as the benchmark's snapshot files do.
      const file = Buffer.alloc(100 * 1024, 0x61);
      await sandbox.copyIn('/home/agent/file_0.bin', file);
      expect(door.requests.filter(({ target }) => target === '/v1/sessions')).toHaveLength(0);
      const copies = door.requests.filter(({ target }) => target.endsWith('/copy-in'));
      expect(copies).toHaveLength(1);
      expect(copies[0].body).toEqual({ path: '/home/agent/file_0.bin', compression: 'zstd' });
      expect(copies[0].headers['content-type']).toBe('application/x-amber-frames');
      expect(copies[0].headers).not.toHaveProperty('upgrade');
      expect(door.copyInPayloads.map((payload) => payload[0])).toEqual([1, 1]);
      expect(door.copyInPayloads.reduce((sum, payload) => sum + payload.length, 0)).toBeLessThan(200);
      expect(door.connections).toBe(1);
    } finally {
      client.close();
    }
  });

  it.each([true, false])('checks bytes packed before the caller mutates its buffer (inline support: %s)', async (framesInBody) => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'both', framesInBody });
    const client = doorClient(door);
    try {
      const sandbox = await client.create();
      const original = Buffer.alloc(100 * 1024, 0x61);
      const file = Buffer.from(original);
      door.onCopyIn = () => file.fill(0x62);

      await sandbox.copyIn('/tmp/upload', file);
      expect(file[0]).toBe(0x62);
      expect(Buffer.concat(door.copyInPayloads.map(refUnpack)).equals(original)).toBe(true);
      const copies = door.requests.filter(({ target }) => target.endsWith('/copy-in'));
      expect(copies.at(-1)?.headers.upgrade !== undefined).toBe(!framesInBody);

      door.copyInWrongDigest = true;
      original.copy(file);
      await expect(sandbox.copyIn('/tmp/upload', file)).rejects.toThrow('Amber copy-in integrity check failed');
    } finally {
      client.close();
    }
  });

  it('learns copy_zstd from a session answer, and moves 4 MiB of base64 each way under 78% of its bytes on one TLS connection', async () => {
    const text = base64Of(3 << 20);
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session', file: text });
    const client = doorClient(door);
    try {
      await client.copyIn(BOX_ID, '/home/agent/up.b64', text);
      const copyIn = door.requests.find(({ target }) => target.endsWith('/copy-in'))!;
      expect(copyIn.body.compression).toBe('zstd');
      expect(copyIn.headers['content-type']).toBe('application/x-amber-frames');
      expect(copyIn.headers['transfer-encoding']).toBe('chunked');
      expect(copyIn.headers).not.toHaveProperty('upgrade');
      const inWire = door.copyInPayloads.reduce((sum, payload) => sum + 5 + payload.length, 0);
      expect(Buffer.concat(door.copyInPayloads.map(refUnpack)).equals(text)).toBe(true);
      expect(inWire / text.length).toBeLessThan(0.78);
      expect(door.copyInPayloads.every((payload) => refUnpack(payload).length <= 65_535)).toBe(true);
      const down = await client.copyOut(BOX_ID, '/home/agent/down.b64');
      expect(down.equals(text)).toBe(true);
      expect(door.requests.find(({ target }) => target.endsWith('/copy-out'))!.body.compression).toBe('zstd');
      expect(door.copyOutWire / text.length).toBeLessThan(0.78);
      expect(door.connections).toBe(1);
    } finally {
      client.close();
    }
  });

  it('sends bytes that do not pack as they are, with one mode byte a frame', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session' });
    const client = doorClient(door);
    try {
      const file = randomBytes(200 * 1024);
      await client.copyIn(BOX_ID, '/home/agent/random.bin', file);
      expect(door.copyInPayloads).toHaveLength(Math.ceil(file.length / 65_535));
      expect(door.copyInPayloads.every((payload) => payload[0] === 0)).toBe(true);
      expect(Buffer.concat(door.copyInPayloads.map((payload) => payload.subarray(1))).equals(file)).toBe(true);
    } finally {
      client.close();
    }
  });

  it('copies an empty file in and out, packed', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session', file: Buffer.alloc(0) });
    const client = doorClient(door);
    try {
      await client.copyIn(BOX_ID, '/home/agent/empty', Buffer.alloc(0));
      expect(door.copyInPayloads).toHaveLength(0);
      expect((await client.copyOut(BOX_ID, '/home/agent/empty')).length).toBe(0);
      for (const { body } of door.requests.filter(({ target }) => /\/copy-(in|out)$/.test(target))) {
        expect(body.compression).toBe('zstd');
      }
    } finally {
      client.close();
    }
  });

  it('resumes a packed copy out from where it broke, with its offset and the hash of what it has', async () => {
    const text = base64Of(150_000);
    const door = await fakeDoor({ copyZstd: 'session', file: text, faults: [{ dropAfter: 65_535 }] });
    const client = doorClient(door);
    try {
      expect((await client.copyOut(BOX_ID, '/home/agent/out.b64')).equals(text)).toBe(true);
      const asked = door.requests.filter(({ target }) => target.endsWith('/copy-out')).map(({ body }) => body);
      expect(asked).toEqual([
        { path: '/home/agent/out.b64', compression: 'zstd' },
        { path: '/home/agent/out.b64', offset: 65_535, prefix_sha256: sha(text.subarray(0, 65_535)), compression: 'zstd' },
      ]);
    } finally {
      client.close();
    }
  });

  it('sends a copy again as it is when a Door that said copy_zstd refuses compression after a rollback, and the next ones too', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session' });
    const client = doorClient(door);
    try {
      const file = Buffer.alloc(100 * 1024, 0x61);
      await client.copyIn(BOX_ID, '/home/agent/a.txt', file);
      // The host goes back to a release from before copy_zstd, under the session the client holds.
      door.copyZstd = undefined;
      door.refuseCompression = true;
      await client.copyIn(BOX_ID, '/home/agent/b.txt', file);
      await client.copyIn(BOX_ID, '/home/agent/c.txt', file);
      expect((await client.copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
      const copies = door.requests.filter(({ target }) => /\/copy-(in|out)$/.test(target)).map(({ body }) => body.compression);
      // The refused copy goes again at once as it is, and the copies after it never ask.
      expect(copies).toEqual(['zstd', 'zstd', undefined, undefined, undefined]);
    } finally {
      client.close();
    }
  });

  it('sends a copy again as it is, once, when a Door refuses compression and ends the connection', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session', refuseCompression: 'close' });
    const client = doorClient(door);
    try {
      await client.copyIn(BOX_ID, '/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61));
      expect((await client.copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
      const copies = door.requests.filter(({ target }) => /\/copy-(in|out)$/.test(target)).map(({ body }) => body.compression);
      expect(copies).toEqual(['zstd', undefined, 'zstd', undefined]);
      expect(door.copyInPayloads).toHaveLength(0);
    } finally {
      client.close();
    }
  });

  for (const first of ['moved', 'switch'] as const) {
    it(`sends a copy as it is when the Door refuses compression and ends the connection, after a ${first === 'moved' ? '409 moved' : 'switch demand'} that ended the first`, async () => {
      const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session', refuseCompression: 'close', streamRefusals: [first] });
      const client = doorClient(door);
      try {
        await client.copyIn(BOX_ID, '/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61));
        const copies = door.requests.filter(({ target }) => target.endsWith('/copy-in'));
        expect(copies.map(({ body }) => body.compression)).toEqual(['zstd', 'zstd', undefined]);
        // After a switch demand, the copies to the Door switch to frames; after a 409 moved on a HOST-F Door, the plain retry streams chunked.
        expect(copies.map(({ headers }) => headers.upgrade ?? headers['transfer-encoding'] ?? 'body')).toEqual(
          first === 'moved' ? ['body', 'body', 'chunked'] : ['body', 'amber-frames', 'amber-frames'],
        );
      } finally {
        client.close();
      }
    });
  }

  it('forgets on close() which Doors take zstd, and learns nothing from a session answer that comes after close()', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session' });
    const client = doorClient(door);
    await client.copyIn(BOX_ID, '/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61));
    expect(amberTestHooks.clientState(client).copyZstdDoors).toBe(1);
    client.close();
    expect(amberTestHooks.clientState(client).copyZstdDoors).toBe(0);
    const late = doorClient(door);
    door.sessionDelayMs = 100;
    try {
      const copy = late.copyIn(BOX_ID, '/home/agent/b.txt', Buffer.alloc(100 * 1024, 0x61)).catch(() => undefined);
      await vi.waitFor(() => expect(door.requests.filter(({ target }) => target === '/v1/sessions')).toHaveLength(2));
      late.close();
      await copy;
      expect(amberTestHooks.clientState(late).copyZstdDoors).toBe(0);
    } finally {
      late.close();
    }
  });

  it('resumes a packed copy out at 65,536, after a frame of 65,535 bytes and a raw frame of 1 byte', async () => {
    const text = base64Of(150_000);
    expect(refPack(text.subarray(65_535, 65_536))[0]).toBe(0);
    const door = await fakeDoor({ copyZstd: 'session', file: text, faults: [{ pieces: [65_535, 1], dropAfter: 65_536 }] });
    const client = doorClient(door);
    try {
      expect((await client.copyOut(BOX_ID, '/home/agent/out.b64')).equals(text)).toBe(true);
      const asked = door.requests.filter(({ target }) => target.endsWith('/copy-out')).map(({ body }) => body);
      expect(asked).toEqual([
        { path: '/home/agent/out.b64', compression: 'zstd' },
        { path: '/home/agent/out.b64', offset: 65_536, prefix_sha256: sha(text.subarray(0, 65_536)), compression: 'zstd' },
      ]);
    } finally {
      client.close();
    }
  });

  it('asks again each time a Door says copy_zstd yet refuses it, and every copy still goes', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'session', refuseCompression: true, framesInBody: false });
    const client = doorClient(door);
    try {
      await client.copyIn(BOX_ID, '/home/agent/a.txt', Buffer.alloc(100 * 1024, 0x61));
      expect((await client.copyOut(BOX_ID, '/home/agent/out.bin')).equals(DATA)).toBe(true);
      const copies = door.requests.filter(({ target }) => /\/copy-(in|out)$/.test(target)).map(({ body }) => body.compression);
      expect(copies.filter((compression) => compression === undefined)).toHaveLength(2);
    } finally {
      client.close();
    }
  });

  it('fails a packed copy out on a frame that breaks the rules, and never takes its bytes', async () => {
    const squeezed = zstdLib.zstdCompressSync!(Buffer.from('a'.repeat(1_000)));
    const door = await fakeDoor({ copyZstd: 'session', file: Buffer.from('a'.repeat(1_000)) });
    const client = doorClient(door);
    try {
      for (const bad of [
        Buffer.from([2, 1, 2, 3]),
        Buffer.concat([Buffer.from([1]), squeezed, Buffer.from([0])]),
        Buffer.concat([Buffer.from([1]), squeezed, squeezed]),
        Buffer.concat([Buffer.from([1]), handMadeFrame(17, Buffer.from('wide'))]),
        Buffer.concat([Buffer.from([1]), zstdLib.zstdCompressSync!(Buffer.alloc(65_536))]),
      ]) {
        door.copyOutPayloads = [bad];
        const before = door.requests.length;
        await expect(client.copyOut(BOX_ID, '/home/agent/out.txt')).rejects.toMatchObject({
          message: 'Amber copy-out sent a packed frame that breaks the rules',
          code: 'protocol',
        });
        // Not tried again: a frame that breaks the rules is the host's fault, not the network's.
        expect(door.requests.slice(before).filter(({ target }) => target.endsWith('/copy-out'))).toHaveLength(1);
      }
      door.copyOutPayloads = [Buffer.concat([Buffer.from([1]), squeezed])];
      expect((await client.copyOut(BOX_ID, '/home/agent/out.txt')).toString()).toBe('a'.repeat(1_000));
    } finally {
      client.close();
    }
  });

  it('lets Node exit cleanly after pipelined worker zstd copyIn and destroy() without client.close()', async () => {
    const door = await fakeDoor({ copyInMode: 'verify', copyZstd: 'both', bindSessionOnCreate: true });
    const signed = signedPlacement(door.port);
    const ts = (await import('typescript')).default;
    const dir = fs.mkdtempSync(join(tmpdir(), 'amber-wave2-unref-'));
    try {
      const source = fs.readFileSync(join(__dirname, '..', 'client.ts'), 'utf8');
      const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      fs.writeFileSync(join(dir, 'client.mjs'), compiled.outputText);
      fs.writeFileSync(join(dir, 'run.mjs'), [
        "import { randomBytes } from 'node:crypto';",
        "import { writeSync } from 'node:fs';",
        "import { AmberClient, amberTestHooks } from './client.mjs';",
        'const [token, keys, boxId] = process.argv.slice(2);',
        'const client = new AmberClient({ apiKey: "test", passPubkeys: keys, prewarmSite: false, prewarmSessions: 0 }, {',
        '  siteRequest: async (method) => method === "DELETE"',
        '    ? { placement_token: token, delete_pass: "del" }',
        '    : { placement_token: token, create_pass: "create", session_pass: "sess", sandbox: { id: boxId } },',
        '});',
        'const sb = await client.create();',
        'const data = Buffer.from(randomBytes(2 << 20).toString("base64"));',
        'await sb.copyIn("/tmp/worker.b64", data);',
        'await sb.destroy();',
        // Wait briefly so background DELETE finishes and parks its unbound socket into `#idleDoors`.
        'await new Promise((r) => setTimeout(r, 80));',
        "process.on('exit', () => writeSync(1, JSON.stringify(amberTestHooks.clientState(client))));",
      ].join('\n'));
      const result = await new Promise<{ ms: number; out: string }>((resolve, reject) => {
        const started = Date.now();
        execFile(process.execPath, [join(dir, 'run.mjs'), signed.token, signed.keys, BOX_ID], {
          timeout: 15_000,
        }, (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}\n${stderr}`));
          else resolve({ ms: Date.now() - started, out: stdout });
        });
      });
      expect(result.ms).toBeLessThan(8_000);
      expect(JSON.parse(result.out)).toMatchObject({ idleDoors: 1, chunkedFrameDoors: 1 });
      expect(door.deletesAnswered).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
