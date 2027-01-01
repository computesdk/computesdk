/**
 * Standard GPU requests (mock-only; no API keys, no instances).
 *
 * Ways a GPU request could go wrong, each covered below:
 * 1. Bad request accepted: neither or both of size/model, an unknown model, a
 *    count outside 1/2/4/8, a non-boolean spot, vendor with model, a stray field.
 * 2. Native selector competes: `gpuClass` combined with a native `gpu`,
 *    `gpuType` or `spot`, or a patch that overwrites a caller's native field.
 * 3. Wrong GPU picked: a size lands on a larger card than needed, a card below
 *    the size, an AMD card for CUDA code, or listed models out of order.
 * 4. Spot by accident: a box the provider can take back (or that doesn't say)
 *    is used without `spot: true`.
 * 5. Host can't carry the size: sizeClass above the provider's per-GPU CPU/RAM
 *    cap, a fixed host smaller than the size, or an undeclared host.
 * 6. Silent no-GPU boot: a provider with no GPU contract gets the create, the
 *    request reaches the provider as `gpuClass`, or the size patch is lost.
 * 7. Reroute: multi-provider compute falls back to another provider on a GPU request.
 * 8. Bad declarations: an adapter names an unknown model or count and it's trusted.
 */
import { describe, expect, it, vi } from 'vitest';
import { compute, type DirectProvider } from '../compute';
import {
  GPU_MODELS, GPU_MODEL_NAMES, GPU_SIZE_CLASSES, InstanceGpuError, gpuModelCovers, gpuSizeMemoryGB, isInstanceGpuManager, largestGpuSizeCovered,
  normalizeGpuRequest, type InstanceGpuOffering,
} from '../gpus';
import { defineProvider } from '../provider/factory';
import { applyGpuPatch, createInstanceGpuManager, type InstanceGpuResolver } from '../provider/gpus';
import type { InstanceSizeResolver } from '../provider/sizes';

const independent = { kind: 'independent' } as const;
const offer = (model: InstanceGpuOffering['model'], extra: Partial<InstanceGpuOffering> = {}): InstanceGpuOffering => ({
  model, counts: [1, 2, 4, 8], preemptible: false, host: independent, ...extra,
});

const resolver = (offerings: InstanceGpuOffering[]): InstanceGpuResolver<unknown> => ({
  support: () => ({ offerings }),
  nativeOptions: (offering, count) => ({ accelerator: `${offering.model}x${count}`, ...(offering.preemptible !== false && { spotBox: true }) }),
});

function adapter(gpus?: InstanceGpuResolver<Record<string, unknown>>, sizes?: InstanceSizeResolver<Record<string, unknown>>) {
  const create = vi.fn(async (_config: unknown, options?: Record<string, unknown>) => ({ instance: { options }, instanceId: 'sb_1' }));
  const factory = defineProvider<any, Record<string, unknown>>({
    name: 'gpu-cloud',
    ...(gpus ? { gpus } : {}),
    ...(sizes ? { sizes } : {}),
    methods: {
      instances: {
        create: create as any,
        getById: vi.fn(async () => null),
        list: vi.fn(async () => []),
        destroy: vi.fn(async () => {}),
        runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 })),
        getInfo: vi.fn(async () => ({ id: 'sb_1', provider: 'gpu-cloud', status: 'running', createdAt: new Date(), timeout: 0 })),
        getUrl: vi.fn(async () => ''),
      },
    },
  } as any);
  return { provider: factory({}), create };
}

