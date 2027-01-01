/** Beam lifetime: declaration, create keep-warm, restore, no extend (mock-only). */
import beamClient, { beamOpts, Sandbox, type SandboxInstance } from '@beamcloud/beam-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beam } from '../index';
import { beamMetadata } from '../metadata';

const credentials = { token: 'token', workspaceId: 'workspace' };

function mockBeam() {
  const updateTtl = vi.fn(async (_ttl: number) => {});
  const keepWarm: unknown[] = [];
  vi.spyOn(Sandbox.prototype, 'create').mockImplementation(async function (this: Sandbox) {
    keepWarm.push((this as unknown as { stub: { config: { keepWarmSeconds: unknown } } }).stub.config.keepWarmSeconds);
    return { containerId: 'sandbox-1', updateTtl } as unknown as SandboxInstance;
  });
  vi.spyOn(Sandbox, 'connect').mockResolvedValue({ containerId: 'sandbox-2', updateTtl } as unknown as SandboxInstance);
  vi.spyOn(Sandbox, 'createFromSnapshot').mockResolvedValue({ containerId: 'sandbox-3', updateTtl } as unknown as SandboxInstance);
  vi.spyOn(beamClient, 'request').mockRejectedValue(new Error('no network in tests'));
  return { updateTtl, keepWarm };
}

describe('Beam lifetime (mock-only)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('declares an unbounded lifetime with the five-minute keep-warm the adapter sends by default', () => {
    expect(beam({}).instances.lifetime).toEqual({ unbounded: true, defaultMs: 300_000, extendable: false });
  });

  it('sends the default keep-warm, rounding a create timeout up to whole seconds', async () => {
    const { keepWarm } = mockBeam();
    const provider = beam(credentials);
    const a = await provider.instances.create({});
    expect(keepWarm.at(-1)).toBe(300);
    expect((await a.getInfo()).timeout).toBe(300_000);
    await provider.instances.create({ name: 'b', timeout: 1_500 });
    expect(keepWarm.at(-1)).toBe(2);
    await provider.instances.create({ name: 'c', timeout: 72 * 3_600_000 });
    expect(keepWarm.at(-1)).toBe(72 * 3600);
  });

  it('uses config.timeout as the lifetime default, never as the HTTP timeout', async () => {
    const { keepWarm } = mockBeam();
    await beam({ ...credentials, timeout: 3_600_000 }).instances.create({ name: 'cfg' });
    expect(keepWarm.at(-1)).toBe(3600);
    expect(beamOpts.timeout).toBe(30_000);
    await beam({ ...credentials, timeout: 3_600_000, requestTimeout: 5_000 }).instances.create({ name: 'cfg2' });
    expect(beamOpts.timeout).toBe(5_000);
  });

  it('treats a config timeout of 0 or -1 as unset, not a 1 s keep-warm', async () => {
    const { keepWarm } = mockBeam();
    await beam({ ...credentials, timeout: 0 }).instances.create({ name: 'zero' });
    expect(keepWarm.at(-1)).toBe(300);
    await beam({ ...credentials, timeout: -1 }).instances.create({ name: 'neg' });
    expect(keepWarm.at(-1)).toBe(300);
  });

  it('gives a snapshot restore its lifetime through updateTtl', async () => {
    const { updateTtl } = mockBeam();
    const provider = beam(credentials);
    await provider.instances.create({ snapshotId: 'snap' } as any);
    expect(updateTtl).toHaveBeenLastCalledWith(300);
    const restored = await provider.instances.create({ snapshotId: 'snap', timeout: 7_200_000 } as any);
    expect(updateTtl).toHaveBeenLastCalledWith(7200);
    expect((await restored.getInfo()).timeout).toBe(7_200_000);
  });

  it('declares no extend: beam-js cannot read the current deadline', async () => {
    mockBeam();
    const sandbox = await beam(credentials).instances.create({});
    expect(sandbox.extendLifetime).toBeUndefined();
    expect(beamMetadata().sandbox.lifetime).toEqual(beam({}).instances.lifetime);
  });
});
