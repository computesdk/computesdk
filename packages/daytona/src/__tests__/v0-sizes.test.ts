import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ways the daytona-v0 create mapping can fail:
// - wrong client: the create goes to the v2 client instead of `.v0`;
// - wrong shape: a class sends CPU/RAM/disk other than its profile, or in the
//   wrong unit (Daytona takes vCPU and GiB, not MiB);
// - silent default boot: resources are sent without an image, so v0 boots the
//   default snapshot (1 vCPU / 1 GiB) and ignores them; or a snapshot source
//   wins over the requested size;
// - wrong refusal: a class above v0's 4 vCPU / 8 GiB limit is accepted;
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

  it.each(['xl', '2xl', '3xl'] as const)('refuses %s above the v0 sandbox limit without creating', async sizeClass => {
    const p = provider();
    expect(p.sizes.resolve(sizeClass)).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/4 vCPU.*8 GiB/) });
    await expect(p.instances.create({ sizeClass })).rejects.toMatchObject({ code: 'unsupported' });
    expect(mocks.create).not.toHaveBeenCalled();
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
