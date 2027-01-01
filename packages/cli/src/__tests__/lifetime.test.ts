import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const post = vi.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}));
const get = vi.fn(async (_path: string, _params?: unknown): Promise<unknown> => ({}));
const fakeClient = { post, get, del: vi.fn(), patch: vi.fn() };

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: vi.fn(async () => fakeClient) };
});

const { registerSandboxesCommands } = await import('../sandboxes.js');
const { parseDuration, MAX_LIFETIME_MS } = await import('../lifetime.js');

const ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const CREATED = '2026-12-15T10:00:00Z';
const HOUR = 3_600_000;

const sandbox = (timeoutMs: number | null) => ({
  id: ID, label: null, provider: 'e2b', providerSandboxId: 'psb1',
  status: 'running', placementAttempts: [], commandCount: 0, secrets: [],
  requestedImage: null, image: null, createdAt: CREATED, timeoutMs,
  lastCommandAt: null, destroyedAt: null, destroyError: null, placement: null, cost: null,
});

function build(): Command {
  const program = new Command().enablePositionalOptions().passThroughOptions().exitOverride();
  registerSandboxesCommands(program);
  return program;
}

/** Runs the CLI; returns stdout, stderr and whether it exited 1. */
async function run(args: string[]): Promise<{ out: string; err: string; failed: boolean }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  try {
    await build().parseAsync(['sandboxes', ...args], { from: 'user' });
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
  delete process.env.COMPUTE_INSTANCE;
});

describe('parseDuration', () => {
  it('reads ms, s, m, h and d', () => {
    expect(parseDuration('1500ms', '--for')).toBe(1500);
    expect(parseDuration('90s', '--for')).toBe(90_000);
    expect(parseDuration('30m', '--for')).toBe(1_800_000);
    expect(parseDuration('2h', '--for')).toBe(2 * HOUR);
    expect(parseDuration('1.5h', '--for')).toBe(5_400_000);
    expect(parseDuration('3d', '--for')).toBe(72 * HOUR);
  });

  it('requires a unit, so a bare number is never read as ms', () => {
    expect(() => parseDuration('7200', '--for')).toThrow(/--for "7200" needs a unit/);
  });

  it('refuses zero, negatives, junk, fractions of a ms and anything past the limit', () => {
    for (const bad of ['0h', '-1h', 'h', '2 hours', '1.5ms', 'abc']) {
      expect(() => parseDuration(bad, '--min-lifetime'), bad).toThrow(/--min-lifetime/);
    }
    expect(parseDuration(`${MAX_LIFETIME_MS}ms`, '--to')).toBe(MAX_LIFETIME_MS);
    expect(() => parseDuration('25d', '--to')).toThrow(/at most 2,147,483,647 ms/);
  });
});

