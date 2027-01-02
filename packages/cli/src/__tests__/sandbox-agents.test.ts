import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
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

const { registerSandboxesCommands } = await import('../sandboxes.js');
const { polling } = await import('../conversation.js');
const { client } = await import('../actions.js');

const ID = '6f1c0e2a-1111-4222-8333-944455556666';

function program(): Command {
  const p = new Command().enablePositionalOptions().passThroughOptions().exitOverride();
  registerSandboxesCommands(p);
  return p;
}
const run = (argv: string[]) => program().parseAsync(argv, { from: 'user' }).catch(() => undefined);

const turn = (state: string, over: Record<string, unknown> = {}) => ({
  id: 't-1', state, prompt: 'hi', promptTruncated: false, reply: state === 'done' ? 'Hello from Pi.' : null, replyTruncated: false,
  error: null, activity: null, sessionId: 's-1', resumed: false, by: null, createdAt: null, startedAt: null, endedAt: null,
  costUsd: null, numTurns: null, durationMs: null, replyPath: '', ...over,
});
const conversation = (...turns: ReturnType<typeof turn>[]) => ({ conversation: { agent: 'pi', setup: 'ready', sessionId: 's-1', busy: null, agentDown: false, turns } });

class Exit extends Error {}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let log: MockInstance<any[], any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let err: MockInstance<any[], any>;
let exit: MockInstance<[code?: string | number | null | undefined], never>;
const printed = () => log.mock.calls.flat().join('\n');

beforeEach(() => {
  get.mockReset(); post.mockReset();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  err = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Exit(); });
  polling.sleep = vi.fn(async () => {});
  process.exitCode = undefined;
  process.env.COMPUTE_INSTANCE = '';
  // No stored current-instance pick from this machine's real state dir.
  process.env.BENCHSDK_STATE_DIR = mkdtempSync(join(tmpdir(), 'sbx-state-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.COMPUTE_INSTANCE;
  delete process.env.BENCHSDK_STATE_DIR;
  process.exitCode = undefined;
});

