import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm } from '../index.js';

const run = (command: string[], cwd?: string) =>
  execFileSync(command[0], command.slice(1), { cwd, stdio: 'pipe' });

describe('rm.auto', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cmd-rm-auto-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('single-quotes the path instead of double-quoting it', () => {
    const [bin, flag, script] = rm.auto('/app/$HOME/`x`');
    expect([bin, flag]).toEqual(['sh', '-c']);
    expect(script).toContain("'/app/$HOME/`x`'");
    expect(script).not.toContain('"');
  });

  it('removes a regular file', () => {
    const file = join(dir, 'file.txt');
    writeFileSync(file, 'x');
    run(rm.auto(file));
    expect(existsSync(file)).toBe(false);
  });

  it('removes a non-empty directory', () => {
    const sub = join(dir, 'sub');
    mkdirSync(join(sub, 'nested'), { recursive: true });
    writeFileSync(join(sub, 'nested', 'f'), 'x');
    run(rm.auto(sub));
    expect(existsSync(sub)).toBe(false);
  });

  it('succeeds on a nonexistent path', () => {
    expect(() => run(rm.auto(join(dir, 'missing')))).not.toThrow();
  });

  it('does not execute command substitution in the path', () => {
    const marker = join(dir, 'marker');
    run(rm.auto(`${dir}/x$(touch ${marker})`));
    expect(existsSync(marker)).toBe(false);
  });

  it('does not execute backtick substitution in the path', () => {
    const marker = join(dir, 'marker');
    run(rm.auto(`${dir}/x\`touch ${marker}\``));
    expect(existsSync(marker)).toBe(false);
  });

  it('removes a file whose name contains $HOME, spaces and double quotes', () => {
    const file = join(dir, 'a$HOME "q"');
    writeFileSync(file, 'x');
    run(rm.auto(file));
    expect(existsSync(file)).toBe(false);
  });

  it('removes a directory whose name contains $HOME, spaces, quotes and backslashes', () => {
    const sub = join(dir, 'a$HOME "q" \\z');
    mkdirSync(sub);
    writeFileSync(join(sub, 'f'), 'x');
    run(rm.auto(sub));
    expect(existsSync(sub)).toBe(false);
  });

  it('removes a path with a single quote', () => {
    const file = join(dir, "it's");
    writeFileSync(file, 'x');
    run(rm.auto(file));
    expect(existsSync(file)).toBe(false);
  });

  it('removes a path that starts with a dash instead of parsing it as an option', () => {
    writeFileSync(join(dir, '-rf'), 'x');
    writeFileSync(join(dir, 'keep'), 'x');
    run(rm.auto('-rf'), dir);
    expect(readdirSync(dir)).toEqual(['keep']);
  });
});
