/**
 * Local HTTP mock server speaking the MeDo control-plane API and
 * `sandbox-envd` Connect-RPC + multipart `/files` data-plane protocol.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeConnectEnvelope } from '../envd';

export interface MockSandboxRecord {
  sandboxID: string;
  templateID: string;
  image?: string;
  snapshotID?: string;
  cpuCount: number;
  memoryMB: number;
  envVars: Record<string, string>;
  metadata: Record<string, string>;
  state: 'running' | 'paused';
  startedAt: Date;
  endAt: Date;
  envdAccessToken: string;
  files: Map<string, { type: 'file' | 'directory'; content: string; modified: Date }>;
}

export interface MockSnapshotRecord {
  snapshotID: string;
  names: string[];
  sandboxID: string;
  templateID: string;
  image?: string;
  memory: boolean;
  cpuCount: number;
  memoryMB: number;
  sizeBytes: number;
  metadata: Record<string, string>;
  createdAt: Date;
}

interface ActiveProcess {
  pid: number;
  stdinBuf: string;
  stdinClosed: boolean;
  signals: string[];
  finish?: (exitCode: number, error?: string) => void;
}

function encodeEndStream(error?: { code: string; message: string }): Uint8Array {
  const payload = Buffer.from(JSON.stringify(error ? { error } : {}), 'utf8');
  const frame = new Uint8Array(5 + payload.length);
  frame[0] = 0x02;
  new DataView(frame.buffer).setUint32(1, payload.length, false);
  frame.set(payload, 5);
  return frame;
}

function decodeConnectRequest(raw: Buffer): Record<string, unknown> {
  if (raw.length >= 5 && raw[0] === 0x00) {
    const len = raw.readUInt32BE(1);
    return JSON.parse(raw.subarray(5, 5 + len).toString('utf8')) as Record<string, unknown>;
  }
  return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
}

function parseMultipartSingleFile(contentType: string, body: Buffer): { filename: string; content: string } | null {
  const m = /boundary=([^;\s]+)/i.exec(contentType);
  if (!m) return null;
  const boundary = m[1].replace(/^"|"$/g, '');
  const parts = body.toString('utf8').split(`--${boundary}`);
  for (const part of parts) {
    if (!part.includes('name="file"')) continue;
    const sepIdx = part.indexOf('\r\n\r\n');
    if (sepIdx < 0) continue;
    const headers = part.slice(0, sepIdx);
    const fnMatch = /filename="([^"]*)"/.exec(headers);
    const content = part.slice(sepIdx + 4).replace(/\r\n$/, '');
    return { filename: fnMatch?.[1] ?? '', content };
  }
  return null;
}

export interface MockMedoServer {
  url: string;
  apiUrl: string;
  envdUrlTemplate: string;
  apiKey: string;
  sandboxes: Map<string, MockSandboxRecord>;
  snapshots: Map<string, MockSnapshotRecord>;
  lastCreateBody?: Record<string, unknown>;
  lastSnapshotBody?: Record<string, unknown>;
  lastTimeoutBody?: { timeout: number };
  signalsSent: Array<{ pid: number; signal: string }>;
  forceNextCreateStatus?: number;
  loopSnapshotNextToken?: boolean;
  snapshotListCalls: number;
  largeStreamChunksSent: number;
  close(): Promise<void>;
}

export async function startMockMedoServer(apiKey = 'medo_test_secret_key'): Promise<MockMedoServer> {
  const sandboxes = new Map<string, MockSandboxRecord>();
  const snapshots = new Map<string, MockSnapshotRecord>();
  const processes = new Map<number, ActiveProcess>();
  const signalsSent: Array<{ pid: number; signal: string }> = [];
  let nextSbx = 1;
  let nextSnap = 1;
  let nextPid = 1000;

  const state: Omit<MockMedoServer, 'url' | 'apiUrl' | 'envdUrlTemplate' | 'close'> = {
    apiKey,
    sandboxes,
    snapshots,
    signalsSent,
    snapshotListCalls: 0,
    largeStreamChunksSent: 0,
  };

  const deriveToken = (id: string) =>
    crypto.createHmac('sha256', 'mock-signing-key-1234567890').update(`medo-envd-access-token:v1:${id}`).digest('hex');

  const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  const sendJson = (res: http.ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const fullUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = fullUrl.pathname;
      const method = req.method ?? 'GET';

      // --- Data-plane sandbox-envd mock: /envd/<sandboxID>/<rest> ---
      const envdMatch = /^\/envd\/([^/]+)(\/.*)$/.exec(pathname);
      if (envdMatch) {
        const sandboxId = decodeURIComponent(envdMatch[1]);
        const subPath = envdMatch[2];
        const sbx = sandboxes.get(sandboxId);
        if (!sbx) {
          sendJson(res, 404, { code: 404, message: 'sandbox not found' });
          return;
        }
        if (subPath === '/health') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (sbx.envdAccessToken && req.headers['x-access-token'] !== sbx.envdAccessToken) {
          sendJson(res, 401, { code: 'unauthenticated', message: 'invalid or missing X-Access-Token' });
          return;
        }

        if (subPath === '/files' && method === 'GET') {
          const filePath = fullUrl.searchParams.get('path') ?? '';
          const entry = sbx.files.get(filePath);
          if (!entry || entry.type !== 'file') {
            sendJson(res, 404, { code: 404, message: `file not found: ${filePath}` });
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(entry.content);
          return;
        }

        if (subPath === '/files' && method === 'POST') {
          const ct = String(req.headers['content-type'] ?? '');
          if (!ct.startsWith('multipart/')) {
            sendJson(res, 501, { code: 501, message: `only multipart/form-data uploads are supported, got: ${ct}` });
            return;
          }
          const raw = await readBody(req);
          const parsed = parseMultipartSingleFile(ct, raw);
          const targetPath = parsed?.filename || fullUrl.searchParams.get('path') || '';
          if (!parsed || !targetPath) {
            sendJson(res, 400, { code: 400, message: 'missing file part' });
            return;
          }
          sbx.files.set(targetPath, { type: 'file', content: parsed.content, modified: new Date() });
          sendJson(res, 200, [{ name: targetPath.split('/').pop() ?? targetPath, type: 'file', path: targetPath }]);
          return;
        }

        if (subPath === '/filesystem.Filesystem/MakeDir' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { path: string };
          if (sbx.files.has(body.path)) {
            sendJson(res, 409, { code: 'already_exists', message: `path already exists: ${body.path}` });
            return;
          }
          sbx.files.set(body.path, { type: 'directory', content: '', modified: new Date() });
          sendJson(res, 200, { entry: { name: body.path.split('/').pop(), type: 'FILE_TYPE_DIRECTORY', path: body.path } });
          return;
        }

        if (subPath === '/filesystem.Filesystem/Stat' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { path: string };
          const entry = sbx.files.get(body.path);
          if (!entry) {
            sendJson(res, 404, { code: 'not_found', message: `not found: ${body.path}` });
            return;
          }
          sendJson(res, 200, {
            entry: {
              name: body.path.split('/').pop(),
              type: entry.type === 'directory' ? 'FILE_TYPE_DIRECTORY' : 'FILE_TYPE_FILE',
              path: body.path,
              size: Buffer.byteLength(entry.content),
              modifiedTime: entry.modified.toISOString(),
            },
          });
          return;
        }

        if (subPath === '/filesystem.Filesystem/ListDir' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { path: string };
          const prefix = body.path.endsWith('/') ? body.path : `${body.path}/`;
          const entries: Array<Record<string, unknown>> = [];
          for (const [k, v] of sbx.files.entries()) {
            if (!k.startsWith(prefix)) continue;
            const rel = k.slice(prefix.length);
            if (!rel || rel.includes('/')) continue;
            entries.push({
              name: rel,
              type: v.type === 'directory' ? 'FILE_TYPE_DIRECTORY' : 'FILE_TYPE_FILE',
              path: k,
              size: Buffer.byteLength(v.content),
              modifiedTime: v.modified.toISOString(),
            });
          }
          sendJson(res, 200, { entries });
          return;
        }

        if (subPath === '/filesystem.Filesystem/Remove' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { path: string };
          if (!sbx.files.has(body.path)) {
            sendJson(res, 404, { code: 'not_found', message: `not found: ${body.path}` });
            return;
          }
          sbx.files.delete(body.path);
          sendJson(res, 200, {});
          return;
        }

        if (subPath === '/process.Process/Start' && method === 'POST') {
          const raw = await readBody(req);
          const payload = decodeConnectRequest(raw) as {
            process?: { cmd?: string; args?: string[]; envs?: Record<string, string>; cwd?: string };
            stdin?: boolean;
          };
          const pid = nextPid++;
          const command = payload.process?.args?.[payload.process.args.length - 1] ?? payload.process?.cmd ?? '';

          res.writeHead(200, {
            'Content-Type': 'application/connect+json',
            'Connect-Protocol-Version': '1',
          });
          res.write(encodeConnectEnvelope({ event: { start: { pid } } }));

          const proc: ActiveProcess = { pid, stdinBuf: '', stdinClosed: false, signals: [] };
          processes.set(pid, proc);

          const finish = (exitCode: number, error?: string) => {
            if (res.writableEnded) return;
            res.write(encodeConnectEnvelope({ event: { end: { exitCode, exited: true, ...(error ? { error } : {}) } } }));
            res.write(encodeEndStream());
            res.end();
            processes.delete(pid);
          };
          proc.finish = finish;

          if (command.startsWith('SLEEP_FOREVER')) {
            req.on('close', () => {
              processes.delete(pid);
            });
            return;
          }

          if (command.startsWith('ECHO_STDIN')) {
            // Stream closes once CloseStdin arrives.
            const interval = setInterval(() => {
              if (proc.stdinClosed) {
                clearInterval(interval);
                res.write(
                  encodeConnectEnvelope({
                    event: { data: { stdout: Buffer.from(`GOT:${proc.stdinBuf}`, 'utf8').toString('base64') } },
                  })
                );
                finish(0);
              }
            }, 10);
            req.on('close', () => clearInterval(interval));
            return;
          }

          if (command.startsWith('EXIT_42')) {
            res.write(
              encodeConnectEnvelope({
                event: { data: { stderr: Buffer.from('boom\n', 'utf8').toString('base64') } },
              })
            );
            finish(42);
            return;
          }

          if (command.startsWith('SPLIT_UTF8')) {
            // Deliberately split a 3-byte UTF-8 character across two frames.
            const bytes = Buffer.from('你好世界', 'utf8');
            res.write(encodeConnectEnvelope({ event: { data: { stdout: bytes.subarray(0, 4).toString('base64') } } }));
            res.write(encodeConnectEnvelope({ event: { data: { stdout: bytes.subarray(4).toString('base64') } } }));
            finish(0);
            return;
          }

          if (command.startsWith('STREAM_LARGE')) {
            // Emit 200 chunks of 64 bytes each over timers so client abort stops early.
            state.largeStreamChunksSent = 0;
            const chunkB64 = Buffer.from('a'.repeat(64), 'utf8').toString('base64');
            let sent = 0;
            const interval = setInterval(() => {
              if (res.writableEnded || res.destroyed) {
                clearInterval(interval);
                return;
              }
              sent += 1;
              state.largeStreamChunksSent = sent;
              res.write(encodeConnectEnvelope({ event: { data: { stdout: chunkB64 } } }));
              if (sent >= 200) {
                clearInterval(interval);
                finish(0);
              }
            }, 5);
            const stop = () => {
              clearInterval(interval);
              processes.delete(pid);
            };
            req.on('close', stop);
            res.on('close', stop);
            return;
          }

          if (command.startsWith('OVERSIZED_FRAME')) {
            // Malicious Connect header declaring a 32 MiB frame length.
            const header = new Uint8Array(9);
            header[0] = 0x00;
            new DataView(header.buffer).setUint32(1, 32 * 1024 * 1024, false);
            res.write(header);
            return;
          }

          const envStr = payload.process?.envs ? JSON.stringify(payload.process.envs) : '';
          const cwdStr = payload.process?.cwd ?? '';
          const out = `cmd=${command}|cwd=${cwdStr}|env=${envStr}\n`;
          res.write(encodeConnectEnvelope({ event: { data: { stdout: Buffer.from(out, 'utf8').toString('base64') } } }));
          finish(0);
          return;
        }

        if (subPath === '/process.Process/SendInput' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            process?: { pid?: number };
            input?: { stdin?: string };
          };
          const proc = processes.get(body.process?.pid ?? -1);
          if (!proc) {
            sendJson(res, 404, { code: 'not_found', message: 'process not found' });
            return;
          }
          if (body.input?.stdin) {
            proc.stdinBuf += Buffer.from(body.input.stdin, 'base64').toString('utf8');
          }
          sendJson(res, 200, {});
          return;
        }

        if (subPath === '/process.Process/CloseStdin' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { process?: { pid?: number } };
          const proc = processes.get(body.process?.pid ?? -1);
          if (proc) proc.stdinClosed = true;
          sendJson(res, 200, {});
          return;
        }

        if (subPath === '/process.Process/SendSignal' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as {
            process?: { pid?: number };
            signal?: string;
          };
          const pid = body.process?.pid ?? -1;
          const sig = body.signal ?? 'SIGNAL_SIGTERM';
          signalsSent.push({ pid, signal: sig });
          const proc = processes.get(pid);
          if (proc?.finish) {
            proc.finish(-1, sig === 'SIGNAL_SIGKILL' ? 'signal: killed' : 'signal: terminated');
          }
          sendJson(res, 200, {});
          return;
        }

        sendJson(res, 404, { code: 404, message: `unknown envd route ${subPath}` });
        return;
      }

      // --- Control-plane mock: /e2b/* ---
      if (!pathname.startsWith('/e2b/')) {
        sendJson(res, 404, { code: 404, message: `unknown route ${pathname}` });
        return;
      }

      if (req.headers['x-api-key'] !== apiKey) {
        sendJson(res, 401, { code: 401, message: 'invalid or missing API key' });
        return;
      }

      const route = pathname.slice('/e2b'.length);

      if ((route === '/sandboxes' || route === '/v2/sandboxes') && method === 'POST') {
        if (state.forceNextCreateStatus) {
          const code = state.forceNextCreateStatus;
          state.forceNextCreateStatus = undefined;
          sendJson(res, code, { code, message: code === 429 ? 'too many requests' : 'injected failure' });
          return;
        }
        const body = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
        state.lastCreateBody = body;
        const id = `e2b-mock-${nextSbx++}`;
        const now = new Date();
        const timeoutSec = Number(body.timeout || 300);
        const rec: MockSandboxRecord = {
          sandboxID: id,
          templateID: typeof body.templateID === 'string' ? body.templateID : '',
          image: typeof body.image === 'string' ? body.image : undefined,
          snapshotID: typeof body.snapshotID === 'string' ? body.snapshotID : undefined,
          cpuCount: Number(body.cpuCount || 2),
          memoryMB: Number(body.memoryMB || 2048),
          envVars: (body.envVars as Record<string, string> | undefined) ?? {},
          metadata: (body.metadata as Record<string, string> | undefined) ?? {},
          state: 'running',
          startedAt: now,
          endAt: new Date(now.getTime() + timeoutSec * 1000),
          envdAccessToken: body.secure ? deriveToken(id) : '',
          files: new Map(),
        };
        sandboxes.set(id, rec);
        sendJson(res, 201, {
          templateID: rec.templateID,
          image: rec.image,
          sandboxID: rec.sandboxID,
          clientID: '00000000',
          envdVersion: '0.1.3',
          envdAccessToken: rec.envdAccessToken || undefined,
          domain: 'sandbox.us-west-2.mock.test',
        });
        return;
      }

      if ((route === '/sandboxes' || route === '/v2/sandboxes') && method === 'GET') {
        const list = [...sandboxes.values()].map((s) => ({
          templateID: s.templateID,
          image: s.image,
          sandboxID: s.sandboxID,
          clientID: '00000000',
          startedAt: s.startedAt.toISOString(),
          endAt: s.endAt.toISOString(),
          cpuCount: s.cpuCount,
          memoryMB: s.memoryMB,
          diskSizeMB: 10240,
          metadata: s.metadata,
          state: s.state,
          envdVersion: '0.1.3',
        }));
        sendJson(res, 200, list);
        return;
      }

      const sbxMatch = /^\/sandboxes\/([^/]+)(\/.*)?$/.exec(route);
      if (sbxMatch) {
        const id = decodeURIComponent(sbxMatch[1]);
        const action = sbxMatch[2] ?? '';
        const sbx = sandboxes.get(id);

        if (!action && method === 'GET') {
          if (!sbx) {
            sendJson(res, 404, { code: 404, message: 'sandbox not found' });
            return;
          }
          sendJson(res, 200, {
            templateID: sbx.templateID,
            image: sbx.image,
            sandboxID: sbx.sandboxID,
            clientID: '00000000',
            startedAt: sbx.startedAt.toISOString(),
            endAt: sbx.endAt.toISOString(),
            envdVersion: '0.1.3',
            envdAccessToken: sbx.envdAccessToken || undefined,
            cpuCount: sbx.cpuCount,
            memoryMB: sbx.memoryMB,
            diskSizeMB: 10240,
            metadata: sbx.metadata,
            state: sbx.state,
            domain: 'sandbox.us-west-2.mock.test',
          });
          return;
        }

        if (!action && method === 'DELETE') {
          sandboxes.delete(id);
          res.writeHead(204);
          res.end();
          return;
        }

        if (!sbx) {
          sendJson(res, 404, { code: 404, message: 'sandbox not found' });
          return;
        }

        if (action === '/timeout' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { timeout: number };
          state.lastTimeoutBody = body;
          sbx.endAt = new Date(Date.now() + body.timeout * 1000);
          res.writeHead(204);
          res.end();
          return;
        }

        if (action === '/pause' && method === 'POST') {
          sbx.state = 'paused';
          res.writeHead(204);
          res.end();
          return;
        }

        if ((action === '/resume' || action === '/connect') && method === 'POST') {
          sbx.state = 'running';
          sendJson(res, 201, {
            templateID: sbx.templateID,
            image: sbx.image,
            sandboxID: sbx.sandboxID,
            clientID: '00000000',
            envdVersion: '0.1.3',
            envdAccessToken: sbx.envdAccessToken || undefined,
            domain: 'sandbox.us-west-2.mock.test',
          });
          return;
        }

        if (action === '/fork' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { count?: number };
          const count = Math.max(1, body.count ?? 1);
          const created = [];
          for (let i = 0; i < count; i++) {
            const childId = `e2b-fork-${nextSbx++}`;
            const child: MockSandboxRecord = {
              ...sbx,
              sandboxID: childId,
              startedAt: new Date(),
              envdAccessToken: sbx.envdAccessToken ? deriveToken(childId) : '',
              files: new Map(sbx.files),
            };
            sandboxes.set(childId, child);
            created.push({
              templateID: child.templateID,
              image: child.image,
              sandboxID: child.sandboxID,
              clientID: '00000000',
              envdVersion: '0.1.3',
              envdAccessToken: child.envdAccessToken || undefined,
              domain: 'sandbox.us-west-2.mock.test',
            });
          }
          sendJson(res, 201, count === 1 ? created[0] : { sandboxes: created });
          return;
        }

        if (action === '/resize' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8')) as { cpuCount?: number; memoryMB?: number };
          if (body.cpuCount) sbx.cpuCount = body.cpuCount;
          if (body.memoryMB) sbx.memoryMB = body.memoryMB;
          sendJson(res, 200, {
            templateID: sbx.templateID,
            image: sbx.image,
            sandboxID: sbx.sandboxID,
            clientID: '00000000',
            startedAt: sbx.startedAt.toISOString(),
            endAt: sbx.endAt.toISOString(),
            envdVersion: '0.1.3',
            envdAccessToken: sbx.envdAccessToken || undefined,
            cpuCount: sbx.cpuCount,
            memoryMB: sbx.memoryMB,
            diskSizeMB: 10240,
            metadata: sbx.metadata,
            state: sbx.state,
            domain: 'sandbox.us-west-2.mock.test',
          });
          return;
        }

        if (action === '/snapshots' && method === 'POST') {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as Record<string, unknown>;
          state.lastSnapshotBody = body;
          const snapId = `snap-mock-${nextSnap++}`;
          const memory = body.memory !== undefined ? Boolean(body.memory) : body.scope !== 'disk';
          const snap: MockSnapshotRecord = {
            snapshotID: snapId,
            names: typeof body.name === 'string' && body.name ? [body.name] : [],
            sandboxID: sbx.sandboxID,
            templateID: sbx.templateID,
            image: sbx.image,
            memory,
            cpuCount: sbx.cpuCount,
            memoryMB: sbx.memoryMB,
            sizeBytes: memory ? 64 * 1024 * 1024 : 5 * 1024 * 1024,
            metadata: (body.metadata as Record<string, string> | undefined) ?? {},
            createdAt: new Date(),
          };
          snapshots.set(snapId, snap);
          sendJson(res, 201, { ...snap, createdAt: snap.createdAt.toISOString() });
          return;
        }
      }

      if (route === '/snapshots' && method === 'GET') {
        state.snapshotListCalls += 1;
        const filterSandboxId = fullUrl.searchParams.get('sandboxID')?.trim() || '';
        const list = [...snapshots.values()]
          .filter((s) => !filterSandboxId || s.sandboxID === filterSandboxId)
          .map((s) => ({ ...s, createdAt: s.createdAt.toISOString() }));
        const extraHeaders: Record<string, string> = state.loopSnapshotNextToken ? { 'x-next-token': 'repeat-tok' } : {};
        sendJson(res, 200, list, extraHeaders);
        return;
      }

      const snapMatch = /^\/snapshots\/([^/]+)$/.exec(route);
      if (snapMatch && method === 'DELETE') {
        snapshots.delete(decodeURIComponent(snapMatch[1]));
        res.writeHead(204);
        res.end();
        return;
      }

      sendJson(res, 404, { code: 404, message: `unhandled control-plane route ${method} ${route}` });
    } catch (err) {
      sendJson(res, 500, { code: 500, message: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  return Object.assign(state, {
    url: base,
    apiUrl: `${base}/e2b`,
    envdUrlTemplate: `${base}/envd/{sandboxId}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  });
}
