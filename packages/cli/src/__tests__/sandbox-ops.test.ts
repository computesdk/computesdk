import { mkdtempSync, rmSync } from 'node:fs';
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

const { inheritParentOptions } = await import('../option-inheritance.js');
const { registerSandboxesCommands } = await import('../sandboxes.js');
const { orgKey, readFileCurrent, setCurrentInstance } = await import('../current-instance.js');
const {
  parseBackupCadence,
  parseBackupVisibility,
  parseIntInRange,
  parsePlatformSize,
} = await import('../sandbox-ops.js');

const SANDBOX_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const REPLACEMENT_ID = '11223344-5566-7788-99aa-bbccddeeff00';

const sampleSandbox = {
  id: SANDBOX_ID,
  label: null,
  provider: 'boat',
  providerSandboxId: 'boat-1',
  status: 'running',
  placementAttempts: [],
  commandCount: 0,
  secrets: [],
  requestedImage: null,
  image: null,
  createdAt: '2026-12-24T00:00:00Z',
  lastCommandAt: null,
  destroyedAt: null,
  destroyError: null,
  timeoutMs: null,
  placement: { source: 'house', size: 'medium', rate: { usd: 0.1, per: 'hour' } },
  cost: { rate: null, runtimeSeconds: 0, costUsd: null, settled: false },
  attach: null,
};

const replacementSandbox = {
  ...sampleSandbox,
  id: REPLACEMENT_ID,
  provider: 'e2b',
  providerSandboxId: 'e2b-2',
  placement: { source: 'house', size: 'large', rate: { usd: 0.2, per: 'hour' } },
};

const sampleSnapshot = {
  id: 'snap-1',
  providerSnapshotId: 'oci://registry/org/snap-1',
  provider: 'oci',
  region: null,
  label: 'backup:manual',
  createdAt: '2026-12-24T08:00:00Z',
  expiresAt: null,
  deletedAt: null,
};

const sampleSchedule = {
  sandboxId: SANDBOX_ID,
  enabled: true,
  cadence: 'daily' as const,
  retentionCount: 14,
  utcHour: 6,
  paths: ['/workspace'],
  lastBackupAt: '2026-12-24T06:00:00Z',
  lastSnapshotId: 'snap-1',
  lastError: null,
  createdAt: '2026-12-23T00:00:00Z',
  updatedAt: '2026-12-24T06:00:00Z',
};

function buildProgram(): Command {
  const program = inheritParentOptions(new Command().enablePositionalOptions().passThroughOptions().exitOverride());
  registerSandboxesCommands(program);
  return program;
}

interface SpyHandle {
  mock: { calls: unknown[][] };
  mockRestore(): void;
}

describe('sandbox-ops parsers', () => {
  it('validates platform sizes, backup cadences, ranges, and visibility', () => {
    expect(parsePlatformSize('large')).toBe('large');
    expect(parsePlatformSize('2xlarge')).toBe('2xlarge');
    expect(() => parsePlatformSize('huge')).toThrow('--size must be one of');

    expect(parseBackupCadence('hourly')).toBe('hourly');
    expect(parseBackupCadence('weekly')).toBe('weekly');
    expect(() => parseBackupCadence('monthly')).toThrow('--cadence must be one of');

    expect(parseIntInRange('14', '--retention', 1, 30)).toBe(14);
    expect(() => parseIntInRange('', '--utc-hour', 0, 23)).toThrow('--utc-hour must be an integer between 0 and 23');
    expect(() => parseIntInRange('0x10', '--utc-hour', 0, 23)).toThrow('--utc-hour must be an integer between 0 and 23');
    expect(() => parseIntInRange('0', '--retention', 1, 30)).toThrow('--retention must be an integer between 1 and 30');
    expect(() => parseIntInRange('24', '--utc-hour', 0, 23)).toThrow('--utc-hour must be an integer between 0 and 23');

    expect(parseBackupVisibility('org')).toBe('org');
    expect(() => parseBackupVisibility('public')).toThrow('--visibility must be private or org');
  });
});

