import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';

import { quilt } from '../index';

// Scoped so the suite's per-test sandbox hooks don't run for the unit tests below.
describe('quilt conformance', () => {
  runProviderTestSuite({
    name: 'quilt',
    provider: quilt({}),
    supportsFilesystem: true,
    supportsGetUrl: true,
    skipIntegration: !process.env.QUILT_BASE_URL || (!process.env.QUILT_API_KEY && !process.env.QUILT_ACCESS_TOKEN),
  });
});

describe('quilt provider unit behavior', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.QUILT_BASE_URL = 'https://quilt.example.test';
    process.env.QUILT_API_KEY = 'test-key';
    process.env.QUILT_TENANT_ID = 'tenant_123';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  // The framework may issue its own exec calls (e.g. reading egress state), so
  // route by request instead of relying on call order.
  const mockQuiltApi = (execResult: Record<string, unknown>, services: unknown[] = [], createdService?: unknown) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.endsWith('/exec')) {
        const script = String(body?.command?.[2] ?? '');
        if (script.includes('computesdk-egress')) {
          return json({ stdout: '', stderr: '', exit_code: 1, timed_out: false });
        }
        return json(execResult);
      }
      if (url.endsWith('/services')) {
        return init?.method === 'POST' ? json(createdService) : json({ services });
      }
      return json({ container_id: 'ctr_123', state: 'running', created_at: '2026-01-01T00:00:00Z' });
    });

  it('runs commands through the Quilt exec API', async () => {
    const fetchMock = mockQuiltApi({ stdout: 'hello\n', stderr: '', exit_code: 0, timed_out: false });

    const provider = quilt({});
    const sandbox = await provider.sandbox.getById('ctr_123');
    expect(sandbox).not.toBeNull();

    const result = await sandbox!.runCommand('echo hello', {
      cwd: '/workspace',
      env: { APP_ENV: 'test' },
      timeout: 60_000,
    });

    expect(result.stdout).toBe('hello\n');
    const execCall = fetchMock.mock.calls.find(([url, init]) =>
      String(url) === 'https://quilt.example.test/api/containers/ctr_123/exec' &&
      String((init as RequestInit).body).includes('echo hello')
    );
    expect(execCall).toBeDefined();
    const execInit = execCall![1] as RequestInit;
    expect(execInit.method).toBe('POST');
    expect(JSON.parse(String(execInit.body))).toMatchObject({
      command: ['/bin/sh', '-lc', 'APP_ENV="test" echo hello'],
      workdir: '/workspace',
    });
  });

  it('declares an unbounded lifetime and sends no lifetime field for a long timeout', async () => {
    const fetchMock = mockQuiltApi({ stdout: '', stderr: '', exit_code: 0 });
    const provider = quilt({});
    expect(provider.instances.lifetime).toEqual({ unbounded: true, extendable: false });
    const sandbox = await provider.instances.create({ timeout: 72 * 3_600_000, name: 'long' });
    const createCall = fetchMock.mock.calls.find(([url, init]) =>
      String(url) === 'https://quilt.example.test/api/containers' && (init as RequestInit).method === 'POST');
    const body = JSON.parse(String((createCall![1] as RequestInit).body));
    expect(body).toEqual({ name: 'long', image: 'prod' });
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });

  it('passes a command timeout as timeout_ms and maps timed_out to 124', async () => {
    const fetchMock = mockQuiltApi({ stdout: '', stderr: '', exit_code: 143, timed_out: true });
    const sandbox = await quilt({}).sandbox.getById('ctr_123');
    const result = await sandbox!.runCommand('sleep 60', { timeout: 5_000 });
    expect(result.exitCode).toBe(124);
    const bodies = () => fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/exec'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
      .filter((b) => String(b.command[2]).includes('sleep 60'));
    expect(bodies()[0].timeout_ms).toBe(5_000);
  });

  it('reuses or creates published services for getUrl', async () => {
    mockQuiltApi({ stdout: '', stderr: '', exit_code: 0 }, [], {
      service_id: 'lnx_123',
      public_url: 'https://quilt.example.test/linx/lnx_123/',
      websocket_url: 'wss://quilt.example.test/linx/lnx_123/ws',
    });

    const provider = quilt({});
    const handle = await provider.sandbox.getById('ctr_123');
    const url = await handle!.getUrl({ port: 3000, protocol: 'wss' });

    expect(url).toBe('wss://quilt.example.test/linx/lnx_123/ws');
  });

  it('creates snapshots with the required tenant header', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            operation_id: 'op_123',
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            operation_id: 'op_123',
            status: 'succeeded',
            snapshot_id: 'snap_123',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            snapshot_id: 'snap_123',
            source_container_id: 'ctr_123',
            created_at: 1774700001,
            labels: { branch: 'main' },
            pinned: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const provider = quilt({});
    const snapshot = await provider.snapshot!.create('ctr_123', {
      name: 'baseline',
      metadata: { branch: 'main' },
    });

    expect(snapshot.id).toBe('snap_123');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('X-Tenant-Id')).toBe('tenant_123');
  });

  it('fails clearly when snapshot create returns no operation id', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({}), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const provider = quilt({});

    await expect(
      provider.snapshot!.create('ctr_123', {
        name: 'baseline',
      })
    ).rejects.toThrow('Quilt snapshot create did not return an operation_id.');
  });
});
