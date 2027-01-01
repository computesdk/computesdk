/**
 * The one RPC the adapter needs from the Prime sandbox gateway:
 * `command_session.CommandSession/Start`, a ConnectRPC server stream with the
 * binary protobuf codec (what `prime-sandboxes` 0.5.30 sends,
 * `GOOGLE_PROTOBUF_BINARY_CODEC`). The messages are small, so they are encoded
 * by hand here instead of pulling in a protobuf runtime. Field numbers come from
 * the SDK's serialized descriptor (`_proto/command_session/command_session_pb2.py`):
 *
 *   message CommandSpec { string cmd = 1; repeated string args = 2;
 *     map<string,string> envs = 3; optional string cwd = 4; optional string user = 5; }
 *   message StartRequest { CommandSpec command = 1; optional PTY pty = 2;
 *     optional bool stdin = 4; optional string session_uuid = 5; optional uint64 after_sequence = 6; }
 *   message StartResponse { CommandSessionEvent event = 1; }
 *   message CommandSessionEvent { oneof event { StartEvent start = 1; DataEvent data = 2;
 *     EndEvent end = 3; KeepAlive keepalive = 4; } }
 *   message DataEvent { oneof output { bytes stdout = 1; bytes stderr = 2; bytes pty = 3; } uint64 sequence = 4; }
 *   message EndEvent { sint32 exit_code = 1; bool exited = 2; string status = 3; optional string error = 4;
 *     uint64 output_sequence = 5; KillCause kill_cause = 6; bool output_truncated = 7; }
 *   enum KillCause { UNSPECIFIED = 0; TIMEOUT = 1; OOM = 2; SIGNAL = 3; }
 *
 * Connect streaming framing (https://connectrpc.com/docs/protocol): each message is
 * a 5-byte prefix (flags, big-endian length) and the payload; flag 0x02 marks the
 * end-of-stream message, JSON `{ error?: { code, message }, metadata? }`.
 */

import http from 'node:http';
import https from 'node:https';

export const COMMAND_SESSION_START_PATH = '/command_session.CommandSession/Start';

/** The largest `Connect-Timeout-Ms` the protocol allows (10 digits), which the SDK sends for "no deadline". */
export const CONNECT_MAX_TIMEOUT_MS = 9_999_999_999;

export interface StartRequestInput {
  cmd: string;
  args: string[];
  envs?: Record<string, string>;
  cwd?: string;
  sessionUuid: string;
}

export type KillCause = 'timeout' | 'oom' | 'signal' | undefined;

export interface CommandEnd {
  exitCode: number;
  exited: boolean;
  status: string;
  error?: string;
  killCause: KillCause;
  outputTruncated: boolean;
}

export type CommandSessionEvent =
  | { kind: 'start'; pid: number }
  | { kind: 'stdout' | 'stderr'; data: Uint8Array; sequence: number }
  | { kind: 'end'; end: CommandEnd }
  | { kind: 'keepalive' };

/** A Connect error: from a non-200 response or the end-of-stream message. */
export class ConnectRpcError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus?: number) {
    super(message);
    this.name = 'ConnectRpcError';
  }
}

// ── protobuf wire encoding ───────────────────────────────────────────────────