describe('CLI post-boot sandbox operations (restart, move, resize, connections, backups)', () => {
  let logSpy: SpyHandle;
  let errSpy: SpyHandle;
  let exitSpy: SpyHandle;
  let tmpStateDir: string;
  let origStateDir: string | undefined;
  let origInstance: string | undefined;

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    patch.mockReset();
    del.mockReset();
    clientMock.mockClear();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {}) as unknown as SpyHandle;
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) as unknown as SpyHandle;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never) as unknown as SpyHandle;
    tmpStateDir = mkdtempSync(join(tmpdir(), 'compute-sandbox-ops-'));
    origStateDir = process.env.BENCHSDK_STATE_DIR;
    origInstance = process.env.COMPUTE_INSTANCE;
    process.env.BENCHSDK_STATE_DIR = tmpStateDir;
    delete process.env.COMPUTE_INSTANCE;
  });

  afterEach(() => {
    if (origStateDir === undefined) delete process.env.BENCHSDK_STATE_DIR;
    else process.env.BENCHSDK_STATE_DIR = origStateDir;
    if (origInstance === undefined) delete process.env.COMPUTE_INSTANCE;
    else process.env.COMPUTE_INSTANCE = origInstance;
    rmSync(tmpStateDir, { recursive: true, force: true });
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('restarts a sandbox or specific Compose service via root and instances paths', async () => {
    post.mockResolvedValueOnce({
      mode: 'compose',
      services: ['hermes'],
      sandbox: sampleSandbox,
    });

    await buildProgram().parseAsync(['restart', SANDBOX_ID, '--service', 'hermes', '--org', 'acme'], { from: 'user' });
    expect(clientMock).toHaveBeenLastCalledWith(expect.objectContaining({ org: 'acme' }));
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/restart`, { service: 'hermes' });
    expect(logSpy.mock.calls.flat().join('\n')).toContain('restarted (hermes)');

    post.mockResolvedValueOnce({
      mode: 'cycle',
      services: [],
      sandbox: sampleSandbox,
    });
    setCurrentInstance(SANDBOX_ID, orgKey({}));
    await buildProgram().parseAsync(['instances', 'restart', '--json'], { from: 'user' });
    expect(post).toHaveBeenLastCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/restart`, {});
  });

  it('moves a sandbox across providers/sizes, respects --keep-source and --quiet, and follows current instance', async () => {
    setCurrentInstance(SANDBOX_ID, orgKey({}));
    post.mockResolvedValueOnce({
      mode: 'snapshot',
      kind: 'move-and-resize',
      sourceSandboxId: SANDBOX_ID,
      sourceDestroyed: false,
      snapshotId: 'snap-move-1',
      sandbox: replacementSandbox,
    });

    await buildProgram().parseAsync(
      ['move', '--provider', 'e2b', '--size', 'large', '--region', 'us-east-1', '--keep-source', '--quiet'],
      { from: 'user' },
    );

    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/move`, {
      provider: 'e2b',
      size: 'large',
      region: 'us-east-1',
      destroySource: false,
    });
    expect(logSpy.mock.calls.flat()).toContain(REPLACEMENT_ID);
    expect(readFileCurrent(orgKey({}))).toBe(REPLACEMENT_ID);
  });

  it('rejects move when none of --provider, --size, or --region are provided', async () => {
    await buildProgram().parseAsync(['move', SANDBOX_ID], { from: 'user' });
    expect(post).not.toHaveBeenCalled();
    expect(exitSpy.mock.calls).toContainEqual([1]);
    expect(errSpy.mock.calls.flat().map(String).join('\n')).toContain('Specify at least one of --provider, --size, or --region');
  });

  it('resizes via positional size on implicit current instance or explicit sandboxId + size', async () => {
    setCurrentInstance(SANDBOX_ID, orgKey({}));
    post.mockResolvedValueOnce({
      mode: 'snapshot',
      kind: 'resize',
      sourceSandboxId: SANDBOX_ID,
      sourceDestroyed: true,
      snapshotId: 'snap-resize-1',
      sandbox: replacementSandbox,
    });

    await buildProgram().parseAsync(['resize', 'large'], { from: 'user' });
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/move`, { size: 'large' });
    expect(readFileCurrent(orgKey({}))).toBe(REPLACEMENT_ID);

    post.mockResolvedValueOnce({
      mode: 'snapshot',
      kind: 'resize',
      sourceSandboxId: REPLACEMENT_ID,
      sourceDestroyed: true,
      snapshotId: 'snap-resize-2',
      sandbox: { ...replacementSandbox, id: SANDBOX_ID },
    });

    await buildProgram().parseAsync(['instances', 'resize', REPLACEMENT_ID, 'xlarge', '--org', 'staging'], { from: 'user' });
    expect(clientMock).toHaveBeenLastCalledWith(expect.objectContaining({ org: 'staging' }));
    expect(post).toHaveBeenLastCalledWith(`/api/v1/sandboxes/${REPLACEMENT_ID}/move`, { size: 'xlarge' });
  });

  it('reads and updates per-sandbox brokered connections live and forwards --org', async () => {
    get.mockResolvedValueOnce({
      sandboxId: SANDBOX_ID,
      connections: [{ id: 'anthropic', model: 'claude-sonnet-4-6', wires: ['anthropic'] }],
    });

    await buildProgram().parseAsync(['connections', '--org', 'acme', 'get', SANDBOX_ID], { from: 'user' });
    expect(clientMock).toHaveBeenLastCalledWith(expect.objectContaining({ org: 'acme' }));
    expect(get).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/connections`);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('anthropic');

    patch.mockResolvedValueOnce({
      sandboxId: SANDBOX_ID,
      connections: [{ id: 'openrouter', model: 'openai/gpt-5', wires: ['chat', 'responses'] }],
    });

    await buildProgram().parseAsync(
      ['instances', 'connections', 'set', SANDBOX_ID, '--connection', 'openrouter:openai/gpt-5', '--org', 'staging'],
      { from: 'user' },
    );
    expect(clientMock).toHaveBeenLastCalledWith(expect.objectContaining({ org: 'staging' }));
    expect(patch).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/connections`, {
      connections: [{ id: 'openrouter', model: 'openai/gpt-5' }],
    });

    patch.mockResolvedValueOnce({ sandboxId: SANDBOX_ID, connections: [] });
    await buildProgram().parseAsync(['connections', 'set', SANDBOX_ID, '--clear'], { from: 'user' });
    expect(patch).toHaveBeenLastCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/connections`, { connections: [] });
  });

  it('validates mutual exclusion on connections set', async () => {
    await buildProgram().parseAsync(['connections', 'set', SANDBOX_ID, '--clear', '--connection', 'openrouter'], { from: 'user' });
    expect(patch).not.toHaveBeenCalled();
    expect(exitSpy.mock.calls).toContainEqual([1]);
  });

  it('lists, schedules, and triggers on-demand OCI backups with --org forwarding', async () => {
    setCurrentInstance(SANDBOX_ID, orgKey({}));
    get.mockResolvedValueOnce({
      sandboxId: SANDBOX_ID,
      schedule: sampleSchedule,
      backups: [sampleSnapshot],
    });

    await buildProgram().parseAsync(['backups'], { from: 'user' });
    expect(get).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/backups`);
    const listOut = logSpy.mock.calls.flat().join('\n');
    expect(listOut).toContain('daily at 06:00 UTC');
    expect(listOut).toContain('snap-1');

    patch.mockResolvedValueOnce({ schedule: sampleSchedule });
    await buildProgram().parseAsync(
      [
        'backups',
        '--org',
        'acme',
        'schedule',
        SANDBOX_ID,
        '--enable',
        '--cadence',
        'daily',
        '--retention',
        '14',
        '--utc-hour',
        '6',
        '--path',
        '/workspace',
        '--path',
        '/app',
      ],
      { from: 'user' },
    );
    expect(clientMock).toHaveBeenLastCalledWith(expect.objectContaining({ org: 'acme' }));
    expect(patch).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/backups`, {
      enabled: true,
      cadence: 'daily',
      retentionCount: 14,
      utcHour: 6,
      paths: ['/workspace', '/app'],
    });

    patch.mockResolvedValueOnce({ schedule: { ...sampleSchedule, enabled: false, paths: null } });
    await buildProgram().parseAsync(['instances', 'backups', 'schedule', SANDBOX_ID, '--disable', '--clear-paths'], { from: 'user' });
    expect(patch).toHaveBeenLastCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/backups`, {
      enabled: false,
      paths: null,
    });

    post.mockResolvedValueOnce({ snapshot: sampleSnapshot });
    await buildProgram().parseAsync(
      ['backups', 'create', SANDBOX_ID, '--path', '/workspace', '--visibility', 'org', '--org', 'staging'],
      { from: 'user' },
    );
    expect(clientMock).toHaveBeenLastCalledWith(expect.objectContaining({ org: 'staging' }));
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${SANDBOX_ID}/backups`, {
      paths: ['/workspace'],
      visibility: 'org',
    });
  });

  it('rejects invalid backups schedule option combinations', async () => {
    await buildProgram().parseAsync(['backups', 'schedule', SANDBOX_ID], { from: 'user' });
    expect(patch).not.toHaveBeenCalled();
    expect(exitSpy.mock.calls).toContainEqual([1]);

    exitSpy.mock.calls.length = 0;
    await buildProgram().parseAsync(['backups', 'schedule', SANDBOX_ID, '--enable', '--disable'], { from: 'user' });
    expect(patch).not.toHaveBeenCalled();
    expect(exitSpy.mock.calls).toContainEqual([1]);
  });
});
