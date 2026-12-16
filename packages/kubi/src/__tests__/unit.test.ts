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

    it('declares a 30-day max', () => {
      expect(kubi({ apiKey: 'test' }).instances.lifetime).toEqual({ defaultMs: 300_000, maxMs: 2_592_000_000, extendable: true });
    });

    it('extends to now + ms, not the old deadline + ms, never earlier, and within 30 days', async () => {
      const now = Date.now();
      const { patches, spy } = fake(new Date(now + 600_000).toISOString());
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        await sandbox.extendLifetime!(3_600_000);
        const first = Date.parse(patches[0].ends_at) - now;
        expect(first).toBeGreaterThanOrEqual(3_600_000);
        expect(first).toBeLessThan(3_600_000 + 5_000);
        // A deadline already later than now + ms is left where it is.
        await sandbox.extendLifetime!(60_000);
        expect(patches).toHaveLength(1);
        await expect(sandbox.extendLifetime!(90 * 86_400_000)).rejects.toMatchObject({ code: 'exceeds' });
        await sandbox.extendLifetime!(30 * 86_400_000);
        expect(Date.parse(patches[1].ends_at) - now).toBeLessThan(2_592_000_000 + 5_000);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('command timeouts', () => {
    const screen = { id: 'scr_1', name: 's', kind: 'disposable', state: 'running', labels: {}, ends_at: null, created_at: '2026-01-01T00:00:00Z' };
    function fake(execReply: Record<string, unknown>) {
      const execs: Array<Record<string, any>> = [];
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        let body: unknown = screen;
        if (init?.method === 'POST' && String(url).endsWith('/exec')) {
          execs.push(JSON.parse(String(init.body)));
          body = { id: 'ex_1', stdout: '', stderr: '', stdout_bytes: 0, stderr_bytes: 0, exit_code: null, status: 'exited', ...execReply };
        }
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      return { execs, spy };
    }

    it('sends no limit without a timeout and the timeout in seconds with one', async () => {
      const { execs, spy } = fake({ exit_code: 0 });
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        await sandbox.runCommand('true');
        await sandbox.runCommand('true', { timeout: 86_400_000 });
        expect(execs.map((e) => e.timeout_s)).toEqual([0, 86_400]);
      } finally {
        spy.mockRestore();
      }
    });

    it('reports a command Kubi ended at its timeout as 124, whatever its exit code', async () => {
      const { spy } = fake({ exit_code: 143, status: 'timed_out' });
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        expect((await sandbox.runCommand('sleep 9', { timeout: 1_000 })).exitCode).toBe(124);
      } finally {
        spy.mockRestore();
      }
    });

    it('runs a timeout past 24 h as a shell job, never a capped exec', async () => {
      // Not a shell-tier reply, so the job start fails; only the route matters here.
      const { execs, spy } = fake({ exit_code: 0 });
      try {
        const sandbox = (await kubi({ apiKey: 'test' }).instances.getById('scr_1'))!;
        await expect(sandbox.runCommand('long-job', { timeout: 48 * 3_600_000 })).rejects.toThrow();
        expect(execs.length).toBeGreaterThan(0);
        expect(execs.every((e) => !String(e.command).includes('long-job') && e.timeout_s <= 86_400)).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('runs a call without envs inline', () => {
    expect(execCommand('true')).toEqual({ command: `[ -f ${ENV_FILE} ] && . ${ENV_FILE}; true`, toFile: false });
  });
});
