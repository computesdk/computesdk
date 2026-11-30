import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ways the Daytona sizeClass mapping can fail:
// - wrong shape: a class sends CPU/RAM/disk other than its profile, or in the
//   wrong unit (Daytona takes vCPU and GiB, not MiB);
// - snapshot source wins: a v2 snapshot (memory + disk) fixes the size, so a
//   sized create from one must be refused;
// - dropped field: the create path drops `resources` or `image`, or flattens
//   them where the SDK does not read them;
// - wrong refusal: a class Daytona v2 offers (up to 64 vCPU / 128 GiB) is refused;
// - conflict accepted: sizeClass combined with native cpu/memory/resources.
const mocks = vi.hoisted(() => ({ create: vi.fn(), createFromSnapshot: vi.fn(), createFromBuild: vi.fn(), get: vi.fn(), snapshotGet: vi.fn() }));

vi.mock('@daytona/sdk', () => ({
  Daytona: class {
    v2 = {
      create: mocks.create, createFromSnapshot: mocks.createFromSnapshot, createFromBuild: mocks.createFromBuild,
      get: mocks.get, snapshots: { get: mocks.snapshotGet },
    };
  },
}));

vi.mock('@daytona/sdk/v2', () => ({
  ImageBuilder: { fromRegistry: (ref: string) => ({ registryRef: ref }) },
  NotFoundError: class extends Error {},
  Sandbox: class {},
}));

import { daytona } from '../index';

const GiB = 1024;
const provider = () => daytona({ apiKey: 'test-key' });

describe('daytona sizeClass', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test' });
    mocks.createFromBuild.mockResolvedValue({ id: 'sb-build' });
  });

  it.each([
    ['xs', { cpu: 1, memory: 1 }, { vcpus: 1, memoryMiB: GiB }],
    ['sm', { cpu: 1, memory: 2, disk: 10 }, { vcpus: 1, memoryMiB: 2 * GiB, diskMiB: 10 * GiB }],
    ['md', { cpu: 2, memory: 4, disk: 20 }, { vcpus: 2, memoryMiB: 4 * GiB, diskMiB: 20 * GiB }],
    ['lg', { cpu: 4, memory: 8, disk: 40 }, { vcpus: 4, memoryMiB: 8 * GiB, diskMiB: 40 * GiB }],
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
    'accepts %s within the v2 sandbox limit', async (sizeClass, cpu, memory) => {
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

    mocks.createFromSnapshot.mockResolvedValue({ id: 'sb-snap' });
    await provider().instances.create({ snapshotId: 'snap-a' });
    const [snapshot, snapParams] = mocks.createFromSnapshot.mock.calls[0];
    expect(snapshot).toBe('snap-a');
    expect(snapParams.resources).toBeUndefined();
  });
});

describe('daytona v2 create options', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test' });
    mocks.createFromBuild.mockResolvedValue({ id: 'sb-build' });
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
    mocks.createFromSnapshot.mockResolvedValue({ id: 'sb-snap' });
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
});
