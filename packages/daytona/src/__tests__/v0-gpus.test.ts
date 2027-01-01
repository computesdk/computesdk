import { beforeEach, describe, expect, it, vi } from 'vitest';

// Ways the daytona-v0 GPU mapping can fail:
// - spot by accident: a request without `spot: true` sends `spot: true`, or a
//   spot request boots on-demand;
// - wrong wire shape: the GPU count/type miss `resources`, or replace the CPU/RAM
//   a standard size put there; the type name isn't Daytona's (`RTX-PRO-6000`);
// - silent default boot: no image is sent, so v0 boots the default snapshot and
//   ignores `resources`; or a snapshot source is accepted with a GPU request;
// - host cap ignored: sizeClass above 16 vCPU / 192 GiB per GPU is sent;
// - wrong region promise: a GPU create claims `us`/`eu` though Daytona runs it in `earth`;
// - not ephemeral: Daytona's API refuses a GPU sandbox unless it is ephemeral
//   (400 "GPU sandboxes must be ephemeral; set autoDeleteInterval to 0", seen live
//   on 2027-01-01), so a GPU create that omits `autoDeleteInterval: 0`, or lets a
//   caller's non-zero interval or `ephemeral: false` through, never boots;
// - pause deletes: stopping an ephemeral sandbox deletes it, so `pause` (a stop on
//   v0) must refuse a GPU or ephemeral box instead of destroying it.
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
    expect(params.autoDeleteInterval).toBe(0);
    expect(params.spot).toBeUndefined();
    expect(params.gpuClass).toBeUndefined();
    expect(sandbox.gpuPlacement).toMatchObject({ model: 'h100', count: 2, preemptible: false });
  });

  it('sends spot only when the request accepts it', async () => {
    const sandbox = await provider().instances.create({ gpuClass: { model: 'rtx-pro-6000', spot: true } });
    const [params] = mocks.create.mock.calls[0];
    expect(params).toMatchObject({ spot: true, autoDeleteInterval: 0, resources: { gpu: 1, gpuType: 'RTX-PRO-6000' } });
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

  it('makes every GPU create ephemeral, as Daytona requires', async () => {
    await provider().instances.create({ gpuClass: { size: 'gpu-24' } });
    expect(mocks.create.mock.calls[0][0]).toMatchObject({ autoDeleteInterval: 0, resources: { gpu: 1, gpuType: 'RTX-4090' } });
    // A caller's own 0 agrees with it; ephemeral: true means the same thing to Daytona.
    await provider().instances.create({ gpuClass: { model: 'h100' }, autoDeleteInterval: 0, ephemeral: true } as any);
    expect(mocks.create.mock.calls[1][0]).toMatchObject({ autoDeleteInterval: 0, ephemeral: true });
    expect(provider().gpus.resolve({ model: 'h100' })).toMatchObject({ nativeOptions: { autoDeleteInterval: 0 } });
  });

  it('refuses a GPU create that asks to outlive a stop', async () => {
    await expect(provider().instances.create({ gpuClass: { model: 'h100' }, autoDeleteInterval: 60 } as any))
      .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'conflict', message: expect.stringContaining('autoDeleteInterval') });
    await expect(provider().instances.create({ gpuClass: { model: 'h100' }, ephemeral: false } as any))
      .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported', message: expect.stringContaining('ephemeral') });
    expect(provider().gpus.resolve({ model: 'h100' }, { ephemeral: false } as any)).toMatchObject({ status: 'unsupported' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('refuses to pause a GPU box, since a stop would delete it', async () => {
    const stop = vi.fn();
    mocks.create.mockResolvedValue({ id: 'sb-gpu', gpu: 1, autoDeleteInterval: 0, stop });
    const sandbox = await provider().instances.create({ gpuClass: { model: 'h100' } });
    await expect(sandbox.pause!()).rejects.toThrow(/ephemeral/);
    expect(stop).not.toHaveBeenCalled();
    // A CPU box still pauses as a stop.
    mocks.create.mockResolvedValue({ id: 'sb-cpu', gpu: 0, autoDeleteInterval: -1, stop });
    const cpu = await provider().instances.create({});
    await cpu.pause!();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
