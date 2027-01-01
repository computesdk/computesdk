import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

const get = vi.fn();
const post = vi.fn();
const fakeClient = { get, post };

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: vi.fn(async () => fakeClient) };
});

const { registerTasksCommands } = await import('../tasks.js');
const { polling } = await import('../conversation.js');

function program(): Command {
  const p = new Command().enablePositionalOptions().exitOverride();
  registerTasksCommands(p);
  return p;
}
const run = (argv: string[]) => program().parseAsync(argv, { from: 'user' }).catch(() => undefined);

function task(id: string, state: string, over: Record<string, unknown> = {}) {
  return {
    id, agent: 'claude', repo: 'acme/app', baseBranch: 'main', branch: `coder/${id}`, deliver: 'report', webSearch: true,
    files: 0, brief: 'Fix the flaky test', model: null, answer: null, fromDashboard: false, startedVia: 'api', leadSandboxId: null,
    fleet: null, gateway: 'openrouter', sandboxId: null, timeoutMs: 3_600_000, deadlineAt: null, state,
    reply: state === 'done' ? 'Fixed the race in the setup hook.' : null, prUrl: null, error: state === 'failed' ? 'npm test failed' : null,
    modelUsage: null, createdAt: '2027-01-01T10:00:00.000Z', updatedAt: '2027-01-01T10:00:00.000Z', ...over,
  };
}

class Exit extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let log: MockInstance<any[], any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let err: MockInstance<any[], any>;
let exit: MockInstance<[code?: string | number | null | undefined], never>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let stdout: MockInstance<any[], any>;
const printed = () => log.mock.calls.flat().join('\n');
const json = () => JSON.parse(stdout.mock.calls.map((c) => String(c[0])).join(''));

beforeEach(() => {
  get.mockReset(); post.mockReset();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  err = vi.spyOn(console, 'error').mockImplementation(() => {});
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Exit(); });
  polling.sleep = vi.fn(async () => {});
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('compute tasks start', () => {
  it('posts one task from the flags, the sandbox fields nested', async () => {
    post.mockResolvedValueOnce({ fleet: null, tasks: [task('t1', 'queued')], errors: [] });
    await run([
      'tasks', 'start', '--repo', 'acme/app', '--brief', 'Fix the flaky test', '--agent', 'pi', '--model', 'openai/gpt-5.5',
      '--deliver', 'pr', '--base-branch', 'develop', '--pr', '42', '--no-web-search', '--gateway', 'openrouter',
      '--size', 'large', '--provider', 'e2b', '--timeout', '2h',
    ]);
    expect(post).toHaveBeenCalledWith('/api/v1/tasks', {
      repo: 'acme/app', brief: 'Fix the flaky test', agent: 'pi', model: 'openai/gpt-5.5', deliver: 'pr', baseBranch: 'develop',
      prNumber: 42, webSearch: false, gateway: 'openrouter', sandbox: { size: 'large', provider: 'e2b', timeoutMs: 7_200_000 },
    });
    expect(printed()).toContain('t1');
    expect(err.mock.calls.flat().join('\n')).toContain('compute tasks get t1 --wait');
    expect(process.exitCode).toBeUndefined();
  });

  it('starts a fleet from --tasks-file with shared flags on top, and reports refused ones by index', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-'));
    writeFileSync(join(dir, 'fleet.json'), JSON.stringify([{ brief: 'one' }, { brief: 'two', agent: 'codex' }]));
    post.mockResolvedValueOnce({ fleet: 'nightly', tasks: [task('t1', 'queued', { fleet: 'nightly' })], errors: [{ index: 1, error: 'codex needs a ChatGPT source' }] });
    await run(['tasks', 'create', '--repo', 'acme/app', '--fleet', 'nightly', '--tasks-file', join(dir, 'fleet.json')]);
    expect(post).toHaveBeenCalledWith('/api/v1/tasks', { repo: 'acme/app', fleet: 'nightly', tasks: [{ brief: 'one' }, { brief: 'two', agent: 'codex' }] });
    expect(printed()).toContain('fleet nightly');
    expect(printed()).toContain('task 1 refused: codex needs a ChatGPT source');
    expect(process.exitCode).toBe(1);
  });

  it('--wait polls each task until none is running, and exits 1 when one failed', async () => {
    post.mockResolvedValueOnce({ fleet: 'f', tasks: [task('t1', 'queued'), task('t2', 'queued')], errors: [] });
    get
      .mockResolvedValueOnce({ task: task('t1', 'running') }).mockResolvedValueOnce({ task: task('t2', 'done') })
      .mockResolvedValueOnce({ task: task('t1', 'failed') });
    await run(['tasks', 'start', '--repo', 'acme/app', '--brief', 'x', '--wait']);
    expect(get.mock.calls.map((c) => c[0])).toEqual(['/api/v1/tasks/t1', '/api/v1/tasks/t2', '/api/v1/tasks/t1']);
    expect(printed()).toContain('npm test failed');
    expect(process.exitCode).toBe(1);
  });

  it('refuses a start with no repo or brief, a bad --deliver, --pr or --tasks-file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-'));
    writeFileSync(join(dir, 'empty.json'), '[]');
    for (const argv of [
      ['tasks', 'start', '--repo', 'acme/app'],
      ['tasks', 'start', '--brief', 'x'],
      ['tasks', 'start', '--repo', 'a/b', '--brief', 'x', '--deliver', 'email'],
      ['tasks', 'start', '--repo', 'a/b', '--brief', 'x', '--pr', 'abc'],
      ['tasks', 'start', '--tasks-file', join(dir, 'empty.json')],
      ['tasks', 'start', '--repo', 'a/b', '--brief', 'x', '--brief-file', join(dir, 'empty.json')],
    ]) await run(argv);
    expect(post).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(6);
  });

  it('an all-refused start surfaces the API error', async () => {
    const { ActionsApiError } = await import('../actions-client.js');
    post.mockRejectedValueOnce(new ActionsApiError(400, 'acme/app is not on the org\'s GitHub App'));
    await run(['tasks', 'start', '--repo', 'acme/app', '--brief', 'x']);
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.mock.calls.flat().join('\n')).toContain('not on the org');
  });
});

