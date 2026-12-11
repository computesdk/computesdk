/**
 * Live volume lifecycle, the shape ComputeSDK's volumes benchmark drives:
 * create a volume, mount it at a path of our own, write, try a second
 * session, destroy, reattach on a new session and read the data back.
 * Skipped without INIS_API_KEY.
 */
import { describe, expect, it } from 'vitest';
import { inis } from '../index';

const MOUNT = '/mnt/bench-volume';

describe.skipIf(!process.env.INIS_API_KEY)('inis volumes (live)', () => {
  it('persists data across sessions at a custom mount path', async () => {
    const compute = inis({});
    const volume = await compute.volume.create({ name: 'csdk-live' });
    const sandboxes: { destroy(): Promise<void> }[] = [];
    try {
      expect(volume.id).toMatch(/^vol_/);
      expect((await compute.volume.get(volume.id))?.id).toBe(volume.id);
      expect((await compute.volume.list()).some((v) => v.id === volume.id)).toBe(true);

      const first = await compute.sandbox.create({ volumes: [{ volume, mountPath: MOUNT }] });
      sandboxes.push(first);
      const write = await first.runCommand(`mountpoint -q ${MOUNT} && echo -n kept > ${MOUNT}/marker && cat /workspace/marker`);
      expect(write).toMatchObject({ exitCode: 0, stdout: 'kept' });

      // One live session holds a volume at a time. The API waits ~30 s for it
      // before a 409; core must not then retry for minutes.
      const started = Date.now();
      const second = await compute.sandbox.create({ volumes: [{ volume, mountPath: MOUNT }] }).catch((e: unknown) => e);
      expect(second).toBeInstanceOf(Error);
      expect(second).toMatchObject({ volumeHeld: true });
      expect(Date.now() - started).toBeLessThan(60_000);

      await first.destroy();
      sandboxes.pop();

      const again = await compute.sandbox.create({ volumes: [{ volume: volume.id, mountPath: MOUNT }] });
      sandboxes.push(again);
      expect((await again.runCommand(`cat ${MOUNT}/marker`)).stdout).toBe('kept');
    } finally {
      for (const s of sandboxes) await s.destroy().catch(() => {});
      await compute.volume.delete(volume.id);
    }
    expect(await compute.volume.get(volume.id)).toBeNull();
  }, 240_000);
});