function varint(value: number | bigint): number[] {
  let v = BigInt(value);
  const out: number[] = [];
  while (v > 0x7fn) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function tag(field: number, wire: number): number[] {
  return varint((field << 3) | wire);
}

function lengthDelimited(field: number, bytes: Uint8Array): Uint8Array {
  return concat([Uint8Array.from([...tag(field, 2), ...varint(bytes.length)]), bytes]);
}

function stringField(field: number, value: string): Uint8Array {
  return lengthDelimited(field, new TextEncoder().encode(value));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function encodeStartRequest(input: StartRequestInput): Uint8Array {
  const spec: Uint8Array[] = [stringField(1, input.cmd)];
  for (const arg of input.args) spec.push(stringField(2, arg));
  for (const [key, value] of Object.entries(input.envs ?? {})) {
    spec.push(lengthDelimited(3, concat([stringField(1, key), stringField(2, value)])));
  }
  if (input.cwd !== undefined) spec.push(stringField(4, input.cwd));
  return concat([
    lengthDelimited(1, concat(spec)),
    // stdin = false, set explicitly as the SDK does (proto3 optional: presence is sent).
    Uint8Array.from([...tag(4, 0), 0]),
    stringField(5, input.sessionUuid),
    Uint8Array.from([...tag(6, 0), 0]),
  ]);
}

// ── protobuf wire decoding ───────────────────────────────────────────────────

interface Field { field: number; wire: number; int?: bigint; bytes?: Uint8Array }

function readVarint(buf: Uint8Array, offset: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (offset >= buf.length) throw new Error('truncated protobuf varint');
    const byte = buf[offset++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return [result, offset];
    shift += 7n;
  }
}

function fields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const [key, next] = readVarint(buf, offset);
    offset = next;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const [int, after] = readVarint(buf, offset);
      out.push({ field, wire, int });
      offset = after;
    } else if (wire === 2) {
      const [len, after] = readVarint(buf, offset);
      const end = after + Number(len);
      if (end > buf.length) throw new Error('truncated protobuf field');
      out.push({ field, wire, bytes: buf.subarray(after, end) });
      offset = end;
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return out;
}

const KILL_CAUSES: Record<number, KillCause> = { 1: 'timeout', 2: 'oom', 3: 'signal' };

function decodeSint32(value: bigint): number {
  const n = Number(value & 0xffffffffn);
  return (n >>> 1) ^ -(n & 1);
}

function decodeEnd(buf: Uint8Array): CommandEnd {
  const end: CommandEnd = { exitCode: 0, exited: false, status: '', killCause: undefined, outputTruncated: false };
  for (const f of fields(buf)) {
    if (f.field === 1 && f.int !== undefined) end.exitCode = decodeSint32(f.int);
    else if (f.field === 2 && f.int !== undefined) end.exited = f.int !== 0n;
    else if (f.field === 3 && f.bytes) end.status = new TextDecoder().decode(f.bytes);
    else if (f.field === 4 && f.bytes) end.error = new TextDecoder().decode(f.bytes);
    else if (f.field === 6 && f.int !== undefined) end.killCause = KILL_CAUSES[Number(f.int)];
    else if (f.field === 7 && f.int !== undefined) end.outputTruncated = f.int !== 0n;
  }
  return end;
}

/** Decode one `StartResponse`; undefined for an event this adapter ignores (pty bytes are read as stdout). */
export function decodeStartResponse(buf: Uint8Array): CommandSessionEvent | undefined {
  const event = fields(buf).find(f => f.field === 1 && f.bytes)?.bytes;
  if (!event) return undefined;
  for (const f of fields(event)) {
    if (!f.bytes) continue;
    if (f.field === 1) {
      const pid = fields(f.bytes).find(x => x.field === 1)?.int ?? 0n;
      return { kind: 'start', pid: Number(pid) };
    }
    if (f.field === 2) {
      let sequence = 0;
      let out: CommandSessionEvent | undefined;
      for (const d of fields(f.bytes)) {
        if (d.field === 4 && d.int !== undefined) sequence = Number(d.int);
        else if ((d.field === 1 || d.field === 3) && d.bytes) out = { kind: 'stdout', data: d.bytes, sequence: 0 };
        else if (d.field === 2 && d.bytes) out = { kind: 'stderr', data: d.bytes, sequence: 0 };
      }
      return out ? { ...out, sequence } as CommandSessionEvent : undefined;
    }
    if (f.field === 3) return { kind: 'end', end: decodeEnd(f.bytes) };
    if (f.field === 4) return { kind: 'keepalive' };
  }
  return undefined;
}

// ── Connect envelopes ────────────────────────────────────────────────────────

export function envelope(payload: Uint8Array, flags = 0): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

/** Splits a byte stream into Connect envelopes as chunks arrive. */
export class EnvelopeReader {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): Array<{ flags: number; payload: Uint8Array }> {
    this.buffer = concat([this.buffer, chunk]);
    const out: Array<{ flags: number; payload: Uint8Array }> = [];
    while (this.buffer.length >= 5) {
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset).getUint32(1, false);
      if (this.buffer.length < 5 + length) break;
      out.push({ flags: this.buffer[0]!, payload: this.buffer.slice(5, 5 + length) });
      this.buffer = this.buffer.slice(5 + length);
    }
    return out;
  }

  get pending(): number {
    return this.buffer.length;
  }
}

