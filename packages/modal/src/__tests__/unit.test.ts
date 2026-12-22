import { describe, it, expect, vi, beforeEach } from 'vitest';

const { createSandbox, appFromName, deleteImage, fromRegistry, fromId, volumeFromName } = vi.hoisted(() => ({
  createSandbox: vi.fn(), appFromName: vi.fn(), deleteImage: vi.fn(),
  fromRegistry: vi.fn(), fromId: vi.fn(), volumeFromName: vi.fn(),
}));

const files = new Map<string, string>();
const dirs = new Set<string>();
let openCalls = 0;
let pwdFails = false;
const execCalls: string[][] = [];

class FakeSandbox {
  sandboxId = 'sb-test';
  filesystem = {
    writeText: async (data: string, path: string) => { files.set(path, data); },
    readText: async (path: string) => {
      const v = files.get(path);
      if (v === undefined) throw new Error(`SandboxFilesystemNotFoundError: ${path}`);
      return v;
    },
    makeDirectory: async (path: string, options?: { createParents?: boolean }) => {
      fsCalls.push(['makeDirectory', path, JSON.stringify(options)]);
      dirs.add(path);
    },
    listFiles: async (path: string) => {
      if (!dirs.has(path)) throw new FakeNotFoundError('missing');
      return [
        { name: 'a.txt', path: `${path}/a.txt`, type: 'file', size: 3, mode: 0o644, permissions: '-rw-r--r--', owner: 'root', group: 'root', modifiedTime: 1_700_000_000, symlinkTarget: null },
        { name: 'sub dir', path: `${path}/sub dir`, type: 'directory', size: 0, mode: 0o755, permissions: 'drwxr-xr-x', owner: 'root', group: 'root', modifiedTime: 1_700_000_001, symlinkTarget: null },
      ];
    },
    stat: async (path: string) => {
      if (!files.has(path) && !dirs.has(path)) throw new FakeNotFoundError('missing');
      return {};
    },
    remove: async (path: string, options?: { recursive?: boolean }) => {
      fsCalls.push(['remove', path, JSON.stringify(options)]);
      if (!files.delete(path) && !dirs.delete(path)) throw new FakeNotFoundError('missing');
    },
  };
  async exec(command: string[]) {
    execCalls.push(command);
    if (command[2] === 'pwd' && pwdFails) {
      return {
        stdout: { readText: async () => '' },
        stderr: { readText: async () => 'boom' },
        wait: async () => 1,
      };
    }
    const content = command[2] === 'pwd' ? '/root\n' : (files.get(command[1]) ?? '');
    return {
      stdout: { readText: async () => content },
      stderr: { readText: async () => '' },
      wait: async () => 0,
    };
  }
  async open() {
    openCalls++;
    throw new Error('Sandbox.open is not supported for V2 sandboxes');
  }
}

const fsCalls: string[][] = [];

vi.mock('modal', () => ({
  InvalidError: class extends Error {},
  SandboxFilesystemNotFoundError: class extends Error {},
  TimeoutError: class extends Error {},
  NotFoundError: class extends Error {},
  ModalClient: class {
    apps = { fromName: appFromName.mockImplementation(async () => ({})) };
    volumes = { fromName: volumeFromName };
    images = {
      fromRegistry: fromRegistry.mockImplementation(() => ({ build: async () => ({}) })),
      fromId: fromId.mockImplementation(async () => ({ build: async () => ({}) })),
      delete: deleteImage,
    };
    sandboxes = {
      create: createSandbox.mockImplementation(async () => new FakeSandbox()),
      fromId: async () => new FakeSandbox(),
    };
  },
  Image: class {},
}));

import { SandboxFilesystemNotFoundError as FakeNotFoundError, NotFoundError as FakeModalNotFoundError } from 'modal';

let modal: typeof import('../index').modal;

beforeEach(async () => {
  vi.resetModules();
  ({ modal } = await import('../index'));
});

