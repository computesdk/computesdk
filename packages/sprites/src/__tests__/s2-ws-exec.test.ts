import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// On S2, callers' commands (runCommand, streamCommand) go over WebSocket exec,
// which survives long silent commands; file operations stay on HTTP exec.
// FakeWebSocket plays the server side of one exec socket.
type Script = (ws: FakeWebSocket) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static script: Script = () => {};
  binaryType = 'blob';
  url: URL;
  init: any;
  private listeners: Record<string, ((event: any) => void)[]> = {};
  closed = false;

  constructor(url: string, init?: any) {
    this.url = new URL(url);
    this.init = init;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => FakeWebSocket.script(this));
  }
  addEventListener(type: string, fn: (event: any) => void) { (this.listeners[type] ??= []).push(fn); }
  emit(type: string, event: any = {}) { for (const fn of this.listeners[type] ?? []) fn(event); }
  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.emit('close', { code, reason: '' }));
  }
  // Server-side helpers.
  open() { this.emit('open'); }
  frame(stream: number, payload: string | number[]) {
    const body = typeof payload === 'string' ? [...Buffer.from(payload)] : payload;
    this.emit('message', { data: new Uint8Array([stream, ...body]).buffer });
  }
  text(value: unknown) { this.emit('message', { data: JSON.stringify(value) }); }
}

const ok = (ws: FakeWebSocket) => {
  ws.open();
  ws.text({ type: 'session_info', tty: false, session_id: 'tun-1' });
  ws.frame(1, 'out\n');
  ws.frame(2, 'err\n');
  ws.frame(3, [7]);
};

