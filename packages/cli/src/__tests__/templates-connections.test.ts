import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();
const del = vi.fn();
const fakeClient = { get, post, patch, del };
const clientMock = vi.fn(async () => fakeClient);

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: clientMock };
});

vi.mock('../onboarding.js', () => ({
  creationClient: vi.fn(async () => fakeClient),
}));

const { inheritParentOptions } = await import('../option-inheritance.js');
const { registerSandboxesCommands } = await import('../sandboxes.js');
const { parseConnectionFlag, resolveScriptInput } = await import('../templates-connections.js');

function buildProgram(): Command {
  const program = inheritParentOptions(new Command().enablePositionalOptions().passThroughOptions().exitOverride());
  registerSandboxesCommands(program);
  return program;
}

const sampleTemplate = {
  id: 'tpl-1',
  slug: 'my-pi',
  name: 'My Pi',
  description: 'Pi agent sandbox',
  builtIn: false,
  baseImage: null,
  size: 'medium',
  timeoutMs: null,
  modules: ['pi', 'node'],
  setupScript: null,
  ports: [3000],
  secretNames: [],
  connections: [{ id: 'openrouter' }],
  env: { NODE_ENV: 'development' },
  requiredCapabilities: [],
  persistent: false,
  specHash: 'hash1',
  cachedSnapshotId: null,
  cachedSnapshotOwned: true,
  cacheReady: false,
  cacheStatus: 'none' as const,
  cacheError: null,
  warmPoolTarget: 0,
  warmPoolMaxIdleMs: 3_600_000,
  warmPoolMinBalanceMicroUsd: null,
  warmPoolBanked: 0,
  createdAt: '2026-12-23T00:00:00Z',
  updatedAt: '2026-12-23T00:00:00Z',
};

const sampleSandbox = {
  id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  label: null,
  provider: 'e2b',
  providerSandboxId: 'e2b-1',
  status: 'running',
  placementAttempts: [],
  commandCount: 0,
  secrets: [],
  requestedImage: null,
  image: null,
  createdAt: '2026-12-23T00:00:00Z',
  lastCommandAt: null,
  destroyedAt: null,
  destroyError: null,
  timeoutMs: 1_800_000,
  placement: { source: 'house', size: 'medium', rate: { usd: 0.1, per: 'hour' } },
  cost: { rate: null, runtimeSeconds: 0, costUsd: null, settled: false },
  attach: null,
};

