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
  it('turns a ComputeSDK timeout into a Kubi end time, at least 60 s, with no upper clamp', () => {
    expect(lifetimeSeconds(300_000)).toBe(300);
    expect(lifetimeSeconds(1_500)).toBe(60);
    expect(lifetimeSeconds(90_001)).toBe(91);
    expect(lifetimeSeconds(10 * 2_592_000_000)).toBe(25_920_000);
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

  describe('lifetime', () => {
    const screen = (endsAt: string | null) => ({ id: 'scr_1', name: 's', kind: 'disposable', state: 'running', labels: {}, ends_at: endsAt, created_at: '2026-01-01T00:00:00Z' });
    /** A fetch that answers GET with the screen and PATCH with its new ends_at, recording each PATCH body. */
    function fake(endsAt: string | null) {
      const patches: Array<{ ends_at: string }> = [];
      let current = screen(endsAt);
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        if (init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body));
          patches.push(body);
          current = { ...current, ends_at: body.ends_at };
        }
        return new Response(JSON.stringify(current), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      return { patches, spy };
    }

    it('declares no maximum, with a five-minute default', () => {
      expect(kubi({ apiKey: 'test' }).instances.lifetime).toEqual({ defaultMs: 300_000, unbounded: true, extendable: true });
    });

    it('moves the current end time ms later, a far one too, and passes a long extension through', async () => {
      const due = Date.now() + 600_000;
      const { patches, spy } = fake(new Date(due).toISOString());
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        await sandbox.extendLifetime!(3_600_000);
        expect(Date.parse(patches[0].ends_at)).toBe(due + 3_600_000);
        // Shorter than the time left: still added, never shortened.
        await sandbox.extendLifetime!(60_000);
        expect(Date.parse(patches[1].ends_at)).toBe(due + 3_660_000);
        await sandbox.extendLifetime!(90 * 86_400_000);
        expect(Date.parse(patches[2].ends_at)).toBe(due + 3_660_000 + 90 * 86_400_000);
      } finally {
        spy.mockRestore();
      }
    });

    it('counts an end time already passed from now', async () => {
      const { patches, spy } = fake(new Date(Date.now() - 120_000).toISOString());
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        const before = Date.now();
        await sandbox.extendLifetime!(600_000);
        expect(Date.parse(patches[0].ends_at)).toBeGreaterThanOrEqual(before + 600_000);
        expect(Date.parse(patches[0].ends_at)).toBeLessThanOrEqual(Date.now() + 600_000);
      } finally {
        spy.mockRestore();
      }
    });

    it('reports the end time as getExpiresAt, and extend sends getExpiresAt + ms', async () => {
      const due = Date.now() + 600_000;
      const { patches, spy } = fake(new Date(due).toISOString());
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        const before = await sandbox.getExpiresAt!();
        expect(before!.getTime()).toBe(due);
        await sandbox.extendLifetime!(60_000);
        expect(Date.parse(patches[0].ends_at)).toBe(before!.getTime() + 60_000);
        expect((await sandbox.getExpiresAt!())!.getTime()).toBe(due + 60_000);
      } finally {
        spy.mockRestore();
      }
    });

    it('reports null for a screen with no end time', async () => {
      const { spy } = fake(null);
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        expect(await sandbox.getExpiresAt!()).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it('leaves a screen with no end time without one', async () => {
      const { patches, spy } = fake(null);
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        await sandbox.extendLifetime!(3_600_000);
        expect(patches).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('runs a call without envs inline', () => {
    expect(execCommand('true')).toEqual({ command: `[ -f ${ENV_FILE} ] && . ${ENV_FILE}; true`, toFile: false });
  });
});
