/**
 * Beam standard GPU requests (mock-only; no API keys, no sandboxes booted).
 *
 * Ways the mapping could fail, each covered below:
 * - Wrong name: a standard model reaches beam-js under a name outside its
 *   `GpuType` enum (e.g. `RTX-4090` instead of `RTX4090`, `A10` for `A10G`).
 * - Over-claim: more than one GPU per box, a spot (preemptible) box, or a
 *   model beam-js doesn't list (H200/B200/B300, Modal's `a10`) is declared.
 * - Lost size: `sizeClass` plus `gpuClass` answers `unknown`, or the GPU
 *   create drops the size's cpu/memory.
 * - Silent CPU boot: a snapshot restore (which takes no options) or a sandbox
 *   attach accepts a GPU request and boots without the GPU.
 * - Leak: the SDK-only `gpuClass` reaches the beam-js Sandbox config.
 * - Regression: a native `gpu`/`gpuCount` create no longer reaches beam-js
 *   untouched, or silently merges with a standard request.
 */
import beamClient, { Sandbox, type SandboxInstance } from '@beamcloud/beam-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beam } from '../index';
import { beamGpus, beamMetadata } from '../metadata';

const credentials = { token: 'token', workspaceId: 'workspace' };

const BEAM_NAMES = [
  ['t4', 'T4'], ['l4', 'L4'], ['a10g', 'A10G'], ['a100-40', 'A100-40'], ['a100-80', 'A100-80'],
  ['h100', 'H100'], ['a6000', 'A6000'], ['rtx-4090', 'RTX4090'], ['l40s', 'L40S'],
] as const;

/** beam-js 1.1.7 `GpuTypeLiteral`, minus "" and "any". */
const BEAM_JS_GPU_TYPES = ['T4', 'L4', 'A10G', 'A100-40', 'A100-80', 'H100', 'A6000', 'RTX4090', 'L40S'];

type CreateOptions = Parameters<ReturnType<typeof beam>['instances']['create']>[0];

function mockBeam() {
  const configs: Record<string, unknown>[] = [];
  const create = vi.spyOn(Sandbox.prototype, 'create').mockImplementation(async function (this: Sandbox) {
    configs.push({ ...(this as unknown as { stub: { config: Record<string, unknown> } }).stub.config });
    return { containerId: `sandbox-${configs.length}` } as unknown as SandboxInstance;
  });
  const fromSnapshot = vi.spyOn(Sandbox, 'createFromSnapshot').mockResolvedValue({ containerId: 'restored' } as unknown as SandboxInstance);
  const request = vi.spyOn(beamClient, 'request').mockRejectedValue(new Error('no network in tests'));
  return { configs, create, fromSnapshot, request };
}

describe('Beam GPU declarations', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('declares every beam-js GpuType, one on-demand GPU per box on an independent host', () => {
    const offerings = beam({}).gpus.list();
    expect(offerings.map(o => o.model)).toEqual(BEAM_NAMES.map(([model]) => model));
    for (const offering of offerings) {
      expect(offering).toEqual({ model: offering.model, counts: [1], preemptible: false, host: { kind: 'independent' } });
    }
  });

  it('sends only names in the beam-js GpuType enum', () => {
    const names = beam({}).gpus.list().map(o => beamGpus.nativeOptions(o, 1, {}).gpu);
    expect(names).toEqual(BEAM_NAMES.map(([, name]) => name));
    expect(names.every(name => BEAM_JS_GPU_TYPES.includes(name as string))).toBe(true);
    expect(new Set(names).size).toBe(BEAM_JS_GPU_TYPES.length);
  });

  it.each(BEAM_NAMES)('resolves model %s to gpu=%s, gpuCount=1', (model, name) => {
    expect(beam({}).gpus.resolve({ model })).toMatchObject({
      status: 'supported', model, count: 1, preemptible: false, provenance: 'adapter-declared',
      nativeOptions: { gpu: name, gpuCount: 1 },
    });
  });

  it('metadata and the full adapter declare the same GPUs', () => {
    for (const config of [{}, credentials]) {
      expect(beamMetadata(config).gpus.list()).toEqual(beam(config).gpus.list());
      for (const [model] of BEAM_NAMES) {
        expect(beamMetadata(config).gpus.resolve({ model })).toEqual(beam(config).gpus.resolve({ model }));
      }
      for (const extra of [{ snapshotId: 'chk' }, { sandboxId: 'sb' }]) {
        expect(beamMetadata(config).gpus.resolve({ model: 'h100' }, extra as never)).toEqual(beam(config).gpus.resolve({ model: 'h100' }, extra as never));
      }
    }
  });

  it.each([
    ['gpu-16', 't4'], ['gpu-24', 'l4'], ['gpu-40', 'a100-40'], ['gpu-48', 'a6000'], ['gpu-80', 'a100-80'],
  ] as const)('resolves the memory floor %s to the smallest covering model (%s)', (size, model) => {
    expect(beam({}).gpus.resolve({ size })).toMatchObject({ status: 'supported', model });
  });

  it.each(['gpu-96', 'gpu-141', 'gpu-180', 'gpu-288'] as const)('refuses %s: no declared Beam GPU has that much memory', size => {
    expect(beam({}).gpus.resolve({ size })).toMatchObject({ status: 'unsupported' });
  });

  it('refuses AMD, since Beam declares only NVIDIA', () => {
    expect(beam({}).gpus.resolve({ size: 'gpu-16', vendor: 'amd' })).toMatchObject({ status: 'unsupported' });
  });

  it('honors model preference order', () => {
    expect(beam({}).gpus.resolve({ model: ['h200', 'h100', 'l4'] })).toMatchObject({ status: 'supported', model: 'h100', nativeOptions: { gpu: 'H100' } });
  });

  it.each(['a10', 'h200', 'b200', 'b300', 'rtx-pro-6000', 'rtx-5090', 'mi355x'] as const)('refuses undeclared model %s', model => {
    expect(beam({}).gpus.resolve({ model })).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/no declared GPU matches/) });
  });

  it.each([2, 4, 8] as const)('refuses %d GPUs per box', count => {
    expect(beam({}).gpus.resolve({ model: 'h100', count })).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/declares 1 GPU/) });
  });

  it('serves a spot request with an on-demand box (Beam has no spot GPUs)', () => {
    expect(beam({}).gpus.resolve({ model: 'l4', spot: true })).toMatchObject({ status: 'supported', model: 'l4', preemptible: false });
    expect(beam({}).gpus.resolve({ model: 'l4', spot: false })).toMatchObject({ status: 'supported', preemptible: false });
  });

  it('host check: any standard size fits beside a Beam GPU', () => {
    for (const sizeClass of ['xs', 'lg', '3xl'] as const) {
      expect(beam({}).gpus.resolve({ model: 'h100' }, { sizeClass })).toMatchObject({ status: 'supported' });
    }
  });

  it.each([{ snapshotId: 'chk-1' }, { sandboxId: 'sb-1' }])('declares no GPUs for %j (restore/attach ignores options)', extra => {
    expect(beam({}).gpus.list(extra as never)).toEqual([]);
    expect(beam({}).gpus.resolve({ model: 'h100' }, extra as never)).toMatchObject({ status: 'unsupported', reason: expect.stringMatching(/snapshot restore or sandbox attach/) });
  });
});

