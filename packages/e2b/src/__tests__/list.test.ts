import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2b } from '../index';

type Sandbox = { sandboxId: string };
const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, list: (...args: unknown[]) => list(...args) } };
});

/** Stand-in for the e2b SDK's SandboxPaginator. */
function paginator(pages: Sandbox[][]) {
  let page = 0;
  return {
    get hasNext() { return page < pages.length; },
    nextItems: async () => pages[page++] ?? [],
  };
}

afterEach(() => { list.mockReset(); });

describe('E2B list (mock-only)', () => {
  it('returns every sandbox across pages, not just the first page', async () => {
    list.mockReturnValue(paginator([[{ sandboxId: 'sbx-1' }, { sandboxId: 'sbx-2' }], [{ sandboxId: 'sbx-3' }]]));

    const sandboxes = await e2b({ apiKey: 'e2b_test' }).instances.list();

    expect(sandboxes.map(s => s.instanceId)).toEqual(['sbx-1', 'sbx-2', 'sbx-3']);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'e2b_test' }));
  });

  it('lists against the configured domain', async () => {
    list.mockReturnValue(paginator([[{ sandboxId: 'sbx-1' }]]));

    await e2b({ apiKey: 'lelantos-token', domain: 'sandbox.example.com' }).instances.list();

    expect(list).toHaveBeenCalledWith(expect.objectContaining({ domain: 'sandbox.example.com' }));
  });

  it('returns [] when the backend cannot list', async () => {
    list.mockImplementation(() => { throw new Error('unsupported'); });
    await expect(e2b({ apiKey: 'e2b_test' }).instances.list()).resolves.toEqual([]);
  });
});
