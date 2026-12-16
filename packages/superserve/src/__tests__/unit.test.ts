import { describe, it, expect, vi, beforeEach } from 'vitest';

const files = new Map<string, string>();
const dirs = new Set<string>();
const runCalls: string[] = [];
const createCalls: Array<Record<string, unknown>> = [];
const publishedPorts: number[] = [];
const templateCreateCalls: Array<Record<string, unknown>> = [];
let pwdFails = false;
/** What `GET /sandboxes/{id}` reports per id; absent means 404. */
const sandboxStatus = new Map<string, string>();
let connectCalls = 0;

const fakeSnapshot = {
  id: 'snap-1',
  sandboxId: 'sb-test',
  status: 'ready',
  sizeBytes: 1024,
  createdAt: new Date(0),
};

class FakeSandbox {
  id = 'sb-test';
  publishPreviewPort = async (port: number) => {
    publishedPorts.push(port);
  };
  getPreviewUrl = (port: number) => `https://${port}-sb-test.sandbox.example.com`;
  snapshot = async (options: { name?: string }) => ({ ...fakeSnapshot, name: options.name });
  files = {
    readText: async (path: string) => {
      const v = files.get(path);
      if (v === undefined) throw new Error(`not found: ${path}`);
      return v;
    },
    write: async (path: string, content: string) => {
      files.set(path, content);
    },
  };
  commands = {
    run: async (command: string, options?: { onStdout?: (data: string) => void }) => {
      runCalls.push(command);
      options?.onStdout?.('streamed');
      if (command === 'pwd') {
        return pwdFails
          ? { stdout: '', stderr: 'boom', exitCode: 1 }
          : { stdout: '/root\n', stderr: '', exitCode: 0 };
      }
      if (command.startsWith('mkdir -p "')) {
        dirs.add(command.slice('mkdir -p "'.length, -1));
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (command.startsWith('test -e "')) {
        const p = command.slice('test -e "'.length, -1);
        return { stdout: '', stderr: '', exitCode: files.has(p) || dirs.has(p) ? 0 : 1 };
      }
      if (command.startsWith('rm -rf "')) {
        const p = command.slice('rm -rf "'.length, -1);
        files.delete(p);
        dirs.delete(p);
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
}

vi.mock('@superserve/sdk', async (importOriginal) => {
  const original = await importOriginal<typeof import('@superserve/sdk')>();
  return {
  ...original,
  AuthenticationError: class extends Error {},
  Sandbox: class {
    id: string;
    status?: string;
    accessToken: string;
    // The SDK's internal constructor, which the adapter uses for lookups that must not activate.
    constructor(info: { id: string; status?: string }, accessToken: string) {
      this.id = info.id;
      this.status = info.status;
      this.accessToken = accessToken;
    }
    async getInfo() {
      const status = sandboxStatus.get(this.id);
      if (status === undefined) throw new original.NotFoundError('sandbox not found');
      return { id: this.id, status };
    }
    static create = async (options: Record<string, unknown>) => {
      createCalls.push(options);
      return new FakeSandbox();
    };
    static connect = async () => {
      connectCalls += 1;
      return new FakeSandbox();
    };
    static list = async () => [];
    static killById = async () => {};
  },
  Snapshot: class {
    static list = async () => [fakeSnapshot];
    static deleteById = async () => {};
  },
  Template: class {
    static create = async (options: Record<string, unknown>) => {
      templateCreateCalls.push(options);
      return {
        waitUntilReady: async () => ({
          id: 'tpl-1', name: options.name, status: 'ready', vcpu: options.vcpu,
          memoryMib: options.memoryMib, diskMib: options.diskMib, createdAt: new Date(0),
        }),
      };
    };
    static list = async () => [];
    static deleteById = async () => {};
  },
  };
});

import { superserve } from '../index';

describe('superserve relative filesystem paths', () => {
  beforeEach(() => {
    files.clear();
    dirs.clear();
    runCalls.length = 0;
    pwdFails = false;
  });

  it('resolves relative paths against the exec cwd', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile('bench/file.txt', 'x');
    expect(files.get('/root/bench/file.txt')).toBe('x');

    // `.` and duplicate slashes normalize; `..` is preserved for the sandbox
    // filesystem to resolve physically (a preceding component may be a symlink).
    expect(await sandbox.filesystem.readFile('./bench/file.txt')).toBe('x');
    expect(await sandbox.filesystem.exists('bench//file.txt')).toBe(true);
    await sandbox.filesystem.writeFile('a/../b.txt', 'y');
    expect(files.get('/root/a/../b.txt')).toBe('y');

    await sandbox.filesystem.mkdir('bench/dir');
    expect(dirs.has('/root/bench/dir')).toBe(true);
    await sandbox.filesystem.remove('bench/dir');
    expect(dirs.has('/root/bench/dir')).toBe(false);

    // The workdir is probed once (`pwd`) and cached across operations.
    expect(runCalls.filter((c) => c === 'pwd')).toHaveLength(1);
  });

  it('does not cache a failed workdir probe', async () => {
    pwdFails = true;
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();

    // Failed probe falls back to '/' for this op only — it is not cached.
    await sandbox.filesystem.writeFile('x.txt', 'x');
    expect(files.get('/x.txt')).toBe('x');

    pwdFails = false;
    await sandbox.filesystem.writeFile('y.txt', 'y');
    expect(files.get('/root/y.txt')).toBe('y');
    expect(runCalls.filter((c) => c === 'pwd')).toHaveLength(2);
  });

  it('rejects ambiguous paths in remove', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();

    for (const p of ['', '.', './', './.']) {
      await expect(sandbox.filesystem.remove(p)).rejects.toThrow();
    }
    expect(runCalls.filter((c) => c.startsWith('rm -rf'))).toHaveLength(0);
  });

  it('passes absolute paths through without probing', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile('/abs/file.txt', 'x');
    expect(files.get('/abs/file.txt')).toBe('x');
    expect(runCalls.filter((c) => c === 'pwd')).toHaveLength(0);
  });
});

describe('superserve previews, streaming and snapshots', () => {
  beforeEach(() => {
    runCalls.length = 0;
    createCalls.length = 0;
    publishedPorts.length = 0;
  });

  it('publishes the port before returning its preview URL', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();

    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://3000-sb-test.sandbox.example.com');
    expect(await sandbox.getUrl({ port: 8080, protocol: 'wss' })).toBe('wss://8080-sb-test.sandbox.example.com');
    expect(publishedPorts).toEqual([3000, 8080]);
  });

  it('streams output through the SDK instead of the daemon bridge', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();
    const chunks: string[] = [];

    await sandbox.runCommand('echo hi', { timeout: 60_000, onStdout: (data) => chunks.push(data) });

    expect(chunks).toEqual(['streamed']);
    // The command reaches the sandbox as-is, not wrapped in a daemon bootstrap.
    expect(runCalls).toEqual(['echo hi']);
  });

