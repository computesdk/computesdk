import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => {
  class CommandExitError extends Error {
    constructor(readonly result: { stdout: string; stderr: string; exitCode: number }) {
      super(`exit ${result.exitCode}`);
      this.name = 'CommandExitError';
    }
    get exitCode() { return this.result.exitCode; }
    get stdout() { return this.result.stdout; }
    get stderr() { return this.result.stderr; }
  }
  class TimeoutError extends Error {
    constructor(message: string, readonly code = 'command_timeout') {
      super(message);
      this.name = 'TimeoutError';
    }
  }
  class SandboxNotFoundError extends Error {
    status = 404;
    constructor(message: string) {
      super(message);
      this.name = 'SandboxNotFoundError';
    }
  }
  const fakeSandbox = (sandboxId = 'sbx-1') => ({
    sandboxId,
    commands: { run: vi.fn() },
    files: {
      read: vi.fn(),
      write: vi.fn(),
      makeDir: vi.fn(),
      list: vi.fn(),
      exists: vi.fn(),
      remove: vi.fn(),
    },
    ports: { previewUrl: vi.fn() },
    getInfo: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    setTimeout: vi.fn(),
  });
  const Template = Object.assign(
    vi.fn(() => ({ fromImage: vi.fn((image: string) => ({ image })) })),
    { exists: vi.fn(), getInfo: vi.fn(), buildInBackground: vi.fn() },
  );
  const Sandbox = {
    create: vi.fn(),
    connect: vi.fn(),
    connectQuiet: vi.fn(),
    list: vi.fn(),
    kill: vi.fn(),
    createSnapshot: vi.fn(),
    listSnapshots: vi.fn(),
    deleteSnapshot: vi.fn(),
  };
  return { CommandExitError, TimeoutError, SandboxNotFoundError, Sandbox, Template, fakeSandbox };
});

vi.mock('@blinkdotnew/blinkvm', () => ({
  Sandbox: sdk.Sandbox,
  Template: sdk.Template,
  CommandExitError: sdk.CommandExitError,
  TimeoutError: sdk.TimeoutError,
}));

import { blinkvm } from '../index';
import { blinkvmMetadata } from '../metadata';

const paginator = <T>(items: T[]) => {
  let hasNext = true;
  return {
    get hasNext() { return hasNext; },
    nextItems: async () => { hasNext = false; return items; },
  };
};

