import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
function framed(exit: number, stdout: string | Buffer = '', stderr: string | number[] = []): Response {
  const frame = (type: number, payload: Buffer) => {
    const header = Buffer.alloc(5);
    header[0] = type;
    header.writeUInt32BE(payload.length, 1);
    return [header, payload];
  };
  const out = Buffer.from(stdout);
  const err = Buffer.from(stderr);
  const frames = [...(out.length ? frame(0x01, out) : []), ...(err.length ? frame(0x02, err) : []), ...frame(0x03, Buffer.from([exit]))];
  return new Response(Buffer.concat(frames), { status: 200, headers: { 'Sprites-Exec-Frames': 'length' } });
}

/** The `bash -c` script from an exec request URL. */
const scriptOf = (url: string) => new URL(url).searchParams.getAll('cmd')[2];

/** The chunk a write or read script covers, from its `seek=` or `tail -c +` offset (0 when it has neither). */
function chunkOf(script: string): number {
  const seek = script.match(/ seek=(\d+) conv=notrunc/);
  if (seek) return Number(seek[1]);
  const tail = script.match(/tail -c \+(\d+)/);
  return tail ? (Number(tail[1]) - 1) / CHUNK : 0;
}

describe('S2 file operations retry a lost exec stream', () => {
  const fetchMock = vi.fn();
  let execResponses: Array<() => Response>;
  let execCalls: Array<{ url: string; body?: Uint8Array }>;
  // Answers execs by their script instead of by call order, for chunks that run in parallel.
  let respond: ((script: string) => Response | Promise<Response>) | undefined;

  beforeEach(() => {
    execResponses = [];
    execCalls = [];
    respond = undefined;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/sprites')) {
        return new Response(JSON.stringify({ id: 's2', name: 's2', status: 'warm', backend: 'sprites_2' }), { status: 201 });
      }
      execCalls.push({ url: String(url), body: init?.body as Uint8Array | undefined });
      if (respond) return respond(scriptOf(String(url)));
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
    execResponses.push(() => framed(1, '', LOST), () => framed(0, 'contents', '8\n'));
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

  it('writeFile sends at most four chunks at once', async () => {
    let inFlight = 0;
    let most = 0;
    respond = async () => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight--;
      return unframed(0);
    };
    await (await sandbox()).filesystem.writeFile('big.bin', 'x'.repeat(5 * CHUNK + 1));

    expect(execCalls.map((c) => chunkOf(scriptOf(c.url))).sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(most).toBe(4);
  });

  it('readFile reads chunks in parallel, repeats a lost one, and joins a character split across chunks', async () => {
    // A 3-byte character puts the 8 MiB boundaries mid-character.
    const content = '\u20ac'.repeat(Math.ceil((2 * CHUNK + 10) / 3));
    const bytes = Buffer.from(content);
    const lost = new Set([1]);
    respond = (script) => {
      const index = chunkOf(script);
      if (lost.delete(index)) return framed(1, '', LOST);
      const chunk = bytes.subarray(index * CHUNK, (index + 1) * CHUNK);
      return index === 0 ? framed(0, chunk, `${bytes.length}\n`) : framed(0, chunk);
    };
    expect(await (await sandbox()).filesystem.readFile('big.txt')).toBe(content);
    expect(execCalls.map((c) => chunkOf(scriptOf(c.url))).sort()).toEqual([0, 1, 1, 2]);
  });

  it('readFile fails, without repeating, when the file changes while it is read', async () => {
    respond = (script) => {
      const index = chunkOf(script);
      return index === 0 ? framed(0, Buffer.alloc(CHUNK, 97), `${2 * CHUNK + 10}\n`) : framed(0, Buffer.alloc(index === 1 ? CHUNK : 5, 97));
    };
    await expect((await sandbox()).filesystem.readFile('f.txt')).rejects.toThrow(/changed while it was being read/);
    expect(execCalls).toHaveLength(3);
  });

  describe('chunk scripts, run in a local bash', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sprites-s2-retry-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const run = (script: string, input: Uint8Array) => {
      const r = spawnSync('bash', ['-c', script], { cwd: dir, input, maxBuffer: 64 * 1024 * 1024 });
      expect(r.status).toBe(0);
    };

    it('lands every byte at its offset despite a lost attempt, stragglers and a longer old file', async () => {
      const content = Buffer.alloc(2 * CHUNK + 1234);
      for (let i = 0; i < content.length; i++) content[i] = 97 + (i % 26);
      // Chunk 1's first attempt loses its stream; the retry succeeds.
      const lost = new Set([1]);
      respond = (script) => (chunkOf(script) === 1 && lost.delete(1) ? unframed(1, LOST) : unframed(0));
      await (await sandbox()).filesystem.writeFile('sub dir/f.bin', content.toString('utf8'));

      const calls = execCalls.map((c) => ({ script: scriptOf(c.url), body: c.body! }));
      const of = (index: number) => calls.filter((c) => chunkOf(c.script) === index);
      expect([of(0).length, of(1).length, of(2).length]).toEqual([1, 2, 1]);
      expect(of(0)[0].script).toContain(`seek=${content.length}`);
      const [chunk0, [lostAttempt, retry], [chunk2]] = [of(0)[0], of(1), of(2)];

      // Play it in bash over a longer old file, out of order: chunk 2; chunk
      // 1's lost attempt got half its bytes; chunk 0; the retry; then the lost
      // attempt and chunk 0 both run again late.
      mkdirSync(join(dir, 'sub dir'));
      writeFileSync(join(dir, 'sub dir/f.bin'), Buffer.alloc(3 * CHUNK + 5000, 122));
      run(chunk2.script, chunk2.body);
      run(lostAttempt.script, lostAttempt.body.subarray(0, CHUNK / 2));
      run(chunk0.script, chunk0.body);
      run(retry.script, retry.body);
      run(lostAttempt.script, lostAttempt.body.subarray(0, CHUNK / 2));
      run(chunk0.script, chunk0.body);

      expect(readFileSync(join(dir, 'sub dir/f.bin')).equals(content)).toBe(true);
    });

    it('reads back every chunk of a file in bash', async () => {
      const content = Buffer.alloc(2 * CHUNK + 1234);
      for (let i = 0; i < content.length; i++) content[i] = 97 + (i % 26);
      writeFileSync(join(dir, 'f.bin'), content);
      const scripts: string[] = [];
      respond = (script) => {
        scripts.push(script);
        const r = spawnSync('bash', ['-c', script], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
        return framed(r.status ?? 1, r.stdout, [...r.stderr]);
      };
      expect(await (await sandbox()).filesystem.readFile('f.bin')).toBe(content.toString('utf8'));
      expect(scripts).toHaveLength(3);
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
