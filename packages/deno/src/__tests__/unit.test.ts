import { afterEach, describe, expect, it, vi } from 'vitest';

const { create, connect, list, kill } = vi.hoisted(() => ({
  create: vi.fn(),
  connect: vi.fn(),
  list: vi.fn(),
  kill: vi.fn(),
}));

vi.mock('@deno/sandbox', () => ({
  Sandbox: {
    create: (...args: unknown[]) => create(...args),
    connect: (...args: unknown[]) => connect(...args),
  },
  Client: class {
    readonly sandboxes = { list: (...args: unknown[]) => list(...args) };
  },
}));

import { deno } from '../index';

function stream(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function fakeSandbox(overrides: Record<string, unknown> = {}) {
  const fs = {
    readTextFile: vi.fn(async (_path: string) => 'content'),
    writeTextFile: vi.fn(async (_path: string, _content: string) => undefined),
    mkdir: vi.fn(async (_path: string, _options: unknown) => undefined),
    readDir: vi.fn(async function* () {
      yield { name: 'a.txt', isFile: true, isDirectory: false, isSymlink: false };
      yield { name: 'sub', isFile: false, isDirectory: true, isSymlink: false };
    }),
    stat: vi.fn(async (path: string) => {
      if (path === '/missing') throw new Error('ENOENT');
      return { isFile: true, isDirectory: false, isSymlink: false, size: 3 };
    }),
    remove: vi.fn(async (_path: string, _options: unknown) => undefined),
  };
  const sandbox = {
    id: 'sbx-1',
    kill,
    exposeHttp: vi.fn(async ({ port }: { port: number }) => `https://sbx-1-${port}.deno.dev`),
    spawn: vi.fn(async () => ({
      output: async () => ({
        status: { success: true, code: 0, signal: null, oom: false },
        stdoutText: 'hello\n',
        stderrText: '',
      }),
      status: Promise.resolve({ success: true, code: 0, signal: null, oom: false }),
      stdout: stream('hello'),
      stderr: stream(''),
    })),
    fs,
    ...overrides,
  };
  return sandbox;
}

afterEach(() => {
  create.mockReset();
  connect.mockReset();
  list.mockReset();
  kill.mockReset();
  vi.unstubAllEnvs();
  vi.stubEnv('DENO_DEPLOY_TOKEN', 'test-token');
  vi.stubEnv('DENO_DEPLOY_ORG', '');
});

// Env is set in afterEach so every test starts with a token.
vi.stubEnv('DENO_DEPLOY_TOKEN', 'test-token');

describe('deno create options', () => {
  it('maps envs, snapshot, region, name and metadata onto Sandbox.create', async () => {
    const sandbox = fakeSandbox();
    create.mockResolvedValue(sandbox);

    const provider = deno({ region: 'ams' });
    const instance = await provider.sandbox.create({
      envs: { NODE_ENV: 'test' },
      snapshotId: 'snap-1',
      name: 'api',
      metadata: { team: 'platform', retries: 3 as unknown as string },
    });

    expect(instance.sandboxId).toBe('sbx-1');
    expect(create).toHaveBeenCalledWith({
      token: 'test-token',
      region: 'ams',
      env: { NODE_ENV: 'test' },
      root: 'snap-1',
      labels: { team: 'platform', retries: '3', name: 'api' },
    });
  });

  it('omits empty env, root and labels', async () => {
    create.mockResolvedValue(fakeSandbox());
    await deno({}).sandbox.create();

    expect(create).toHaveBeenCalledWith({ token: 'test-token' });
  });

  it('requires a token', async () => {
    vi.stubEnv('DENO_DEPLOY_TOKEN', '');
    await expect(deno({}).sandbox.create()).rejects.toThrow(/DENO_DEPLOY_TOKEN/);
    expect(create).not.toHaveBeenCalled();
  });

  it('explains an auth failure instead of the raw SDK error', async () => {
    create.mockRejectedValue(new Error('Invalid token'));
    await expect(deno({}).sandbox.create()).rejects.toThrow(/authentication failed/);
  });
});

describe('deno lifecycle', () => {
  it('returns null from getById when the sandbox is gone', async () => {
    connect.mockRejectedValue(new Error('not found'));
    await expect(deno({}).sandbox.getById('sbx-1')).resolves.toBeNull();
  });

  it('connects to getById', async () => {
    connect.mockResolvedValue(fakeSandbox());
    const instance = await deno({}).sandbox.getById('sbx-1');
    expect(instance?.sandboxId).toBe('sbx-1');
    expect(connect).toHaveBeenCalledWith('sbx-1', { token: 'test-token' });
  });

  it('kills the sandbox on destroy and ignores one that is already gone', async () => {
    connect.mockResolvedValue(fakeSandbox());
    await deno({}).sandbox.destroy('sbx-1');
    expect(kill).toHaveBeenCalledTimes(1);

    connect.mockRejectedValueOnce(new Error('Sandbox not found'));
    await expect(deno({}).sandbox.destroy('sbx-2')).resolves.toBeUndefined();
  });

  it('lists every sandbox and connects each one', async () => {
    list.mockResolvedValue([
      { id: 'sbx-1', status: 'running', createdAt: new Date(), region: 'ord', labels: {} },
      { id: 'sbx-2', status: 'stopped', createdAt: new Date(), region: 'ord', labels: {} },
    ]);
    connect.mockImplementation(async (id: string) => fakeSandbox({ id }));

    const sandboxes = await deno({}).sandbox.list();
    expect(sandboxes.map((instance) => instance.sandboxId)).toEqual(['sbx-1', 'sbx-2']);
  });
});

describe('deno commands', () => {
  it('runs a command through bash -lc with cwd and env', async () => {
    const sandbox = fakeSandbox();
    create.mockResolvedValue(sandbox);

    const result = await (await deno({}).sandbox.create()).runCommand('node -v', {
      cwd: '/app',
      env: { NODE_ENV: 'test' },
    });

    expect(sandbox.spawn).toHaveBeenCalledWith('bash', expect.objectContaining({
      args: ['-lc', 'node -v'],
      cwd: '/app',
      env: { NODE_ENV: 'test' },
      stdout: 'piped',
      stderr: 'piped',
    }));
    expect(result).toMatchObject({ stdout: 'hello\n', stderr: '', exitCode: 0 });
  });

  it('streams stdout and stderr while the command runs', async () => {
    const sandbox = fakeSandbox({
      spawn: vi.fn(async () => ({
        stdout: stream('he', 'llo'),
        stderr: stream('warn'),
        status: Promise.resolve({ success: true, code: 0, signal: null, oom: false }),
        output: vi.fn(),
      })),
    });
    create.mockResolvedValue(sandbox);

    const chunks: string[] = [];
    const warnings: string[] = [];
    const result = await (await deno({}).sandbox.create()).runCommand('echo hello', {
      onStdout: (chunk) => chunks.push(chunk),
      onStderr: (chunk) => warnings.push(chunk),
    });

    expect(chunks.join('')).toBe('hello');
    expect(warnings.join('')).toBe('warn');
    expect(result.stdout).toBe('hello');
    expect(result.stderr).toBe('warn');
  });
});

describe('deno filesystem and urls', () => {
  it('delegates file operations to the sandbox file API', async () => {
    const sandbox = fakeSandbox();
    create.mockResolvedValue(sandbox);
    const instance = await deno({}).sandbox.create();
    const fileSystem = instance.filesystem;

    await expect(fileSystem.readFile('/a.txt')).resolves.toBe('content');
    await fileSystem.writeFile('/a.txt', 'x');
    await fileSystem.mkdir('/dir');
    await expect(fileSystem.readdir('/dir')).resolves.toEqual([
      { name: 'a.txt', type: 'file' },
      { name: 'sub', type: 'directory' },
    ]);
    await expect(fileSystem.exists('/a.txt')).resolves.toBe(true);
    await expect(fileSystem.exists('/missing')).resolves.toBe(false);
    await fileSystem.remove('/dir');

    expect(sandbox.fs.mkdir).toHaveBeenCalledWith('/dir', { recursive: true });
    expect(sandbox.fs.remove).toHaveBeenCalledWith('/dir', { recursive: true });
  });

  it('publishes a port and keeps a websocket protocol', async () => {
    const sandbox = fakeSandbox();
    create.mockResolvedValue(sandbox);
    const instance = await deno({}).sandbox.create();

    await expect(instance.getUrl({ port: 3000 })).resolves.toBe('https://sbx-1-3000.deno.dev');
    await expect(instance.getUrl({ port: 3000, protocol: 'wss' })).resolves.toBe('wss://sbx-1-3000.deno.dev');
    expect(sandbox.exposeHttp).toHaveBeenCalledWith({ port: 3000 });
  });
});