describe('compute tasks list / get', () => {
  it('list sends fleet, repeated states and limit, and prints the counts', async () => {
    get.mockResolvedValueOnce({ tasks: [task('t1', 'done'), task('t2', 'needs_input')], counts: { done: 1, needs_input: 1 } });
    await run(['tasks', 'ls', '--fleet', 'nightly', '--state', 'done', '--state', 'needs_input', '--limit', '10']);
    expect(get).toHaveBeenCalledWith('/api/v1/tasks', { fleet: 'nightly', state: ['done', 'needs_input'], limit: '10' });
    expect(printed()).toContain('1 done · 1 needs_input');
  });

  it('list refuses an unknown state', async () => {
    await run(['tasks', 'list', '--state', 'paused']);
    expect(get).not.toHaveBeenCalled();
  });

  it('get prints the task, its question hint and its PR', async () => {
    get.mockResolvedValueOnce({ task: task('t1', 'needs_input', { reply: 'Which branch?' }) });
    await run(['tasks', 'get', 't1']);
    expect(get).toHaveBeenCalledWith('/api/v1/tasks/t1');
    expect(printed()).toContain('Which branch?');
    expect(printed()).toContain('compute tasks answer t1');
  });

  it('status --wait holds until the task stops running', async () => {
    get.mockResolvedValueOnce({ task: task('t1', 'running') }).mockResolvedValueOnce({ task: task('t1', 'pr_open', { prUrl: 'https://github.com/acme/app/pull/7' }) });
    await run(['tasks', 'status', 't1', '--wait', '--json']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(json().task.prUrl).toBe('https://github.com/acme/app/pull/7');
    expect(process.exitCode).toBeUndefined();
  });
});

describe('compute tasks answer / revise / cancel / files', () => {
  it('answer and revise post their text', async () => {
    post.mockResolvedValueOnce({ task: task('t1', 'queued') }).mockResolvedValueOnce({ task: task('t1', 'queued') });
    await run(['tasks', 'answer', 't1', 'Use main']);
    const dir = mkdtempSync(join(tmpdir(), 'tasks-'));
    writeFileSync(join(dir, 'fb.md'), 'Rename the helper');
    await run(['tasks', 'revise', 't1', '--file', join(dir, 'fb.md')]);
    expect(post.mock.calls).toEqual([
      ['/api/v1/tasks/t1/answer', { answer: 'Use main' }],
      ['/api/v1/tasks/t1/revise', { feedback: 'Rename the helper' }],
    ]);
  });

  it('answer refuses an empty answer', async () => {
    await run(['tasks', 'answer', 't1']);
    expect(post).not.toHaveBeenCalled();
  });

  it('cancel needs -y without a terminal, then posts', async () => {
    await run(['tasks', 'cancel', 't1']);
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ task: task('t1', 'canceled') });
    await run(['tasks', 'cancel', 't1', '-y']);
    expect(post).toHaveBeenCalledWith('/api/v1/tasks/t1/cancel', {});
  });

  it('files prints the link, or says there are none', async () => {
    get.mockResolvedValueOnce({ task: task('t1', 'done', { files: 2 }), url: 'https://files.example/t1.tar.gz?sig=1' });
    await run(['tasks', 'files', 't1']);
    expect(get).toHaveBeenCalledWith('/api/v1/tasks/t1/files');
    expect(printed()).toContain('https://files.example/t1.tar.gz?sig=1');
    get.mockResolvedValueOnce({ task: task('t1', 'done'), url: null });
    await run(['tasks', 'files', 't1']);
    expect(printed()).toContain('No files');
  });

  it('files -o downloads the archive, and refuses a non-https link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tasks-'));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('tarball-bytes'));
    get.mockResolvedValueOnce({ task: task('t1', 'done', { files: 1 }), url: 'https://files.example/t1.tar.gz' });
    await run(['tasks', 'files', 't1', '-o', join(dir, 'out.tar.gz')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(dir, 'out.tar.gz'), 'utf8')).toBe('tarball-bytes');
    get.mockResolvedValueOnce({ task: task('t1', 'done', { files: 1 }), url: 'http://evil.example/t1.tar.gz' });
    await run(['tasks', 'files', 't1', '-o', join(dir, 'bad.tar.gz')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
