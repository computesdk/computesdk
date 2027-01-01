import { describe, expect, it, vi } from 'vitest';
import { Codewire, CodewireError, Files, NotFoundError, TimeoutError } from '@codewire/sdk';
import type {
  CommandHandle,
  CommandRunOptions,
  PresetData,
  Sandbox,
  SandboxSession,
  SessionOutputPage,
} from '@codewire/sdk';
import { TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import { runProviderCrudTest, runProviderTestSuite } from '@computesdk/test-utils';
import { codewire } from '../index';
import { codewireMetadata } from '../metadata';
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  runCodewireCommand,
  startCodewireProcess,
  streamCodewireCommand,
  wrapCommandWithClosableStdin,
} from '../process';

const skipIntegration = !process.env.CODEWIRE_API_KEY;

runProviderTestSuite({
  name: 'codewire',
  provider: codewire({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  ports: [3000, 8080],
  skipIntegration,
  supportsPauseResume: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
});

runProviderCrudTest({
  name: 'codewire',
  provider: codewire({}),
  timeout: 120_000,
  skipIntegration,
});

describe('codewire size and capability declarations', () => {
  it('declares memory-preserving pause/resume, live rootfs+memory snapshots, templates, and standard sizes xs through 2xl', () => {
    const provider = codewire({});
    expect(provider.sandbox.pause).toEqual({ memory: true });
    expect(provider.snapshot?.capabilities).toEqual({
      scope: 'rootfs',
      memory: true,
      destroysSource: false,
      source: 'kept',
      fork: true,
      readiness: 'eventual',
    });
    expect(provider.template).toBeDefined();
    expect(typeof provider.template?.create).toBe('function');
    expect(typeof provider.template?.list).toBe('function');
    expect(typeof provider.template?.delete).toBe('function');
    expect(provider.sizes.resolve('sm')).toMatchObject({
      status: 'supported',
      resolved: { vcpus: 1, memoryMiB: 2048, diskMiB: 120 * 1024 },
    });
    expect(provider.sizes.resolve('xl')).toMatchObject({
      status: 'supported',
      resolved: { vcpus: 8, memoryMiB: 16384, diskMiB: 120 * 1024 },
    });
    expect(provider.sizes.resolve('3xl').status).toBe('unsupported');
  });
});

function createFakeSandbox(runImpl: (cmd: string | readonly string[], opts?: CommandRunOptions) => Promise<unknown>): Sandbox {
  return {
    id: 'env-test-1',
    commands: {
      run: vi.fn(runImpl),
    },
  } as unknown as Sandbox;
}

describe('codewire streaming command execution', () => {
  it('streams stdout and stderr chunks live and preserves non-zero exit codes', async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const sandbox = createFakeSandbox(async (_cmd, opts) => {
      opts?.onStdout?.('tick 1\n');
      opts?.onStderr?.('warn 1\n');
      opts?.onStdout?.('tick 2\n');
      return { exitCode: 3, stdout: 'tick 1\ntick 2\n', stderr: 'warn 1\n' };
    });

    const result = await streamCodewireCommand(sandbox, 'echo test', {
      cwd: '/workspace',
      env: { FOO: 'bar' },
      timeout: 5000,
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
    });

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('tick 1\ntick 2\n');
    expect(result.stderr).toBe('warn 1\n');
    expect(stdoutChunks.join('')).toBe(result.stdout);
    expect(stderrChunks.join('')).toBe(result.stderr);
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      ['sh', '-c', 'echo test'],
      expect.objectContaining({
        cwd: '/workspace',
        env: { FOO: 'bar' },
        timeout: 5,
      })
    );
  });

  it('returns TIMEOUT_EXIT_CODE with partial streamed output on TimeoutError', async () => {
    const stdoutChunks: string[] = [];

    const sandbox = createFakeSandbox(async (_cmd, opts) => {
      opts?.onStdout?.('starting\n');
      throw new TimeoutError('deadline exceeded');
    });

    const result = await streamCodewireCommand(sandbox, 'sleep 60', {
      timeout: 1500,
      onStdout: (c) => stdoutChunks.push(c),
    });

    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.stdout).toBe('starting\n');
    expect(stdoutChunks).toEqual(['starting\n']);
  });

  it('delegates foreground unary runCommand and detached background launch through SandboxCommands', async () => {
    const sandbox = createFakeSandbox(async (cmd) => {
      if (cmd[2]?.startsWith('nohup ')) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    });

    const fg = await runCodewireCommand(sandbox, 'echo ok');
    expect(fg.exitCode).toBe(0);
    expect(fg.stdout).toBe('ok\n');

    const bg = await runCodewireCommand(sandbox, 'sleep 60', { background: true });
    expect(bg.exitCode).toBe(0);
    expect(bg.stdout).toBe('');
    expect(sandbox.commands.run).toHaveBeenLastCalledWith(
      ['sh', '-c', 'nohup sh -c "sleep 60" >/dev/null 2>&1 </dev/null &'],
      expect.objectContaining({ timeout: 60 })
    );
  });

  it('catches HTTP 499 (Code.Canceled) on expired StreamExec timeout in runCodewireCommand', async () => {
    vi.useFakeTimers();
    try {
      const sandbox = createFakeSandbox(async () => {
        await new Promise((r) => setTimeout(r, 1500));
        throw new CodewireError(499, 'stream canceled');
      });

      const promise = runCodewireCommand(sandbox, 'sleep 60', { timeout: 1000 });
      await vi.advanceTimersByTimeAsync(1500);
      const result = await promise;
      expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('codewire startProcess over CommandHandle', () => {
  function createFakeCommandHandle(opts?: {
    sessionId?: string;
    initialState?: SandboxSession['state'];
    pages?: SessionOutputPage[];
    states?: Array<{ state: SandboxSession['state']; exitCode?: number }>;
  }) {
    const sentInputs: Array<string | Uint8Array> = [];
    let killed = false;
    let pageIdx = 0;
    let stateIdx = 0;
    const pages = opts?.pages ?? [];
    const states = opts?.states ?? [{ state: opts?.initialState ?? 'running' }];

    const handle = {
      sessionId: opts?.sessionId ?? 'sess-123',
      command: ['sh', '-c', 'test'],
      status: vi.fn(async (): Promise<SandboxSession> => {
        if (killed) {
          return {
            sessionId: opts?.sessionId ?? 'sess-123',
            state: 'stopped',
            command: ['sh', '-c', 'test'],
            workingDir: '/workspace',
            pty: false,
            outputStartOffset: 0n,
            outputEndOffset: 0n,
            statusMessage: '',
            name: '',
            cleanupUnknown: false,
            launchGeneration: 0n,
            endAfterDetachedSeconds: 0,
          };
        }
        const entry = states[Math.min(stateIdx, states.length - 1)]!;
        stateIdx += 1;
        return {
          sessionId: opts?.sessionId ?? 'sess-123',
          state: entry.state,
          exitCode: entry.exitCode,
          command: ['sh', '-c', 'test'],
          workingDir: '/workspace',
          pty: false,
          outputStartOffset: 0n,
          outputEndOffset: 0n,
          statusMessage: '',
          name: '',
          cleanupUnknown: false,
          launchGeneration: 0n,
          endAfterDetachedSeconds: 0,
        };
      }),
      readOutput: vi.fn(async (): Promise<SessionOutputPage> => {
        if (pageIdx < pages.length) {
          return pages[pageIdx++]!;
        }
        const end = pages.length > 0 ? pages[pages.length - 1]!.nextOffset : 0n;
        return {
          chunks: [],
          nextOffset: end,
          eof: false,
          retainedStartOffset: 0n,
          outputStartOffset: 0n,
          outputEndOffset: end,
          hasMore: false,
          truncated: false,
          historyGap: false,
        };
      }),
      sendStdin: vi.fn(async (data: string | Uint8Array) => {
        sentInputs.push(data);
      }),
      kill: vi.fn(async () => {
        killed = true;
      }),
      wait: vi.fn(),
    } as unknown as CommandHandle;

    return { handle, sentInputs };
  }

  it('streams output, encodes stdin writes + closeStdin EOF, and reports onExit', async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const onExit = vi.fn();

    const { handle, sentInputs } = createFakeCommandHandle({
      sessionId: 'sess-echo',
      pages: [
        {
          chunks: [
            {
              offset: 0n,
              nextOffset: 6n,
              stream: 'stdout',
              data: new TextEncoder().encode('hello\n'),
              text: 'hello\n',
            },
            {
              offset: 6n,
              nextOffset: 10n,
              stream: 'stderr',
              data: new TextEncoder().encode('err\n'),
              text: 'err\n',
            },
          ],
          nextOffset: 10n,
          eof: true,
          retainedStartOffset: 0n,
          outputStartOffset: 0n,
          outputEndOffset: 10n,
          hasMore: false,
          truncated: false,
          historyGap: false,
        },
      ],
      states: [
        { state: 'running' },
        { state: 'exited', exitCode: 0 },
      ],
    });

    const fifoWrites: string[] = [];
    const sandbox = createFakeSandbox(async (cmd, opts) => {
      if (opts?.background) {
        return handle;
      }
      fifoWrites.push(cmd[2] ?? '');
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const proc = await startCodewireProcess(sandbox, 'cat', {
      stdin: true,
      pollIntervalMs: 25,
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
      onExit,
    });

    expect(proc.runtime).toBe('native');
    expect(proc.jobId).toBe('sess-echo');
    expect(proc.pid).toBeNull();
    const firstCallCmd = (sandbox.commands.run as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string[];
    expect(firstCallCmd[0]).toBe('sh');
    expect(firstCallCmd[1]).toBe('-c');
    const fifoMatch = firstCallCmd[2]?.match(/_c="(\/tmp\/\.cw-in-[^"]+)"/);
    expect(fifoMatch).not.toBeNull();
    expect(firstCallCmd[2]).toBe(wrapCommandWithClosableStdin('cat', fifoMatch![1]!));

    await proc.write('hello\n');
    await proc.closeStdin();
    await expect(proc.write('after-close')).rejects.toThrow(/stdin is closed/);

    expect(fifoWrites).toHaveLength(2);
    expect(fifoWrites[0]).toContain(`"${Buffer.from('hello\n').toString('base64')}"`);
    expect(fifoWrites[1]).toContain('"."');
    expect(sentInputs).toEqual([]);

    const result = await proc.wait({ timeout: 5000 });
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe('hello\n');
    expect(result.stderr).toBe('err\n');
    expect(stdoutChunks).toEqual(['hello\n']);
    expect(stderrChunks).toEqual(['err\n']);
    expect(onExit).toHaveBeenCalledWith({ exitCode: 0, signal: null });

    const finalStatus = await proc.status();
    expect(finalStatus).toEqual({
      status: 'exited',
      exitCode: 0,
      signal: null,
      stdout: 'hello\n',
      stderr: 'err\n',
    });
  });

  it('rejects stdin writes when started without stdin: true and reports signal on kill()', async () => {
    const { handle } = createFakeCommandHandle({
      sessionId: 'sess-sleep',
      states: [{ state: 'running' }],
    });

    const sandbox = createFakeSandbox(async () => handle);
    const proc = await startCodewireProcess(sandbox, 'sleep 60', {
      pollIntervalMs: 25,
    });

    await expect(proc.write('nope')).rejects.toThrow(/not started with stdin: true/);

    const runningStatus = await proc.status();
    expect(runningStatus.status).toBe('running');

    await proc.kill('SIGKILL');
    const result = await proc.wait({ timeout: 5000 });
    expect(handle.kill).toHaveBeenCalledTimes(1);
    expect(result.signal).toBe('SIGTERM');
    expect(result.exitCode).toBe(143);
  });

  it('rejects wait() when timeout elapses before process exits', async () => {
    const { handle } = createFakeCommandHandle({
      sessionId: 'sess-hang',
      states: [{ state: 'running' }],
    });

    const sandbox = createFakeSandbox(async () => handle);
    const proc = await startCodewireProcess(sandbox, 'sleep 60', {
      pollIntervalMs: 25,
    });

    await expect(proc.wait({ timeout: 60 })).rejects.toThrow(/did not exit within 60ms/);
    await proc.kill();
    await proc.wait({ timeout: 5000 });
  });
});

describe('codewire template API backed by presets', () => {
  it('creates, lists (with limit), and deletes templates via client.presets', async () => {
    const samplePreset: PresetData = {
      id: 'preset-1',
      org_id: 'org-1',
      name: 'Node 22 Dev',
      slug: 'node-22-dev',
      description: 'Node 22 workspace',
      official: false,
      build_status: 'ready',
      created_at: '2026-01-01T00:00:00.000Z',
      default_ttl_seconds: 1800,
      project_spec: {
        schema_version: 1,
        working_directory: '/workspace',
        image: 'node:22',
      },
    };

    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const presetsProto = Object.getPrototypeOf(probe.presets) as typeof probe.presets;
    probe.close();

    const createSpy = vi.spyOn(presetsProto, 'create').mockResolvedValue(samplePreset);
    const listSpy = vi.spyOn(presetsProto, 'list').mockResolvedValue([
      samplePreset,
      { ...samplePreset, id: 'preset-2', name: 'Python 3.12' },
    ]);
    const deleteSpy = vi.spyOn(presetsProto, 'delete').mockImplementation(async (id: string) => {
      if (id === 'missing') {
        throw new NotFoundError('preset not found');
      }
    });

    const provider = codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });

    try {
      const created = await provider.template!.create({
        name: 'Node 22 Dev',
        description: 'Node 22 workspace',
        image: 'node:22',
        slug: 'node-22-dev',
        defaultTtlSeconds: 1800,
      } as Parameters<NonNullable<typeof provider.template>['create']>[0]);

      expect(createSpy).toHaveBeenCalledWith({
        name: 'Node 22 Dev',
        slug: 'node-22-dev',
        description: 'Node 22 workspace',
        default_ttl_seconds: 1800,
        project_spec: {
          schema_version: 1,
          working_directory: '/workspace',
          image: 'node:22',
        },
      });
      expect(created).toMatchObject({
        id: 'preset-1',
        name: 'Node 22 Dev',
        provider: 'codewire',
        image: 'node:22',
        slug: 'node-22-dev',
        official: false,
        buildStatus: 'ready',
      });

      const limited = await provider.template!.list({ limit: 1 });
      expect(limited).toHaveLength(1);
      expect(limited[0]?.id).toBe('preset-1');

      const empty = await provider.template!.list({ limit: 0 });
      expect(empty).toEqual([]);

      await provider.template!.delete('preset-1');
      expect(deleteSpy).toHaveBeenCalledWith('preset-1');

      // 404 delete is idempotent
      await expect(provider.template!.delete('missing')).resolves.toBeUndefined();

      await expect(provider.template!.create({ name: '   ' })).rejects.toThrow(/name is required/);
    } finally {
      createSpy.mockRestore();
      listSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });
});

describe('codewire @codewire/sdk@0.2.0 typed method wiring', () => {
  it('uses typed SDK methods for gvisor/snapshot create, pause/resume, and workspace exists', async () => {
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const sandboxesProto = Object.getPrototypeOf(probe.sandboxes) as typeof probe.sandboxes;
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();

    const fakeEnv = {
      id: 'env-gvisor-1',
      isolation_tier: 'gvisor',
      state: 'running',
      created_at: '2026-01-01T00:00:00.000Z',
      cpu_millicores: 2000,
      memory_mb: 4096,
      disk_gb: 120,
      files: Object.assign(Object.create(Files.prototype) as Files, {
        exists: vi.fn(async (p: string) => p === '/workspace/present.txt'),
      }),
    };
    const fakeSandbox = {
      id: 'env-gvisor-1',
      state: 'running',
      environment: fakeEnv,
      waitReady: vi.fn(async () => {}),
    } as unknown as Sandbox;

    const createSpy = vi.spyOn(sandboxesProto, 'create').mockResolvedValue(fakeSandbox);
    const suspendSpy = vi.spyOn(environmentsProto, 'suspend').mockResolvedValue(undefined);
    const resumeSpy = vi.spyOn(environmentsProto, 'resume').mockResolvedValue(undefined);

    const provider = codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });

    try {
      const instance = await provider.instances.create({
        isolationTier: 'gvisor',
        snapshotId: 'snap-1',
      });

      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          isolationTier: 'gvisor',
          snapshot: 'snap-1',
          wait: false,
        })
      );
      expect(instance.processRuntime).toEqual({ streaming: 'native', processes: 'native' });

      await instance.pause!();
      expect(suspendSpy).toHaveBeenCalledWith('env-gvisor-1');

      await instance.resume!();
      expect(resumeSpy).toHaveBeenCalledWith('env-gvisor-1');

      expect(await instance.filesystem.exists('/workspace/present.txt')).toBe(true);
      expect(await instance.filesystem.exists('missing.txt')).toBe(false);
      expect(fakeEnv.files.exists).toHaveBeenCalledWith('/workspace/present.txt');
      expect(fakeEnv.files.exists).toHaveBeenCalledWith('/workspace/missing.txt');
    } finally {
      createSpy.mockRestore();
      suspendSpy.mockRestore();
      resumeSpy.mockRestore();
    }
  });
});

