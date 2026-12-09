import * as tls from 'node:tls';
import {
  X509Certificate,
  createHash,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AmberClient,
  AmberSandbox,
  amberTestHooks,
  connectPinnedDoor,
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
const openServers: tls.Server[] = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function listen(handler?: (socket: tls.TLSSocket) => void): Promise<{ server: tls.Server; port: number }> {
  const server = tls.createServer({ key: KEY, cert: CERT, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, handler);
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

function signedPlacement(port: number): { token: string; keys: string } {
  const pair = generateKeyPairSync('ed25519');
  const publicDer = pair.publicKey.export({ format: 'der', type: 'spki' });
  const publicRaw = publicDer.subarray(publicDer.length - 32);
  const kid = `pk_${createHash('sha256').update(publicRaw).digest().subarray(0, 8).toString('hex')}`;
  const encode = amberTestHooks.cborEncode;
  const protectedBytes = encode(new Map<never, never>([[1, -8], [4, Buffer.from(kid)]] as never));
  const now = Math.floor(Date.now() / 1000);
  const claims = encode(new Map<never, never>([
    ['v', 1],
    ['typ', 'placement'],
    ['alg', 'Ed25519'],
    ['iss', 'https://sandbox.agent.cloud'],
    ['kid', kid],
    ['iat', now - 1],
    ['exp', now + 300],
    ['sid', BOX_ID],
    ['sname', 'door.test'],
    ['gen', 1],
    ['mid', 'machine_test'],
    ['addr', `127.0.0.1:${port}`],
    ['pin', CERT_PIN],
  ] as never));
  const toSign = encode(['Signature1', protectedBytes, Buffer.from('amber-pass-v1:placement'), claims] as never);
  const signature = sign(null, toSign, pair.privateKey);
  const token = encode({
    tag: 18,
    value: [protectedBytes, new Map(), claims, signature],
  } as never).toString('base64url');
  return { token, keys: `${kid}:${publicRaw.toString('hex')}` };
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
  });
});

describe('Amber placement and Door verification', () => {
  it('accepts the signed primary SPKI pin', async () => {
    const { port } = await listen();
    const socket = await connectPinnedDoor(placement(port));
    expect(socket.getProtocol()).toBe('TLSv1.3');
    socket.destroy();
  });

  it('accepts next_pin during certificate rotation', async () => {
    const { port } = await listen();
    const socket = await connectPinnedDoor(placement(port, Buffer.alloc(32, 7), CERT_PIN));
    expect(socket.authorized).toBe(false);
    socket.destroy();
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
        while (true) {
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
    const client = new AmberClient({ apiKey, siteUrl: 'https://explicit.example', passPubkeys: signed.keys }, {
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
        while (true) {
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
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys }, {
      siteRequest: async () => {
        siteGets += 1;
        return { placement_token: signed.token, session_pass: 'session', sandbox: { id: BOX_ID } };
      },
    });

    await expect(client.exec(BOX_ID, 'echo once')).rejects.toThrow(/connection closed/);
    expect(execRequests).toBe(1);
    expect(siteGets).toBe(1);
  });

  it('decodes streamed UTF-8 across stdout frame boundaries', async () => {
    const output = Buffer.from('hello 🚀 world', 'utf8');
    const split = Buffer.byteLength('hello ', 'utf8') + 2;
    const { port } = await listen((socket) => {
      let buffered = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (true) {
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
            socket.write(Buffer.concat([
              Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: amber-frames\r\nConnection: Upgrade\r\n\r\n'),
              frame(4, output.subarray(0, split)),
              frame(4, output.subarray(split)),
              frame(6, Buffer.from(JSON.stringify({ exit_code: 0, duration_ms: 1 }))),
            ]));
          }
        }
      });
    });
    const signed = signedPlacement(port);
    const client = new AmberClient({ apiKey: 'test', passPubkeys: signed.keys }, {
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

  it('does not advertise model-gateway-only networking as zero egress', () => {
    expect(() => amberProviderTestHooks.amberCreateOptions({ apiKey: 'test' }, { egress: 'none' }))
      .toThrow(/cannot promise zero-network isolation/);
    expect(amberProviderTestHooks.amberCreateOptions({ apiKey: 'test' }, { egress: 'public' }).network).toBe('public');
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
    let client: AmberClient;
    const rawClient = {
      exec,
      create: vi.fn(async (_options, defaultEnvs) => (
        new AmberSandbox(client, { id: BOX_ID }, defaultEnvs)
      )),
    };
    client = rawClient as unknown as AmberClient;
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
});