describe('modal volumes', () => {
  beforeEach(() => { volumeFromName.mockReset(); });

  it('creates v2 volumes and reuses native handles when mounting', async () => {
    const provider = modal();
    const native = { volumeId: 'vo-new' };
    volumeFromName.mockResolvedValue(native);
    const volume = await provider.volume!.create({ name: 'new' });
    await provider.sandbox.create({ volumes: [{ volume, mountPath: '/data' }] });
    expect(volumeFromName).toHaveBeenCalledTimes(1);
    expect(volumeFromName).toHaveBeenCalledWith('new', { createIfMissing: true, version: 2 });
    expect(createSandbox).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ volumes: { '/data': native } }));
  });

  it('requests v2 for a named mount but reopens an existing v1 volume', async () => {
    const { InvalidError } = await import('modal');
    const native = { volumeId: 'vo-old' };
    volumeFromName.mockRejectedValueOnce(new InvalidError("Volume 'old' exists but has version v1, not v2 as requested."))
      .mockResolvedValueOnce(native);
    await modal().sandbox.create({ volumes: [{ volume: 'old', mountPath: '/data' }] });
    expect(volumeFromName.mock.calls).toEqual([['old', { createIfMissing: true, version: 2 }], ['old']]);
    expect(createSandbox).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ volumes: { '/data': native } }));
  });

  it('propagates other validation errors without retrying', async () => {
    const { InvalidError } = await import('modal');
    const error = new InvalidError('Invalid volume name');
    volumeFromName.mockRejectedValueOnce(error);
    await expect(modal().volume!.create({ name: 'invalid' })).rejects.toBe(error);
    expect(volumeFromName).toHaveBeenCalledTimes(1);
  });
});

describe('modal snapshots', () => {
  beforeEach(() => { deleteImage.mockReset(); });

  it('declares whole-rootfs snapshots that keep the source running', () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    expect(provider.snapshot?.capabilities).toEqual({ scope: 'rootfs', memory: false, destroysSource: false });
    expect(provider.sandbox.pause).toBeUndefined();
  });

  it('deletes the snapshot image and treats a missing one as deleted', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    await provider.snapshot!.delete('im-1');
    expect(deleteImage).toHaveBeenCalledWith('im-1');

    deleteImage.mockRejectedValueOnce(new FakeModalNotFoundError('Could not find image with ID im-2'));
    await expect(provider.snapshot!.delete('im-2')).resolves.toBeUndefined();

    deleteImage.mockRejectedValueOnce(new Error('boom'));
    await expect(provider.snapshot!.delete('im-3')).rejects.toThrow(/Failed to delete Modal snapshot: boom/);
  });
});