describe('GPU catalog and sizes', () => {
  it('names sizes by the least GPU memory and covers by that floor', () => {
    expect(GPU_SIZE_CLASSES).toEqual([
      'gpu-16', 'gpu-24', 'gpu-32', 'gpu-40', 'gpu-48', 'gpu-80', 'gpu-96', 'gpu-141', 'gpu-180', 'gpu-192', 'gpu-288',
    ]);
    expect(gpuModelCovers('a100-40', 'gpu-40')).toBe(true);
    expect(gpuModelCovers('a100-40', 'gpu-48')).toBe(false);
    expect(gpuModelCovers('l40s', 'gpu-48')).toBe(true);
    expect(gpuModelCovers('h100', 'gpu-80')).toBe(true);
    expect(gpuModelCovers('h100', 'gpu-96')).toBe(false);
    expect(largestGpuSizeCovered('rtx-pro-6000')).toBe('gpu-96');
    expect(largestGpuSizeCovered('b300')).toBe('gpu-288');
    expect(Object.isFrozen(GPU_MODELS)).toBe(true);
    expect(Object.isFrozen(GPU_MODELS.h100)).toBe(true);
  });

  // Failure mode: a model whose memory falls between two sizes is never the
  // first pick of any size, so a job sized for it gets a bigger, dearer card.
  it('has a size for every model memory, so every model is reachable by size', () => {
    for (const model of GPU_MODEL_NAMES) {
      expect(largestGpuSizeCovered(model), model).toBe(`gpu-${GPU_MODELS[model].memoryGB}`);
    }
    const memories = [...new Set(GPU_MODEL_NAMES.map(model => GPU_MODELS[model].memoryGB))].sort((a, b) => a - b);
    expect(GPU_SIZE_CLASSES.map(gpuSizeMemoryGB)).toEqual(memories);
  });
});

describe('GPU request validation', () => {
  it('fills defaults: one GPU, no spot, nvidia for a size', () => {
    expect(normalizeGpuRequest({ size: 'gpu-24' })).toEqual({ size: 'gpu-24', models: null, count: 1, spot: false, vendor: 'nvidia' });
    expect(normalizeGpuRequest({ model: ['h100', 'h200'], count: 2, spot: true })).toEqual({ size: null, models: ['h100', 'h200'], count: 2, spot: true, vendor: null });
  });

  it.each([
    [{}, /exactly one of size or model/],
    [{ size: 'gpu-24', model: 'h100' }, /exactly one of size or model/],
    [{ size: 'gpu-64' }, /size must be one of/],
    [{ model: 'h1000' }, /unknown GPU model "h1000"/],
    [{ model: [] }, /at least one GPU model/],
    [{ model: ['h100', 'h100'] }, /twice/],
    [{ model: 'h100', count: 3 }, /count must be one of 1, 2, 4, 8/],
    [{ model: 'h100', spot: 'yes' }, /spot must be true or false/],
    [{ model: 'h100', vendor: 'nvidia' }, /vendor goes with size/],
    [{ size: 'gpu-24', vendor: 'intel' }, /vendor must be nvidia or amd/],
    [{ model: 'h100', region: 'us' }, /unknown gpuClass field "region"/],
    ['h100', /must be an object/],
  ])('refuses %j', (request, message) => {
    expect(() => normalizeGpuRequest(request)).toThrow(message);
    try { normalizeGpuRequest(request); } catch (error) { expect((error as InstanceGpuError).code).toBe('invalid'); }
  });

  it('refuses gpuClass next to a native GPU selector before create', async () => {
    const { provider, create } = adapter(resolver([offer('h100')]));
    for (const field of ['gpu', 'gpuType', 'gpuCount', 'spot']) {
      await expect(provider.instances.create({ gpuClass: { model: 'h100' }, [field]: 'x' } as any))
        .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'conflict' });
    }
    expect(create).not.toHaveBeenCalled();
  });
});

