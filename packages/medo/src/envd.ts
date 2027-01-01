/**
 * Zero-dependency `sandbox-envd` Data-Plane Client (Connect-RPC + `/files`).
 *
 * Implements the MeDo sandbox data-plane wire protocol:
 * - `GET /health`
 * - `GET /files?path=...` & `POST /files?path=...` (`multipart/form-data`)
 * - Unary Connect-RPC JSON (`Content-Type: application/json`, `Connect-Protocol-Version: 1`):
 *   - `/filesystem.Filesystem/{Stat,MakeDir,ListDir,Remove,Move}`
 *   - `/process.Process/{SendInput,CloseStdin,SendSignal}`
 * - Server-streaming Connect-RPC (`Content-Type: application/connect+json`):
 *   - `/process.Process/Start` (5-byte envelope framing + base64 stdout/stderr decoding)
 */

import type { FileEntry } from '@computesdk/provider';
import { readBoundedResponseText } from './http';

export class EnvdRPCError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'EnvdRPCError';
    this.code = code;
    this.status = status;
  }
}

export interface EnvdProcessConfig {
  cmd: string;
  args?: string[];
  envs?: Record<string, string>;
  cwd?: string;
}

export interface EnvdStartEvent {
  pid: number;
}

export interface EnvdEndEvent {
  exitCode: number;
  exited: boolean;
  status?: string;
  error?: string;
}

export interface EnvdStreamCallbacks {
  onStart?: (event: EnvdStartEvent) => void;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onEnd?: (event: EnvdEndEvent) => void;
}

interface ProtoEntryInfo {
  name?: string;
  type?: string | number;
  path?: string;
  size?: string | number;
  modifiedTime?: string | { seconds?: string | number; nanos?: number };
}

interface ConnectEndStreamEnvelope {
  error?: { code?: string; message?: string };
}

interface StartResponseFrame {
  event?: {
    start?: { pid?: number };
    data?: { stdout?: string; stderr?: string };
    end?: { exitCode?: number; exit_code?: number; exited?: boolean; status?: string; error?: string };
    keepalive?: Record<string, unknown>;
  };
}

const FLAG_COMPRESSED = 0x01;
const FLAG_END_STREAM = 0x02;

const DEFAULT_MAX_FILE_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_RPC_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_ERROR_BYTES = 64 * 1024;

function readResponseTextCapped(res: Response, maxBytes: number, label: string): Promise<string> {
  return readBoundedResponseText(
    res,
    maxBytes,
    (observed) =>
      new EnvdRPCError(
        'resource_exhausted',
        `${label} response${observed !== undefined ? ` (${observed} bytes)` : ''} exceeds maxResponseBytes (${maxBytes})`,
        413
      )
  );
}

