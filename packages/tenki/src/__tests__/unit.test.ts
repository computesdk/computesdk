/**
 * Mock-based unit tests for the Luxor provider (package/provider id remain Tenki). These run without credentials
 * and exercise option mapping, shell wrapping, status mapping, the native
 * filesystem path, and not-found handling. Integration coverage lives in
 * index.test.ts via the standard provider test suite.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

const enc = new TextEncoder();

class SessionNotFoundError extends Error {}

let lastCreateOptions: any = null;
let lastClientOptions: any = null;
let lastExec: { command: string; args?: string[]; env?: Record<string, string>; options?: any } | null = null;
let fsCalls: Array<{ method: string; path: string; options: any }> = [];
let execOutputChunks: Array<{ data: Uint8Array; isStderr: boolean }> | null = null;

class FakeSession {
  id = 'sbx_123';
  name = 'test-sandbox';
  state = 'RUNNING';
  cpuCores = 2;
  memoryMb = 4096;
  diskSizeGb = 10;
  workspaceId = 'ws_1';
  tags: string[] = [];
  timeoutAt = new Date(Date.now() + 3_600_000);
  closed = false;
  private files = new Map<string, Uint8Array>();
  private dirs = new Set<string>(['/work']);

  async exec(command: string, options?: any) {
    lastExec = { command, args: options?.args, env: options?.env, options };
    const line: string = options?.args?.[1] ?? '';
    // Emulate `test -e "<path>"` against the fake filesystem.
    const testMatch = line.match(/^test -e "(.+)"$/);
    if (testMatch) {
      const path = testMatch[1];
      const exitCode = this.files.has(path) || this.dirs.has(path) ? 0 : 1;
      return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode, durationMs: 1 };
    }
    if (execOutputChunks) {
      const chunks = execOutputChunks;
      const total = chunks.reduce((n, c) => n + c.data.length, 0);
      const stdout = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        options?.onOutput?.({ data: chunk.data, isStderr: chunk.isStderr, isFinal: false });
        if (!chunk.isStderr) {
          stdout.set(chunk.data, offset);
          offset += chunk.data.length;
        }
      }
      return { stdout: stdout.slice(0, offset), stderr: new Uint8Array(), exitCode: 0, durationMs: 12 };
    }
    const stdout = enc.encode('hello\n');
    options?.onOutput?.({ data: stdout, isStderr: false, isFinal: true });
    return { stdout, stderr: new Uint8Array(), exitCode: 0, durationMs: 12 };
  }

  async exposePort(port: number) {
    return { port, previewUrl: `https://sbx-123-${port}.sb.tenki.sh` };
  }

  async writeFile(path: string, data: Uint8Array | string, options?: any) {
    fsCalls.push({ method: 'writeFile', path, options });
    if (path.startsWith('/tmp/') && !options?.user) throw new Error(`[permission_denied] guest_error: path outside workdir: ${path} (workdir: /home/tenki)`);
    this.files.set(path, typeof data === 'string' ? enc.encode(data) : data);
  }
  async readFile(path: string, options?: any): Promise<Uint8Array> {
    fsCalls.push({ method: 'readFile', path, options });
    const v = this.files.get(path);
    if (!v) throw new Error('not found');
    return v;
  }
  async mkdir(path: string, options?: any) {
    fsCalls.push({ method: 'mkdir', path, options });
    this.dirs.add(path);
  }
  async remove(path: string, options?: any) {
    fsCalls.push({ method: 'remove', path, options });
    this.files.delete(path);
    this.dirs.delete(path);
  }
  async stat(path: string) {
    if (!this.files.has(path) && !this.dirs.has(path)) throw new Error('not found');
    return {
      path,
      size: BigInt(this.files.get(path)?.length ?? 0),
      mode: 0o644,
      isDir: this.dirs.has(path),
      modifiedUnixNs: 1_700_000_000_000_000_000n,
    };
  }
  async list(path: string, options?: any) {
    fsCalls.push({ method: 'list', path, options });
    return [
      { path: '/work/a.txt', size: 5n, mode: 0o644, isDir: false, modifiedUnixNs: 1_700_000_000_000_000_000n },
      { path: '/work/sub', size: 0n, mode: 0o755, isDir: true, modifiedUnixNs: 1_700_000_000_000_000_000n },
    ];
  }
  async close() {
    this.closed = true;
  }
  async pause() {
    this.state = 'PAUSING';
  }
  async waitPaused() {
    this.state = 'PAUSED';
  }
  async resume() {
    this.state = 'RESUMING';
  }
  async waitResumed() {
    this.state = 'RUNNING';
  }
  sticky = false;
  extends: number[] = [];
  refreshes = 0;
  async refresh() {
    this.refreshes++;
  }
  async extend(additionalMs: number) {
    this.extends.push(additionalMs);
    this.timeoutAt = new Date(this.timeoutAt.getTime() + Math.min(additionalMs, 86_400_000));
  }
}

let shouldNotFind = false;
const sharedSession = new FakeSession();
const workspaceTemplate = { id: 'tpl_1', name: 'ubuntu', createdAt: new Date(0) };

class FakeLuxorSandbox {
  constructor(public options: any) {
    lastClientOptions = options;
  }
  async createAndWait(opts: any) {
    lastCreateOptions = opts;
    return sharedSession;
  }
  async get(id: string) {
    if (shouldNotFind) throw new SessionNotFoundError('nope');
    if (id === 'malformed') {
      // The live API rejects non-UUID ids with a validation error before lookup.
      throw new Error('[invalid_argument] validation error:\n - session_id: value must be a valid UUID [string.uuid]');
    }
    return sharedSession;
  }
  async list() {
    return [sharedSession];
  }
  async createSnapshotAndWait(sessionId: string, opts: any) {
    lastSnapshotCall = { sessionId, opts };
    return { id: 'snap_1', sessionId, state: 'READY', createdAt: new Date(0) };
  }
  async listSessionSnapshots(sessionId: string) {
    return [{ id: `snap_of_${sessionId}`, createdAt: new Date(0) }];
  }
  async listSnapshots() {
    return [{ id: 'snap_a', createdAt: new Date(0) }, { id: 'snap_b', createdAt: new Date(0) }];
  }
  async deleteSnapshot(snapshotId: string) {
    lastSnapshotCall = { deleted: snapshotId };
    return { id: snapshotId };
  }
  async createTemplate(_options: unknown) {
    return workspaceTemplate;
  }
  async listTemplates(_options?: unknown) {
    return [workspaceTemplate];
  }
  async updateTemplate(_template: unknown, _options: unknown) {
    return workspaceTemplate;
  }
  async getTemplate(_id: string): Promise<unknown> {
    return { ...workspaceTemplate, latestBuild: { image: { ref: 'workspace/ubuntu' } } };
  }
  async buildTemplate(_template: unknown) {
    return { id: 'build_1', state: 'PENDING' };
  }
  async cancelTemplateBuild(_id: string) {}
  async waitForTemplateBuild(_build: unknown) {
    return {
      id: 'build_1',
      state: 'READY',
      image: { ref: 'workspace/ubuntu' } as { ref: string } | undefined,
      provenance: { containerImageDigest: 'sha256:source' },
    };
  }
  async deleteTemplate(_id: string) {
    return workspaceTemplate;
  }
  close() {}
}

let lastSnapshotCall: any = null;

vi.mock('@luxorai/sandbox', async (importOriginal) => ({
  TemplateSpec: (await importOriginal<typeof import('@luxorai/sandbox')>()).TemplateSpec,
  LuxorSandbox: FakeLuxorSandbox,
  TenkiSandbox: FakeLuxorSandbox,
  Session: FakeSession,
  SessionNotFoundError,
  stdoutText: (r: any) => new TextDecoder().decode(r.stdout).trim(),
  stderrText: (r: any) => new TextDecoder().decode(r.stderr).trim(),
}));

// Import lazily so the hoisted vi.mock factory's classes are initialized first.
let luxor: typeof import('../index').luxor;
let tenki: typeof import('../index').tenki;

describe('luxor provider (mocked SDK)', () => {
  beforeAll(async () => {
    ({ luxor, tenki } = await import('../index'));
  });

  beforeEach(() => {
    lastCreateOptions = null;
    lastClientOptions = null;
    lastExec = null;
    fsCalls = [];
    execOutputChunks = null;
    shouldNotFind = false;
    sharedSession.closed = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('builds an OCI template in the configured workspace and boots the resulting ref', async () => {
    const create = vi.spyOn(FakeLuxorSandbox.prototype, 'createTemplate');
    const build = vi.spyOn(FakeLuxorSandbox.prototype, 'buildTemplate');
    const close = vi.spyOn(FakeLuxorSandbox.prototype, 'close');
    const provider = luxor({ apiKey: 'oci-test', workspaceId: 'ws_1' });

    const template = await provider.template.create({ name: 'ubuntu', image: 'ubuntu:24.04' });

    expect(create).toHaveBeenCalledWith({ name: 'ubuntu', workspaceId: 'ws_1', spec: expect.anything() });
    expect(build).toHaveBeenCalledWith(workspaceTemplate);
    expect(template).toMatchObject({ id: 'tpl_1', imageRef: 'workspace/ubuntu', containerImageDigest: 'sha256:source' });
    expect(close).toHaveBeenCalledOnce();
    await provider.instances.create({ templateId: template.imageRef });
    expect(lastCreateOptions.image).toBe('workspace/ubuntu');
  });

  it('deletes a new template when the build rejects so the caller can retry', async () => {
    const buildError = new Error('OCI image pull failed');
    vi.spyOn(FakeLuxorSandbox.prototype, 'buildTemplate').mockRejectedValueOnce(buildError);
    const remove = vi.spyOn(FakeLuxorSandbox.prototype, 'deleteTemplate');
    const close = vi.spyOn(FakeLuxorSandbox.prototype, 'close');
    const provider = luxor({ apiKey: 'oci-test' });
    const options = { name: 'ubuntu', image: 'ubuntu:24.04' };

    await expect(provider.template.create(options)).rejects.toBe(buildError);
    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(workspaceTemplate.id);
    expect(close).toHaveBeenCalledOnce();
    await expect(provider.template.create(options)).resolves.toMatchObject({ imageRef: 'workspace/ubuntu' });
  });

  it('cancels a build it stopped following before deleting its template', async () => {
    const waitError = new Error('connection reset');
    vi.spyOn(FakeLuxorSandbox.prototype, 'waitForTemplateBuild').mockRejectedValueOnce(waitError);
    const cancel = vi.spyOn(FakeLuxorSandbox.prototype, 'cancelTemplateBuild');
    const remove = vi.spyOn(FakeLuxorSandbox.prototype, 'deleteTemplate');
    const provider = luxor({ apiKey: 'oci-test' });

    await expect(provider.template.create({ name: 'ubuntu', image: 'ubuntu:24.04' })).rejects.toBe(waitError);
    expect(cancel).toHaveBeenCalledWith('build_1');
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
  });

  it('still deletes the new template when its build had already finished', async () => {
    const waitError = new Error('connection reset');
    vi.spyOn(FakeLuxorSandbox.prototype, 'waitForTemplateBuild').mockRejectedValueOnce(waitError);
    vi.spyOn(FakeLuxorSandbox.prototype, 'cancelTemplateBuild').mockRejectedValueOnce(new Error('template build already completed'));
    const remove = vi.spyOn(FakeLuxorSandbox.prototype, 'deleteTemplate');
    const provider = luxor({ apiKey: 'oci-test' });

    await expect(provider.template.create({ name: 'ubuntu', image: 'ubuntu:24.04' })).rejects.toBe(waitError);
    expect(remove).toHaveBeenCalledWith(workspaceTemplate.id);
  });

  it('boots a template by id, and by name while a rebuild has no image yet', async () => {
    const id = '01a29f97-71b9-7350-a4f0-e6964e5f23e5';
    const get = vi.spyOn(FakeLuxorSandbox.prototype, 'getTemplate');
    const provider = luxor({ apiKey: 'oci-test' });

    await provider.instances.create({ templateId: id });
    expect(get).toHaveBeenCalledWith(id);
    expect(lastCreateOptions.image).toBe('workspace/ubuntu');

    get.mockResolvedValueOnce({ ...workspaceTemplate, latestBuild: { image: undefined } });
    await provider.instances.create({ templateId: id });
    expect(lastCreateOptions.image).toBe('ubuntu');

    get.mockClear();
    await provider.instances.create({ templateId: 'workspace/ubuntu' });
    expect(get).not.toHaveBeenCalled();
  });

  it('reports both failures if the new template cannot be cleaned up', async () => {
    const buildError = new Error('OCI image pull failed');
    const cleanupError = new Error('Template deletion failed');
    vi.spyOn(FakeLuxorSandbox.prototype, 'buildTemplate').mockRejectedValueOnce(buildError);
    vi.spyOn(FakeLuxorSandbox.prototype, 'deleteTemplate').mockRejectedValueOnce(cleanupError);
    const close = vi.spyOn(FakeLuxorSandbox.prototype, 'close');
    const provider = luxor({ apiKey: 'oci-test' });

    await expect(provider.template.create({ name: 'ubuntu', image: 'ubuntu:24.04' })).rejects.toMatchObject({
      message: 'Failed to build and clean up Luxor template tpl_1',
      cause: buildError,
      cleanupError,
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps an existing template when its replacement build produces no image', async () => {
    const list = vi.spyOn(FakeLuxorSandbox.prototype, 'listTemplates');
    const update = vi.spyOn(FakeLuxorSandbox.prototype, 'updateTemplate');
    const create = vi.spyOn(FakeLuxorSandbox.prototype, 'createTemplate');
    const remove = vi.spyOn(FakeLuxorSandbox.prototype, 'deleteTemplate');
    const close = vi.spyOn(FakeLuxorSandbox.prototype, 'close');
    const cancel = vi.spyOn(FakeLuxorSandbox.prototype, 'cancelTemplateBuild');
    vi.spyOn(FakeLuxorSandbox.prototype, 'waitForTemplateBuild').mockResolvedValueOnce({
      id: 'build_1', state: 'READY', image: undefined, provenance: { containerImageDigest: 'sha256:source' },
    });
    const provider = luxor({ apiKey: 'oci-test', workspaceId: 'ws_1' });
    await expect(provider.template.create({ name: 'ubuntu', image: 'ubuntu:24.04', replaceExisting: true }))
      .rejects.toThrow('build_1 did not produce a bootable image');
    expect(list).toHaveBeenCalledWith({ workspaceId: 'ws_1' });
    expect(update).toHaveBeenCalledWith(workspaceTemplate, { spec: expect.anything() });
    expect(create).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('snapshot.create waits for READY and returns the snapshot id', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const snap: any = await provider.snapshot!.create('sbx_123', { name: 'pre' });
    expect(snap.id).toBe('snap_1');
    expect(lastSnapshotCall).toEqual({ sessionId: 'sbx_123', opts: { name: 'pre' } });
  });

  it('snapshot.list scopes by instance, and delete forwards the id', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    expect((await provider.snapshot!.list({ instanceId: 'sbx_9' })).map((s: any) => s.id)).toEqual(['snap_of_sbx_9']);
    expect((await provider.snapshot!.list({ limit: 1 })).map((s: any) => s.id)).toEqual(['snap_a']);
    await provider.snapshot!.delete('snap_1');
    expect(lastSnapshotCall).toEqual({ deleted: 'snap_1' });
  });

  it('pauses and resumes through the native session, waiting for each state', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    expect(provider.sandbox.pause).toEqual({ memory: true });
    expect(provider.snapshot!.capabilities).toMatchObject({ scope: 'rootfs', memory: true, destroysSource: false });
    const sandbox = await provider.sandbox.create();
    await sandbox.pause!();
    expect(sharedSession.state).toBe('PAUSED');
    await sandbox.resume!();
    expect(sharedSession.state).toBe('RUNNING');
  });

  it('sets up the full requested lifetime before returning a 72-hour sandbox', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const session = new FakeSession();
    session.timeoutAt = new Date(now + 24 * 3_600_000);
    const create = vi.spyOn(FakeLuxorSandbox.prototype, 'createAndWait').mockImplementationOnce(async (options) => {
      expect(options.maxDurationMs).toBe(24 * 3_600_000);
      return session;
    });
    try {
      await tenki({ apiKey: 'tk_test' }).sandbox.create({ minLifetimeMs: 72 * 3_600_000 });
      expect(session.extends).toEqual([24 * 3_600_000, 24 * 3_600_000]);
      expect(session.timeoutAt.getTime()).toBe(now + 72 * 3_600_000);
    } finally {
      clock.mockRestore();
      create.mockRestore();
    }
  });

  it('declares its lifetime and moves the refreshed deadline ms later', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, defaultMs: 1_800_000, extendable: true });
    const sandbox = await provider.sandbox.create();
    sharedSession.extends = [];
    sharedSession.refreshes = 0;
    sharedSession.timeoutAt = new Date(Date.now() + 3_600_000);
    await sandbox.extendLifetime!(600_000);
    expect(sharedSession.refreshes).toBe(1);
    expect(sharedSession.extends).toEqual([600_000]);
    // A deadline further out than ms still gets all of ms added: never shortened.
    await sandbox.extendLifetime!(60_000);
    expect(sharedSession.extends).toEqual([600_000, 60_000]);
    // Over 24h is split into calls of at most 24h each (one call is truncated at 24h).
    await sandbox.extendLifetime!(50 * 3_600_000 + 0.5);
    expect(sharedSession.extends).toEqual([600_000, 60_000, 86_400_000, 86_400_000, 2 * 3_600_000 + 1]);
  });

  it('reports timeoutAt as getExpiresAt, and extend adds ms to it', async () => {
    const sandbox = await tenki({ apiKey: 'tk_test' }).sandbox.create();
    sharedSession.extends = [];
    sharedSession.timeoutAt = new Date(Date.now() + 3_600_000);
    const expires = await sandbox.getExpiresAt!();
    expect(expires).toEqual(sharedSession.timeoutAt);
    await sandbox.extendLifetime!(60_000);
    expect(expires!.getTime() + sharedSession.extends.reduce((a, b) => a + b, 0)).toBe(expires!.getTime() + 60_000);
  });

  it('reports null for a sticky session', async () => {
    const sandbox = await tenki({ apiKey: 'tk_test' }).sandbox.create();
    sharedSession.sticky = true;
    try {
      expect(await sandbox.getExpiresAt!()).toBeNull();
    } finally {
      sharedSession.sticky = false;
    }
  });

  it('leaves a sticky session, which has no deadline, as it is', async () => {
    const sandbox = await tenki({ apiKey: 'tk_test' }).sandbox.create();
    sharedSession.extends = [];
    sharedSession.sticky = true;
    try {
      await sandbox.extendLifetime!(100 * 3_600_000);
      expect(sharedSession.extends).toEqual([]);
    } finally {
      sharedSession.sticky = false;
    }
  });

  it('restores from a snapshot via create({ snapshotId })', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    await provider.sandbox.create({ snapshotId: 'snap_1' });
    expect(lastCreateOptions).toMatchObject({ snapshotId: 'snap_1' });
  });

  it('writeFile outside the workdir falls back to the shell', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    const lines: string[] = [];
    const exec = vi.spyOn(sharedSession, 'exec').mockImplementation(async (_cmd: any, options: any) => {
      lines.push(options.args[1]);
      return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0, durationMs: 1 } as any;
    });
    await sandbox.filesystem.writeFile('/tmp/a b.txt', 'hi');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(lines[0]).toBe(`mkdir -p "$(dirname '/tmp/a b.txt')" && : > '/tmp/a b.txt'`);
    expect(lines[1]).toBe(`printf '%s' '${Buffer.from('hi').toString('base64')}' | base64 -d >> '/tmp/a b.txt'`);
  });

  it('without a user, exec and file calls do not pass one', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('id -u');
    expect(lastExec?.options).not.toHaveProperty('user');
    await sandbox.filesystem.writeFile('/work/u.txt', 'x');
    await sandbox.filesystem.readFile('/work/u.txt');
    await sandbox.filesystem.mkdir('/work/d');
    await sandbox.filesystem.readdir('/work');
    await sandbox.filesystem.remove('/work/u.txt');
    expect(fsCalls.map((c) => c.method)).toEqual(['writeFile', 'readFile', 'mkdir', 'list', 'remove']);
    for (const call of fsCalls) expect(call.options ?? {}).not.toHaveProperty('user');
  });

  it('an empty or blank user keeps the default user', async () => {
    for (const user of ['', '   ']) {
      const provider = tenki({ apiKey: 'tk_test', user });
      const sandbox = await provider.sandbox.create();
      await sandbox.runCommand('id -u');
      expect(lastExec?.options).not.toHaveProperty('user');
      await sandbox.filesystem.mkdir('/work/d');
      expect(fsCalls.at(-1)?.options ?? {}).not.toHaveProperty('user');
    }
  });

  it('runs commands as the configured user, in the foreground and background', async () => {
    const provider = tenki({ apiKey: 'tk_test', user: ' root ' });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('id -u', { env: { A: '1' } });
    expect(lastExec).toMatchObject({ command: 'sh', args: ['-lc', 'id -u'], env: { A: '1' } });
    expect(lastExec?.options.user).toBe('root');
    await sandbox.runCommand('sleep 1', { background: true });
    expect(lastExec?.options.user).toBe('root');
    expect(await sandbox.filesystem.exists('/work')).toBe(true);
    expect(lastExec?.options.user).toBe('root');
  });

  it('file calls act as the configured user and reach paths outside the workdir natively', async () => {
    const provider = tenki({ apiKey: 'tk_test', user: 'root' });
    const sandbox = await provider.sandbox.create();
    const exec = vi.spyOn(sharedSession, 'exec');
    await sandbox.filesystem.writeFile('/tmp/probe.sh', 'echo hi');
    expect(await sandbox.filesystem.readFile('/tmp/probe.sh')).toBe('echo hi');
    await sandbox.filesystem.mkdir('/tmp/d');
    await sandbox.filesystem.readdir('/tmp');
    await sandbox.filesystem.remove('/tmp/probe.sh');
    expect(exec).not.toHaveBeenCalled();
    expect(fsCalls.map((c) => [c.method, c.path, c.options])).toEqual([
      ['writeFile', '/tmp/probe.sh', { user: 'root' }],
      ['readFile', '/tmp/probe.sh', { user: 'root' }],
      ['mkdir', '/tmp/d', { user: 'root' }],
      ['list', '/tmp', { user: 'root', includeHidden: true }],
      ['remove', '/tmp/probe.sh', { user: 'root' }],
    ]);
  });

  it.each([
    ['GNU find', 'd\t4096\t1700000000.5\tsub\nf\t5\t1700000000.5\ta b.txt\n', 1_700_000_000_500],
    ['BusyBox stat', 'directory\t4096\t1700000000\t/opt/x/sub\nregular file\t5\t1700000000\t/opt/x/a b.txt\n', 1_700_000_000_000],
  ])('lists a directory outside the workdir with %s', async (_tool, output, modifiedMs) => {
    vi.spyOn(sharedSession, 'list').mockRejectedValueOnce(new Error('path outside workdir: /opt/x'));
    const sandbox = await tenki({ apiKey: 'tk_test' }).sandbox.create();
    execOutputChunks = [{ data: enc.encode(output), isStderr: false }];
    try {
      expect(await sandbox.filesystem.readdir('/opt/x')).toEqual([
        { name: 'sub', type: 'directory', size: 4096, modified: new Date(modifiedMs) },
        { name: 'a b.txt', type: 'file', size: 5, modified: new Date(modifiedMs) },
      ]);
    } finally {
      execOutputChunks = null;
    }
  });

  it('explains a command that could not start as the configured user', async () => {
    const provider = tenki({ apiKey: 'tk_test', user: 'nobody' });
    const sandbox = await provider.sandbox.create();
    vi.spyOn(sharedSession, 'exec').mockResolvedValue(
      { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: -1, durationMs: 3, status: 'FAILED' } as any,
    );
    const fg = await sandbox.runCommand('id -u');
    expect(fg.exitCode).toBe(-1);
    expect(fg.stderr).toContain('could not start the command as user "nobody"');
    const bg = await sandbox.runCommand('server', { background: true });
    expect(bg.exitCode).toBe(-1);
    expect(bg.stderr).toContain('could not start the command as user "nobody"');
  });

  it('starts exec in cwd as the configured user, and only then', async () => {
    const userSandbox = await tenki({ apiKey: 'tk_test', user: 'nobody' }).sandbox.create();
    await userSandbox.runCommand('ls', { cwd: '/srv' });
    expect(lastExec?.options).toMatchObject({ user: 'nobody', cwd: '/srv' });
    expect(lastExec?.args).toEqual(['-lc', `cd '/srv' && ls`]);
    await userSandbox.runCommand('ls', { cwd: '/srv', background: true });
    expect(lastExec?.options).toMatchObject({ user: 'nobody', cwd: '/srv' });
    await userSandbox.runCommand('ls');
    expect(lastExec?.options).not.toHaveProperty('cwd');

    const defaultSandbox = await tenki({ apiKey: 'tk_test' }).sandbox.create();
    await defaultSandbox.runCommand('ls', { cwd: '/srv' });
    expect(lastExec?.options).not.toHaveProperty('cwd');
  });

  it('keeps stderr and the background result unchanged without a user', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    vi.spyOn(sharedSession, 'exec').mockResolvedValue(
      { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: -1, durationMs: 3, status: 'FAILED' } as any,
    );
    expect((await sandbox.runCommand('id -u')).stderr).toBe('');
    expect(await sandbox.runCommand('server', { background: true })).toEqual({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 });
  });

  it('rejects a non-string user with a clear error', async () => {
    const provider = tenki({ apiKey: 'tk_test', user: 0 as any });
    const sandbox = await provider.sandbox.create();
    await expect(sandbox.runCommand('ls')).rejects.toThrow('"user" must be a string');
  });

  it('a rejected user surfaces the error instead of falling back', async () => {
    const provider = tenki({ apiKey: 'tk_test', user: 'nobody-here' });
    const sandbox = await provider.sandbox.create();
    vi.spyOn(sharedSession, 'writeFile').mockRejectedValue(new Error('[invalid_argument] unknown user "nobody-here"'));
    const exec = vi.spyOn(sharedSession, 'exec');
    await expect(sandbox.filesystem.writeFile('/tmp/x', 'y')).rejects.toThrow('unknown user');
    expect(exec).not.toHaveBeenCalled();
  });

  it('has the right name', () => {
    expect(tenki({ apiKey: 'tk_test' }).name).toBe('tenki');
  });

  it('creates with server-inferred scope and maps options', async () => {
    vi.stubEnv('TENKI_WORKSPACE_ID', '');
    const provider = tenki({ apiKey: 'tk_test', memoryMb: 8192 });
    const sandbox = await provider.sandbox.create({
      envs: { NODE_ENV: 'production' },
      timeout: 60_000,
    });
    expect(sandbox.sandboxId).toBe('sbx_123');
    expect(lastCreateOptions).toMatchObject({
      env: { NODE_ENV: 'production' },
      maxDurationMs: 60_000,
      memoryMb: 8192,
    });
    expect(lastCreateOptions).not.toHaveProperty('workspaceId');
  });

  it('passes an explicit workspace and ignores legacy project scope', async () => {
    const provider = tenki({ apiKey: 'tk_test', workspaceId: 'ws_x', projectId: 'proj_x' });
    await provider.sandbox.create();
    expect(lastCreateOptions).toMatchObject({ workspaceId: 'ws_x' });
    expect(lastCreateOptions).not.toHaveProperty('projectId');
  });

  it('runCommand wraps the command in sh -lc', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('echo "hello"');
    expect(lastExec?.command).toBe('sh');
    expect(lastExec?.args).toEqual(['-lc', 'echo "hello"']);
    expect(result.stdout).toBe('hello');
    expect(result.exitCode).toBe(0);
  });

  it('runCommand honors cwd by prefixing a quoted cd', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('ls', { cwd: '/work' });
    expect(lastExec?.args?.[1]).toBe("cd '/work' && ls");
  });

  it.each([0, 137])('reports a timed-out command as failure when its exit code is %i', async (exitCode) => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    const exec = vi.spyOn(sharedSession, 'exec').mockResolvedValueOnce({
      status: 'TIMED_OUT',
      stdout: enc.encode('partial stdout'),
      stderr: enc.encode('partial stderr'),
      exitCode,
      durationMs: 100,
    } as Awaited<ReturnType<FakeSession['exec']>>);

    expect(await sandbox.runCommand('sleep 10', { timeout: 100 })).toEqual({
      stdout: 'partial stdout',
      stderr: 'partial stderr\nLuxor command timed out.',
      exitCode: 124,
      durationMs: 100,
    });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('sh', expect.objectContaining({ timeoutMs: 100 }));
  });

  it('keeps normal nonzero exits and output unchanged', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    vi.spyOn(sharedSession, 'exec').mockResolvedValueOnce({
      stdout: enc.encode('stdout'),
      stderr: enc.encode('stderr'),
      exitCode: 7,
      durationMs: 12,
    });
    expect(await sandbox.runCommand('exit 7')).toEqual({
      stdout: 'stdout', stderr: 'stderr', exitCode: 7, durationMs: 12,
    });
  });

  it('explains a timeout even when the guest produced no stderr', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    vi.spyOn(sharedSession, 'exec').mockResolvedValueOnce({
      status: 'TIMED_OUT',
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
      exitCode: 0,
      durationMs: 100,
    } as Awaited<ReturnType<FakeSession['exec']>>);
    const result = await sandbox.runCommand('sleep 10');
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toBe('Luxor command timed out.');
  });

  it('passes the provider timeout through and lets a command override it', async () => {
    const provider = tenki({ apiKey: 'tk_test', timeout: 300 });
    const sandbox = await provider.sandbox.create();
    const exec = vi.spyOn(sharedSession, 'exec');
    await sandbox.runCommand('true');
    expect(exec).toHaveBeenLastCalledWith('sh', expect.objectContaining({ timeoutMs: 300 }));
    await sandbox.runCommand('true', { timeout: 50 });
    expect(exec).toHaveBeenLastCalledWith('sh', expect.objectContaining({ timeoutMs: 50 }));
  });

  it('runCommand passes per-command env vars through to exec', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('printenv FOO', { env: { FOO: 'bar baz', QUOTED: `it's "quoted"` } });
    // Env goes through Luxor's native exec env (execve), not shell prefixing,
    // so values need no escaping and arrive verbatim.
    expect(lastExec?.env).toEqual({ FOO: 'bar baz', QUOTED: `it's "quoted"` });
    expect(lastExec?.args).toEqual(['-lc', 'printenv FOO']);
  });

  it('background commands also receive per-command env vars', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await sandbox.runCommand('server --start', { background: true, env: { PORT: '3000' } });
    expect(lastExec?.env).toEqual({ PORT: '3000' });
  });

  it('reassembles multi-byte UTF-8 characters split across output chunks', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();

    // "héllo🌍" with the é (2 bytes) and 🌍 (4 bytes) split across chunks.
    const bytes = enc.encode('héllo🌍');
    execOutputChunks = [
      { data: bytes.slice(0, 2), isStderr: false }, // 'h' + first byte of é
      { data: bytes.slice(2, 8), isStderr: false }, // rest of é + 'llo' + first byte of 🌍
      { data: bytes.slice(8), isStderr: false }, // rest of 🌍
    ];

    // The computesdk factory reroutes onStdout/onStderr through its in-sandbox
    // daemon, so to exercise the provider-level decoder we call the provider's
    // runCommand method directly.
    const runCommand = (provider.sandbox as any).methods.runCommand;
    const streamed: string[] = [];
    await runCommand(sandbox.getInstance(), 'echo international', {
      onStdout: (chunk: string) => streamed.push(chunk),
    });
    expect(streamed.join('')).toBe('héllo🌍');
    expect(streamed.join('')).not.toContain('�');
  });

  it('background commands are detached from the output stream', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('python3 -m http.server 3000', { background: true });
    expect(lastExec?.args?.[1]).toContain('>/dev/null 2>&1 </dev/null &');
    expect(result.exitCode).toBe(0);
  });

  it('getInfo reports tenki provider and running status', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    const info = await sandbox.getInfo();
    expect(info.provider).toBe('tenki');
    expect(info.status).toBe('running');
    expect(info.id).toBe('sbx_123');
    expect(info.metadata?.workspaceId).toBe('ws_1');
    expect(info.createdAt).toBeInstanceOf(Date);
  });

  it('getUrl exposes the port and returns the preview URL', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://sbx-123-3000.sb.tenki.sh');
  });

  it('filesystem round-trips through native Luxor fs', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile('/work/a.txt', 'data');
    expect(await sandbox.filesystem.readFile('/work/a.txt')).toBe('data');
    expect(await sandbox.filesystem.exists('/work/a.txt')).toBe(true);
    expect(await sandbox.filesystem.exists('/work/missing')).toBe(false);

    const entries = await sandbox.filesystem.readdir('/work');
    expect(entries).toEqual([
      expect.objectContaining({ name: 'a.txt', type: 'file', size: 5 }),
      expect.objectContaining({ name: 'sub', type: 'directory' }),
    ]);

    await sandbox.filesystem.remove('/work/a.txt');
    expect(await sandbox.filesystem.exists('/work/a.txt')).toBe(false);
  });

  it('getById returns null when the session is not found', async () => {
    shouldNotFind = true;
    const provider = tenki({ apiKey: 'tk_test' });
    expect(await provider.sandbox.getById('nope')).toBeNull();
  });

  it('getById returns null for malformed (non-UUID) ids', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    expect(await provider.sandbox.getById('malformed')).toBeNull();
  });

  it('destroy closes the session and tolerates already-gone sandboxes', async () => {
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await sandbox.destroy();
    expect(sharedSession.closed).toBe(true);

    shouldNotFind = true;
    await expect(provider.sandbox.destroy('gone')).resolves.toBeUndefined();
  });

  it('destroy closes the session create returned without fetching it first', async () => {
    const held = Object.assign(new FakeSession(), { id: 'sbx_held' });
    vi.spyOn(FakeLuxorSandbox.prototype, 'createAndWait').mockResolvedValueOnce(held);
    const get = vi.spyOn(FakeLuxorSandbox.prototype, 'get');
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await sandbox.destroy();
    expect(held.closed).toBe(true);
    expect(get).not.toHaveBeenCalled();

    // A destroyed session is forgotten, so a repeat destroy looks the id up.
    await provider.sandbox.destroy('sbx_held');
    expect(get).toHaveBeenCalledWith('sbx_held');
  });

  it('destroy reuses the session getById fetched', async () => {
    const fetched = Object.assign(new FakeSession(), { id: 'sbx_fetched' });
    const get = vi.spyOn(FakeLuxorSandbox.prototype, 'get').mockResolvedValueOnce(fetched);
    const provider = tenki({ apiKey: 'tk_test' });
    await provider.sandbox.getById('sbx_fetched');
    await provider.sandbox.destroy('sbx_fetched');
    expect(get).toHaveBeenCalledTimes(1);
    expect(fetched.closed).toBe(true);
  });

  it('destroy does not reuse a session held under other credentials', async () => {
    const held = Object.assign(new FakeSession(), { id: 'sbx_other_key' });
    vi.spyOn(FakeLuxorSandbox.prototype, 'createAndWait').mockResolvedValueOnce(held);
    const get = vi.spyOn(FakeLuxorSandbox.prototype, 'get');
    await tenki({ apiKey: 'tk_a' }).sandbox.create();
    await tenki({ apiKey: 'tk_b' }).sandbox.destroy('sbx_other_key');
    expect(get).toHaveBeenCalledWith('sbx_other_key');
    expect(held.closed).toBe(false);
  });

  it('destroy keeps a held session for a retry when close fails', async () => {
    const held = Object.assign(new FakeSession(), { id: 'sbx_retry' });
    vi.spyOn(FakeLuxorSandbox.prototype, 'createAndWait').mockResolvedValueOnce(held);
    vi.spyOn(held, 'close').mockRejectedValueOnce(new Error('[unavailable] connection reset'));
    const get = vi.spyOn(FakeLuxorSandbox.prototype, 'get');
    const sandbox = await tenki({ apiKey: 'tk_test' }).sandbox.create();
    await expect(sandbox.destroy()).rejects.toThrow('connection reset');
    await sandbox.destroy();
    expect(held.closed).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it('destroy forgets a held session the server no longer has', async () => {
    const held = Object.assign(new FakeSession(), { id: 'sbx_expired' });
    vi.spyOn(FakeLuxorSandbox.prototype, 'createAndWait').mockResolvedValueOnce(held);
    vi.spyOn(held, 'close').mockRejectedValueOnce(new SessionNotFoundError('gone'));
    const get = vi.spyOn(FakeLuxorSandbox.prototype, 'get');
    const provider = tenki({ apiKey: 'tk_test' });
    const sandbox = await provider.sandbox.create();
    await expect(sandbox.destroy()).resolves.toBeUndefined();
    await provider.sandbox.destroy('sbx_expired');
    expect(get).toHaveBeenCalledWith('sbx_expired');
  });

  it('prefers LUXOR credentials and keeps LUXORAI/TENKI fallbacks', async () => {
    const envNames = [
      'LUXOR_API_KEY', 'LUXOR_AUTH_TOKEN', 'LUXOR_API_ENDPOINT', 'LUXOR_API_URL',
      'LUXORAI_API_KEY', 'LUXORAI_AUTH_TOKEN', 'LUXORAI_API_ENDPOINT', 'LUXORAI_API_URL',
      'TENKI_API_KEY', 'TENKI_AUTH_TOKEN', 'TENKI_API_ENDPOINT', 'TENKI_API_URL',
    ] as const;
    const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    for (const name of envNames) delete process.env[name];
    const restore = () => {
      for (const name of envNames) {
        const value = saved[name];
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    };
    try {
      await expect(tenki({}).sandbox.create()).rejects.toThrow(/Missing API key for Luxor/);

      process.env.LUXOR_API_KEY = 'lx_new';
      process.env.LUXOR_API_URL = 'https://luxor.example';
      process.env.LUXORAI_API_KEY = 'lx_ai';
      process.env.LUXORAI_API_URL = 'https://luxorai.example';
      process.env.TENKI_API_KEY = 'tk_legacy';
      process.env.TENKI_API_URL = 'https://tenki.example';
      await tenki({}).sandbox.create();
      expect(lastClientOptions).toEqual({ authToken: 'lx_new', baseUrl: 'https://luxor.example' });

      delete process.env.LUXOR_API_KEY;
      delete process.env.LUXOR_API_URL;
      await tenki({}).sandbox.create();
      expect(lastClientOptions).toEqual({ authToken: 'lx_ai', baseUrl: 'https://luxorai.example' });

      delete process.env.LUXORAI_API_KEY;
      delete process.env.LUXORAI_API_URL;
      await tenki({}).sandbox.create();
      expect(lastClientOptions).toEqual({ authToken: 'tk_legacy', baseUrl: 'https://tenki.example' });
    } finally {
      restore();
    }
  });

  it('exports tenki as a deprecated alias of luxor', () => {
    expect(tenki).toBe(luxor);
    expect(tenki({ apiKey: 'lx_test' }).name).toBe('tenki');
  });

  it('throws a helpful error when no API key is configured', async () => {
    const envNames = [
      'LUXOR_API_KEY', 'LUXOR_AUTH_TOKEN',
      'LUXORAI_API_KEY', 'LUXORAI_AUTH_TOKEN',
      'TENKI_API_KEY', 'TENKI_AUTH_TOKEN',
    ] as const;
    const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    for (const name of envNames) delete process.env[name];
    try {
      const provider = tenki({});
      await expect(provider.sandbox.create()).rejects.toThrow(/Missing API key for Luxor/);
    } finally {
      for (const name of envNames) {
        const value = saved[name];
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});
