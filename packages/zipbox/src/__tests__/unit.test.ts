import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => {
  class ZipboxError extends Error {
    constructor(public code: string, message = code) {
      super(message);
    }
  }
  const box = {
    id: 'sbx_1',
    status: 'running',
    execStream: vi.fn(),
    execBackground: vi.fn(),
    refresh: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    setDeadline: vi.fn(),
    preview: { create: vi.fn() },
    files: { readText: vi.fn(), write: vi.fn(), mkdir: vi.fn(), list: vi.fn(), stat: vi.fn(), delete: vi.fn() },
  };
  const sandboxes = { create: vi.fn(), get: vi.fn(), list: vi.fn(), delete: vi.fn() };
  const account = { whoami: vi.fn(async () => ({ userId: 'user-1' })) };
  class Zipbox {
    sandboxes = sandboxes;
    account = account;
    sandbox = (id: string) => ({ ...box, id });
  }
  return { ZipboxError, Zipbox, box, sandboxes, account };
});

vi.mock('@zipbox/sdk', () => ({ Zipbox: sdk.Zipbox, ZipboxError: sdk.ZipboxError }));

import { infoStatus, zipbox } from '../index';

const provider = zipbox({ apiKey: 'zb_test' });
const { box, sandboxes, ZipboxError } = sdk;

async function* events(...list: object[]) {
  for (const event of list) yield event;
}

beforeEach(() => {
  vi.clearAllMocks();
  sandboxes.create.mockResolvedValue(box);
  sandboxes.list.mockResolvedValue([]);
  sandboxes.delete.mockResolvedValue(undefined);
});

describe('config', () => {
  it('requires an API key', async () => {
    const saved = process.env.ZIPBOX_API_KEY;
    delete process.env.ZIPBOX_API_KEY;
    await expect(zipbox({}).instances.create()).rejects.toThrow(/ZIPBOX_API_KEY/);
    if (saved !== undefined) process.env.ZIPBOX_API_KEY = saved;
  });
});

describe('create', () => {
  it('reuses the lowest pool name with no live box', async () => {
    sandboxes.list.mockResolvedValue([{ id: 'a', name: 'other', status: 'running' }]);
    await provider.instances.create();
    const name = sandboxes.create.mock.calls[0][0].name;
    expect(name).toMatch(/^csdk-[0-9a-f]{6}-0$/);

    const prefix = name.slice(0, -2);
    sandboxes.list.mockResolvedValue([
      { id: 'a', name: `${prefix}-0`, status: 'running' },
      { id: 'b', name: `${prefix}-1`, status: 'destroyed' },
    ]);
    await provider.instances.create();
    expect(sandboxes.create.mock.calls[1][0].name).toBe(`${prefix}-1`);
  });

  it('treats a name whose box is still deleting as taken, and picks it again once destroyed', async () => {
    const prefix = (await provider.instances.create(), sandboxes.create.mock.calls[0][0].name.slice(0, -2));
    sandboxes.list.mockResolvedValue([{ id: 'a', name: `${prefix}-0`, status: 'deleting' }]);
    await provider.instances.create();
    expect(sandboxes.create.mock.calls[1][0].name).toBe(`${prefix}-1`);
    sandboxes.list.mockResolvedValue([{ id: 'a', name: `${prefix}-0`, status: 'destroyed' }]);
    await provider.instances.create();
    expect(sandboxes.create.mock.calls[2][0].name).toBe(`${prefix}-0`);
  });

  it("retries past a name this account's other client took, without skipping it for good", async () => {
    let first = '';
    sandboxes.create.mockImplementationOnce(async ({ name }: { name: string }) => {
      first = name;
      throw new ZipboxError('name_taken');
    });
    sandboxes.list.mockResolvedValueOnce([]).mockImplementationOnce(async () => [{ id: 'a', name: first, status: 'running' }]);
    await provider.instances.create();
    expect(sandboxes.create.mock.calls[1][0].name).not.toBe(first);
    // Once that box is gone, the name is picked again.
    await provider.instances.create();
    expect(sandboxes.create.mock.calls[2][0].name).toBe(first);
  });

  it('skips for good a name another account holds', async () => {
    sandboxes.create.mockRejectedValueOnce(new ZipboxError('name_taken')).mockResolvedValue(box);
    await provider.instances.create();
    const held = sandboxes.create.mock.calls[0][0].name;
    expect(sandboxes.create.mock.calls[1][0].name).not.toBe(held);
    await provider.instances.create();
    expect(sandboxes.create.mock.calls[2][0].name).not.toBe(held);
  });

  it('uses the given name and maps timeout to a delete deadline', async () => {
    await provider.instances.create({ name: 'job-1', timeout: 1500 });
    expect(sandboxes.create).toHaveBeenCalledWith({ name: 'job-1', ttlSeconds: 60 });
    expect(sandboxes.list).not.toHaveBeenCalled();
  });

  it('maps a size class to a tier', async () => {
    await provider.instances.create({ name: 'big', sizeClass: 'lg' });
    expect(sandboxes.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'big', tier: 'm' }));
  });

  it('refuses a size class Zipbox has no tier for', async () => {
    await expect(provider.instances.create({ sizeClass: 'xl' })).rejects.toThrow(/no xl tier/);
  });

  it('writes create envs where every login shell reads them', async () => {
    await provider.instances.create({ name: 'env', envs: { TOKEN: "it's" } });
    expect(box.files.write).toHaveBeenCalledWith('/etc/profile.d/computesdk-env.sh', "export TOKEN='it'\\''s'\n");
  });

  it('refuses an invalid env name before creating a box', async () => {
    await expect(provider.instances.create({ name: 'env', envs: { 'BAD-NAME': 'x' } })).rejects.toThrow(/BAD-NAME/);
    expect(sandboxes.create).not.toHaveBeenCalled();
  });

  it('deletes the box when writing its envs fails', async () => {
    box.files.write.mockRejectedValueOnce(new ZipboxError('unavailable'));
    await expect(provider.instances.create({ name: 'env', envs: { A: '1' } })).rejects.toThrow('unavailable');
    expect(sandboxes.delete).toHaveBeenCalledWith(box.id);
  });

  it('refuses snapshots and templates', async () => {
    await expect(provider.instances.create({ snapshotId: 's' })).rejects.toThrow(/no snapshots/);
  });
});

