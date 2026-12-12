/**
 * Docker runCommand options + filesystem path quoting (mock-only dockerode).
 */
import { PassThrough } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { docker } from '../index';

const state = vi.hoisted(() => ({
  execOpts: [] as Array<Record<string, unknown>>,
  stdout: 'hello\n',
  stderr: '',
  exitCode: 0,
  hang: false,
}));

vi.mock('dockerode', () => {
  const fakeContainer = () => ({
    inspect: async () => ({
      Id: 'cid-1',
      Created: new Date().toISOString(),
      Config: { Image: 'python:3.11-slim', Labels: {} },
      State: { Running: true },
      NetworkSettings: { Ports: {} },
    }),
    start: async () => undefined,
    stop: async () => undefined,
    remove: async () => undefined,
    exec: async (opts: Record<string, unknown>) => {
      state.execOpts.push(opts);
      return {
        start: async () => new PassThrough(),
        inspect: async () => ({ ExitCode: state.exitCode }),
      };
    },
  });
  return {
    default: class FakeDocker {
      modem = {
        demuxStream: (stream: PassThrough, out: PassThrough, err: PassThrough) => {
          if (state.hang) return;
          setImmediate(() => {
            if (state.stdout) out.write(state.stdout);
            if (state.stderr) err.write(state.stderr);
            out.end();
            err.end();
            stream.emit('end');
          });
        },
      };
      async listImages() { return [{ RepoTags: ['python:3.11-slim'] }]; }
      async listContainers() { return []; }
      async createContainer() { return fakeContainer(); }
      getContainer() { return fakeContainer(); }
    },
  };
});

const provider = () => docker({ runtime: 'python', image: { name: 'python:3.11-slim', pullPolicy: 'ifNotPresent' } });

async function createInstance() {
  return provider().instances.create();
}

describe('Docker runCommand options (mock-only)', () => {
  afterEach(() => {
    state.execOpts.length = 0;
    state.stdout = 'hello\n';
    state.stderr = '';
    state.exitCode = 0;
    state.hang = false;
  });

  it('forwards cwd/env to container.exec', async () => {
    const instance = await createInstance();
    const result = await instance.runCommand('pwd', {
      cwd: '/app',
      env: { FOO: 'bar baz' },
    });
    expect(result.stdout).toContain('hello');
    expect(result.exitCode).toBe(0);
    const opts = state.execOpts.at(-1)!;
    expect(opts.WorkingDir).toBe('/app');
    expect(opts.Env).toEqual(['FOO=bar baz']);
  });

  it('invokes streaming callbacks in the native runCommand method', async () => {
    const instance = await createInstance();
    const seenOut: string[] = [];
    const seenErr: string[] = [];
    state.stderr = 'warn\n';
    const handle = (instance as any).getInstance();
    // Native method directly: the public wrapper routes callback-bearing
    // runCommand through the shell streaming tier instead.
    const result = await (provider().instances as any).methods.runCommand(handle, 'pwd', {
      onStdout: (d: string) => seenOut.push(d),
      onStderr: (d: string) => seenErr.push(d),
    });
    expect(result.stdout).toContain('hello');
    expect(result.stderr).toContain('warn');
    expect(seenOut.join('')).toContain('hello');
    expect(seenErr.join('')).toContain('warn');
  });

  it('background commands detach and return immediately with exitCode 0', async () => {
    const instance = await createInstance();
    state.hang = false;
    const result = await instance.runCommand('sleep 30', { background: true });
    expect(result.exitCode).toBe(0);
    const opts = state.execOpts.at(-1)!;
    const cmd = (opts.Cmd as string[]).join(' ');
    expect(cmd).toContain('&');
    expect(cmd).toContain('sleep 30');
    expect(opts.WorkingDir).toBeUndefined();
  });

  it('times out a hanging command with exitCode 124', async () => {
    const instance = await createInstance();
    state.hang = true;
    const started = Date.now();
    const result = await instance.runCommand('sleep 30', { timeout: 60 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain('timed out after 60ms');
  });
});

describe('Docker filesystem path quoting (mock-only)', () => {
  afterEach(() => {
    state.execOpts.length = 0;
    state.stdout = '';
    state.stderr = '';
    state.exitCode = 0;
    state.hang = false;
  });

  it('escapes $() and spaces in double-quoted paths', async () => {
    const instance = await createInstance();
    await (instance as any).filesystem.writeFile('/tmp/a b/$(whoami).txt', 'data');
    const opts = state.execOpts.at(-1)!;
    const cmd = (opts.Cmd as string[]).join(' ');
    expect(cmd).toContain('"/tmp/a b/\\$(whoami).txt"');
    expect(cmd).not.toContain('"/tmp/a b/$(whoami).txt"');
  });

  it('prefixes leading-dash paths with ./ so they are not parsed as flags', async () => {
    const instance = await createInstance();
    await (instance as any).filesystem.mkdir('-rf');
    const opts = state.execOpts.at(-1)!;
    const cmd = (opts.Cmd as string[]).join(' ');
    expect(cmd).toContain('"./-rf"');
  });
});
