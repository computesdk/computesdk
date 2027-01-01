/**
 * Modal GPU declarations (mock-only; no API keys, no sandboxes).
 *
 * Ways the mapping could fail, each covered below:
 * 1. Spot by accident: Modal can preempt every GPU Sandbox, yet a request
 *    without `spot: true` boots one.
 * 2. Wrong card: a plain `H100` (may become an H200) or `A100` (may be 80 GB)
 *    is sent instead of the pinned name, or the count is dropped.
 * 3. Off-list count: A10 above 4 GPUs is accepted.
 * 4. Lost or leaked fields: `gpuClass` reaches Modal, or the gVisor CPU quota
 *    from `sizeClass` isn't applied to a GPU box.
 * 5. Discovery side effects: listing GPUs calls Modal.
 * 6. Late failure: `runtime: 'vm'` (CPU-only on Modal) reaches Modal with a GPU.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { calls: [] as { method: string; args: any[] }[] };
  const record = (method: string, ...args: any[]) => state.calls.push({ method, args });
  const image = (id: string) => ({ imageId: id, build: async () => image(id) });
  class ModalClient {
    apps = { fromName: async (...args: any[]) => { record('apps.fromName', ...args); return { appId: 'ap-1' }; } };
    images = {
      fromId: async (id: string) => { record('images.fromId', id); return image(id); },
      fromRegistry: (tag: string) => { record('images.fromRegistry', tag); return image(tag); },
    };
    sandboxes = {
      create: async (...args: any[]) => { record('sandboxes.create', ...args); return { sandboxId: `sb-${state.calls.length}` }; },
    };
    volumes = { fromName: async () => ({}) };
  }
  class NotFoundError extends Error {}
  class SandboxFilesystemNotFoundError extends Error {}
  return { state, ModalClient, NotFoundError, SandboxFilesystemNotFoundError };
});

vi.mock('modal', () => ({
  ModalClient: h.ModalClient,
  NotFoundError: h.NotFoundError,
  SandboxFilesystemNotFoundError: h.SandboxFilesystemNotFoundError,
  TimeoutError: class extends Error {},
}));

import { modal } from '../index';
import { modalMetadata } from '../metadata';

let n = 0;
const provider = () => modal({ tokenId: 't', tokenSecret: 's', appName: `gpus-${n++}` });
const creates = () => h.state.calls.filter(c => c.method === 'sandboxes.create');

describe('Modal GPU declarations (mock-only)', () => {
  beforeEach(() => { h.state.calls.length = 0; });

  it('declares every GPU as one Modal can take back, without API calls', () => {
    const offerings = modalMetadata().gpus.list();
    expect(offerings.map(o => o.model)).toEqual(['t4', 'l4', 'a10', 'l40s', 'a100-40', 'a100-80', 'rtx-pro-6000', 'h100', 'h200', 'b200', 'b300']);
    expect(offerings.every(o => o.preemptible === true && o.host.kind === 'independent')).toBe(true);
    expect(offerings.find(o => o.model === 'a10')!.counts).toEqual([1, 2, 4]);
    expect(h.state.calls).toEqual([]);
  });

  it('refuses a GPU request that has not accepted spot, before any API call', async () => {
    await expect(provider().instances.create({ gpuClass: { model: 'h100' } }))
      .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported', message: expect.stringContaining('spot: true') });
    expect(h.state.calls).toEqual([]);
  });

  it.each([
    [{ model: 'h100', spot: true }, 'H100!'],
    [{ model: 'a100-40', count: 2, spot: true }, 'A100-40GB:2'],
    [{ model: 'a100-80', count: 8, spot: true }, 'A100-80GB:8'],
    [{ size: 'gpu-24', spot: true }, 'L4'],
    [{ size: 'gpu-48', spot: true }, 'L40S'],
    [{ size: 'gpu-80', count: 4, spot: true }, 'A100-80GB:4'],
    [{ size: 'gpu-96', spot: true }, 'RTX-PRO-6000'],
    [{ size: 'gpu-288', spot: true }, 'B300'],
  ] as const)('sends %j as gpu %s and strips gpuClass', async (gpuClass, gpu) => {
    const sandbox = await provider().instances.create({ gpuClass });
    const params = creates()[0].args[2];
    expect(params).toMatchObject({ gpu, runtime: 'gvisor' });
    expect(params).not.toHaveProperty('gpuClass');
    expect(sandbox.gpuPlacement).toMatchObject({ preemptible: true, provenance: 'adapter-declared' });
  });

  it('refuses A10 above 4 GPUs', async () => {
    await expect(provider().instances.create({ gpuClass: { model: 'a10', count: 8, spot: true } }))
      .rejects.toMatchObject({ code: 'unsupported' });
  });

  it('refuses a GPU on the CPU-only VM runtime before any API call', async () => {
    await expect(provider().instances.create({ runtime: 'vm', gpuClass: { model: 'l4', spot: true } }))
      .rejects.toMatchObject({ name: 'InstanceGpuError', code: 'unsupported', message: expect.stringContaining('gVisor') });
    expect(h.state.calls).toEqual([]);
    expect(modalMetadata().gpus.resolve({ model: 'l4', spot: true }, { runtime: 'gvisor' })).toMatchObject({ status: 'supported' });
  });

  it('applies the gVisor CPU quota of a standard size to a GPU box', async () => {
    await provider().instances.create({ sizeClass: 'md', gpuClass: { model: 'l4', spot: true } });
    expect(creates()[0].args[2]).toMatchObject({ gpu: 'L4', cpu: 1, cpuLimit: 1, memoryMiB: 4096, runtime: 'gvisor' });
  });
});