describe('modal sandbox creation', () => {
  beforeEach(() => {
    createSandbox.mockClear();
    appFromName.mockClear();
    fromRegistry.mockClear();
    fromId.mockClear();
  });

  it('looks up the app on first create, not at construction, and retries a failed lookup', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    expect(appFromName).not.toHaveBeenCalled();

    appFromName.mockRejectedValueOnce(new Error('Profile is missing credentials'));
    await expect(provider.sandbox.create()).rejects.toThrow(/authentication failed/);

    const sandbox = await provider.sandbox.create();
    expect(sandbox.sandboxId).toBe('sb-test');
    expect(appFromName).toHaveBeenCalledTimes(2);
  });

  it('defaults CPU sandboxes to the VM runtime through the standard SDK API', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    expect(sandbox.sandboxId).toBe('sb-test');
    expect(createSandbox).toHaveBeenCalledTimes(1);
    expect(createSandbox).toHaveBeenCalledWith({}, {}, { runtime: 'vm', encryptedPorts: [38989], timeoutMs: 300000 });
  });

  it('boots from a caller-supplied registry image instead of the default', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    await provider.sandbox.create({ image: 'python:3.12-slim' });

    expect(fromRegistry).toHaveBeenCalledWith('python:3.12-slim');
    expect(fromId).not.toHaveBeenCalled();
    // `image` is a provider-level option, not a Modal create parameter.
    expect(createSandbox).toHaveBeenCalledWith({}, {}, { runtime: 'vm', encryptedPorts: [38989], timeoutMs: 300000 });
  });

  it('falls back to the default image for a blank one', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    await provider.sandbox.create({ image: '   ' });

    expect(fromRegistry).toHaveBeenCalledWith('node:22');
  });

  it('keeps registry images apart when templateId is blank', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    await provider.sandbox.create({ image: 'python:3.12', templateId: '' });
    await provider.sandbox.create({ image: 'ruby:3.3', templateId: '' });

    expect(fromRegistry).toHaveBeenCalledWith('python:3.12');
    expect(fromRegistry).toHaveBeenCalledWith('ruby:3.3');
  });

  it('prefers a snapshot image id to a registry image', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    await provider.sandbox.create({ image: 'python:3.12', snapshotId: 'im-1' });

    expect(fromId).toHaveBeenCalledWith('im-1');
    expect(fromRegistry).not.toHaveBeenCalled();
  });

  it('honors an explicit gVisor runtime for CPU sandboxes', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    await provider.sandbox.create({ runtime: 'gvisor' });

    expect(createSandbox).toHaveBeenCalledWith({}, {}, { runtime: 'gvisor', encryptedPorts: [38989], timeoutMs: 300000 });
  });

  it('defaults GPU sandboxes to gVisor and keeps other sandbox options', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's', timeout: 300000 });
    await provider.sandbox.create({
      gpu: 'T4',
      name: 'gpu-sandbox',
      envs: { TEST: 'value' },
      ports: [8080],
      timeout: 600000,
    });

    expect(createSandbox).toHaveBeenCalledTimes(1);
    expect(createSandbox).toHaveBeenCalledWith({}, {}, {
      gpu: 'T4',
      runtime: 'gvisor',
      encryptedPorts: [8080, 38989],
      timeoutMs: 600000,
      env: { TEST: 'value' },
      name: 'gpu-sandbox',
    });
  });
});

describe('modal lifetime', () => {
  beforeEach(() => { createSandbox.mockClear(); });
  const sentTimeout = () => createSandbox.mock.calls.at(-1)![2].timeoutMs;

  it('declares the 24h max and 5 min default, not extendable', () => {
    expect(modal({ tokenId: 't', tokenSecret: 's' }).sandbox.lifetime).toEqual({ maxMs: 86_400_000, defaultMs: 300_000, extendable: false });
  });

  it('sends the default lifetime when no timeout is set, and reports it from getInfo', async () => {
    const sandbox = await modal({ tokenId: 't', tokenSecret: 's' }).sandbox.create();
    expect(sentTimeout()).toBe(300_000);
    expect((await sandbox.getInfo()).timeout).toBe(300_000);
  });

  it('rounds a create timeout up to whole seconds', async () => {
    const sandbox = await modal({ tokenId: 't', tokenSecret: 's' }).sandbox.create({ timeout: 90_500 });
    expect(sentTimeout()).toBe(91_000);
    expect((await sandbox.getInfo()).timeout).toBe(91_000);
  });

  it('uses config.timeout, sent unchanged past the 24h max', async () => {
    await modal({ tokenId: 't', tokenSecret: 's', timeout: 120_000 }).sandbox.create();
    expect(sentTimeout()).toBe(120_000);
    await modal({ tokenId: 't', tokenSecret: 's', timeout: 7 * 86_400_000 }).sandbox.create();
    expect(sentTimeout()).toBe(7 * 86_400_000);
  });

  it('forwards the lifetime when restoring a snapshot', async () => {
    await modal({ tokenId: 't', tokenSecret: 's' }).sandbox.create({ snapshotId: 'im-snap', timeout: 3_600_000 });
    expect(sentTimeout()).toBe(3_600_000);
  });

  it('passes a create timeout above 24h through for Modal to accept or reject', async () => {
    await modal({ tokenId: 't', tokenSecret: 's' }).sandbox.create({ timeout: 86_401_000 });
    expect(sentTimeout()).toBe(86_401_000);
  });
});

