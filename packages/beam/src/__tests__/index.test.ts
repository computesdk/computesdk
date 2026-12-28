/**
 * Beam Provider Tests
 *
 * Uses the shared test suite from @computesdk/test-utils to validate
 * all provider functionality including:
 * - Sandbox lifecycle (create, getById, list, destroy)
 * - Code execution (runCode with Python and Node.js)
 * - Command execution (runCommand)
 * - Filesystem operations (read, write, mkdir, readdir, exists, remove)
 *
 * Integration tests require BEAM_TOKEN and BEAM_WORKSPACE_ID environment variables.
 * Tests are skipped if the token is not available.
 */

import { runProviderTestSuite } from '@computesdk/test-utils';
import { Image, Sandbox, type SandboxInstance } from '@beamcloud/beam-js';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { beam } from '../index';

// Run the shared provider test suite
runProviderTestSuite({
  name: 'beam',
  // Create provider instance with empty config (will use BEAM_TOKEN env var)
  provider: beam({}),
  // Beam supports filesystem operations via shell commands + native listFiles
  supportsFilesystem: true,
  supportsSnapshots: true,
  // Skip integration tests if required environment variables are not set
  skipIntegration: !process.env.BEAM_TOKEN || !process.env.BEAM_WORKSPACE_ID,
});

function mockSandbox() {
  const process = {
    wait: vi.fn().mockResolvedValue(undefined),
    stdout: { read: vi.fn().mockResolvedValue('') },
    stderr: { read: vi.fn().mockResolvedValue('') },
    exitCode: 0,
  };
  const instance = {
    containerId: 'sandbox-123',
    exec: vi.fn().mockResolvedValue(process),
    exposePort: vi.fn().mockResolvedValue('https://sandbox.example'),
    fs: {
      listFiles: vi.fn().mockResolvedValue([]),
      writeText: vi.fn().mockResolvedValue(undefined),
      readText: vi.fn().mockResolvedValue(''),
      statFile: vi.fn().mockRejectedValue(new Error('no such file')),
      readBytes: vi.fn(),
    },
  } as unknown as SandboxInstance;
  vi.spyOn(Sandbox.prototype, 'create').mockResolvedValue(instance);
  return instance;
}

