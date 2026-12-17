import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeJobEvent {
  type: 'output' | 'completed';
  value: Record<string, unknown>;
}

const { mock, resetMock } = vi.hoisted(() => {
  const fresh = () => ({
    contexts: [] as Array<Record<string, unknown>>,
    activeCreates: 0,
    maxActiveCreates: 0,
    created: [] as Array<Record<string, unknown>>,
    sandboxes: new Map<string, any>(),
    listPages: [] as Array<{ sandboxes: any[]; nextCursor?: string }>,
    execCalls: [] as Array<{ contextKind: string; cmd: string; options: Record<string, unknown> }>,
    execTimeout: false,
    execEvents: [] as Array<Record<string, unknown>>,
    execEventDelayMs: 0,
    execKilled: false,
    detachedDies: false,
    detachedNeverDone: false,
    detachedNeverStarted: false,
    detachedLaunchDrops: false,
    detachedLateClaim: false,
    detachedLaunches: 0,
    detachedCommandRuns: 0,
    truncateFirstRead: false,
    destroyError: null as Error | null,
    destroyFailures: 0,
    destroyAttempts: 0,
    stopAttempts: 0,
    ensureRunningCalls: 0,
    createError: null as Error | null,
    createdStatus: 'running',
    skipSandboxOnError: false,
    liveSnapshotUnsupported: true,
    cloudLiveSnapshotUnsupported: false,
    liveSnapshotAttempts: 0,
    configuredContextKind: 'local' as 'local' | 'remote',
    configuredContextOptions: {} as Record<string, unknown>,
    jobSignalError: null as Error | null,
    checkpoints: new Map<string, any>(),
    removedCheckpoints: [] as Array<{ ref: string; force?: boolean }>,
    volumes: new Map<string, any>(),
    removedVolumes: [] as string[],
    destroyedVolumes: [] as string[],
    lastJob: null as any,
  });
  const state = fresh();
  return { mock: state, resetMock: () => Object.assign(state, fresh()) };
});