describe('S2 WebSocket exec', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.script = ok;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/sprites')) {
        return new Response(JSON.stringify({ id: 's2', name: 's2', status: 'warm', backend: 'sprites_2' }), { status: 201 });
      }
      // HTTP exec: NDJSON events, exit 0.
      return new Response('{"type":"stdout","data":"via http\\n"}\n{"type":"exec","exit_status":0}\n', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const create = () => sprites({ apiKey: 'test-token' }).sandbox.create({ name: 's2', envs: { CREATE_ENV: 'c' } });
  const execFetches = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/exec'));

  it('runs runCommand over the socket with argv, env, cwd and auth', async () => {
    const sandbox = await create();
    const result = await sandbox.runCommand('echo hi', { cwd: '/work', env: { RUN_ENV: 'r' } });

    expect(result).toMatchObject({ stdout: 'out\n', stderr: 'err\n', exitCode: 7 });
    expect(FakeWebSocket.instances).toHaveLength(1);
    const { url, init } = FakeWebSocket.instances[0];
    expect(url.protocol).toBe('wss:');
    expect(url.pathname).toBe('/v1/sprites/s2/exec');
    expect(url.searchParams.getAll('cmd').slice(0, 2)).toEqual(['bash', '-c']);
    expect(url.searchParams.getAll('cmd')[2]).toContain('echo hi');
    expect(url.searchParams.get('stdin')).toBe('false');
    expect(url.searchParams.get('dir')).toBe('/work');
    expect(url.searchParams.getAll('env')).toEqual(['CREATE_ENV=c', 'RUN_ENV=r']);
    expect(url.searchParams.get('timeout_ms')).toBeNull();
    expect(init.headers.Authorization).toBe('Bearer test-token');
    expect(execFetches()).toHaveLength(0);
  });

  it('streams separated output to streamCommand callbacks', async () => {
    const sandbox = await create();
    const out: string[] = [];
    const err: string[] = [];
    const result = await (sandbox as any).runCommand('make', { onStdout: (d: string) => out.push(d), onStderr: (d: string) => err.push(d) });

    expect(out.join('')).toBe('out\n');
    expect(err.join('')).toBe('err\n');
    expect(result.exitCode).toBe(7);
  });

  it('decodes multi-byte UTF-8 split across frames', async () => {
    FakeWebSocket.script = (ws) => {
      ws.open();
      const bytes = [...Buffer.from('héllo\n')];
      ws.frame(1, bytes.slice(0, 2));
      ws.frame(1, bytes.slice(2));
      ws.frame(3, [0]);
    };
    const sandbox = await create();
    expect((await sandbox.runCommand('x')).stdout).toBe('héllo\n');
  });

  it('falls back to HTTP exec when the socket never opens', async () => {
    FakeWebSocket.script = (ws) => ws.close(1006);
    const sandbox = await create();
    const result = await sandbox.runCommand('echo hi', { timeout: 30_000 });

    expect(result).toMatchObject({ stdout: 'via http\n', exitCode: 0 });
    expect(execFetches()).toHaveLength(1);
  });

  it('falls back to HTTP exec when there is no global WebSocket', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const sandbox = await create();
    expect((await sandbox.runCommand('echo hi', { timeout: 30_000 })).stdout).toBe('via http\n');
  });

  it('runs an untimed or long command as a shell job, not one capped HTTP exec, when the socket is unavailable', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const sandbox = await create();
    // The fake HTTP exec never answers the shell tier's launch, so only the route taken is visible.
    await expect(sandbox.runCommand('long-job')).rejects.toThrow(/shell-process/);
    await expect(sandbox.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow(/shell-process/);
    const bodies = execFetches().map(([, init]) => JSON.parse(init.body));
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((b) => b.timeout_ms <= 240_000 && !b.argv.join(' ').includes('( long-job'))).toBe(true);
  });

  it('runs an untimed or long command on a Sprites 1 sprite as a shell job (HTTP exec goes silent past 300 s)', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith('/sprites')) {
        return new Response(JSON.stringify({ id: 'v1', name: 'v1', status: 'warm', backend: 'sprites_1' }), { status: 201 });
      }
      return new Response(new Uint8Array([3, 0]), { status: 200 });
    });
    const sandbox = await create();
    await expect(sandbox.runCommand('long-job')).rejects.toThrow(/shell-process/);
    await expect(sandbox.runCommand('long-job', { onStdout: () => {} })).rejects.toThrow(/shell-process/);
    const timeouts = execFetches().map(([url]) => Number(new URL(String(url)).searchParams.get('timeout_ms')));
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts.every((t) => t <= 240_000)).toBe(true);
  });

  it('maps the deadline watchdog\'s SIGKILL (137) to exit 124', async () => {
    FakeWebSocket.script = (ws) => { ws.open(); setTimeout(() => ws.frame(3, [137]), 60); };
    const sandbox = await create();
    expect((await sandbox.runCommand('sleep 99', { timeout: 50 })).exitCode).toBe(124);
    FakeWebSocket.script = (ws) => { ws.open(); ws.frame(3, [137]); };
    expect((await sandbox.runCommand('kill -9 $$', { timeout: 60_000 })).exitCode).toBe(137);
  });

  it('does not rerun a command whose socket opened and then dropped', async () => {
    FakeWebSocket.script = (ws) => { ws.open(); ws.frame(1, 'partial'); ws.close(1006); };
    const sandbox = await create();
    const result = await sandbox.runCommand('echo hi');

    expect(result.stdout).toBe('partial');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('without an exit status');
    expect(execFetches()).toHaveLength(0);
  });

  it('keeps file operations on HTTP exec', async () => {
    const sandbox = await create();
    await sandbox.filesystem.readdir('/tmp').catch(() => undefined);
    await sandbox.filesystem.exists('/tmp/x').catch(() => undefined);

    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(execFetches().length).toBeGreaterThan(0);
  });

  it('stages a script larger than the argument limit, then runs it over the socket', async () => {
    const sandbox = await create();
    // Staging uploads over binary HTTP exec; its response is one exit frame.
    fetchMock.mockImplementation(async () => new Response(new Uint8Array([0x03, 0]), { status: 200 }));
    await sandbox.runCommand(`echo ${'x'.repeat(10_000)}`);

    expect(execFetches()).toHaveLength(1);
    const cmd = FakeWebSocket.instances[0].url.searchParams.getAll('cmd')[2];
    expect(cmd).toMatch(/^bash \/tmp\/\.computesdk-exec-/);
  });
});
