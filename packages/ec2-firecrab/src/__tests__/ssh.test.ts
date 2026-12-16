import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

// ssh is mocked: each spawn returns a fake child the test closes by hand.
const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

import { runSshCommand } from '../ssh';

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };

function fakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
}

/** Spawns: host-key probe (exits 0 at once), then the command (closed by the test). */
function mockSsh(): FakeChild {
  const command = fakeChild();
  mocks.spawn.mockImplementation((_bin: string, args: string[]) => {
    if (args[args.length - 1] === 'true') {
      const probe = fakeChild();
      setTimeout(() => probe.emit('close', 0));
      return probe;
    }
    return command;
  });
  return command;
}

function remoteOf(): string {
  const args = mocks.spawn.mock.calls[mocks.spawn.mock.calls.length - 1][1] as string[];
  return args[args.length - 1];
}

let vmCounter = 0;
const request = (timeoutMs?: number) => ({
  host: '10.0.0.2',
  identityPem: 'KEY',
  vmId: `vm-ssh-test-${process.pid}-${Date.now()}-${vmCounter++}`,
  command: 'sleep 999',
  timeoutMs,
});

afterEach(() => {
  vi.useRealTimers();
  mocks.spawn.mockReset();
});

describe('runSshCommand timeouts', () => {
  it('without a timeout, wraps nothing and never kills the command', async () => {
    vi.useFakeTimers();
    const child = mockSsh();
    const pending = runSshCommand(request());
    await vi.advanceTimersByTimeAsync(10);
    expect(remoteOf()).toBe("sh -c 'sleep 999'");
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit('close', 0);
    expect((await pending).exitCode).toBe(0);
  });

  it('kills the command in the guest at the timeout and returns 124 for its SIGKILL exit', async () => {
    vi.useFakeTimers();
    const child = mockSsh();
    const pending = runSshCommand(request(2_000));
    await vi.advanceTimersByTimeAsync(10);
    const remote = remoteOf();
    expect(remote).toContain('timeout -s KILL 2 ');
    // Images without `timeout` get a watchdog that kills the command.
    expect(remote).toMatch(/sleep 2; kill -KILL -\$p/);
    await vi.advanceTimersByTimeAsync(2_000);
    child.emit('close', 137);
    expect((await pending).exitCode).toBe(124);
  });

  it('keeps a command\'s own 137 exit before the deadline', async () => {
    vi.useFakeTimers();
    const child = mockSsh();
    const pending = runSshCommand(request(60_000));
    await vi.advanceTimersByTimeAsync(10);
    child.emit('close', 137);
    expect((await pending).exitCode).toBe(137);
  });

  it('drops a dead connection after the deadline and returns 124', async () => {
    vi.useFakeTimers();
    const child = mockSsh();
    child.kill.mockImplementation(() => child.emit('close', null));
    const pending = runSshCommand(request(1_000));
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect((await pending).exitCode).toBe(124);
  });
});