vi.mock('microsandbox', () => {
  const err = (msg: string, code: string) => Object.assign(new Error(msg), { code });

  const makeExecBuilder = () => {
    const options: Record<string, unknown> = {};
    const b = {
      options,
      args: (v: string[]) => ((options.args = v), b),
      cwd: (v: string) => ((options.cwd = v), b),
      envs: (v: Record<string, string>) => ((options.env = v), b),
      timeoutMilliseconds: (v: number) => ((options.timeoutMilliseconds = v), b),
      stdinNull: () => ((options.stdin = 'null'), b),
    };
    return b;
  };

  const makeMountBuilder = () => {
    const spec: Record<string, unknown> = {};
    const b = {
      spec,
      named: (name: string) => ((spec.named = name), b),
      readonly: () => ((spec.readonly = true), b),
    };
    return b;
  };

  class FakeFs {
    files = new Map<string, string>();
    dirs = new Set<string>(['/', '/tmp']);
    writes: Array<{ path: string; bytes: number }> = [];
    reads = new Map<string, number>();
    existsCalls = 0;
    statCalls = 0;

    private ensureParentExists(path: string) {
      const idx = path.lastIndexOf('/');
      const parent = idx <= 0 ? '/' : path.slice(0, idx);
      if (!this.dirs.has(parent)) throw err(`ENOENT: ${parent}`, 'ENOENT');
    }

    async readToString(path: string) {
      const val = this.files.get(path);
      if (val == null) throw err(`ENOENT: ${path}`, 'ENOENT');
      const count = (this.reads.get(path) ?? 0) + 1;
      this.reads.set(path, count);
      if (mock.truncateFirstRead && count === 1 && path.endsWith('.out') && val.length > 2) {
        return val.slice(0, 2);
      }
      return val;
    }
    async write(path: string, value: string | Uint8Array) {
      this.ensureParentExists(path);
      this.writes.push({
        path,
        bytes: typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength,
      });
      this.files.set(path, typeof value === 'string' ? value : new TextDecoder().decode(value));
    }
    async writeStream(path: string) {
      this.ensureParentExists(path);
      const chunks: Uint8Array[] = [];
      return {
        write: async (chunk: Uint8Array) => {
          this.writes.push({ path, bytes: chunk.byteLength });
          chunks.push(chunk);
        },
        close: async () => {
          this.files.set(path, Buffer.concat(chunks).toString('utf8'));
        },
      };
    }
    async readStream(path: string) {
      const val = this.files.get(path);
      if (val == null) throw err(`ENOENT: ${path}`, 'ENOENT');
      return { collect: async () => new TextEncoder().encode(val) };
    }
    async list(path: string) {
      return [...this.files.keys()]
        .filter((e) => e.startsWith(`${path}/`))
        .map((e) => ({
          path: e,
          kind: 'file',
          size: BigInt(this.files.get(e)?.length ?? 0),
          modified: new Date(0),
        }));
    }
    async mkdir(path: string) {
      this.dirs.add(path);
    }
    async exists(path: string) {
      this.existsCalls++;
      return this.files.has(path) || this.dirs.has(path);
    }
    async stat(path: string) {
      this.statCalls++;
      if (this.dirs.has(path)) return { kind: 'directory' };
      if (this.files.has(path)) return { kind: 'file' };
      throw err(`ENOENT: ${path}`, 'ENOENT');
    }
    async remove(path: string) {
      if (this.dirs.has(path)) throw err(`EISDIR: ${path}`, 'EISDIR');
      if (!this.files.delete(path)) throw err(`ENOENT: ${path}`, 'ENOENT');
    }
    async removeDir(path: string) {
      if (!this.dirs.delete(path)) throw err(`ENOENT: ${path}`, 'ENOENT');
    }
  }

  class FakeJob {
    readonly id = 'job-42';
    state = 'running';
    pid: number | null = 4242;
    exitCode: number | null = null;
    timedOut = false;
    stdinChunks: Uint8Array[] = [];
    signals: number[] = [];
    eofClosed = false;
    attachOptions: { readOnly: boolean; replayRecent?: number } = { readOnly: false };
    private queue: FakeJobEvent[] = [];
    private waiters: Array<() => void> = [];

    constructor(readonly execOptions: Record<string, unknown>) {}

    pushEvent(event: FakeJobEvent) {
      if (event.type === 'completed') {
        this.state = 'exited';
        this.exitCode = (event.value.exitCode as number | null) ?? 0;
        this.timedOut = Boolean(event.value.timedOut);
      }
      this.queue.push(event);
      for (const resolve of this.waiters.splice(0)) resolve();
    }
    async inspect() {
      return {
        id: this.id,
        state: this.state,
        pid: this.pid,
        exitCode: this.exitCode,
        timedOut: this.timedOut,
      };
    }
    async attachWith(configure: (b: any) => any) {
      const opts: { readOnly: boolean; replayRecent?: number } = { readOnly: false };
      const b = {
        readOnly: (v = true) => ((opts.readOnly = v), b),
        replayRecent: (n: number) => ((opts.replayRecent = n), b),
      };
      configure(b);
      this.attachOptions = opts;
      if (this.execOptions.stdin === 'null' && !opts.readOnly) {
        throw err('stdin_closed', 'stdin_closed');
      }
      const job = this;
      return {
        writeStdin: async (chunk: Uint8Array) => void job.stdinChunks.push(new Uint8Array(chunk)),
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (job.queue.length > 0) {
              const event = job.queue.shift()!;
              yield event;
              if (event.type === 'completed') return;
            }
            await new Promise<void>((resolve) => job.waiters.push(resolve));
          }
        },
      };
    }
    async logs() {
      return [];
    }
    async signal(sig: number) {
      if (mock.jobSignalError) throw mock.jobSignalError;
      this.signals.push(sig);
    }
    async eof() {
      this.eofClosed = true;
    }
    async wait() {
      return { code: this.exitCode ?? 0, timedOut: this.timedOut };
    }
  }

  class FakeSandbox {
    readonly id: string;
    readonly fsOps = new FakeFs();
    statusValue = 'running';
    createdAt = '2026-08-15T00:00:00Z';

    constructor(
      readonly name: string,
      readonly contextKind: 'local' | 'remote',
      public configSpec: Record<string, unknown> = {},
    ) {
      this.id = `id-${name}`;
    }

    async info() {
      return {
        id: this.id,
        name: this.name,
        status: this.statusValue,
        lastFailureMessage: null,
        createdAt: this.createdAt,
        updatedAt: this.createdAt,
      };
    }
    async config() {
      return { kind: this.contextKind, spec: this.configSpec };
    }
    async ensureRunning() {
      mock.ensureRunningCalls++;
      this.statusValue = 'running';
    }
    async pause() {
      this.statusValue = 'paused';
    }
    async resume() {
      this.statusValue = 'running';
    }
    async stopWithTimeout() {
      mock.stopAttempts++;
      this.statusValue = 'stopped';
    }
    async waitUntilStopped() {
      return { name: this.name, status: this.statusValue };
    }
    async destroy() {
      mock.destroyAttempts++;
      if (mock.destroyAttempts <= mock.destroyFailures) throw new Error('temporary destroy failure');
      if (mock.destroyError) throw mock.destroyError;
      this.statusValue = 'stopped';
      mock.sandboxes.delete(this.name);
    }
    async execWith(cmd: string, configure: (b: ReturnType<typeof makeExecBuilder>) => any) {
      const builder = configure(makeExecBuilder());
      mock.execCalls.push({ contextKind: this.contextKind, cmd, options: builder.options });
      const script = (builder.options.args as string[])[1];
      const base = script.match(/\/tmp\/\.csdk-exec-[a-z0-9]+/)?.[0];

      if (base) {
        const [pid, out, errPath, outLen, errLen, code] = [
          `${base}.pid`,
          `${base}.out`,
          `${base}.err`,
          `${base}.outlen`,
          `${base}.errlen`,
          `${base}.code`,
        ];
        const rm = script.match(/^rm -f ([^;]+);/);
        if (rm) for (const p of rm[1].trim().split(/\s+/)) this.fsOps.files.delete(p);
        if (script.includes('setsid ')) {
          mock.detachedLaunches++;
          const first = mock.detachedLaunches === 1;
          const dropped = mock.detachedLaunchDrops && first;
          if (mock.detachedLateClaim && !first && !this.fsOps.files.has(pid)) {
            this.fsOps.files.set(pid, '9999');
            this.fsOps.files.set(out, 'late-worker\n');
            this.fsOps.files.set(outLen, String(Buffer.byteLength('late-worker\n')));
            this.fsOps.files.set(errPath, '');
            this.fsOps.files.set(errLen, '0');
            this.fsOps.files.set(code, '0');
            mock.detachedCommandRuns++;
          }
          if (
            !this.fsOps.files.has(pid) &&
            !mock.detachedNeverStarted &&
            !(dropped && !mock.detachedDies)
          ) {
            const failed = script.includes('missing-command');
            const outText = script.includes('echo hello') ? 'hello\n' : '';
            const errText = failed ? 'not found\n' : '';
            this.fsOps.files.set(pid, '4242');
            this.fsOps.files.set(out, outText);
            this.fsOps.files.set(outLen, String(Buffer.byteLength(outText)));
            this.fsOps.files.set(errPath, errText);
            this.fsOps.files.set(errLen, String(Buffer.byteLength(errText)));
            if (!mock.detachedNeverDone) this.fsOps.files.set(code, failed ? '127' : '0');
            if (mock.detachedDies && first) this.fsOps.files.delete(code);
            mock.detachedCommandRuns++;
          }
          if (dropped) throw new Error('exec session ended without exit event');
          return { code: 0, stdout: () => '', stderr: () => '' };
        }
        if (script.includes('test -f')) {
          if (this.fsOps.files.has(code)) return { code: 0, stdout: () => '', stderr: () => '' };
          if (!this.fsOps.files.has(pid)) return { code: 3, stdout: () => '', stderr: () => '' };
          return { code: mock.detachedDies ? 2 : 1, stdout: () => '', stderr: () => '' };
        }
        if (script.startsWith('cat ')) {
          const target = script.match(/'([^']+)'/)?.[1] ?? '';
          return { code: 0, stdout: () => this.fsOps.files.get(target) ?? '', stderr: () => '' };
        }
        if (script.startsWith('rm -f') || script.includes('kill')) {
          for (const p of [pid, out, errPath, outLen, errLen, code]) this.fsOps.files.delete(p);
          return { code: 0, stdout: () => '', stderr: () => '' };
        }
      }

      if (mock.execTimeout) throw err('exec timed out', 'execTimeout');
      return {
        code: script.includes('missing-command') ? 127 : 0,
        stdout: () => (script.includes('echo hello') ? 'hello\n' : ''),
        stderr: () => (script.includes('missing-command') ? 'not found\n' : ''),
      };
    }
    async execStreamWith(_cmd: string, configure: (b: ReturnType<typeof makeExecBuilder>) => any) {
      configure(makeExecBuilder());
      const events = mock.execEvents;
      return {
        async *[Symbol.asyncIterator]() {
          for (const event of events) {
            if (mock.execEventDelayMs) {
              await new Promise((resolve) => setTimeout(resolve, mock.execEventDelayMs));
            }
            yield event;
          }
        },
        kill: async () => {
          mock.execKilled = true;
        },
      };
    }
    async execDetachedWith(_cmd: string, configure: (b: ReturnType<typeof makeExecBuilder>) => any) {
      const job = new FakeJob(configure(makeExecBuilder()).options);
      mock.lastJob = job;
      return job;
    }
    fs() {
      return this.fsOps;
    }
  }

  function makeSandboxBuilder(
    contextKind: 'local' | 'remote',
    contextMeta: Record<string, unknown>,
    initial: Record<string, unknown>,
  ) {
    const cfg: Record<string, unknown> = {
      ports: [],
      volumes: [],
      contextKind,
      contextMeta,
      ...initial,
    };
    const commit = async () => {
      mock.activeCreates++;
      mock.maxActiveCreates = Math.max(mock.maxActiveCreates, mock.activeCreates);
      await new Promise((resolve) => setTimeout(resolve, 10));
      mock.activeCreates--;
      mock.created.push({ ...cfg });
      const sandbox = new FakeSandbox(String(cfg.name), contextKind, {
        labels: cfg.labels,
        network: { ports: cfg.ports },
        lifecycle: {
          ephemeral: cfg.ephemeral,
          idleTimeoutSecs: cfg.idleTimeoutSeconds,
          maxDurationSecs: cfg.maxDurationSeconds,
        },
      });
      sandbox.statusValue = mock.createdStatus;
      if (mock.createError && mock.skipSandboxOnError) throw mock.createError;
      mock.sandboxes.set(sandbox.name, sandbox);
      if (mock.createError) throw mock.createError;
      return sandbox;
    };
    const b: Record<string, any> = {
      name: (v: string) => ((cfg.name = v), b),
      image: (v: string) => ((cfg.image = v), b),
      rootDisk: (v: number) => ((cfg.rootDisk = v), b),
      cpus: (v: number) => ((cfg.cpus = v), b),
      memory: (v: number) => ((cfg.memory = v), b),
      detached: (v: boolean) => ((cfg.detached = v), b),
      ephemeral: (v: boolean) => ((cfg.ephemeral = v), b),
      idleTimeoutSeconds: (v: number) => ((cfg.idleTimeoutSeconds = v), b),
      maxDurationSeconds: (v: number) => ((cfg.maxDurationSeconds = v), b),
      labels: (v: Record<string, string>) => ((cfg.labels = v), b),
      workdir: (v: string) => ((cfg.workdir = v), b),
      envs: (v: Record<string, string>) => ((cfg.envs = v), b),
      pullPolicy: (v: string) => ((cfg.pullPolicy = v), b),
      disableNetwork: () => ((cfg.networkDisabled = true), b),
      cowMemory: () => ((cfg.cowMemory = true), b),
      allowMissingResources: () => ((cfg.allowMissingResources = true), b),
      port: (host: number, guest: number) => ((cfg.ports as unknown[]).push({ host, guest }), b),
      portBind: (bind: string, host: number, guest: number) => (
        (cfg.ports as unknown[]).push({ bind, host, guest }), b
      ),
      volume: (mountPath: string, configure: (m: ReturnType<typeof makeMountBuilder>) => any) => (
        (cfg.volumes as unknown[]).push({ mountPath, ...configure(makeMountBuilder()).spec }), b
      ),
      create: commit,
      restore: commit,
    };
    return b;
  }

  class FakeContext {
    readonly sandboxes;
    readonly checkpoints;
    readonly volumes;

    constructor(
      readonly kind: 'local' | 'remote',
      readonly options: Record<string, unknown>,
    ) {
      mock.contexts.push({ kind, ...options });

      this.sandboxes = {
        builder: (name: string) => makeSandboxBuilder(kind, options, { name }),
        restore: (snapshot: string) => makeSandboxBuilder(kind, options, { snapshot }),
        get: async (name: string) => {
          const sandbox = mock.sandboxes.get(name);
          if (!sandbox) throw err('not found', 'sandboxNotFound');
          return sandbox;
        },
        listWith: async (configure: (b: any) => any) => {
          let cursor: string | undefined;
          const b = { limit: () => b, label: () => b, cursor: (v: string) => ((cursor = v), b) };
          configure(b);
          return mock.listPages[cursor ? Number(cursor) : 0] ?? { sandboxes: [] };
        },
      };

      this.checkpoints = {
        builder: (name = '') => {
          let sourceSandbox: string | null = null;
          let scope: 'disk' | 'full' = 'disk';
          const labelEntries: Array<[string, string]> = [];
          const b = {
            fromSandbox: (s: string) => ((sourceSandbox = s), b),
            full: () => ((scope = 'full'), b),
            guestFlush: () => b,
            label: (k: string, v: string) => (labelEntries.push([k, v]), b),
            create: async () => {
              if (scope === 'full') {
                mock.liveSnapshotAttempts++;
                if (mock.liveSnapshotUnsupported) throw err('unsupported', 'unsupported');
              } else if (
                kind === 'remote' &&
                mock.cloudLiveSnapshotUnsupported &&
                sourceSandbox &&
                mock.sandboxes.get(sourceSandbox)?.statusValue === 'running'
              ) {
                throw err('POST /v1/snapshots: stop the sandbox before snapshotting it', 'cloudHttp');
              }
              const cp = {
                name,
                scope,
                digest: `sha256:${name}`,
                reference: `ref:${name}`,
                createdAt: '2026-08-15T00:00:00Z',
                imageRef: 'alpine:3.21',
                sizeBytes: 4096n,
                labels: async () => labelEntries,
                sourceSandbox: async () => sourceSandbox,
              };
              mock.checkpoints.set(cp.reference, cp);
              return cp;
            },
          };
          return b;
        },
        get: async (ref: string) => {
          const cp = mock.checkpoints.get(ref);
          if (!cp) throw err('snapshot not found', 'snapshotNotFound');
          return cp;
        },
        list: async () => [...mock.checkpoints.values()],
        remove: async (ref: string, opts?: { force?: boolean }) => {
          if (!mock.checkpoints.delete(ref)) throw err('snapshot not found', 'snapshotNotFound');
          mock.removedCheckpoints.push({ ref, force: opts?.force });
        },
      };

      this.volumes = {
        builder: (name: string) => {
          let volKind: 'dir' | 'disk' = 'dir';
          let quotaMib: number | undefined;
          let sizeMib: number | undefined;
          const labels: Record<string, string> = {};
          const b = {
            disk: () => ((volKind = 'disk'), b),
            quota: (mib: number) => ((quotaMib = mib), b),
            size: (mib: number) => ((sizeMib = mib), b),
            label: (k: string, v: string) => ((labels[k] = v), b),
            create: async () => {
              const vol = {
                id: `${kind === 'remote' ? 'remote' : 'local'}:vol-${name}`,
                name,
                kind: volKind,
                quotaMib,
                sizeMib,
                labels,
                createdAt: new Date('2026-08-15T00:00:00Z'),
                destroy: async () => {
                  if (!mock.volumes.delete(name)) throw err('volume not found', 'volumeNotFound');
                  mock.destroyedVolumes.push(vol.id);
                },
              };
              mock.volumes.set(name, vol);
              return vol;
            },
          };
          return b;
        },
        get: async (name: string) => {
          const vol = mock.volumes.get(name);
          if (!vol) throw err('volume not found', 'volumeNotFound');
          return vol;
        },
        list: async () => [...mock.volumes.values()],
        remove: async (name: string) => {
          if (!mock.volumes.delete(name)) throw err('volume not found', 'volumeNotFound');
          mock.removedVolumes.push(name);
        },
      };
    }
  }

  class LocalContext extends FakeContext {
    constructor(options: Record<string, unknown> = {}) {
      super('local', options);
    }
  }

  class RemoteContext extends FakeContext {
    constructor(options: Record<string, unknown> = {}) {
      super('remote', options);
    }
    toBuilder() {
      const derived: Record<string, unknown> = { ...this.options };
      const b = {
        computeType: (v: string) => ((derived.computeType = v), b),
        requestTimeoutMs: (v: number) => ((derived.requestTimeoutMs = v), b),
        build: () => new RemoteContext(derived),
      };
      return b;
    }
    static fromProfile(profile: string) {
      return new RemoteContext({ profile });
    }
  }

  const configuredContext = () =>
    mock.configuredContextKind === 'remote'
      ? new RemoteContext({ source: 'configured', ...mock.configuredContextOptions })
      : new LocalContext({ source: 'configured', ...mock.configuredContextOptions });

  return { LocalContext, RemoteContext, configuredContext };
});