describe('modal filesystem read/write', () => {
  beforeEach(() => { files.clear(); dirs.clear(); openCalls = 0; pwdFails = false; execCalls.length = 0; fsCalls.length = 0; });

  it('uses Sandbox.filesystem (V1 and V2 compatible) instead of the deprecated Sandbox.open', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    const content = '  x'.repeat(50_000) + '\n';
    await sandbox.filesystem.writeFile('/tmp/bench/file.txt', content);
    expect(files.get('/tmp/bench/file.txt')).toBe(content);

    // Content round-trips untouched (no trimming).
    expect(await sandbox.filesystem.readFile('/tmp/bench/file.txt')).toBe(content);
    expect(openCalls).toBe(0);
  });

  it('routes mkdir/readdir/exists/remove through Sandbox.filesystem', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.mkdir('/tmp/bench/fs-1');
    expect(fsCalls).toEqual([['makeDirectory', '/tmp/bench/fs-1', '{"createParents":true}']]);

    expect(await sandbox.filesystem.readdir('/tmp/bench/fs-1')).toEqual([
      { name: 'a.txt', type: 'file', size: 3, modified: new Date(1_700_000_000_000) },
      { name: 'sub dir', type: 'directory', size: 0, modified: new Date(1_700_000_001_000) },
    ]);

    expect(await sandbox.filesystem.exists('/tmp/bench/fs-1')).toBe(true);
    expect(await sandbox.filesystem.exists('/nope')).toBe(false);

    await sandbox.filesystem.remove('/tmp/bench/fs-1');
    expect(fsCalls[1]).toEqual(['remove', '/tmp/bench/fs-1', '{"recursive":true}']);
    expect(await sandbox.filesystem.exists('/tmp/bench/fs-1')).toBe(false);

    // Removing a missing path is a no-op, matching `rm -rf`.
    await expect(sandbox.filesystem.remove('/tmp/bench/fs-1')).resolves.toBeUndefined();
    expect(execCalls).toEqual([]);
  });

  it('resolves relative filesystem paths against the exec cwd', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile('bench/file.txt', 'x');
    expect(files.get('/root/bench/file.txt')).toBe('x');

    // `.` and duplicate slashes normalize; `..` is preserved for the sandbox
    // filesystem to resolve physically (a preceding component may be a symlink).
    expect(await sandbox.filesystem.readFile('./bench/file.txt')).toBe('x');
    expect(await sandbox.filesystem.exists('bench//file.txt')).toBe(true);
    await sandbox.filesystem.writeFile('a/../b.txt', 'y');
    expect(files.get('/root/a/../b.txt')).toBe('y');

    // The workdir is probed once (`pwd`) and cached across operations.
    expect(execCalls.filter((c) => c[0] === 'sh' && c[2]?.includes('pwd'))).toHaveLength(1);
  });

  it('does not cache a failed workdir probe', async () => {
    pwdFails = true;
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    // Failed probe falls back to '/' for this op only — it is not cached.
    await sandbox.filesystem.writeFile('x.txt', 'x');
    expect(files.get('/x.txt')).toBe('x');

    pwdFails = false;
    await sandbox.filesystem.writeFile('y.txt', 'y');
    expect(files.get('/root/y.txt')).toBe('y');
    expect(execCalls.filter((c) => c[0] === 'sh' && c[2]?.includes('pwd'))).toHaveLength(2);
  });

  it('rejects ambiguous paths in remove', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    for (const p of ['', '.', './', './.']) {
      await expect(sandbox.filesystem.remove(p)).rejects.toThrow();
    }
    expect(fsCalls.filter((c) => c[0] === 'remove')).toHaveLength(0);
  });

  it('surfaces a descriptive error when a read fails', async () => {
    const provider = modal({ tokenId: 't', tokenSecret: 's' });
    const sandbox = await provider.sandbox.create();

    await expect(sandbox.filesystem.readFile('/missing.txt')).rejects.toThrow(/Failed to read file \/missing\.txt/);
  });
});
