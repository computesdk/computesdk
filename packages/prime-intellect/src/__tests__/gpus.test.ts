/**
 * Prime Intellect GPU declarations and their create mapping (mock-only).
 *
 * Ways the mapping could fail, each covered below:
 * 1. Spot by accident: a request without `spot: true` boots a spot box, or a spot
 *    request boots on-demand (and hits the on-demand beta gate).
 * 2. Wrong card: the wrong `gpu_type` string, or the count is dropped.
 * 3. Off-list: a model Prime doesn't offer on sandboxes, an AMD size, or a count
 *    above the account's `gpuLimit` is accepted.
 * 4. Lost or leaked fields: `gpuClass` reaches Prime, or the host size from
 *    `sizeClass` is dropped from a GPU create.
 * 5. Discovery side effects: listing or resolving GPUs calls Prime.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { primeIntellect } from '../index';
import { PRIME_INTELLECT_GPU_PRICES_USD_PER_HOUR, PRIME_INTELLECT_GPU_TYPES, primeIntellectGpuModel, primeIntellectMetadata } from '../metadata';
import { json, sandbox, startStub } from './stub';
import type { Stub } from './stub';

const stubs: Stub[] = [];
afterEach(async () => { while (stubs.length > 0) await stubs.pop()!.close(); });

async function prime() {
  const stub = await startStub((req, res) => json(res, 201, sandbox({ gpuCount: req.json?.gpu_count ?? 0, gpuType: req.json?.gpu_type ?? null })));
  stubs.push(stub);
  return { stub, provider: primeIntellect({ apiKey: 'k', baseUrl: stub.baseUrl }), body: () => stub.requests[0]!.json };
}

describe('Prime Intellect GPU declarations', () => {
  it('declares an on-demand and a spot offering of each sandbox GPU, 1-8 GPUs, without API calls', () => {
    const offerings = primeIntellectMetadata().gpus.list();
    expect(offerings.map(o => `${o.model}${o.preemptible ? '-spot' : ''}`)).toEqual([
      'a100-80', 'a100-80-spot', 'h100', 'h100-spot', 'rtx-pro-6000', 'rtx-pro-6000-spot', 'h200', 'h200-spot',
    ]);
    expect(offerings.every(o => o.counts.join() === '1,2,4,8')).toBe(true);
    expect(offerings.every(o => o.host.kind === 'independent')).toBe(true);
    expect(offerings[0]!.host).toEqual({ kind: 'independent', maxVcpusPerGpu: 48, maxMemoryMiBPerGpu: 196 * 1024 });
  });

  it('has a list price for every declared model', () => {
    for (const model of Object.keys(PRIME_INTELLECT_GPU_TYPES)) {
      expect(PRIME_INTELLECT_GPU_PRICES_USD_PER_HOUR[model as 'h100']).toMatchObject({ onDemand: expect.any(Number), spot: expect.any(Number) });
    }
    expect(PRIME_INTELLECT_GPU_PRICES_USD_PER_HOUR.h100).toEqual({ onDemand: 4.29, spot: 2.145 });
    expect(PRIME_INTELLECT_GPU_PRICES_USD_PER_HOUR['a100-80']).toEqual({ onDemand: 2.5, spot: 1.25 });
  });

  it('caps declared counts at gpuLimit (the account default is 2)', () => {
    expect(primeIntellectMetadata({ gpuLimit: 2 }).gpus.list()[0]!.counts).toEqual([1, 2]);
    expect(primeIntellectMetadata({ gpuLimit: 2 }).gpus.resolve({ model: 'h100', count: 4, spot: true })).toMatchObject({ status: 'unsupported' });
    expect(primeIntellectMetadata({ gpuLimit: 0 }).gpus.resolve({ model: 'h100' })).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('gpuLimit') });
  });

  it('resolves on-demand unless spot is asked for', () => {
    const gpus = primeIntellectMetadata().gpus;
    expect(gpus.resolve({ model: 'h100' })).toMatchObject({ status: 'supported', preemptible: false, nativeOptions: { gpu_count: 1, gpu_type: 'H100_80GB', spot: false } });
    expect(gpus.resolve({ model: 'h100', spot: true })).toMatchObject({ status: 'supported', preemptible: true, nativeOptions: { spot: true } });
  });

  it.each([
    [{ model: 'h100', spot: true }, { gpu_count: 1, gpu_type: 'H100_80GB', spot: true }],
    [{ model: 'h200', count: 8 }, { gpu_count: 8, gpu_type: 'H200_141GB', spot: false }],
    [{ model: 'rtx-pro-6000', count: 2, spot: true }, { gpu_count: 2, gpu_type: 'RTX_PRO_6000', spot: true }],
    [{ size: 'gpu-80', count: 4 }, { gpu_count: 4, gpu_type: 'A100_80GB', spot: false }],
    [{ size: 'gpu-24', spot: true }, { gpu_count: 1, gpu_type: 'A100_80GB', spot: true }],
    [{ size: 'gpu-96' }, { gpu_count: 1, gpu_type: 'RTX_PRO_6000', spot: false }],
    [{ size: 'gpu-141', spot: true }, { gpu_count: 1, gpu_type: 'H200_141GB', spot: true }],
    [{ model: ['b200', 'h100'] }, { gpu_count: 1, gpu_type: 'H100_80GB', spot: false }],
  ] as const)('creates %j as %j and strips gpuClass', async (gpuClass, expected) => {
    const { provider, body } = await prime();
    const instance = await provider.instances.create({ gpuClass });
    expect(body()).toMatchObject(expected);
    expect(body()).not.toHaveProperty('gpuClass');
    expect(instance.gpuPlacement).toMatchObject({ count: expected.gpu_count, preemptible: expected.spot, provenance: 'adapter-declared' });
  });

  it('sends the host size of a GPU box as cpu_cores / memory_gb', async () => {
    const { provider, body } = await prime();
    await provider.instances.create({ sizeClass: 'xl', gpuClass: { model: 'h100', spot: true } });
    expect(body()).toMatchObject({ cpu_cores: 8, memory_gb: 16, gpu_count: 1, gpu_type: 'H100_80GB', spot: true });
  });

  it.each([
    [{ model: 't4' }, /no declared GPU/],
    [{ model: 'b200' }, /no declared GPU/],
    [{ size: 'gpu-180' }, /no declared GPU/],
    [{ size: 'gpu-192', vendor: 'amd' }, /no declared GPU/],
  ] as const)('refuses %j before any API call', async (gpuClass, reason) => {
    const { provider, stub } = await prime();
    await expect(provider.instances.create({ gpuClass })).rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported', message: expect.stringMatching(reason) });
    expect(stub.requests).toEqual([]);
  });

  it('refuses gpuClass combined with native gpu fields', async () => {
    const { provider, stub } = await prime();
    await expect(provider.instances.create({ gpuClass: { model: 'h100' }, gpu_type: 'H100_80GB' } as never)).rejects.toMatchObject({ code: 'conflict' });
    await expect(provider.instances.create({ gpuClass: { model: 'h100' }, spot: true } as never)).rejects.toMatchObject({ code: 'conflict' });
    expect(stub.requests).toEqual([]);
  });

  it('maps Prime gpu_type names (create aliases and canonical) back to models', () => {
    expect(primeIntellectGpuModel('RTX_PRO_6000B_96GB')).toBe('rtx-pro-6000');
    expect(primeIntellectGpuModel('rtx-pro-6000')).toBe('rtx-pro-6000');
    expect(primeIntellectGpuModel('H100')).toBe('h100');
    expect(primeIntellectGpuModel('h100 80gb')).toBe('h100');
    expect(primeIntellectGpuModel('A100_40GB')).toBeUndefined();
    expect(primeIntellectGpuModel('RTX')).toBeUndefined();
    expect(primeIntellectGpuModel(null)).toBeUndefined();
  });
});