describe('codewire context cache and snapshot delete retries', () => {
  it('caches organization discovery across separate codewire() instances and evicts on failure', async () => {
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const orgsProto = Object.getPrototypeOf(probe.organizations) as typeof probe.organizations;
    const snapshotsProto = Object.getPrototypeOf(probe.snapshots) as typeof probe.snapshots;
    probe.close();

    const prevOrg = process.env.CODEWIRE_ORGANIZATION_ID;
    const prevShortOrg = process.env.CODEWIRE_ORG_ID;
    delete process.env.CODEWIRE_ORGANIZATION_ID;
    delete process.env.CODEWIRE_ORG_ID;

    let listOrgCalls = 0;
    let listSnapCalls = 0;
    const listOrgSpy = vi.spyOn(orgsProto, 'list').mockImplementation(async () => {
      listOrgCalls += 1;
      return [{ id: 'org-cached-1', name: 'Cached', slug: 'cached' }];
    });
    const listSnapSpy = vi.spyOn(snapshotsProto, 'list').mockImplementation(async () => {
      listSnapCalls += 1;
      return [];
    });

    try {
      const p1 = codewire({
        apiKey: 'cw_cache_test_key_1',
        apiUrl: 'https://cache-test.example.invalid',
      });
      const p2 = codewire({
        apiKey: 'cw_cache_test_key_1',
        apiUrl: 'https://cache-test.example.invalid',
      });

      await p1.snapshot!.list();
      await p2.snapshot!.list();

      expect(listOrgCalls).toBe(1);
      expect(listSnapCalls).toBe(2);

      // Transient discovery failure must not poison the cache for subsequent calls.
      let failOnce = true;
      let retryOrgCalls = 0;
      listOrgSpy.mockImplementation(async () => {
        retryOrgCalls += 1;
        if (failOnce) {
          failOnce = false;
          throw new CodewireError(503, 'temporary unavailable');
        }
        return [{ id: 'org-recovered', name: 'Recovered', slug: 'recovered' }];
      });

      const pFail = codewire({
        apiKey: 'cw_cache_test_key_retry',
        apiUrl: 'https://cache-retry.example.invalid',
      });
      await expect(pFail.snapshot!.list()).rejects.toThrow(/temporary unavailable/);

      const pRecover = codewire({
        apiKey: 'cw_cache_test_key_retry',
        apiUrl: 'https://cache-retry.example.invalid',
      });
      await expect(pRecover.snapshot!.list()).resolves.toEqual([]);
      expect(retryOrgCalls).toBe(2);
    } finally {
      listOrgSpy.mockRestore();
      listSnapSpy.mockRestore();
      if (prevOrg !== undefined) process.env.CODEWIRE_ORGANIZATION_ID = prevOrg;
      if (prevShortOrg !== undefined) process.env.CODEWIRE_ORG_ID = prevShortOrg;
    }
  });

  it('retries snapshot.delete on 409 SNAPSHOT_IN_USE and 400 invalid_state, and does not retry 500 errors', async () => {
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const snapshotsProto = Object.getPrototypeOf(probe.snapshots) as typeof probe.snapshots;
    probe.close();

    let attempts = 0;
    const deleteSpy = vi.spyOn(snapshotsProto, 'delete').mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new CodewireError(409, 'SNAPSHOT_IN_USE', 'snapshot_in_use');
      }
      if (attempts === 2) {
        throw new CodewireError(400, 'snapshot is capturing (invalid_state)', 'invalid_state');
      }
    });

    try {
      const provider = codewire({
        apiKey: 'cw_snap_retry_key',
        organizationId: 'org-snap-retry',
        apiUrl: 'https://snap-retry.example.invalid',
      });

      await provider.snapshot!.delete('snap-in-use-1');
      expect(attempts).toBe(3);

      // Non-retryable 500 error fails on first attempt.
      let errAttempts = 0;
      deleteSpy.mockImplementation(async () => {
        errAttempts += 1;
        throw new CodewireError(500, 'boom');
      });

      await expect(provider.snapshot!.delete('snap-boom')).rejects.toThrow(/boom/);
      expect(errAttempts).toBe(1);
    } finally {
      deleteSpy.mockRestore();
    }
  });

  it('polls snapshot.waitUntilReady at 75ms for 2s then backs off to 250ms until ready', async () => {
    vi.useFakeTimers();
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const snapshotsProto = Object.getPrototypeOf(probe.snapshots) as typeof probe.snapshots;
    probe.close();

    let pollCount = 0;
    let ready = false;
    const getSpy = vi.spyOn(snapshotsProto, 'get').mockImplementation(async (snapshotId: string) => {
      pollCount += 1;
      return {
        id: snapshotId,
        orgId: 'org-snap-poll',
        name: 'snap',
        sourceEnvironmentId: 'env-1',
        state: ready ? 'ready' : 'capturing',
        hasLiveCheckpoint: false,
      };
    });

    try {
      const provider = codewire({
        apiKey: 'cw_snap_poll_key',
        organizationId: 'org-snap-poll',
        apiUrl: 'https://snap-poll.example.invalid',
      });

      const waitPromise = provider.snapshot!.waitUntilReady!('snap-fast-poll', { timeoutMs: 10_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(74);
      expect(pollCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(2);

      await vi.advanceTimersByTimeAsync(75);
      expect(pollCount).toBe(3);

      // Advance past the 2s fast window (27 * 75ms = 2025ms total elapsed):
      // the poll at t=2025ms sees elapsed >= 2000ms and schedules a 250ms backoff.
      await vi.advanceTimersByTimeAsync(25 * 75);
      const countAtBackoffStart = pollCount;
      expect(countAtBackoffStart).toBe(28);

      await vi.advanceTimersByTimeAsync(249);
      expect(pollCount).toBe(countAtBackoffStart);

      ready = true;
      await vi.advanceTimersByTimeAsync(1);
      await waitPromise;
      expect(pollCount).toBe(countAtBackoffStart + 1);
    } finally {
      getSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('codewire native FileService upload and remove wiring', () => {
  it('delegates >64 MiB workspace writeFile directly to environments.uploadFile without shell cat/rm', async () => {
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const sandboxesProto = Object.getPrototypeOf(probe.sandboxes) as typeof probe.sandboxes;
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();

    const commandsRun = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const fakeEnv = {
      id: 'env-upload-1',
      isolation_tier: 'standard',
      state: 'running',
      created_at: '2026-01-01T00:00:00.000Z',
      files: Object.create(Files.prototype) as Files,
    };
    const fakeSandbox = {
      id: 'env-upload-1',
      state: 'running',
      environment: fakeEnv,
      commands: { run: commandsRun },
      waitReady: vi.fn(async () => {}),
    } as unknown as Sandbox;

    const createSpy = vi.spyOn(sandboxesProto, 'create').mockResolvedValue(fakeSandbox);
    const uploadSpy = vi.spyOn(environmentsProto, 'uploadFile').mockResolvedValue(undefined);
    const execSpy = vi.spyOn(environmentsProto, 'exec');

    const provider = codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });

    try {
      const instance = await provider.instances.create();
      const largeSize = 64 * 1024 * 1024 + 16;
      const largeContent = 'x'.repeat(largeSize);

      await instance.filesystem.writeFile('/workspace/large.bin', largeContent);

      expect(uploadSpy).toHaveBeenCalledTimes(1);
      const [envId, bytes, remotePath] = uploadSpy.mock.calls[0]!;
      expect(envId).toBe('env-upload-1');
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.byteLength).toBe(largeSize);
      expect(remotePath).toBe('/workspace/large.bin');
      expect(commandsRun).not.toHaveBeenCalled();
      expect(execSpy).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
      uploadSpy.mockRestore();
      execSpy.mockRestore();
    }
  });

  it('routes all filesystem methods (including /tmp paths) through native FileService RPCs', async () => {
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const sandboxesProto = Object.getPrototypeOf(probe.sandboxes) as typeof probe.sandboxes;
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();

    const removeMock = vi.fn(async () => {});
    const mkdirMock = vi.fn(async () => '/tmp/sub');
    const existsMock = vi.fn(async () => true);
    const commandsRun = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const fakeEnv = {
      id: 'env-remove-1',
      isolation_tier: 'standard',
      state: 'running',
      created_at: '2026-01-01T00:00:00.000Z',
      files: Object.assign(Object.create(Files.prototype) as Files, {
        remove: removeMock,
        mkdir: mkdirMock,
        exists: existsMock,
      }),
    };
    const fakeSandbox = {
      id: 'env-remove-1',
      state: 'running',
      environment: fakeEnv,
      commands: { run: commandsRun },
      waitReady: vi.fn(async () => {}),
    } as unknown as Sandbox;

    const createSpy = vi.spyOn(sandboxesProto, 'create').mockResolvedValue(fakeSandbox);
    const uploadSpy = vi.spyOn(environmentsProto, 'uploadFile').mockResolvedValue(undefined);
    const downloadSpy = vi
      .spyOn(environmentsProto, 'downloadFile')
      .mockResolvedValue(new TextEncoder().encode('hello').buffer);
    const listFilesSpy = vi.spyOn(environmentsProto, 'listFiles').mockResolvedValue([]);

    const provider = codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });

    try {
      const instance = await provider.instances.create();

      await instance.filesystem.mkdir('/tmp/sub');
      expect(mkdirMock).toHaveBeenCalledWith('/tmp/sub', { parents: true });

      await instance.filesystem.writeFile('/tmp/sub/big.txt', 'a'.repeat(128 * 1024));
      expect(uploadSpy).toHaveBeenCalledWith('env-remove-1', expect.any(Uint8Array), '/tmp/sub/big.txt');

      expect(await instance.filesystem.readFile('/tmp/sub/big.txt')).toBe('hello');
      expect(downloadSpy).toHaveBeenCalledWith('env-remove-1', '/tmp/sub/big.txt');

      expect(await instance.filesystem.readdir('/tmp/sub')).toEqual([]);
      expect(listFilesSpy).toHaveBeenCalledWith('env-remove-1', '/tmp/sub');

      expect(await instance.filesystem.exists('/tmp/sub/big.txt')).toBe(true);
      expect(existsMock).toHaveBeenCalledWith('/tmp/sub/big.txt');

      await instance.filesystem.remove('/workspace/foo.txt');
      await instance.filesystem.remove('nested/dir');
      await instance.filesystem.remove('/tmp/outside.txt');
      expect(removeMock).toHaveBeenCalledTimes(3);
      expect(removeMock).toHaveBeenNthCalledWith(1, '/workspace/foo.txt', {
        recursive: true,
        force: true,
      });
      expect(removeMock).toHaveBeenNthCalledWith(2, '/workspace/nested/dir', {
        recursive: true,
        force: true,
      });
      expect(removeMock).toHaveBeenNthCalledWith(3, '/tmp/outside.txt', {
        recursive: true,
        force: true,
      });
      expect(commandsRun).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
      uploadSpy.mockRestore();
      downloadSpy.mockRestore();
      listFilesSpy.mockRestore();
    }
  });

  it('dispatches concurrent writeFile calls in parallel via UploadFile without 2-slot serialization', async () => {
    const probe = new Codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });
    const sandboxesProto = Object.getPrototypeOf(probe.sandboxes) as typeof probe.sandboxes;
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();

    const fakeEnv = {
      id: 'env-conc-1',
      isolation_tier: 'standard',
      state: 'running',
      created_at: '2026-01-01T00:00:00.000Z',
      files: Object.create(Files.prototype) as Files,
    };
    const fakeSandbox = {
      id: 'env-conc-1',
      state: 'running',
      environment: fakeEnv,
      commands: { run: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) },
      waitReady: vi.fn(async () => {}),
    } as unknown as Sandbox;

    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    const createSpy = vi.spyOn(sandboxesProto, 'create').mockResolvedValue(fakeSandbox);
    const uploadSpy = vi.spyOn(environmentsProto, 'uploadFile').mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      inFlight -= 1;
    });

    const provider = codewire({
      apiKey: 'cw_test_key',
      organizationId: 'org-1',
      apiUrl: 'https://example.invalid',
    });

    try {
      const instance = await provider.instances.create();
      const writes = Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          instance.filesystem.writeFile(i % 2 === 0 ? `/workspace/c-${i}.txt` : `/tmp/c-${i}.txt`, `payload-${i}`)
        )
      );
      await vi.waitFor(() => expect(resolvers.length).toBe(6));
      expect(maxInFlight).toBe(6);
      for (const resolve of resolvers) resolve();
      await writes;
      expect(uploadSpy).toHaveBeenCalledTimes(6);
    } finally {
      createSpy.mockRestore();
      uploadSpy.mockRestore();
    }
  });
});

