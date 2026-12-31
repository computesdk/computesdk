import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { InstanceSizeError } from '@computesdk/provider';
import {
  MEDO_DEFAULT_API_URL,
  MEDO_DEFAULT_DOMAIN,
  MEDO_DEFAULT_ENVD_URL,
  MEDO_DEFAULT_TIMEOUT_MS,
  MEDO_MAX_LIFETIME_MS,
  MedoAPIError,
  medo,
  medoMetadata,
} from '../index';
import { resolveApiUrl, resolveEnvdBaseUrl, resolvePortHost } from '../client';
import { startMockMedoServer, type MockMedoServer } from './mock-server';

// 1. Official ComputeSDK provider conformance test suite (unit checks run offline;
//    live integration checks run when MEDO_API_KEY is set).
runProviderTestSuite({
  name: 'medo',
  provider: medo({
    apiKey: process.env.MEDO_API_KEY || 'test-placeholder-key',
  }),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.MEDO_API_KEY,
  ports: [3000, 8080],
});

// 2. Offline metadata, sizing, region, and lifetime declarations.
describe('@computesdk/medo metadata & sizing', () => {
  it('declares standard sizes xs..xl (up to 8 vCPU / 16 GiB) and rejects conflicts', () => {
    const meta = medoMetadata();
    expect(meta.name).toBe('medo');
    expect(meta.sandbox.lifetime).toEqual({
      defaultMs: MEDO_DEFAULT_TIMEOUT_MS,
      maxMs: MEDO_MAX_LIFETIME_MS,
      extendable: true,
    });
    expect(meta.sandbox.pause).toEqual({ memory: true });
    expect(meta.sandbox.commandLimit).toEqual({ unbounded: true });

    const xl = meta.sizes.resolve('xl');
    expect(xl.status).toBe('supported');
    if (xl.status === 'supported') {
      expect(xl.resolved).toEqual({ vcpus: 8, memoryMiB: 16384, diskMiB: 10240 });
      expect(xl.nativeOptions).toEqual({ cpuCount: 8, memoryMB: 16384 });
    }

    expect(meta.sizes.resolve('2xl').status).toBe('unsupported');
    expect(meta.sizes.resolve('3xl').status).toBe('unsupported');

    expect(() => meta.sizes.resolve('xl', { cpuCount: 4 } as never)).toThrow(InstanceSizeError);
    expect(() => meta.sizes.resolve('xl', { memoryMB: 8192 } as never)).toThrow(InstanceSizeError);
  });

  it('declares us-west-2 by default and unknown for custom apiUrl/domain without explicit region', () => {
    const saved = {
      MEDO_API_URL: process.env.MEDO_API_URL,
      MEDO_DOMAIN: process.env.MEDO_DOMAIN,
      MEDO_REGION: process.env.MEDO_REGION,
    };
    delete process.env.MEDO_API_URL;
    delete process.env.MEDO_DOMAIN;
    delete process.env.MEDO_REGION;
    try {
      const meta = medoMetadata();
      const support = meta.regions.support();
      expect(support.placement).toBe('per-account');
      expect(support.regions['us-west']).toEqual(['us-west-2']);
      expect(meta.regions.catalog?.().regions['us-west']).toEqual(['us-west-2']);

      // Custom apiUrl or domain without explicit region -> unknown
      expect(medoMetadata({ apiUrl: 'https://custom.sandbox.example' }).regions.support().placement).toBe('unknown');
      expect(medoMetadata({ domain: 'custom.sandbox.example' }).regions.support().placement).toBe('unknown');

      // Custom apiUrl WITH explicit region -> per-account in that region area
      const euSupport = medoMetadata({
        apiUrl: 'https://eu.sandbox.example',
        region: 'eu-west-1',
      }).regions.support();
      expect(euSupport.placement).toBe('per-account');
      expect(euSupport.regions['eu-west']).toEqual(['eu-west-1']);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('defaults to MeDo public endpoints and respects custom domain / explicit overrides', () => {
    const saved = {
      MEDO_API_URL: process.env.MEDO_API_URL,
      MEDO_ENVD_URL: process.env.MEDO_ENVD_URL,
      MEDO_DOMAIN: process.env.MEDO_DOMAIN,
    };
    delete process.env.MEDO_API_URL;
    delete process.env.MEDO_ENVD_URL;
    delete process.env.MEDO_DOMAIN;
    try {
      // Zero-config defaults work with only MEDO_API_KEY
      expect(resolveApiUrl({})).toBe(MEDO_DEFAULT_API_URL);
      expect(resolveEnvdBaseUrl({}, 'p2-abc123')).toBe(MEDO_DEFAULT_ENVD_URL);
      expect(resolveEnvdBaseUrl({}, 'p2-abc123', MEDO_DEFAULT_DOMAIN)).toBe(MEDO_DEFAULT_ENVD_URL);
      expect(resolveEnvdBaseUrl({ domain: MEDO_DEFAULT_DOMAIN }, 'p2-abc123')).toBe(MEDO_DEFAULT_ENVD_URL);
      expect(resolvePortHost({}, 'p2-abc123', 3000)).toBe(`3000-p2-abc123.${MEDO_DEFAULT_DOMAIN}`);

      // Custom domain derives subdomain URLs
      expect(resolveApiUrl({ domain: 'sandbox.us-west-2.example.com' })).toBe(
        'https://api.sandbox.us-west-2.example.com'
      );
      expect(resolveEnvdBaseUrl({ domain: 'sandbox.us-west-2.example.com' }, 'p2-abc123')).toBe(
        'https://p2-abc123-envd.sandbox.us-west-2.example.com/envd'
      );
      expect(resolveEnvdBaseUrl({ domain: 'sandbox.us-west-2.example.com', envdPort: 49983 }, 'p2-abc123')).toBe(
        'https://49983-p2-abc123.sandbox.us-west-2.example.com'
      );

      // Explicit envdUrl template & apex overrides
      expect(
        resolveEnvdBaseUrl({ envdUrl: 'http://127.0.0.1:8200/sandbox/internal/{sandboxId}/envd' }, 'p2-abc123')
      ).toBe('http://127.0.0.1:8200/sandbox/internal/p2-abc123/envd');
      expect(resolveEnvdBaseUrl({ envdUrl: 'https://sandbox.dev.medo.dev/envd' }, 'p2-abc123')).toBe(
        'https://sandbox.dev.medo.dev/envd'
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// 3. Full mocked end-to-end tests against real HTTP + Connect-RPC + multipart /files wire protocol.
describe('@computesdk/medo end-to-end (mocked control plane + envd)', () => {
  let mock: MockMedoServer;

  beforeAll(async () => {
    mock = await startMockMedoServer('medo_live_unit_test');
  });

  afterAll(async () => {
    await mock.close();
  });

  const makeProvider = (overrides: Record<string, unknown> = {}) =>
    medo({
      apiKey: mock.apiKey,
      apiUrl: mock.apiUrl,
      envdUrl: mock.envdUrlTemplate,
      ...overrides,
    });

  it('maps sizeClass xl, timeout rounding, envs, metadata, secure token, and OCI image boot', async () => {
    const provider = makeProvider();

    // Standard xl create (8 vCPU / 16 GiB)
    const xlSandbox = await provider.instances.create({
      sizeClass: 'xl',
      timeout: 601_500, // rounds up to 602s
      envs: { NODE_ENV: 'production' },
      metadata: { suite: 'dax' },
    });
    expect(mock.lastCreateBody).toMatchObject({
      templateID: 'base',
      cpuCount: 8,
      memoryMB: 16384,
      timeout: 602,
      secure: true,
      envVars: { NODE_ENV: 'production' },
      metadata: { suite: 'dax' },
    });
    expect(xlSandbox.sizing?.resolved).toEqual({ vcpus: 8, memoryMiB: 16384, diskMiB: 10240 });

    const info = await xlSandbox.getInfo();
    expect(info.provider).toBe('medo');
    expect(info.status).toBe('running');
    expect(info.metadata?.cpuCount).toBe(8);
    expect(info.metadata?.memoryMB).toBe(16384);

    // Public port URL uses controller-returned domain
    const portUrl = await xlSandbox.getUrl({ port: 3000 });
    expect(portUrl).toBe(`https://3000-${xlSandbox.instanceId}.sandbox.us-west-2.mock.test`);

    // OCI image create omits default templateID and forwards image
    const ociSandbox = await provider.instances.create({
      image: 'alpine:3.20',
      sizeClass: 'sm',
    });
    expect(mock.lastCreateBody?.image).toBe('alpine:3.20');
    expect(mock.lastCreateBody?.templateID).toBeUndefined();
    expect(mock.lastCreateBody?.cpuCount).toBe(1);
    expect(mock.lastCreateBody?.memoryMB).toBe(2048);

    await ociSandbox.destroy();
    await xlSandbox.destroy();
  });

  it('streams commands over Connect-RPC, handles UTF-8 frame splits, exit codes, timeout 124, and background mode', async () => {
    const provider = makeProvider();
    const sandbox = await provider.instances.create();

    // Streaming + cwd + env
    const chunks: string[] = [];
    const res = await sandbox.runCommand('echo hello', {
      cwd: '/workspace',
      env: { FOO: 'bar' },
      onStdout: (c) => chunks.push(c),
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('cmd=echo hello|cwd=/workspace|env={"FOO":"bar"}');
    expect(chunks.join('')).toBe(res.stdout);

    // Multi-byte UTF-8 split across two Connect frames
    const utf8 = await sandbox.runCommand('SPLIT_UTF8');
    expect(utf8.exitCode).toBe(0);
    expect(utf8.stdout).toBe('你好世界');

    // Non-zero exit code + stderr
    const failed = await sandbox.runCommand('EXIT_42');
    expect(failed.exitCode).toBe(42);
    expect(failed.stderr).toBe('boom\n');

    // Timeout kills process group and returns 124 + timedOut: true
    const timed = await sandbox.runCommand('SLEEP_FOREVER', { timeout: 80 });
    expect(timed.exitCode).toBe(124);
    expect(timed.timedOut).toBe(true);
    expect(mock.signalsSent.some((s) => s.signal === 'SIGNAL_SIGKILL')).toBe(true);

    // Background mode resolves promptly without waiting for exit
    const bg = await sandbox.runCommand('SLEEP_FOREVER', { background: true });
    expect(bg.exitCode).toBe(0);

    await sandbox.destroy();
  });

  it('supports interactive startProcess with stdin write, closeStdin, status, wait, and kill', async () => {
    const provider = makeProvider();
    const sandbox = await provider.instances.create();

    // Stdin write + closeStdin
    let exitNotice: { exitCode: number | null; signal: string | null } | undefined;
    const proc = await sandbox.startProcess('ECHO_STDIN', {
      stdin: true,
      onExit: (ev) => {
        exitNotice = ev;
      },
    });
    expect(proc.pid).toBeGreaterThan(0);
    await proc.write('hello-stdin');
    await proc.closeStdin();
    const done = await proc.wait({ timeout: 2000 });
    expect(done.exitCode).toBe(0);
    expect(done.stdout).toBe('GOT:hello-stdin');
    expect(exitNotice).toEqual({ exitCode: 0, signal: null });

    // Kill long-running process with SIGTERM
    const sleeper = await sandbox.startProcess('SLEEP_FOREVER');
    expect((await sleeper.status()).status).toBe('running');
    await sleeper.kill('SIGTERM');
    const killed = await sleeper.wait({ timeout: 2000 });
    expect(killed.signal).toBe('SIGTERM');
    expect(killed.exitCode).toBe(143);

    await sandbox.destroy();
  });

  it('performs direct sandbox-envd filesystem operations with X-Access-Token', async () => {
    const provider = makeProvider();
    const sandbox = await provider.instances.create();

    await sandbox.filesystem.mkdir('/workspace/sub');
    // Idempotent mkdir when directory already exists
    await sandbox.filesystem.mkdir('/workspace/sub');
    expect(await sandbox.filesystem.exists('/workspace/sub')).toBe(true);
    expect(await sandbox.filesystem.exists('/workspace/missing')).toBe(false);

    await sandbox.filesystem.writeFile('/workspace/sub/a.txt', 'hello medo');
    expect(await sandbox.filesystem.readFile('/workspace/sub/a.txt')).toBe('hello medo');

    const entries = await sandbox.filesystem.readdir('/workspace/sub');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'a.txt', type: 'file', size: 10 });

    await sandbox.filesystem.remove('/workspace/sub/a.txt');
    expect(await sandbox.filesystem.exists('/workspace/sub/a.txt')).toBe(false);

    await sandbox.destroy();
  });

  it('supports pause/resume, extendLifetime/getExpiresAt, full+disk snapshots, and native fork/resize', async () => {
    const provider = makeProvider();
    const sandbox = await provider.instances.create({ timeout: 120_000 });

    // Pause / resume
    await sandbox.pause!();
    expect((await sandbox.getInfo()).status).toBe('stopped');
    await sandbox.resume!();
    expect((await sandbox.getInfo()).status).toBe('running');

    // Extend lifetime reads fresh endAt and calls POST /timeout
    const beforeExp = await sandbox.getExpiresAt!();
    expect(beforeExp).toBeInstanceOf(Date);
    await sandbox.extendLifetime!(600_000);
    expect(mock.lastTimeoutBody?.timeout).toBeGreaterThanOrEqual(700);
    const afterExp = await sandbox.getExpiresAt!();
    expect(afterExp!.getTime()).toBeGreaterThan(beforeExp!.getTime());

    // Full memory+rootfs snapshot
    const fullSnap = await provider.snapshot!.create(sandbox.instanceId, { name: 'full-snap' });
    expect(mock.lastSnapshotBody).toMatchObject({ name: 'full-snap', memory: true, scope: 'full' });
    expect(fullSnap.metadata?.memory).toBe(true);

    // Disk-only FS snapshot (scope: 'disk')
    const diskSnap = await provider.snapshot!.create(sandbox.instanceId, { name: 'fs-snap', scope: 'disk' });
    expect(mock.lastSnapshotBody).toMatchObject({
      name: 'fs-snap',
      memory: false,
      scope: 'disk',
      filesystemOnly: true,
    });
    expect(diskSnap.metadata?.memory).toBe(false);

    // List snapshots globally and filtered by instanceId / deprecated sandboxId
    const otherSandbox = await provider.instances.create();
    const otherSnap = await provider.snapshot!.create(otherSandbox.instanceId, { name: 'other-snap' });

    const allSnaps = await provider.snapshot!.list();
    expect(allSnaps.map((s) => s.id)).toEqual(expect.arrayContaining([fullSnap.id, diskSnap.id, otherSnap.id]));

    const filteredByInstance = await provider.snapshot!.list({ instanceId: sandbox.instanceId });
    expect(filteredByInstance.map((s) => s.id).sort()).toEqual([diskSnap.id, fullSnap.id].sort());

    const filteredByOther = await provider.snapshot!.list({ sandboxId: otherSandbox.instanceId });
    expect(filteredByOther.map((s) => s.id)).toEqual([otherSnap.id]);

    const restored = await provider.instances.create({ snapshotId: fullSnap.id });
    expect(mock.lastCreateBody?.snapshotID).toBe(fullSnap.id);

    // Native fork + resize on underlying MedoSandbox handle
    const native = sandbox.getInstance();
    const children = await native.fork({ count: 2 });
    expect(children).toHaveLength(2);
    const resized = await native.resize({ cpuCount: 4, memoryMB: 8192 });
    expect(resized.cpuCount).toBe(4);
    expect(resized.memoryMB).toBe(8192);

    // Clean up
    await provider.snapshot!.delete(fullSnap.id);
    await provider.snapshot!.delete(diskSnap.id);
    await provider.snapshot!.delete(otherSnap.id);
    await restored.destroy();
    await otherSandbox.destroy();
    for (const c of children) await provider.instances.destroy(c.sandboxId);
    await sandbox.destroy();
  });

  it('surfaces clean auth, rate-limit, response-cap, stream-cap, and pagination-cycle guards', async () => {
    const badAuth = makeProvider({ apiKey: 'wrong-key' });
    await expect(badAuth.instances.create()).rejects.toThrow(/authentication failed/i);

    // snapshot.create preserves cause and applies auth error handling
    let snapshotErr: unknown;
    try {
      await badAuth.snapshot!.create('sbx-missing');
    } catch (err) {
      snapshotErr = err;
    }
    expect(snapshotErr).toBeInstanceOf(Error);
    expect((snapshotErr as Error).message).toMatch(/authentication failed/i);
    expect((snapshotErr as { cause?: unknown }).cause).toBeInstanceOf(MedoAPIError);

    const provider = makeProvider();
    mock.forceNextCreateStatus = 429;
    await expect(provider.instances.create()).rejects.toThrow(/rate limited/i);

    // Bounded response cap protects against oversized file reads AND oversized command/process streams
    const capped = makeProvider({ maxResponseBytes: 128 });
    const sandbox = await capped.instances.create();

    await sandbox.filesystem.writeFile('/workspace/big.txt', 'x'.repeat(256));
    await expect(sandbox.filesystem.readFile('/workspace/big.txt')).rejects.toThrow(/maxResponseBytes/i);

    // Streaming command aborts early once decoded output exceeds maxResponseBytes
    await expect(sandbox.runCommand('STREAM_LARGE')).rejects.toThrow(/maxResponseBytes/i);
    expect(mock.largeStreamChunksSent).toBeGreaterThan(0);
    expect(mock.largeStreamChunksSent).toBeLessThan(20);

    // Malicious Connect frame declaring 32 MiB payloadLen is rejected immediately
    await expect(sandbox.runCommand('OVERSIZED_FRAME')).rejects.toThrow(/frame/i);

    // Interactive startProcess caps buffered output, SIGKILLs the remote process, and marks status.truncated = true
    const proc = await sandbox.startProcess('STREAM_LARGE');
    await proc.wait({ timeout: 2000 });
    const st = await proc.status();
    expect(st.truncated).toBe(true);
    expect(Buffer.byteLength(st.stdout, 'utf8')).toBeLessThanOrEqual(128);
    expect(mock.largeStreamChunksSent).toBeLessThan(20);
    expect(mock.signalsSent.some((s) => s.pid === proc.pid && s.signal === 'SIGNAL_SIGKILL')).toBe(true);

    await sandbox.destroy();

    // Pagination cycle guard stops cleanly if server repeats x-next-token
    mock.snapshotListCalls = 0;
    mock.loopSnapshotNextToken = true;
    try {
      await provider.snapshot!.list();
      expect(mock.snapshotListCalls).toBe(2);
    } finally {
      mock.loopSnapshotNextToken = false;
    }
  });
});