describe('compute sandboxes extend', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('--to posts the total lifetime from creation and prints when it now ends', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(6 * HOUR), hold: null });
    const { out, failed } = await run(['extend', ID, '--to', '6h']);
    expect(failed).toBe(false);
    expect(get).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/extend`, { timeoutMs: 6 * HOUR });
    expect(out).toContain('6h of running time');
  });

  it('--for adds to the current timeout, moving the deadline later', async () => {
    get.mockResolvedValueOnce({ sandbox: sandbox(HOUR) });
    post.mockResolvedValueOnce({ sandbox: sandbox(3 * HOUR), hold: null });
    const { failed } = await run(['extend', ID, '--for', '2h']);
    expect(failed).toBe(false);
    expect(get).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}`);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/extend`, { timeoutMs: 3 * HOUR });
  });

  it('--for on a sandbox without a timeout says there is nothing to extend', async () => {
    get.mockResolvedValueOnce({ sandbox: sandbox(null) });
    const { err, failed } = await run(['extend', ID, '--for', '2h']);
    expect(failed).toBe(true);
    expect(err).toMatch(/no timeout/);
    expect(post).not.toHaveBeenCalled();
  });

  it('prints the credit a managed sandbox reserved', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(4 * HOUR), hold: { addedUsd: 0.36, heldUsd: 0.48 } });
    const { out } = await run(['extend', ID, '--to', '4h']);
    expect(out).toContain('$0.36');
    expect(out).toContain('$0.48');
  });

  it('--json prints the raw response', async () => {
    const res = { sandbox: sandbox(4 * HOUR), hold: null };
    post.mockResolvedValueOnce(res);
    const { out } = await run(['extend', ID, '--to', '4h', '--json']);
    expect(JSON.parse(out)).toEqual(res);
  });

  it('takes exactly one of --for and --to, before any request', async () => {
    for (const args of [['extend', ID], ['extend', ID, '--for', '1h', '--to', '2h']]) {
      const { err, failed } = await run(args);
      expect(failed).toBe(true);
      expect(err).toMatch(/exactly one of --for or --to/);
    }
    const { err, failed } = await run(['extend', ID, '--to', '7200']);
    expect(failed).toBe(true);
    expect(err).toMatch(/needs a unit/);
    expect(post).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('--for past the lifetime limit is refused locally', async () => {
    get.mockResolvedValueOnce({ sandbox: sandbox(20 * 24 * HOUR) });
    const { err, failed } = await run(['extend', ID, '--for', '5d']);
    expect(failed).toBe(true);
    expect(err).toMatch(/at most 2,147,483,647 ms/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('--timeout-ms', () => {
  it('takes whole ms or a duration with a unit', async () => {
    post.mockResolvedValue({ sandbox: sandbox(2 * HOUR) });
    await run(['create', '--timeout-ms', '7200000', '--json']);
    expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { timeoutMs: 2 * HOUR });
    await run(['create', '--timeout-ms', '2h', '--json']);
    expect(post).toHaveBeenLastCalledWith('/api/v1/sandboxes', { timeoutMs: 2 * HOUR });
  });

  it('refuses zero, junk and a timeout below --min-lifetime before any request', async () => {
    for (const args of [['--timeout-ms', '0'], ['--timeout-ms', '2x'], ['--timeout-ms', '1h', '--min-lifetime', '2h']]) {
      const { failed } = await run(['create', ...args]);
      expect(failed).toBe(true);
    }
    expect(post).not.toHaveBeenCalled();
  });
});

describe('--min-lifetime', () => {
  it('create sends minLifetimeMs', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(72 * HOUR) });
    await run(['create', '--min-lifetime', '72h', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { minLifetimeMs: 72 * HOUR });
  });

  it('create --dry-run sends it too', async () => {
    post.mockResolvedValueOnce({ dryRun: true, plan: {} });
    await run(['create', '--dry-run', '--min-lifetime', '1d', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { minLifetimeMs: 24 * HOUR, dryRun: true });
  });

  it('route asks the quote for it', async () => {
    get.mockResolvedValueOnce({ quote: { ok: true, orderType: 'limit', providerOrder: [], placement: null } });
    await run(['route', '--min-lifetime', '72h', '--json']);
    expect(get).toHaveBeenCalledWith('/api/v1/sandboxes/quote', expect.objectContaining({ minLifetimeMs: String(72 * HOUR) }));
  });

  it('a bare number is refused before any request', async () => {
    const { err, failed } = await run(['create', '--min-lifetime', '72']);
    expect(failed).toBe(true);
    expect(err).toMatch(/--min-lifetime "72" needs a unit/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('timeout text', () => {
  it('route says how long credit is held in hours, not raw ms, and --min-lifetime sets it', async () => {
    get.mockResolvedValueOnce({
      quote: {
        ok: true, orderType: 'limit', creditBalanceUsd: 25, providerOrder: ['managed/e2b'],
        placement: { source: 'house', provider: 'e2b', region: null, size: 'medium', box: { provider: 'e2b', sizeName: 'medium' } },
        rate: { usd: 0.1, per: 'hour' }, requiredHoldUsd: 7.2,
      },
    });
    const { out } = await run(['route', '--min-lifetime', '72h']);
    expect(out).toContain('held for 72h');
  });
});

describe('extend output', () => {
  it('spells an uneven lifetime in hours, minutes and seconds', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(609_000), hold: null });
    const { out } = await run(['extend', ID, '--to', '609s']);
    expect(out).toContain('10m 9s of running time');
  });

  it('says when nothing changed because it already runs longer', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(20 * 60_000), hold: { addedUsd: 0, heldUsd: 0.05 } });
    const { out } = await run(['extend', ID, '--to', '1m']);
    expect(out).toContain('unchanged: it already runs at least 1m in total');
    expect(out).not.toContain('held');
  });
});

describe('extend retry output', () => {
  it('a repeated --to on a managed instance (same total, nothing added) says unchanged', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(6 * HOUR), hold: { addedUsd: 0, heldUsd: 0.72 } });
    const { out } = await run(['extend', ID, '--to', '6h']);
    expect(out).toContain('unchanged: it already runs at least 6h in total');
    expect(out).not.toContain('held');
  });

  it('a first managed extend to the same total reports the credit, not unchanged', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(6 * HOUR), hold: { addedUsd: 0.5, heldUsd: 0.72 } });
    const { out } = await run(['extend', ID, '--to', '6h']);
    expect(out).toContain('held $0.5 more');
    expect(out).not.toContain('unchanged');
  });
});

describe('formatDuration', () => {
  it('uses whole units, and composes uneven ones', async () => {
    const { formatDuration } = await import('../lifetime.js');
    expect(formatDuration(72 * HOUR)).toBe('72h');
    expect(formatDuration(30 * 60_000)).toBe('30m');
    expect(formatDuration(90_000)).toBe('1m 30s');
    expect(formatDuration(5_400_000)).toBe('1h 30m');
    expect(formatDuration(1500)).toBe('1500ms');
  });
});