describe.skipIf(skipIntegration)(
  'codewire live FileService non-workspace paths and concurrent writes',
  () => {
    it(
      'supports mkdir, writeFile, exists, readFile, readdir, remove on /tmp and 8-way concurrent Promise.all writeFile',
      async () => {
        const provider = codewire({});
        const sandbox = await provider.sandbox.create();
        const tmpBase = `/tmp/csdk-fs-${Date.now()}`;
        try {
          // 1. Non-workspace paths (/tmp) through native FileService
          await sandbox.filesystem.mkdir(`${tmpBase}/nested`);
          await sandbox.filesystem.writeFile(`${tmpBase}/nested/hello.txt`, 'outside-workspace-ok');
          expect(await sandbox.filesystem.exists(`${tmpBase}/nested/hello.txt`)).toBe(true);
          expect(await sandbox.filesystem.readFile(`${tmpBase}/nested/hello.txt`)).toBe('outside-workspace-ok');
          const entries = await sandbox.filesystem.readdir(`${tmpBase}/nested`);
          expect(entries.some((e) => e.name === 'hello.txt' && e.type === 'file')).toBe(true);

          // 2. 8-way concurrent Promise.all writeFile across /workspace and /tmp (no resource_exhausted)
          const count = 8;
          await Promise.all(
            Array.from({ length: count }, (_, i) => {
              const target = i % 2 === 0 ? `/workspace/conc-${i}.txt` : `${tmpBase}/conc-${i}.txt`;
              return sandbox.filesystem.writeFile(target, `concurrent-payload-${i}`);
            })
          );
          const readbacks = await Promise.all(
            Array.from({ length: count }, (_, i) => {
              const target = i % 2 === 0 ? `/workspace/conc-${i}.txt` : `${tmpBase}/conc-${i}.txt`;
              return sandbox.filesystem.readFile(target);
            })
          );
          for (let i = 0; i < count; i += 1) {
            expect(readbacks[i]).toBe(`concurrent-payload-${i}`);
          }

          await sandbox.filesystem.remove(tmpBase);
          expect(await sandbox.filesystem.exists(tmpBase)).toBe(false);
        } finally {
          await sandbox.destroy();
        }
      },
      120_000
    );
  }
);

