import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ways the Daytona sizeClass mapping can fail:
// - wrong shape: a class sends CPU/RAM/disk other than its profile, or in the
//   wrong unit (Daytona takes vCPU and GiB, not MiB);
// - snapshot source wins: a v2 snapshot (memory + disk) fixes the size, so a
//   sized create from one must be refused;
// - dropped field: the create path drops `resources` or `image`, or flattens
//   them where the SDK does not read them;
// - wrong refusal: a class Daytona v2 offers (Daytona publishes no per-sandbox maximum) is refused;
// - conflict accepted: sizeClass combined with native cpu/memory/resources.
const mocks = vi.hoisted(() => ({
  create: vi.fn(), createFromSnapshot: vi.fn(), createFromBuild: vi.fn(), get: vi.fn(), delete: vi.fn(), snapshotGet: vi.fn(), snapshotDelete: vi.fn(),
}));
const errors = vi.hoisted(() => ({
  AuthenticationError: class extends Error {},
  ConflictError: class extends Error {},
  LimitExceededError: class extends Error {
    constructor(message: string, readonly limit?: string, readonly current?: number, readonly max?: number) { super(message); }
  },
}));

vi.mock('@daytona/sdk', () => ({
  Daytona: class {
    v2 = {
      create: mocks.create, createFromSnapshot: mocks.createFromSnapshot, createFromBuild: mocks.createFromBuild,
      get: mocks.get, delete: mocks.delete, snapshots: { get: mocks.snapshotGet, delete: mocks.snapshotDelete },
    };
  },
}));

vi.mock('@daytona/sdk/v2', () => ({
  ImageBuilder: {
    fromRegistry: (ref: string) => new (class {
      registryRef = ref;
      entrypoint(...args: string[]) { return { registryRef: ref, entrypoint: args }; }
    })(),
  },
  NotFoundError: class extends Error {},
  ...errors,
  Sandbox: class {},
}));

import { daytona, daytonaMetadata } from '../index';

const GiB = 1024;
const provider = () => daytona({ apiKey: 'test-key' });

