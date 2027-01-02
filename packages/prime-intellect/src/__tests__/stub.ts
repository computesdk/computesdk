/**
 * A local stand-in for Prime's control plane (`/api/v1/sandbox`) and sandbox
 * gateway (`/gw/<ns>/<job>/...`), for mock-only tests. The protobuf here is
 * encoded and decoded independently of `../connect` so the wire format is checked
 * from both sides.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json?: any;
}

export type Handler = (req: RecordedRequest, res: http.ServerResponse) => unknown;

export interface Stub {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export async function startStub(handler: Handler): Promise<Stub> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', 'http://stub');
    const body = Buffer.concat(chunks);
    const recorded: RecordedRequest = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, headers: req.headers, body };
    if (String(req.headers['content-type'] ?? '').includes('application/json') && body.length > 0) recorded.json = JSON.parse(body.toString('utf8'));
    requests.push(recorded);
    try {
      await handler(recorded, res);
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function sandbox(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sbxabcdefghijklmnopqrstuvw',
    name: 'computesdk-test',
    dockerImage: 'node:22',
    cpuCores: 1,
    memoryGB: 1,
    diskSizeGB: 32,
    gpuCount: 0,
    gpuType: null,
    status: 'RUNNING',
    timeoutMinutes: 60,
    terminationReason: null,
    labels: [],
    createdAt: '2027-01-01T00:00:00Z',
    startedAt: '2027-01-01T00:00:10Z',
    terminatedAt: null,
    errorType: null,
    errorMessage: null,
    teamId: null,
    ...overrides,
  };
}

// ── independent protobuf helpers ─────────────────────────────────────────────

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}
const key = (field: number, wire: number) => varint(field * 8 + wire);
const ld = (field: number, bytes: Buffer) => Buffer.concat([Buffer.from([...key(field, 2), ...varint(bytes.length)]), bytes]);
const int = (field: number, n: number) => Buffer.from([...key(field, 0), ...varint(n)]);

export function frame(payload: Buffer, flags = 0): Buffer {
  const head = Buffer.alloc(5);
  head[0] = flags;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

const event = (inner: Buffer) => frame(ld(1, inner));
export const startEvent = (pid: number) => event(ld(1, int(1, pid)));
export const stdoutEvent = (text: string, sequence: number) => event(ld(2, Buffer.concat([ld(1, Buffer.from(text)), int(4, sequence)])));
export const stderrEvent = (text: string, sequence: number) => event(ld(2, Buffer.concat([ld(2, Buffer.from(text)), int(4, sequence)])));
export const keepaliveEvent = () => event(ld(4, Buffer.alloc(0)));
export function endEvent(exitCode: number, opts: { killCause?: number; truncated?: boolean } = {}): Buffer {
  const zigzag = exitCode >= 0 ? exitCode * 2 : -exitCode * 2 - 1;
  return event(ld(3, Buffer.concat([
    int(1, zigzag), int(2, 1), ld(3, Buffer.from('exited')),
    ...(opts.killCause ? [int(6, opts.killCause)] : []),
    ...(opts.truncated ? [int(7, 1)] : []),
  ])));
}
export const endOfStream = (error?: { code: string; message: string }) => frame(Buffer.from(JSON.stringify(error ? { error } : {})), 0x02);

interface DecodedField { field: number; value: number | Buffer }
function decode(buf: Buffer): DecodedField[] {
  const out: DecodedField[] = [];
  let i = 0;
  const readVarint = () => { let r = 0; let s = 1; for (;;) { const c = buf[i++]!; r += (c & 0x7f) * s; s *= 128; if (c < 0x80) return r; } };
  while (i < buf.length) {
    const k = readVarint();
    const field = Math.floor(k / 8);
    const wire = k % 8;
    if (wire === 0) out.push({ field, value: readVarint() });
    else if (wire === 2) { const len = readVarint(); out.push({ field, value: buf.subarray(i, i + len) }); i += len; } else throw new Error(`wire ${wire}`);
  }
  return out;
}

export interface DecodedStart {
  cmd: string;
  args: string[];
  envs: Record<string, string>;
  cwd?: string;
  stdin?: number;
  sessionUuid?: string;
  afterSequence?: number;
}

/** Decode the single enveloped `StartRequest` the adapter POSTs. */
export function decodeStartRequest(body: Buffer): DecodedStart {
  if (body[0] !== 0) throw new Error('expected an uncompressed envelope');
  const length = body.readUInt32BE(1);
  const message = body.subarray(5, 5 + length);
  const out: DecodedStart = { cmd: '', args: [], envs: {} };
  for (const f of decode(message)) {
    if (f.field === 1 && Buffer.isBuffer(f.value)) {
      for (const s of decode(f.value)) {
        if (s.field === 1) out.cmd = String(s.value);
        else if (s.field === 2) out.args.push(String(s.value));
        else if (s.field === 3 && Buffer.isBuffer(s.value)) {
          const entry = decode(s.value);
          out.envs[String(entry.find(e => e.field === 1)?.value)] = String(entry.find(e => e.field === 2)?.value);
        } else if (s.field === 4) out.cwd = String(s.value);
      }
    } else if (f.field === 4) out.stdin = f.value as number;
    else if (f.field === 5) out.sessionUuid = String(f.value);
    else if (f.field === 6) out.afterSequence = f.value as number;
  }
  return out;
}

/** Answer a Start call with these frames, as a Connect server stream. */
export function stream(res: http.ServerResponse, frames: Buffer[]): void {
  res.writeHead(200, { 'Content-Type': 'application/connect+proto' });
  for (const f of frames) res.write(f);
  res.end();
}
