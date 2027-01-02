import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const post = vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({}));
const fakeClient = { post, get: vi.fn(), del: vi.fn() };

const initialSync = vi.fn();
vi.mock('../sync.js', async (original) => ({
  ...await original<typeof import('../sync.js')>(),
  syncOnce: (...args: unknown[]) => initialSync(...args),
}));

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: vi.fn(async () => fakeClient) };
});

const { registerSandboxesCommands, takeLeadingOptions } = await import('../sandboxes.js');

function buildProgram(): Command {
  const program = new Command().enablePositionalOptions().passThroughOptions().exitOverride();
  registerSandboxesCommands(program);
  return program;
}

const proc = {
  id: 'p1', jobId: 'j1', pid: 123, command: 'x', cwd: null, envNames: [],
  stdin: false, status: 'running', exitCode: null, signal: null,
  startedAt: 't', exitedAt: null,
};

describe('exec/spawn pass-through command flags', () => {
  beforeEach(() => {
    post.mockReset();
    post.mockImplementation(async (path: string) =>
      path.endsWith('/commands')
        ? { commandId: 'c1', exitCode: 0, stdout: '', stderr: '', durationMs: 1 }
        : { process: proc },
    );
  });

  it('exec <id> uname -a sends the flag to the sandbox', async () => {
    await buildProgram().parseAsync(['sandboxes', 'exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'uname', '-a'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', {
      command: `'uname' '-a'`,
    }, { responseTimeoutMs: 820_000 });
  });

  it('spawn <id> node -e "…" keeps -e in the command and env empty', async () => {
    await buildProgram().parseAsync(['sandboxes', 'spawn', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'node', '-e', 'console.log(1)'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/processes', {
      command: `'node' '-e' 'console.log(1)'`,
    });
  });

  it('spawn <id> -e FOO=bar --cwd /app -- npm run dev splits options from the command', async () => {
    await buildProgram().parseAsync(
      ['sandboxes', 'spawn', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '-e', 'FOO=bar', '--cwd', '/app', '--', 'npm', 'run', 'dev'],
      { from: 'user' },
    );
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/processes', {
      command: `'npm' 'run' 'dev'`,
      cwd: '/app',
      env: { FOO: 'bar' },
    });
  });

  it('exec <id> --json -- ls -la prints JSON with the full command', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await buildProgram().parseAsync(['sandboxes', 'exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '--json', '--', 'ls', '-la'], { from: 'user' });
    } finally {
      const printed = write.mock.calls.map((c) => String(c[0])).join('');
      write.mockRestore();
      expect(printed).toContain('"commandId": "c1"');
    }
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', {
      command: `'ls' '-la'`,
    }, { responseTimeoutMs: 820_000 });
  });

  it('options before the sandbox id still parse', async () => {
    await buildProgram().parseAsync(['sandboxes', 'exec', '--timeout-ms', '5000', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'uname', '-a'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', {
      command: `'uname' '-a'`,
      timeoutMs: 5000,
    }, { responseTimeoutMs: 820_000 });
  });

  it('spawn <id> -eFOO=bar cmd accepts the attached short-option value', async () => {
    await buildProgram().parseAsync(['sandboxes', 'spawn', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '-eFOO=bar', 'cmd'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/processes', {
      command: `cmd`,
      env: { FOO: 'bar' },
    });
  });

  it('exec <id> -- --flaggy-command sends a dash-prefixed command through', async () => {
    await buildProgram().parseAsync(['sandboxes', 'exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '--', '-command'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', {
      command: `-command`,
    }, { responseTimeoutMs: 820_000 });
  });

  it('a --json after the sandbox id still yields a JSON error envelope', async () => {
    post.mockRejectedValueOnce(new Error('boom'));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '--json', 'uname'], { from: 'user' });
    } finally {
      const printed = write.mock.calls.map((c) => String(c[0])).join('');
      write.mockRestore();
      exit.mockRestore();
      expect(printed.trim().startsWith('{')).toBe(true);
    }
  });
});

describe('takeLeadingOptions', () => {
  const specs = [
    { aliases: ['--json'], key: 'json', flag: 'bool' as const },
    { aliases: ['-e', '--env'], key: 'env', flag: 'repeat' as const },
    { aliases: ['--cwd'], key: 'cwd', flag: 'value' as const },
  ];

  it('leaves a bare command untouched', () => {
    expect(takeLeadingOptions(['uname', '-a'], specs)).toEqual({
      command: ['uname', '-a'],
      inline: {},
    });
  });

  it('parses leading options then stops at the command', () => {
    expect(takeLeadingOptions(['-e', 'A=1', '--env=B=2', '--cwd', '/x', 'ls', '-la', '--json'], specs)).toEqual({
      command: ['ls', '-la', '--json'],
      inline: { env: ['A=1', 'B=2'], cwd: '/x' },
    });
  });

  it('consumes a bare -- separator', () => {
    expect(takeLeadingOptions(['--json', '--', 'npm', 'run'], specs)).toEqual({
      command: ['npm', 'run'],
      inline: { json: true },
    });
  });

  it('rejects an unknown leading flag', () => {
    expect(() => takeLeadingOptions(['--bogus', 'ls'], specs)).toThrow(/unknown option '--bogus'/);
  });
});

const ID_A = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const ID_B = 'b2c3d4e5-f6a7-8901-bcde-f12345678901';
const EXITED = { ...proc, status: 'exited', exitCode: 0, stdout: 'hi\n', stderr: '' };

const sandbox = {
  id: ID_A, label: 'my-app', provider: 'e2b', providerSandboxId: 'psb1',
  status: 'running', placementAttempts: [], commandCount: 2, secrets: [],
  requestedImage: null, image: 'img', createdAt: '2026-10-27T14:02:00Z',
  lastCommandAt: null, destroyedAt: null, destroyError: null,
  placement: {
    source: 'market', size: 'medium', orderType: 'market',
    rate: { usd: 0.12, per: 'hour' },
    box: { provider: 'e2b', sizeName: 'medium', resources: { cpus: 2, memoryMb: 4096, ephemeralDiskMb: null } },
  },
  cost: { rate: { usd: 0.12, unit: 'hour' }, runtimeSeconds: 60, costUsd: 0.002, settled: false },
};