describe('blinkvm declarations', () => {
  it('declares lifetime, command limit and pause', () => {
    const provider = blinkvm({ apiKey: 'odr_test' });
    expect(provider.instances.lifetime).toMatchObject({ maxMs: 86_400_000, defaultMs: 300_000, extendable: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
    expect(blinkvmMetadata().sandbox.pause).toEqual({ memory: true });
  });

  it('maps standard sizes to BlinkVM sizes', () => {
    const provider = blinkvm({ apiKey: 'odr_test' });
    expect(provider.sizes.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { size: 'medium-x64' } });
    expect(provider.sizes.resolve('lg')).toMatchObject({ status: 'supported', nativeOptions: { size: 'large-x64' } });
    for (const sizeClass of ['xs', 'sm', 'xl', '2xl', '3xl'] as const) {
      expect(provider.sizes.resolve(sizeClass).status).toBe('unsupported');
    }
  });

  it('matches the metadata entry point', () => {
    const provider = blinkvm({ apiKey: 'odr_test' });
    const metadata = blinkvmMetadata();
    expect(metadata.name).toBe('blinkvm');
    expect(metadata.sizes.resolve('md')).toEqual(provider.sizes.resolve('md'));
    expect(metadata.sandbox.lifetime).toEqual(provider.instances.lifetime);
  });
});

describe('blinkvm wire mapping', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('BLINK_SANDBOX_API_KEY', '');
    vi.stubEnv('BLINKVM_API_KEY', '');
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates with the mapped options and the default lifetime', async () => {
    const sandbox = sdk.fakeSandbox('sbx-create');
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    const provider = blinkvm({ apiKey: 'odr_key', apiUrl: 'https://api.example.test' });

    const instance = await provider.instances.create({
      templateId: 'node-22',
      envs: { A: '1' },
      metadata: { team: 'x', count: 2 },
    });

    expect(instance.instanceId).toBe('sbx-create');
    expect(sdk.Sandbox.create).toHaveBeenCalledWith({
      apiKey: 'odr_key',
      apiUrl: 'https://api.example.test',
      template: 'node-22',
      timeoutMs: 300_000,
      envs: { A: '1' },
      metadata: { team: 'x', count: '2' },
    });
  });

  it('sends timeout, snapshotId and sizeClass natively', async () => {
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    const provider = blinkvm({ apiKey: 'odr_key' });

    await provider.instances.create({ snapshotId: 'snap-1', timeout: 3_600_000 });
    expect(sdk.Sandbox.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ snapshot: 'snap-1', timeoutMs: 3_600_000 }),
    );
    expect(sdk.Sandbox.create.mock.lastCall?.[0]).not.toHaveProperty('template');

    await provider.instances.create({ sizeClass: 'lg' });
    expect(sdk.Sandbox.create).toHaveBeenLastCalledWith(expect.objectContaining({ size: 'large-x64' }));
  });

  it('reads the key from the environment and refuses to run without one', async () => {
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    vi.stubEnv('BLINKVM_API_KEY', 'odr_env');
    await blinkvm({}).instances.create();
    expect(sdk.Sandbox.create).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: 'odr_env' }));

    vi.stubEnv('BLINKVM_API_KEY', '');
    await expect(blinkvm({}).instances.create()).rejects.toThrow(/Missing BlinkVM API key/);
  });

  it('rejects volumes, a template with a snapshot, and an image with either', async () => {
    const provider = blinkvm({ apiKey: 'odr_key' });
    await expect(provider.instances.create({ volumes: [{ volume: 'v', mountPath: '/data' }] })).rejects.toThrow(/volume/);
    await expect(provider.instances.create({ templateId: 't', snapshotId: 's' })).rejects.toThrow(/either templateId or snapshotId/);
    await expect(provider.instances.create({ image: 'ubuntu:24.04', templateId: 't' })).rejects.toThrow(/one of image/);
    expect(sdk.Sandbox.create).not.toHaveBeenCalled();
  });

  const D = `sha256:${'1'.repeat(64)}`;
  const registry = (digest: string | null) => vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://auth.docker.io/token')) return new Response(JSON.stringify({ token: 'anon' }));
    if (new Headers(init?.headers).get('authorization') !== 'Bearer anon')
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' },
      });
    return digest
      ? new Response(null, { status: 200, headers: { 'docker-content-digest': digest } })
      : new Response(null, { status: 429 });
  });

  it('materializes an image as a digest-pinned template once, then creates from it', async () => {
    vi.stubGlobal('fetch', registry(D));
    // The template appears once its build starts, building, then ready.
    let state: 'none' | 'building' | 'ready' = 'none';
    sdk.Template.exists.mockImplementation(async () => state !== 'none');
    sdk.Template.getInfo.mockImplementation(async () => {
      const now = state;
      if (state === 'building') state = 'ready';
      return { name: 'x', status: now };
    });
    sdk.Template.buildInBackground.mockImplementation(async () => { state = 'building'; return {}; });
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    const provider = blinkvm({ apiKey: 'odr_key' });

    await Promise.all([
      provider.instances.create({ image: 'ubuntu:24.04' }),
      provider.instances.create({ image: 'docker.io/library/ubuntu:24.04' }),
    ]);
    await provider.instances.create({ image: 'ubuntu:24.04' });

    expect(sdk.Template.buildInBackground).toHaveBeenCalledTimes(1);
    const [tpl, name, opts] = sdk.Template.buildInBackground.mock.calls[0] as [{ image: string }, string, Record<string, unknown>];
    expect(tpl.image).toBe(`docker.io/library/ubuntu@${D}`);
    expect(name).toMatch(/^img-[0-9a-f]{24}$/);
    expect(opts).toMatchObject({ apiKey: 'odr_key', arch: 'x64', diskFreeMiB: 20_480 });
    expect(sdk.Sandbox.create).toHaveBeenCalledTimes(3);
    for (const call of sdk.Sandbox.create.mock.calls) {
      expect(call[0]).toMatchObject({ template: name });
      expect(call[0]).not.toHaveProperty('image');
    }
    vi.unstubAllGlobals();
  });

  it('builds an arm64 size its own template, named apart, and a pinned image needs no registry', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    let state: 'none' | 'ready' = 'none';
    sdk.Template.exists.mockImplementation(async () => state !== 'none');
    sdk.Template.getInfo.mockResolvedValue({ name: 'x', status: 'ready' });
    sdk.Template.buildInBackground.mockImplementation(async () => { state = 'ready'; return {}; });
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    const provider = blinkvm({ apiKey: 'odr_key3' });
    await provider.instances.create({ image: `ubuntu@${D}`, size: 'medium' } as never);
    expect(fetchMock).not.toHaveBeenCalled();
    const [tpl, name, opts] = sdk.Template.buildInBackground.mock.calls[0] as [{ image: string }, string, Record<string, unknown>];
    expect(tpl.image).toBe(`docker.io/library/ubuntu@${D}`);
    expect(opts).toMatchObject({ arch: 'arm64' });
    state = 'none';
    await provider.instances.create({ image: `ubuntu@${D}` });
    expect(sdk.Template.buildInBackground.mock.calls[1]?.[1]).not.toBe(name);
    vi.unstubAllGlobals();
  });

  /** A template that appears building once its build starts and stays so until `ready()`. */
  const buildingTemplate = () => {
    let state: 'none' | 'building' | 'ready' = 'none';
    sdk.Template.exists.mockImplementation(async () => state !== 'none');
    sdk.Template.getInfo.mockImplementation(async () => ({ name: 'x', status: state }));
    sdk.Template.buildInBackground.mockImplementation(async () => { state = 'building'; return {}; });
    sdk.Sandbox.create.mockResolvedValue(sdk.fakeSandbox());
    return { ready: () => { state = 'ready'; } };
  };

  it('lets a cancelled create leave a shared build at once while another create still gets the template', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const template = buildingTemplate();
      // The first lookup of the template hangs until released, so the first create is cancelled before any build.
      let release: () => void = () => {};
      sdk.Template.exists.mockImplementationOnce(() => new Promise<boolean>(res => { release = () => res(false); }));
      const provider = blinkvm({ apiKey: 'odr_key4' });
      const a = new AbortController();
      const first = provider.instances.create({ image: `ubuntu@${D}`, signal: a.signal });
      const second = provider.instances.create({ image: `ubuntu@${D}` });
      await vi.waitFor(() => expect(sdk.Template.exists).toHaveBeenCalledTimes(1));

      // The cancelled create rejects at once, with no poll or build; the other create keeps the shared wait.
      a.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect(sdk.Template.buildInBackground).not.toHaveBeenCalled();

      release();
      await vi.waitFor(() => expect(sdk.Template.buildInBackground).toHaveBeenCalledTimes(1));
      template.ready();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(second).resolves.toMatchObject({ instanceId: 'sbx-1' });
      expect(sdk.Template.buildInBackground).toHaveBeenCalledTimes(1);
      expect(sdk.Sandbox.create).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling a build once every create waiting on it is cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const template = buildingTemplate();
      const provider = blinkvm({ apiKey: 'odr_key5' });
      const a = new AbortController();
      const b = new AbortController();
      const first = provider.instances.create({ image: `ubuntu@${D}`, signal: a.signal });
      const second = provider.instances.create({ image: `ubuntu@${D}`, signal: b.signal });
      await vi.waitFor(() => expect(sdk.Template.buildInBackground).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);

      a.abort();
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      // One create still waits: polling goes on.
      const before = sdk.Template.getInfo.mock.calls.length;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sdk.Template.getInfo.mock.calls.length).toBeGreaterThan(before);

      b.abort();
      await expect(second).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      const polls = sdk.Template.exists.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sdk.Template.exists.mock.calls.length).toBe(polls);
      expect(vi.getTimerCount()).toBe(0);

      // A later create starts a fresh wait and follows the build already running, building nothing new.
      template.ready();
      await expect(provider.instances.create({ image: `ubuntu@${D}` })).resolves.toMatchObject({ instanceId: 'sbx-1' });
      expect(sdk.Template.buildInBackground).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds nothing without a digest, for a template whose build failed, or for options it refuses', async () => {
    const provider = blinkvm({ apiKey: 'odr_key2' });
    // The registry cannot say: a retryable error, and no template named by the tag.
    vi.stubGlobal('fetch', registry(null));
    await expect(provider.instances.create({ image: 'ubuntu:24.04' })).rejects.toMatchObject({
      code: 'image_digest_unavailable',
      retryable: true,
    });
    // A registry that is not a known public one is never asked: its image is passed pinned instead.
    const other = registry(D);
    vi.stubGlobal('fetch', other);
    await expect(provider.instances.create({ image: 'registry.example.com/acme/app:v1' })).rejects.toMatchObject({
      code: 'image_digest_unavailable',
      retryable: false,
    });
    expect(other).not.toHaveBeenCalled();
    // An empty image is refused, never the default template.
    await expect(provider.instances.create({ image: '' })).rejects.toThrow(/registry reference/);
    // A refused volume is refused before any registry call or build.
    const fetchMock = registry(D);
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      provider.instances.create({ image: 'ubuntu:24.04', volumes: [{ volume: 'v', mountPath: '/data' }] }),
    ).rejects.toThrow(/volume/);
    expect(fetchMock).not.toHaveBeenCalled();
    // A template whose build failed is reported, never built again.
    sdk.Template.exists.mockResolvedValue(true);
    sdk.Template.getInfo.mockResolvedValue({ name: 'x', status: 'failed', error: 'no such platform' });
    await expect(provider.instances.create({ image: 'ubuntu:24.04' })).rejects.toThrow(/no such platform/);
    await expect(provider.instances.create({ image: 'ubuntu:24.04' })).rejects.toThrow(/no such platform/);
    // An unreadable reference never reaches a registry.
    await expect(provider.instances.create({ image: 'ubuntu:' })).rejects.toThrow(/cannot read/);
    expect(sdk.Template.buildInBackground).not.toHaveBeenCalled();
    expect(sdk.Sandbox.create).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('returns a nonzero exit as a result and sends no command deadline by default', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockRejectedValueOnce(new sdk.CommandExitError({ stdout: 'out', stderr: 'err', exitCode: 3 }));
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    const result = await instance.runCommand('false', { cwd: '/srv', env: { X: 'y' } });

    expect(result).toMatchObject({ stdout: 'out', stderr: 'err', exitCode: 3 });
    expect(sandbox.commands.run).toHaveBeenCalledWith('false', { cwd: '/srv', envs: { X: 'y' }, timeoutMs: 0 });
  });

  it('runs commands and file operations as the configured user', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const instance = await blinkvm({ apiKey: 'odr_key', user: 'root' }).instances.create();

    await instance.runCommand('id -u', { cwd: '/srv' });
    await instance.filesystem.writeFile('/etc/x', 'y');

    expect(sandbox.commands.run).toHaveBeenCalledWith('id -u', { cwd: '/srv', user: 'root', timeoutMs: 0 });
    expect(sandbox.files.write).toHaveBeenCalledWith('/etc/x', 'y', { user: 'root' });
  });

  it('reports a command stopped by its timeout as exit 124', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockRejectedValueOnce(new sdk.TimeoutError('deadline'));
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    const result = await instance.runCommand('sleep 10', { timeout: 1000 });

    expect(result.exitCode).toBe(124);
    expect(sandbox.commands.run).toHaveBeenCalledWith('cd ~ 2>/dev/null; sleep 10', { timeoutMs: 1000 });
  });

  it('lets a request timeout propagate instead of reporting exit 124', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockRejectedValueOnce(new sdk.TimeoutError('gateway timeout', 'request_timeout'));
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    await expect(instance.runCommand('sleep 10', { timeout: 60_000 })).rejects.toThrow(/gateway timeout/);
  });

  it('streams output through the SDK callbacks', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.commands.run.mockImplementation(async (_cmd: string, opts: { onStdout?: (d: string) => void }) => {
      opts.onStdout?.('tick\n');
      return { stdout: 'tick\n', stderr: '', exitCode: 0 };
    });
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();
    const chunks: string[] = [];

    await instance.runCommand('echo tick', { onStdout: chunk => chunks.push(chunk) });

    expect(chunks).toEqual(['tick\n']);
  });

  it('returns private preview URLs and refuses public ones', async () => {
    const sandbox = sdk.fakeSandbox();
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    sandbox.ports.previewUrl.mockResolvedValue('https://3000-sbx-1.blinkvm.dev/?token=t');
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    await expect(instance.getUrl({ port: 3000, protocol: 'wss' })).resolves.toBe('wss://3000-sbx-1.blinkvm.dev/?token=t');
    await expect(instance.getUrl({ port: 3000, public: true })).rejects.toThrow(/private/);
  });

  it('returns null for an unknown sandbox and destroys by id', async () => {
    sdk.Sandbox.connect.mockRejectedValueOnce(new sdk.SandboxNotFoundError('gone'));
    const provider = blinkvm({ apiKey: 'odr_key' });

    await expect(provider.instances.getById('missing')).resolves.toBeNull();
    await provider.instances.destroy('sbx-9');
    expect(sdk.Sandbox.kill).toHaveBeenCalledWith('sbx-9', { apiKey: 'odr_key' });
  });

  it('lists sandboxes without resuming them', async () => {
    sdk.Sandbox.list.mockReturnValue(paginator([{ sandboxId: 'a' }, { sandboxId: 'b' }]));
    sdk.Sandbox.connectQuiet.mockImplementation(async (id: string) => sdk.fakeSandbox(id));

    const listed = await blinkvm({ apiKey: 'odr_key' }).instances.list();

    expect(listed.map(instance => instance.instanceId)).toEqual(['a', 'b']);
    expect(sdk.Sandbox.connect).not.toHaveBeenCalled();
  });

  it('extends the lifetime by moving the current deadline later, never earlier', async () => {
    const sandbox = sdk.fakeSandbox();
    // A sandbox whose deadline setTimeout(n) moves to n ms from now, as POST /v1/sandboxes/{id}/timeout does.
    let endAt = new Date(Date.now() + 20 * 60_000);
    sandbox.getInfo.mockImplementation(async () => ({
      sandboxId: 'sbx-1', templateId: 't', state: 'running', metadata: {}, startedAt: new Date(), endAt,
    }));
    sandbox.setTimeout.mockImplementation(async (n: number) => { endAt = new Date(Date.now() + n); });
    sdk.Sandbox.create.mockResolvedValue(sandbox);
    const instance = await blinkvm({ apiKey: 'odr_key' }).instances.create();

    // The conformance suite's check: getExpiresAt moves by ms (within a minute of vendor rounding).
    const ms = 5 * 60_000;
    const before = await instance.getExpiresAt!();
    await instance.extendLifetime!(ms);
    const after = await instance.getExpiresAt!();
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(Math.abs(after!.getTime() - (before!.getTime() + ms))).toBeLessThanOrEqual(60_000);
    // 20 min left, extended by 5: about 25 min left, never cut to 5.
    expect(after!.getTime()).toBeGreaterThan(before!.getTime());
    expect(after!.getTime() - Date.now()).toBeGreaterThan(24 * 60_000);
  });

  it('looks up at most 8 listed sandboxes at once', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `s${i}`);
    sdk.Sandbox.list.mockReturnValue(paginator(ids.map(sandboxId => ({ sandboxId }))));
    let inFlight = 0;
    let peak = 0;
    sdk.Sandbox.connectQuiet.mockImplementation(async (id: string) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise(res => setTimeout(res, 1));
      inFlight -= 1;
      return sdk.fakeSandbox(id);
    });

    const listed = await blinkvm({ apiKey: 'odr_key' }).instances.list();

    expect(listed.map(instance => instance.instanceId)).toEqual(ids);
    expect(peak).toBe(8);
  });

  it('skips sandboxes whose lookup fails, and fails only when every lookup does', async () => {
    const serverError = Object.assign(new Error('internal'), { status: 500 });
    sdk.Sandbox.list.mockReturnValue(paginator([{ sandboxId: 'a' }, { sandboxId: 'gone' }, { sandboxId: 'flaky' }]));
    sdk.Sandbox.connectQuiet.mockImplementation(async (id: string) => {
      if (id === 'gone') throw new sdk.SandboxNotFoundError('gone');
      if (id === 'flaky') throw serverError;
      return sdk.fakeSandbox(id);
    });
    const provider = blinkvm({ apiKey: 'odr_key' });

    expect((await provider.instances.list()).map(instance => instance.instanceId)).toEqual(['a']);

    sdk.Sandbox.list.mockReturnValue(paginator([{ sandboxId: 'flaky' }]));
    await expect(provider.instances.list()).rejects.toBe(serverError);
  });

  it('maps snapshots', async () => {
    const createdAt = new Date('2026-01-01T00:00:00Z');
    sdk.Sandbox.createSnapshot.mockResolvedValue({ snapshotId: 'snap-a', names: ['snap-a'], sandboxId: 'sbx-1', createdAt });
    sdk.Sandbox.listSnapshots.mockReturnValue(paginator([
      { snapshotId: 'snap-a', names: ['snap-a'], sandboxId: 'sbx-1', createdAt },
      { snapshotId: 'snap-b', names: ['snap-b'], sandboxId: 'sbx-1', createdAt },
    ]));
    const provider = blinkvm({ apiKey: 'odr_key' });

    await expect(provider.snapshot!.create('sbx-1', { name: 'snap-a' })).resolves.toMatchObject({
      id: 'snap-a', provider: 'blinkvm', createdAt,
    });
    expect(sdk.Sandbox.createSnapshot).toHaveBeenCalledWith('sbx-1', { apiKey: 'odr_key', name: 'snap-a' });
    await expect(provider.snapshot!.list()).resolves.toHaveLength(2);
    await provider.snapshot!.delete('snap-a');
    expect(sdk.Sandbox.deleteSnapshot).toHaveBeenCalledWith('snap-a', { apiKey: 'odr_key' });
  });
});
