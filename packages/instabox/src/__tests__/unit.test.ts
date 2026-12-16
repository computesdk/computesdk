import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => {
  class InstaboxError extends Error {
    constructor(public code: string, message = code) {
      super(message);
    }
  }
  class CommandExitError extends Error {
    constructor(public stdout: string, public stderr: string, public exitCode: number) {
      super(`exit ${exitCode}`);
    }
  }
  const sandbox = {
    sandboxId: 'm_abc',
    commands: { exec: vi.fn(), run: vi.fn() },
    files: { read: vi.fn(), write: vi.fn(), list: vi.fn(), exists: vi.fn(), remove: vi.fn() },
    ports: { publish: vi.fn() },
    getInfo: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    createSnapshot: vi.fn(),
  };
  const Sandbox = {
    create: vi.fn(async () => sandbox),
    connect: vi.fn(async () => sandbox),
    list: vi.fn(),
    kill: vi.fn(async () => true),
    listSnapshots: vi.fn(),
    getSnapshot: vi.fn(),
    deleteSnapshot: vi.fn(),
    listTemplates: vi.fn(),
  };
  return { InstaboxError, CommandExitError, Sandbox, sandbox };
});

vi.mock('@insforge/instabox-sdk', () => ({ Sandbox: sdk.Sandbox, InstaboxError: sdk.InstaboxError, CommandExitError: sdk.CommandExitError }));

import { createOptions, infoStatus, instabox, INSTABOX_SIZES } from '../index';

const conn = { apiKey: 'ibk_test' };
const provider = instabox(conn);
const { Sandbox, sandbox } = sdk;

const snap = { id: 'sn_1', name: 'base', sourceMachineId: 'm_abc', template: { id: 'universal' }, rootSizeBytes: 10, createdAt: '2026-12-01T00:00:00Z', status: 'pending' };

beforeEach(() => {
  vi.clearAllMocks();
  Sandbox.create.mockResolvedValue(sandbox);
  Sandbox.connect.mockResolvedValue(sandbox);
});

describe('config', () => {
  it('requires an API key', async () => {
    const saved = process.env.INSTABOX_API_KEY;
    delete process.env.INSTABOX_API_KEY;
    await expect(instabox({}).instances.create()).rejects.toThrow(/INSTABOX_API_KEY/);
    if (saved !== undefined) process.env.INSTABOX_API_KEY = saved;
  });
});

describe('sizes', () => {
  it('maps only exact InstaBox shapes', () => {
    expect(INSTABOX_SIZES.lg).toEqual({ vcpus: 4, memMiB: 8192 });
    expect(INSTABOX_SIZES.xs).toBeUndefined();
    expect(INSTABOX_SIZES.sm).toBeUndefined();
  });

  it('passes the shape to Sandbox.create', async () => {
    await provider.instances.create({ sizeClass: 'xl' });
    expect(Sandbox.create).toHaveBeenCalledWith(expect.objectContaining({ vcpus: 8, memMiB: 16384 }));
  });

  it('rejects sizes InstaBox lacks', async () => {
    await expect(provider.instances.create({ sizeClass: 'xs' })).rejects.toThrow();
    expect(Sandbox.create).not.toHaveBeenCalled();
  });
});

describe('instances', () => {
  it('maps create options and starts from a snapshot or template', async () => {
    expect(createOptions({ name: 'n', metadata: { a: 1 }, envs: { X: '1' }, keepAwake: true })).toEqual({
      name: 'n', metadata: { a: '1' }, envs: { X: '1' }, autoSuspendMs: 0,
    });
    await provider.instances.create({ snapshotId: 'sn_1', templateId: 'universal' });
    expect(Sandbox.create).toHaveBeenCalledWith('sn_1', expect.objectContaining(conn));
  });

  it('returns null for a missing machine without waking others', async () => {
    Sandbox.connect.mockRejectedValueOnce(new sdk.InstaboxError('not_found'));
    expect(await provider.instances.getById('m_gone')).toBeNull();
    await provider.instances.getById('m_abc');
    expect(Sandbox.connect).toHaveBeenLastCalledWith('m_abc', expect.objectContaining({ resume: false }));
  });

  it('maps states', () => {
    expect(infoStatus('running')).toBe('running');
    expect(infoStatus('suspended')).toBe('stopped');
    expect(infoStatus('error')).toBe('error');
  });

  it('lists machines, skipping ones deleted meanwhile and throwing other errors', async () => {
    Sandbox.list.mockResolvedValue([{ sandboxId: 'm_abc', state: 'running' }, { sandboxId: 'm_gone', state: 'running' }]);
    Sandbox.connect.mockResolvedValueOnce(sandbox).mockRejectedValueOnce(new sdk.InstaboxError('not_found'));
    expect((await provider.instances.list()).map((s) => s.instanceId)).toEqual(['m_abc']);
    Sandbox.connect.mockRejectedValueOnce(new sdk.InstaboxError('rate_limited')).mockResolvedValueOnce(sandbox);
    await expect(provider.instances.list()).rejects.toThrow('rate_limited');
  });

  it('destroys through Sandbox.kill', async () => {
    await provider.instances.destroy('m_abc');
    expect(Sandbox.kill).toHaveBeenCalledWith('m_abc', conn);
  });
});

