import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';

const get = vi.fn();
const post = vi.fn();
const del = vi.fn();
const fakeClient = { get, post, del };

vi.mock('../actions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions.js')>();
  return { ...actual, client: vi.fn(async () => fakeClient) };
});

const { registerAgentsCommands, buildAgentCreateBody } = await import('../agents.js');
const { polling } = await import('../conversation.js');

const ID = '6f1c0e2a-1111-4222-8333-944455556666';

function program(): Command {
  const p = new Command().enablePositionalOptions().exitOverride();
  registerAgentsCommands(p);
  return p;
}

const run = (argv: string[]) => program().parseAsync(argv, { from: 'user' }).catch(() => undefined);

function agent(over: Record<string, unknown> = {}) {
  return {
    sandboxId: ID, name: 'pi-swift-otter', slug: 'pi-swift-otter', kind: 'pi', apps: ['pi'], visibility: 'private',
    teamId: null, crewId: null, provider: 'agent37', size: 'medium', status: 'running', providerSandboxId: 'p-1',
    createdAt: '2027-01-01T10:00:00.000Z', expiresAt: null, managed: true, pageUrl: `https://www.computesdk.com/acme/sandboxes/${ID}`,
    mine: true, promptable: true, ...over,
  };
}

function turn(state: string, over: Record<string, unknown> = {}) {
  return {
    id: 't-1', state, prompt: 'fix the test', promptTruncated: false, reply: state === 'done' ? 'Fixed it.' : null,
    replyTruncated: false, error: state === 'failed' ? 'the harness exited 1' : null, activity: state === 'running' ? 'Running npm test' : null,
    sessionId: 's-1', resumed: false, by: 'api-key:k1', createdAt: null, startedAt: null, endedAt: null,
    costUsd: state === 'done' ? 0.0123 : null, numTurns: null, durationMs: state === 'done' ? 4200 : null, replyPath: '~/.computesdk/agent/t-1/reply',
    ...over,
  };
}

const conversation = (...turns: ReturnType<typeof turn>[]) => ({
  conversation: { agent: 'pi', setup: 'ready', sessionId: 's-1', busy: null, agentDown: false, turns },
});

