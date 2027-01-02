import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => {
  class KookaBoxError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return { KookaBoxError, KookaBox: vi.fn() };
});
vi.mock('kookabox', () => sdk);

import { createOptions, kookabox } from '../index';
import { OutputTail } from '../output';

type Live = { onStdout(text: string): void; onStderr(text: string): void };

function fakeProgram() {
  return {
    id: 'p1', pid: 7, exitCode: 0 as number | null, endedBy: 'itself',
    output: vi.fn(async function* (): AsyncGenerator<{ stream: string; text: string; skipped: number }> {}),
    wait: vi.fn(async () => {}), write: vi.fn(async () => {}), closeInput: vi.fn(async () => {}), stop: vi.fn(async () => {}),
  };
}

function fakeBox() {
  const access = { privatePreviews: false };
  return Object.assign(access, {
    id: 'abc', status: 'running', name: null, metadata: {}, image: 'base', isolation: 'gvisor', resources: { cpu: 1, memoryMb: 1024, diskMb: 2048 },
    createdAt: 1_700_000_000, timeoutSeconds: null as number | null, onTimeout: null as string | null, expiresAt: null as number | null,
    refresh: vi.fn(async () => {}), delete: vi.fn(async () => {}), pause: vi.fn(async () => {}), resume: vi.fn(async () => {}),
    setTimeout: vi.fn(async () => {}), newPreviewKey: vi.fn(async () => {}), saveSnapshot: vi.fn(),
    setPrivatePreviews: vi.fn(async (on: boolean) => {
      access.privatePreviews = on;
    }),
    previewUrl: vi.fn((port: number) => `https://${port}-abc.kookabox.app${access.privatePreviews ? '?kookabox_key=k' : ''}`),
    run: vi.fn(async (_command: string, _options: Live) => ({ exitCode: 0, timedOut: false })),
    files: { read: vi.fn(async () => 'text'), write: vi.fn(async () => ({})) },
    programs: { start: vi.fn() },
  });
}

let box: ReturnType<typeof fakeBox>;
let program: ReturnType<typeof fakeProgram>;
const boxes = { create: vi.fn(), get: vi.fn(), list: vi.fn() };
const snapshots = { list: vi.fn(), get: vi.fn() };
const provider = kookabox({ apiKey: 'key' });
const notFound = () => new sdk.KookaBoxError('not_found', 'No such box');

beforeEach(() => {
  vi.unstubAllEnvs();
  box = fakeBox();
  program = fakeProgram();
  box.programs.start.mockResolvedValue(program);
  boxes.create.mockReset().mockImplementation(async () => box);
  boxes.get.mockReset().mockImplementation(async () => box);
  snapshots.list.mockReset();
  snapshots.get.mockReset();
  sdk.KookaBox.mockReset().mockImplementation(() => ({ boxes, snapshots, images: { list: vi.fn(async () => []) } }));
});

