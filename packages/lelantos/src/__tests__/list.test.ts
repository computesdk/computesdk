import { describe, expect, it, vi } from 'vitest';

const { list } = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock('e2b', () => {
  class CommandExitError extends Error {}
  class Sandbox {
    static async create() { return new Sandbox(); }
    static async connect() { return new Sandbox(); }
    static list(...args: unknown[]) { return list(...args); }
  }
  return { Sandbox, CommandExitError };
});

import { lelantos } from '../index';

type Row = { sandboxId: string };

/** Stand-in for the e2b SDK's SandboxPaginator. */
function paginator(pages: Row[][]) {
  let page = 0;
  return {
    get hasNext() { return page < pages.length; },
    nextItems: async () => pages[page++] ?? [],
  };
}

describe('lelantos list', () => {
  it('returns every sandbox across pages, not just the first', async () => {
    list.mockReturnValue(paginator([[{ sandboxId: 'sbx-1' }, { sandboxId: 'sbx-2' }], [{ sandboxId: 'sbx-3' }]]));

    const sandboxes = await lelantos({ apiKey: 'lel_0123456789abcdef' }).instances.list();

    expect(sandboxes.map((sandbox) => sandbox.instanceId)).toEqual(['sbx-1', 'sbx-2', 'sbx-3']);
  });

  it('returns [] when the backend cannot list', async () => {
    list.mockImplementation(() => { throw new Error('unsupported'); });
    await expect(lelantos({ apiKey: 'lel_0123456789abcdef' }).instances.list()).resolves.toEqual([]);
  });
});
