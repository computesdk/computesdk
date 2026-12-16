import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunCloudError } from '@run-cloud/sdk';
import { runCloud } from '../index';

const clientOptions: Array<Record<string, unknown>> = [];
const createMock = vi.fn();
const getMock = vi.fn();
const listMock = vi.fn();
const execMock = vi.fn();
const readFileMock = vi.fn();
const writeFileMock = vi.fn();
const pauseMock = vi.fn();
const resumeMock = vi.fn();
const destroyMock = vi.fn();
const setTimeoutMock = vi.fn();
const openTunnelMock = vi.fn();
const closeTunnelMock = vi.fn();
const createSnapshotMock = vi.fn();
const listSnapshotsMock = vi.fn();
const deleteSnapshotMock = vi.fn();
const restoreSnapshotMock = vi.fn();

vi.mock('@run-cloud/sdk', () => {
  class MockRunCloudError extends Error {
    readonly status: number;
    readonly detail: string;

    constructor(status: number, detail: string) {
      super(`run.cloud API ${status}: ${detail}`);
      this.status = status;
      this.detail = detail;
    }
  }

  class MockClient {
    readonly sandboxes = {
      create: createMock,
      get: getMock,
      list: listMock,
      exec: execMock,
      readFile: readFileMock,
      writeFile: writeFileMock,
      pause: pauseMock,
      resume: resumeMock,
      destroy: destroyMock,
      setTimeout: setTimeoutMock,
      openTunnel: openTunnelMock,
      closeTunnel: closeTunnelMock,
      snapshot: createSnapshotMock,
    };

    readonly snapshots = {
      list: listSnapshotsMock,
      delete: deleteSnapshotMock,
      restore: restoreSnapshotMock,
    };

    constructor(options: Record<string, unknown>) {
      clientOptions.push(options);
    }
  }

  return {
    Client: MockClient,
    RunCloudError: MockRunCloudError,
  };
});

function nativeTunnel(overrides: Record<string, unknown> = {}) {
  const hostname = `${'a'.repeat(32)}-tunnel.run.cloud`;
  return {
    id: 'tunnel_123',
    sandboxId: 'sbx_123',
    hostname,
    url: `https://${hostname}`,
    port: 3000,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    createdAt: '2026-07-28T10:00:00.000Z',
    ...overrides,
  };
}

function nativeSandbox(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sbx_123',
    state: 'running',
    name: 'compute-test',
    image: 'runcloud/agent-base',
    region: 'fsn1',
    sizeClass: 'custom',
    milliCpu: 2_000,
    memMb: 4_096,
    hostId: 'host_1',
    idlePauseSeconds: 300,
    timeoutSeconds: 600,
    createdAt: '2026-07-28T10:00:00.000Z',
    lastActiveAt: '2026-07-28T10:01:00.000Z',
    stateChangedAt: '2026-07-28T10:00:05.000Z',
    ...overrides,
  };
}

