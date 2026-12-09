import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

const MAX_ARG_STRLEN = 128 * 1024;

interface RecordedExec {
  command: string;
  args: string[];
}

function mockBoxLiteApi(onExec: (exec: RecordedExec, callIndex: number) => { exit_code: number; stdout?: string; stderr?: string }) {
  const execs: RecordedExec[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-09T00:00:00Z' }),
        { status: 200 },
      );
    }
    if (url.endsWith('/v1/boxes/box-1/exec') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as RecordedExec;
      const idx = execs.length;
      execs.push(body);
      const reply = onExec(body, idx);
      return new Response(
        JSON.stringify({ exit_code: reply.exit_code, stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { execs, fetchMock };
}

function runLocalSh(exec: RecordedExec): { exit_code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(exec.command, exec.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { exit_code: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      exit_code: typeof err?.status === 'number' ? err.status : 1,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? ''),
    };
  }
}

describe('boxlite filesystem.writeFile', () => {
  const tmpDirs: string[] = [];

  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxlite-write-test-'));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes >192 KiB via chunks below 128 KiB MAX_ARG_STRLEN and atomically renames a sibling temp file', async () => {
    const dir = makeTmpDir();
    const target = path.join(dir, 'big.txt');
    const { execs } = mockBoxLiteApi((exec) => runLocalSh(exec));
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    const payload = 'a'.repeat(256 * 1024 + 137);
    await sandbox.filesystem.writeFile(target, payload);

    // 1 create + 5 chunks (ceil(262281 / 65536)) + 1 commit
    expect(execs).toHaveLength(7);

    for (const exec of execs) {
      expect(exec.command).toBe('sh');
      expect(exec.args[0]).toBe('-c');
      expect(Buffer.byteLength(exec.args[1], 'utf8')).toBeLessThan(MAX_ARG_STRLEN);
    }

    expect(fs.readFileSync(target, 'utf8')).toBe(payload);
    expect(fs.readdirSync(dir)).toEqual(['big.txt']);
  });

  it('preserves the destination and removes the temp file when a chunk write fails', async () => {
    const dir = makeTmpDir();
    const target = path.join(dir, 'existing.txt');
    fs.writeFileSync(target, 'original contents');

    const { execs } = mockBoxLiteApi((exec, idx) => {
      // idx 0 = create tmp, idx 1 = chunk 1, idx 2 = chunk 2 (fail), idx 3 = rm -f tmp
      if (idx === 2) return { exit_code: 1, stderr: 'disk full' };
      return runLocalSh(exec);
    });
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    const payload = 'b'.repeat(100 * 1024);
    await expect(sandbox.filesystem.writeFile(target, payload)).rejects.toThrow(
      `Failed to write ${target}: disk full`,
    );

    expect(execs).toHaveLength(4);
    expect(fs.readFileSync(target, 'utf8')).toBe('original contents');
    expect(fs.readdirSync(dir)).toEqual(['existing.txt']);
  });

  it('preserves execute permissions when overwriting an executable script', async () => {
    const dir = makeTmpDir();
    const script = path.join(dir, 'run.sh');
    fs.writeFileSync(script, '#!/bin/sh\necho old\n', { mode: 0o755 });
    fs.chmodSync(script, 0o755);

    mockBoxLiteApi((exec) => runLocalSh(exec));
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile(script, '#!/bin/sh\necho new\n');

    expect(fs.readFileSync(script, 'utf8')).toBe('#!/bin/sh\necho new\n');
    expect(fs.statSync(script).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(dir)).toEqual(['run.sh']);
  });

  it('writes atomically through symbolic links without replacing the link or stripping target permissions', async () => {
    const dir = makeTmpDir();
    const targetDir = path.join(dir, 'targets');
    fs.mkdirSync(targetDir);
    const realFile = path.join(targetDir, 'target.sh');
    const linkFile = path.join(dir, 'link.sh');
    fs.writeFileSync(realFile, 'before', { mode: 0o755 });
    fs.chmodSync(realFile, 0o755);
    fs.symlinkSync(realFile, linkFile);

    const { execs } = mockBoxLiteApi((exec) => {
      // Simulate async-fallback deployments where exec stdout is not captured.
      const res = runLocalSh(exec);
      return { exit_code: res.exit_code, stdout: '', stderr: res.stderr };
    });
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile(linkFile, 'after');

    expect(fs.lstatSync(linkFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realFile, 'utf8')).toBe('after');
    expect(fs.statSync(realFile).mode & 0o777).toBe(0o755);
    expect(execs[execs.length - 1].args[1]).toContain('mv -f "$tmp" "$dest"');
    expect(fs.readdirSync(targetDir)).toEqual(['target.sh']);
    expect(fs.readdirSync(dir).sort()).toEqual(['link.sh', 'targets']);
  });

  it('preserves a symlink target if a write through the symlink fails mid-upload', async () => {
    const dir = makeTmpDir();
    const realFile = path.join(dir, 'target.txt');
    const linkFile = path.join(dir, 'link.txt');
    fs.writeFileSync(realFile, 'keep me');
    fs.symlinkSync(realFile, linkFile);

    mockBoxLiteApi((exec, idx) => {
      if (idx === 2) return { exit_code: 1, stderr: 'No space left on device' };
      return runLocalSh(exec);
    });
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    await expect(sandbox.filesystem.writeFile(linkFile, 'x'.repeat(100 * 1024))).rejects.toThrow(
      'No space left on device',
    );

    expect(fs.lstatSync(linkFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realFile, 'utf8')).toBe('keep me');
    expect(fs.readdirSync(dir).sort()).toEqual(['link.txt', 'target.txt']);
  });

  it('rejects writing to an existing directory without leaving temp files behind', async () => {
    const dir = makeTmpDir();
    const subdir = path.join(dir, 'subdir');
    fs.mkdirSync(subdir);

    mockBoxLiteApi((exec) => runLocalSh(exec));
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    await expect(sandbox.filesystem.writeFile(subdir, 'nope')).rejects.toThrow('Is a directory');
    expect(fs.readdirSync(subdir)).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['subdir']);
  });

  it('writes empty content atomically via a sibling temp file', async () => {
    const dir = makeTmpDir();
    const target = path.join(dir, 'empty.txt');
    fs.writeFileSync(target, 'not empty');

    mockBoxLiteApi((exec) => runLocalSh(exec));
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile(target, '');

    expect(fs.readFileSync(target, 'utf8')).toBe('');
    expect(fs.readdirSync(dir)).toEqual(['empty.txt']);
  });
});