class Exit extends Error {
  constructor(public code: number | undefined) { super(`exit ${code}`); }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let log: MockInstance<any[], any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let err: MockInstance<any[], any>;
let exit: MockInstance<[code?: string | number | null | undefined], never>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let stdout: MockInstance<any[], any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let stderr: MockInstance<any[], any>;
const printed = () => log.mock.calls.flat().join('\n');
const json = () => JSON.parse(stdout.mock.calls.map((c) => String(c[0])).join(''));

beforeEach(() => {
  get.mockReset(); post.mockReset(); del.mockReset();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  err = vi.spyOn(console, 'error').mockImplementation(() => {});
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  exit = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => { throw new Exit(code as number); });
  polling.sleep = vi.fn(async () => {});
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('compute agents list / get', () => {
  it('lists GET /api/v1/agents', async () => {
    get.mockResolvedValueOnce({ agents: [agent(), agent({ sandboxId: 'b', name: 'claude-box', kind: 'claudecode', mine: false })] });
    await run(['agents', 'list']);
    expect(get).toHaveBeenCalledWith('/api/v1/agents');
    expect(printed()).toContain('pi-swift-otter');
    expect(printed()).toContain('claude-box');
  });

  it('says how to start when there are none', async () => {
    get.mockResolvedValueOnce({ agents: [] });
    await run(['ag', 'ls']);
    expect(printed()).toContain('compute agents create');
  });

  it('--json prints the raw response', async () => {
    get.mockResolvedValueOnce({ agents: [agent()] });
    await run(['agents', 'list', '--json']);
    expect(json()).toEqual({ agents: [agent()] });
  });

  it('get reads one agent with its setup and URLs', async () => {
    get.mockResolvedValueOnce({ agent: { ...agent(), progress: { step: 'Installing Pi', state: 'running' }, urls: { terminal: 'https://t.example' } } });
    await run(['agents', 'describe', ID]);
    expect(get).toHaveBeenCalledWith(`/api/v1/agents/${ID}`);
    expect(printed()).toContain('Installing Pi');
    expect(printed()).toContain('https://t.example');
  });

  it('get --wait polls until setup is ready', async () => {
    get
      .mockResolvedValueOnce({ agent: { ...agent(), progress: { step: 'Installing Pi', state: 'running' }, urls: null } })
      .mockResolvedValueOnce({ agent: { ...agent(), progress: { step: 'Ready', state: 'ready' }, urls: null } });
    await run(['agents', 'get', ID, '--wait']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(polling.sleep).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('get --wait exits 1 when setup failed', async () => {
    get.mockResolvedValueOnce({ agent: { ...agent(), progress: { step: 'Installing Pi', state: 'failed', error: 'npm 500' }, urls: null } });
    await run(['agents', 'get', ID, '--wait']);
    expect(process.exitCode).toBe(1);
    expect(printed()).toContain('npm 500');
  });

  it('an API error exits 1 with the server message', async () => {
    const { ActionsApiError } = await import('../actions-client.js');
    get.mockRejectedValueOnce(new ActionsApiError(404, 'Agent not found'));
    await run(['agents', 'get', ID]);
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.mock.calls.flat().join('\n')).toContain('Agent not found');
  });

  it('--json errors go to stderr as the envelope', async () => {
    const { ActionsApiError } = await import('../actions-client.js');
    get.mockRejectedValueOnce(new ActionsApiError(403, 'Agents are not enabled for this organization'));
    await run(['agents', 'list', '--json']);
    expect(exit).toHaveBeenCalledWith(1);
    const envelope = JSON.parse(String(stderr.mock.calls[0][0]));
    expect(envelope).toMatchObject({ error: expect.objectContaining({ message: expect.stringContaining('not enabled') }) });
  });
});

describe('compute agents create', () => {
  it('posts the kind and flags, and prints the first turn', async () => {
    post.mockResolvedValueOnce({ agent: agent(), turn: turn('queued') });
    await run(['agents', 'create', 'pi', '--name', 'fixer', '--size', 'large', '--timeout', '24h', '--prompt', 'fix the test', '--visibility', 'org', '--env', 'FOO=bar=baz', '--repo', 'acme/app']);
    expect(post).toHaveBeenCalledWith('/api/v1/agents', {
      kind: 'pi', name: 'fixer', size: 'large', timeoutMs: 86_400_000, prompt: 'fix the test', visibility: 'org',
      env: { FOO: 'bar=baz' }, github: { app: true, repos: ['https://github.com/acme/app'] },
    });
    expect(printed()).toContain('turn t-1');
    expect(err.mock.calls.flat().join('\n')).toContain(`compute agents replies ${ID} --wait`);
  });

  it('maps --subscription and --gateway/--model to the model source fields', () => {
    const base = { repo: [], env: [] };
    expect(buildAgentCreateBody('claudecode', { ...base, subscription: 'claude' })).toEqual({ kind: 'claudecode', model: { provider: 'claude', saved: true } });
    expect(buildAgentCreateBody('opencode', { ...base, subscription: 'chatgpt' })).toEqual({ kind: 'opencode', model: { provider: 'chatgpt' } });
    expect(buildAgentCreateBody('pi', { ...base, gateway: 'openrouter', model: 'anthropic/claude-sonnet-4.6' }))
      .toEqual({ kind: 'pi', inference: { gateway: 'openrouter', model: 'anthropic/claude-sonnet-4.6' } });
    expect(buildAgentCreateBody('hermes', { ...base, team: 'team-1' })).toEqual({ kind: 'hermes', visibility: 'team', teamId: 'team-1' });
  });

  it('refuses contradictory flags before calling the API', async () => {
    for (const argv of [
      ['agents', 'create', 'pi', '--model', 'x'],
      ['agents', 'create', 'pi', '--gateway', 'openrouter'],
      ['agents', 'create', 'pi', '--subscription', 'gemini'],
      ['agents', 'create', 'pi', '--visibility', 'public'],
      ['agents', 'create', 'pi', '--env', 'NOEQUALS'],
      ['agents', 'create', 'pi', '--repo', 'not a repo'],
      ['agents', 'create', 'pi', '--timeout', '24'],
      ['agents', 'create', 'pi', '--wait', '--wait-timeout', 'soon'],
    ]) await run(argv);
    expect(post).not.toHaveBeenCalled();
  });

  it('--body merges a JSON file under the flags, and --prompt-file reads the prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agents-'));
    writeFileSync(join(dir, 'body.json'), JSON.stringify({ kind: 'ignored', name: 'from-body', routing: undefined, strategy: 'cheapest' }));
    writeFileSync(join(dir, 'prompt.md'), 'a long prompt');
    post.mockResolvedValueOnce({ agent: agent(), turn: turn('queued') });
    await run(['agents', 'create', 'claudecode', '--body', `@${join(dir, 'body.json')}`, '--prompt-file', join(dir, 'prompt.md'), '--name', 'flag-wins']);
    expect(post).toHaveBeenCalledWith('/api/v1/agents', { kind: 'claudecode', name: 'flag-wins', strategy: 'cheapest', prompt: 'a long prompt' });
  });

  it('--wait holds until setup is done and prints the note', async () => {
    post.mockResolvedValueOnce({ agent: agent({ status: 'creating' }), turn: null, note: 'Sign in to ChatGPT on its page first' });
    get.mockResolvedValueOnce({ agent: { ...agent(), progress: { step: 'Ready', state: 'ready' }, urls: null } });
    await run(['agents', 'create', 'opencode', '--subscription', 'chatgpt', '--wait']);
    expect(get).toHaveBeenCalledWith(`/api/v1/agents/${ID}`);
    expect(printed()).toContain('Sign in to ChatGPT');
    expect(process.exitCode).toBeUndefined();
  });
});

describe('compute agents destroy / pause / resume', () => {
  it('destroy refuses without -y when nobody can confirm', async () => {
    await run(['agents', 'destroy', ID]);
    expect(del).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('destroy -y deletes the agent', async () => {
    del.mockResolvedValueOnce({ deleted: true, agent: agent({ status: 'destroyed' }) });
    await run(['agents', 'rm', ID, '-y']);
    expect(del).toHaveBeenCalledWith(`/api/v1/agents/${ID}`);
    expect(printed()).toContain(`destroyed ${ID}`);
  });

  it('pause and resume post to their routes', async () => {
    post.mockResolvedValueOnce({ agent: agent({ status: 'paused' }) }).mockResolvedValueOnce({ agent: agent() });
    await run(['agents', 'pause', ID]);
    await run(['agents', 'resume', ID, '--json']);
    expect(post.mock.calls).toEqual([[`/api/v1/agents/${ID}/pause`, {}], [`/api/v1/agents/${ID}/resume`, {}]]);
    expect(json()).toEqual({ agent: agent() });
  });
});

describe('compute agents prompt / replies', () => {
  it('prompt posts the message and says how to read the reply', async () => {
    post.mockResolvedValueOnce({ turn: turn('running'), agent: { sandboxId: ID, pageUrl: 'x' } });
    await run(['agents', 'prompt', ID, 'fix the test']);
    expect(post).toHaveBeenCalledWith(`/api/v1/agents/${ID}/messages`, { message: 'fix the test' });
    expect(get).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join('\n')).toContain(`--turn t-1 --wait`);
  });

  it('prompt --new --wait polls the turn until it is done and prints the reply', async () => {
    post.mockResolvedValueOnce({ turn: turn('queued'), agent: { sandboxId: ID, pageUrl: 'x' } });
    get.mockResolvedValueOnce(conversation(turn('running'))).mockResolvedValueOnce(conversation(turn('done')));
    await run(['agents', 'send', ID, 'fix the test', '--new', '--wait']);
    expect(post).toHaveBeenCalledWith(`/api/v1/agents/${ID}/messages`, { message: 'fix the test', newConversation: true });
    expect(get).toHaveBeenCalledWith(`/api/v1/agents/${ID}/messages`, { limit: undefined, turnId: 't-1' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(printed()).toContain('Fixed it.');
    expect(err.mock.calls.flat().join('\n')).toContain('Running npm test');
    expect(process.exitCode).toBeUndefined();
  });

  it('prompt --wait exits 1 when the turn failed', async () => {
    post.mockResolvedValueOnce({ turn: turn('queued'), agent: { sandboxId: ID, pageUrl: 'x' } });
    get.mockResolvedValueOnce(conversation(turn('failed')));
    await run(['agents', 'prompt', ID, 'go', '--wait', '--json']);
    expect(process.exitCode).toBe(1);
    expect(json().turn.state).toBe('failed');
  });

  it('prompt --wait gives up at --wait-timeout with exit 1', async () => {
    post.mockResolvedValueOnce({ turn: turn('queued'), agent: { sandboxId: ID, pageUrl: 'x' } });
    get.mockResolvedValue(conversation(turn('running')));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + get.mock.calls.length * 60_000);
    await run(['agents', 'prompt', ID, 'go', '--wait', '--wait-timeout', '2m']);
    clock.mockRestore();
    expect(process.exitCode).toBe(1);
    expect(err.mock.calls.flat().join('\n')).toContain('Still running');
  });

  it('prompt reads --file and refuses no message or both', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agents-'));
    writeFileSync(join(dir, 'msg.txt'), 'from a file');
    post.mockResolvedValueOnce({ turn: turn('queued'), agent: { sandboxId: ID, pageUrl: 'x' } });
    await run(['agents', 'prompt', ID, '--file', join(dir, 'msg.txt')]);
    expect(post).toHaveBeenCalledWith(`/api/v1/agents/${ID}/messages`, { message: 'from a file' });
    post.mockReset();
    await run(['agents', 'prompt', ID]);
    await run(['agents', 'prompt', ID, 'x', '--file', join(dir, 'msg.txt')]);
    expect(post).not.toHaveBeenCalled();
  });

  it('a 409 while a turn runs surfaces as an error', async () => {
    const { ActionsApiError } = await import('../actions-client.js');
    post.mockRejectedValueOnce(new ActionsApiError(409, 'A turn is running: wait for it'));
    await run(['agents', 'prompt', ID, 'again']);
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.mock.calls.flat().join('\n')).toContain('(409)');
  });

  it('replies reads the conversation with --limit and --turn', async () => {
    get.mockResolvedValueOnce(conversation(turn('done'), turn('done', { id: 't-0', reply: 'Earlier.' })));
    await run(['agents', 'replies', ID, '--limit', '2']);
    expect(get).toHaveBeenCalledWith(`/api/v1/agents/${ID}/messages`, { limit: '2', turnId: undefined });
    expect(printed()).toContain('Earlier.');
    get.mockResolvedValueOnce(conversation(turn('done')));
    await run(['agents', 'messages', ID, '--turn', 't-1', '--json']);
    expect(get).toHaveBeenLastCalledWith(`/api/v1/agents/${ID}/messages`, { limit: undefined, turnId: 't-1' });
  });

  it('replies --wait holds while the newest turn runs', async () => {
    get.mockResolvedValueOnce(conversation(turn('queued'))).mockResolvedValueOnce(conversation(turn('done')));
    await run(['agents', 'replies', ID, '--wait']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(printed()).toContain('Fixed it.');
  });

  it('replies --wait gives up at --wait-timeout with exit 1, as prompt --wait does', async () => {
    get.mockResolvedValue(conversation(turn('running')));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + get.mock.calls.length * 60_000);
    await run(['agents', 'replies', ID, '--turn', 't-1', '--wait', '--wait-timeout', '2m']);
    clock.mockRestore();
    expect(get).toHaveBeenCalledWith(`/api/v1/agents/${ID}/messages`, { limit: undefined, turnId: 't-1' });
    expect(get.mock.calls.length).toBeLessThan(6);
    expect(process.exitCode).toBe(1);
    expect(err.mock.calls.flat().join('\n')).toContain('Still running after --wait-timeout');
  });

  it('replies refuses a bad --wait-timeout before calling the platform', async () => {
    await run(['agents', 'replies', ID, '--wait', '--wait-timeout', 'soon']);
    expect(get).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('replies refuses a non-numeric --limit', async () => {
    await run(['agents', 'replies', ID, '--limit', 'all']);
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps terminal control sequences in replies off the terminal', async () => {
    const evil = '\u001b]52;c;cHduZWQ=\u0007\u001b[2J';
    get.mockResolvedValueOnce(conversation(turn('done', { reply: `ok${evil}`, id: `t${evil}` })));
    await run(['agents', 'replies', ID]);
    expect(printed()).toContain('ok');
    // eslint-disable-next-line no-control-regex -- asserting the control bytes are gone
    expect(printed()).not.toMatch(/[\u001b\u0007]/);
  });
});

describe('compute agents model-sources / routing', () => {
  it('model-sources lists the sources and defaults', async () => {
    get.mockResolvedValueOnce({
      sources: [{ id: 'gateway:openrouter', kind: 'gateway', name: 'OpenRouter', account: null, forBox: { kinds: ['pi'], create: { inference: { gateway: 'openrouter', model: '<model id>' } }, privateOnly: false }, forSubBoxes: null, boxUnavailable: null }],
      personal: false,
      defaults: { box: 'gateway:openrouter', subBoxes: null },
    });
    await run(['agents', 'model-sources']);
    expect(get).toHaveBeenCalledWith('/api/v1/agents/model-sources');
    expect(printed()).toContain('OpenRouter');
    expect(printed()).toContain('default for the agent');
    expect(printed()).toContain('org\'s sources only');
  });

  it('routing reads the Agents router', async () => {
    get.mockResolvedValueOnce({ strategy: 'cheapest', routing: 'default', managed: ['agent37'], available: ['agent37', 'orble'], byok: { mode: 'off' } });
    await run(['agents', 'routing']);
    expect(get).toHaveBeenCalledWith('/api/v1/agents/routing');
    expect(printed()).toContain('agent37');
  });
});