describe('parseConnectionFlag and resolveScriptInput', () => {
  it('parses bare gateway ids and id:model pairs', () => {
    expect(parseConnectionFlag('openrouter')).toEqual({ id: 'openrouter' });
    expect(parseConnectionFlag('anthropic:claude-sonnet-4-6')).toEqual({
      id: 'anthropic',
      model: 'claude-sonnet-4-6',
    });
    expect(() => parseConnectionFlag('')).toThrow('--connection cannot be empty');
    expect(() => parseConnectionFlag('anthropic:')).toThrow('must be "<id>" or "<id>:<model>"');
  });

  it('reads setup scripts from @file paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'compute-setup-'));
    try {
      const file = join(dir, 'setup.sh');
      writeFileSync(file, '#!/bin/sh\necho hi\n');
      expect(resolveScriptInput('echo inline')).toBe('echo inline');
      expect(resolveScriptInput(`@${file}`)).toBe('#!/bin/sh\necho hi\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI compose flags on create / new', () => {
  let logSpy: { mockRestore(): void };
  let errSpy: { mockRestore(): void };

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    patch.mockReset();
    del.mockReset();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    get.mockResolvedValue({ quote: { ok: false, reason: 'skip' } });
    post.mockResolvedValue({ sandbox: sampleSandbox, promptProcessId: 'proc-123' });
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('forwards --template, --module, --connection, --repo, --prompt, --setup-script on compute new', async () => {
    await buildProgram().parseAsync(
      [
        'new',
        '--no-use',
        '--template', 'pi',
        '--module', 'pi',
        '--module', 'node',
        '--connection', 'openrouter',
        '--connection', 'anthropic:claude-sonnet-4-6',
        '--repo', 'computesdk/computesdk',
        '--prompt', 'Fix the bug',
        '--setup-script', 'npm ci',
      ],
      { from: 'user' },
    );

    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', expect.objectContaining({
      template: 'pi',
      modules: ['pi', 'node'],
      connections: [{ id: 'openrouter' }, { id: 'anthropic', model: 'claude-sonnet-4-6' }],
      repos: ['computesdk/computesdk'],
      prompt: 'Fix the bug',
      setupScript: 'npm ci',
    }));

    const out = (logSpy as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join('\n');
    expect(out).toContain(`compute logs ${sampleSandbox.id} proc-123 -f`);
  });

  it('sanitizes control characters in promptProcessId output', async () => {
    post.mockResolvedValueOnce({
      sandbox: sampleSandbox,
      promptProcessId: 'proc-\x1b]52;c;evil\x07\x1b[31m99',
    });

    await buildProgram().parseAsync(['new', '--no-use', '--prompt', 'hello'], { from: 'user' });
    const out = (logSpy as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join('\n');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('\x07');
    expect(out).toContain('proc-\ufffd]52;c;evil\ufffd\ufffd[31m99');
  });
});

describe('CLI templates and connections commands (nested and top-level)', () => {
  let logSpy: { mockRestore(): void };

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    patch.mockReset();
    del.mockReset();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('lists templates via top-level `compute templates list` and nested `compute instances templates ls`', async () => {
    get.mockResolvedValue({ starters: [{ ...sampleTemplate, id: 'starter:pi', slug: 'pi', builtIn: true }], templates: [sampleTemplate] });

    await buildProgram().parseAsync(['templates', 'list'], { from: 'user' });
    await buildProgram().parseAsync(['instances', 'templates', 'ls', '-q'], { from: 'user' });

    expect(get).toHaveBeenNthCalledWith(1, '/api/v1/sandbox-templates');
    expect(get).toHaveBeenNthCalledWith(2, '/api/v1/sandbox-templates');
  });

  it('creates, updates, builds, and deletes a template', async () => {
    post.mockResolvedValueOnce({ template: sampleTemplate });
    await buildProgram().parseAsync(
      [
        'templates', 'create', 'my-pi',
        '--name', 'My Pi',
        '--module', 'pi',
        '--module', 'node',
        '--connection', 'openrouter',
        '--port', '3000',
        '-e', 'NODE_ENV=development',
        '--warm-pool', '2',
      ],
      { from: 'user' },
    );
    expect(post).toHaveBeenCalledWith('/api/v1/sandbox-templates', {
      slug: 'my-pi',
      name: 'My Pi',
      modules: ['pi', 'node'],
      connections: [{ id: 'openrouter' }],
      ports: [3000],
      env: { NODE_ENV: 'development' },
      warmPoolTarget: 2,
    });

    patch.mockResolvedValueOnce({ template: { ...sampleTemplate, name: 'My Pi v2' } });
    await buildProgram().parseAsync(['templates', 'update', 'my-pi', '--name', 'My Pi v2'], { from: 'user' });
    expect(patch).toHaveBeenCalledWith('/api/v1/sandbox-templates/my-pi', { name: 'My Pi v2' });

    post.mockResolvedValueOnce({ template: { ...sampleTemplate, cacheStatus: 'building' } });
    await buildProgram().parseAsync(['templates', 'build', 'my-pi'], { from: 'user' });
    expect(post).toHaveBeenLastCalledWith('/api/v1/sandbox-templates/my-pi/build', {});

    del.mockResolvedValueOnce({ deleted: true, id: 'tpl-1' });
    await buildProgram().parseAsync(['templates', 'delete', 'my-pi'], { from: 'user' });
    expect(del).toHaveBeenCalledWith('/api/v1/sandbox-templates/my-pi');
  });

  it('lists connections via top-level `compute connections` and nested `compute instances connections list`', async () => {
    get.mockResolvedValue({
      gateways: [{ id: 'openrouter', name: 'OpenRouter', connected: true, plan: false, wires: ['chat'], defaultModels: ['anthropic/claude-sonnet-4-6'] }],
      subscriptions: [{ id: 'claude', name: 'Claude', connected: false, account: null }],
      github: { connected: true, repoCount: 1, repos: ['computesdk/computesdk'] },
    });

    await buildProgram().parseAsync(['connections'], { from: 'user' });
    await buildProgram().parseAsync(['instances', 'connections', 'list', '-q'], { from: 'user' });

    expect(get).toHaveBeenNthCalledWith(1, '/api/v1/sandboxes/connections');
    expect(get).toHaveBeenNthCalledWith(2, '/api/v1/sandboxes/connections');
  });

  it('supports clearing list and map fields on templates update', async () => {
    patch.mockResolvedValueOnce({ template: { ...sampleTemplate, modules: [], connections: [], secretNames: [], ports: [], env: {} } });
    await buildProgram().parseAsync(
      [
        'templates', 'update', 'my-pi',
        '--clear-modules',
        '--clear-connections',
        '--clear-secrets',
        '--clear-ports',
        '--clear-env',
      ],
      { from: 'user' },
    );
    expect(patch).toHaveBeenCalledWith('/api/v1/sandbox-templates/my-pi', {
      modules: [],
      connections: [],
      secretNames: [],
      ports: [],
      env: {},
    });
  });

  it('times out cleanly when templates build --wait exceeds --wait-timeout', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      post.mockResolvedValueOnce({ template: { ...sampleTemplate, cacheStatus: 'building' } });
      get.mockResolvedValue({ template: { ...sampleTemplate, cacheStatus: 'building' } });

      await buildProgram().parseAsync(
        ['templates', 'build', 'my-pi', '--wait', '--wait-timeout', '20ms'],
        { from: 'user' },
      );

      expect(exitSpy).toHaveBeenCalledWith(1);
      const errOut = errSpy.mock.calls.flat().join('\n');
      expect(errOut).toContain('still building after 20ms');
    } finally {
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('strips ANSI and OSC control sequences from server strings across templates and connections renderers', async () => {
    const osc = '\x1b]52;c;cHduZWQ=\x07';
    const csi = '\x1b[31m';
    const taintedTemplate = {
      ...sampleTemplate,
      id: `tpl-${osc}1`,
      slug: `slug-${osc}pi`,
      size: `large${csi}`,
      cacheStatus: `ready${osc}` as unknown as 'ready',
    };

    get.mockResolvedValueOnce({ starters: [], templates: [taintedTemplate] });
    await buildProgram().parseAsync(['templates', 'list'], { from: 'user' });

    get.mockResolvedValueOnce({ starters: [], templates: [taintedTemplate] });
    await buildProgram().parseAsync(['templates', 'list', '-q'], { from: 'user' });

    post.mockResolvedValueOnce({ template: taintedTemplate });
    await buildProgram().parseAsync(['templates', 'create', 'my-pi', '-q'], { from: 'user' });

    get.mockResolvedValueOnce({
      gateways: [{
        id: `openrouter${osc}`,
        name: 'OpenRouter',
        connected: true,
        plan: false,
        wires: ['chat'],
        defaultModels: [`anthropic/claude${osc}${csi}`],
      }],
      subscriptions: [],
      github: { connected: false, repoCount: 0, repos: [] },
    });
    await buildProgram().parseAsync(['connections'], { from: 'user' });

    get.mockResolvedValueOnce({
      gateways: [{
        id: `openrouter${osc}`,
        name: 'OpenRouter',
        connected: true,
        plan: false,
        wires: ['chat'],
        defaultModels: [],
      }],
      subscriptions: [],
      github: { connected: false, repoCount: 0, repos: [] },
    });
    await buildProgram().parseAsync(['connections', '-q'], { from: 'user' });

    const out = (logSpy as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join('\n');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('\x07');
    expect(out).toContain('slug-\ufffd]52;c;cHduZWQ=\ufffdpi');
    expect(out).toContain('large\ufffd[31m');
    expect(out).toContain('cache:ready\ufffd]52;c;cHduZWQ=\ufffd');
    expect(out).toContain('tpl-\ufffd]52;c;cHduZWQ=\ufffd1');
    expect(out).toContain('openrouter\ufffd]52;c;cHduZWQ=\ufffd');
    expect(out).toContain('anthropic/claude\ufffd]52;c;cHduZWQ=\ufffd\ufffd[31m');
  });

  it('forwards --org <slug> before and after subcommands on templates and connections (top-level and instances)', async () => {
    del.mockResolvedValue({ deleted: true, id: 'tpl-1' });
    get.mockResolvedValue({
      gateways: [{ id: 'openrouter', name: 'OpenRouter', connected: true, defaultModels: [], accountName: null }],
      github: { connected: false, repos: [] },
      subscriptions: [],
    });

    const cases: Array<{ argv: string[]; expectedOrg: string }> = [
      { argv: ['templates', '--org', 'staging', 'delete', 'foo'], expectedOrg: 'staging' },
      { argv: ['templates', 'delete', 'foo', '--org', 'staging'], expectedOrg: 'staging' },
      { argv: ['instances', 'templates', '--org', 'staging', 'delete', 'foo'], expectedOrg: 'staging' },
      { argv: ['instances', 'templates', 'delete', 'foo', '--org', 'staging'], expectedOrg: 'staging' },
      { argv: ['templates', '--org', 'parent-org', 'delete', 'foo', '--org', 'leaf-org'], expectedOrg: 'leaf-org' },
      { argv: ['connections', '--org', 'staging'], expectedOrg: 'staging' },
      { argv: ['connections', '--org', 'staging', 'list'], expectedOrg: 'staging' },
      { argv: ['connections', 'list', '--org', 'staging'], expectedOrg: 'staging' },
      { argv: ['instances', 'connections', '--org', 'staging'], expectedOrg: 'staging' },
      { argv: ['instances', 'connections', '--org', 'staging', 'list'], expectedOrg: 'staging' },
      { argv: ['instances', 'connections', 'list', '--org', 'staging'], expectedOrg: 'staging' },
    ];

    for (const { argv, expectedOrg } of cases) {
      clientMock.mockClear();
      await buildProgram().parseAsync(argv, { from: 'user' });
      expect(clientMock, `argv=${argv.join(' ')}`).toHaveBeenCalledWith(
        expect.objectContaining({ org: expectedOrg }),
      );
    }
  });

  it('declares --org exactly once on templates, connections, and every subcommand', () => {
    const program = buildProgram();
    const check = (cmd: Command) => {
      const orgOpts = cmd.options.filter((o) => o.long === '--org');
      expect(orgOpts.length, `expected 1 --org option on ${cmd.name()}`).toBe(1);
      for (const sub of cmd.commands) check(sub);
    };
    const topTemplates = program.commands.find((c) => c.name() === 'templates')!;
    const topConnections = program.commands.find((c) => c.name() === 'connections')!;
    const instances = program.commands.find((c) => c.name() === 'instances')!;
    const nestedTemplates = instances.commands.find((c) => c.name() === 'templates')!;
    const nestedConnections = instances.commands.find((c) => c.name() === 'connections')!;

    for (const root of [topTemplates, topConnections, nestedTemplates, nestedConnections]) {
      expect(root).toBeDefined();
      check(root);
    }
  });
});