  it('creates sandboxes from snapshots and lists snapshots per sandbox', async () => {
    const provider = superserve({ apiKey: 'test' });

    await provider.sandbox.create({ snapshotId: 'snap-1' });
    expect(createCalls[0]).toMatchObject({ fromSnapshot: 'snap-1' });

    expect(await provider.snapshot!.create('sb-test', { name: 'before-upgrade' })).toMatchObject({
      id: 'snap-1',
      provider: 'superserve',
      metadata: { name: 'before-upgrade', sandboxId: 'sb-test' },
    });

    // An unscoped list must not throw: compute.snapshot.list() calls every
    // provider without options.
    expect(await provider.snapshot!.list()).toEqual([]);
    expect(await provider.snapshot!.list({ sandboxId: 'sb-test' })).toHaveLength(1);
  });

  it('builds sized templates and waits until they are ready', async () => {
    const provider = superserve({ apiKey: 'test' });

    await expect(provider.template!.create({ name: 'no-image' })).rejects.toThrow(/from/);

    const template = await provider.template!.create({
      name: 'node22-2cpu', from: 'node:22', vcpu: 2, memoryMib: 2048, diskMib: 4096,
    } as never);
    expect(templateCreateCalls[0]).toMatchObject({ name: 'node22-2cpu', from: 'node:22', vcpu: 2, memoryMib: 2048, diskMib: 4096 });
    expect(template).toMatchObject({ id: 'tpl-1', name: 'node22-2cpu', metadata: { status: 'ready', vcpu: 2, memoryMib: 2048 } });
  });

