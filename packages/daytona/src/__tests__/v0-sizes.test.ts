import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ways the daytona-v0 create mapping can fail:
// - wrong client: the create goes to the v2 client instead of `.v0`;
// - wrong shape: a class sends CPU/RAM/disk other than its profile, or in the
//   wrong unit (Daytona takes vCPU and GiB, not MiB);
// - silent default boot: resources are sent without an image, so v0 boots the
//   default snapshot (1 vCPU / 1 GiB) and ignores them; or a snapshot source
//   wins over the requested size;
// - wrong refusal: a class above a new org's 4 vCPU / 8 GiB starting limit is
//   refused, or sent with a disk that could fail an org that allows the CPU/RAM;
// - conflict accepted: sizeClass combined with native cpu/memory/resources;
// - lifetime dropped: `timeout` never reaches v0's wall-clock `ttlMinutes`.
const mocks = vi.hoisted(() => ({ create: vi.fn(), v2Create: vi.fn() }));

vi.mock('@daytona/sdk', () => ({
  Daytona: class {
    v0 = { create: mocks.create };
    v2 = { create: mocks.v2Create };
  },
}));
vi.mock('@daytona/sdk/v2', () => ({
  ImageBuilder: { fromRegistry: () => ({}) },
  AuthenticationError: class extends Error {},
  ConflictError: class extends Error {},
  LimitExceededError: class extends Error {},
  NotFoundError: class extends Error {},
  Sandbox: class {},
}));

import { daytonaV0 } from '../index';

const GiB = 1024;
const provider = () => daytonaV0({ apiKey: 'test-key' });

describe('daytona-v0 sizeClass', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test' });
  });

  it.each([
    ['xs', { cpu: 1, memory: 1, disk: 5 }, { vcpus: 1, memoryMiB: GiB, diskMiB: 5 * GiB }],
    ['sm', { cpu: 1, memory: 2, disk: 10 }, { vcpus: 1, memoryMiB: 2 * GiB, diskMiB: 10 * GiB }],
    ['md', { cpu: 2, memory: 4, disk: 20 }, { vcpus: 2, memoryMiB: 4 * GiB, diskMiB: 20 * GiB }],
    ['lg', { cpu: 4, memory: 8, disk: 20 }, { vcpus: 4, memoryMiB: 8 * GiB, diskMiB: 20 * GiB }],
    ['xl', { cpu: 8, memory: 16 }, { vcpus: 8, memoryMiB: 16 * GiB, diskMiB: 3 * GiB }],
    ['2xl', { cpu: 16, memory: 32 }, { vcpus: 16, memoryMiB: 32 * GiB, diskMiB: 3 * GiB }],
    ['3xl', { cpu: 32, memory: 64 }, { vcpus: 32, memoryMiB: 64 * GiB, diskMiB: 3 * GiB }],
  ] as const)('maps %s to exact resources on a v0 image create', async (sizeClass, resources, resolved) => {
    const p = provider();
    const support = p.sizes.resolve(sizeClass);
    expect(support.status).toBe('supported');
    if (support.status !== 'supported') return;
    expect(support.nativeOptions).toEqual({ image: 'node:22', resources });
    expect(support.resolved).toEqual(resolved);

    const result = await p.instances.create({ sizeClass });
    expect(result.sizing).toMatchObject({ requested: { sizeClass }, resolved });
    expect(mocks.v2Create).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const [params] = mocks.create.mock.calls[0];
    expect(params.resources).toEqual(resources);
    expect(params.image).toBe('node:22');
    expect(params.snapshot).toBeUndefined();
    expect(params.sizeClass).toBeUndefined();
  });

  it('keeps a caller image and the sizeImage override', async () => {
    await provider().instances.create({ sizeClass: 'md', image: 'python:3.12' } as any);
    expect(mocks.create.mock.calls[0][0]).toMatchObject({ image: 'python:3.12', resources: { cpu: 2, memory: 4, disk: 20 } });

    await daytonaV0({ apiKey: 'test-key', sizeImage: 'ubuntu:24.04' }).instances.create({ sizeClass: 'sm' });
    expect(mocks.create.mock.calls[1][0]).toMatchObject({ image: 'ubuntu:24.04', resources: { cpu: 1, memory: 2, disk: 10 } });
  });

  it.each([{ templateId: 'snap-a' }, { snapshotId: 'snap-a' }, { snapshot: 'snap-a' }])(
    'refuses a snapshot source that fixes resources (%j)', async source => {
      expect(provider().sizes.resolve('md', source as any)).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/snapshot/) });
      await expect(provider().instances.create({ sizeClass: 'md', ...source } as any)).rejects.toThrow(/snapshot/);
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it.each([{ cpu: 2 }, { memory: 4096 }, { resources: { cpu: 2 } }, { disk: 20 }])(
    'rejects sizeClass combined with native resources (%j)', async native => {
      await expect(provider().instances.create({ sizeClass: 'md', ...native } as any)).rejects.toMatchObject({ code: 'conflict' });
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  it('boots a snapshot as given and sends the lifetime as ttlMinutes', async () => {
    await provider().instances.create({ templateId: 'snap-a', timeout: 90_000 });
    const [params] = mocks.create.mock.calls[0];
    expect(params.snapshot).toBe('snap-a');
    expect(params.ttlMinutes).toBe(2);
    expect(params.resources).toBeUndefined();
    expect(params.image).toBeUndefined();
  });

  it('routes a region to the v0 target', async () => {
    expect(provider().regions.support()).toMatchObject({ placement: 'selectable', regions: { us: ['us'] } });
  });
});