describe('GPU matching', () => {
  const manager = createInstanceGpuManager({}, resolver([offer('h100'), offer('l40s'), offer('a100-40'), offer('mi300x'), offer('t4')]));

  it('picks the smallest card that covers a size', () => {
    expect(manager.resolve({ size: 'gpu-16' })).toMatchObject({ status: 'supported', model: 't4', memoryGB: 16 });
    expect(manager.resolve({ size: 'gpu-24' })).toMatchObject({ status: 'supported', model: 'a100-40' });
    expect(manager.resolve({ size: 'gpu-48' })).toMatchObject({ status: 'supported', model: 'l40s' });
    expect(manager.resolve({ size: 'gpu-80' })).toMatchObject({ status: 'supported', model: 'h100' });
    expect(manager.resolve({ size: 'gpu-141' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('no declared GPU matches') });
  });

  it('keeps AMD cards out of a size unless the request asks for amd', () => {
    expect(manager.resolve({ size: 'gpu-141' })).toMatchObject({ status: 'unsupported' });
    expect(manager.resolve({ size: 'gpu-141', vendor: 'amd' })).toMatchObject({ status: 'supported', model: 'mi300x' });
  });

  it('follows the listed model order and the declared counts', () => {
    expect(manager.resolve({ model: ['h200', 'l40s', 'h100'] })).toMatchObject({ status: 'supported', model: 'l40s' });
    const twoOnly = createInstanceGpuManager({}, resolver([offer('h100', { counts: [1, 2] })]));
    expect(twoOnly.resolve({ model: 'h100', count: 8 })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('1, 2 GPU(s) per box') });
  });

  it('never uses a box the provider can take back unless spot is asked for', () => {
    const spotOnly = createInstanceGpuManager({}, resolver([offer('h100', { preemptible: true }), offer('l4', { preemptible: 'unknown' })]));
    expect(spotOnly.resolve({ model: 'h100' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('pass spot: true') });
    expect(spotOnly.resolve({ model: 'l4' })).toMatchObject({ status: 'unsupported' });
    expect(spotOnly.resolve({ model: 'h100', spot: true })).toMatchObject({ status: 'supported', preemptible: true, nativeOptions: { spotBox: true } });
    expect(spotOnly.resolve({ model: 'l4', spot: true })).toMatchObject({ status: 'supported', preemptible: true });
  });

  it('prefers the spot box of a model when spot is allowed, and the on-demand one otherwise', () => {
    const both = createInstanceGpuManager({}, resolver([offer('h100'), offer('h100', { preemptible: true })]));
    expect(both.resolve({ model: 'h100' })).toMatchObject({ preemptible: false, nativeOptions: { accelerator: 'h100x1' } });
    expect(both.resolve({ model: 'h100', spot: true })).toMatchObject({ preemptible: true, nativeOptions: { spotBox: true } });
  });

  it('checks the host CPU/RAM against the standard size', () => {
    const capped = createInstanceGpuManager({}, resolver([offer('h100', { host: { kind: 'independent', maxVcpusPerGpu: 16, maxMemoryMiBPerGpu: 196608 } })]));
    expect(capped.resolve({ model: 'h100' }, { sizeClass: '2xl' })).toMatchObject({ status: 'supported' });
    expect(capped.resolve({ model: 'h100' }, { sizeClass: '3xl' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('above the CPU/RAM') });
    expect(capped.resolve({ model: 'h100', count: 2 }, { sizeClass: '3xl' })).toMatchObject({ status: 'supported' });
    const fixed = createInstanceGpuManager({}, resolver([offer('h100', { host: { kind: 'fixed', vcpusPerGpu: 8, memoryMiBPerGpu: 65536 } })]));
    expect(fixed.resolve({ model: 'h100' }, { sizeClass: 'xl' })).toMatchObject({ status: 'supported' });
    expect(fixed.resolve({ model: 'h100' }, { sizeClass: '2xl' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('below sizeClass 2xl') });
    // The long spelling is the same size: the host check still applies (a skipped check let `2xlarge` through).
    expect(fixed.resolve({ model: 'h100' }, { sizeClass: '2xlarge' } as never)).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('below sizeClass 2xl') });
    expect(capped.resolve({ model: 'h100' }, { sizeClass: '3XLARGE' } as never)).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('above the CPU/RAM') });
    const unknownHost = createInstanceGpuManager({}, resolver([offer('h100', { host: { kind: 'unknown' } })]));
    expect(unknownHost.resolve({ model: 'h100' })).toMatchObject({ status: 'supported' });
    expect(unknownHost.resolve({ model: 'h100' }, { sizeClass: 'md' })).toMatchObject({ status: 'unsupported' });
  });

  it('reports unknown for an adapter without GPU declarations and refuses bad declarations', () => {
    const none = createInstanceGpuManager({});
    expect(isInstanceGpuManager(none)).toBe(true);
    expect(none.list()).toEqual([]);
    expect(none.resolve({ model: 'h100' })).toMatchObject({ status: 'unknown' });
    expect(() => createInstanceGpuManager({}, resolver([offer('h1000' as any)])).list()).toThrow(/unknown GPU model/);
    expect(() => createInstanceGpuManager({}, resolver([offer('h100', { counts: [3] as any })])).list()).toThrow(/invalid GPU counts/);
    expect(() => createInstanceGpuManager({}, resolver([offer('h100', { preemptible: 'maybe' as any })])).list()).toThrow(/invalid preemptible/);
  });
});