let microsandbox: typeof import('../index.js').microsandbox;

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  for (const name of ['MSB_API_KEY', 'MSB_API_URL', 'MSB_BACKEND', 'MSB_PROFILE']) {
    vi.stubEnv(name, '');
  }
  vi.resetModules();
  ({ microsandbox } = await import('../index.js'));
  resetMock();
});

describe('microsandbox provider', () => {
  it('configures LocalContext, maps create options, workdir overrides, volumes, and local URLs', async () => {
    const provider = microsandbox({
      backend: 'local',
      home: '/custom/home',
      configPath: '/custom/config.toml',
      workdir: '/workspace',
      ports: [
        { bind: '192.0.2.10', host: 4301, guest: 3001 },
        { bind: '0.0.0.0', host: 4302, guest: 3002 },
        { bind: '::1', host: 4303, guest: 3003 },
        { bind: '::', host: 4304, guest: 3004 },
      ],
    });
    const sandbox = await provider.instances.create({
      name: 'local-box',
      runtime: 'node',
      cpus: 2,
      memoryMiB: 1024,
      timeout: 60_000,
      envs: { MODE: 'test' },
      metadata: { requestId: 42 },
      volumes: [
        { volume: { name: 'data-vol' }, mountPath: '/data', readOnly: true },
        { volume: { name: 'rw-vol' }, mountPath: '/rw' },
      ],
    });
    await provider.instances.create({ name: 'custom-workdir', directory: '/per-sandbox' });

    expect(mock.contexts[0]).toEqual({
      kind: 'local',
      home: '/custom/home',
      configPath: '/custom/config.toml',
    });
    expect(mock.created[0]).toMatchObject({
      name: 'local-box',
      contextKind: 'local',
      image: 'node:22-alpine',
      cpus: 2,
      memory: 1024,
      idleTimeoutSeconds: 60,
      workdir: '/workspace',
      envs: { MODE: 'test' },
      volumes: [
        { mountPath: '/data', named: 'data-vol', readonly: true },
        { mountPath: '/rw', named: 'rw-vol' },
      ],
    });
    expect(mock.created[1]).toMatchObject({ workdir: '/per-sandbox' });
    expect(await sandbox.getUrl({ port: 3001 })).toBe('http://192.0.2.10:4301');
    expect(await sandbox.getUrl({ port: 3002 })).toBe('http://127.0.0.1:4302');
    expect(await sandbox.getUrl({ port: 3003, protocol: 'https' })).toBe('https://[::1]:4303');
    expect(await sandbox.getUrl({ port: 3004 })).toBe('http://[::1]:4304');
    await expect(sandbox.getUrl({ port: 9999 })).rejects.toThrow(/Guest port 9999 was not published/);
    expect((await sandbox.getInfo()).metadata).toMatchObject({ backend: 'local', requestId: 42 });
  });

  it('configures RemoteContext, resolves env/profile/configuredContext, and omits local-only APIs on cloud', async () => {
    const provider = microsandbox({
      apiKey: 'secret',
      apiUrl: 'https://cloud.example.test',
      computeType: 'performance',
      requestTimeoutMs: 15_000,
      ports: [3000],
    });
    const sandbox = await provider.instances.create({ name: 'cloud-box' });
    const instance = sandbox.getInstance();

    expect(mock.contexts[0]).toEqual({
      kind: 'remote',
      apiKey: 'secret',
      url: 'https://cloud.example.test',
      computeType: 'performance',
      requestTimeoutMs: 15_000,
    });
    expect(mock.created[0]).toMatchObject({ contextKind: 'remote', ports: [] });
    expect(instance).toBe(mock.sandboxes.get('cloud-box'));
    expect(instance).not.toHaveProperty('apiKey');
    expect(provider.instances.pause).toEqual({ memory: false });
    expect(typeof sandbox.pause).toBe('function');
    expect(typeof sandbox.resume).toBe('function');
    await expect(sandbox.getUrl({ port: 3000 })).rejects.toThrow(/cloud does not currently support/);

    vi.stubEnv('MSB_API_KEY', 'env-key');
    vi.stubEnv('MSB_API_URL', 'https://env.example.test');
    await microsandbox().instances.create({ name: 'env-cloud' });
    expect(mock.contexts.at(-1)).toEqual({
      kind: 'remote',
      apiKey: 'env-key',
      url: 'https://env.example.test',
    });

    vi.stubEnv('MSB_API_KEY', '');
    vi.stubEnv('MSB_API_URL', '');
    vi.stubEnv('MSB_PROFILE', 'staging');
    await microsandbox({ computeType: 'shared', requestTimeoutMs: 5_000 }).instances.create({
      name: 'env-profile',
    });
    expect(mock.contexts.at(-1)).toEqual({
      kind: 'remote',
      profile: 'staging',
      computeType: 'shared',
      requestTimeoutMs: 5_000,
    });

    vi.stubEnv('MSB_PROFILE', '');
    mock.configuredContextKind = 'remote';
    mock.configuredContextOptions = { profile: 'saved-default' };
    await microsandbox({ computeType: 'shared', requestTimeoutMs: 12_000 }).instances.create({
      name: 'saved-cloud',
    });
    expect(mock.contexts.at(-1)).toMatchObject({
      kind: 'remote',
      source: 'configured',
      profile: 'saved-default',
      computeType: 'shared',
      requestTimeoutMs: 12_000,
    });
  });

  it('rejects missing cloud credentials and mismatched backend options', async () => {
    await expect(microsandbox().instances.create()).rejects.toThrow(
      /cloud is the default.*MSB_API_KEY.*backend: 'local'/,
    );
    await expect(microsandbox({ backend: 'local', apiKey: 'k' }).instances.create()).rejects.toThrow(
      /cloud credentials cannot be used with backend: 'local'/,
    );
    await expect(
      microsandbox({ backend: 'local', computeType: 'performance' }).instances.create(),
    ).rejects.toThrow(/cloud options/i);
    await expect(
      microsandbox({ backend: 'local', requestTimeoutMs: 5_000 }).instances.create(),
    ).rejects.toThrow(/cloud options/i);
    await expect(
      microsandbox({ apiKey: 'k', home: '/tmp/home' }).instances.create(),
    ).rejects.toThrow(/local options/i);
    await expect(
      microsandbox({ apiKey: 'k', configPath: '/tmp/c.toml' }).instances.create(),
    ).rejects.toThrow(/local options/i);
    await expect(
      microsandbox({ profile: 'prod', apiKey: 'k' }).instances.create(),
    ).rejects.toThrow(/'profile' cannot be combined/);
    await expect(
      microsandbox({ apiUrl: 'https://cloud.example.test' }).instances.create(),
    ).rejects.toThrow(/'apiUrl' requires 'apiKey'/);
    expect(mock.created).toEqual([]);
  });

  it('runs multiple tenants and local+cloud providers concurrently in one process', async () => {
    await Promise.all([
      microsandbox({ backend: 'local' }).instances.create({ name: 'local-1' }),
      microsandbox({ apiKey: 'key-a' }).instances.create({ name: 'cloud-a' }),
      microsandbox({ apiKey: 'key-b', apiUrl: 'https://b.example.test' }).instances.create({
        name: 'cloud-b',
      }),
      microsandbox({ profile: 'prod' }).instances.create({ name: 'cloud-c' }),
    ]);

    expect(mock.maxActiveCreates).toBe(4);
    expect(mock.created.find((c) => c.name === 'local-1')?.contextKind).toBe('local');
    expect(mock.created.find((c) => c.name === 'cloud-a')?.contextMeta).toMatchObject({
      apiKey: 'key-a',
    });
    expect(mock.created.find((c) => c.name === 'cloud-b')?.contextMeta).toMatchObject({
      apiKey: 'key-b',
      url: 'https://b.example.test',
    });
    expect(mock.created.find((c) => c.name === 'cloud-c')?.contextMeta).toMatchObject({
      profile: 'prod',
    });
  });

  it('applies memory, root disk, ephemeral, and idle timeout defaults and overrides', async () => {
    const provider = microsandbox({ apiKey: 'key', memoryMib: 512, rootDiskMib: 4096 });
    await provider.instances.create({ name: 'defaults' });
    await provider.instances.create({
      name: 'overrides',
      cpus: 8,
      memoryMib: 16384,
      rootDiskMib: 8192,
      ephemeral: false,
    } as any);
    await provider.instances.create({ name: 'disk-mib', memoryMiB: 2048, diskMiB: 2048 });
    await provider.instances.create({ name: 'disk-mb', diskMb: 4096 });

    expect(mock.created[0]).toMatchObject({
      memory: 512,
      rootDisk: 4096,
      ephemeral: true,
      idleTimeoutSeconds: 900,
    });
    expect(mock.created[0].maxDurationSeconds).toBeUndefined();

    // Explicit timeout sets both idleTimeoutSeconds and maxDurationSeconds so hard deadlines fire.
    const timed = await provider.instances.create({ name: 'with-deadline', timeout: 240_000 });
    expect(mock.created.at(-1)).toMatchObject({
      idleTimeoutSeconds: 240,
      maxDurationSeconds: 240,
    });
    expect((await timed.getInfo()).timeout).toBe(240_000);
    expect(mock.created[1]).toMatchObject({
      cpus: 8,
      memory: 16384,
      rootDisk: 8192,
      ephemeral: false,
    });
    expect(mock.created[2]).toMatchObject({ memory: 2048, rootDisk: 2048 });
    expect(mock.created[3]).toMatchObject({ rootDisk: 4096 });
  });

  it('retries destroy transiently, ignores missing sandboxes, and surfaces exhausted retries', async () => {
    const provider = microsandbox({ apiKey: 'key' });
    await provider.instances.create({ name: 'retry-destroy' });
    mock.destroyFailures = 2;
    await provider.instances.destroy('retry-destroy');
    expect(mock.destroyAttempts).toBe(3);
    expect(mock.sandboxes.has('retry-destroy')).toBe(false);
    await expect(provider.instances.destroy('retry-destroy')).resolves.toBeUndefined();

    mock.destroyAttempts = 0;
    mock.destroyFailures = 3;
    await provider.instances.create({ name: 'fail-destroy' });
    await expect(provider.instances.destroy('fail-destroy')).rejects.toThrow(
      'temporary destroy failure',
    );
    expect(mock.destroyAttempts).toBe(3);
  });

  it('handles aborted creates before and during creation without leaking SDK error details', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('deadline'));
    await expect(
      microsandbox({ apiKey: 'key' }).instances.create({ signal: preAborted.signal }),
    ).rejects.toThrow(/aborted/i);
    expect(mock.created).toEqual([]);

    // Abort mid-create retries transient destroy failure and cleans up.
    mock.destroyFailures = 1;
    const midAbort = new AbortController();
    const creation = microsandbox({ apiKey: 'key' }).instances.create({
      name: 'mid-abort',
      signal: midAbort.signal,
    });
    const rejected = expect(creation).rejects.toThrow(/aborted/i);
    await vi.waitFor(() => expect(mock.activeCreates).toBe(1), { interval: 1 });
    midAbort.abort(new Error('deadline'));
    await rejected;
    await vi.waitFor(() => expect(mock.destroyAttempts).toBe(2));
    expect(mock.sandboxes.has('mid-abort')).toBe(false);

    // Exhausted cleanup warns without exposing raw SDK error details.
    mock.destroyAttempts = 0;
    mock.destroyFailures = 0;
    mock.destroyError = new Error('permission denied: sensitive SDK details');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const failAbort = new AbortController();
      const pending = microsandbox({ apiKey: 'key' }).instances.create({
        name: 'cleanup-failed',
        signal: failAbort.signal,
      });
      const failed = expect(pending).rejects.toThrow(/aborted/i);
      await vi.waitFor(() => expect(mock.activeCreates).toBe(1), { interval: 1 });
      failAbort.abort();
      await failed;
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
      expect(mock.destroyAttempts).toBe(3);
      expect(warn.mock.calls[0][0]).toContain('cleanup-failed');
      expect(warn.mock.calls[0][0]).not.toContain('sensitive SDK details');
    } finally {
      warn.mockRestore();
    }
  });

  it('cleans up partial failed creates and restores without touching existing sandboxes', async () => {
    const provider = microsandbox({ apiKey: 'key' });

    // Existing same-name sandbox must not be removed when a duplicate create fails.
    await provider.instances.create({ name: 'worker-1', ephemeral: false });
    const existing = mock.sandboxes.get('worker-1');
    mock.createError = new Error('sandbox already exists');
    mock.skipSandboxOnError = true;
    await expect(provider.instances.create({ name: 'worker-1' })).rejects.toThrow('already exists');
    expect(mock.destroyAttempts).toBe(0);
    expect(mock.sandboxes.get('worker-1')).toBe(existing);

    // Partial create from this attempt is removed; failed restore cleans up too.
    mock.createError = null;
    mock.skipSandboxOnError = false;
    const snap = await provider.snapshot!.create('worker-1', { name: 'restore-snap' });
    mock.createError = new Error('readiness wait expired');
    mock.createdStatus = 'starting';
    await expect(provider.instances.create({ name: 'orphan-create' })).rejects.toThrow(
      'readiness wait expired',
    );
    expect(mock.sandboxes.has('orphan-create')).toBe(false);

    await expect(
      provider.instances.create({ name: 'orphan-restore', snapshotId: snap.id }),
    ).rejects.toThrow('readiness wait expired');
    expect(mock.sandboxes.has('orphan-restore')).toBe(false);
    expect(mock.destroyAttempts).toBe(2);

    // Cleanup failure preserves original create error and redacts SDK details.
    mock.destroyAttempts = 0;
    mock.destroyError = new Error('permission denied: sensitive SDK details');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(provider.instances.create({ name: 'leaky' })).rejects.toThrow(
        'readiness wait expired',
      );
      expect(mock.destroyAttempts).toBe(3);
      expect(warn.mock.calls[0][0]).toContain('leaky');
      expect(warn.mock.calls[0][0]).not.toContain('sensitive SDK details');
    } finally {
      warn.mockRestore();
    }
  });

  it('drains paginated listings and restores metadata and ports via config()', async () => {
    const makeListed = (name: string, hostPort: number, hostBind: string) => ({
      id: `id-${name}`,
      name,
      contextKind: 'local' as const,
      info: async () => ({ id: `id-${name}`, name, status: 'running', createdAt: '2026-08-15T00:00:00Z' }),
      config: async () => ({
        kind: 'local' as const,
        spec: {
          labels: { 'computesdk.metadata.owner': JSON.stringify('test') },
          network: { ports: [{ hostPort, guestPort: 3000, hostBind }] },
          lifecycle: { idleTimeoutSecs: 300 },
        },
      }),
    });
    mock.listPages.push(
      { sandboxes: [makeListed('one', 4101, '127.0.0.1')], nextCursor: '1' },
      { sandboxes: [makeListed('two', 4102, '192.0.2.20')] },
    );

    const sandboxes = await microsandbox({ backend: 'local' }).instances.list();
    expect(sandboxes.map((s) => s.instanceId)).toEqual(['one', 'two']);
    expect(await sandboxes[1].getUrl({ port: 3000 })).toBe('http://192.0.2.20:4102');
    expect(await sandboxes[0].getInfo()).toMatchObject({
      timeout: 300_000,
      metadata: { owner: 'test', backend: 'local' },
    });
  });

  it('runs local commands directly and streams output with timeout kill', async () => {
    const sandbox = await microsandbox({ backend: 'local' }).instances.create({ name: 'local-exec' });

    expect(await sandbox.runCommand('echo hello', { timeout: 5_000 })).toMatchObject({
      stdout: 'hello\n',
      exitCode: 0,
    });
    expect(mock.detachedLaunches).toBe(0);
    expect(mock.execCalls[0].options).toMatchObject({
      args: ['-c', 'echo hello'],
      timeoutMilliseconds: 5_000,
    });
    expect((await sandbox.runCommand('missing-command')).exitCode).toBe(127);

    mock.execTimeout = true;
    expect((await sandbox.runCommand('sleep 60', { timeout: 100 })).exitCode).toBe(124);

    mock.execTimeout = false;
    mock.execEvents.push(
      { kind: 'stdout', data: new TextEncoder().encode('out\n') },
      { kind: 'stderr', data: new TextEncoder().encode('err\n') },
      { kind: 'exited', code: 3 },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const streamed = await sandbox.runCommand('stream', {
      onStdout: (c) => stdout.push(c),
      onStderr: (c) => stderr.push(c),
    });
    expect(streamed).toMatchObject({ stdout: 'out\n', stderr: 'err\n', exitCode: 3 });
    expect(stdout).toEqual(['out\n']);
    expect(stderr).toEqual(['err\n']);

    mock.execEvents = [{ kind: 'exited', code: 0 }];
    mock.execEventDelayMs = 20;
    const timedOut = await sandbox.runCommand('sleep 60', { timeout: 5, onStdout: () => {} });
    expect(mock.execKilled).toBe(true);
    expect(timedOut.exitCode).toBe(124);
  });

  it('runs cloud commands directly over execWith with timeout, cwd, env, and background support', async () => {
    const sandbox = await microsandbox({ apiKey: 'key' }).instances.create({ name: 'cloud-exec' });

    const ok = await sandbox.runCommand('echo hello', {
      cwd: '/app',
      env: { FOO: 'bar' },
      timeout: 5_000,
    });
    expect(mock.detachedLaunches).toBe(0);
    expect(ok).toMatchObject({ stdout: 'hello\n', exitCode: 0 });
    expect(mock.execCalls[0]).toMatchObject({
      contextKind: 'remote',
      cmd: '/bin/sh',
      options: {
        args: ['-c', 'echo hello'],
        cwd: '/app',
        env: { FOO: 'bar' },
        timeoutMilliseconds: 5_000,
      },
    });

    expect((await sandbox.runCommand('missing-command')).exitCode).toBe(127);

    mock.execTimeout = true;
    expect((await sandbox.runCommand('sleep 60', { timeout: 100 })).exitCode).toBe(124);
    mock.execTimeout = false;

    await sandbox.runCommand('echo bg', { background: true });
    expect((mock.execCalls.at(-1)?.options.args as string[])[1]).toContain('nohup /bin/sh -c');
  });

  it('supports cloud pause/resume for persistent sandboxes and rejects ephemeral pause', async () => {
    const provider = microsandbox({ apiKey: 'key' });
    expect(provider.instances.pause).toEqual({ memory: false });

    const ephemeral = await provider.instances.create({ name: 'ephemeral-pause' });
    await expect(ephemeral.pause!()).rejects.toThrow(/ephemeral: false/);
    expect(mock.stopAttempts).toBe(0);

    const persistent = await provider.instances.create({ name: 'persistent-pause', ephemeral: false });
    await persistent.pause!();
    expect(mock.stopAttempts).toBe(1);
    expect(mock.sandboxes.get('persistent-pause')!.statusValue).toBe('stopped');
    expect((await persistent.getInfo()).status).toBe('stopped');

    await persistent.resume!();
    expect(mock.ensureRunningCalls).toBe(1);
    expect(mock.sandboxes.get('persistent-pause')!.statusValue).toBe('running');
  });

  it('runs local startProcess over Job API with chunked stdin, signals, read-only attach, and timeout', async () => {
    const sandbox = await microsandbox({ backend: 'local' }).instances.create({ name: 'job-box' });
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exited: { exitCode: number | null; signal: string | null } | undefined;

    const proc = await sandbox.startProcess('cat', {
      stdin: true,
      onStdout: (c) => stdout.push(c),
      onStderr: (c) => stderr.push(c),
      onExit: (info) => {
        exited = info;
      },
    });
    expect(proc.runtime).toBe('native');
    expect(proc.pid).toBe(4242);
    expect(await proc.status()).toMatchObject({ status: 'running', exitCode: null });

    await proc.write('a'.repeat(40_000));
    expect(mock.lastJob.stdinChunks.length).toBe(3);
    expect(Math.max(...mock.lastJob.stdinChunks.map((c: Uint8Array) => c.byteLength))).toBeLessThanOrEqual(
      16 * 1024,
    );
    await proc.closeStdin();
    expect(mock.lastJob.eofClosed).toBe(true);

    // Failed signal rolls back sentSignal; subsequent signal succeeds.
    mock.jobSignalError = new Error('signal failed');
    await expect(proc.kill('SIGKILL')).rejects.toThrow('signal failed');
    mock.jobSignalError = null;
    await proc.kill('SIGTERM');
    expect(mock.lastJob.signals).toEqual([15]);

    mock.lastJob.pushEvent({ type: 'output', value: { source: 'stdout', data: new TextEncoder().encode('ok\n') } });
    mock.lastJob.pushEvent({ type: 'output', value: { source: 'stderr', data: new TextEncoder().encode('warn\n') } });
    mock.lastJob.pushEvent({ type: 'completed', value: { pid: 4242, exitCode: 0, timedOut: false } });

    expect(await proc.wait()).toMatchObject({ stdout: 'ok\n', stderr: 'warn\n', exitCode: 0, signal: 'SIGTERM' });
    expect(stdout).toEqual(['ok\n']);
    expect(stderr).toEqual(['warn\n']);
    expect(exited).toEqual({ exitCode: 0, signal: 'SIGTERM' });

    // Without stdin: true, attaches read-only, rejects writes, and honors wait timeout.
    const ro = await sandbox.startProcess('sleep 60');
    expect(mock.lastJob.execOptions.stdin).toBe('null');
    expect(mock.lastJob.attachOptions.readOnly).toBe(true);
    await expect(ro.write('nope')).rejects.toThrow(/not started with stdin: true/);
    await expect(ro.wait({ timeout: 10 })).rejects.toThrow(/did not exit within 10ms/);
    mock.lastJob.pushEvent({ type: 'completed', value: { pid: 4242, exitCode: 0, timedOut: false } });
    await ro.wait();
  });

  it('supports local pause/resume and live full snapshots with CoW restore and idempotent delete', async () => {
    mock.liveSnapshotUnsupported = false;
    const provider = microsandbox({ backend: 'local', ports: [{ host: 4400, guest: 3000 }] });
    expect(provider.instances.pause).toEqual({ memory: true });
    expect(provider.snapshot?.capabilities).toEqual({
      scope: 'rootfs',
      memory: true,
      destroysSource: false,
      source: 'kept',
      fork: true,
      readiness: 'immediate',
    });

    const sandbox = await provider.instances.create({ name: 'live-src' });
    await sandbox.pause!();
    expect(mock.sandboxes.get('live-src')!.statusValue).toBe('paused');
    await sandbox.resume!();
    expect(mock.sandboxes.get('live-src')!.statusValue).toBe('running');

    const snap = await provider.snapshot!.create(sandbox.instanceId, { name: 'live-snap' });
    expect(snap.id).toBe('ref:live-snap');
    expect(snap.metadata.scope).toBe('full');
    expect(mock.stopAttempts).toBe(0);

    await provider.instances.create({
      name: 'restored-live',
      snapshotId: snap.id,
      directory: '/app',
      envs: { RESTORED: '1' },
      volumes: [{ volume: { name: 'cache' }, mountPath: '/cache', readOnly: true }],
    });
    expect(mock.created[1]).toMatchObject({
      snapshot: 'ref:live-snap',
      cowMemory: true,
      allowMissingResources: true,
      workdir: '/app',
      envs: { RESTORED: '1' },
      ports: [{ host: 4400, guest: 3000 }],
      volumes: [{ mountPath: '/cache', named: 'cache', readonly: true }],
    });

    expect((await provider.snapshot!.list({ instanceId: 'live-src' })).map((s) => s.id)).toEqual([
      'ref:live-snap',
    ]);
    await provider.snapshot!.delete(snap.id);
    expect(mock.removedCheckpoints).toEqual([{ ref: 'ref:live-snap', force: true }]);
    await expect(provider.snapshot!.delete(snap.id)).resolves.toBeUndefined();
  });

  it('supports live cloud disk snapshots on running ephemeral and persistent sources, falls back from scope: full hint, handles legacy stop fallback, and rejects stopped ephemeral sources', async () => {
    const provider = microsandbox({ apiKey: 'key' });
    expect(provider.snapshot?.capabilities).toEqual({
      scope: 'rootfs',
      memory: false,
      destroysSource: false,
      source: 'kept',
      excludes: ['/tmp'],
      fork: true,
      readiness: 'immediate',
    });

    const ephemeral = await provider.instances.create({ name: 'ephemeral-box' });
    const ephemeralSnap = await provider.snapshot!.create(ephemeral.instanceId, {
      name: 'ephemeral-live-snap',
    });
    expect(ephemeralSnap.metadata.scope).toBe('disk');
    expect(mock.liveSnapshotAttempts).toBe(0);
    expect(mock.stopAttempts).toBe(0);
    expect(mock.ensureRunningCalls).toBe(0);

    // Cloud treats scope: 'full' as a capture hint and takes a live disk snapshot.
    const hintFullSnap = await provider.snapshot!.create(ephemeral.instanceId, {
      name: 'hint-full-snap',
      scope: 'full',
    });
    expect(hintFullSnap.metadata.scope).toBe('disk');
    expect(mock.liveSnapshotAttempts).toBe(0);
    expect(mock.stopAttempts).toBe(0);
    expect(mock.ensureRunningCalls).toBe(0);

    const persistent = await provider.instances.create({ name: 'disk-src', ephemeral: false });
    const liveSnap = await provider.snapshot!.create(persistent.instanceId, { name: 'live-disk-snap' });
    expect(liveSnap.metadata.scope).toBe('disk');
    expect(mock.liveSnapshotAttempts).toBe(0);
    expect(mock.stopAttempts).toBe(0);
    expect(mock.ensureRunningCalls).toBe(0);

    // Stopped ephemeral cloud sandboxes cannot be snapshotted.
    mock.sandboxes.get(ephemeral.instanceId)!.statusValue = 'stopped';
    await expect(provider.snapshot!.create(ephemeral.instanceId)).rejects.toThrow(
      /stopped sandboxes require a persistent sandbox/i,
    );
    mock.sandboxes.get(ephemeral.instanceId)!.statusValue = 'running';

    // Legacy cloud backends that reject live capture fall back to stop/restart
    // for persistent sources and refuse without stopping ephemeral sources.
    mock.cloudLiveSnapshotUnsupported = true;
    await expect(provider.snapshot!.create(ephemeral.instanceId)).rejects.toThrow(
      /ephemeral.*ephemeral: false/,
    );
    expect(mock.stopAttempts).toBe(0);

    const fallbackSnap = await provider.snapshot!.create(persistent.instanceId, { name: 'disk-snap' });
    expect(fallbackSnap.metadata.scope).toBe('disk');
    expect(mock.stopAttempts).toBe(1);
    expect(mock.ensureRunningCalls).toBe(1);

    await provider.instances.create({ name: 'cloud-restored', snapshotId: ephemeralSnap.id });
    expect(mock.created.at(-1)?.allowMissingResources).toBeUndefined();
  });

  it('manages volumes with backend-aware quotas, validation, labels, limit, and idempotent delete', async () => {
    const localProvider = microsandbox({ backend: 'local' });
    const cloudProvider = microsandbox({ apiKey: 'key' });

    await localProvider.volume!.create({ name: 'local-dir', sizeBytes: 10 * 1024 * 1024, labels: { env: 'dev' } });
    await localProvider.volume!.create({ name: 'local-disk', kind: 'disk', sizeBytes: 64 * 1024 * 1024 });
    await cloudProvider.volume!.create({ name: 'cloud-dir', sizeBytes: 100 * 1024 * 1024 });

    expect(mock.volumes.get('local-dir')).toMatchObject({ kind: 'dir', quotaMib: 10, labels: { env: 'dev' } });
    expect(mock.volumes.get('local-disk')).toMatchObject({ kind: 'disk', sizeMib: 64 });
    expect(mock.volumes.get('cloud-dir')).toMatchObject({ kind: 'dir', quotaMib: 1024 });

    await expect(cloudProvider.volume!.create({ name: 'bad', kind: 'disk' })).rejects.toThrow(
      /only supported on backend: 'local'/i,
    );
    await expect(cloudProvider.volume!.create({ name: 'zero', sizeBytes: 0 })).rejects.toThrow(
      /positive finite number/i,
    );
    await expect(
      cloudProvider.instances.create({
        name: 'empty-mount',
        volumes: [{ volume: { name: '  ' }, mountPath: '/data' }],
      }),
    ).rejects.toThrow(/requires a volume name or id/i);

    expect(await localProvider.volume!.list({ limit: 2 })).toHaveLength(2);
    expect(await localProvider.volume!.get('missing')).toBeNull();

    // Volume get and delete work by provider-assigned ID as well as by name (including fresh context).
    const cloudVol = await cloudProvider.volume!.get('remote:vol-cloud-dir');
    expect(cloudVol).toMatchObject({ id: 'remote:vol-cloud-dir', name: 'cloud-dir' });
    await cloudProvider.volume!.delete(cloudVol!.id!);
    expect(mock.volumes.has('cloud-dir')).toBe(false);
    expect(mock.destroyedVolumes).toContain('remote:vol-cloud-dir');

    // Fresh provider instance without warm cache falls back to list() and destroys by ID.
    const freshVol = await cloudProvider.volume!.create({ name: 'fresh-id-vol' });
    const freshCloudProvider = microsandbox({ apiKey: 'key' });
    expect(await freshCloudProvider.volume!.get(freshVol.id!)).toMatchObject({ name: 'fresh-id-vol' });
    await freshCloudProvider.volume!.delete(freshVol.id!);
    expect(mock.volumes.has('fresh-id-vol')).toBe(false);

    await localProvider.volume!.delete('local-dir');
    await expect(localProvider.volume!.delete('local-dir')).resolves.toBeUndefined();
  });

  it('uses native filesystem with lazy parent creation, 2 MiB streamed chunks, and single-call file remove', async () => {
    const sandbox = await microsandbox({ backend: 'local' }).instances.create({ name: 'fs-box' });
    const fsOps = mock.sandboxes.get('fs-box')!.fsOps;

    // Missing parent is created lazily on ENOENT without an upfront exists() round trip.
    await sandbox.filesystem.writeFile('/workspace/sub/hello.txt', 'hello');
    expect(fsOps.existsCalls).toBe(0);
    expect(await sandbox.filesystem.readFile('/workspace/sub/hello.txt')).toBe('hello');
    expect(await sandbox.filesystem.exists('/workspace/sub/hello.txt')).toBe(true);
    expect(await sandbox.filesystem.readdir('/workspace/sub')).toEqual([
      { name: 'hello.txt', type: 'file', size: 5, modified: new Date(0) },
    ]);

    // Subsequent writes into an existing parent perform zero exists() calls.
    const existsBefore = fsOps.existsCalls;
    await sandbox.filesystem.writeFile('/workspace/sub/second.txt', 'two');
    expect(fsOps.existsCalls).toBe(existsBefore);

    // Payloads > 256 KiB stream in 2 MiB chunks (5 MiB => 3 chunks).
    await sandbox.filesystem.mkdir('/workspace');
    const payload = 'x'.repeat(5 * 1024 * 1024);
    await sandbox.filesystem.writeFile('/workspace/big.bin', payload);
    expect(fsOps.writes.filter((w: { path: string }) => w.path === '/workspace/big.bin')).toHaveLength(3);
    expect(await sandbox.filesystem.readFile('/workspace/big.bin')).toBe(payload);

    // Removing a file skips stat(); removing a directory falls back to removeDir().
    const statsBefore = fsOps.statCalls;
    await sandbox.filesystem.remove('/workspace/sub/hello.txt');
    expect(fsOps.statCalls).toBe(statsBefore);
    await expect(sandbox.filesystem.remove('/workspace/sub/hello.txt')).resolves.toBeUndefined();
    await sandbox.filesystem.remove('/workspace/sub');
    expect(await sandbox.filesystem.exists('/workspace/sub')).toBe(false);
  });
});