describe('daytona-v0 lifetime', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('declares no default deadline and moves an existing TTL ms later, in whole minutes from now', async () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const setTtl = vi.fn().mockResolvedValue(undefined);
      const refreshData = vi.fn().mockResolvedValue(undefined);
      const handle: any = { id: 'sb-test', autoDestroyAt: '2026-01-01T00:05:00Z', setTtl, refreshData };
      mocks.create.mockResolvedValue(handle);
      const p = provider();
      expect(p.instances.lifetime).toEqual({ unbounded: true, extendable: true });
      const sandbox: any = await p.instances.create({ timeout: 300_000 });
      await sandbox.extendLifetime(90_000);
      expect(refreshData).toHaveBeenCalled();
      expect(setTtl).toHaveBeenLastCalledWith(7);
      // Due in 10 hours, extended 1 minute: not shortened to 1 minute.
      handle.autoDestroyAt = '2026-01-01T10:00:00Z';
      await sandbox.extendLifetime(60_000);
      expect(setTtl).toHaveBeenLastCalledWith(601);
      // A deadline already passed counts from now.
      handle.autoDestroyAt = '2025-12-31T23:00:00Z';
      await sandbox.extendLifetime(1);
      expect(setTtl).toHaveBeenLastCalledWith(1);
      // getExpiresAt reads the same autoDestroyAt; extend sends it plus ms, as minutes from now.
      handle.autoDestroyAt = '2026-01-01T00:30:00Z';
      const end = await sandbox.getExpiresAt();
      expect(end).toEqual(new Date('2026-01-01T00:30:00Z'));
      await sandbox.extendLifetime(10 * 60_000);
      expect(setTtl.mock.calls.at(-1)[0] * 60_000).toBe(end.getTime() + 10 * 60_000 - now);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a sandbox without a TTL alone', async () => {
    const setTtl = vi.fn();
    const refreshData = vi.fn().mockResolvedValue(undefined);
    mocks.create.mockResolvedValue({ id: 'sb-test', setTtl, refreshData });
    const sandbox: any = await provider().instances.create({});
    await sandbox.extendLifetime(600_000);
    expect(setTtl).not.toHaveBeenCalled();
    expect(await sandbox.getExpiresAt()).toBeNull();
  });
});
