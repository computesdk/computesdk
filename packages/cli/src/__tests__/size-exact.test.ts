// `--size-exact` on `compute sandboxes create|run|route` and `compute tasks start`:
// the platform's `sizeMatch: "exact"` (only providers whose box is exactly the
// size's vCPU and memory). Ways it could fail:
//   1. The flag doesn't reach the create body, the dry run or the quote query,
//      so the router still treats the size as a minimum.
//   2. It's sent when the flag isn't given, so older servers or org defaults see a field the caller never set.
//   3. The quote's `sizeNote` (the pick boots a bigger shape) or the exact echo isn't shown.
//   4. The help doesn't say what each size is exactly, so callers can't tell medium from large.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';

const post = vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}));
const get = vi.fn(async (_path: string, _params?: unknown): Promise<unknown> => ({}));
const fakeClient = { post, get, del: vi.fn(), patch: vi.fn() };

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: vi.fn(async () => fakeClient) };
});

const { registerSandboxesCommands } = await import('../sandboxes.js');
const { registerTasksCommands } = await import('../tasks.js');
const { SIZE_EXACT_HELP, platformSizeShape, PLATFORM_SIZE_SHAPES, PLATFORM_SIZES } = await import('../sizes.js');

const ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const sandbox = {
  id: ID, label: null, provider: 'daytona', providerSandboxId: 'psb1', status: 'running', placementAttempts: [], commandCount: 0,
  secrets: [], requestedImage: null, image: null, createdAt: '2026-12-15T10:00:00Z', timeoutMs: 3_600_000, lastCommandAt: null,
  destroyedAt: null, destroyError: null, placement: null, cost: null, pausedAt: null, pausedMs: 0, pausedStorageUsd: 0,
};
const quote = (fields: Record<string, unknown> = {}) => ({
  quote: {
    ok: true, orderType: 'limit', providerOrder: ['managed/daytona'], creditBalanceUsd: 5,
    placement: { source: 'house', provider: 'daytona', region: null, size: 'large' }, rateUsd: { perSecond: 0.0001, perMinute: 0.006, perHour: 0.36 },
    ...fields,
  },
});

function build(): Command {
  const program = new Command().enablePositionalOptions().passThroughOptions().exitOverride();
  registerSandboxesCommands(program);
  registerTasksCommands(program);
  return program;
}

async function run(args: string[]): Promise<{ out: string; err: string; failed: boolean }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  try {
    await build().parseAsync(args, { from: 'user' });
    return {
      out: [...log.mock.calls, ...write.mock.calls].map((c) => String(c[0])).join('\n'),
      err: error.mock.calls.map((c) => String(c[0])).join('\n'),
      failed: exit.mock.calls.some((c) => c[0] === 1),
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
    write.mockRestore();
    exit.mockRestore();
  }
}

beforeEach(() => {
  post.mockReset();
  get.mockReset();
});

describe('--size-exact', () => {
  it('create sends sizeMatch exact with the size', async () => {
    post.mockResolvedValueOnce({ sandbox });
    await run(['sandboxes', 'create', '--size', 'lg', '--size-exact', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { size: 'large', sizeMatch: 'exact' });
  });

  it('create --dry-run sends it too, and raw resources carry it for the platform to normalise', async () => {
    post.mockResolvedValueOnce({ dryRun: true, plan: {} });
    await run(['sandboxes', 'create', '--dry-run', '--cpus', '4', '--memory-mb', '8192', '--size-exact', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { sizeMatch: 'exact', resources: { cpus: 4, memoryMb: 8192 }, dryRun: true });
  });

  it('is never sent without the flag', async () => {
    post.mockResolvedValueOnce({ sandbox });
    await run(['sandboxes', 'create', '--size', 'medium', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { size: 'medium' });
  });

  it('route asks the quote for an exact size', async () => {
    get.mockResolvedValueOnce(quote({ sizeMatch: 'exact' }));
    const { out } = await run(['sandboxes', 'route', '--size', 'large', '--size-exact']);
    expect(get).toHaveBeenCalledWith('/api/v1/sandboxes/quote', expect.objectContaining({ size: 'large', sizeMatch: 'exact' }));
    expect(out).toContain('exact shape');
  });

  it('route shows the quote\'s sizeNote when the pick boots a bigger shape', async () => {
    get.mockResolvedValueOnce(quote({ sizeMatch: 'minimum', sizeNote: 'lightning boots large as 4 vCPU · 16 GB, not exactly 4 vCPU · 8 GB; --size-exact limits to exact shapes' }));
    const { out } = await run(['sandboxes', 'route', '--size', 'large']);
    expect(get).toHaveBeenCalledWith('/api/v1/sandboxes/quote', expect.objectContaining({ size: 'large', sizeMatch: undefined }));
    expect(out).toContain('lightning boots large as 4 vCPU · 16 GB');
  });

  it('tasks start puts it on the task sandbox', async () => {
    post.mockResolvedValueOnce({ tasks: [], errors: [] });
    await run(['tasks', 'start', '--repo', 'acme/app', '--brief', 'fix it', '--size', 'large', '--size-exact', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/tasks', expect.objectContaining({ sandbox: { size: 'large', sizeMatch: 'exact' } }));
  });

  it('help names every size\'s exact shape', () => {
    expect(PLATFORM_SIZES.map((size) => platformSizeShape(size))).toEqual([
      '1 vCPU · 1 GB', '1 vCPU · 2 GB', '2 vCPU · 4 GB', '4 vCPU · 8 GB', '8 vCPU · 16 GB', '16 vCPU · 32 GB', '32 vCPU · 64 GB',
    ]);
    expect(SIZE_EXACT_HELP).toContain('medium = 2 vCPU · 4 GB, large = 4 vCPU · 8 GB');
    // Names no flag the CLI doesn't have.
    expect(SIZE_EXACT_HELP.endsWith('Linux CPU only')).toBe(true);
    expect(SIZE_EXACT_HELP).not.toContain('--gpu');
    expect(Object.keys(PLATFORM_SIZE_SHAPES)).toEqual(PLATFORM_SIZES);
  });
});