describe('commands', () => {
  it('streams output and returns the exit code', async () => {
    box.execStream.mockReturnValue(
      events(
        { type: 'start', id: 'c1' },
        { type: 'stdout', data: 'a' },
        { type: 'stderr', data: 'e' },
        { type: 'stdout', data: 'b' },
        { type: 'exit', exitCode: 3, signal: null, timedOut: false },
      ),
    );
    const instance = (await provider.instances.create({ name: 'x' })) as any;
    const out: string[] = [];
    const result = await instance.runCommand('cmd', { cwd: '/tmp', env: { A: '1' }, timeout: 5000, onStdout: (d: string) => out.push(d) });
    expect(box.execStream).toHaveBeenCalledWith('cmd', { cwd: '/tmp', env: { A: '1' }, timeoutMs: 5000 });
    expect(result).toMatchObject({ stdout: 'ab', stderr: 'e', exitCode: 3 });
    expect(out).toEqual(['a', 'b']);
  });

  it('reports a signal as 128 + its number', async () => {
    box.execStream.mockReturnValue(events({ type: 'exit', exitCode: null, signal: 'KILL', timedOut: true }));
    const instance = (await provider.instances.create({ name: 'x' })) as any;
    expect((await instance.runCommand('sleep 60')).exitCode).toBe(137);
  });

  it('starts background commands without waiting', async () => {
    const instance = (await provider.instances.create({ name: 'x' })) as any;
    const result = await instance.runCommand('sleep 1', { background: true });
    expect(box.execBackground).toHaveBeenCalledWith('sleep 1', { cwd: undefined, env: undefined, timeoutMs: undefined });
    expect(result.exitCode).toBe(0);
  });
});

describe('lookup', () => {
  it('returns null for a missing or deleted box', async () => {
    sandboxes.get.mockRejectedValueOnce(new ZipboxError('not_found'));
    expect(await provider.instances.getById('nope')).toBeNull();
    sandboxes.get.mockResolvedValueOnce({ ...box, status: 'deleting' });
    expect(await provider.instances.getById('sbx_1')).toBeNull();
  });

  it('lists live boxes only', async () => {
    sandboxes.list.mockResolvedValue([
      { id: 'a', status: 'running' },
      { id: 'b', status: 'paused' },
      { id: 'c', status: 'deleting' },
    ]);
    expect((await provider.instances.list()).map((i: any) => i.instanceId)).toEqual(['a', 'b']);
  });

  it('maps status and phase', () => {
    expect(infoStatus('running')).toBe('running');
    expect(infoStatus('paused')).toBe('stopped');
    expect(infoStatus('provisioning', 'start_failed')).toBe('error');
  });
});

describe('urls and files', () => {
  it('turns a preview into a websocket URL', async () => {
    box.preview.create.mockResolvedValue({ url: 'https://p8000--demo.zbox.sh', label: 'p8000' });
    const instance = (await provider.instances.create({ name: 'x' })) as any;
    expect(await instance.getUrl({ port: 8000, protocol: 'wss' })).toBe('wss://p8000--demo.zbox.sh');
    await expect(instance.getUrl({ port: 8000, public: false })).rejects.toThrow(/no per-URL token/);
  });

  it('answers exists from stat', async () => {
    box.files.stat.mockResolvedValueOnce({ name: 'a' }).mockRejectedValueOnce(new ZipboxError('not_found'));
    const instance = (await provider.instances.create({ name: 'x' })) as any;
    expect(await instance.filesystem.exists('/a')).toBe(true);
    expect(await instance.filesystem.exists('/b')).toBe(false);
  });
});
