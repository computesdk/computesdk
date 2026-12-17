import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => {
  class CommandExitError extends Error {
    constructor(readonly result: { stdout: string; stderr: string; exitCode: number }) {
      super(`exit ${result.exitCode}`);
      this.name = 'CommandExitError';
    }
    get exitCode() { return this.result.exitCode; }
    get stdout() { return this.result.stdout; }
    get stderr() { return this.result.stderr; }
  }
  class TimeoutError extends Error {
    constructor(message: string, readonly code = 'command_timeout') {
      super(message);
      this.name = 'TimeoutError';
    }
  }
  class SandboxNotFoundError extends Error {
    status = 404;
    constructor(message: string) {
      super(message);
      this.name = 'SandboxNotFoundError';
    }
  }
  const fakeSandbox = (sandboxId = 'sbx-1') => ({
    sandboxId,
    commands: { run: vi.fn() },
    files: {
      read: vi.fn(),
      write: vi.fn(),
      makeDir: vi.fn(),
      list: vi.fn(),
      exists: vi.fn(),
      remove: vi.fn(),
    },
    ports: { previewUrl: vi.fn() },
    getInfo: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    setTimeout: vi.fn(),
  });
  const Sandbox = {
    create: vi.fn(),
    connect: vi.fn(),
    connectQuiet: vi.fn(),
    list: vi.fn(),
    kill: vi.fn(),
    createSnapshot: vi.fn(),
    listSnapshots: vi.fn(),
    deleteSnapshot: vi.fn(),
  };
  return { CommandExitError, TimeoutError, SandboxNotFoundError, Sandbox, fakeSandbox };
});

vi.mock('@blinkdotnew/blinkvm', () => ({
  Sandbox: sdk.Sandbox,
  CommandExitError: sdk.CommandExitError,
  TimeoutError: sdk.TimeoutError,
}));

import { blinkvm } from '../index';
import { blinkvmMetadata } from '../metadata';

const paginator = <T>(items: T[]) => {
  let hasNext = true;
  return {
    get hasNext() { return hasNext; },
    nextItems: async () => { hasNext = false; return items; },
  };
};

