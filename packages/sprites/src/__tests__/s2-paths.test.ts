import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// S2 file reads and writes run as `bash -c <script>` inside the sprite, with
// the caller's path in the script. These tests capture the exact scripts the
// adapter sends and run them in a local bash with hostile paths: the file
// must land at (or be read from) exactly that path, and nothing else may run.
const HOSTILE_PATHS = [
  'with space.txt',
  'semi;touch PWNED_semi',
  'pipe|touch PWNED_pipe',
  'amp&touch PWNED_amp',
  'sub$(touch PWNED_sub).txt',
  'tick`touch PWNED_tick`.txt',
  "quote'touch PWNED_quote'.txt",
  'dir with space/nested;touch PWNED_nested/file.txt',
  'newline\ntouch PWNED_newline',
  '-dash-first.txt',
];

/** The `bash -c` script from an exec request URL (`cmd=bash&cmd=-c&cmd=<script>`). */
function scriptOf(url: string): string | undefined {
  const cmd = new URL(url).searchParams.getAll('cmd');
  return cmd[0] === 'bash' && cmd[1] === '-c' ? cmd[2] : undefined;
}

/** A frames=length exec response: exit code 0, no output. */
function framedExit(): Response {
  return new Response(new Uint8Array([0x03, 0, 0, 0, 1, 0]), { status: 200, headers: { 'Sprites-Exec-Frames': 'length' } });
}

describe('S2 file paths are never shell-parsed', () => {
  const fetchMock = vi.fn();
  const scripts: string[] = [];
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sprites-s2-paths-'));
    scripts.length = 0;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/sprites')) {
        return new Response(JSON.stringify({ id: 's2', name: 's2', status: 'warm', backend: 'sprites_2' }), { status: 201 });
      }
      const script = scriptOf(url);
      if (script) scripts.push(script);
      // Writes use unframed binary exec: one exit frame (0x03, code 0).
      return url.includes('frames=length') ? framedExit() : new Response(new Uint8Array([0x03, 0]), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  // Only an injected `touch` creates a file whose own name starts with PWNED;
  // the intended files merely contain the word.
  const pwned = () => readdirSync(dir, { recursive: true }).map(String).filter(f => basename(f).startsWith('PWNED'));

  it.each(HOSTILE_PATHS)('writeFile targets exactly %j', async (path) => {
    const sandbox = await sprites({ apiKey: 'test' }).sandbox.create({ name: 's2' });
    await sandbox.filesystem.writeFile(path, 'payload');

    expect(scripts).toHaveLength(1);
    const run = spawnSync('bash', ['-c', scripts[0]], { cwd: dir, input: 'payload' });
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, path), 'utf8')).toBe('payload');
    expect(pwned()).toEqual([]);
  });

  it.each(HOSTILE_PATHS)('readFile reads exactly %j', async (path) => {
    const sandbox = await sprites({ apiKey: 'test' }).sandbox.create({ name: 's2' });
    await sandbox.filesystem.readFile(path);

    expect(scripts).toHaveLength(1);
    const target = join(dir, path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, 'contents');
    const run = spawnSync('bash', ['-c', scripts[0]], { cwd: dir });
    expect(run.status).toBe(0);
    expect(run.stdout.toString()).toBe('contents');
    expect(pwned()).toEqual([]);
  });

  it('readFile still reports a missing file as ENOENT', async () => {
    const sandbox = await sprites({ apiKey: 'test' }).sandbox.create({ name: 's2' });
    await sandbox.filesystem.readFile('missing;touch PWNED_missing');

    const run = spawnSync('bash', ['-c', scripts[0]], { cwd: dir });
    expect(run.status).toBe(2);
    expect(run.stderr.toString()).toContain('ENOENT');
    expect(existsSync(join(dir, 'PWNED_missing'))).toBe(false);
  });
});
