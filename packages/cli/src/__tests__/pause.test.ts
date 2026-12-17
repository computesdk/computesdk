// `compute instances pause|resume`, `--pause` on create/route, and the
// running-time clock extend uses once a sandbox has been paused.
//
// Ways it could fail:
//   1. pause/resume post to the wrong route, or ignore the current instance.
//   2. The output misreports the storage reserve on pause, the charge on
//      resume, the own-key case, or a repeat that changed nothing.
//   3. --pause accepts a bad mode, or doesn't reach the create body, the dry
//      run or the quote.
//   4. extend --for on a sandbox that was paused counts wall time since
//      creation, so it asks for the wrong total; "runs until" ignores pauses.
//   5. get/list hide the paused state; an older server without the fields breaks the view.
//   6. A server refusal (provider can't pause, account full) isn't surfaced.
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
const { runningMs, runsUntil } = await import('../pause.js');

const ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const CREATED = '2026-12-15T10:00:00Z';
const HOUR = 3_600_000;

const sandbox = (fields: Record<string, unknown> = {}) => ({
  id: ID, label: null, provider: 'e2b', providerSandboxId: 'psb1',
  status: 'running', placementAttempts: [], commandCount: 0, secrets: [],
  requestedImage: null, image: null, createdAt: CREATED, timeoutMs: HOUR,
  lastCommandAt: null, destroyedAt: null, destroyError: null, placement: null, cost: null,
  pausedAt: null, pausedMs: 0, pausedStorageUsd: 0,
  ...fields,
});

/** A sandbox from a server that predates pause: no pause fields at all. */
function olderServer(): { createdAt: string; timeoutMs: number | null } & Record<string, unknown> {
  const s: { createdAt: string; timeoutMs: number | null } & Record<string, unknown> = sandbox();
  for (const key of ['pausedAt', 'pausedMs', 'pausedStorageUsd']) delete s[key];
  return s;
}

function build(): Command {
  const program = new Command().enablePositionalOptions().passThroughOptions().exitOverride();
  registerSandboxesCommands(program);
  return program;
}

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

afterEach(() => {
  vi.useRealTimers();
});