describe('current instance resolution', () => {
  const tmp = '/tmp/cli-state-test';
  beforeEach(async () => {
    post.mockReset();
    fakeClient.get.mockReset();
    fakeClient.del.mockReset();
    process.env.BENCHSDK_STATE_DIR = tmp;
    delete process.env.COMPUTE_INSTANCE;
    const { _resetStateFileForTests } = await import('../current-instance.js');
    _resetStateFileForTests();
    post.mockImplementation(async (path: string) =>
      path.endsWith('/commands')
        ? { commandId: 'c1', exitCode: 0, stdout: '', stderr: '', durationMs: 1 }
        : path.includes('/wait')
          ? { process: EXITED }
          : { process: proc },
    );
  });

  it('exec with no ID errors with the no-instance hint', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'exec', 'uname', '-a'], { from: 'user' });
    } finally {
      expect(exit).toHaveBeenCalledWith(1);
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('COMPUTE_INSTANCE supplies the sandbox id', async () => {
    process.env.COMPUTE_INSTANCE = ID_B;
    await buildProgram().parseAsync(['sandboxes', 'exec', 'uname', '-a'], { from: 'user' });
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_B}/commands`, {
      command: `'uname' '-a'`,
    }, { responseTimeoutMs: 820_000 });
  });

  it('use <id> stores the pick; a later exec uses it', async () => {
    fakeClient.get.mockResolvedValueOnce({ sandbox });
    await buildProgram().parseAsync(['sandboxes', 'use', ID_A], { from: 'user' });
    expect(fakeClient.get).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}`);
    await buildProgram().parseAsync(['sandboxes', 'exec', 'uname'], { from: 'user' });
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/commands`, {
      command: `uname`,
    }, { responseTimeoutMs: 820_000 });
  });

  it('use <id> refuses a destroyed instance', async () => {
    fakeClient.get.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed' } });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'use', ID_A], { from: 'user' });
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
    }
  });

  it('create sets the current instance; destroy clears it', async () => {
    post.mockResolvedValueOnce({ sandbox });
    await buildProgram().parseAsync(['sandboxes', 'create'], { from: 'user' });
    const { readFileCurrent, orgKey } = await import('../current-instance.js');
    expect(readFileCurrent(orgKey({}))).toBe(ID_A);
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed' } });
    await buildProgram().parseAsync(['sandboxes', 'destroy'], { from: 'user' });
    expect(fakeClient.del).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}`);
    expect(readFileCurrent(orgKey({}))).toBeUndefined();
  });

  it('use --clear forgets the stored pick', async () => {
    const { setCurrentInstance, readFileCurrent, orgKey } = await import('../current-instance.js');
    setCurrentInstance(ID_A, orgKey({}));
    await buildProgram().parseAsync(['sandboxes', 'use', '--clear'], { from: 'user' });
    expect(readFileCurrent(orgKey({}))).toBeUndefined();
  });
});