describe('daytona sizeClass', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test', state: 'started' });
    mocks.createFromBuild.mockResolvedValue({ id: 'sb-build', state: 'started' });
  });

  it.each([
    ['xs', { cpu: 1, memory: 1, disk: 5 }, { vcpus: 1, memoryMiB: GiB, diskMiB: 5 * GiB }],
    ['sm', { cpu: 1, memory: 2, disk: 10 }, { vcpus: 1, memoryMiB: 2 * GiB, diskMiB: 10 * GiB }],
    ['md', { cpu: 2, memory: 4, disk: 20 }, { vcpus: 2, memoryMiB: 4 * GiB, diskMiB: 20 * GiB }],
    ['lg', { cpu: 4, memory: 8, disk: 40 }, { vcpus: 4, memoryMiB: 8 * GiB, diskMiB: 40 * GiB }],
    ['xl', { cpu: 8, memory: 16, disk: 80 }, { vcpus: 8, memoryMiB: 16 * GiB, diskMiB: 80 * GiB }],
    ['2xl', { cpu: 16, memory: 32, disk: 160 }, { vcpus: 16, memoryMiB: 32 * GiB, diskMiB: 160 * GiB }],
    ['3xl', { cpu: 32, memory: 64, disk: 320 }, { vcpus: 32, memoryMiB: 64 * GiB, diskMiB: 320 * GiB }],
  ] as const)('maps %s to exact resources on an image create', async (sizeClass, resources, resolved) => {
    const p = provider();
    const support = p.sizes.resolve(sizeClass);
    expect(support.status).toBe('supported');
    if (support.status !== 'supported') return;
    expect(support.nativeOptions).toEqual({ resources });
    expect(support.resolved).toEqual(resolved);

    const result = await p.instances.create({ sizeClass });
    expect(result.sizing).toMatchObject({ requested: { sizeClass }, resolved });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const [image, params] = mocks.create.mock.calls[0];
    expect(image).toBeUndefined();
    expect(params.resources).toEqual(resources);
    expect(params.image).toBeUndefined();
    expect(params.snapshot).toBeUndefined();
    expect(params.sizeClass).toBeUndefined();
  });

  it('keeps a caller image, a template image and the sizeImage override', async () => {
    // Registry refs are not v2 create sources; they boot through a registry build.
    await provider().instances.create({ sizeClass: 'md', image: 'python:3.12' } as any);
    expect(mocks.createFromBuild.mock.calls[0][0]).toEqual({ registryRef: 'python:3.12' });
    expect(mocks.createFromBuild.mock.calls[0][1]).toMatchObject({ resources: { cpu: 2, memory: 4, disk: 20 } });

    await daytona({ apiKey: 'test-key', sizeImage: 'ubuntu:24.04' }).instances.create({ sizeClass: 'sm' });
    expect(mocks.createFromBuild.mock.calls[1][0]).toEqual({ registryRef: 'ubuntu:24.04' });
    expect(mocks.createFromBuild.mock.calls[1][1]).toMatchObject({ resources: { cpu: 1, memory: 2, disk: 10 } });
    expect(mocks.createFromBuild.mock.calls[1][1].image).toBeUndefined();

    await provider().instances.create({ sizeClass: 'md', templateId: 'img-a' });
    expect(mocks.create.mock.calls[0][0]).toBe('img-a');
    expect(mocks.create.mock.calls[0][1]).toMatchObject({ resources: { cpu: 2, memory: 4, disk: 20 } });
  });

  it.each([['xl', 8, 16], ['2xl', 16, 32], ['3xl', 32, 64]] as const)(
    'accepts %s (limits are per organization)', async (sizeClass, cpu, memory) => {
      const support = provider().sizes.resolve(sizeClass);
      expect(support).toMatchObject({ status: 'supported', nativeOptions: { resources: { cpu, memory } } });
    },
  );

  it.each([{ snapshotId: 'snap-a' }, { snapshot: 'snap-a' }])(
    'refuses a snapshot source that fixes resources (%j)', async source => {
      const support = provider().sizes.resolve('md', source as any);
      expect(support).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/snapshot/) });
      await expect(provider().instances.create({ sizeClass: 'md', ...source } as any)).rejects.toThrow(/snapshot/);
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.createFromSnapshot).not.toHaveBeenCalled();
    },
  );

  it.each([{ cpu: 2 }, { memory: 4096 }, { resources: { cpu: 2 } }, { disk: 20 }])(
    'rejects sizeClass combined with native resources (%j)', async native => {
      await expect(provider().instances.create({ sizeClass: 'md', ...native } as any))
        .rejects.toMatchObject({ code: 'conflict' });
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it('leaves non-sized creates unchanged', async () => {
    await provider().instances.create({ templateId: 'img-a' });
    const [image, params] = mocks.create.mock.calls[0];
    expect(image).toBe('img-a');
    expect(params.resources).toBeUndefined();

    mocks.createFromSnapshot.mockResolvedValue({ id: 'sb-snap', state: 'started' });
    await provider().instances.create({ snapshotId: 'snap-a' });
    const [snapshot, snapParams] = mocks.createFromSnapshot.mock.calls[0];
    expect(snapshot).toBe('snap-a');
    expect(snapParams.resources).toBeUndefined();
  });
});

