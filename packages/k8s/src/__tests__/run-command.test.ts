/**
 * Kubernetes runCommand timeout/callbacks/option ordering (mocked exec).
 */
import { PassThrough } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { k8s } from '../index';

const state = vi.hoisted(() => ({
  lastCommand: '',
  closed: false,
  hang: false,
}));

vi.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {
    loadFromDefault() {}
    loadFromString() {}
    loadFromFile() {}
    setCurrentContext() {}
    makeApiClient() { return {}; }
  },
  CoreV1Api: class {},
  Exec: class {
    async exec(
      _namespace: string,
      _pod: string,
      _container: string,
      command: string[],
      stdout: PassThrough,
      stderr: PassThrough,
      _stdin: unknown,
      _tty: boolean,
      statusCallback?: (status: { status: string }) => void,
    ) {
      state.lastCommand = command[2] ?? '';
      const ws = {
        close() {
          state.closed = true;
          statusCallback?.({ status: 'Failure' });
        },
      };
      if (state.hang) {
        stdout.write('partial\n');
        return ws;
      }
      stdout.write('hello\n');
      stderr.write('warn\n');
      stdout.write('\n__COMPUTESDK_EXIT_CODE__=3\n');
      statusCallback?.({ status: 'Success' });
      return ws;
    }
  },
}));

const handle = {
  podName: 'ns/pod-1',
  namespace: 'ns',
  runtime: 'node' as const,
  createdAt: new Date(),
  timeout: 120000,
};

async function runNative(command: string, options?: Record<string, unknown>) {
  return (k8s().instances as any).methods.runCommand(handle, command, options);
}

describe('Kubernetes runCommand (mocked exec)', () => {
  afterEach(() => {
    state.lastCommand = '';
    state.closed = false;
    state.hang = false;
  });

  it('parses the exit-code marker and invokes streaming callbacks', async () => {
    const seenOut: string[] = [];
    const seenErr: string[] = [];
    const result = await runNative('false', {
      onStdout: (d: string) => seenOut.push(d),
      onStderr: (d: string) => seenErr.push(d),
    });
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toContain('hello');
    expect(result.stderr).toContain('warn');
    expect(seenOut.join('')).toContain('hello');
    expect(seenErr.join('')).toContain('warn');
  });

  it('applies env to the command itself, after cd', async () => {
    await runNative('pwd', { cwd: '/app', env: { FOO: 'bar baz' } });
    expect(state.lastCommand).toContain('cd "/app" && FOO="bar baz" pwd');
  });

  it('backgrounds via nohup sh -c with the whole command quoted', async () => {
    await runNative('sleep 30', { cwd: '/app', background: true });
    expect(state.lastCommand).toContain('nohup /bin/sh -c');
    expect(state.lastCommand).toContain("cd \"/app\" && sleep 30");
  });

  it('times out a hanging command, closes the exec socket, and returns 124', async () => {
    state.hang = true;
    const started = Date.now();
    const result = await runNative('sleep 30', { timeout: 60 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toContain('partial');
    expect(result.stderr).toContain('timed out after 60ms');
    expect(state.closed).toBe(true);
  });
});