describe('lazy sandbox readiness', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('connects once before concurrent native operations', async () => {
    const instance = mockSandbox();
    let connected = false;
    const connect = vi.spyOn(Sandbox, 'connect').mockImplementation(async () => {
      connected = true;
      return instance;
    });
    vi.mocked(instance.exposePort).mockImplementation(async () => {
      expect(connected).toBe(true);
      return 'https://sandbox.example';
    });
    vi.mocked(instance.fs.listFiles).mockImplementation(async () => {
      expect(connected).toBe(true);
      return [];
    });

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await Promise.all([
      sandbox.getUrl({ port: 3000 }),
      sandbox.filesystem.readdir('/tmp'),
    ]);

    expect(connect).toHaveBeenCalledOnce();
  });

  test('does not reconnect after a successful command', async () => {
    const instance = mockSandbox();
    const connect = vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();

    await sandbox.runCommand('true');
    await sandbox.getUrl({ port: 3000 });
    await sandbox.filesystem.readdir('/tmp');

    expect(connect).not.toHaveBeenCalled();
  });

  test('reads command output after the process finishes', async () => {
    const instance = mockSandbox();
    const process = await instance.exec(['true']);
    let finished = false;
    vi.mocked(process.wait).mockImplementation(async () => {
      finished = true;
      process.exitCode = 0;
      return 0;
    });
    vi.mocked(process.stdout.read).mockImplementation(async () => {
      expect(finished).toBe(true);
      return 'complete output\n';
    });
    vi.mocked(instance.exec).mockResolvedValue(process);

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.runCommand('sleep 1; echo complete output')).resolves.toMatchObject({
      exitCode: 0,
      stdout: 'complete output\n',
    });
    expect(process.wait).toHaveBeenCalledOnce();
  });

  test('throws an exec API failure with the SDK error on cause instead of a fake exit code', async () => {
    const instance = mockSandbox();
    const apiError = Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } });
    vi.mocked(instance.exec).mockRejectedValueOnce(apiError);

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    const run = sandbox.runCommand('echo hi');
    await expect(run).rejects.toThrow(/Beam runCommand failed: Request failed with status code 429/);
    await expect(run).rejects.toMatchObject({ cause: apiError });
  });

  test('still returns a nonzero command exit as a result', async () => {
    const instance = mockSandbox();
    const process = await instance.exec(['true']);
    vi.mocked(process.wait).mockImplementation(async () => { process.exitCode = 3; return 3; });
    vi.mocked(instance.exec).mockResolvedValue(process);

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.runCommand('exit 3')).resolves.toMatchObject({ exitCode: 3 });
  });

  test('fills HOME for commands because the exec gateway starts without it', async () => {
    const instance = mockSandbox();
    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();

    await sandbox.runCommand('echo "$HOME"', { env: { FOO: 'bar' }, background: true });

    const [argv] = vi.mocked(instance.exec).mock.calls[0];
    const script = (argv as string[])[2];
    expect(script).toMatch(/^\[ -n "\$HOME" \] \|\| HOME=.*\/etc\/passwd.*export HOME=/);
    expect(script).toMatch(/; nohup sh -c '.*export FOO="bar"\necho "\$HOME"' > \/dev\/null 2>&1 &$/s);
  });

  test('starts commands and relative file paths in the configured workdir, and leaves both alone without one', async () => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    const script = () => vi.mocked(instance.exec).mock.lastCall![0][2];

    const plain = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await plain.runCommand('pwd');
    expect(script()).not.toContain('cd ');
    await plain.filesystem.writeFile('app.js', '1');
    expect(instance.fs.writeText).toHaveBeenLastCalledWith('app.js', '1');

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace', workdir: '/root' }).sandbox.create();
    await sandbox.runCommand('pwd');
    expect(script()).toContain('cd "/root" || exit 1\npwd');
    await sandbox.runCommand('pwd', { cwd: 'app' });
    expect(script()).toContain('cd "/root" || exit 1; cd "app" || exit 1\npwd');
    await sandbox.filesystem.writeFile('app.js', '1');
    expect(instance.fs.writeText).toHaveBeenLastCalledWith('/root/app.js', '1');
    await sandbox.filesystem.readFile('app.js');
    expect(instance.fs.readText).toHaveBeenLastCalledWith('/root/app.js');
    await sandbox.filesystem.readdir('/tmp');
    expect(instance.fs.listFiles).toHaveBeenLastCalledWith('/tmp');
  });

  test('writes and reads files through the native fs API instead of shell arguments', async () => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    const content = 'x'.repeat(100 * 1024);
    vi.mocked(instance.fs.readText).mockResolvedValue(content);

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await sandbox.filesystem.writeFile('/tmp/bench/file-0.txt', content);
    await expect(sandbox.filesystem.readFile('/tmp/bench/file-0.txt')).resolves.toBe(content);

    expect(instance.fs.writeText).toHaveBeenCalledWith('/tmp/bench/file-0.txt', content);
    expect(instance.fs.readText).toHaveBeenCalledWith('/tmp/bench/file-0.txt');
    expect(instance.exec).not.toHaveBeenCalled();
  });

  test('wraps native fs errors with the file path', async () => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    vi.mocked(instance.fs.readText).mockRejectedValue(new Error('no such file'));

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.filesystem.readFile('/missing.txt')).rejects.toThrow('Failed to read file /missing.txt: no such file');
    expect(instance.exec).not.toHaveBeenCalled();
  });

  test('resolves gateway-rejected symlinks in the guest and reads their native target', async () => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    const path = "/root/link '$(touch bad).txt";
    const target = '/root/target with spaces.txt';
    vi.mocked(instance.fs.readText)
      .mockRejectedValueOnce(new Error('openat: path escapes from parent'))
      .mockResolvedValueOnce('linked content\n');
    const proc = await instance.exec(['true']);
    vi.mocked(proc.stdout.read).mockResolvedValue(`${target}\n`);
    vi.mocked(instance.exec).mockClear();

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.filesystem.readFile(path)).resolves.toBe('linked content\n');

    expect(instance.exec).toHaveBeenCalledOnce();
    expect(instance.exec).toHaveBeenCalledWith(['readlink', '-f', '--', path]);
    expect(instance.fs.readText).toHaveBeenNthCalledWith(2, target);
    expect(proc.wait).toHaveBeenCalledOnce();
  });

  test('retains chunked downloads for large symlink targets', async () => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    vi.mocked(instance.fs.readText)
      .mockRejectedValueOnce(new Error('path escapes from parent'))
      .mockRejectedValueOnce(new Error('Request failed with status code 429'));
    vi.mocked(instance.fs.statFile).mockResolvedValue({ size: 2 * 1024 * 1024 } as Awaited<ReturnType<typeof instance.fs.statFile>>);
    vi.mocked(instance.fs.readBytes).mockResolvedValue(Buffer.alloc(1024 * 1024, 'x'));
    const proc = await instance.exec(['true']);
    vi.mocked(proc.stdout.read).mockResolvedValue('/root/large.txt\n');

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.filesystem.readFile('/root/link.txt')).resolves.toBe('x'.repeat(2 * 1024 * 1024));

    expect(instance.fs.statFile).toHaveBeenCalledWith('/root/large.txt');
    expect(instance.fs.readBytes).toHaveBeenCalledTimes(2);
    expect(vi.mocked(instance.exec).mock.calls.some(([argv]) =>
      (argv as string[]).some((arg) => arg.includes("split -a 6 -d -b 1048576 '/root/large.txt'")),
    )).toBe(true);
  });

  test('does not retry symlink resolution if the gateway also rejects the resolved target', async () => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    vi.mocked(instance.fs.readText).mockRejectedValue(new Error('path escapes from parent'));
    const proc = await instance.exec(['true']);
    vi.mocked(proc.stdout.read).mockResolvedValue('/root/target.txt\n');
    vi.mocked(instance.exec).mockClear();

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.filesystem.readFile('/root/link.txt')).rejects.toThrow('path escapes from parent');
    expect(instance.exec).toHaveBeenCalledOnce();
    expect(instance.fs.readText).toHaveBeenCalledTimes(2);
  });

  test.each([1, 0])('keeps the native error when readlink fails or returns no target (exit %i)', async (exitCode) => {
    const instance = mockSandbox();
    vi.spyOn(Sandbox, 'connect').mockResolvedValue(instance);
    vi.mocked(instance.fs.readText).mockRejectedValue(new Error('path escapes from parent'));
    const proc = await instance.exec(['true']);
    proc.exitCode = exitCode;
    vi.mocked(instance.exec).mockClear();

    const sandbox = await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create();
    await expect(sandbox.filesystem.readFile('/root/link.txt')).rejects.toThrow('path escapes from parent');
    expect(instance.fs.readText).toHaveBeenCalledOnce();
  });

  test('reuses the sandbox builder across equivalent provider instances', async () => {
    mockSandbox();
    const options = { name: 'computesdk-benchmarks', runtime: 'node' };

    await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create(options);
    await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create(options);

    const create = vi.mocked(Sandbox.prototype.create);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.instances[0]).toBe(create.mock.instances[1]);
  });

  test.each([
    [{}, undefined],
    [{ useVm: true }, true],
  ])('creates %j with useVm %s', async (options, useVm) => {
    mockSandbox();
    await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create({ name: `vm-${JSON.stringify(options)}`, ...options } as any);
    const builder = vi.mocked(Sandbox.prototype.create).mock.instances[0] as unknown as Sandbox;
    expect(builder.stub.config.useVm).toBe(useVm);
  });

  test('uses the supported Node 24 image by default', async () => {
    mockSandbox();
    const fromRegistry = vi.spyOn(Image, 'fromRegistry');
    const options = { name: 'node-24-default-image', runtime: 'node' };

    await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create(options);

    expect(fromRegistry).toHaveBeenCalledWith('node:24');
  });

  test('forwards Docker enablement and keeps Docker and plain builders separate', async () => {
    const instance = mockSandbox();
    const builders: Sandbox[] = [];
    vi.mocked(Sandbox.prototype.create).mockImplementation(async function (this: Sandbox) {
      builders.push(this);
      return instance;
    });
    const provider = beam({ token: 'token', workspaceId: 'workspace' });
    const options = { name: 'docker-actions', dockerEnabled: true };

    await provider.sandbox.create(options);
    await provider.sandbox.create(options);
    await provider.sandbox.create({ ...options, dockerEnabled: false });

    expect(builders[0].stub.config.dockerEnabled).toBe(true);
    expect(builders[1]).toBe(builders[0]);
    expect(builders[2].stub.config.dockerEnabled).toBe(false);
    expect(builders[2]).not.toBe(builders[0]);
  });

  test('dockerEnabled gives the default image the Docker install steps', async () => {
    const instance = mockSandbox();
    const builders: Sandbox[] = [];
    vi.mocked(Sandbox.prototype.create).mockImplementation(async function (this: Sandbox) {
      builders.push(this);
      return instance;
    });

    await beam({ token: 'token', workspaceId: 'workspace' }).sandbox.create({
      name: 'docker-default-image',
      dockerEnabled: true,
    });

    const commands: string[] = builders[0].stub.config.image.config.commands;
    expect(commands.some((c) => c.includes('docker-ce'))).toBe(true);
  });
});