describe('codewire lifetime', () => {
  const NOW = Date.parse('2026-06-01T12:00:00.000Z');

  async function setup(envData: Record<string, unknown>, createOptions: Record<string, unknown> = {}) {
    const probe = new Codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' });
    const sandboxesProto = Object.getPrototypeOf(probe.sandboxes) as typeof probe.sandboxes;
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();

    const fakeEnv = { id: 'env-1', isolation_tier: 'standard', state: 'running', created_at: '2026-06-01T11:00:00.000Z' };
    const fakeSandbox = { id: 'env-1', state: 'running', environment: fakeEnv, waitReady: vi.fn(async () => {}) } as unknown as Sandbox;
    const extendTtl = vi.fn(async (_s: number) => {});
    const sandboxCreate = vi.spyOn(sandboxesProto, 'create').mockResolvedValue(fakeSandbox);
    const environmentCreate = vi.spyOn(environmentsProto, 'create').mockResolvedValue({ ...fakeEnv, waitReady: vi.fn(async () => {}) } as never);
    const spies = [
      sandboxCreate,
      environmentCreate,
      vi.spyOn(environmentsProto, 'get').mockImplementation(async () => ({ ...fakeEnv, ...envData, extendTtl }) as never),
    ];
    const provider = codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' });
    const instance = await provider.instances.create(createOptions as never);
    return { provider, instance, extendTtl, sandboxCreate, environmentCreate, restore: () => spies.forEach((s) => s.mockRestore()) };
  }

  it('declares unbounded with a one-hour default, extendable', () => {
    expect(codewire({}).instances.lifetime).toEqual({ unbounded: true, defaultMs: 3_600_000, extendable: true });
    expect(codewireMetadata().sandbox.lifetime).toEqual({ unbounded: true, defaultMs: 3_600_000, extendable: true });
  });

  it('declares an unknown command limit with the adapter default exec deadline', () => {
    expect(codewire({}).instances.commandLimit).toEqual({ unknown: true, defaultMs: DEFAULT_EXEC_TIMEOUT_MS });
    expect(codewireMetadata().sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 60_000 });
  });

  it.each([
    [undefined, 3600],
    [1_500, 60],
    [90_500, 91],
    [72 * 3_600_000, 259_200],
  ])('sends timeout %s as a %s-second TTL and reports it in getInfo', async (timeout, ttl) => {
    const { instance, sandboxCreate, restore } = await setup({}, timeout === undefined ? {} : { timeout });
    try {
      expect(sandboxCreate).toHaveBeenCalledWith(expect.objectContaining({ timeout: ttl }));
      expect((await instance.getInfo()).timeout).toBe(ttl * 1000);
    } finally {
      restore();
    }
  });

  it('does not use the lifetime as the readiness deadline and cleans up orphaned VMs on waitReady timeout', async () => {
    const probe = new Codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' });
    const sandboxesProto = Object.getPrototypeOf(probe.sandboxes) as typeof probe.sandboxes;
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();
    const waitReady = vi.fn(async () => {});
    const spy = vi.spyOn(sandboxesProto, 'create').mockResolvedValue({ id: 'env-1', state: 'starting', environment: { id: 'env-1' }, waitReady } as never);
    const deleteSpy = vi.spyOn(environmentsProto, 'delete').mockResolvedValue(undefined);
    try {
      await codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' }).instances.create({ timeout: 72 * 3_600_000 });
      expect(waitReady).toHaveBeenCalledWith({ timeout: 300_000, interval: 250 });

      await codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' }).instances.create({ snapshotId: 'snap-1' });
      expect(waitReady).toHaveBeenLastCalledWith({ timeout: 600_000, interval: 250 });

      await codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid', readyTimeoutMs: 420_000 }).instances.create();
      expect(waitReady).toHaveBeenLastCalledWith({ timeout: 420_000, interval: 250 });

      waitReady.mockRejectedValueOnce(new TimeoutError('waitReady timed out'));
      await expect(
        codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' }).instances.create()
      ).rejects.toThrow(/waitReady timed out/);
      expect(deleteSpy).toHaveBeenCalledWith('env-1');
    } finally {
      spy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it('destroy treats 400 invalid_state as idempotent and retries transient 5xx, and getInfo refreshes from server', async () => {
    const probe = new Codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' });
    const environmentsProto = Object.getPrototypeOf(probe.environments) as typeof probe.environments;
    probe.close();

    let attempts = 0;
    const deleteSpy = vi.spyOn(environmentsProto, 'delete').mockImplementation(async (id: string) => {
      attempts += 1;
      if (id === 'env-invalid-state') {
        throw new CodewireError(400, 'environment already destroying (invalid_state)', 'invalid_state');
      }
      if (id === 'env-in-progress') {
        throw new CodewireError(409, 'environment destruction is in progress');
      }
      if (id === 'env-5xx' && attempts < 3) {
        throw new CodewireError(500, 'cleanup_failed');
      }
    });

    const { instance, restore } = await setup({ state: 'stopped' });
    try {
      const provider = codewire({ apiKey: 'cw_test_key', organizationId: 'org-1', apiUrl: 'https://example.invalid' });
      await expect(provider.instances.destroy('env-invalid-state')).resolves.toBeUndefined();
      await expect(provider.instances.destroy('env-in-progress')).resolves.toBeUndefined();

      attempts = 0;
      await expect(provider.instances.destroy('env-5xx')).resolves.toBeUndefined();
      expect(attempts).toBe(3);

      const info = await instance.getInfo();
      expect(info.status).toBe('stopped');
    } finally {
      deleteSpy.mockRestore();
      restore();
    }
  });

  it('sends the TTL as ttl_seconds on the ports and snapshot-restore path', async () => {
    const { environmentCreate, restore } = await setup({}, { timeout: 48 * 3_600_000, ports: [3000], snapshotId: 'snap-1' });
    try {
      expect(environmentCreate).toHaveBeenCalledWith(expect.objectContaining({ ttl_seconds: 172_800, source_snapshot_id: 'snap-1' }));
    } finally {
      restore();
    }
  });

  it('moves the deadline ms later, in whole seconds of at least 60', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const { instance, extendTtl, restore } = await setup({ ttl_seconds: 3600, shutdown_at: new Date(NOW + 600_000).toISOString() });
    try {
      await instance.extendLifetime!(1_800_500);
      expect(extendTtl).toHaveBeenLastCalledWith(1801);
      await instance.extendLifetime!(10_000);
      expect(extendTtl).toHaveBeenLastCalledWith(60);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('reports shutdown_at as getExpiresAt, and extend adds ms to it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const { instance, extendTtl, restore } = await setup({ ttl_seconds: 3600, shutdown_at: new Date(NOW + 600_000).toISOString() });
    try {
      const end = await instance.getExpiresAt!();
      expect(end).toEqual(new Date(NOW + 600_000));
      await instance.extendLifetime!(120_000);
      // extendTtl adds to shutdown_at, so the new deadline is getExpiresAt + ms.
      expect(end!.getTime() + extendTtl.mock.calls[0][0] * 1000).toBe(end!.getTime() + 120_000);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('getExpiresAt is null with no TTL and throws when shutdown_at is missing', async () => {
    const none = await setup({});
    try {
      expect(await none.instance.getExpiresAt!()).toBeNull();
    } finally {
      none.restore();
    }
    const unknown = await setup({ ttl_seconds: 3600 });
    try {
      await expect(unknown.instance.getExpiresAt!()).rejects.toThrow(/shutdown_at/);
    } finally {
      unknown.restore();
    }
  });

  it('never shortens a deadline further out than ms', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const { instance, extendTtl, restore } = await setup({ ttl_seconds: 86_400, shutdown_at: new Date(NOW + 20 * 3_600_000).toISOString() });
    try {
      await instance.extendLifetime!(300_000);
      expect(extendTtl.mock.calls).toEqual([[300]]);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('counts a deadline already passed from now', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const { instance, extendTtl, restore } = await setup({ ttl_seconds: 3600, shutdown_at: new Date(NOW - 120_000).toISOString() });
    try {
      await instance.extendLifetime!(600_000);
      expect(extendTtl.mock.calls).toEqual([[720]]);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('splits an addition over 24 hours into calls of at most 86400 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const { instance, extendTtl, restore } = await setup({ ttl_seconds: 3600, shutdown_at: new Date(NOW).toISOString() });
    try {
      await instance.extendLifetime!(2 * 86_400_000 + 30_000);
      expect(extendTtl.mock.calls).toEqual([[86_400], [86_400], [60]]);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it('adds ms when the deadline is unknown, and nothing when there is no TTL', async () => {
    const unknown = await setup({ ttl_seconds: 3600 });
    try {
      await unknown.instance.extendLifetime!(600_000);
      expect(unknown.extendTtl).toHaveBeenLastCalledWith(600);
    } finally {
      unknown.restore();
    }
    const none = await setup({});
    try {
      await none.instance.extendLifetime!(600_000);
      expect(none.extendTtl).not.toHaveBeenCalled();
    } finally {
      none.restore();
    }
  });
});