describe('run-cloud provider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientOptions.length = 0;
    createMock.mockResolvedValue(nativeSandbox());
    getMock.mockResolvedValue(nativeSandbox());
    listMock.mockResolvedValue([nativeSandbox()]);
    execMock.mockResolvedValue({
      stdout: 'ok\n',
      stderr: '',
      exit_code: 0,
      exitCode: 0,
    });
    readFileMock.mockResolvedValue(new TextEncoder().encode('file-content'));
    writeFileMock.mockResolvedValue(undefined);
    pauseMock.mockResolvedValue(nativeSandbox({ state: 'paused' }));
    resumeMock.mockResolvedValue(nativeSandbox());
    destroyMock.mockResolvedValue(undefined);
    setTimeoutMock.mockImplementation(async () =>
      nativeSandbox({ id: 'sbx_restored' }),
    );
    closeTunnelMock.mockResolvedValue(undefined);
    createSnapshotMock.mockResolvedValue({
      id: 'snap_123',
      created_at: '2026-07-28T10:02:00.000Z',
      label: 'checkpoint',
    });
    listSnapshotsMock.mockResolvedValue([
      {
        id: 'snap_123',
        created_at: '2026-07-28T10:02:00.000Z',
      },
    ]);
    deleteSnapshotMock.mockResolvedValue(undefined);
    restoreSnapshotMock.mockResolvedValue(
      nativeSandbox({ id: 'sbx_restored' }),
    );
  });

  it('requires an API key only when an API operation starts', async () => {
    const previousApiKey = process.env.RUN_CLOUD_API_KEY;
    const previousToken = process.env.RUN_CLOUD_API_TOKEN;
    delete process.env.RUN_CLOUD_API_KEY;
    delete process.env.RUN_CLOUD_API_TOKEN;
    try {
      const provider = runCloud();
      expect(provider.name).toBe('run-cloud');
      await expect(provider.sandbox.create()).rejects.toThrow(
        'Missing Run Cloud API key. Pass runCloud({ apiKey }) or set ' +
          'RUN_CLOUD_API_KEY (RUN_CLOUD_API_TOKEN is also supported).',
      );
    } finally {
      if (previousApiKey === undefined) delete process.env.RUN_CLOUD_API_KEY;
      else process.env.RUN_CLOUD_API_KEY = previousApiKey;
      if (previousToken === undefined) delete process.env.RUN_CLOUD_API_TOKEN;
      else process.env.RUN_CLOUD_API_TOKEN = previousToken;
    }
  });

  it('maps ComputeSDK create options to the official Run Cloud SDK', async () => {
    const customFetch = vi.fn() as unknown as typeof fetch;
    const provider = runCloud({
      apiKey: 'rc_test',
      apiUrl: 'https://api.example.test',
      fetch: customFetch,
      image: 'runcloud/default',
      cpu: 1,
      memory: 1_024,
      disk: 20,
      idlePauseSeconds: 600,
      timeout: 300_000,
      region: 'hel1',
      orgId: 'org_default',
    });

    const sandbox = await provider.sandbox.create({
      templateId: 'runcloud/custom',
      cpu: 2,
      memory: 4_096,
      disk: 40,
      idlePauseSeconds: 0,
      timeout: 600_000,
      region: 'fsn1',
      name: 'compute-test',
      orgId: 'org_call',
      idempotencyKey: 'job_123',
    });

    expect(clientOptions).toEqual([
      {
        apiKey: 'rc_test',
        apiUrl: 'https://api.example.test',
        fetch: customFetch,
      },
    ]);
    expect(createMock).toHaveBeenCalledWith({
      image: 'runcloud/custom',
      cpu: 2,
      memory: 4_096,
      disk: 40,
      idlePauseSeconds: 0,
      timeoutSeconds: 600,
      onTimeout: undefined,
      region: 'fsn1',
      name: 'compute-test',
      orgId: 'org_call',
      idempotencyKey: 'job_123',
    });
    expect(sandbox.sandboxId).toBe('sbx_123');
    expect(sandbox.getInstance().sandbox.id).toBe('sbx_123');
  });

  it('polls a building_image sandbox until it reports running', async () => {
    createMock.mockResolvedValue(nativeSandbox({ state: 'building_image' }));
    getMock.mockResolvedValue(nativeSandbox());

    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    expect(getMock).toHaveBeenCalledWith('sbx_123');
    expect(sandbox.sandboxId).toBe('sbx_123');
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('resumes a sandbox that idle-pauses while building', async () => {
    createMock.mockResolvedValue(nativeSandbox({ state: 'building_image' }));
    getMock.mockResolvedValueOnce(nativeSandbox({ state: 'paused' }));
    resumeMock.mockResolvedValue(nativeSandbox({ state: 'building_image' }));
    getMock.mockResolvedValue(nativeSandbox());

    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    expect(resumeMock).toHaveBeenCalledWith('sbx_123');
    expect(sandbox.sandboxId).toBe('sbx_123');
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('destroys the sandbox when the readiness poll itself fails', async () => {
    createMock.mockResolvedValue(nativeSandbox({ state: 'building_image' }));
    getMock.mockRejectedValue(new Error('connection reset'));

    await expect(
      runCloud({ apiKey: 'rc_test' }).sandbox.create(),
    ).rejects.toThrow('connection reset');
    expect(destroyMock).toHaveBeenCalledWith('sbx_123');
  });

  it('destroys and rejects when a sandbox fails while building', async () => {
    createMock.mockResolvedValue(nativeSandbox({ state: 'failed' }));

    await expect(
      runCloud({ apiKey: 'rc_test' }).sandbox.create(),
    ).rejects.toThrow('reached failed while waiting for running');
    expect(destroyMock).toHaveBeenCalledWith('sbx_123');
  });

  it('uses the agent base image and Run Cloud defaults by default', async () => {
    await runCloud({ apiKey: 'rc_test' }).sandbox.create();
    expect(createMock).toHaveBeenCalledWith({
      image: 'runcloud/agent-base',
      cpu: undefined,
      memory: undefined,
      disk: undefined,
      idlePauseSeconds: undefined,
      timeoutSeconds: undefined,
      onTimeout: undefined,
      region: undefined,
      name: undefined,
      orgId: undefined,
      idempotencyKey: expect.stringMatching(/^computesdk_[0-9a-f-]{36}$/),
    });
  });

  it('validates and forwards supported options when restoring a snapshot', async () => {
    const sandbox = await runCloud({
      apiKey: 'rc_test',
      region: 'hel1',
      cpu: 1,
      memory: 1_024,
      disk: 20,
      timeout: 120_000,
    }).sandbox.create({
      snapshotId: 'snap_123',
      name: 'restored',
      cpu: 2,
      memory: 4_096,
      disk: 40,
      timeoutSeconds: 300,
    });

    expect(restoreSnapshotMock).toHaveBeenCalledWith('snap_123', {
      name: 'restored',
      region: 'hel1',
      cpu: 2,
      memory: 4_096,
      disk: 40,
    });
    expect(setTimeoutMock).toHaveBeenCalledWith('sbx_restored', 300);
    expect(createMock).not.toHaveBeenCalled();
    expect(sandbox.sandboxId).toBe('sbx_restored');
  });

  it('keeps resumable expiry as the default when a timeout is requested', async () => {
    await runCloud({ apiKey: 'rc_test' }).sandbox.create({ timeout: 20_000 });

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutSeconds: 20, onTimeout: undefined }),
    );
  });

  it('allows hard expiry per sandbox without changing other creates', async () => {
    const provider = runCloud({ apiKey: 'rc_test' });
    await provider.sandbox.create({ timeout: 20_000, onTimeout: 'destroy' });
    await provider.sandbox.create({ timeout: 20_000 });

    expect(createMock.mock.calls.map(([options]) => options.onTimeout)).toEqual([
      'destroy',
      undefined,
    ]);
  });

  it('forwards a factory hard-expiry policy for creates and restores', async () => {
    const provider = runCloud({
      apiKey: 'rc_test',
      timeout: 20_000,
      onTimeout: 'destroy',
    });
    await provider.sandbox.create();
    await provider.sandbox.create({ snapshotId: 'snap_123' });

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutSeconds: 20, onTimeout: 'destroy' }),
    );
    expect(restoreSnapshotMock).toHaveBeenCalledWith(
      'snap_123',
      expect.objectContaining({ timeoutSeconds: 20, onTimeout: 'destroy' }),
    );
  });

  it('rejects invalid hard-expiry policies and disabled deadlines before provisioning', async () => {
    const provider = runCloud({ apiKey: 'rc_test' });
    for (const snapshotId of [undefined, 'snap_123']) {
      await expect(
        provider.sandbox.create({ snapshotId, timeoutSeconds: 0, onTimeout: 'destroy' }),
      ).rejects.toThrow('requires a positive timeout');
      await expect(
        provider.sandbox.create({ snapshotId, timeout: 20_000, onTimeout: 'pause' }),
      ).rejects.toThrow('onTimeout must be "destroy"');
    }
    expect(createMock).not.toHaveBeenCalled();
    expect(restoreSnapshotMock).not.toHaveBeenCalled();
  });

  it('rejects options that Run Cloud cannot apply to snapshot restores', async () => {
    await expect(
      runCloud({ apiKey: 'rc_test' }).sandbox.create({
        snapshotId: 'snap_123',
        idlePauseSeconds: 60,
        orgId: 'org_123',
        idempotencyKey: 'restore_123',
      }),
    ).rejects.toThrow(
      'snapshot restores do not support idlePauseSeconds, orgId, idempotencyKey',
    );
    expect(restoreSnapshotMock).not.toHaveBeenCalled();
  });

  it('rejects sandbox-level envs with an actionable alternative', async () => {
    const provider = runCloud({ apiKey: 'rc_test' });
    for (const snapshotId of [undefined, 'snap_123']) {
      await expect(
        provider.sandbox.create({
          snapshotId,
          envs: { TOKEN: 'secret' },
        }),
      ).rejects.toThrow(
        'Pass environment variables to sandbox.runCommand(..., { env }).',
      );
    }
    expect(restoreSnapshotMock).not.toHaveBeenCalled();
  });

  it('runs commands with cwd, env, and timeout', async () => {
    execMock.mockResolvedValueOnce({
      stdout: 'hello\n',
      stderr: 'warning\n',
      exit_code: 0,
      exitCode: 0,
    });
    const sandbox = await runCloud({
      apiKey: 'rc_test',
      commandTimeout: 5_000,
    }).sandbox.create();

    const result = await sandbox.runCommand('printf "$VALUE"', {
      cwd: '/workspace',
      env: { VALUE: 'hello' },
      timeout: 1_500,
    });

    expect(execMock).toHaveBeenCalledWith(
      'sbx_123',
      'printf "$VALUE"',
      {
        cwd: '/workspace',
        env: { VALUE: 'hello' },
        timeoutSeconds: 2,
      },
    );
    expect(result).toMatchObject({
      stdout: 'hello\n',
      stderr: 'warning\n',
      exitCode: 0,
    });
  });

  it('streams command output as the exec stream delivers it', async () => {
    const bytes = new TextEncoder().encode('tick \u00e9\n');
    execMock.mockImplementationOnce(async (_id, _cmd, options) => {
      options.onStdout(bytes.subarray(0, 6));
      options.onStdout(bytes.subarray(6));
      options.onStderr(new TextEncoder().encode('warn\n'));
      return { stdout: 'tick \u00e9\n', stderr: 'warn\n', exit_code: 0, exitCode: 0 };
    });
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();
    const out: string[] = [];
    const err: string[] = [];

    const result = await sandbox.runCommand('echo tick', {
      onStdout: (text) => out.push(text),
      onStderr: (text) => err.push(text),
    });

    expect(out).toEqual(['tick ', '\u00e9\n']);
    expect(err).toEqual(['warn\n']);
    expect(out.join('')).toBe(result.stdout);
    expect(result.exitCode).toBe(0);
  });

  it('detaches background commands through nohup', async () => {
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();
    const result = await sandbox.runCommand("printf 'ready'", {
      background: true,
    });

    expect(execMock).toHaveBeenCalledWith(
      'sbx_123',
      "nohup sh -c 'printf '\\''ready'\\''' >/dev/null 2>&1 &",
      {
        cwd: undefined,
        env: undefined,
        timeoutSeconds: undefined,
      },
    );
    expect(result.exitCode).toBe(0);
  });

  it('sends no command timeout unless one is asked for (no adapter default)', async () => {
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();
    await sandbox.runCommand('make build');
    expect(execMock).toHaveBeenLastCalledWith('sbx_123', 'make build', expect.objectContaining({ timeoutSeconds: undefined }));
  });

  it('reports a command Run Cloud killed at its timeout as 124', async () => {
    execMock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { stdout: 'partial', stderr: '', exit_code: 137, exitCode: 137 };
    });
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();
    const result = await sandbox.runCommand('sleep 99', { timeout: 10 });
    expect(execMock).toHaveBeenLastCalledWith('sbx_123', 'sleep 99', expect.objectContaining({ timeoutSeconds: 1 }));
    expect(result).toMatchObject({ stdout: 'partial', exitCode: 124 });
  });

  it('gets and lists running sandboxes', async () => {
    listMock.mockResolvedValueOnce([
      nativeSandbox(),
      nativeSandbox({ id: 'sbx_456' }),
    ]);
    const provider = runCloud({ apiKey: 'rc_test' });

    const existing = await provider.sandbox.getById('sbx_123');
    const listed = await provider.sandbox.list();

    expect(getMock).toHaveBeenCalledWith('sbx_123');
    expect(listMock).toHaveBeenCalledWith({ state: 'running' });
    expect(existing?.sandboxId).toBe('sbx_123');
    expect(listed.map((sandbox) => sandbox.sandboxId)).toEqual([
      'sbx_123',
      'sbx_456',
    ]);
  });

  it.each(['destroyed', 'interrupted', 'failed'])(
    'getById returns null for a %s sandbox whose record still answers',
    async (state) => {
      getMock.mockResolvedValueOnce(nativeSandbox({ state }));
      const provider = runCloud({ apiKey: 'rc_test' });
      await expect(provider.sandbox.getById('sbx_123')).resolves.toBeNull();
    },
  );

  it('returns null for missing sandboxes and makes destroy idempotent', async () => {
    getMock.mockRejectedValueOnce(new RunCloudError(404, 'not found'));
    destroyMock.mockRejectedValueOnce(new RunCloudError(404, 'not found'));
    const provider = runCloud({ apiKey: 'rc_test' });

    await expect(provider.sandbox.getById('missing')).resolves.toBeNull();
    await expect(provider.sandbox.destroy('missing')).resolves.toBeUndefined();
  });

  it('refreshes native state in getInfo', async () => {
    getMock.mockResolvedValueOnce(
      nativeSandbox({ state: 'paused' }),
    );
    const sandbox = await runCloud({
      apiKey: 'rc_test',
      commandTimeout: 12_000,
    }).sandbox.create();

    const info = await sandbox.getInfo();

    expect(info).toEqual({
      id: 'sbx_123',
      provider: 'run-cloud',
      status: 'stopped',
      createdAt: new Date('2026-07-28T10:00:00.000Z'),
      timeout: 12_000,
      metadata: expect.objectContaining({
        state: 'paused',
        image: 'runcloud/agent-base',
        milliCpu: 2_000,
        memMb: 4_096,
      }),
    });
  });

  it('maps native reads/writes and shell-backed filesystem operations', async () => {
    execMock
      .mockResolvedValueOnce({
        stdout:
          'app.ts\tf\t10\t1767225600.0000000000\n' +
          'src\td\t0\t1767225601.0000000000\n',
        stderr: '',
        exit_code: 0,
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        stdout: '',
        stderr: '',
        exit_code: 0,
        exitCode: 0,
      });
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    expect(await sandbox.filesystem.readFile('/tmp/result.txt')).toBe(
      'file-content',
    );
    await sandbox.filesystem.writeFile('/tmp/a b/result.txt', 'hello');
    const entries = await sandbox.filesystem.readdir('/tmp/a b');
    expect(await sandbox.filesystem.exists('/tmp/a b/result.txt')).toBe(true);

    expect(readFileMock).toHaveBeenCalledWith('sbx_123', '/tmp/result.txt');
    expect(writeFileMock).toHaveBeenCalledWith(
      'sbx_123',
      '/tmp/a b/result.txt',
      new TextEncoder().encode('hello'),
    );
    expect(entries).toEqual([
      {
        name: 'app.ts',
        type: 'file',
        size: 10,
        modified: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        name: 'src',
        type: 'directory',
        size: 0,
        modified: new Date('2026-01-01T00:00:01.000Z'),
      },
    ]);
  });

  it('stages commands too large for one exec frame through the file API', async () => {
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();
    const command = `printf '%s' '${'x'.repeat(200_000)}' > /tmp/big`;

    await sandbox.runCommand(command, { cwd: '/work' });

    expect(writeFileMock).toHaveBeenCalledTimes(1);
    const [, scriptPath, content] = writeFileMock.mock.calls[0];
    expect(scriptPath).toMatch(/^\/tmp\/\.computesdk-cmd-[\w-]+\.sh$/);
    expect(new TextDecoder().decode(content)).toBe(command);
    expect(execMock.mock.calls[0][1]).toBe(
      `/bin/sh ${scriptPath}; status=$?; rm -f ${scriptPath}; exit $status`,
    );
    expect(execMock.mock.calls[0][2]).toMatchObject({ cwd: '/work' });
  });

  it('resumes an idle-paused sandbox and retries once', async () => {
    execMock.mockRejectedValueOnce(
      new RunCloudError(4409, 'sandbox is paused, not running'),
    );
    readFileMock.mockRejectedValueOnce(
      new RunCloudError(409, 'sandbox is paused, not running'),
    );
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    expect((await sandbox.runCommand('echo ok')).stdout).toBe('ok\n');
    expect(await sandbox.filesystem.readFile('/tmp/a')).toBe('file-content');

    expect(resumeMock).toHaveBeenCalledTimes(2);
    expect(resumeMock).toHaveBeenCalledWith('sbx_123');
    expect(execMock).toHaveBeenCalledTimes(2);
  });

  it('pauses and resumes through the native lifecycle API', async () => {
    const provider = runCloud({ apiKey: 'rc_test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.pause!();
    expect(pauseMock).toHaveBeenCalledWith('sbx_123');
    expect(sandbox.getInstance().sandbox.state).toBe('paused');

    await sandbox.resume!();
    expect(resumeMock).toHaveBeenCalledWith('sbx_123');
    expect(sandbox.getInstance().sandbox.state).toBe('running');
    expect(provider.sandbox.pause).toEqual({ memory: true });
    expect(provider.snapshot?.capabilities).toEqual({
      scope: 'rootfs',
      memory: false,
      destroysSource: false,
    });
  });

  it('declares its lifetime and restarts the window from now in whole seconds', async () => {
    const provider = runCloud({ apiKey: 'rc_test' });
    expect(provider.instances.lifetime).toEqual({ maxMs: 86_400_000, defaultMs: 300_000, extensionBasis: 'remaining', extendable: true });
    const sandbox = await provider.instances.create();
    setTimeoutMock.mockImplementation(async (_id: string, seconds: number) =>
      nativeSandbox({ timeoutSeconds: seconds }),
    );

    await sandbox.extendLifetime!(600_000);
    expect(setTimeoutMock).toHaveBeenLastCalledWith('sbx_123', 600);
    expect(sandbox.getInstance().sandbox.timeoutSeconds).toBe(600);
    await sandbox.extendLifetime!(1);
    expect(setTimeoutMock).toHaveBeenLastCalledWith('sbx_123', 1);
    // One call may ask for at most 24 hours.
    await expect(sandbox.extendLifetime!(3 * 86_400_000)).rejects.toMatchObject({ code: 'exceeds' });
    expect(setTimeoutMock).toHaveBeenCalledTimes(2);
  });

  it('leaves a sandbox without a lifetime timer alone', async () => {
    const sandbox = await runCloud({ apiKey: 'rc_test' }).instances.create();
    getMock.mockResolvedValue(nativeSandbox({ timeoutSeconds: 0 }));
    await sandbox.extendLifetime!(600_000);
    expect(setTimeoutMock).not.toHaveBeenCalled();
  });

  it('does not resume on unrelated errors', async () => {
    execMock.mockRejectedValueOnce(new RunCloudError(500, 'boom'));
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    await expect(sandbox.runCommand('echo ok')).rejects.toThrow('boom');
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('creates, lists, limits, and idempotently deletes snapshots', async () => {
    deleteSnapshotMock.mockRejectedValueOnce(
      new RunCloudError(404, 'not found'),
    );
    listSnapshotsMock.mockResolvedValueOnce([
      { id: 'snap_1', created_at: '2026-07-28T10:02:00.000Z' },
      { id: 'snap_2', created_at: '2026-07-28T10:03:00.000Z' },
    ]);
    const provider = runCloud({ apiKey: 'rc_test' });

    const created = await provider.snapshot?.create('sbx_123', {
      name: 'checkpoint',
    });
    const listed = await provider.snapshot?.list({
      sandboxId: 'sbx_123',
      limit: 1,
    });
    await expect(
      provider.snapshot?.delete('missing'),
    ).resolves.toBeUndefined();

    expect(createSnapshotMock).toHaveBeenCalledWith('sbx_123', {
      label: 'checkpoint',
    });
    expect(listSnapshotsMock).toHaveBeenCalledWith({
      sandboxId: 'sbx_123',
    });
    expect(created).toEqual({
      id: 'snap_123',
      provider: 'run-cloud',
      createdAt: new Date('2026-07-28T10:02:00.000Z'),
      metadata: expect.objectContaining({ label: 'checkpoint' }),
    });
    expect(listed?.map((snapshot) => snapshot.id)).toEqual(['snap_1']);
  });

  it('cleans up a sandbox when cancellation wins after create', async () => {
    const controller = new AbortController();
    createMock.mockImplementationOnce(async () => {
      controller.abort();
      return nativeSandbox();
    });

    await expect(
      runCloud({ apiKey: 'rc_test' }).sandbox.create({
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(destroyMock).toHaveBeenCalledWith('sbx_123');
  });

  it('opens and reuses an expiring tunnel without changing persistence', async () => {
    const url = `https://${'a'.repeat(32)}-tunnel.run.cloud`;
    openTunnelMock.mockResolvedValue(nativeTunnel({ url }));
    const sandbox = await runCloud({
      apiKey: 'rc_test',
      tunnelTtlSeconds: 900,
    }).sandbox.create();

    const first = await sandbox.getUrl({ port: 3000 });
    const second = await sandbox.getUrl({ port: 3000 });

    expect(first).toBe(url);
    expect(second).toBe(first);
    expect(openTunnelMock).toHaveBeenCalledOnce();
    expect(openTunnelMock).toHaveBeenCalledWith('sbx_123', 3000, {
      ttlSeconds: 900,
    });
    expect(closeTunnelMock).not.toHaveBeenCalled();
  });

  it('awaits tunnel closure before opening its replacement', async () => {
    let finishClosing: (() => void) | undefined;
    closeTunnelMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finishClosing = resolve;
      }),
    );
    openTunnelMock
      .mockResolvedValueOnce(
        nativeTunnel({
          id: 'tunnel_expiring',
          expiresAt: new Date(Date.now() + 5_000).toISOString(),
        }),
      )
      .mockResolvedValueOnce(nativeTunnel({ id: 'tunnel_fresh' }));
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    await sandbox.getUrl({ port: 3000 });
    const refreshing = sandbox.getUrl({ port: 3000 });

    await vi.waitFor(() => expect(closeTunnelMock).toHaveBeenCalledOnce());
    expect(openTunnelMock).toHaveBeenCalledOnce();
    finishClosing?.();
    await refreshing;

    expect(openTunnelMock).toHaveBeenCalledTimes(2);
    expect(closeTunnelMock).toHaveBeenCalledWith('sbx_123', 'tunnel_expiring');
  });

  it('shares one replacement tunnel across simultaneous refreshes', async () => {
    let finishClosing: (() => void) | undefined;
    closeTunnelMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finishClosing = resolve;
      }),
    );
    openTunnelMock
      .mockResolvedValueOnce(
        nativeTunnel({
          id: 'tunnel_expiring',
          expiresAt: new Date(Date.now() + 5_000).toISOString(),
        }),
      )
      .mockResolvedValueOnce(
        nativeTunnel({
          id: 'tunnel_fresh',
          url: `https://${'b'.repeat(32)}-tunnel.run.cloud`,
        }),
      );
    const sandbox = await runCloud({ apiKey: 'rc_test' }).sandbox.create();

    await sandbox.getUrl({ port: 3000 });
    const firstRefresh = sandbox.getUrl({ port: 3000 });
    const secondRefresh = sandbox.getUrl({ port: 3000 });

    await vi.waitFor(() => expect(closeTunnelMock).toHaveBeenCalledOnce());
    finishClosing?.();
    const urls = await Promise.all([firstRefresh, secondRefresh]);

    expect(urls[0]).toBe(urls[1]);
    expect(closeTunnelMock).toHaveBeenCalledOnce();
    expect(openTunnelMock).toHaveBeenCalledTimes(2);
  });

  it('rejects an out-of-range tunnel TTL before calling the API', async () => {
    const sandbox = await runCloud({
      apiKey: 'rc_test',
      tunnelTtlSeconds: 30,
    }).sandbox.create();

    await expect(sandbox.getUrl({ port: 3000 })).rejects.toThrow(
      /tunnelTtlSeconds must be an integer from 60 to 86400/,
    );
    expect(openTunnelMock).not.toHaveBeenCalled();
  });
});