describe('create', () => {
  it('needs an API key, from the config or the environment', async () => {
    vi.stubEnv('KOOKABOX_API_KEY', '');
    await expect(kookabox({}).instances.create()).rejects.toThrow('app.kookabox.dev/keys');
    vi.stubEnv('KOOKABOX_API_KEY', 'from-env');
    await kookabox({ apiUrl: 'https://api.example.com' }).instances.create();
    expect(sdk.KookaBox).toHaveBeenLastCalledWith({ apiKey: 'from-env', baseUrl: 'https://api.example.com' });
  });

  it('maps the standard options and passes its own on', () => {
    expect(createOptions({}, { templateId: 'browser', envs: { A: '1' }, metadata: { n: 1 }, isolation: 'microvm', sleepAfterSeconds: 60 })).toMatchObject({
      image: 'browser', secrets: { A: '1' }, metadata: { n: '1' }, isolation: 'microvm', sleepAfterSeconds: 60,
    });
    expect(createOptions({}, { image: 'python' }).image).toBe('python');
    expect(createOptions({}, { envs: {} })).not.toHaveProperty('secrets');
  });

  it('starts from a snapshot without an image', () => {
    const options = createOptions({}, { snapshotId: 's1', templateId: 'browser' });
    expect(options.snapshot).toBe('s1');
    expect(options).not.toHaveProperty('image');
  });

  it('sets a lifetime only when asked, in whole seconds and at least a minute', () => {
    expect(createOptions({})).not.toHaveProperty('timeoutSeconds');
    expect(createOptions({}, { timeout: 90_001 })).toMatchObject({ timeoutSeconds: 91, onTimeout: 'delete' });
    expect(createOptions({}, { timeout: 1 }).timeoutSeconds).toBe(60);
    expect(createOptions({ timeout: 120_000, onTimeout: 'stop' }, { snapshotId: 's1' })).toMatchObject({ timeoutSeconds: 120, onTimeout: 'stop' });
  });

  it('sends standard sizes, and refuses unknown or conflicting ones before create', async () => {
    await provider.instances.create({ sizeClass: 'md' });
    expect(boxes.create).toHaveBeenLastCalledWith(expect.objectContaining({ cpu: 2, memoryMb: 4096 }));
    await expect(provider.instances.create({ sizeClass: 'xl' })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(provider.instances.create({ sizeClass: 'sm', cpu: 1 } as never)).rejects.toMatchObject({ code: 'conflict' });
    expect(boxes.create).toHaveBeenCalledTimes(1);
  });
});

describe('instances', () => {
  it('returns null only for a box that is gone', async () => {
    boxes.get.mockRejectedValueOnce(notFound());
    expect(await provider.instances.getById('gone')).toBeNull();
    boxes.get.mockRejectedValueOnce(new sdk.KookaBoxError('unauthorized', 'Bad key'));
    await expect(provider.instances.getById('abc')).rejects.toThrow('Bad key');
  });

  it('destroys a box, and accepts that it is gone already', async () => {
    await provider.instances.destroy('abc');
    expect(box.delete).toHaveBeenCalledTimes(1);
    boxes.get.mockRejectedValueOnce(notFound());
    await provider.instances.destroy('gone');
  });

  it.each([['running', 'running'], ['paused', 'stopped'], ['sleeping', 'stopped'], ['blocked', 'stopped'], ['unreachable', 'error']])('reports %s as %s', async (state, status) => {
    box.status = state;
    box.timeoutSeconds = 600;
    expect(await (await provider.instances.create()).getInfo()).toMatchObject({ status, timeout: 600_000, createdAt: new Date(1_700_000_000_000), metadata: { state } });
  });

  it('moves the deadline later, and leaves a box without one alone', async () => {
    const instance = await provider.instances.create();
    await instance.extendLifetime!(60_000);
    expect(box.setTimeout).not.toHaveBeenCalled();
    box.expiresAt = Math.floor(Date.now() / 1000) + 300;
    box.onTimeout = 'stop';
    await instance.extendLifetime!(60_000);
    const [seconds, options] = box.setTimeout.mock.calls[0] as unknown as [number, object];
    expect(seconds).toBeGreaterThanOrEqual(358);
    expect(seconds).toBeLessThanOrEqual(361);
    expect(options).toEqual({ onTimeout: 'stop' });
  });
});

describe('commands', () => {
  it('streams every command and returns its output', async () => {
    box.run.mockImplementation(async (_command, { onStdout, onStderr }) => {
      onStdout('é');
      onStderr('err');
      return { exitCode: 3, timedOut: false };
    });
    const seen: string[] = [];
    const result = await (await provider.instances.create()).runCommand('x', { cwd: '/tmp', env: { A: '1' }, timeout: 1500, onStdout: (text) => seen.push(text) });
    expect(result).toMatchObject({ stdout: 'é', stderr: 'err', stdoutBytes: 2, stderrBytes: 3, exitCode: 3 });
    expect(result).not.toHaveProperty('truncated');
    expect(seen).toEqual(['é']);
    expect(box.run).toHaveBeenCalledWith('x', expect.objectContaining({ cwd: '/tmp', env: { A: '1' }, timeoutSeconds: 2 }));
  });

  it('asks for the longest command by default, and flags a timeout', async () => {
    box.run.mockResolvedValue({ exitCode: 124, timedOut: true });
    expect(await (await provider.instances.create()).runCommand('sleep 9999')).toMatchObject({ exitCode: 124, timedOut: true });
    expect(box.run).toHaveBeenCalledWith('sleep 9999', expect.objectContaining({ timeoutSeconds: 900 }));
  });

  it('starts a background command as a program', async () => {
    await (await provider.instances.create()).runCommand('serve', { background: true, cwd: '/srv' });
    expect(box.programs.start).toHaveBeenCalledWith('serve', { cwd: '/srv', env: undefined });
    expect(box.run).not.toHaveBeenCalled();
  });

  it('keeps the end of long output and counts all of it', () => {
    const tail = new OutputTail();
    const megabyte = 'a'.repeat(1024 * 1024);
    for (let i = 0; i < 6; i++) tail.add(megabyte);
    tail.add('end', 10);
    expect(tail.truncated).toBe(true);
    expect(tail.bytes).toBe(6 * 1024 * 1024 + 13);
    expect(tail.text().endsWith('aend')).toBe(true);
    expect(tail.text().length).toBeGreaterThanOrEqual(OutputTail.MAX_BYTES);
    expect(tail.text().length).toBeLessThan(OutputTail.MAX_BYTES + megabyte.length);
  });
});

describe('processes', () => {
  const start = async (options = {}) => (await provider.instances.create()).startProcess('x', options);

  it('collects output and reports the exit once', async () => {
    program.exitCode = 2;
    program.output.mockImplementation(async function* () {
      yield { stream: 'stdout', text: 'a', skipped: 0 };
      yield { stream: 'stderr', text: 'b', skipped: 5 };
    });
    const onExit = vi.fn();
    const process = await start({ onExit });
    expect(await process.wait()).toMatchObject({ stdout: 'a', stderr: 'b', stderrBytes: 6, truncated: true, exitCode: 2, signal: null });
    expect(await process.status()).toMatchObject({ status: 'exited', exitCode: 2, stdout: 'a' });
    expect(onExit.mock.calls).toEqual([[{ exitCode: 2, signal: null }]]);
  });

  it('kills with the signals KookaBox has, and names the one that ended it', async () => {
    let end = () => {};
    program.wait.mockReturnValue(new Promise<void>((resolve) => (end = resolve)));
    const process = await start();
    await expect(process.kill('SIGHUP')).rejects.toThrow('SIGHUP');
    await expect(process.wait({ timeout: 5 })).rejects.toThrow('still running');
    await process.kill();
    expect(program.stop).toHaveBeenCalledWith('TERM');
    Object.assign(program, { exitCode: 143, endedBy: 'stop' });
    end();
    expect(await process.wait()).toMatchObject({ exitCode: 143, signal: 'SIGTERM' });
  });

  it('writes only to a process that was started with stdin', async () => {
    await expect((await start()).write('x')).rejects.toThrow('stdin: true');
    program.wait.mockReturnValue(new Promise<void>(() => {}));
    await (await start({ stdin: true })).write('x');
    expect(program.write).toHaveBeenCalledWith('x');
  });

  it('reports a lost connection through wait() and status()', async () => {
    program.output.mockImplementation(async function* () {
      throw new Error('connection lost');
    });
    const process = await start();
    await expect(process.wait()).rejects.toThrow('connection lost');
    await expect(process.status()).rejects.toThrow('connection lost');
  });
});

describe('URLs', () => {
  it('leaves access as it is unless asked, and changes it for the whole box', async () => {
    const instance = await provider.instances.create();
    expect(await instance.getUrl({ port: 3000 })).toBe('https://3000-abc.kookabox.app');
    expect(box.setPrivatePreviews).not.toHaveBeenCalled();
    expect(await instance.getUrl({ port: 3000, protocol: 'wss', public: false })).toBe('wss://3000-abc.kookabox.app?kookabox_key=k');
    expect(await instance.getUrl({ port: 3000 })).toContain('kookabox_key');
    expect(await instance.getUrl({ port: 3000, public: true })).toBe('https://3000-abc.kookabox.app');
  });

  it('replaces the token of a private box, and never makes a public one private unasked', async () => {
    const instance = await provider.instances.create();
    await expect(instance.getUrl({ port: 80, newToken: true })).rejects.toThrow('public: false');
    expect(box.setPrivatePreviews).not.toHaveBeenCalled();
    await instance.getUrl({ port: 80, public: false, newToken: true });
    expect(box.setPrivatePreviews).toHaveBeenCalledWith(true);
    expect(box.newPreviewKey).not.toHaveBeenCalled();
    await instance.getUrl({ port: 80, newToken: true });
    expect(box.newPreviewKey).toHaveBeenCalledTimes(1);
    await expect(instance.getUrl({ port: 80, public: true, newToken: true })).rejects.toThrow('no token');
  });
});

describe('files and snapshots', () => {
  it('starts relative paths at /workspace and quotes the rest', async () => {
    const { filesystem } = await provider.instances.create();
    await filesystem.writeFile('a.txt', 'x');
    expect(box.files.write).toHaveBeenCalledWith('/workspace/a.txt', 'x');
    await filesystem.remove('/tmp/$(id) "b"');
    expect(box.run).toHaveBeenLastCalledWith('rm -rf -- "/tmp/\\$(id) \\"b\\""', expect.anything());
  });

  it('lists names with spaces and line breaks', async () => {
    box.run.mockImplementation(async (_command, { onStdout }) => {
      onStdout('f 12 1700000000.5 a b\nc\0d 4096 1700000000.0 src\0');
      return { exitCode: 0, timedOut: false };
    });
    expect(await (await provider.instances.create()).filesystem.readdir('/x')).toMatchObject([{ name: 'a b\nc', type: 'file', size: 12 }, { name: 'src', type: 'directory' }]);
  });

  it('filters snapshots by box, and deletes one that is gone already', async () => {
    const data = { name: null, status: 'ready', image: 'base', isolation: 'gvisor', sizeMb: 1, createdAt: 1_700_000_000 };
    snapshots.list.mockResolvedValue([{ id: 's1', boxId: 'abc', ...data }, { id: 's2', boxId: 'other', ...data }]);
    expect((await provider.snapshot!.list({ instanceId: 'abc' })).map((snapshot) => snapshot.id)).toEqual(['s1']);
    snapshots.get.mockRejectedValueOnce(notFound());
    await provider.snapshot!.delete('gone');
  });
});