describe('daytona v2 create options', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test', state: 'started' });
    mocks.createFromBuild.mockResolvedValue({ id: 'sb-build', state: 'started' });
  });

  it('rejects and cleans up an anonymous sandbox that is still creating', async () => {
    mocks.create.mockResolvedValue({ id: 'sb-pending', state: 'creating', refreshData: vi.fn().mockResolvedValue(undefined) });
    mocks.delete.mockResolvedValue(undefined);

    await expect(provider().instances.create()).rejects.toThrow('sandbox sb-pending was still creating');
    expect(mocks.delete).toHaveBeenCalledWith('sb-pending');
  });

  it.each([{ name: 'existing' }, { idempotencyKey: 'existing' }])('keeps a paused sandbox returned for %j', async (options) => {
    mocks.create.mockResolvedValue({ id: 'sb-existing', state: 'paused' });

    await expect(provider().instances.create(options)).resolves.toMatchObject({ instanceId: 'sb-existing' });
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('does not delete a keyed sandbox that is still creating', async () => {
    mocks.create.mockResolvedValue({ id: 'sb-pending', state: 'creating', refreshData: vi.fn().mockResolvedValue(undefined) });

    await expect(provider().instances.create({ idempotencyKey: 'existing' })).rejects.toThrow('sandbox sb-pending was still creating');
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('does not wait or clean up an asynchronous create', async () => {
    const refreshData = vi.fn();
    mocks.create.mockResolvedValue({ id: 'sb-pending', state: 'creating', refreshData });

    await expect(provider().instances.create({ waitSeconds: 0 })).resolves.toMatchObject({ instanceId: 'sb-pending' });
    expect(refreshData).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('maps port numbers to v2 PortMapping objects', async () => {
    await provider().instances.create({ ports: [3000, 8080] } as any);
    expect(mocks.create.mock.calls[0][1].ports).toEqual([{ port: 3000 }, { port: 8080 }]);
  });

  it('keeps readOnly on unified volume mounts', async () => {
    await provider().instances.create({ volumes: [{ volume: { id: 'vol-a' }, mountPath: '/data', readOnly: true }] } as any);
    expect(mocks.create.mock.calls[0][1].volumes).toEqual([{ volumeId: 'vol-a', mountPath: '/data', readOnly: true }]);
  });

  it('sends a standard region as the v2 region option', async () => {
    await provider().instances.create({ regionClass: 'us' } as any);
    const params = mocks.create.mock.calls[0][1];
    expect(params.region).toBe('us');
    expect(params.target).toBeUndefined();
  });

  it('does not forward signal or ephemeral to v2 create', async () => {
    await provider().instances.create({ signal: new AbortController().signal, ephemeral: true } as any);
    const params = mocks.create.mock.calls[0][1];
    expect(params).not.toHaveProperty('signal');
    expect(params).not.toHaveProperty('ephemeral');
  });

  it('creates persistent sandboxes so they can pause', async () => {
    await provider().instances.create({} as any);
    expect(mocks.create.mock.calls[0][1].persistent).toBe(true);
  });

  it('creates non-persistent sandboxes for ephemeral or volume-mounted creates', async () => {
    await provider().instances.create({ ephemeral: true } as any);
    await provider().instances.create({ volumes: [{ volume: { id: 'v-1' }, mountPath: '/data' }] } as any);
    expect(mocks.create.mock.calls[0][1].persistent).toBe(false);
    expect(mocks.create.mock.calls[1][1].persistent).toBe(false);
  });

  it('keeps an explicit native persistent option', async () => {
    await provider().instances.create({ ephemeral: true, persistent: true } as any);
    expect(mocks.create.mock.calls[0][1].persistent).toBe(true);
  });

  it('does not send persistent when restoring a snapshot', async () => {
    mocks.createFromSnapshot.mockResolvedValue({ id: 'sb-snap', state: 'started' });
    await provider().instances.create({ snapshotId: 'snap-1' } as any);
    expect(mocks.createFromSnapshot.mock.calls[0][1]).not.toHaveProperty('persistent');
  });

  it('returns a snapshot only once v2 reports it ready', async () => {
    const createSnapshot = vi.fn().mockResolvedValue({ id: 'snap-1', status: 'pending' });
    mocks.get.mockResolvedValue({ createSnapshot });
    mocks.snapshotGet.mockResolvedValue({ id: 'snap-1', name: 'n', status: 'ready', createdAt: '2026-01-01T00:00:00Z' });
    const snapshot: any = await (provider() as any).snapshot.create('sb-1', { name: 'n' });
    expect(mocks.snapshotGet).toHaveBeenCalledWith('snap-1', expect.objectContaining({ wait: 'ready' }));
    expect(snapshot.metadata.status).toBe('ready');
  });

  it('fails snapshot create when capture does not become ready', async () => {
    mocks.get.mockResolvedValue({ createSnapshot: vi.fn().mockResolvedValue({ id: 'snap-2' }) });
    mocks.snapshotGet.mockResolvedValue({ id: 'snap-2', status: 'failed', createdAt: '2026-01-01T00:00:00Z' });
    await expect((provider() as any).snapshot.create('sb-1')).rejects.toThrow(/failed/);
  });

  it('maps timeout to the v2 lifetime and autoStopInterval to an idle delete', async () => {
    await provider().instances.create({ timeout: 600_000, autoStopInterval: 15, autoDeleteInterval: 0, autoArchiveInterval: 0 } as any);
    const params = mocks.create.mock.calls[0][1];
    expect(params.lifecyclePolicy).toEqual({ timeoutSeconds: 600, idleExpirySeconds: 900, onIdleTimeout: 'delete' });
    expect(params).not.toHaveProperty('waitSeconds');
    expect(params).not.toHaveProperty('autoStopInterval');
    expect(params).not.toHaveProperty('autoDeleteInterval');
    expect(params).not.toHaveProperty('autoArchiveInterval');
  });

  it('treats a config timeout of 0 or less as unset, not a 1 s lifetime', async () => {
    await daytona({ apiKey: 'test-key', timeout: 0 }).instances.create();
    await daytona({ apiKey: 'test-key', timeout: -1 }).instances.create();
    expect(mocks.create.mock.calls[0][1].lifecyclePolicy.timeoutSeconds).toBe(300);
    expect(mocks.create.mock.calls[1][1].lifecyclePolicy.timeoutSeconds).toBe(300);
  });

  it('pauses a persistent sandbox on idle unless v0 auto-delete was immediate', async () => {
    await provider().instances.create({ autoStopInterval: 5 } as any);
    await provider().instances.create({ autoStopInterval: 5, ephemeral: true } as any);
    expect(mocks.create.mock.calls[0][1].lifecyclePolicy).toEqual({ timeoutSeconds: 300, idleExpirySeconds: 300, onIdleTimeout: 'pause' });
    expect(mocks.create.mock.calls[1][1].lifecyclePolicy).toEqual({ timeoutSeconds: 300, idleExpirySeconds: 300, onIdleTimeout: 'delete' });
  });

  it('keeps an empty volume list persistent', async () => {
    await provider().instances.create({ volumes: [] } as any);
    expect(mocks.create.mock.calls[0][1].persistent).toBe(true);
  });

  it('refuses create-only options on a snapshot restore', async () => {
    await expect(provider().instances.create({ snapshotId: 'snap-1', envs: { A: '1' } } as any)).rejects.toThrow(/does not accept: env/);
    expect(mocks.createFromSnapshot).not.toHaveBeenCalled();
  });

  it('replaces the image entrypoint on an image boot', async () => {
    await provider().instances.create({ image: 'docker:27-dind', entrypoint: ['sleep', 'infinity'] } as any);
    expect(mocks.createFromBuild.mock.calls[0][0]).toEqual({ registryRef: 'docker:27-dind', entrypoint: ['sleep', 'infinity'] });
    expect(mocks.createFromBuild.mock.calls[0][1].entrypoint).toBeUndefined();
  });

  it.each([['sleep infinity'], [[]], [['sleep', 1]]])('refuses a malformed entrypoint %j', async (entrypoint) => {
    await expect(provider().instances.create({ image: 'docker:27-dind', entrypoint } as any)).rejects.toThrow(/entrypoint must be a non-empty array of strings/);
    expect(mocks.createFromBuild).not.toHaveBeenCalled();
  });

  it('refuses an entrypoint without an image boot', async () => {
    await expect(provider().instances.create({ entrypoint: ['sleep', 'infinity'] } as any)).rejects.toThrow(/entrypoint applies only to an image boot/);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('reports organization limits with their counts', async () => {
    mocks.create.mockRejectedValue(new errors.LimitExceededError('organization limit reached', 'max_concurrent_vms', 100, 100));
    await expect(provider().instances.create({} as any)).rejects.toThrow(/max_concurrent_vms: 100 of 100/);
  });

  it('does not report an unrelated error mentioning "limit" as a quota error', async () => {
    mocks.create.mockRejectedValue(new Error('memory limit must be a number'));
    await expect(provider().instances.create({} as any)).rejects.toThrow(/Failed to create Daytona sandbox: memory limit/);
  });

  it('prefixes reserved snapshot names', async () => {
    const createSnapshot = vi.fn().mockResolvedValue({ id: 's1' });
    mocks.get.mockResolvedValue({ createSnapshot });
    mocks.snapshotGet.mockResolvedValue({ id: 's1', status: 'ready', createdAt: '2026-01-01T00:00:00Z' });
    await (provider() as any).snapshot.create('sb-1', { name: 'snap-123' });
    expect(createSnapshot).toHaveBeenCalledWith('cs-snap-123');
  });

  it('retries snapshot delete while restored sandboxes are still deleting', async () => {
    vi.useFakeTimers();
    try {
      mocks.snapshotDelete.mockRejectedValueOnce(new errors.ConflictError('409')).mockResolvedValueOnce(undefined);
      const done = (provider() as any).snapshot.delete('s1');
      await vi.advanceTimersByTimeAsync(3_000);
      await done;
      expect(mocks.snapshotDelete).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('daytona v2 sandbox calls', () => {
  const exec = vi.fn();
  const readText = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test', state: 'started', exec, fs: { readText } });
  });

  it('kills a command server-side at its timeout and reports exit 124', async () => {
    exec.mockResolvedValue({ stdout: '', stderr: '', reason: 'timed_out' });
    const sandbox: any = await provider().instances.create({} as any);
    const result = await sandbox.runCommand('sleep 60', { timeout: 2000 });
    expect(exec).toHaveBeenCalledWith('sleep 60', expect.objectContaining({ executionTimeoutSeconds: 2 }));
    expect(exec.mock.calls[0][1]).not.toHaveProperty('timeoutSeconds');
    expect(result.exitCode).toBe(124);
  });

  it('resolves relative file paths against the working directory', async () => {
    exec.mockResolvedValue({ stdout: '/home/daytona\n', stderr: '', exitCode: 0, reason: 'exited' });
    readText.mockResolvedValue('hi');
    const sandbox: any = await provider().instances.create({} as any);
    await sandbox.filesystem.readFile('notes/a.txt');
    await sandbox.filesystem.readFile('/etc/hostname');
    await sandbox.filesystem.readFile('.env');
    await sandbox.filesystem.readFile('./a/../b.txt');
    await sandbox.filesystem.readFile('../shared/c.txt');
    expect(readText.mock.calls.map((c) => c[0])).toEqual([
      '/home/daytona/notes/a.txt', '/etc/hostname', '/home/daytona/.env', '/home/daytona/b.txt', '/home/shared/c.txt',
    ]);
  });

  it('declares its lifetime, and the stated plan with lifetimePlan', async () => {
    expect(provider().instances.lifetime).toEqual({ defaultMs: 300_000, maxMs: 86_400_000, maxMsByPlan: { starter: 86_400_000, team: 172_800_000 }, extendable: true });
    const team = daytona({ apiKey: 'test-key', lifetimePlan: 'team' });
    expect(team.instances.lifetime).toEqual({ defaultMs: 300_000, maxMs: 172_800_000, extendable: true });
    expect(daytonaMetadata({ lifetimePlan: 'team' }).sandbox.lifetime).toEqual(team.instances.lifetime);
    mocks.create.mockResolvedValue({ id: 'sb-test', state: 'started' });
    await expect(provider().instances.create({ minLifetimeMs: 36 * 3_600_000 } as any)).rejects.toMatchObject({ code: 'insufficient' });
    await team.instances.create({ minLifetimeMs: 36 * 3_600_000 } as any);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it('moves timeoutAt ms later, sent as whole seconds from now', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const updateLifecyclePolicy = vi.fn().mockResolvedValue({});
      const handle: any = { id: 'sb-test', state: 'started', updateLifecyclePolicy, lifecyclePolicy: undefined };
      handle.refreshData = vi.fn(async () => { handle.lifecyclePolicy = { wakeOnRequest: false, timeoutAt: handle.nextTimeoutAt }; });
      mocks.create.mockResolvedValue(handle);
      const sandbox: any = await provider().instances.create({} as any);
      handle.nextTimeoutAt = new Date(now + 300_000).toISOString();
      await sandbox.extendLifetime(90_500);
      expect(updateLifecyclePolicy).toHaveBeenLastCalledWith({ timeoutSeconds: 391 });
      // Due in 20 hours, extended 1 minute: not shortened to 1 minute.
      handle.nextTimeoutAt = new Date(now + 20 * 3_600_000).toISOString();
      await sandbox.extendLifetime(60_000);
      expect(updateLifecyclePolicy).toHaveBeenLastCalledWith({ timeoutSeconds: 20 * 3_600 + 60 });
      // A deadline already passed counts from now.
      handle.nextTimeoutAt = new Date(now - 10_000).toISOString();
      await sandbox.extendLifetime(1);
      expect(updateLifecyclePolicy).toHaveBeenLastCalledWith({ timeoutSeconds: 1 });
      // getExpiresAt reads the same timeoutAt; extend sends it plus ms, as seconds from now.
      handle.nextTimeoutAt = new Date(now + 600_000).toISOString();
      const end = await sandbox.getExpiresAt();
      expect(end).toEqual(new Date(now + 600_000));
      await sandbox.extendLifetime(30_000);
      expect(updateLifecyclePolicy.mock.calls.at(-1)[0].timeoutSeconds * 1000).toBe(end.getTime() + 30_000 - now);
      // None reported: left as it is.
      handle.nextTimeoutAt = undefined;
      expect(await sandbox.getExpiresAt()).toBeNull();
      updateLifecyclePolicy.mockClear();
      await sandbox.extendLifetime(60_000);
      expect(updateLifecyclePolicy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
