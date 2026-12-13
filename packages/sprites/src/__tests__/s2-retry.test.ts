import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// S2 sometimes loses an exec's output stream (`exec_stream_lost`): the command
// may or may not have finished. File operations are idempotent, so the adapter
// repeats them; callers' commands are never repeated.
const CHUNK = 8 * 1024 * 1024;
const LOST = [...Buffer.from('exec_stream_lost')];

/** Unframed binary exec (writes): stderr text then an exit frame. */
const unframed = (exit: number, stderr: number[] = []) =>
  new Response(new Uint8Array(stderr.length ? [0x02, ...stderr, 0x03, exit] : [0x03, exit]), { status: 200 });

/** Length-framed binary exec (reads): optional stdout and stderr frames, then the exit frame. */
function framed(exit: number, stdout = '', stderr: number[] = []): Response {
  const frames: number[] = [];
  const push = (type: number, payload: number[]) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(payload.length);
    frames.push(type, ...len, ...payload);
  };
  if (stdout) push(0x01, [...Buffer.from(stdout)]);
  if (stderr.length) push(0x02, stderr);
  push(0x03, [exit]);
  return new Response(new Uint8Array(frames), { status: 200, headers: { 'Sprites-Exec-Frames': 'length' } });
}

/** The `bash -c` script from an exec request URL. */
const scriptOf = (url: string) => new URL(url).searchParams.getAll('cmd')[2];

describe('S2 file operations retry a lost exec stream', () => {
  const fetchMock = vi.fn();
  let execResponses: Array<() => Response>;
  let execCalls: Array<{ url: string; body?: Uint8Array }>;

  beforeEach(() => {
    execResponses = [];
    execCalls = [];
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sprites')) {
        return new Response(JSON.stringify({ id: 's2', name: 's2', status: 'warm', backend: 'sprites_2' }), { status: 201 });
      }
      execCalls.push({ url: String(url), body: init?.body as Uint8Array | undefined });
      const next = execResponses.shift();
      if (!next) throw new Error(`unexpected exec ${url}`);
      return next();
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  const sandbox = () => sprites({ apiKey: 'test' }).sandbox.create({ name: 's2' });

  it('writeFile repeats a chunk whose stream was lost', async () => {
    execResponses.push(() => unframed(1, LOST), () => unframed(0));
    await (await sandbox()).filesystem.writeFile('a.txt', 'payload');

    expect(execCalls).toHaveLength(2);
    expect(scriptOf(execCalls[1].url)).toBe(scriptOf(execCalls[0].url));
  });

  it('writeFile does not repeat an ordinary failure', async () => {
    execResponses.push(() => unframed(1, [...Buffer.from('dd: No space left on device')]));
    await expect((await sandbox()).filesystem.writeFile('a.txt', 'payload')).rejects.toThrow(/No space left/);
    expect(execCalls).toHaveLength(1);
  });

  it('writeFile gives up after four lost streams', async () => {
    for (let i = 0; i < 4; i++) execResponses.push(() => unframed(1, LOST));
    await expect((await sandbox()).filesystem.writeFile('a.txt', 'payload')).rejects.toThrow(/exec_stream_lost/);
    expect(execCalls).toHaveLength(4);
  });

  it('readFile repeats a lost stream but not a missing file', async () => {
    execResponses.push(() => framed(1, '', LOST), () => framed(0, 'contents'));
    expect(await (await sandbox()).filesystem.readFile('a.txt')).toBe('contents');
    expect(execCalls).toHaveLength(2);

    execCalls.length = 0;
    execResponses.push(() => framed(2, '', [...Buffer.from('ENOENT\n')]));
    await expect((await sandbox()).filesystem.readFile('missing.txt')).rejects.toThrow(/ENOENT/);
    expect(execCalls).toHaveLength(1);
  });

  it('remove repeats a lost stream (JSON exec error event)', async () => {
    execResponses.push(
      () => new Response('{"type":"error","id":"s2","reason":"exec_stream_lost"}\n', { status: 200 }),
      () => new Response('{"type":"exec","exit_status":0}\n', { status: 200 }),
    );
    await (await sandbox()).filesystem.remove('a.txt');
    expect(execCalls).toHaveLength(2);
  });

  describe('chunk scripts, run in a local bash', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sprites-s2-retry-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const run = (script: string, input: Uint8Array) => {
      const r = spawnSync('bash', ['-c', script], { cwd: dir, input, maxBuffer: 64 * 1024 * 1024 });
      expect(r.status).toBe(0);
    };

    it('lands every byte at its offset despite a lost attempt and a late straggler', async () => {
      const content = Buffer.alloc(2 * CHUNK + 1234);
      for (let i = 0; i < content.length; i++) content[i] = 97 + (i % 26);
      // Chunk 1's first attempt loses its stream; the retry succeeds.
      execResponses.push(() => unframed(0), () => unframed(1, LOST), () => unframed(0), () => unframed(0));
      await (await sandbox()).filesystem.writeFile('sub dir/f.bin', content.toString('utf8'));

      const calls = execCalls.map((c) => ({ script: scriptOf(c.url), body: c.body! }));
      expect(calls).toHaveLength(4);
      expect(calls[0].script).not.toContain('seek=');
      expect(calls[1].script).toContain('seek=1 conv=notrunc');
      expect(calls[3].script).toContain('seek=2 conv=notrunc');

      // Play it in bash: chunk 0; chunk 1's lost attempt got half its bytes;
      // the retry; chunk 2; then the lost attempt's process finishes late.
      run(calls[0].script, calls[0].body);
      run(calls[1].script, calls[1].body.subarray(0, CHUNK / 2));
      run(calls[2].script, calls[2].body);
      run(calls[3].script, calls[3].body);
      run(calls[1].script, calls[1].body.subarray(0, CHUNK / 2));

      expect(readFileSync(join(dir, 'sub dir/f.bin')).equals(content)).toBe(true);
    });

    it('a rewrite truncates a longer file', async () => {
      execResponses.push(() => unframed(0), () => unframed(0));
      const box = await sandbox();
      await box.filesystem.writeFile('f.txt', 'a much longer first version');
      await box.filesystem.writeFile('f.txt', 'short');
      for (const c of execCalls) run(scriptOf(c.url), c.body!);
      expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('short');
    });
  });
});