describe('quiet and verbose output', () => {
  beforeEach(async () => {
    post.mockReset();
    fakeClient.get.mockReset();
    process.env.BENCHSDK_STATE_DIR = '/tmp/cli-state-test';
    const { _resetStateFileForTests } = await import('../current-instance.js');
    _resetStateFileForTests();
  });

  it('create -q prints only the instance ID', async () => {
    post.mockResolvedValueOnce({ sandbox });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use'], { from: 'user' });
      const lines = out.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([ID_A]);
      const { readFileCurrent, orgKey } = await import('../current-instance.js');
      expect(readFileCurrent(orgKey({}))).toBeUndefined();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('create --provider sends only (the router narrowed to those providers)', async () => {
    post.mockResolvedValueOnce({ sandbox });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', '--provider', 'daytona'], { from: 'user' });
      expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { only: ['daytona'] });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('create --region sends ordered areas or, with one --provider, its own region id', async () => {
    post.mockResolvedValue({ sandbox });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const create = (...args: string[]) => buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', ...args], { from: 'user' });
    try {
      await create('--region', 'us-west, us-east');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { region: ['us-west', 'us-east'] });
      await create('--region', 'US-West');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { region: ['us-west'] });
      await create('--provider', 'vercel', '--region', 'us-west', '--region-only');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['vercel'], region: ['us-west'], regionMode: 'only' });
      await create('--region', 'us-west', '--region-prefer');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { region: ['us-west'], regionMode: 'prefer' });
      await create('--provider', 'vercel', '--region', 'sfo1');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { provider: 'vercel', region: 'sfo1' });
      await create('--provider', 'vercel', '--region', 'sfo1', '--managed');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { provider: 'vercel', credentialSource: 'house', region: 'sfo1' });
      await create('--region-class', 'us-east');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { region: ['us-east'] });
      post.mockClear();
      for (const args of [['--region', 'sfo1'], ['--provider', 'vercel,e2b', '--region', 'sfo1'], ['--provider', 'vercel', '--region', 'sfo1', '--region-only'], ['--provider', 'vercel', '--region', 'sfo1', '--region-prefer'], ['--region-only'], ['--region-prefer'], ['--region', 'us-west', '--region-only', '--region-prefer']]) {
        await create(...args).catch(() => undefined);
      }
      expect(post).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('create --os sends the standard OS and refuses anything else before a request', async () => {
    post.mockResolvedValue({ sandbox });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const create = (...args: string[]) => buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', ...args], { from: 'user' });
    try {
      await create('--os', 'macos');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { os: 'macos' });
      await create('--os', ' MacOS ', '--provider', 'tuist');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['tuist'], os: 'macos' });
      await create('--os', 'Windows', '--provider', 'aws-ec2');
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['aws-ec2'], os: 'windows' });
      post.mockClear();
      for (const value of ['darwin', 'win32', 'mac']) await create('--os', value).catch(() => undefined);
      expect(post).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });


  it('create --managed / --byok override the router mode for one create; --order stays hidden', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', '--provider', 'e2b', '--managed'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['e2b'], byok: 'off' });
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', '--byok'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { byok: 'only' });
      post.mockClear();
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', '--byok', '--managed'], { from: 'user' }).catch(() => undefined);
      expect(post).not.toHaveBeenCalled();
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use', '--order', 'e2b,blaxel'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { providerOrder: ['e2b', 'blaxel'] });
      const sandboxes = buildProgram().commands.find((c) => c.name() === 'sandboxes' || c.aliases().includes('sandboxes'))!;
      const help = sandboxes.commands.find((c) => c.name() === 'create')!.helpInformation();
      expect(help).toContain('--managed');
      expect(help).not.toContain('--order');
      // Both spellings, and a Mac's own rule: no --size gets the smallest Mac, not medium.
      expect(help).toContain('large (lg)');
      expect(help.replace(/\s+/g, ' ')).toContain('smallest Mac');
    } finally {
      out.mockRestore();
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('compute new is create; providers come as words or --flags', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['new', '-q', '--no-use'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', {});
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['new', '--vercel', '-q', '--no-use'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['vercel'] });
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['new', 'daytona', '--e2b', '--managed', '--size', 'large', '-q', '--no-use'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['daytona', 'e2b'], byok: 'off', size: 'large' });
      // Either spelling, in any case, is sent by the platform's name; an unknown size never reaches the API.
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['new', '--size', 'lg', '-q', '--no-use'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { size: 'large' });
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create', '--size', 'XL', '-q', '--no-use'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { size: 'xlarge' });
      post.mockClear();
      await buildProgram().parseAsync(['sandboxes', 'create', '--size', 'huge', '-q', '--no-use'], { from: 'user' }).catch(() => undefined);
      expect(post).not.toHaveBeenCalled();
      post.mockClear();
      await buildProgram().parseAsync(['new', '--vercel', '--provider', 'e2b', '-q', '--no-use'], { from: 'user' }).catch(() => undefined);
      expect(post).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('create says where the router will place it before the box boots', async () => {
    fakeClient.get.mockResolvedValueOnce({
      quote: {
        ok: true,
        orderType: 'limit',
        creditBalanceUsd: 25,
        providerOrder: ['managed/daytona'],
        placement: { source: 'house', provider: 'daytona', region: null, size: 'medium', box: { provider: 'daytona', sizeName: 'medium' } },
      },
    });
    post.mockResolvedValueOnce({ sandbox });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--no-use', '--provider', 'daytona'], { from: 'user' });
      expect(fakeClient.get).toHaveBeenCalledWith('/api/v1/sandboxes/quote', expect.objectContaining({ only: 'daytona' }));
      const stderr = err.mock.calls.map((c) => String(c[0])).join('\n');
      expect(stderr).toContain('placing on daytona · managed · medium');
      expect(fakeClient.get.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder[0]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('new keeps providers first and selects the sandbox only after the initial project sync succeeds', async () => {
    const project = mkdtempSync(join(tmpdir(), 'compute-new-project-'));
    writeFileSync(join(project, 'app.js'), 'hello');
    const { readFileCurrent, setCurrentInstance, orgKey } = await import('../current-instance.js');
    setCurrentInstance(ID_B, orgKey({}));
    post.mockResolvedValueOnce({ sandbox });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    initialSync.mockImplementationOnce(async () => {
      expect(readFileCurrent(orgKey({}))).toBe(ID_B);
      return { copy: [], remove: [] };
    });
    try {
      await buildProgram().parseAsync(['new', 'e2b', project, '-q'], { from: 'user' });
      expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { only: ['e2b'] });
      expect(initialSync).toHaveBeenCalledWith(fakeClient, { local: project }, { id: ID_A, remote: '/app' }, expect.any(Object));
      expect(readFileCurrent(orgKey({}))).toBe(ID_A);
    } finally { rmSync(project, { recursive: true, force: true }); log.mockRestore(); }
  });

  it('new cleans up after failed initial sync and leaves the previous selection intact', async () => {
    const project = mkdtempSync(join(tmpdir(), 'compute-new-project-'));
    const { readFileCurrent, setCurrentInstance, orgKey } = await import('../current-instance.js');
    setCurrentInstance(ID_B, orgKey({}));
    post.mockResolvedValueOnce({ sandbox });
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed' } });
    initialSync.mockRejectedValueOnce(new Error('upload failed'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['new', 'e2b', project, '-q'], { from: 'user' });
      expect(fakeClient.del).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}`);
      expect(readFileCurrent(orgKey({}))).toBe(ID_B);
      expect(err.mock.calls.flat().join(' ')).toContain('new sandbox was destroyed');
      expect(exit).toHaveBeenCalledWith(1);
    } finally { rmSync(project, { recursive: true, force: true }); err.mockRestore(); exit.mockRestore(); }
  });

  it('new validates the local project before provisioning a sandbox', async () => {
    post.mockClear();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['new', 'e2b', '/does-not-exist/compute-project', '-q'], { from: 'user' });
      expect(post).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
    } finally { err.mockRestore(); exit.mockRestore(); }
  });

  it('sandboxes options and new --list show what you can create on, in router order', async () => {
    const options = {
      byokMode: 'fallback',
      strategy: 'cheapest',
      size: 'medium',
      options: [
        { account: 'managed', provider: 'daytona', sizes: [
          { name: 'small', label: '1 vCPU', rate: null },
          { name: 'medium', label: '2 vCPU', rate: { usd: 0.1, per: 'hour' } },
        ] },
        { account: 'managed', provider: 'superserve', sizes: [{ name: 'default', label: "the provider's default size", rate: { usd: 0.08, per: 'hour' } }] },
        { account: 'byok', provider: 'tensorlake', region: null, ready: true },
        { account: 'byok', provider: 'blaxel', region: null, ready: false },
      ],
    };
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      fakeClient.get.mockResolvedValueOnce(options);
      await buildProgram().parseAsync(['sandboxes', 'options'], { from: 'user' });
      expect(fakeClient.get).toHaveBeenLastCalledWith('/api/v1/sandboxes/options');
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toMatch(/daytona\s+managed\s+—\s+\$0\.1\/h/);
      expect(text).toContain('default size $0.08/h');
      expect(text).toContain('billed by tensorlake to your account');
      expect(text).toContain('key not tested');
      expect(text.indexOf('daytona')).toBeLessThan(text.indexOf('tensorlake'));
      expect(text).toContain('A plain `compute new` lands on daytona');
      expect(text).toContain('Managed accounts: cheapest first at medium');

      post.mockClear();
      out.mockClear();
      fakeClient.get.mockResolvedValueOnce(options);
      await buildProgram().parseAsync(['new', '--list'], { from: 'user' });
      expect(post).not.toHaveBeenCalled();
      expect(out.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Router: managed accounts first, then your keys');
    } finally {
      out.mockRestore();
    }
  });

  it('sandboxes options --os macos asks for Mac providers and lists Mac sizes smallest first', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      fakeClient.get.mockResolvedValueOnce({
        byokMode: 'first',
        options: [
          { account: 'managed', provider: 'namespace', sizes: [
            // A size this CLI doesn't know, listed first.
            { name: '4xlarge', label: '64 vCPU', rate: { usd: 2.4, per: 'hour' } },
            { name: '2xlarge', label: '16 vCPU', rate: { usd: 0.6, per: 'hour' } },
            { name: 'large', label: '6 vCPU', rate: { usd: 0.2, per: 'hour' } },
            { name: 'xlarge', label: '12 vCPU', rate: null },
          ] },
          { account: 'managed', provider: 'offstage', sizes: [{ name: 'default', label: "the provider's Mac", rate: { usd: 0.3, per: 'hour' } }] },
        ],
      });
      await buildProgram().parseAsync(['sandboxes', 'options', '--os', 'macos'], { from: 'user' });
      expect(fakeClient.get).toHaveBeenLastCalledWith('/api/v1/sandboxes/options', { os: 'macos' });
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      // Columns run large, xlarge, 2xlarge, then the unknown 4xlarge: it never sorts ahead of the rest.
      expect(text).toMatch(/Provider\s+Account\s+large\s+xlarge\s+2xlarge\s+4xlarge/);
      expect(text).toMatch(/namespace\s+managed\s+\$0\.2\/h\s+—\s+\$0\.6\/h\s+\$2\.4\/h/);
      expect(text).toContain('default size $0.3/h');
    } finally {
      out.mockRestore();
    }
  });

  it('sandboxes options refuses an unknown --os before any request', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      fakeClient.get.mockClear();
      await buildProgram().parseAsync(['sandboxes', 'options', '--os', 'beos'], { from: 'user' }).catch(() => undefined);
      expect(fakeClient.get).not.toHaveBeenCalled();
      expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain('--os must be linux, macos or windows');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('new --list with provider names is a usage error and creates nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      post.mockClear();
      await buildProgram().parseAsync(['new', '--vercel', '--list'], { from: 'user' }).catch(() => undefined);
      expect(post).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('create suggests short commands and keeps explicit targeting for --no-use', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create'], { from: 'user' });
      let text = err.mock.calls.map((c) => String(c[0])).join('\n');
      // The newly selected sandbox makes a short command sufficient.
      expect(text).toContain('compute exec echo hello');
      expect(text).toContain('compute destroy');
      expect(out.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('Use it');

      err.mockClear();
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create', '--org', 'team-b', '--no-use'], { from: 'user' });
      text = err.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain(`compute destroy ${ID_A} --org team-b`);

      err.mockClear();
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--no-use'], { from: 'user' });
      expect(err.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('Use it');
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('new preserves an explicit organization and identifies a sandbox hidden by COMPUTE_INSTANCE', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const previous = process.env.COMPUTE_INSTANCE;
    process.env.COMPUTE_INSTANCE = 'b1b2c3d4-e5f6-7890-abcd-ef1234567890';
    try {
      post.mockResolvedValueOnce({ sandbox });
      await buildProgram().parseAsync(['new', '--org', 'team-b'], { from: 'user' });
      const text = err.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain(`compute exec ${ID_A} --org team-b echo hello`);
      expect(text).toContain(`compute destroy ${ID_A} --org team-b`);
    } finally {
      if (previous === undefined) delete process.env.COMPUTE_INSTANCE;
      else process.env.COMPUTE_INSTANCE = previous;
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('create --quiet --json is a usage error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '-q', '--json'], { from: 'user' });
      expect(exit).toHaveBeenCalledWith(1);
      expect(post).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('the compact line shows id, status, provider, size, rate', async () => {
    fakeClient.get.mockResolvedValueOnce({ sandbox });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'get', ID_A], { from: 'user' });
      const line1 = String(out.mock.calls[0]?.[0]);
      expect(line1).toContain(ID_A);
      expect(line1).toContain('running');
      expect(line1).toContain('e2b');
      expect(line1).toContain('medium');
      expect(line1).toContain('$0.12/h');
      expect(String(out.mock.calls[1]?.[0])).toContain('label: my-app');
    } finally {
      out.mockRestore();
    }
  });

  it('the compact line says macOS for a Mac, and nothing extra for Linux', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      fakeClient.get.mockResolvedValueOnce({ sandbox: { ...sandbox, os: 'macos' } });
      await buildProgram().parseAsync(['sandboxes', 'get', ID_A], { from: 'user' });
      expect(String(out.mock.calls[0]?.[0])).toMatch(/e2b · market · macOS {2}medium/);
      out.mockClear();
      fakeClient.get.mockResolvedValueOnce({ sandbox: { ...sandbox, os: 'linux' } });
      await buildProgram().parseAsync(['sandboxes', 'get', ID_A], { from: 'user' });
      expect(String(out.mock.calls[0]?.[0])).not.toContain('macOS');
    } finally {
      out.mockRestore();
    }
  });

  it('spawn -q prints only the job ID', async () => {
    post.mockResolvedValueOnce({ process: proc });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'spawn', ID_A, '-q', '--', 'npm', 'start'], { from: 'user' });
      expect(out.mock.calls.map((c) => String(c[0]))).toEqual(['j1']);
    } finally {
      out.mockRestore();
    }
  });
});

describe('run', () => {
  beforeEach(async () => {
    post.mockReset();
    fakeClient.del.mockReset();
    fakeClient.get.mockReset();
    process.env.BENCHSDK_STATE_DIR = '/tmp/cli-state-test';
    const { _resetStateFileForTests } = await import('../current-instance.js');
    _resetStateFileForTests();
  });

  it('run -- cmd creates, spawns, waits, destroys — exit code passes through', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === '/api/v1/sandboxes') return { sandbox };
      if (path.endsWith('/processes')) return { process: proc };
      if (path.endsWith('/wait')) return { process: { ...EXITED, exitCode: 1 } };
      return {};
    });
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed' } });
    const prev = process.exitCode;
    await buildProgram().parseAsync(['sandboxes', 'run', '--', 'false'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', {});
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/processes`, { command: `'false'` });
    expect(fakeClient.del).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}`);
    expect(process.exitCode).toBe(1);
    process.exitCode = prev;
  });

  it('run JSON emits output frames and a summary with confirmed teardown and settled cost', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === '/api/v1/sandboxes') return { sandbox };
      if (path.endsWith('/processes')) return { process: proc };
      if (path.endsWith('/wait')) return { process: { ...EXITED, stdout: 'hello', stderr: 'warning' } };
      return {};
    });
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed', cost: { ...sandbox.cost, settled: true } } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const previous = process.exitCode;
    try {
      await buildProgram().parseAsync(['run', '--json', 'echo', 'hello'], { from: 'user' });
      expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        { type: 'stdout', data: 'hello' }, { type: 'stderr', data: 'warning' },
        { type: 'summary', sandboxId: ID_A, jobId: 'j1', exitCode: 0, elapsedSeconds: expect.any(Number), provider: 'e2b', deleted: true, kept: false, costUsd: 0.002 },
      ]);
    } finally { log.mockRestore(); process.exitCode = previous; }
  });

  it('does not claim successful cleanup when the API does not confirm destruction', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === '/api/v1/sandboxes') return { sandbox };
      if (path.endsWith('/processes')) return { process: proc };
      return { process: EXITED };
    });
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, destroyError: 'provider unavailable' } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.exitCode;
    try {
      await buildProgram().parseAsync(['run', 'true'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      const text = err.mock.calls.flat().join(' ');
      expect(text).toContain('cleanup unconfirmed');
      expect(text).not.toContain(ID_A + ' deleted');
      expect(text).not.toContain('$0.002');
    } finally { err.mockRestore(); process.exitCode = previous; }
  });

  it.each(['kill', 'wait'])('exposes root %s with implicit sandbox resolution', async (name) => {
    const { setCurrentInstance, orgKey } = await import('../current-instance.js');
    setCurrentInstance(ID_A, orgKey({}));
    post.mockResolvedValueOnce({ process: EXITED });
    const previous = process.exitCode;
    try {
      await buildProgram().parseAsync([name, 'j1'], { from: 'user' });
      expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/processes/j1/${name}`, {});
    } finally { process.exitCode = previous; }
  });

  it('run -d detaches: no wait, no destroy, summary printed', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === '/api/v1/sandboxes') return { sandbox };
      if (path.endsWith('/processes')) return { process: proc };
      throw new Error('unexpected ' + path);
    });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'run', '-d', '--timeout-ms', '3600000', '--', 'sleep', '600'], { from: 'user' });
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('job j1');
      expect(text).toContain('instance timeout: 1h');
      // Full ids in the header and every hint (COMPUTE_INSTANCE/pick-proof).
      expect(text).toContain(`instance ${ID_A}`);
      expect(out.mock.calls.map((c) => String(c[0]))).toContain(`  destroy:  compute instances destroy ${ID_A}`);
      expect(out.mock.calls.map((c) => String(c[0]))).toContain(`  follow:   compute instances logs ${ID_A} j1`);
      expect(text).not.toContain('\u2026');
      expect(fakeClient.del).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    const { readFileCurrent, orgKey } = await import('../current-instance.js');
    expect(readFileCurrent(orgKey({}))).toBe(ID_A);
  });

  it('run --keep waits, does not destroy, becomes current', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === '/api/v1/sandboxes') return { sandbox };
      if (path.endsWith('/processes')) return { process: proc };
      if (path.endsWith('/wait')) return { process: EXITED };
      return {};
    });
    await buildProgram().parseAsync(['sandboxes', 'run', '--keep', '--', 'true'], { from: 'user' });
    expect(fakeClient.del).not.toHaveBeenCalled();
    const { readFileCurrent, orgKey } = await import('../current-instance.js');
    expect(readFileCurrent(orgKey({}))).toBe(ID_A);
  });

  it('run --keep destroys the instance when the wait fails', async () => {
    post.mockImplementation(async (path: string) => {
      if (path === '/api/v1/sandboxes') return { sandbox };
      if (path.endsWith('/processes')) return { process: proc };
      if (path.endsWith('/wait')) throw new Error('connection dropped');
      return {};
    });
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed' } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'run', '--keep', '--', 'true'], { from: 'user' });
      expect(exit).toHaveBeenCalledWith(1);
      expect(fakeClient.del).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}`);
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
    const { readFileCurrent, orgKey } = await import('../current-instance.js');
    expect(readFileCurrent(orgKey({}))).toBeUndefined();
  });

  it('logs <uuid-job> resolves the implicit instance', async () => {
    const { setCurrentInstance, orgKey } = await import('../current-instance.js');
    setCurrentInstance(ID_A, orgKey({}));
    const JOB_UUID = 'f1e2d3c4-b5a6-7890-aaaa-bbbbccccdddd';
    fakeClient.get.mockResolvedValueOnce({ process: { ...proc, jobId: JOB_UUID, status: 'exited', exitCode: 0 } });
    await buildProgram().parseAsync(['sandboxes', 'logs', JOB_UUID], { from: 'user' });
    expect(fakeClient.get).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/processes/${JOB_UUID}`);
  });

  it('snapshot-delete <snapshotId> on the implicit instance prints the resolved id', async () => {
    const { setCurrentInstance, orgKey } = await import('../current-instance.js');
    setCurrentInstance(ID_A, orgKey({}));
    const SNAP = 'snap-123';
    fakeClient.del.mockResolvedValueOnce({ ok: true });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'snapshot-delete', SNAP], { from: 'user' });
      expect(fakeClient.del).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/snapshots/${SNAP}`);
      expect(out.mock.calls.map((c) => String(c[0]))).toContain(`deleted snapshot ${SNAP}`);
    } finally {
      out.mockRestore();
    }
  });

  it('run --keep -d is a usage error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'run', '--keep', '-d', '--', 'true'], { from: 'user' });
      expect(exit).toHaveBeenCalledWith(1);
      expect(post).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
  });
});

describe('serve', () => {
  const TMP = '/tmp/cli-state-test';
  beforeEach(() => {
    post.mockReset();
    fakeClient.get.mockReset();
    process.env.BENCHSDK_STATE_DIR = TMP;
  });

  function mockServe(ports: { port: number; address: string; public: boolean }[], url = 'https://3000-x.dev'): void {
    post.mockImplementation(async (path: string) =>
      path.endsWith('/processes') ? { process: proc } : {},
    );
    fakeClient.get.mockImplementation(async (path: string) => {
      if (path.includes('/ports')) return { ports, waited: true, found: ports.length > 0 };
      if (path.includes('/urls')) return { url };
      return { process: proc };
    });
  }

  it('waits for the port then prints the URL and job footer', async () => {
    mockServe([{ port: 3000, address: '0.0.0.0', public: true }]);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(
        ['sandboxes', 'serve', ID_A, '--port', '3000', '--', 'python3', '-m', 'http.server', '3000'],
        { from: 'user' },
      );
      expect(fakeClient.get).toHaveBeenCalledWith(
        expect.stringContaining(`/api/v1/sandboxes/${ID_A}/ports?wait=3000`),
      );
      expect(out.mock.calls.map((c) => String(c[0]))).toContain('https://3000-x.dev');
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('-q prints only the URL', async () => {
    mockServe([{ port: 3000, address: '0.0.0.0', public: true }]);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(
        ['sandboxes', 'serve', ID_A, '--port', '3000', '-q', '--', 'python3', '-m', 'http.server', '3000'],
        { from: 'user' },
      );
      expect(out.mock.calls.map((c) => String(c[0]))).toEqual(['https://3000-x.dev']);
    } finally {
      out.mockRestore();
    }
  });

  it('fails with the bind hint when the port is loopback-only', async () => {
    mockServe([{ port: 3000, address: '127.0.0.1', public: false }]);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(
        ['sandboxes', 'serve', ID_A, '--port', '3000', '--', 'python3', '-m', 'http.server', '3000', '--bind', '127.0.0.1'],
        { from: 'user' },
      );
      const text = err.mock.calls.map((c) => String(c[0])).join('');
      expect(text).toContain('127.0.0.1 only');
      expect(text).toContain('0.0.0.0');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('fails with the exit code when the server dies first', async () => {
    post.mockImplementation(async (path: string) =>
      path.endsWith('/processes') ? { process: proc } : {},
    );
    fakeClient.get.mockImplementation(async (path: string) => {
      if (path.includes('/ports')) return { ports: [], waited: true, found: false };
      return { process: { ...EXITED, exitCode: 2, stdout: 'traceback\n' } };
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(
        ['sandboxes', 'serve', ID_A, '--port', '3000', '--', 'python3', 'bad.py'],
        { from: 'user' },
      );
      const text = err.mock.calls.map((c) => String(c[0])).join('');
      expect(text).toContain('exited (code 2)');
      expect(text).toContain('traceback');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
  });

  it('fails instead of printing a URL when the port is owned by a stale listener', async () => {
    mockServe([{ port: 3000, address: '0.0.0.0', public: true }]);
    fakeClient.get.mockImplementation(async (path: string) => {
      if (path.includes('/ports')) return { ports: [{ port: 3000, address: '0.0.0.0', public: true }] };
      return { process: { ...EXITED, exitCode: 1 } };
    });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(
        ['sandboxes', 'serve', ID_A, '--port', '3000', '--', 'python3', 'bad.py'],
        { from: 'user' },
      );
      expect(exit).toHaveBeenCalledWith(1);
      expect(out.mock.calls.map((c) => String(c[0])).join('')).not.toContain('https://3000');
    } finally {
      out.mockRestore();
      exit.mockRestore();
    }
  });

  it('strips control characters from the printed URL', async () => {
    mockServe([{ port: 3000, address: '0.0.0.0', public: true }], 'https://3000-x.dev[2K[1G.evil');
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(
        ['sandboxes', 'serve', ID_A, '--port', '3000', '-q', '--', 'python3', '-m', 'http.server', '3000'],
        { from: 'user' },
      );
      const printed = String(out.mock.calls[0]?.[0]);
      expect(printed).not.toContain('');
      expect(printed).toContain('�');
      expect(printed).toContain('https://3000-x.dev');
    } finally {
      out.mockRestore();
    }
  });
});

describe('cp', () => {
  const TMP = '/tmp/cli-cp-test';
  let fetchCalls: { url: string; init?: RequestInit }[];

  beforeEach(async () => {
    post.mockReset();
    fakeClient.get.mockReset();
    process.env.BENCHSDK_STATE_DIR = TMP;
    delete process.env.COMPUTE_INSTANCE;
    const { _resetStateFileForTests } = await import('../current-instance.js');
    _resetStateFileForTests();
    const fs = await import('node:fs');
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(`${TMP}/src/nested`, { recursive: true });
    fs.writeFileSync(`${TMP}/src/nested/hello.txt`, 'hi');
    post.mockImplementation(async (p: string, body: unknown) => {
      if (p.endsWith('/transfers')) {
        return (body as { direction: string }).direction === 'upload'
          ? { transferId: 't1', uploadUrl: 'https://storage.example/put/t1', expiresAt: 'x' }
          : { transferId: 't2', downloadUrl: 'https://storage.example/get/t2', expiresAt: 'x', bytes: 100, files: 3 };
      }
      if (p.includes('/complete')) return { path: '/app', bytes: 12, files: 3 };
      return {};
    });
    fetchCalls = [];
  });

  it('local → id:/path tars, PUTs, and completes the transfer', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init });
      // drain the PUT body so the stream completes
      const body = init?.body as ReadableStream | undefined;
      if (body?.getReader) { const r = body.getReader(); while (!(await r.read()).done) { /* drain */ } }
      return new Response('ok');
    }));
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'cp', `${TMP}/src`, `${ID_A}:/app`], { from: 'user' });
      expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/transfers`, { direction: 'upload', path: '/app' });
      expect(fetchCalls[0].url).toBe('https://storage.example/put/t1');
      expect(fetchCalls[0].init?.method).toBe('PUT');
      expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/transfers/t1/complete`, {});
      expect(out.mock.calls.map((c) => String(c[0])).join('')).toContain('copied 3 files (12 B) → a1b2…:/app');
    } finally {
      out.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('id:/path → local downloads and extracts under the local dir', async () => {
    const fs = await import('node:fs');
    const tar = await import('tar');
    const tb = `${TMP}/t.tar.gz`;
    await tar.create({ gzip: true, file: tb, cwd: TMP }, ['src']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(fs.readFileSync(tb))));
    try {
      await buildProgram().parseAsync(['sandboxes', 'cp', `${ID_A}:/app/src`, `${TMP}/out`], { from: 'user' });
      expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}/transfers`, { direction: 'download', path: '/app/src' });
      expect(fs.readFileSync(`${TMP}/out/src/nested/hello.txt`, 'utf8')).toBe('hi');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it(':/path uses the current instance', async () => {
    process.env.COMPUTE_INSTANCE = ID_B;
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      const body = init?.body as ReadableStream | undefined;
      if (body?.getReader) { const r = body.getReader(); while (!(await r.read()).done) { /* drain */ } }
      return new Response('ok');
    }));
    try {
      await buildProgram().parseAsync(['sandboxes', 'cp', `${TMP}/src`, ':/app'], { from: 'user' });
      expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_B}/transfers`, { direction: 'upload', path: '/app' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects two remote sides and -q prints nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'cp', `${ID_A}:/a`, `${ID_B}:/b`], { from: 'user' });
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      err.mockRestore();
      exit.mockRestore();
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (_u: unknown, init?: RequestInit) => {
      const body = init?.body as ReadableStream | undefined;
      if (body?.getReader) { const r = body.getReader(); while (!(await r.read()).done) { /* drain */ } }
      return new Response('ok');
    }));
    try {
      await buildProgram().parseAsync(['sandboxes', 'cp', `${TMP}/src`, `${ID_A}:/app`, '-q'], { from: 'user' });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('root sandbox commands', () => {
  beforeEach(() => {
    post.mockReset();
    post.mockResolvedValue({ commandId: 'c1', exitCode: 0, stdout: 'hello\n', stderr: '', durationMs: 1 });
  });

  it.each(['exec', 'instances exec', 'sandboxes exec', 'sbx exec'])('%s forwards remote flags without a separator', async (path) => {
    await buildProgram().parseAsync([...path.split(' '), 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'node', '-v'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', {
      command: "'node' '-v'",
    }, { responseTimeoutMs: 820_000 });
  });

  it('uses the selected sandbox for compute exec echo hello', async () => {
    const previous = process.env.COMPUTE_INSTANCE;
    process.env.COMPUTE_INSTANCE = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    try {
      await buildProgram().parseAsync(['exec', 'echo', 'hello'], { from: 'user' });
      expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', {
        command: "'echo' 'hello'",
      }, { responseTimeoutMs: 820_000 });
    } finally {
      if (previous === undefined) delete process.env.COMPUTE_INSTANCE;
      else process.env.COMPUTE_INSTANCE = previous;
    }
  });

  it('retains root remote-command JSON and exit status', async () => {
    post.mockResolvedValue({ commandId: 'c1', exitCode: 7, stdout: '', stderr: 'failed', durationMs: 1 });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const previous = process.exitCode;
    try {
      await buildProgram().parseAsync(['exec', '--json', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '--', 'false'], { from: 'user' });
      expect(write.mock.calls.map(([text]) => String(text)).join('')).toContain('"exitCode": 7');
      expect(process.exitCode).toBe(7);
    } finally {
      write.mockRestore();
      process.exitCode = previous;
    }
  });
});

describe('exec shell and background syntax', () => {
  beforeEach(() => { post.mockReset(); });

  it.each(['exec', 'instances exec', 'sandboxes exec', 'sbx exec'])('%s accepts a quoted shell command', async (path) => {
    post.mockResolvedValue({ commandId: 'c1', exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1 });
    await buildProgram().parseAsync([...path.split(' '), 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'echo hello && echo world'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', { command: 'echo hello && echo world' }, { responseTimeoutMs: 820_000 });
  });

  it('accepts --detach after an ID and preserves cwd and environment', async () => {
    post.mockResolvedValue({ process: proc });
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await buildProgram().parseAsync(['exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '--detach', '--json', '--cwd', '/app', '-e', 'PORT=3000', 'npm run dev'], { from: 'user' });
      expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/processes', {
        command: 'npm run dev', cwd: '/app', env: { PORT: '3000' },
      });
      expect(JSON.parse(String(out.mock.calls[0][0]))).toEqual(proc);
    } finally { out.mockRestore(); }
  });

  it('passes --stream and --detach through when they belong to the remote command', async () => {
    post.mockResolvedValue({ commandId: 'c1', exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1 });
    await buildProgram().parseAsync(['exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', 'node', '--stream', '--detach'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', { command: "'node' '--stream' '--detach'" }, { responseTimeoutMs: 820_000 });
  });

  it('parses --timeout in seconds before a remote command', async () => {
    post.mockResolvedValue({ commandId: 'c1', exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1 });
    await buildProgram().parseAsync(['exec', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '--timeout', '120', '--', 'npm', 'test'], { from: 'user' });
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/a1b2c3d4-e5f6-7890-abcd-ef1234567890/commands', { command: "'npm' 'test'", timeoutMs: 120000 }, { responseTimeoutMs: 820_000 });
  });

  it('follows a long command with a sandbox-side deadline', async () => {
    post.mockResolvedValueOnce({ process: proc }).mockResolvedValueOnce({ process: EXITED });
    await buildProgram().parseAsync(['exec', ID_A, '--timeout', '900', 'npm test'], { from: 'user' });
    expect(post).toHaveBeenNthCalledWith(1, `/api/v1/sandboxes/${ID_A}/processes`, {
      command: 'npm test', timeoutMs: 902_000,
    });
    expect(post.mock.calls[1][0]).toBe(`/api/v1/sandboxes/${ID_A}/processes/${proc.jobId}/wait`);
  });
});

describe('create --dry-run', () => {
  const plan = {
    ok: true,
    providerOrder: ['managed/daytona', 'e2b'],
    orderType: 'limit',
    placement: { source: 'house', provider: 'daytona', region: 'us-east', size: 'medium', box: { provider: 'daytona', sizeName: 'medium' } },
    rate: { usd: 0.1, per: 'hour' },
    estimatedCostUsd: 0.05,
    requiredHoldUsd: 0.05,
    creditBalanceUsd: 25,
    walk: [
      { entry: 'managed/daytona', provider: 'daytona', region: 'us-east', account: 'house', verdict: 'places' },
      { entry: 'e2b', provider: 'e2b', region: null, account: 'own-key', verdict: 'skipped', reason: 'cooling down' },
    ],
    cooling: ['e2b'],
    pool: { eligible: true, banked: 2 },
  };
  const refused = {
    ok: false,
    reason: 'insufficient_credits',
    providerOrder: ['managed/daytona'],
    orderType: 'limit',
    requiredHoldUsd: 5,
    creditBalanceUsd: 1,
    topUpPath: '/billing',
    walk: [{ entry: 'managed/daytona', provider: 'daytona', region: null, account: 'house', verdict: 'skipped', reason: 'insufficient_credits' }],
    cooling: [],
    pool: { eligible: false, banked: 0 },
  };
  let previousExitCode: typeof process.exitCode;

  beforeEach(async () => {
    post.mockReset();
    fakeClient.get.mockReset();
    previousExitCode = process.exitCode;
    process.env.BENCHSDK_STATE_DIR = '/tmp/cli-state-test';
    const { _resetStateFileForTests } = await import('../current-instance.js');
    _resetStateFileForTests();
  });
  afterEach(() => { process.exitCode = previousExitCode; });

  it('posts the create body plus dryRun: true and creates nothing', async () => {
    post.mockResolvedValue({ dryRun: true, plan });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run', '--provider', 'daytona', '--size', 'large', '--label', 'x', '--timeout-ms', '60000'], { from: 'user' });
      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { only: ['daytona'], size: 'large', label: 'x', timeoutMs: 60000, dryRun: true });
      // No placement preview: the plan is the preview.
      expect(fakeClient.get).not.toHaveBeenCalled();
      const { readFileCurrent, orgKey } = await import('../current-instance.js');
      expect(readFileCurrent(orgKey({}))).toBeUndefined();

      await buildProgram().parseAsync(['new', 'e2b', '--managed', '--dry-run'], { from: 'user' });
      expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { only: ['e2b'], byok: 'off', dryRun: true });
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('prints where it would land, the billing, the walk, cooling and pool', async () => {
    post.mockResolvedValueOnce({ dryRun: true, plan: { ...plan, replay: { sandboxId: ID_A, status: 'running' } } });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('daytona (us-east) · managed · medium');
      expect(text).toMatch(/Rate\s+\$0\.1\/hr/);
      expect(text).toContain('$0.05 held for the timeout of your $25.00 balance');
      expect(text).toMatch(/Estimate\s+\$0\.05/);
      expect(text).toMatch(/managed\/daytona\s+managed\s+places us-east/);
      expect(text).toMatch(/e2b\s+BYOK\s+skipped — cooling down/);
      expect(text).toMatch(/Cooling\s+e2b/);
      expect(text).toMatch(/Pool\s+eligible \(2 banked\)/);
      expect(text).toContain(`already created ${ID_A} (running)`);
      expect(text).toContain('nothing was created');
      expect(process.exitCode ?? 0).toBe(0);
    } finally { out.mockRestore(); }
  });

  it('prints how a shared strategy spreads creates across managed accounts', async () => {
    const houseSpread = { strategy: 'auto', accounts: [{ provider: 'daytona', region: null, rate: { usd: 0.0001, per: 'second' }, share: 0.667 }, { provider: 'e2b', region: null, share: 0.333 }] };
    post.mockResolvedValueOnce({ dryRun: true, plan: { ...plan, houseSpread } });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toMatch(/Spread\s+each create picks a managed account by weight \(auto\): daytona 67% at \$0\.36\/h, e2b 33%$/m);
      out.mockClear();
      post.mockResolvedValueOnce({ dryRun: true, plan });
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      expect(out.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('Spread');
    } finally { out.mockRestore(); }
  });

  it('strips terminal control sequences from every server string it prints', async () => {
    const evil = (s: string) => `${s}\u001b[2J\u001b]52;c;cHdu\u0007\u009b31m`;
    const hostile = {
      ...plan,
      orderType: evil('limit'),
      maxPrice: { usd: 0.5, per: 'hour' },
      placement: { source: evil('house'), provider: evil('daytona'), region: evil('us-east'), size: evil('medium'), box: { provider: evil('daytona'), sizeName: evil('medium') } },
      walk: [{ entry: evil('managed/daytona'), provider: evil('daytona'), region: evil('us-east'), account: evil('house'), verdict: evil('places'), reason: evil('why') }],
      cooling: [evil('e2b')],
      replay: { sandboxId: evil(ID_A), status: evil('running') },
      houseSpread: { strategy: evil('auto'), accounts: [{ provider: evil('daytona'), region: evil('us-east'), share: 1 }] },
    };
    const refusedHostile = { ...refused, reason: evil('weird_reason'), topUpPath: evil('/billing'), providerOrder: [evil('managed/daytona')], walk: [] };
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      post.mockResolvedValueOnce({ dryRun: true, plan: hostile });
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      post.mockResolvedValueOnce({ dryRun: true, plan: { ...refusedHostile, reason: 'insufficient_credits' } });
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      post.mockResolvedValueOnce({ dryRun: true, plan: refusedHostile });
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('daytona');
      expect(text).toContain('/billing');
      expect(text).toContain('weird_reason');
      expect(text).not.toContain('\u001b[2J');
      expect(text).not.toContain('\u001b]');
      expect(text).not.toContain('\u0007');
      expect(text).not.toContain('\u009b');
    } finally { out.mockRestore(); }
  });
  it('a plan that cannot place prints the refusal and exits 1', async () => {
    post.mockResolvedValueOnce({ dryRun: true, plan: refused });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      const text = out.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('nowhere — not enough ComputeSDK credit for the hold (need $5.00, have $1.00)');
      expect(text).toMatch(/Top up\s+\/billing/);
      expect(text).toMatch(/Pool\s+not eligible/);
      expect(process.exitCode).toBe(1);
    } finally { out.mockRestore(); }
  });

  it('--json prints the plan itself, and still exits 1 when it cannot place', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      post.mockResolvedValueOnce({ dryRun: true, plan });
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run', '--json'], { from: 'user' });
      expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual(plan);
      expect(process.exitCode ?? 0).toBe(0);
      post.mockResolvedValueOnce({ dryRun: true, plan: refused });
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run', '--json'], { from: 'user' });
      expect(JSON.parse(String(write.mock.calls[1][0]))).toEqual(refused);
      expect(process.exitCode).toBe(1);
    } finally { write.mockRestore(); }
  });

  it('--dry-run with --quiet is a usage error and sends nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run', '-q'], { from: 'user' });
      expect(post).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
    } finally { err.mockRestore(); exit.mockRestore(); }
  });
});

describe('create --dry-run on a server without dry runs', () => {
  beforeEach(() => {
    post.mockReset();
    fakeClient.del.mockReset();
  });

  it('destroys the sandbox it created, prints why, and exits 1', async () => {
    post.mockResolvedValueOnce({ sandbox });
    fakeClient.del.mockResolvedValueOnce({ sandbox: { ...sandbox, status: 'destroyed' } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['sandboxes', 'create', '--dry-run'], { from: 'user' });
      expect(fakeClient.del).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID_A}`);
      expect(err.mock.calls.flat().join(' ')).toContain(`This server does not support dry runs; the sandbox it created (${ID_A}) was destroyed`);
      expect(exit).toHaveBeenCalledWith(1);
    } finally { err.mockRestore(); exit.mockRestore(); }
  });

  it('reports a failed cleanup with the reason', async () => {
    post.mockResolvedValueOnce({ sandbox });
    fakeClient.del.mockRejectedValueOnce(new Error('network down'));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await buildProgram().parseAsync(['new', '--dry-run', '--json'], { from: 'user' });
      const envelope = JSON.parse(String(write.mock.calls[0][0]));
      expect(envelope.error).toMatchObject({
        code: 'dry_run_unsupported',
        message: `This server does not support dry runs; the sandbox it created (${ID_A}) could not be destroyed: network down`,
      });
      expect(exit).toHaveBeenCalledWith(1);
    } finally { write.mockRestore(); exit.mockRestore(); }
  });
});