describe.skipIf(!process.env.BEAM_TOKEN || !process.env.BEAM_WORKSPACE_ID)('beam live capabilities', () => {
  const provider = beam({});

  test('snapshot restores files and memory into a new sandbox', async () => {
    const source = await provider.sandbox.create();
    let restoredId: string | undefined;
    try {
      await source.filesystem.writeFile('/tmp/snap-marker.txt', 'checkpointed');
      const snapshot = await provider.snapshot!.create(source.sandboxId, { name: 'computesdk-test' });
      expect(snapshot.id).toBeTruthy();
      expect(snapshot.id).not.toBe(source.sandboxId);

      const restored = await provider.sandbox.create({ snapshotId: snapshot.id });
      restoredId = restored.sandboxId;
      expect(restored.sandboxId).not.toBe(source.sandboxId);
      expect(await restored.filesystem.readFile('/tmp/snap-marker.txt')).toBe('checkpointed');
    } finally {
      await provider.sandbox.destroy(source.sandboxId).catch(() => {});
      if (restoredId) await provider.sandbox.destroy(restoredId).catch(() => {});
    }
  }, 600_000);

  test('round-trips files larger than the gateway message cap', async () => {
    const sandbox = await provider.sandbox.create();
    try {
      const content = 'abcdefghij'.repeat(2_000_000) + 'tail';
      await sandbox.filesystem.writeFile('/tmp/large.txt', content);
      const size = await sandbox.runCommand('wc -c < /tmp/large.txt');
      expect(size.stdout.trim()).toBe(String(content.length));
      const read = await sandbox.filesystem.readFile('/tmp/large.txt');
      expect(read.length).toBe(content.length);
      expect(read === content).toBe(true);
      const leftovers = await sandbox.runCommand('ls /tmp | grep -c computesdk- || true');
      expect(leftovers.stdout.trim()).toBe('0');
    } finally {
      await provider.sandbox.destroy(sandbox.sandboxId).catch(() => {});
    }
  }, 600_000);

  test('mounts a volume at the requested path and keeps data across sandboxes', async () => {
    const volume = await provider.volume!.create({ name: `computesdk-test-${Date.now().toString(36)}` });
    const mountPath = '/mnt/computesdk-vol';
    const ids: string[] = [];
    try {
      const first = await provider.sandbox.create({ volumes: [{ volume, mountPath }] });
      ids.push(first.sandboxId);
      const mounts = await first.runCommand(`grep -c ' ${mountPath} ' /proc/mounts || true`);
      expect(Number(mounts.stdout.trim())).toBeGreaterThan(0);
      await first.runCommand(`echo persisted > ${mountPath}/marker.txt`);
      await provider.sandbox.destroy(first.sandboxId);

      const second = await provider.sandbox.create({ volumes: [{ volume, mountPath }] });
      ids.push(second.sandboxId);
      const read = await second.runCommand(`cat ${mountPath}/marker.txt`);
      expect(read.stdout.trim()).toBe('persisted');
    } finally {
      for (const id of ids) await provider.sandbox.destroy(id).catch(() => {});
      await provider.volume!.delete(String(volume.id)).catch(() => {});
    }
  }, 600_000);
});
