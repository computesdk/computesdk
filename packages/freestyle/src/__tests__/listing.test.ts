/**
 * Freestyle instance/snapshot listings must page past the first 200 entries
 * instead of silently truncating (mocked SDK).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { freestyle } from '../index';

const TOTAL = 250;

const vmsList = vi.fn(async ({ limit = 200, offset = 0 }: { limit?: number; offset?: number } = {}) => ({
  vms: Array.from({ length: Math.max(0, Math.min(limit, TOTAL - offset)) }, (_, i) => ({ id: `vm-${offset + i}` })),
  totalCount: TOTAL,
  runningCount: 0,
  startingCount: 0,
  pausingCount: 0,
  pausedCount: 0,
  stoppedCount: 0,
}));

const snapshotsList = vi.fn(async ({ limit = 200, offset = 0 }: { limit?: number; offset?: number } = {}) => ({
  snapshots: Array.from({ length: Math.max(0, Math.min(limit, TOTAL - offset)) }, (_, i) => ({
    id: `snap-${offset + i}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    sourceVmId: 'vm-1',
  })),
  totalCount: TOTAL,
}));

vi.mock('freestyle', () => ({
  FreestyleApiError: class extends Error {},
  Freestyle: class {
    vms = {
      list: vmsList,
      ref: (id: string) => ({ id }),
      snapshots: { list: snapshotsList },
    };
  },
}));

const provider = () => freestyle({ apiKey: 'listing-test-key' });

describe('Freestyle listings (mocked SDK)', () => {
  afterEach(() => {
    vmsList.mockClear();
    snapshotsList.mockClear();
  });

  it('pages instances.list past the first page', async () => {
    const instances = await provider().instances.list();
    expect(instances).toHaveLength(TOTAL);
    expect(instances[0]!.instanceId).toBe('vm-0');
    expect(instances.at(-1)!.instanceId).toBe(`vm-${TOTAL - 1}`);
    expect(vmsList.mock.calls.map(([opts]) => opts!.offset)).toEqual([0, 200]);
  });

  it('pages snapshot.list to completion when no limit is given', async () => {
    const snapshots = await provider().snapshot!.list();
    expect(snapshots).toHaveLength(TOTAL);
    expect(snapshotsList.mock.calls.map(([opts]) => opts!.offset)).toEqual([0, 200]);
  });

  it('still honors an explicit snapshot limit', async () => {
    const snapshots = await provider().snapshot!.list({ limit: 10 });
    expect(snapshots).toHaveLength(10);
    expect(snapshots.map((s) => s.id)).toEqual(Array.from({ length: 10 }, (_, i) => `snap-${i}`));
  });
});