describe('commands', () => {
  it('runs with cwd, env and a timeout of up to 10 minutes as one exec', async () => {
    sandbox.commands.exec.mockResolvedValue({ stdout: 'hi\n', stderr: '', exitCode: 3 });
    const instance = (await provider.instances.create())!;
    const result = await instance.runCommand('echo hi', { cwd: '/tmp', env: { A: 'b' }, timeout: 600_000 });
    expect(result).toMatchObject({ stdout: 'hi\n', exitCode: 3 });
    expect(sandbox.commands.exec).toHaveBeenCalledWith('echo hi', { cwd: '/tmp', envs: { A: 'b' }, timeoutMs: 600_000 });
  });

  it('runs an untimed or over-10-minute command as a shell job, never one capped exec', async () => {
    // Not a shell-tier reply, so the job start fails; only the route matters here.
    sandbox.commands.exec.mockResolvedValue({ stdout: 'hi\n', stderr: '', exitCode: 0 });
    const instance = (await provider.instances.create())!;
    await expect(instance.runCommand('long-job')).rejects.toThrow();
    await expect(instance.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow();
    await expect(instance.runCommand('long-job', { onStdout: () => {} })).rejects.toThrow();
    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(sandbox.commands.exec).toHaveBeenCalledTimes(3);
    for (const [cmd, opts] of sandbox.commands.exec.mock.calls) {
      expect(cmd).not.toContain('long-job');
      expect(opts.timeoutMs).toBeLessThanOrEqual(600_000);
    }
  });

  it('reports a command killed at its timeout as exit code 124, streamed or not', async () => {
    sandbox.commands.exec.mockResolvedValue({ stdout: '', stderr: '', exitCode: -1, timedOut: true });
    const instance = (await provider.instances.create())!;
    expect((await instance.runCommand('sleep 99', { timeout: 1_000 })).exitCode).toBe(124);
    sandbox.commands.run.mockRejectedValue(Object.assign(new sdk.CommandExitError('', '', 137), { timedOut: true }));
    expect((await instance.runCommand('sleep 99', { timeout: 1_000, onStdout: () => {} })).exitCode).toBe(124);
    sandbox.commands.exec.mockRejectedValue(new sdk.InstaboxError('request_timeout', 'timed out after 31000 ms'));
    expect((await instance.runCommand('sleep 99', { timeout: 1_000 })).exitCode).toBe(124);
  });

  it('starts background commands as jobs', async () => {
    sandbox.commands.run.mockResolvedValue({ pid: 1, jobId: 'j' });
    const instance = (await provider.instances.create())!;
    expect((await instance.runCommand('sleep 99', { background: true })).exitCode).toBe(0);
    expect(sandbox.commands.run).toHaveBeenCalledWith('sleep 99', expect.objectContaining({ background: true }));
  });
});

describe('ports', () => {
  it("keeps a port's access unless public is given", async () => {
    sandbox.ports.publish.mockResolvedValue({ url: 'https://3000-m_abc.instabox.app', access: 'public' });
    const instance = (await provider.instances.create())!;
    expect(await instance.getUrl({ port: 3000, protocol: 'wss' })).toBe('wss://3000-m_abc.instabox.app');
    expect(sandbox.ports.publish).toHaveBeenLastCalledWith(3000, {});
    await instance.getUrl({ port: 3000, public: true });
    expect(sandbox.ports.publish).toHaveBeenLastCalledWith(3000, { access: 'public' });
  });

  it('does not make an existing private port public', async () => {
    sandbox.ports.publish.mockResolvedValue({ url: 'https://u', access: 'private' });
    const instance = (await provider.instances.create())!;
    await expect(instance.getUrl({ port: 8080 })).rejects.toThrow(/newToken/);
    expect(sandbox.ports.publish).toHaveBeenCalledWith(8080, {});
  });

  it('returns the token URL of a private port and asks for newToken once it is gone', async () => {
    const instance = (await provider.instances.create())!;
    sandbox.ports.publish.mockResolvedValueOnce({ url: 'https://u', access: 'private', tokenUrl: 'https://u?t=1' });
    expect(await instance.getUrl({ port: 8080, public: false })).toBe('https://u?t=1');
    sandbox.ports.publish.mockResolvedValueOnce({ url: 'https://u', access: 'private' });
    await expect(instance.getUrl({ port: 8080, public: false })).rejects.toThrow(/newToken/);
  });
});

describe('filesystem', () => {
  it('maps list entries', async () => {
    sandbox.files.list.mockResolvedValue([{ name: 'a', path: '/a', type: 'dir' }, { name: 'b', path: '/b', type: 'file' }]);
    const instance = (await provider.instances.create())!;
    expect(await instance.filesystem.readdir('/')).toEqual([{ name: 'a', type: 'directory' }, { name: 'b', type: 'file' }]);
  });
});

describe('snapshots', () => {
  it('creates, lists by source machine and waits for ready', async () => {
    sandbox.createSnapshot.mockResolvedValue(snap);
    const created = await provider.snapshot!.create('m_abc', { name: 'base' });
    expect(created).toMatchObject({ id: 'sn_1', provider: 'instabox', metadata: { status: 'pending' } });

    Sandbox.listSnapshots.mockResolvedValue([snap, { ...snap, id: 'sn_2', sourceMachineId: 'm_other' }]);
    expect((await provider.snapshot!.list({ instanceId: 'm_abc' })).map((s) => s.id)).toEqual(['sn_1']);

    Sandbox.getSnapshot.mockResolvedValueOnce(snap).mockResolvedValueOnce({ ...snap, status: 'ready' });
    await provider.snapshot!.waitUntilReady!('sn_1', { timeoutMs: 10_000 });
    expect(Sandbox.getSnapshot).toHaveBeenCalledTimes(2);

    Sandbox.getSnapshot.mockResolvedValueOnce({ ...snap, status: 'failed' });
    await expect(provider.snapshot!.waitUntilReady!('sn_1')).rejects.toThrow(/failed/);
  });
});

describe('lifetime', () => {
  it('declares no lifetime limit: sandboxes have had no lifetime timeout since SDK 0.6.0', () => {
    expect(provider.instances.lifetime).toEqual({ unbounded: true, extendable: false });
  });
});