/** Encodes a single uncompressed Connect streaming message envelope (1B flags + 4B BE length + JSON). */
export function encodeConnectEnvelope(payload: unknown): Uint8Array<ArrayBuffer> {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const buf = new ArrayBuffer(5 + json.length);
  const frame = new Uint8Array(buf);
  frame[0] = 0x00;
  new DataView(buf).setUint32(1, json.length, false);
  frame.set(json, 5);
  return frame;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function parseTimestamp(ts: ProtoEntryInfo['modifiedTime']): Date {
  if (!ts) return new Date(0);
  if (typeof ts === 'string') {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? new Date(0) : d;
  }
  const sec = Number(ts.seconds ?? 0);
  const nanos = Number(ts.nanos ?? 0);
  return new Date(sec * 1000 + Math.floor(nanos / 1_000_000));
}

function isDirectoryType(t: ProtoEntryInfo['type']): boolean {
  return t === 'FILE_TYPE_DIRECTORY' || t === 2;
}

export class EnvdClient {
  readonly baseUrl: string;
  private accessToken: string;
  private readonly sandboxId: string;
  private readonly maxResponseBytes: number;

  constructor(baseUrl: string, accessToken = '', sandboxId = '', maxResponseBytes = DEFAULT_MAX_FILE_BYTES) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.accessToken = accessToken.trim();
    this.sandboxId = sandboxId.trim();
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new Error(`MeDo maxResponseBytes must be a positive integer (got ${String(maxResponseBytes)})`);
    }
    this.maxResponseBytes = maxResponseBytes;
  }

  setAccessToken(token: string): void {
    this.accessToken = token.trim();
  }

  getAccessToken(): string {
    return this.accessToken;
  }

  getMaxResponseBytes(): number {
    return this.maxResponseBytes;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.accessToken) {
      headers['X-Access-Token'] = this.accessToken;
    }
    if (this.sandboxId) {
      headers['E2b-Sandbox-Id'] = this.sandboxId;
    }
    return headers;
  }

  async health(signal?: AbortSignal): Promise<boolean> {
    const headers: Record<string, string> = {};
    if (this.sandboxId) {
      headers['E2b-Sandbox-Id'] = this.sandboxId;
    }
    const res = await fetch(`${this.baseUrl}/health`, { method: 'GET', headers, signal });
    return res.status === 200 || res.status === 204;
  }

  private async connectUnary<TRes>(
    procedure: string,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<TRes> {
    const res = await fetch(`${this.baseUrl}${procedure}`, {
      method: 'POST',
      headers: this.authHeaders({
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
      }),
      body: JSON.stringify(body),
      signal,
    });

    const text = await readResponseTextCapped(
      res,
      res.ok ? Math.min(this.maxResponseBytes, DEFAULT_MAX_RPC_BYTES) : DEFAULT_MAX_ERROR_BYTES,
      procedure
    );
    if (!res.ok) {
      let code = res.status === 404 ? 'not_found' : res.status === 401 ? 'unauthenticated' : 'unknown';
      let message = `${procedure} failed with HTTP ${res.status}`;
      if (text) {
        try {
          const parsed = JSON.parse(text) as { code?: string; message?: string };
          if (parsed.code) code = String(parsed.code);
          if (parsed.message) message = parsed.message;
        } catch {
          message = `${message}: ${text.slice(0, 300)}`;
        }
      }
      throw new EnvdRPCError(code, message, res.status);
    }

    return (text ? JSON.parse(text) : {}) as TRes;
  }

  // --- Filesystem API ---

  async readFile(path: string, signal?: AbortSignal): Promise<string> {
    const url = `${this.baseUrl}/files?path=${encodeURIComponent(path)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: this.authHeaders(),
      signal,
    });
    if (!res.ok) {
      const text = await readResponseTextCapped(res, DEFAULT_MAX_ERROR_BYTES, `GET /files?path=${path}`);
      throw new EnvdRPCError(
        res.status === 404 ? 'not_found' : res.status === 401 ? 'unauthenticated' : 'unknown',
        extractHttpError(text, `GET /files?path=${path} failed (${res.status})`),
        res.status
      );
    }
    return readResponseTextCapped(res, this.maxResponseBytes, `GET /files?path=${path}`);
  }

  async writeFile(path: string, content: string, signal?: AbortSignal): Promise<void> {
    // `/files` accepts multipart/form-data with a `file` part.
    const form = new FormData();
    form.append('file', new Blob([content], { type: 'application/octet-stream' }), path);
    const url = `${this.baseUrl}/files?path=${encodeURIComponent(path)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: this.authHeaders(),
      body: form,
      signal,
    });
    if (!res.ok) {
      const text = await readResponseTextCapped(res, DEFAULT_MAX_ERROR_BYTES, `POST /files?path=${path}`);
      throw new EnvdRPCError(
        res.status === 401 ? 'unauthenticated' : 'unknown',
        extractHttpError(text, `POST /files?path=${path} failed (${res.status})`),
        res.status
      );
    }
  }

  async mkdir(path: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.connectUnary('/filesystem.Filesystem/MakeDir', { path }, signal);
    } catch (error) {
      if (error instanceof EnvdRPCError && error.code === 'already_exists') {
        return;
      }
      throw error;
    }
  }

  async readdir(path: string, depth = 1, signal?: AbortSignal): Promise<FileEntry[]> {
    const res = await this.connectUnary<{ entries?: ProtoEntryInfo[] }>(
      '/filesystem.Filesystem/ListDir',
      { path, depth },
      signal
    );
    return (res.entries ?? []).map((entry) => ({
      name: entry.name ?? '',
      type: isDirectoryType(entry.type) ? 'directory' : 'file',
      size: Number(entry.size ?? 0),
      modified: parseTimestamp(entry.modifiedTime),
    }));
  }

  async exists(path: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.connectUnary('/filesystem.Filesystem/Stat', { path }, signal);
      return true;
    } catch (error) {
      if (error instanceof EnvdRPCError && (error.code === 'not_found' || error.status === 404)) {
        return false;
      }
      throw error;
    }
  }

  async remove(path: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.connectUnary('/filesystem.Filesystem/Remove', { path }, signal);
    } catch (error) {
      if (error instanceof EnvdRPCError && (error.code === 'not_found' || error.status === 404)) {
        return;
      }
      throw error;
    }
  }

  // --- Process API ---

  async startProcessStream(
    request: { process: EnvdProcessConfig; stdin?: boolean; tag?: string },
    callbacks: EnvdStreamCallbacks,
    signal?: AbortSignal
  ): Promise<void> {
    const envelope = encodeConnectEnvelope(request);
    const res = await fetch(`${this.baseUrl}/process.Process/Start`, {
      method: 'POST',
      headers: this.authHeaders({
        'Content-Type': 'application/connect+json',
        'Connect-Protocol-Version': '1',
      }),
      body: envelope,
      signal,
    });

    if (!res.ok) {
      const text = await readResponseTextCapped(res, DEFAULT_MAX_ERROR_BYTES, 'POST /process.Process/Start');
      throw new EnvdRPCError(
        res.status === 401 ? 'unauthenticated' : 'unknown',
        extractHttpError(text, `POST /process.Process/Start failed (${res.status})`),
        res.status
      );
    }

    if (!res.body) {
      throw new EnvdRPCError('internal', 'process.Process/Start returned an empty response body', res.status);
    }

    const reader = res.body.getReader();
    const stdoutDecoder = new TextDecoder('utf-8');
    const stderrDecoder = new TextDecoder('utf-8');
    const maxOutputBytes = this.maxResponseBytes;
    const maxFrameBytes = Math.min(Math.max(maxOutputBytes * 2 + 4096, 4096), DEFAULT_MAX_RPC_BYTES);
    let pending: Uint8Array = new Uint8Array(0);
    let decodedOutputBytes = 0;

    const failStreamCap = async (message: string): Promise<never> => {
      await reader.cancel().catch(() => {});
      throw new EnvdRPCError('resource_exhausted', message, 413);
    };

    try {
      let step = await reader.read();
      while (!step.done) {
        const value = step.value;
        if (value && value.length > 0) {
          if (pending.length === 0 && value.length >= 5) {
            const firstLen = new DataView(value.buffer, value.byteOffset, value.byteLength).getUint32(1, false);
            if (firstLen > maxFrameBytes) {
              await failStreamCap(
                `process stream frame (${firstLen} bytes) exceeds maximum allowed frame size (${maxFrameBytes})`
              );
            }
          }
          if (pending.length + value.length > DEFAULT_MAX_RPC_BYTES + 5) {
            await failStreamCap(
              `process stream buffer (${pending.length + value.length} bytes) exceeds maximum frame limit (${DEFAULT_MAX_RPC_BYTES})`
            );
          }
          pending = concatBytes(pending, value);
        }

        while (pending.length >= 5) {
          const flags = pending[0];
          const view = new DataView(pending.buffer, pending.byteOffset, pending.byteLength);
          const payloadLen = view.getUint32(1, false);
          if (payloadLen > maxFrameBytes) {
            await failStreamCap(
              `process stream frame (${payloadLen} bytes) exceeds maximum allowed frame size (${maxFrameBytes})`
            );
          }
          if (pending.length < 5 + payloadLen) {
            break;
          }

          const payloadBytes = pending.subarray(5, 5 + payloadLen);
          pending = pending.subarray(5 + payloadLen);

          if (flags & FLAG_COMPRESSED) {
            await reader.cancel().catch(() => {});
            throw new EnvdRPCError('internal', 'unexpected compressed Connect frame from sandbox-envd', 500);
          }

          const text = Buffer.from(payloadBytes).toString('utf8');
          if (flags & FLAG_END_STREAM) {
            const flushOut = stdoutDecoder.decode();
            if (flushOut) callbacks.onStdout?.(flushOut);
            const flushErr = stderrDecoder.decode();
            if (flushErr) callbacks.onStderr?.(flushErr);

            if (text.trim()) {
              const trailer = JSON.parse(text) as ConnectEndStreamEnvelope;
              if (trailer.error) {
                throw new EnvdRPCError(
                  trailer.error.code ?? 'internal',
                  trailer.error.message ?? 'process stream terminated with error',
                  500
                );
              }
            }
            return;
          }

          const frame = JSON.parse(text) as StartResponseFrame;
          const ev = frame.event;
          if (!ev) continue;

          if (ev.start && ev.start.pid !== undefined) {
            callbacks.onStart?.({ pid: ev.start.pid });
          }
          if (ev.data) {
            if (ev.data.stdout) {
              const rawBytes = Buffer.from(ev.data.stdout, 'base64');
              if (decodedOutputBytes + rawBytes.byteLength > maxOutputBytes) {
                await failStreamCap(
                  `process output exceeds maxResponseBytes (${maxOutputBytes})`
                );
              }
              decodedOutputBytes += rawBytes.byteLength;
              const chunk = stdoutDecoder.decode(rawBytes, { stream: true });
              if (chunk) callbacks.onStdout?.(chunk);
            }
            if (ev.data.stderr) {
              const rawBytes = Buffer.from(ev.data.stderr, 'base64');
              if (decodedOutputBytes + rawBytes.byteLength > maxOutputBytes) {
                await failStreamCap(
                  `process output exceeds maxResponseBytes (${maxOutputBytes})`
                );
              }
              decodedOutputBytes += rawBytes.byteLength;
              const chunk = stderrDecoder.decode(rawBytes, { stream: true });
              if (chunk) callbacks.onStderr?.(chunk);
            }
          }
          if (ev.end) {
            const flushOut = stdoutDecoder.decode();
            if (flushOut) callbacks.onStdout?.(flushOut);
            const flushErr = stderrDecoder.decode();
            if (flushErr) callbacks.onStderr?.(flushErr);

            callbacks.onEnd?.({
              exitCode: ev.end.exitCode ?? ev.end.exit_code ?? 0,
              exited: ev.end.exited ?? true,
              status: ev.end.status,
              error: ev.end.error,
            });
          }
        }
        step = await reader.read();
      }

      const flushOut = stdoutDecoder.decode();
      if (flushOut) callbacks.onStdout?.(flushOut);
      const flushErr = stderrDecoder.decode();
      if (flushErr) callbacks.onStderr?.(flushErr);
    } finally {
      reader.releaseLock();
    }
  }

  async sendInput(pid: number, data: string | Uint8Array, signal?: AbortSignal): Promise<void> {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    await this.connectUnary(
      '/process.Process/SendInput',
      {
        process: { pid },
        input: { stdin: bytes.toString('base64') },
      },
      signal
    );
  }

  async closeStdin(pid: number, signal?: AbortSignal): Promise<void> {
    await this.connectUnary('/process.Process/CloseStdin', { process: { pid } }, signal);
  }

  async sendSignal(pid: number, signalName: 'SIGTERM' | 'SIGKILL', signal?: AbortSignal): Promise<void> {
    const protoSig = signalName === 'SIGKILL' ? 'SIGNAL_SIGKILL' : 'SIGNAL_SIGTERM';
    await this.connectUnary(
      '/process.Process/SendSignal',
      {
        process: { pid },
        signal: protoSig,
      },
      signal
    );
  }
}

function extractHttpError(text: string, fallback: string): string {
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text) as { message?: string; error?: string };
    return parsed.message || parsed.error || fallback;
  } catch {
    return `${fallback}: ${text.slice(0, 300)}`;
  }
}
