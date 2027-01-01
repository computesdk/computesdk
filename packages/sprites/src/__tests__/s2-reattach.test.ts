import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// S2 keeps a command running for 30 s after its socket drops. FakeServer holds
// one session's output and replays it from `output_offset`, as the real one does.
type Frame = [stream: number, payload: Buffer];
const OUTPUT: Frame[] = [[1, Buffer.from('héllo\n')], [2, Buffer.from('warn\n')], [1, Buffer.from('done\n')]];

let sockets: FakeSocket[];
let onConnect: (ws: FakeSocket, index: number) => void;

class FakeSocket {
  binaryType = 'blob';
  url: URL;
  private listeners: Record<string, ((event: any) => void)[]> = {};
  constructor(url: string) {
    this.url = new URL(url);
    const index = sockets.push(this) - 1;
    queueMicrotask(() => onConnect(this, index));
  }
  addEventListener(type: string, fn: (event: any) => void) { (this.listeners[type] ??= []).push(fn); }
  emit(type: string, event: any = {}) { for (const fn of this.listeners[type] ?? []) fn(event); }
  close(code = 1000, reason = '') { queueMicrotask(() => this.emit('close', { code, reason })); }
  open() { this.emit('open'); this.emit('message', { data: JSON.stringify({ type: 'session_info', tty: false, session_id: 'tun-1' }) }); }
  /** Sends the session's output bytes in [offset, end). */
  output(end = Infinity) {
    const offset = Number(this.url.searchParams.get('output_offset') ?? 0);
    let at = 0;
    for (const [stream, payload] of OUTPUT) {
      const part = payload.subarray(Math.max(0, offset - at), Math.max(0, end - at));
      at += payload.length;
      if (part.length) this.emit('message', { data: new Uint8Array([stream, ...part]).buffer });
    }
  }
  exit(code: number) { this.emit('message', { data: new Uint8Array([3, code]).buffer }); }
}

describe('S2 exec re-attach', () => {
  beforeEach(() => {
    sockets = [];
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ name: 's2', backend: 'sprites_2' }), { status: 201 })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  const run = async (options?: any) => {
    const sandbox = await sprites({ apiKey: 't' }).sandbox.create({ name: 's2' });
    const pending = sandbox.runCommand('build', options);
    await vi.advanceTimersByTimeAsync(60_000);
    return pending;
  };

  // 2 cuts inside the two-byte é; 9 is inside stderr; 13 is a frame boundary.
  it.each([0, 2, 9, 13])('resumes after a drop at byte %i with no output lost or repeated', async (cut) => {
    onConnect = (ws, i) => {
      ws.open();
      if (i === 0) { ws.output(cut); ws.close(1006); } else { ws.output(); ws.exit(7); }
    };
    const streamed: string[] = [];
    const result = await run({ onStdout: (d: string) => streamed.push(d) });

    expect(result).toMatchObject({ stdout: 'héllo\ndone\n', stderr: 'warn\n', exitCode: 7 });
    expect(streamed.join('')).toBe('héllo\ndone\n');
    expect(sockets).toHaveLength(2);
    expect(sockets[1].url.pathname).toBe('/v1/sprites/s2/exec/tun-1');
    expect(sockets[1].url.searchParams.get('output_offset')).toBe(String(cut));
    expect(sockets[1].url.searchParams.has('cmd')).toBe(false);
  });

  it('keeps trying while re-attaches fail to open', async () => {
    onConnect = (ws, i) => {
      if (i === 0) { ws.open(); ws.close(1012, 'server_restarting'); }
      else if (i < 4) { ws.emit('error'); ws.close(1006); }
      else { ws.open(); ws.output(); ws.exit(0); }
    };
    expect(await run()).toMatchObject({ stdout: 'héllo\ndone\n', exitCode: 0 });
    expect(sockets).toHaveLength(5);
  });

  it('stops when the session is gone', async () => {
    onConnect = (ws, i) => { ws.open(); ws.close(i === 0 ? 1006 : 1011, i === 0 ? '' : 'not_found'); };
    const result = await run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('1011 not_found');
    expect(sockets).toHaveLength(2);
  });

  it('gives up once S2 would have ended the session', async () => {
    onConnect = (ws, i) => { if (i === 0) ws.open(); ws.close(1006); };
    const result = await run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('without an exit status');
  });

  it('still times out while waiting to re-attach', async () => {
    onConnect = (ws, i) => { if (i === 0) ws.open(); ws.close(1006); };
    expect((await run({ timeout: 1_000 })).exitCode).toBe(124);
  });
});
