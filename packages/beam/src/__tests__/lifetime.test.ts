/** Beam lifetime: declared default and `extendLifetime` through `updateTtl` (mock-only). */
import beamClient, { Sandbox, type SandboxInstance } from '@beamcloud/beam-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beam } from '../index';

const credentials = { token: 'token', workspaceId: 'workspace' };

function mockBeam() {
  const updateTtl = vi.fn(async (_ttl: number) => {});
  vi.spyOn(Sandbox.prototype, 'create').mockImplementation(async () => ({ containerId: 'sandbox-1', updateTtl }) as unknown as SandboxInstance);
  vi.spyOn(Sandbox, 'connect').mockResolvedValue({ containerId: 'sandbox-2', updateTtl } as unknown as SandboxInstance);
  vi.spyOn(beamClient, 'request').mockRejectedValue(new Error('no network in tests'));
  return { updateTtl };
}

describe('Beam lifetime (mock-only)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('declares the five-minute keep-warm the adapter sends by default', () => {
    expect(beam({}).instances.lifetime).toEqual({ defaultMs: 300_000, extendable: true });
  });

  it('renews the keep-warm from now in whole seconds', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.create({});
    await sandbox.extendLifetime!(1_500);
    expect(updateTtl).toHaveBeenLastCalledWith(2);
    await sandbox.extendLifetime!(3_600_000);
    expect(updateTtl).toHaveBeenLastCalledWith(3600);
  });

  it('renews a sandbox reached by getById', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.getById('sandbox-2');
    await sandbox!.extendLifetime!(60_000);
    expect(updateTtl).toHaveBeenCalledWith(60);
  });

  it('leaves a sandbox created to never time out without a deadline', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.create({ keepWarmSeconds: -1 } as any);
    await sandbox.extendLifetime!(60_000);
    expect(updateTtl).not.toHaveBeenCalled();
  });

  it('rejects a non-positive extension', async () => {
    const { updateTtl } = mockBeam();
    const sandbox = await beam(credentials).instances.create({});
    await expect(sandbox.extendLifetime!(0)).rejects.toThrow(/positive/);
    expect(updateTtl).not.toHaveBeenCalled();
  });
});