  it('never maps a timeout to Superserve auto-pause: a timeout deletes, it does not pause', async () => {
    createCalls.length = 0;
    const provider = superserve({ apiKey: 'test', timeout: 60_000 });
    await provider.sandbox.create({ timeout: 30 * 60_000 });
    expect(createCalls[0]).not.toHaveProperty('timeoutSeconds');
    expect(createCalls[0]).not.toHaveProperty('autoDeleteSeconds');
    expect(createCalls[0]).not.toHaveProperty('timeout');

    // Superserve's own pause timers are still the caller's to set explicitly.
    await provider.sandbox.create({ idleTimeoutSeconds: 600 } as never);
    expect(createCalls[1]).toMatchObject({ idleTimeoutSeconds: 600 });
  });

  it('declares an unbounded lifetime with native pause (memory survives)', () => {
    const provider = superserve({ apiKey: 'test' });
    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(provider.sandbox.pause).toEqual({ memory: true });
  });

  it('leaves a long (72h) timeout off the create call and reports no lifetime', async () => {
    createCalls.length = 0;
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create({ timeout: 72 * 3_600_000 });
    expect(createCalls[0]).not.toHaveProperty('timeoutSeconds');
    expect(createCalls[0]).not.toHaveProperty('idleTimeoutSeconds');
    const native = sandbox.getInstance() as unknown as { getInfo: () => Promise<unknown> };
    native.getInfo = async () => ({ id: 'sb-test', status: 'active', createdAt: new Date(0), metadata: {} });
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });

  it('pauses and resumes through the native API', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();
    const native = sandbox.getInstance() as unknown as Record<string, unknown>;
    const calls: string[] = [];
    native.pause = async (opts: unknown) => { calls.push(`pause:${JSON.stringify(opts)}`); };
    native.resume = async () => { calls.push('resume'); };
    await sandbox.pause!();
    await sandbox.resume!();
    expect(calls).toEqual(['pause:{"wait":true}', 'resume']);
  });

  it('returns exit code 124 when a command hits its timeout', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();
    const native = sandbox.getInstance() as unknown as { commands: { run: (...a: unknown[]) => Promise<unknown> } };
    const seen: unknown[] = [];
    native.commands.run = async (_cmd: unknown, opts: unknown) => {
      seen.push((opts as { timeoutMs?: number }).timeoutMs);
      const err = new Error('Request timed out after 5000ms');
      err.name = 'TimeoutError';
      throw err;
    };
    await expect(sandbox.runCommand('sleep 99', { timeout: 50 })).resolves.toMatchObject({ exitCode: 124 });
    expect(seen).toEqual([50]);
  });

  it('never runs an untimed or over-4-minute command as one exec (SDK 30 s default, fetch 300 s)', async () => {
    const provider = superserve({ apiKey: 'test' });
    const sandbox = await provider.sandbox.create();
    const native = sandbox.getInstance() as unknown as { commands: { run: (...a: unknown[]) => Promise<unknown> } };
    const seen: Array<{ cmd: string; timeoutMs?: number }> = [];
    // The shell tier starts a job first; fail it so the test only sees the route taken.
    native.commands.run = async (cmd: unknown, opts: unknown) => {
      seen.push({ cmd: cmd as string, timeoutMs: (opts as { timeoutMs?: number }).timeoutMs });
      throw new Error('shell tier start');
    };
    await expect(sandbox.runCommand('long-job')).rejects.toThrow();
    await expect(sandbox.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow();
    await expect(sandbox.runCommand('long-job', { onStdout: () => {} })).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c.cmd !== 'long-job' && c.timeoutMs !== undefined && c.timeoutMs <= 240_000)).toBe(true);
  });

  it('looks up a paused sandbox without resuming it', async () => {
    connectCalls = 0;
    sandboxStatus.set('sb-paused', 'paused');
    const provider = superserve({ apiKey: 'test' });
    const found = await provider.sandbox.getById('sb-paused');
    expect(connectCalls).toBe(0);
    expect((found!.getInstance() as unknown as { status: string }).status).toBe('paused');
  });

  it('connects a live sandbox and returns null for a deleted or missing one', async () => {
    connectCalls = 0;
    sandboxStatus.set('sb-live', 'active');
    sandboxStatus.set('sb-deleted', 'deleted');
    const provider = superserve({ apiKey: 'test' });
    expect(await provider.sandbox.getById('sb-live')).not.toBeNull();
    expect(connectCalls).toBe(1);
    expect(await provider.sandbox.getById('sb-deleted')).toBeNull();
    expect(await provider.sandbox.getById('sb-missing')).toBeNull();
    expect(connectCalls).toBe(1);
  });
});
