import { beforeAll, describe, expect, it, vi } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import type { ExecView } from '@buddy-works/sandbox-sdk';

import { buddy, ensureTimeout, toSeconds } from '../index';
import {
  TIMEOUT_EXIT_CODE,
  buildShellCommand,
  killCommand,
  runCommand,
  outcomeOf,
  usesExec,
} from '../commands';
import { retryBootRaces } from '../boot';
import {
  getClient,
  isInstanceNotRunning,
  isNotFound,
  isUnroutableId,
  mapStatus,
  normalizePort,
  normalizeSandboxPath,
  resolveConfig,
  resolveResources,
  toContentPath,
  toEndpointUpdate,
  toIdentifier,
} from '../utils';

runProviderTestSuite({
  name: 'buddy',
  provider: buddy({}),
  supportsFilesystem: true,
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.BUDDY_TOKEN
    || !process.env.BUDDY_WORKSPACE
    || !process.env.BUDDY_PROJECT,
});

describe('config resolution', () => {
  it('names the missing credential in the error', () => {
    // The env-var fallbacks have to be out of the way for this to be about the
    // config object alone.
    const saved = {
      BUDDY_TOKEN: process.env.BUDDY_TOKEN,
      BUDDY_WORKSPACE: process.env.BUDDY_WORKSPACE,
      BUDDY_PROJECT: process.env.BUDDY_PROJECT,
    };
    delete process.env.BUDDY_TOKEN;
    delete process.env.BUDDY_WORKSPACE;
    delete process.env.BUDDY_PROJECT;

    try {
      expect(() => resolveConfig({ workspace: 'w', project: 'p' })).toThrow(/token/i);
      expect(() => resolveConfig({ token: 't', project: 'p' })).toThrow(/workspace/i);
      expect(() => resolveConfig({ token: 't', workspace: 'w' })).toThrow(/project/i);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('defaults to the US installation and applies the region host', () => {
    const base = { token: 't', workspace: 'w', project: 'p' };
    expect(resolveConfig({ ...base }).apiUrl).toBe('https://api.buddy.works');
    expect(resolveConfig({ ...base, region: 'EU' }).apiUrl).toBe('https://api.eu.buddy.works');
  });

  it('lets apiUrl override the region and strips trailing slashes', () => {
    const config = resolveConfig({
      token: 't', workspace: 'w', project: 'p', region: 'EU', apiUrl: 'https://buddy.internal/',
    });
    expect(config.apiUrl).toBe('https://buddy.internal');
    // The region still decides where tunnels terminate.
    expect(config.region).toBe('EU');
  });

  it('re-reads the environment when called without a config', () => {
    const saved = {
      BUDDY_TOKEN: process.env.BUDDY_TOKEN,
      BUDDY_WORKSPACE: process.env.BUDDY_WORKSPACE,
      BUDDY_PROJECT: process.env.BUDDY_PROJECT,
    };
    try {
      Object.assign(process.env, { BUDDY_TOKEN: 'first', BUDDY_WORKSPACE: 'w', BUDDY_PROJECT: 'p' });
      const first = resolveConfig();
      expect(first.token).toBe('first');
      expect(resolveConfig()).toBe(first);
      process.env.BUDDY_TOKEN = 'rotated';
      expect(resolveConfig().token).toBe('rotated');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('reuses the resolved config for the same config object', () => {
    const raw = { token: 't', workspace: 'w', project: 'p' };
    expect(resolveConfig(raw)).toBe(resolveConfig(raw));
  });
});

describe('resource presets', () => {
  const cases: Array<[Record<string, unknown>, string | undefined]> = [
    [{}, undefined],
    [{ cpu: 2 }, '2x4'],
    [{ memory: 8192 }, '4x8'],
    // The larger of the two requests wins, since Buddy ties RAM to vCPU.
    [{ cpu: 1, memory: 8192 }, '4x8'],
    [{ cpu: 40 }, '12x24'],
    [{ resources: '3x6' }, '3x6'],
  ];

  it.each(cases)('maps %j to %s', (options, expected) => {
    expect(resolveResources(options)).toBe(expected);
  });

  it('falls back to the provider default', () => {
    expect(resolveResources({}, '2x4')).toBe('2x4');
  });
});

describe('paths', () => {
  it('resolves relative paths against the sandbox home', () => {
    expect(normalizeSandboxPath('app/index.js')).toBe('/buddy/app/index.js');
    expect(normalizeSandboxPath('/etc//hosts')).toBe('/etc/hosts');
  });

  it('resolves dot segments', () => {
    expect(normalizeSandboxPath('./app/../lib/./x.js')).toBe('/buddy/lib/x.js');
    expect(normalizeSandboxPath('/buddy/../etc/hosts')).toBe('/etc/hosts');
    expect(normalizeSandboxPath('/../../etc')).toBe('/etc');
  });

  it('rejects the root, also when reached through dot segments', () => {
    expect(() => normalizeSandboxPath('/')).toThrow();
    expect(() => normalizeSandboxPath('/tmp/..')).toThrow();
    expect(() => normalizeSandboxPath('/./')).toThrow();
  });

  it('drops the leading slash for content endpoints', () => {
    expect(toContentPath('/buddy/a.txt')).toBe('buddy/a.txt');
  });
});

describe('command building', () => {
  it('passes a plain command through', () => {
    expect(buildShellCommand('ls -la')).toBe('ls -la');
  });

  it('prepends cwd and env', () => {
    expect(buildShellCommand('node app.js', { cwd: '/buddy/app', env: { PORT: '3000' } }))
      .toBe('cd "/buddy/app" && export PORT="3000" && node app.js');
  });

  it('neutralises quotes in env values', () => {
    expect(buildShellCommand('echo hi', { env: { A: 'a"b' } })).not.toBe('export A="a"b" && echo hi');
  });

  it('rejects env names that are not shell identifiers', () => {
    for (const name of ['A; rm -rf /', 'FOO=bar', '$(id)', '1ABC', 'a-b', '']) {
      expect(() => buildShellCommand('echo hi', { env: { [name]: 'x' } }))
        .toThrow(/Invalid environment variable name/);
    }
    expect(buildShellCommand('echo hi', { env: { _OK_1: 'x', lower: 'y' } }))
      .toBe('export _OK_1="x" lower="y" && echo hi');
  });

  it('rejects the outdated argument-array call shape', async () => {
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      runCommand({} as any, 'echo', ['hello-args'] as any),
    ).rejects.toThrow(/not an argument array/);
  });
});

/**
 * Fakes the SDK client surface `runCommand` touches. Status requests answer
 * from `details` (the last entry repeats) until the command is cancelled.
 */
function fakeCommandClient(details: Array<Partial<ExecView>>) {
  const pending = [...details];
  let cancelled = false;
  const client = {
    executeCommand: vi.fn(async (): Promise<ExecView> => ({ execution_id: 'exec-1', status: 'INPROGRESS' })),
    execCommand: vi.fn(),
    getCommandLog: vi.fn(async (_request: { query: { offset: bigint } }): Promise<unknown> => ({ lines: [] })),
    getCommandDetails: vi.fn(async (_request: unknown): Promise<Partial<ExecView>> => {
      if (cancelled) return { execution_id: 'exec-1', status: 'CANCELLED' };
      return { execution_id: 'exec-1', ...(pending.length > 1 ? pending.shift()! : pending[0]) };
    }),
    cancelCommand: vi.fn(async (_request: unknown) => { cancelled = true; }),
  };
  const sandbox = { sandboxId: 'sb-1', client } as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  return { client, sandbox };
}

/** Replaces the SDK's log reader, so a test controls what the command prints and when. */
async function fakeLogs(read: () => AsyncGenerator<string, void, undefined>) {
  const { Command } = await import('@buddy-works/sandbox-sdk');
  return vi.spyOn(Command.prototype, 'logs').mockImplementation(read);
}

/** Never yields: the command keeps running until something stops it. */
async function* endless(): AsyncGenerator<string, void, undefined> {
  await new Promise(() => {});
}

/** Pins a test to the `execs` resource; without a callback `runCommand` would take the `exec` route. */
const streaming = { onStdout: () => {} };

/** An error shaped like the SDK's `HttpError`: `status` plus Buddy's message. */
function apiError(status: number, message: string) {
  return Object.assign(new Error(`HTTP ${status}: ${message}`), { status });
}

/** Queues `exec` results (or errors to throw) on the fake client. */
function fakeExec(
  client: ReturnType<typeof fakeCommandClient>['client'],
  responses: Array<Record<string, unknown> | Error | (() => Promise<unknown>)>,
) {
  const pending = [...responses];
  client.execCommand.mockImplementation(async () => {
    const next = pending.length > 1 ? pending.shift()! : pending[0];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next();
    return next;
  });
  return client.execCommand;
}

describe('command execution', () => {
  it('streams over its own API instead of the daemon fallback', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((buddy({}).sandbox as any).methods.streamCommand).toBeTypeOf('function');
  });

  it('terminates every log line with a newline and reports it as stdout', async () => {
    const { sandbox } = fakeCommandClient([{ execution_id: 'exec-1', exit_code: 0, status: 'SUCCESSFUL' }]);
    await fakeLogs(async function* () { yield 'one'; yield 'two'; yield 'warn'; });

    const chunks: string[] = [];
    const onStderr = vi.fn();
    const result = await runCommand(sandbox, 'printf "one\\ntwo"', { onStdout: chunk => chunks.push(chunk), onStderr });

    expect(result.stdout).toBe('one\ntwo\nwarn\n');
    expect(result.stderr).toBe('');
    expect(chunks.join('')).toBe(result.stdout);
    expect(onStderr).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
  });

  it('reads the log and the exit code through the execs resource', async () => {
    vi.restoreAllMocks();
    const { sandbox, client } = fakeCommandClient([{ execution_id: 'exec-1', exit_code: 3, status: 'FAILED' }]);
    client.getCommandLog
      .mockResolvedValueOnce({ execution_id: 'exec-1', lines: ['first'], next_offset: 1n })
      .mockResolvedValue({ execution_id: 'exec-1', lines: ['last'], next_offset: 2n });

    const result = await runCommand(sandbox, 'exit 3', { timeout: 5_000 });

    expect(result).toMatchObject({ stdout: 'first\nlast\n', stderr: '', exitCode: 3 });
    expect(client.executeCommand).toHaveBeenCalledWith({
      path: { sandbox_id: 'sb-1' },
      body: { command: 'exit 3', runtime: 'BASH' },
    });
    expect(client.getCommandLog.mock.calls.map(([request]) => request.query.offset)).toEqual([0n, 1n]);
    expect(client.getCommandDetails).toHaveBeenCalledTimes(1);
    expect(client.getCommandDetails.mock.calls[0][0]).toMatchObject({
      path: { sandbox_id: 'sb-1', exec_id: 'exec-1' },
    });
    expect(client.cancelCommand).not.toHaveBeenCalled();
  });

  it('names the concurrency limit when Buddy refuses to start the command', async () => {
    const { sandbox, client } = fakeCommandClient([]);
    client.executeCommand.mockRejectedValue(
      Object.assign(new Error('Failed to run command (HTTP 409)'), { statusCode: 409 }),
    );

    await expect(runCommand(sandbox, 'true', { timeout: 5_000 }))
      .rejects.toThrow(/too many commands are running.*HTTP 409/);
    expect(client.executeCommand).toHaveBeenCalledTimes(1);
  });

  it('retries the submission while the sandbox is still booting', async () => {
    const { sandbox, client } = fakeCommandClient([{ execution_id: 'exec-1', exit_code: 0, status: 'SUCCESSFUL' }]);
    client.executeCommand
      .mockRejectedValueOnce(apiError(400, 'Sandbox must be running'))
      .mockResolvedValue({ execution_id: 'exec-1', status: 'INPROGRESS' });
    await fakeLogs(async function* () {});

    const result = await runCommand(sandbox, 'true', { timeout: 5_000 });
    expect(result.exitCode).toBe(0);
    expect(client.executeCommand).toHaveBeenCalledTimes(2);
  });

  it('returns the timeout exit code without waiting for the log to end', async () => {
    const { sandbox, client } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    await fakeLogs(endless);

    const started = Date.now();
    const result = await runCommand(sandbox, 'sleep 60', { timeout: 20, ...streaming });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    await vi.waitFor(() => expect(client.cancelCommand).toHaveBeenCalledTimes(1));
  });

  it('stops the SDK reading the log once the deadline passes', async () => {
    const { sandbox } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    const logs = await fakeLogs(endless);

    await runCommand(sandbox, 'sleep 60', { timeout: 20, ...streaming });

    const { signal } = logs.mock.calls[0][0] as { signal: AbortSignal };
    expect(signal.aborted).toBe(true);
  });

  it('still times out when the kill itself fails', async () => {
    const { sandbox, client } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    client.cancelCommand.mockRejectedValue(new Error('gateway timeout'));
    await fakeLogs(endless);

    const result = await runCommand(sandbox, 'sleep 60', { timeout: 20, ...streaming });
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
  });

  it('counts a slow submission against the timeout', async () => {
    const { sandbox, client } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    // Buddy holds the submission (e.g. while the sandbox boots) past the deadline.
    client.executeCommand.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      return { execution_id: 'exec-1', status: 'INPROGRESS' };
    });
    await fakeLogs(endless);

    const started = Date.now();
    const result = await runCommand(sandbox, 'sleep 60', { timeout: 30, ...streaming });

    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('returns the timeout result while Buddy still holds the submission', async () => {
    const { sandbox, client } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    let accept!: (value: ExecView) => void;
    client.executeCommand.mockImplementation(() => new Promise<ExecView>(resolve => { accept = resolve; }));

    const started = Date.now();
    const result = await runCommand(sandbox, 'sleep 60', { timeout: 20, ...streaming });
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(Date.now() - started).toBeLessThan(500);

    // Once Buddy finally reports the command, it is killed.
    accept({ execution_id: 'exec-late', status: 'INPROGRESS' });
    await vi.waitFor(() => expect(client.cancelCommand).toHaveBeenCalledTimes(1));
    expect(client.cancelCommand.mock.calls[0][0]).toMatchObject({ path: { exec_id: 'exec-late' } });
  });

  it('stops forwarding output after the timeout result was returned', async () => {
    const { sandbox } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    let release!: () => void;
    await fakeLogs(async function* () {
      await new Promise<void>(resolve => { release = resolve; });
      yield 'late';
      yield 'later';
    });

    const onStdout = vi.fn();
    const result = await runCommand(sandbox, 'sleep 60', { timeout: 20, onStdout });
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);

    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(onStdout).not.toHaveBeenCalled();
  });

  it('keeps the output collected before the deadline in the timeout result', async () => {
    const { sandbox } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    await fakeLogs(async function* () {
      yield 'step 1';
      yield 'warn';
      await new Promise(() => {}); // the command never finishes
    });

    const result = await runCommand(sandbox, 'sleep 60', { timeout: 30, ...streaming });
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.stdout).toBe('step 1\nwarn\n');
  });

  it('holds the wait for the final status to the deadline once the log has ended', async () => {
    const { sandbox, client } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    await fakeLogs(async function* () { yield 'done'; });

    const started = Date.now();
    const result = await runCommand(sandbox, 'true', { timeout: 100 });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.stdout).toBe('done\n');
    await vi.waitFor(() => expect(client.cancelCommand).toHaveBeenCalledTimes(1));
  });

  it('retries a failed kill before giving up', async () => {
    const kill = vi.fn()
      .mockRejectedValueOnce(new Error('gateway timeout'))
      .mockResolvedValue(undefined);
    await expect(killCommand({ kill })).resolves.toBe(true);
    expect(kill).toHaveBeenCalledTimes(2);

    const hopeless = vi.fn().mockRejectedValue(new Error('gateway timeout'));
    await expect(killCommand({ kill: hopeless })).resolves.toBe(false);
    expect(hopeless).toHaveBeenCalledTimes(3);
  });

  it('kills the command when reading its log breaks mid-run', async () => {
    const { sandbox, client } = fakeCommandClient([{ status: 'INPROGRESS' }]);
    // eslint-disable-next-line require-yield
    await fakeLogs(async function* () { throw new Error('connection reset'); });

    await expect(runCommand(sandbox, 'sleep 60', { timeout: 5_000, ...streaming })).rejects.toThrow(/connection reset/);
    await vi.waitFor(() => expect(client.cancelCommand).toHaveBeenCalledTimes(1));
  });

  it('turns a final state into an exit code', () => {
    expect(outcomeOf({ exit_code: 3, status: 'FAILED' })).toEqual({ exitCode: 3 });
    expect(outcomeOf({ exit_code: 0, status: 'SUCCESSFUL' })).toEqual({ exitCode: 0 });
    expect(outcomeOf({ status: 'SUCCESSFUL' })).toEqual({ exitCode: 0 });

    const stopped = outcomeOf({ execution_id: 'exec-1', status: 'FAILED', error_message: 'Execution timed out' });
    expect(stopped.exitCode).toBe(1);
    expect(stopped.message).toMatch(/exec-1 ended FAILED: Execution timed out/);
    expect(outcomeOf({ status: 'CANCELLED' }).exitCode).toBe(1);
  });

  it('reports why Buddy ended a command without an exit code', async () => {
    const { sandbox } = fakeCommandClient([{ execution_id: 'exec-1', status: 'FAILED', failure_reason: 'TIMEOUT' }]);
    await fakeLogs(async function* () { yield 'partial'; });

    const result = await runCommand(sandbox, 'sleep 6000', { timeout: 5_000 });
    expect(result).toMatchObject({ stdout: 'partial\n', exitCode: 1 });
    expect(result.stderr).toMatch(/ended FAILED: TIMEOUT/);
  });
});

describe('command execution via exec', () => {
  it('picks exec only for foreground calls without callbacks or a timeout', () => {
    expect(usesExec({})).toBe(true);
    expect(usesExec({ runtime: 'PYTHON' })).toBe(true);
    expect(usesExec({ timeout: 0 })).toBe(true);
    expect(usesExec({ timeout: 1_000 })).toBe(false);
    expect(usesExec({ background: true })).toBe(false);
    expect(usesExec({ onStdout: () => {} })).toBe(false);
    expect(usesExec({ onStderr: () => {} })).toBe(false);
  });

  it('never starts a boot retry past the deadline', async () => {
    const operation = vi.fn().mockRejectedValue(apiError(400, 'Sandbox must be running'));
    await expect(retryBootRaces(operation, Date.now() + 100)).rejects.toThrow(/must be running/);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('runs a plain command in one request and never touches the execs resource', async () => {
    const { sandbox, client } = fakeCommandClient([]);
    const exec = fakeExec(client, [{ command: 'x', runtime: 'BASH', exit_code: 3, stdout: 'out\n', stderr: 'err\n' }]);

    const result = await runCommand(sandbox, 'exit 3', { cwd: '/w', env: { A: '1' } });

    expect(result).toMatchObject({ stdout: 'out\n', stderr: 'err\n', exitCode: 3 });
    expect(client.executeCommand).not.toHaveBeenCalled();
    expect(client.getCommandDetails).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith({
      body: { command: buildShellCommand('exit 3', { cwd: '/w', env: { A: '1' } }), runtime: 'BASH' },
      path: { sandbox_id: 'sb-1' },
    });
  });

  it('rejects a response without an exit code instead of assuming success', async () => {
    const { sandbox, client } = fakeCommandClient([]);
    fakeExec(client, [{ stdout: 'ok' }]);
    await expect(runCommand(sandbox, 'true', {})).rejects.toThrow(/no exit code/);
  });

  it('retries while the sandbox is still booting', async () => {
    const { sandbox, client } = fakeCommandClient([]);
    const exec = fakeExec(client, [
      apiError(400, 'Sandbox must be running'),
      apiError(400, 'Sandbox must be running'),
      { exit_code: 0, stdout: 'booted', stderr: '' },
    ]);

    const result = await runCommand(sandbox, 'echo booted', {});
    expect(result.stdout).toBe('booted');
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('surfaces other exec errors unchanged', async () => {
    const { sandbox, client } = fakeCommandClient([]);
    const failure = apiError(400, 'Error executing sandbox command');
    fakeExec(client, [failure]);
    await expect(runCommand(sandbox, 'boom', {})).rejects.toBe(failure);
  });

  it('maps the server-side exec limit to the timeout exit code', async () => {
    const { sandbox, client } = fakeCommandClient([]);
    fakeExec(client, [apiError(400, 'Error executing sandbox command command did not finish on instance sb-1 within 60s')]);

    const result = await runCommand(sandbox, 'sleep 90', {});
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/did not finish on instance sb-1 within 60s/);
    expect(client.cancelCommand).not.toHaveBeenCalled();
  });

  it('streams a long timed call through the execs resource', async () => {
    const { sandbox, client } = fakeCommandClient([{ exit_code: 0, status: 'SUCCESSFUL' }]);
    await fakeLogs(async function* () { yield 'long'; });

    const result = await runCommand(sandbox, 'sleep 100', { timeout: 120_000 });
    expect(result).toMatchObject({ stdout: 'long\n', exitCode: 0 });
    expect(client.execCommand).not.toHaveBeenCalled();
    expect(client.executeCommand).toHaveBeenCalledTimes(1);
  });

  it('sends a timed call to the execs resource, where the timeout can kill it', async () => {
    const { sandbox, client } = fakeCommandClient([{ exit_code: 0, status: 'SUCCESSFUL' }]);
    await fakeLogs(async function* () {});

    await runCommand(sandbox, 'true', { timeout: 5_000 });
    expect(client.execCommand).not.toHaveBeenCalled();
    expect(client.executeCommand).toHaveBeenCalledTimes(1);
  });
});

describe('snapshots as templates', () => {
  it('honours the limit on template.list', async () => {
    const { BuddyApiClient } = await import('@buddy-works/sandbox-sdk');
    vi.spyOn(BuddyApiClient.prototype, 'getProjectSnapshots').mockResolvedValue({
      snapshots: [{ id: 's1', name: 'a' }, { id: 's2', name: 'b' }, { id: 's3', name: 'c' }],
    } as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    const provider = buddy({ token: 't', workspace: 'w', project: 'p' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const templates = await (provider.template as any).list({ limit: 2 });
    expect(templates.map((t: { id: string }) => t.id)).toEqual(['s1', 's2']);
  });
});

describe('sandbox timeout', () => {
  const config = resolveConfig({ token: 't', workspace: 'w', project: 'p' });
  const handle = (timeoutMs: number) => ({
    sandboxId: 'sb-1', timeout: timeoutMs, config, client: getClient(config),
  }) as any; // eslint-disable-line @typescript-eslint/no-explicit-any

  it('leaves a sandbox alone when Buddy already applied the requested timeout', async () => {
    const { BuddyApiClient } = await import('@buddy-works/sandbox-sdk');
    const update = vi.spyOn(BuddyApiClient.prototype, 'updateSandbox');
    await ensureTimeout(handle(300_000), 300_000);
    expect(update).not.toHaveBeenCalled();
  });

  it('never shortens a lifetime when converting to whole seconds', () => {
    expect(toSeconds(1_499)).toBe(2);
    expect(toSeconds(300_000)).toBe(300);
    expect(toSeconds(1)).toBe(1);
  });

  it('patches the timeout a snapshot restore did not accept', async () => {
    const { BuddyApiClient } = await import('@buddy-works/sandbox-sdk');
    vi.spyOn(BuddyApiClient.prototype, 'getSandboxById')
      .mockResolvedValue({ id: 'sb-1', status: 'RUNNING', setup_status: 'SUCCESS' } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const update = vi.spyOn(BuddyApiClient.prototype, 'updateSandbox')
      .mockImplementation(async ({ body }: any) => ({ timeout: body.timeout }) as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    const sandbox = handle(3_600_000);
    await ensureTimeout(sandbox, 300_000);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ body: { timeout: 300 } }));
    expect(sandbox.timeout).toBe(300_000);
  });
});

describe('sandbox creation', () => {
  it('deletes the sandbox when post-create setup fails, keeping the original error', async () => {
    const { BuddyApiClient } = await import('@buddy-works/sandbox-sdk');
    vi.spyOn(BuddyApiClient.prototype, 'addSandbox')
      .mockResolvedValue({ id: 'sb-new', identifier: 'sb-new', timeout: 3600 } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.spyOn(BuddyApiClient.prototype, 'getSandboxById')
      .mockResolvedValue({ id: 'sb-new', status: 'RUNNING', setup_status: 'SUCCESS' } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.spyOn(BuddyApiClient.prototype, 'updateSandbox').mockRejectedValue(new Error('quota exceeded'));
    // The cleanup retries transient failures the same way destroy does.
    const remove = vi.spyOn(BuddyApiClient.prototype, 'deleteSandboxById')
      .mockRejectedValueOnce(Object.assign(new Error('HTTP 503'), { status: 503 }))
      .mockResolvedValue(undefined as any); // eslint-disable-line @typescript-eslint/no-explicit-any

    const provider = buddy({ token: 't', workspace: 'w', project: 'p', idleTimeout: 300_000 });
    await expect(provider.sandbox.create({ snapshotId: 'snap' }))
      .rejects.toThrow(/quota exceeded/);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledWith({ path: { id: 'sb-new' } });
  });
});

describe('status mapping', () => {
  it('treats a starting sandbox as running, because commands queue', () => {
    expect(mapStatus('STARTING')).toBe('running');
    expect(mapStatus('RESTORING')).toBe('running');
    expect(mapStatus('RUNNING')).toBe('running');
    expect(mapStatus('STOPPED')).toBe('stopped');
    expect(mapStatus('FAILED')).toBe('error');
    expect(mapStatus(undefined)).toBe('stopped');
  });
});

describe('error predicates', () => {
  it('recognises a missing entity from either error shape', () => {
    expect(isNotFound(Object.assign(new Error('HTTP 404: nope'), { status: 404 }))).toBe(true);
    expect(isNotFound(Object.assign(new Error('nope'), { statusCode: 404 }))).toBe(true);
    // The content endpoints report a missing path as 400.
    expect(isNotFound(Object.assign(new Error('Path not find in browser'), { status: 400 }))).toBe(true);
    expect(isNotFound(Object.assign(new Error('boom'), { status: 500 }))).toBe(false);
  });

  it('recognises an id Buddy cannot even route', () => {
    const error = Object.assign(new Error('HTTP 400: Invalid url: /workspaces/w/sandboxes/nope'), { status: 400 });
    expect(isUnroutableId(error)).toBe(true);
    expect(isUnroutableId(Object.assign(new Error('Invalid url'), { status: 404 }))).toBe(false);
  });

  it('recognises the boot race', () => {
    const error = Object.assign(new Error('HTTP 400: Instance is not running'), { status: 400 });
    expect(isInstanceNotRunning(error)).toBe(true);
    // The exec endpoint words the same state differently.
    expect(isInstanceNotRunning(Object.assign(new Error('HTTP 400: Sandbox must be running'), { status: 400 }))).toBe(true);
    expect(isInstanceNotRunning(Object.assign(new Error('other'), { status: 400 }))).toBe(false);
  });
});

describe('ports', () => {
  it('defaults a bare port to an HTTP tunnel in the configured region', () => {
    const config = resolveConfig({ token: 't', workspace: 'w', project: 'p', region: 'EU' });
    expect(normalizePort(3000, config)).toEqual({
      port: 3000, name: 'p3000', type: 'HTTP', region: 'EU',
    });
  });

  it('keeps writable tunnel settings and drops read-only ones when sending endpoints back', () => {
    expect(toEndpointUpdate({
      name: 'web', endpoint: '3000', type: 'HTTP', region: 'EU',
      whitelist: ['10.0.0.0/8'], timeout: 30, http: { auth_type: 'BASIC' }, tls: { tls_ca: 'x' },
      endpoint_url: 'https://web.example', active: true, target_latency: 12,
    })).toEqual({
      name: 'web', endpoint: '3000', type: 'HTTP', region: 'EU',
      whitelist: ['10.0.0.0/8'], timeout: 30, http: { auth_type: 'BASIC' }, tls: { tls_ca: 'x' },
    });
  });
});

describe('identifiers', () => {
  it('follows the identifier rules Buddy enforces', () => {
    expect(toIdentifier('ComputeSDK Test #1')).toBe('computesdk-test-1');
    expect(toIdentifier('!!!')).toBe('computesdk');
  });

  it('never leaves a hyphen at the end after truncating', () => {
    const name = `${'a'.repeat(59)}-tail`;
    const identifier = toIdentifier(name);
    expect(identifier).toBe('a'.repeat(59));
    expect(identifier.length).toBeLessThanOrEqual(60);
  });
});

const live = Boolean(process.env.BUDDY_TOKEN && process.env.BUDDY_WORKSPACE && process.env.BUDDY_PROJECT);

describe.skipIf(!live)('stop and start through getInstance()', () => {
  // The unit tests above stub the shared client's prototype.
  beforeAll(() => {
    vi.restoreAllMocks();
  });

  it('stops the sandbox and starts the same one with its disk intact', async () => {
    const provider = buddy({});
    const sandbox = await provider.sandbox.create();
    try {
      const handle = sandbox.getInstance() as import('../utils').BuddySandboxHandle;
      const dir = `/buddy/stop-start-${Date.now()}`;
      const marker = `${dir}/marker.txt`;
      await sandbox.filesystem.mkdir(dir);
      await sandbox.filesystem.writeFile(marker, 'kept');

      await handle.stop();
      expect((await sandbox.getInfo()).status).toBe('stopped');
      // Stopping twice is a no-op rather than an error.
      await handle.stop();

      await handle.start();
      expect((await sandbox.getInfo()).status).toBe('running');
      expect(sandbox.sandboxId).toBe(handle.sandboxId);
      expect(await sandbox.filesystem.readFile(marker)).toBe('kept');
      expect((await sandbox.runCommand(`cat ${marker}`)).stdout).toBe('kept');
    } finally {
      await sandbox.destroy().catch(() => {});
    }
  }, 300_000);
});