describe('GPU create path', () => {
  it('sends the native GPU options, strips gpuClass and records what was declared', async () => {
    const { provider, create } = adapter(resolver([offer('h100')]));
    const instance = await provider.instances.create({ gpuClass: { model: 'h100', count: 2 }, name: 'n' });
    expect(create).toHaveBeenCalledWith(expect.anything(), { name: 'n', accelerator: 'h100x2' });
    expect(instance.gpuPlacement).toEqual({
      requested: { size: null, models: ['h100'], count: 2, spot: false, vendor: null },
      model: 'h100', count: 2, memoryGB: 80, preemptible: false, provenance: 'adapter-declared',
    });
  });

  it('merges a GPU patch into the resources a standard size filled', async () => {
    const sizes: InstanceSizeResolver<Record<string, unknown>> = (_config, profile) => ({
      status: 'supported', nativeOptions: { resources: { cpu: profile.vcpus, memory: profile.memoryMiB / 1024 } },
    });
    const gpus: InstanceGpuResolver<Record<string, unknown>> = {
      support: () => ({ offerings: [offer('h100', { host: { kind: 'independent', maxVcpusPerGpu: 16 } })] }),
      nativeOptions: (_offering, count) => ({ resources: { gpu: count, gpuType: 'H100' } }),
    };
    const { provider, create } = adapter(gpus, sizes);
    await provider.instances.create({ sizeClass: 'lg', gpuClass: { model: 'h100' } });
    expect(create).toHaveBeenCalledWith(expect.anything(), { resources: { cpu: 4, memory: 8, gpu: 1, gpuType: 'H100' } });
    await expect(provider.instances.create({ sizeClass: '3xl', gpuClass: { model: 'h100' } })).rejects.toMatchObject({ code: 'unsupported' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('refuses a patch that would overwrite a caller native field', () => {
    expect(() => applyGpuPatch({ resources: { gpu: 2 } }, { resources: { gpu: 1 } })).toThrow(/resources.gpu/);
    expect(() => applyGpuPatch({ image: 'a' }, { image: 'b' })).toThrow(/cannot combine gpuClass with image/);
    expect(applyGpuPatch({ image: 'a' }, { image: 'a', resources: { gpu: 1 } })).toEqual({ image: 'a', resources: { gpu: 1 } });
    // The same value with keys in another order is not a conflict; a different one still is.
    expect(applyGpuPatch({ placement: { zone: 'a', pool: 'p' } }, { placement: { pool: 'p', zone: 'a' } }))
      .toEqual({ placement: { zone: 'a', pool: 'p' } });
    expect(applyGpuPatch({ resources: { accel: { type: 'h100', n: 1 } } }, { resources: { accel: { n: 1, type: 'h100' } } }))
      .toEqual({ resources: { accel: { type: 'h100', n: 1 } } });
    expect(() => applyGpuPatch({ resources: { accel: { type: 'h100', n: 1 } } }, { resources: { accel: { type: 'h100', n: 2 } } }))
      .toThrow(/resources.accel/);
  });

  it('fails before create on a provider that declares no GPUs', async () => {
    const { provider, create } = adapter();
    await expect(provider.instances.create({ gpuClass: { size: 'gpu-24' } })).rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unknown' });
    expect(create).not.toHaveBeenCalled();
  });

  it('pins the selected provider in multi-provider compute: no fallback, no GPU-less provider', async () => {
    const legacy: DirectProvider = { name: 'legacy', sandbox: { create: vi.fn(), getById: vi.fn(), destroy: vi.fn() } };
    const next: DirectProvider = { name: 'next', sandbox: { create: vi.fn(), getById: vi.fn(), destroy: vi.fn() } };
    const client = compute({ providers: [legacy, next], fallbackOnError: true });
    await expect(client.instances.create({ gpuClass: { model: 'h100' } })).rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unknown' });
    expect(legacy.sandbox!.create).not.toHaveBeenCalled();
    expect(next.sandbox!.create).not.toHaveBeenCalled();
  });
});