describe('compute sandboxes pause', () => {
  it('posts to the pause route and prints the storage a managed sandbox reserved', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox({ status: 'paused', pausedAt: '2026-12-15T11:00:00Z' }), hold: { reservedUsd: 0.67 } });
    const { out, failed } = await run(['pause', ID]);
    expect(failed).toBe(false);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/pause`, {});
    expect(out).toContain('paused');
    expect(out).toContain('reserved $0.67');
    expect(out).toContain('destroyed after 7 days paused');
  });

  it('own key: no reserve, its provider bills the storage', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox({ status: 'paused', pausedAt: '2026-12-15T11:00:00Z' }), hold: null });
    const { out } = await run(['pause', ID]);
    expect(out).not.toContain('reserved');
    expect(out).toContain('your provider bills its storage');
  });

  it('uses the current instance when no id is given', async () => {
    process.env.COMPUTE_INSTANCE = ID;
    post.mockResolvedValueOnce({ sandbox: sandbox({ status: 'paused', pausedAt: '2026-12-15T11:00:00Z' }), hold: null });
    const { failed } = await run(['pause']);
    expect(failed).toBe(false);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/pause`, {});
  });

  it('--json prints the raw response', async () => {
    const res = { sandbox: sandbox({ status: 'paused', pausedAt: '2026-12-15T11:00:00Z' }), hold: null };
    post.mockResolvedValueOnce(res);
    const { out } = await run(['pause', ID, '--json']);
    expect(JSON.parse(out)).toEqual(res);
  });

  it('surfaces the server refusal', async () => {
    post.mockRejectedValueOnce(new Error("e2b can't pause a sandbox"));
    const { err, failed } = await run(['pause', ID]);
    expect(failed).toBe(true);
    expect(err).toContain("e2b can't pause a sandbox");
  });

  it('refuses a non-UUID id before any request', async () => {
    const { err, failed } = await run(['pause', 'my-box']);
    expect(failed).toBe(true);
    expect(err).toMatch(/not a sandbox ID/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('compute sandboxes resume', () => {
  it('posts to the resume route and prints the storage charged and the moved deadline', async () => {
    // Paused 2h in total: an hour-long timeout now ends at 13:00 UTC, not 11:00.
    post.mockResolvedValueOnce({ sandbox: sandbox({ pausedMs: 2 * HOUR, pausedStorageUsd: 0.01 }), storage: { chargedUsd: 0.01 } });
    const { out, failed } = await run(['resume', ID]);
    expect(failed).toBe(false);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/resume`, {});
    expect(out).toContain('running');
    expect(out).toContain('storage while paused: $0.01');
    expect(runsUntil(sandbox({ pausedMs: 2 * HOUR }))).toBe('2026-12-15T13:00:00.000Z');
  });

  it('an already running sandbox (or own key) prints no storage charge', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox(), storage: null });
    const { out } = await run(['resume', ID]);
    expect(out).not.toContain('storage while paused');
  });

  it('surfaces a full account', async () => {
    post.mockRejectedValueOnce(new Error('e2b: your key is at its concurrency limit; resume when a sandbox is destroyed or paused'));
    const { err, failed } = await run(['resume', ID]);
    expect(failed).toBe(true);
    expect(err).toContain('concurrency limit');
  });
});

describe('--pause', () => {
  it('create sends requirePause', async () => {
    post.mockResolvedValueOnce({ sandbox: sandbox() });
    await run(['create', '--pause', 'memory', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { requirePause: 'memory' });
  });

  it('create --dry-run sends it too', async () => {
    post.mockResolvedValueOnce({ dryRun: true, plan: {} });
    await run(['create', '--dry-run', '--pause', 'files', '--json']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes', { requirePause: 'files', dryRun: true });
  });

  it('route asks the quote for it', async () => {
    get.mockResolvedValueOnce({ quote: { ok: true, orderType: 'limit', providerOrder: [], placement: null } });
    await run(['route', '--pause', 'memory', '--json']);
    expect(get).toHaveBeenCalledWith('/api/v1/sandboxes/quote', expect.objectContaining({ requirePause: 'memory' }));
  });

  it('an unknown mode is refused before any request', async () => {
    const { err, failed } = await run(['create', '--pause', 'disk']);
    expect(failed).toBe(true);
    expect(err).toMatch(/--pause must be files or memory/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('running time', () => {
  it('extend --for counts running time, not wall time, once a sandbox was paused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Three hours old, two of them paused: it has run one hour.
    vi.setSystemTime(new Date(Date.parse(CREATED) + 3 * HOUR));
    get.mockResolvedValueOnce({ sandbox: sandbox({ pausedMs: 2 * HOUR }) });
    post.mockResolvedValueOnce({ sandbox: sandbox({ timeoutMs: 3 * HOUR, pausedMs: 2 * HOUR }), hold: null });
    const { out, failed } = await run(['extend', ID, '--for', '2h']);
    expect(failed).toBe(false);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/extend`, { timeoutMs: 3 * HOUR });
    expect(out).toContain('3h of running time');
  });

  it('a current pause stops the clock too', () => {
    const now = Date.parse(CREATED) + 3 * HOUR;
    expect(runningMs(sandbox({ pausedMs: HOUR, pausedAt: new Date(now - HOUR).toISOString() }), now)).toBe(HOUR);
    expect(runsUntil(sandbox({ status: 'paused', pausedAt: new Date(now).toISOString() }))).toBeNull();
  });

  it('an older server without the pause fields reads as never paused', () => {
    const old = olderServer();
    expect(runningMs(old, Date.parse(CREATED) + HOUR)).toBe(HOUR);
    expect(runsUntil(old)).toBe('2026-12-15T11:00:00.000Z');
  });
});

describe('the instance view', () => {
  it('get shows a paused sandbox and its earlier pauses', async () => {
    get.mockResolvedValueOnce({
      sandbox: sandbox({ status: 'paused', pausedAt: '2026-12-15T12:00:00Z', pausedMs: 90 * 60_000, pausedStorageUsd: 0.02 }),
    });
    const { out } = await run(['get', ID]);
    expect(out).toContain('paused');
    expect(out).toContain('paused since');
    expect(out).toContain('paused before: 1h 30m, storage $0.02');
  });

  it('a never-paused sandbox prints no pause lines, even from an older server', async () => {
    const old = olderServer();
    get.mockResolvedValueOnce({ sandbox: old });
    const { out } = await run(['get', ID]);
    expect(out).not.toContain('paused');
  });

  it('list passes --status paused through', async () => {
    get.mockResolvedValueOnce({ sandboxes: [], nextCursor: null });
    await run(['list', '--status', 'paused']);
    expect(get).toHaveBeenCalledWith('/api/v1/sandboxes', expect.objectContaining({ status: 'paused' }));
  });
});
