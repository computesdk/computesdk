/**
 * Leap0 instances.list must walk every page instead of returning only the
 * first page (mocked SDK).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { leap0 } from '../index';

const TOTAL = 250;

const sandboxesList = vi.fn(async ({ page = 1, pageSize = 100 }: { page?: number; pageSize?: number } = {}) => {
  const start = (page - 1) * pageSize;
  return {
    items: Array.from({ length: Math.max(0, Math.min(pageSize, TOTAL - start)) }, (_, i) => ({ id: `sb-${start + i}` })),
    totalItems: TOTAL,
  };
});
const sandboxesGet = vi.fn(async (id: string) => ({ id }));

vi.mock('leap0', () => ({
  Leap0Client: class {
    sandboxes = { list: sandboxesList, get: sandboxesGet };
  },
}));

describe('Leap0 instances.list (mocked SDK)', () => {
  afterEach(() => {
    sandboxesList.mockClear();
    sandboxesGet.mockClear();
  });

  it('walks all pages until totalItems is covered', async () => {
    const instances = await leap0({ apiKey: 'listing-test-key' }).instances.list();
    expect(instances).toHaveLength(TOTAL);
    expect(instances[0]!.instanceId).toBe('sb-0');
    expect(instances.at(-1)!.instanceId).toBe(`sb-${TOTAL - 1}`);
    expect(sandboxesList.mock.calls.map(([opts]) => opts!.page)).toEqual([1, 2, 3]);
    expect(sandboxesGet).toHaveBeenCalledTimes(TOTAL);
  });
});