function parseConnectError(text: string, httpStatus?: number): ConnectRpcError {
  try {
    const parsed = JSON.parse(text) as { code?: unknown; message?: unknown; error?: unknown };
    // Connect errors are `{ code, message }`; the gateway also answers `{ error: "<code>", message }`.
    const body = parsed.error !== null && typeof parsed.error === 'object' ? parsed.error as { code?: unknown; message?: unknown } : parsed;
    // A 401 is the token, whatever the body calls it, so the caller refreshes it.
    const code = typeof body.code === 'string' ? body.code : (httpStatus === 401 ? 'unauthenticated' : 'unknown');
    const message = typeof body.message === 'string' ? body.message : (typeof parsed.message === 'string' ? parsed.message : text);
    return new ConnectRpcError(code, message, httpStatus);
  } catch {
    return new ConnectRpcError(httpStatus === 401 ? 'unauthenticated' : 'unknown', text || `HTTP ${httpStatus}`, httpStatus);
  }
}

export interface ServerStreamOptions {
  url: string;
  token: string;
  request: Uint8Array;
  timeoutMs: number;
  userAgent: string;
  onEvent: (event: CommandSessionEvent) => void;
  signal?: AbortSignal;
}

/**
 * POST one server-streaming Connect call over `node:http(s)` (HTTP/1.1, which the
 * Connect protocol supports for server streams; no fetch body timeout). Resolves
 * when the end-of-stream message arrives; rejects with `ConnectRpcError` on a
 * Connect error.
 */
export function connectServerStream(options: ServerStreamOptions): Promise<void> {
  const url = new URL(options.url);
  const transport = url.protocol === 'http:' ? http : https;
  const body = envelope(options.request);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const req = transport.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/connect+proto',
        'connect-protocol-version': '1',
        'connect-timeout-ms': String(Math.min(Math.max(1, Math.ceil(options.timeoutMs)), CONNECT_MAX_TIMEOUT_MS)),
        authorization: `Bearer ${options.token}`,
        'user-agent': options.userAgent,
        'content-length': String(body.length),
      },
      signal: options.signal,
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => finish(parseConnectError(Buffer.concat(chunks).toString('utf8'), status)));
        res.on('error', finish);
        return;
      }
      const reader = new EnvelopeReader();
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        try {
          for (const message of reader.push(new Uint8Array(chunk))) {
            if (message.flags & 0x02) {
              const text = new TextDecoder().decode(message.payload);
              const trailer = text ? JSON.parse(text) as { error?: { code?: string; message?: string } } : {};
              if (trailer.error) finish(new ConnectRpcError(trailer.error.code ?? 'unknown', trailer.error.message ?? 'Connect stream failed'));
              else finish();
              res.destroy();
              return;
            }
            if (message.flags & 0x01) {
              finish(new ConnectRpcError('internal', 'compressed Connect message received, but none was negotiated'));
              res.destroy();
              return;
            }
            const event = decodeStartResponse(message.payload);
            if (event) options.onEvent(event);
          }
        } catch (error) {
          finish(error as Error);
          res.destroy();
        }
      });
      res.on('end', () => finish(new ConnectRpcError('unavailable', 'Connect stream ended without an end-of-stream message')));
      res.on('error', finish);
    });
    req.on('error', finish);
    req.end(Buffer.from(body));
  });
}