describe('blinkvm declarations', () => {
  it('declares lifetime, command limit and pause', () => {
    const provider = blinkvm({ apiKey: 'odr_test' });
    expect(provider.instances.lifetime).toMatchObject({ maxMs: 86_400_000, defaultMs: 300_000, extendable: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
    expect(blinkvmMetadata().sandbox.pause).toEqual({ memory: true });
  });

  it('maps standard sizes to BlinkVM sizes', () => {
    const provider = blinkvm({ apiKey: 'odr_test' });
    expect(provider.sizes.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { size: 'medium-x64' } });
    expect(provider.sizes.resolve('lg')).toMatchObject({ status: 'supported', nativeOptions: { size: 'large-x64' } });
    for (const sizeClass of ['xs', 'sm', 'xl', '2xl', '3xl'] as const) {
      expect(provider.sizes.resolve(sizeClass).status).toBe('unsupported');
    }
  });

  it('matches the metadata entry point', () => {
    const provider = blinkvm({ apiKey: 'odr_test' });
    const metadata = blinkvmMetadata();
    expect(metadata.name).toBe('blinkvm');
    expect(metadata.sizes.resolve('md')).toEqual(provider.sizes.resolve('md'));
    expect(metadata.sandbox.lifetime).toEqual(provider.instances.lifetime);
  });
});

describe('blinkvm wire mapping', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('BLINK_SANDBOX_API_KEY', '');
    vi.stubEnv('BLINKVM_API_KEY', '');
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates with the mapped options and the default lifetime', async () => {
    const sandbox = sdk.fakeSandbox('sbx-create');
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    const provider = blinkvm({ apiKey: 'odr_key', apiUrl: 'https://api.example.test' });

    const instance = await provider.instances.create({
      templateId: 'node-22',
      envs: { A: '1' },
      metadata: { team: 'x', count: 2 },
    });

    expect(instance.instanceId).toBe('sbx-create');
    expect(sdk.Sandbox.create).toHaveBeenCalledWith({
      apiKey: 'odr_key',
      apiUrl: 'https://api.example.test',
      template: 'node-22',
      timeoutMs: 300_000,
      envs: { A: '1' },
      metadata: { team: 'x', count: '2' },
    });
  });

  it('sends timeout, snapshotId and sizeClass natively', async () => {
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    const provider = blinkvm({ apiKey: 'odr_key' });

    await provider.instances.create({ snapshotId: 'snap-1', timeout: 3_600_000 });
    expect(sdk.Sandbox.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ snapshot: 'snap-1', timeoutMs: 3_600_000 }),
    );
    expect(sdk.Sandbox.create.mock.lastCall?.[0]).not.toHaveProperty('template');

    await provider.instances.create({ sizeClass: 'lg' });
    expect(sdk.Sandbox.create).toHaveBeenLastCalledWith(expect.objectContaining({ size: 'large-x64' }));
  });

  it('reads the key from the environment and refuses to run without one', async () => {
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    vi.stubEnv('BLINKVM_API_KEY', 'odr_env');
    await blinkvm({}).instances.create();
    expect(sdk.Sandbox.create).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: 'odr_env' }));

    vi.stubEnv('BLINKVM_API_KEY', '');
    await expect(blinkvm({}).instances.create()).rejects.toThrow(/Missing BlinkVM API key/);
  });

  it('rejects images, volumes, and a template with a snapshot', async () => {
    const provider = blinkvm({ apiKey: 'odr_key' });
    await expect(provider.instances.create({ image: 'node:22' })).rejects.toThrow(/templates, not images/);
    await expect(provider.instances.create({ volumes: [{ volume: 'v', mountPath: '/data' }] })).rejects.toThrow(/volume/);
    await expect(provider.instances.create({ templateId: 't', snapshotId: 's' })).rejects.toThrow(/either templateId or snapshotId/);
    expect(sdk.Sandbox.create).not.toHaveBeenCalled();
  });

  it('returns a nonzero exit as a result and sends no command deadline by default', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockRejectedValueOnce(new sdk.CommandExitError({ stdout: 'out', stderr: 'err', exitCode: 3 }));
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    const result = await instance.runCommand('false', { cwd: '/srv', env: { X: 'y' } });

    expect(result).toMatchObject({ stdout: 'out', stderr: 'err', exitCode: 3 });
    expect(sandbox.commands.run).toHaveBeenCalledWith('false', { cwd: '/srv', envs: { X: 'y' }, timeoutMs: 0 });
  });

  it('runs commands and file operations as the configured user', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const instance = await blinkvm({ apiKey: 'odr_key', user: 'root' }).instances.create();

    await instance.runCommand('id -u', { cwd: '/srv' });
    await instance.filesystem.writeFile('/etc/x', 'y');

    expect(sandbox.commands.run).toHaveBeenCalledWith('id -u', { cwd: '/srv', user: 'root', timeoutMs: 0 });
    expect(sandbox.files.write).toHaveBeenCalledWith('/etc/x', 'y', { user: 'root' });
  });

  it('reports a command stopped by its timeout as exit 124', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockRejectedValueOnce(new sdk.TimeoutError('deadline'));
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    const result = await instance.runCommand('sleep 10', { timeout: 1000 });

    expect(result.exitCode).toBe(124);
    expect(sandbox.commands.run).toHaveBeenCalledWith('cd ~ 2>/dev/null; sleep 10', { timeoutMs: 1000 });
  });

  it('lets a request timeout propagate instead of reporting exit 124', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockRejectedValueOnce(new sdk.TimeoutError('gateway timeout', 'request_timeout'));
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    await expect(instance.runCommand('sleep 10', { timeout: 60_000 })).rejects.toThrow(/gateway timeout/);
  });

  it('streams output through the SDK callbacks', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockImplementation(async (_cmd: string, opts: { onStdout?: (d: string) => void }) => {
      opts.onStdout?.('tick\n');
      return { stdout: 'tick\n', stderr: '', exitCode: 0 };
    });
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();
    const chunks: string[] = [];

    await instance.runCommand('echo tick', { onStdout: chunk => chunks.push(chunk) });

    expect(chunks).toEqual(['tick\n']);
  });

  it('returns private preview URLs and refuses public ones', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.ports.previewUrl.mockResolvedValue('https://3000-sbx-1.blinkvm.dev/?token=t');
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    await expect(instance.getUrl({ port: 3000, protocol: 'wss' })).resolves.toBe('wss://3000-sbx-1.blinkvm.dev/?token=t');
    await expect(instance.getUrl({ port: 3000, public: true })).rejects.toThrow(/private/);
  });

  it('returns null for an unknown sandbox and destroys by id', async () => {
    sdk.Sandbox.connect.mockRejectedValueOnce(new sdk.SandboxNotFoundError('gone'));
    const provider = blinkvm({ apiKey: 'odr_key' });

    await expect(provider.instances.getById('missing')).resolves.toBeNull();
    await provider.instances.destroy('sbx-9');
    expect(sdk.Sandbox.kill).toHaveBeenCalledWith('sbx-9', { apiKey: 'odr_key' });
  });

  it('lists sandboxes without resuming them', async () => {
    sdk.Sandbox.list.mockReturnValue(paginator([{ sandboxId: 'a' }, { sandboxId: 'b' }]));
    sdk.Sandbox.connectQuiet.mockImplementation(async (id: string) => sdk.fakeSandbox(id));

    const listed = await blinkvm({ apiKey: 'odr_key' }).instances.list();

    expect(listed.map(instance => instance.instanceId)).toEqual(['a', 'b']);
    expect(sdk.Sandbox.connect).not.toHaveBeenCalled();
  });

  it('skips sandboxes whose lookup fails, and fails only when every lookup does', async () => {
    const serverError = Object.assign(new Error('internal'), { status: 500 });
    sdk.Sandbox.list.mockReturnValue(paginator([{ sandboxId: 'a' }, { sandboxId: 'gone' }, { sandboxId: 'flaky' }]));
    sdk.Sandbox.connectQuiet.mockImplementation(async (id: string) => {
      if (id === 'gone') throw new sdk.SandboxNotFoundError('gone');
      if (id === 'flaky') throw serverError;
      return sdk.fakeSandbox(id);
    });
    const provider = blinkvm({ apiKey: 'odr_key' });

    expect((await provider.instances.list()).map(instance => instance.instanceId)).toEqual(['a']);

    sdk.Sandbox.list.mockReturnValue(paginator([{ sandboxId: 'flaky' }]));
    await expect(provider.instances.list()).rejects.toBe(serverError);
  });

  it('maps snapshots', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    sdk.Sandbox.createSnapshot.mockResolvedValue({ snapshotId: 'snap-a', names: ['snap-a'], sandboxId: 'sbx-1', createdAt });
    sdk.Sandbox.listSnapshots.mockReturnValue(paginator([
      { snapshotId: 'snap-a', names: ['snap-a'], sandboxId: 'sbx-1', createdAt },
      { snapshotId: 'snap-b', names: ['snap-b'], sandboxId: 'sbx-1', createdAt },
    ]));
    const provider = blinkvm({ apiKey: 'odr_key' });

    await expect(provider.snapshot!.create('sbx-1', { name: 'snap-a' })).resolves.toMatchObject({
      id: 'snap-a', provider: 'blinkvm', createdAt,
    });
    expect(sdk.Sandbox.createSnapshot).toHaveBeenCalledWith('sbx-1', { apiKey: 'odr_key', name: 'snap-a' });
    await expect(provider.snapshot!.list()).resolves.toHaveLength(2);
    await provider.snapshot!.delete('snap-a');
    expect(sdk.Sandbox.deleteSnapshot).toHaveBeenCalledWith('snap-a', { apiKey: 'odr_key' });
  });
});