describe('Beam GPU creates (mock-only)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('boots { sizeClass: "lg", gpuClass: { model: "h100" } } with the size and the GPU', async () => {
    const { configs, request } = mockBeam();
    const sandbox = await beam(credentials).instances.create({ sizeClass: 'lg', gpuClass: { model: 'h100' } });
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({ cpu: 4, memory: 8192, gpu: 'H100', gpuCount: 1 });
    expect(configs[0]).not.toHaveProperty('gpuClass');
    expect(configs[0]).not.toHaveProperty('sizeClass');
    expect(sandbox.sizing).toMatchObject({ requested: { sizeClass: 'lg' }, resolved: { vcpus: 4, memoryMiB: 8192 } });
    expect(sandbox.gpuPlacement).toEqual({
      requested: { size: null, models: ['h100'], count: 1, spot: false, vendor: null },
      model: 'h100', count: 1, memoryGB: 80, preemptible: false, provenance: 'adapter-declared',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('boots a GPU without a size at the default memory', async () => {
    const { configs } = mockBeam();
    await beam(credentials).instances.create({ gpuClass: { size: 'gpu-24' } });
    expect(configs[0]).toMatchObject({ gpu: 'L4', gpuCount: 1, memory: 1024 });
  });

  it('keeps image, envs, name and region fields alongside a GPU', async () => {
    const { configs } = mockBeam();
    const sandbox = await beam(credentials).instances.create({
      sizeClass: 'md', gpuClass: { model: 'rtx-4090' }, image: 'nvidia/cuda:12.4.1-runtime-ubuntu22.04', envs: { A: '1' }, name: 'gpu-box', regionClass: 'us',
    } as CreateOptions);
    expect(configs[0]).toMatchObject({ cpu: 2, memory: 4096, gpu: 'RTX4090', gpuCount: 1, env: { A: '1' }, name: 'gpu-box' });
    expect((configs[0]!.image as { config?: { baseImage?: string } }).config?.baseImage).toBe('nvidia/cuda:12.4.1-runtime-ubuntu22.04');
    expect(sandbox.regionPlacement).toMatchObject({ region: 'us' });
  });

  it('builds a separate stub per GPU model instead of reusing a cached one', async () => {
    const { configs } = mockBeam();
    const provider = beam(credentials);
    await provider.instances.create({ sizeClass: 'md' });
    await provider.instances.create({ sizeClass: 'md', gpuClass: { model: 't4' } });
    await provider.instances.create({ sizeClass: 'md', gpuClass: { model: 'l4' } });
    expect(configs.map(c => c.gpu)).toEqual(['', 'T4', 'L4']);
  });

  it.each([{ snapshotId: 'chk-1' }, { sandboxId: 'sb-1' }])('refuses a GPU create with %j before any vendor call', async extra => {
    const { create, fromSnapshot, request } = mockBeam();
    await expect(beam(credentials).instances.create({ gpuClass: { model: 'h100' }, ...extra })).rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported' });
    expect(fromSnapshot).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { gpuClass: { model: 'h100', count: 2 } },
    { gpuClass: { model: 'h200' } },
    { gpuClass: { size: 'gpu-141' } },
  ])('refuses an undeclared request %j before any vendor call', async options => {
    const { create } = mockBeam();
    await expect(beam(credentials).instances.create(options as CreateOptions)).rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported' });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([{ gpu: 'T4' }, { gpu: 'H100' }, { gpuCount: 1 }])('refuses gpuClass combined with native %j before any vendor call', async extra => {
    const { create } = mockBeam();
    await expect(beam(credentials).instances.create({ gpuClass: { model: 'h100' }, ...extra } as CreateOptions))
      .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'conflict' });
    expect(create).not.toHaveBeenCalled();
  });

  it('still passes a native gpu/gpuCount create through untouched', async () => {
    const { configs } = mockBeam();
    const sandbox = await beam(credentials).instances.create({ gpu: 'A10G', gpuCount: 2 } as CreateOptions);
    expect(configs[0]).toMatchObject({ gpu: 'A10G', gpuCount: 2, memory: 1024 });
    expect(sandbox.gpuPlacement).toBeUndefined();
  });
});
