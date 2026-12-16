import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// With the `user` option, every S2 exec names that account: in the JSON body
// for NDJSON exec, and as the `user` query parameter for binary and WebSocket
// exec. Sprites 1 has no per-exec user, so a v1 sprite refuses the option.
describe('Sprites provider option "user"', () => {
  const fetchMock = vi.fn();
  /** Every exec the adapter sent: its URL, and its JSON body when it had one. */
  const execs: { url: URL; body?: Record<string, unknown> }[] = [];
  /** URLs of the WebSocket execs the adapter tried to open. */
  const sockets: URL[] = [];
  let backend = 'sprites_2';

  /** A WebSocket that never opens, so the adapter runs the command over HTTP exec instead. */
  class ClosedSocket {
    constructor(url: string) {
      sockets.push(new URL(url));
      throw new Error('no WebSocket in this test');
    }
  }

  beforeEach(() => {
    execs.length = 0;
    sockets.length = 0;
    backend = 'sprites_2';
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const sprite = { id: 's2', name: 's2', status: 'warm', backend };
      if (u.pathname.endsWith('/sprites') && init?.method === 'POST') return new Response(JSON.stringify(sprite), { status: 201 });
      if (u.pathname.endsWith('/sprites')) return new Response(JSON.stringify({ sprites: [sprite] }), { status: 200 });
      if (!u.pathname.endsWith('/exec')) return new Response(JSON.stringify(sprite), { status: 200 });
      const json = (init?.headers as Record<string, string> | undefined)?.['Content-Type'] === 'application/json';
      execs.push({ url: u, body: json ? JSON.parse(String(init?.body)) : undefined });
      if (json) return new Response('{"type":"exec","exit_status":0}\n', { status: 200 });
      if (u.searchParams.get('frames') === 'length') {
        return new Response(new Uint8Array([0x03, 0, 0, 0, 1, 0]), { status: 200, headers: { 'Sprites-Exec-Frames': 'length' } });
      }
      return new Response(new Uint8Array([0x03, 0]), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', ClosedSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** The account each exec named, in order (undefined where it named none). */
  const users = () => execs.map((e) => (e.body ? e.body.user : e.url.searchParams.get('user') ?? undefined));

  it('runs commands and file calls as the configured user on S2', async () => {
    const sandbox = await sprites({ apiKey: 'test', user: 'root' }).sandbox.create({ name: 's2' });
    expect((await sandbox.runCommand('id -u', { timeout: 30_000 })).exitCode).toBe(0);
    await sandbox.filesystem.writeFile('/tmp/a.txt', 'payload');
    await sandbox.filesystem.readFile('/tmp/a.txt');

    expect(sockets.map((s) => s.searchParams.get('user'))).toEqual(['root']);
    expect(execs.length).toBeGreaterThanOrEqual(3);
    expect(users().every((u) => u === 'root')).toBe(true);
    // The command itself went over NDJSON exec, with the user in its body.
    expect(execs.some((e) => e.body?.user === 'root')).toBe(true);
  });

  it('applies to sandboxes found by getById and list', async () => {
    const provider = sprites({ apiKey: 'test', user: 'root' });
    const found = await provider.sandbox.getById('s2');
    await found!.runCommand('true', { timeout: 30_000 });
    const [listed] = await provider.sandbox.list();
    await listed.runCommand('true', { timeout: 30_000 });

    // getById also reads ComputeSDK's egress state file, which is an exec too.
    expect(execs.filter((e) => e.body)).toHaveLength(2);
    expect(users().every((u) => u === 'root')).toBe(true);
  });

  it('names no user when the option is unset or blank', async () => {
    for (const config of [{ apiKey: 'test' }, { apiKey: 'test', user: '  ' }]) {
      const sandbox = await sprites(config).sandbox.create({ name: 's2' });
      await sandbox.runCommand('true', { timeout: 30_000 });
      await sandbox.filesystem.writeFile('/tmp/a.txt', 'payload');
      await sandbox.filesystem.readFile('/tmp/a.txt');
    }

    expect(sockets.every((s) => !s.searchParams.has('user'))).toBe(true);
    expect(users().every((u) => u === undefined)).toBe(true);
  });

  it('refuses the option on a Sprites 1 sprite instead of running as the default user', async () => {
    backend = 'sprites_1';
    const sandbox = await sprites({ apiKey: 'test', user: 'root' }).sandbox.create({ name: 's2' });

    await expect(sandbox.runCommand('id -u')).rejects.toThrow(/needs a Sprites 2 sprite/);
    expect(execs).toHaveLength(0);
  });

  it('rejects a non-string user before sending any request', async () => {
    const { sandbox } = sprites({ apiKey: 'test', user: 0 as unknown as string });

    await expect(sandbox.create({ name: 's2' })).rejects.toThrow(/"user" must be a string/);
    await expect(sandbox.create({ name: 's2', snapshotId: 'snap' })).rejects.toThrow(/"user" must be a string/);
    await expect(sandbox.getById('s2')).rejects.toThrow(/"user" must be a string/);
    await expect(sandbox.list()).rejects.toThrow(/"user" must be a string/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
