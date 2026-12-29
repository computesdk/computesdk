import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ways the daytona-v0 GPU mapping can fail:
// - spot by accident: a request without `spot: true` sends `spot: true`, or a
//   spot request boots on-demand;
// - wrong wire shape: the GPU count/type miss `resources`, or replace the CPU/RAM
//   a standard size put there; the type name isn't Daytona's (`RTX-PRO-6000`);
// - silent default boot: no image is sent, so v0 boots the default snapshot and
//   ignores `resources`; or a snapshot source is accepted with a GPU request;
// - host cap ignored: sizeClass above 16 vCPU / 192 GiB per GPU is sent;
// - wrong region promise: a GPU create claims `us`/`eu` though Daytona runs it in `earth`.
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

const provider = () => daytonaV0({ apiKey: 'test-key' });

describe('daytona-v0 gpuClass', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.create.mockResolvedValue({ id: 'sb-test' });
  });

  it('declares each GPU type on-demand and spot', () => {
    const offerings = provider().gpus.list();
    const models = [...new Set(offerings.map(o => o.model))];
    expect(models).toEqual(['h100', 'h200', 'b200', 'b300', 'rtx-pro-6000', 'rtx-4090', 'rtx-5090', 'l40s', 'mi355x']);
    for (const model of models) {
      expect(offerings.filter(o => o.model === model).map(o => o.preemptible)).toEqual([false, true]);
    }
  });

  it('boots an on-demand GPU by default, with an image', async () => {
    const sandbox = await provider().instances.create({ gpuClass: { model: 'h100', count: 2 } });
    const [params] = mocks.create.mock.calls[0];
    expect(params.resources).toEqual({ gpu: 2, gpuType: 'H100' });
    expect(params.image).toBe('node:22');
    expect(params.spot).toBeUndefined();
    expect(params.gpuClass).toBeUndefined();
    expect(sandbox.gpuPlacement).toMatchObject({ model: 'h100', count: 2, preemptible: false });
  });

  it('sends spot only when the request accepts it', async () => {
    const sandbox = await provider().instances.create({ gpuClass: { model: 'rtx-pro-6000', spot: true } });
    const [params] = mocks.create.mock.calls[0];
    expect(params).toMatchObject({ spot: true, resources: { gpu: 1, gpuType: 'RTX-PRO-6000' } });
    expect(sandbox.gpuPlacement).toMatchObject({ preemptible: true });
  });

  it('picks the card each size names, with no bigger card standing in', () => {
    const picks = (['gpu-24', 'gpu-32', 'gpu-48', 'gpu-80', 'gpu-96', 'gpu-141', 'gpu-180', 'gpu-288'] as const)
      .map(size => provider().gpus.resolve({ size }))
      .map(resolution => resolution.status === 'supported' ? resolution.model : resolution.status);
    expect(picks).toEqual(['rtx-4090', 'rtx-5090', 'l40s', 'h100', 'rtx-pro-6000', 'h200', 'b200', 'b300']);
    expect(provider().gpus.resolve({ size: 'gpu-288', vendor: 'amd' })).toMatchObject({ model: 'mi355x' });
  });

  it('merges the GPU into the CPU/RAM of a standard size and keeps a caller image', async () => {
    await provider().instances.create({ sizeClass: 'xl', gpuClass: { size: 'gpu-48' }, image: 'pytorch/pytorch:latest' } as any);
    const [params] = mocks.create.mock.calls[0];
    expect(params.resources).toEqual({ cpu: 8, memory: 16, gpu: 1, gpuType: 'L40S' });
    expect(params.image).toBe('pytorch/pytorch:latest');
  });

  it('refuses a size above the per-GPU cap, and a snapshot source', async () => {
    await expect(provider().instances.create({ sizeClass: '3xl', gpuClass: { model: 'h100' } }))
      .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported' });
    await expect(provider().instances.create({ snapshotId: 'snap', gpuClass: { model: 'h100' } }))
      .rejects.toMatchObject({ code: 'unsupported', message: expect.stringContaining('snapshot') });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('does not promise a region for a GPU create', async () => {
    const p = provider();
    expect(p.regions.support({ gpuClass: { model: 'h100' } } as any)).toMatchObject({ placement: 'provider-placed' });
    expect(p.regions.support()).toMatchObject({ placement: 'selectable' });
    await expect(p.instances.create({ gpuClass: { model: 'h100' }, regionClass: 'us', regionMode: 'only' }))
      .rejects.toMatchObject({ name: 'RegionError' });
    await p.instances.create({ gpuClass: { model: 'h100' }, regionClass: 'us' });
    expect(mocks.create.mock.calls[0][0].target).toBeUndefined();
  });
});
