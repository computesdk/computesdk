import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execCommand, kubi, lifetimeSeconds } from '../index';

const ENV_FILE = '/home/user/.config/computesdk/env.sh';

/** Runs an exec the way Kubi does: `command` in a shell given `env`, with a local create-time env file. */
function run(exec: { command: string; env?: Record<string, string> }, envFile: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kubi-'));
  writeFileSync(join(dir, 'env.sh'), envFile);
  return execFileSync('sh', ['-c', exec.command.split(ENV_FILE).join(join(dir, "env.sh"))], {
    env: { PATH: process.env.PATH, ...exec.env },
    encoding: 'utf8',
  });
}

describe('kubi provider', () => {
  it('turns a ComputeSDK timeout into a Kubi end time, within 60 s and 30 days', () => {
    expect(lifetimeSeconds(300_000)).toBe(300);
    expect(lifetimeSeconds(1_500)).toBe(60);
    expect(lifetimeSeconds(90_001)).toBe(91);
    expect(lifetimeSeconds(10 * 2_592_000_000)).toBe(2_592_000);
  });

  it('names itself kubi', () => {
    expect(kubi({ apiKey: 'test' }).name).toBe('kubi');
  });

  it('asks for a key when none is set', async () => {
    const saved = process.env.KUBI_API_KEY;
    delete process.env.KUBI_API_KEY;
    try {
      await expect(kubi({}).instances.create()).rejects.toThrow(/Missing Kubi API key/);
    } finally {
      if (saved !== undefined) process.env.KUBI_API_KEY = saved;
    }
  });

  it('refuses a bad env name before creating a screen', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      await expect(kubi({ apiKey: 'test' }).instances.create({ envs: { 'BAD-NAME': 'x' } })).rejects.toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('runs a call with envs from a file, so no value is an exec parameter', () => {
    const exec = execCommand('echo "$SECRET"', { env: { SECRET: "s3cr'et value" } });
    expect(exec.toFile).toBe(true);
    expect(run(exec, '')).toBe("s3cr'et value\n");
  });

  it('lets a call env win over the same create-time env, Bash-managed names included', () => {
    const exec = execCommand('echo "$A $B $SHLVL"', { env: { A: 'call', SHLVL: '7' } });
    expect(run(exec, "export A='create'\nexport B='create'\n")).toBe('call create 7\n');
  });

  it('runs a call without envs inline', () => {
    expect(execCommand('true')).toEqual({ command: `[ -f ${ENV_FILE} ] && . ${ENV_FILE}; true`, toFile: false });
  });
});
