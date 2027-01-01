import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const post = vi.fn();
const get = vi.fn();
const del = vi.fn();
const fakeClient = { post, get, del };

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: vi.fn(async () => fakeClient) };
});

const { registerSandboxesCommands } = await import('../sandboxes.js');

function buildProgram(): Command {
  const program = new Command().enablePositionalOptions().passThroughOptions().exitOverride();
  registerSandboxesCommands(program);
  return program;
}

const GROUP_ID = '6f1c0e2a-1111-4222-8333-944455556666';
const box = (id: string) => ({ id, provider: 'lithosbox', status: 'running', label: null });
function group(state: string, sandboxes = [box('s1'), box('s2'), box('s3')]) {
  return {
    group: {
      id: GROUP_ID, state, count: 3, spares: 1, readyTimeoutMs: 60_000, replace: true,
      deadline: new Date(Date.now() + 120_000).toISOString(), maxAttempts: 8, attempts: 4,
      counts: { starting: state === 'starting' ? 4 : 0, ready: state === 'starting' ? 0 : sandboxes.length, failed: 0, released: state === 'starting' ? 0 : 1 },
      failure: null, errors: [], sandboxes: state === 'starting' ? [] : sandboxes,
      createdAt: new Date().toISOString(), finishedAt: state === 'starting' ? null : new Date().toISOString(),
    },
  };
}

const spyOutput = () => ({
  out: vi.spyOn(console, 'log').mockImplementation(() => {}),
  err: vi.spyOn(console, 'error').mockImplementation(() => {}),
  exit: vi.spyOn(process, 'exit').mockImplementation(() => undefined as never),
});
let spies: ReturnType<typeof spyOutput>;
let out: ReturnType<typeof spyOutput>['out'];
beforeEach(() => {
  post.mockReset(); get.mockReset(); del.mockReset();
  spies = spyOutput();
  out = spies.out;
  process.exitCode = undefined;
});
afterEach(() => {
  spies.out.mockRestore(); spies.err.mockRestore(); spies.exit.mockRestore();
  process.exitCode = undefined;
});

describe('compute new --count (sandbox groups)', () => {
  it('posts the group with the create flags, waits on the barrier, and prints the ready IDs', async () => {
    post.mockResolvedValueOnce(group('starting'));
    get.mockResolvedValueOnce(group('starting')).mockResolvedValueOnce(group('ready'));
    await buildProgram().parseAsync(
      ['new', '--count', '3', '--spares', '1', '--ready-timeout', '45s', '--deadline', '2m', '--size', 'small', '--managed', '-q'],
      { from: 'user' },
    );
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/groups', {
      byok: 'off', size: 'small', count: 3, spares: 1, readyTimeoutMs: 45_000, deadlineMs: 120_000,
    });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0][0]).toBe(`/api/v1/sandboxes/groups/${GROUP_ID}`);
    expect(get.mock.calls[0][1]).toMatchObject({ wait: 'ready' });
    expect(out).toHaveBeenCalledWith('s1\ns2\ns3');
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 when the group failed, and names why', async () => {
    const failed = group('failed', []);
    failed.group.errors = [{ message: 'The promigence managed account does not sell small on Sandboxes', count: 4 }] as never;
    post.mockResolvedValueOnce(failed);
    await buildProgram().parseAsync(['new', '--count', '3', '--size', 'small'], { from: 'user' });
    // Only the placement preview reads; a finished group is never waited on.
    expect(get.mock.calls.filter(([path]) => String(path).startsWith('/api/v1/sandboxes/groups'))).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(out.mock.calls.flat().join('\n')).toContain('does not sell small');
  });

  it('exits 1 when the wait gives up while the group is still starting', async () => {
    post.mockResolvedValueOnce(group('starting'));
    get.mockResolvedValue(group('starting'));
    const now = Date.now();
    // Each read moves the clock past the client's wait budget.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + get.mock.calls.length * 10 * 60_000);
    try {
      await buildProgram().parseAsync(['new', '--count', '3', '-q'], { from: 'user' });
    } finally {
      clock.mockRestore();
      get.mockReset();
    }
    expect(process.exitCode).toBe(1);
  });

  it('keeps terminal control sequences in server strings off the terminal', async () => {
    const evil = '\u001b]52;c;cHduZWQ=\u0007\u001b[2J';
    const ready = group('ready', [{ id: `s1${evil}`, provider: 'lithosbox', status: `running${evil}`, label: null }]);
    ready.group.id = `${GROUP_ID}${evil}`;
    post.mockResolvedValueOnce(ready);
    await buildProgram().parseAsync(['new', '--count', '1'], { from: 'user' });
    post.mockResolvedValueOnce(ready);
    await buildProgram().parseAsync(['new', '--count', '1', '-q'], { from: 'user' });
    const printed = [...out.mock.calls, ...spies.err.mock.calls].flat().join('\n');
    expect(printed).toContain('s1');
    expect(printed).not.toMatch(/[\u001b\u0007]/);
  });

  it('refuses group flags without --count, a project path, or --dry-run', async () => {
    for (const argv of [
      ['new', '--spares', '2', '-q'],
      ['new', '--count', '2', '.', '-q'],
      ['new', '--count', '2', '--dry-run'],
      ['new', '--count', '0', '-q'],
    ]) {
      await buildProgram().parseAsync(argv, { from: 'user' }).catch(() => undefined);
    }
    expect(post).not.toHaveBeenCalled();
  });
});

describe('compute sandboxes group', () => {
  it('--release deletes the group', async () => {
    del.mockResolvedValueOnce(group('released', []));
    await buildProgram().parseAsync(['sandboxes', 'group', GROUP_ID, '--release', '--json'], { from: 'user' });
    expect(del).toHaveBeenCalledWith(`/api/v1/sandboxes/groups/${GROUP_ID}`);
  });

  it('--wait holds until the group stops starting', async () => {
    get.mockResolvedValueOnce(group('starting')).mockResolvedValueOnce(group('ready'));
    await buildProgram().parseAsync(['sandboxes', 'group', GROUP_ID, '--wait', '-q'], { from: 'user' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][1]).toMatchObject({ wait: 'ready' });
    expect(out).toHaveBeenCalledWith('s1');
  });
});
