import { beforeEach, describe, expect, it, vi } from 'vitest';

// Command timeouts: no timeout runs to completion (no vendor default deadline),
// a timeout is enforced by the sandbox and comes back as exit code 124.
const mocks = vi.hoisted(() => ({ v2Create: vi.fn(), v0Create: vi.fn() }));

vi.mock('@daytona/sdk', () => ({
  Daytona: class {
    v0 = { create: mocks.v0Create };
    v2 = { create: mocks.v2Create };
  },
}));
vi.mock('@daytona/sdk/v2', () => ({
  ImageBuilder: { fromRegistry: () => ({}) },
  AuthenticationError: class extends Error {},
  ConflictError: class extends Error {},
  LimitExceededError: class extends Error {},
  NotFoundError: class extends Error {},
  Sandbox: class {},
}));

import { daytona, daytonaV0 } from '../index';

describe('daytona (v2) runCommand timeout', () => {
  const exec = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.v2Create.mockResolvedValue({ id: 'sb', state: 'started', exec });
  });

  it('sets no execution deadline when no timeout is given', async () => {
    exec.mockResolvedValue({ reason: 'exited', exitCode: 0, stdout: 'ok', stderr: '' });
    const sb = await daytona({ apiKey: 'k' }).instances.create();
    const result = await sb.runCommand('sleep 1000');
    expect(result.exitCode).toBe(0);
    expect(exec.mock.calls[0][1]).not.toHaveProperty('executionTimeoutSeconds');
    expect(exec.mock.calls[0][1]).not.toHaveProperty('timeoutSeconds');
  });

  it('passes the timeout as the server-side kill deadline and maps timed_out to 124', async () => {
    exec.mockResolvedValue({ reason: 'timed_out', stdout: 'partial', stderr: '' });
    const sb = await daytona({ apiKey: 'k' }).instances.create();
    const result = await sb.runCommand('sleep 1000', { timeout: 2500 });
    expect(exec.mock.calls[0][1]).toMatchObject({ executionTimeoutSeconds: 3 });
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toBe('partial');
  });
});

describe('daytona-v0 runCommand timeout', () => {
  const executeCommand = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.v0Create.mockResolvedValue({ id: 'sb', process: { executeCommand } });
  });

  it('disables the toolbox 10 s default when no timeout is given', async () => {
    executeCommand.mockResolvedValue({ exitCode: 0, result: 'ok' });
    const sb = await daytonaV0({ apiKey: 'k' }).instances.create();
    await sb.runCommand('sleep 1000');
    expect(executeCommand.mock.calls[0][3]).toBe(0);
  });

  it('passes the timeout in seconds and returns 124 when the toolbox answers 408', async () => {
    executeCommand.mockRejectedValue(Object.assign(new Error('command execution timeout'), { statusCode: 408 }));
    const sb = await daytonaV0({ apiKey: 'k' }).instances.create();
    const result = await sb.runCommand('sleep 1000', { timeout: 1500 });
    expect(executeCommand.mock.calls[0][3]).toBe(2);
    expect(result.exitCode).toBe(124);
  });

  it('still throws other errors', async () => {
    executeCommand.mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 500 }));
    const sb = await daytonaV0({ apiKey: 'k' }).instances.create();
    await expect(sb.runCommand('true', { timeout: 1000 })).rejects.toThrow(/boom/);
  });
});