describe('compute sandboxes prompt / replies', () => {
  it('prompt --wait posts to the sandbox\'s messages and polls its turn', async () => {
    post.mockResolvedValueOnce({ turn: turn('queued'), sandbox: { sandboxId: ID, pageUrl: 'x' } });
    get.mockResolvedValueOnce(conversation(turn('done')));
    await run(['sandboxes', 'prompt', ID, 'hi', '--new', '--wait']);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/messages`, { message: 'hi', newConversation: true });
    expect(get).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/messages`, { limit: undefined, turnId: 't-1' });
    expect(printed()).toContain('Hello from Pi.');
  });

  it('prompt with one operand sends it to the current sandbox (COMPUTE_INSTANCE)', async () => {
    process.env.COMPUTE_INSTANCE = ID;
    post.mockResolvedValueOnce({ turn: turn('queued'), sandbox: { sandboxId: ID, pageUrl: 'x' } });
    await run(['sbx', 'prompt', 'hello there', '--json']);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/messages`, { message: 'hello there' });
  });

  it('prompt refuses when there is no sandbox to send to', async () => {
    await run(['sandboxes', 'prompt', 'hello there']);
    expect(post).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('replies reads the conversation', async () => {
    get.mockResolvedValueOnce(conversation(turn('done')));
    await run(['instances', 'replies', ID, '--limit', '3']);
    expect(get).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/messages`, { limit: '3', turnId: undefined });
    expect(printed()).toContain('agent pi');
  });

  it('takes --org on prompt and replies and hands it to the client', async () => {
    post.mockResolvedValueOnce({ turn: turn('queued'), sandbox: { sandboxId: ID, pageUrl: 'x' } });
    await run(['sandboxes', 'prompt', ID, 'hi', '--org', 'acme']);
    expect(post).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/messages`, { message: 'hi' });
    expect(vi.mocked(client).mock.calls.at(-1)?.[0]).toMatchObject({ org: 'acme' });
    get.mockResolvedValueOnce(conversation(turn('done')));
    await run(['instances', 'replies', ID, '--org', 'other-org']);
    expect(get).toHaveBeenCalledWith(`/api/v1/sandboxes/${ID}/messages`, { limit: undefined, turnId: undefined });
    expect(vi.mocked(client).mock.calls.at(-1)?.[0]).toMatchObject({ org: 'other-org' });
  });

  it('replies --wait gives up at --wait-timeout with exit 1', async () => {
    get.mockResolvedValue(conversation(turn('running')));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + get.mock.calls.length * 60_000);
    await run(['sandboxes', 'replies', ID, '--wait', '--wait-timeout', '2m']);
    clock.mockRestore();
    expect(get.mock.calls.length).toBeLessThan(6);
    expect(process.exitCode).toBe(1);
    expect(err.mock.calls.flat().join('\n')).toContain('Still running after --wait-timeout');
  });

  it('replies refuses a bad --wait-timeout before calling the platform', async () => {
    await run(['sandboxes', 'replies', ID, '--wait', '--wait-timeout', 'soon']);
    expect(get).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('a 409 (no harness module, AgentBox, paused) surfaces as an error', async () => {
    const { ActionsApiError } = await import('../actions-client.js');
    post.mockRejectedValueOnce(new ActionsApiError(409, 'This sandbox has no agent harness module'));
    await run(['sandboxes', 'prompt', ID, 'hi']);
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.mock.calls.flat().join('\n')).toContain('no agent harness module');
  });
});

const fleetBox = (i: number) => ({ id: `sb-${i}`, provider: 'e2b', status: 'running', setupStatus: 'bootstrapping', label: null });

describe('compute sandboxes fleet', () => {
  it('posts the create body with count and the shared first prompt', async () => {
    post.mockResolvedValueOnce({
      fleet: { id: 'fl-1', count: 2, harness: 'pi', created: 2, failed: 0 },
      sandboxes: [0, 1].map((i) => ({ index: i, sandbox: fleetBox(i), turn: turn('queued', { id: `t-${i}` }) })),
      errors: [],
    });
    await run(['sandboxes', 'fleet', '--count', '2', '--module', 'pi', '--size', 'small', '--prompt', 'review the repo', '--idempotency-key', 'k1']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/fleet', {
      size: 'small', modules: ['pi'], prompt: 'review the repo', count: 2, idempotencyKey: 'k1',
    });
    expect(printed()).toContain('fleet fl-1  pi  2/2 created');
    expect(printed()).toContain('turn t-1 queued');
    expect(process.exitCode).toBeUndefined();
  });

  it('takes --org and hands it to the client', async () => {
    post.mockResolvedValueOnce({ fleet: { id: 'fl-3', count: 1, harness: 'pi', created: 1, failed: 0 }, sandboxes: [{ index: 0, sandbox: fleetBox(0), turn: null }], errors: [] });
    await run(['sandboxes', 'fleet', '--count', '1', '--module', 'pi', '--org', 'acme']);
    expect(post).toHaveBeenCalledWith('/api/v1/sandboxes/fleet', expect.objectContaining({ count: 1, modules: ['pi'] }));
    expect(post.mock.calls[0][1]).not.toHaveProperty('org');
    expect(vi.mocked(client).mock.calls.at(-1)?.[0]).toMatchObject({ org: 'acme' });
  });

  it('takes one prompt per sandbox from --prompts-file, and exits 1 on a partial fleet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-'));
    writeFileSync(join(dir, 'prompts.json'), JSON.stringify(['a', null, 'c']));
    post.mockResolvedValueOnce({
      fleet: { id: 'fl-2', count: 3, harness: 'codex', created: 2, failed: 1 },
      sandboxes: [0, 2].map((i) => ({ index: i, sandbox: fleetBox(i), turn: null })),
      errors: [{ index: 1, status: 502, error: 'e2b refused the create' }],
    });
    await run(['sandboxes', 'fleet', '--count', '3', '--module', 'codex', '--prompts-file', join(dir, 'prompts.json')]);
    expect(post.mock.calls[0][1]).toMatchObject({ count: 3, modules: ['codex'], prompts: ['a', null, 'c'] });
    expect(printed()).toContain('#1 refused (502): e2b refused the create');
    expect(process.exitCode).toBe(1);
  });

  it('refuses a bad count, no harness, mismatched prompts, or both prompt flags', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-'));
    writeFileSync(join(dir, 'two.json'), JSON.stringify(['a', 'b']));
    for (const argv of [
      ['sandboxes', 'fleet', '--count', '0', '--module', 'pi'],
      ['sandboxes', 'fleet', '--count', '51', '--module', 'pi'],
      ['sandboxes', 'fleet', '--count', '2'],
      ['sandboxes', 'fleet', '--count', '3', '--module', 'pi', '--prompts-file', join(dir, 'two.json')],
      ['sandboxes', 'fleet', '--count', '2', '--module', 'pi', '--prompt', 'x', '--prompts-file', join(dir, 'two.json')],
      ['sandboxes', 'fleet', '--module', 'pi'],
    ]) await run(argv);
    expect(post).not.toHaveBeenCalled();
  });
});
