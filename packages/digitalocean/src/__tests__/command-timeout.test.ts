import { beforeEach, describe, expect, it, vi } from 'vitest';

// Command timeouts: no timeout sets no kill deadline; a timeout is a server-side
// kill and the result comes back as exit code 124, never a throw.
const mocks = vi.hoisted(() => {
  class SandboxError extends Error {}
  class SandboxTimeoutError extends SandboxError {}
  return { exec: vi.fn(), SandboxTimeoutError, NotFoundError: class extends SandboxError {} };
});

vi.mock('@digitalocean/dots/sandbox', () => ({
  SandboxClient: class {
    Sandbox = {
      create: async () => ({ sandboxId: 'sb', state: 'SANDBOX_STATE_RUNNING', exec: mocks.exec }),
    };
  },
  Snapshot: class {},
  Template: class {},
  NotFoundError: mocks.NotFoundError,
  SandboxTimeoutError: mocks.SandboxTimeoutError,
}));

import { digitalocean } from '../index';

const create = () => digitalocean({ token: 'test' }).instances.create();

describe('digitalocean runCommand timeout', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('sends no timeout when none is given', async () => {
    mocks.exec.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' });
    const sb = await create();
    const result = await sb.runCommand('sleep 1000');
    expect(result.exitCode).toBe(0);
    expect(mocks.exec.mock.calls[0][1].timeout).toBeUndefined();
  });

  it('passes the timeout as a kill deadline and maps a SIGKILL exit to 124', async () => {
    mocks.exec.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { exitCode: 137, stdout: 'partial', stderr: '' };
    });
    const sb = await create();
    const result = await sb.runCommand('sleep 1000', { timeout: 20 });
    expect(mocks.exec.mock.calls[0][1].timeout).toBe(1);
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toBe('partial');
  });

  it('keeps a 137 that came before the timeout', async () => {
    mocks.exec.mockResolvedValue({ exitCode: 137, stdout: '', stderr: '' });
    const sb = await create();
    expect((await sb.runCommand('kill -9 $$', { timeout: 60_000 })).exitCode).toBe(137);
  });

  it('returns 124 when the SDK gives up on a stalled stream after the timeout', async () => {
    mocks.exec.mockRejectedValue(new mocks.SandboxTimeoutError('stalled'));
    const sb = await create();
    expect((await sb.runCommand('sleep 1000', { timeout: 1000 })).exitCode).toBe(124);
  });
});
