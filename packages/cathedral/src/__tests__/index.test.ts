import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import {
  cathedral,
  cathedralMetadata,
  cathedralCommandLimit,
  cathedralLifetime,
  buildCreateBody,
} from '../index';

runProviderTestSuite({
  name: 'cathedral',
  provider: cathedral({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  supportsGetUrl: false,
  skipIntegration: !process.env.CATHEDRAL_API_KEY,
});

describe('cathedral unit tests', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('exposes accurate metadata declarations', () => {
    const meta = cathedralMetadata();
    expect(meta.name).toBe('cathedral');
    expect(meta.sandbox.lifetime).toEqual({ ...cathedralLifetime, extendable: true });
    expect(meta.sandbox.commandLimit).toEqual(cathedralCommandLimit);
    expect(meta.sandbox.pause).toEqual({ memory: true });

    expect(meta.sizes.resolve('sm')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'sealed-1x2' },
      resolved: { vcpus: 1, memoryMiB: 2048, diskMiB: 51200 },
    });
    expect(meta.sizes.resolve('md')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'sealed-2x4' },
      resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 51200 },
    });
    expect(meta.sizes.resolve('lg')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'sealed-4x8' },
      resolved: { vcpus: 4, memoryMiB: 8192, diskMiB: 51200 },
    });
    expect(meta.sizes.resolve('xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'sealed-8x16' },
      resolved: { vcpus: 8, memoryMiB: 16384, diskMiB: 51200 },
    });
    expect(meta.sizes.resolve('2xl').status).toBe('unsupported');
  });

  it('maps create options to Cathedral sealed pool payloads', () => {
    const { body } = buildCreateBody(
      {},
      {
        templateId: 'sealed-8x16',
        image: 'node:22',
        timeout: 900_000,
        envs: { FOO: 'bar' },
        metadata: { job: 'bench-1' },
      },
    );
    expect(body).toEqual({
      required_hardware: 'amd_sev_snp',
      template: 'sealed-8x16',
      image: 'node:22',
      network: 'internet',
      env_vars: { FOO: 'bar' },
      labels: { job: 'bench-1' },
      lifetime_seconds: 900,
      max_spend_usd: '0.02',
    });
  });

  it('omits lifetime_seconds and max_spend_usd when timeout is omitted', () => {
    const { body } = buildCreateBody({});
    expect(body).toEqual({
      required_hardware: 'amd_sev_snp',
      template: 'sealed-2x4',
      network: 'internet',
    });
  });

  it('handles create, sync exec, async exec (>45s), pause/resume, extendLifetime, files, and destroy', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown; headers?: Record<string, string> }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rawBody = typeof init?.body === 'string' ? init.body : undefined;
      let parsedBody: unknown = rawBody;
      if (rawBody && headers['Content-Type'] === 'application/json') {
        parsedBody = JSON.parse(rawBody);
      }
      calls.push({ url, method, body: parsedBody, headers });

      if (method === 'POST' && url.endsWith('/v1/sandboxes')) {
        return new Response(
          JSON.stringify({
            id: 'sbx-test-1',
            state: 'running',
            template: 'sealed-2x4',
            hardware: 'amd_sev_snp',
            sealed: true,
            resources: { cpu: 2, memory_gib: 4, disk_gib: 50 },
            created_at: '2026-12-25T00:00:00Z',
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.endsWith('/v1/sandboxes/sbx-test-1/exec')) {
        return new Response(
          JSON.stringify({ exit_code: 0, stdout: 'v22.0.0\n', stderr: '', duration_ms: 12 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.endsWith('/v1/sandboxes/sbx-test-1/execs')) {
        return new Response(
          JSON.stringify({ exec_id: 'ex-1', state: 'running', timeout_seconds: 120 }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'GET' && url.includes('/v1/sandboxes/sbx-test-1/execs/ex-1')) {
        return new Response(
          JSON.stringify({
            exec_id: 'ex-1',
            state: 'exited',
            exit_code: 0,
            stdout: 'long-done\n',
            stderr: '',
            duration_ms: 52000,
            timed_out: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'PUT' && url.includes('/v1/sandboxes/sbx-test-1/files?path=%2Fwork%2Fhello.txt')) {
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.includes('/v1/sandboxes/sbx-test-1/files?path=%2Fwork%2Fhello.txt')) {
        return new Response('hello sealed world', { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/v1/sandboxes/sbx-test-1/pause')) {
        return new Response(
          JSON.stringify({ id: 'sbx-test-1', state: 'running', paused: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.endsWith('/v1/sandboxes/sbx-test-1/resume')) {
        return new Response(
          JSON.stringify({ id: 'sbx-test-1', state: 'running', paused: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'GET' && url.endsWith('/v1/sandboxes/sbx-test-1')) {
        return new Response(
          JSON.stringify({
            id: 'sbx-test-1',
            state: 'running',
            template: 'sealed-2x4',
            hardware: 'amd_sev_snp',
            sealed: true,
            lifetime_deadline_at: '2026-12-25T01:00:00Z',
            keep_alive: false,
            created_at: '2026-12-25T00:00:00Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.endsWith('/v1/sandboxes/sbx-test-1/lifetime')) {
        return new Response(
          JSON.stringify({ id: 'sbx-test-1', state: 'running', lifetime_deadline_at: '2026-12-25T02:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.endsWith('/v1/sandboxes/sbx-test-1')) {
        return new Response(
          JSON.stringify({ id: 'sbx-test-1', state: 'deleting' }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const provider = cathedral({ apiKey: 'cat_sk_test_mock_key', baseUrl: 'https://cathedral.computer' });
    const sb = await provider.sandbox.create({ sizeClass: 'md', timeout: 600_000 });
    expect(sb.sandboxId).toBe('sbx-test-1');

    // Sync exec (<= 45s)
    const r1 = await sb.runCommand('node -v');
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout).toBe('v22.0.0\n');

    // Async exec (> 45s)
    const r2 = await sb.runCommand('sleep 50', { timeout: 120_000 });
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout).toBe('long-done\n');

    // Native /work file API
    await sb.filesystem.writeFile('/work/hello.txt', 'hello sealed world');
    const content = await sb.filesystem.readFile('/work/hello.txt');
    expect(content).toBe('hello sealed world');

    // Pause, resume, extendLifetime, destroy
    expect(sb.pause).toBeTypeOf('function');
    expect(sb.resume).toBeTypeOf('function');
    expect(sb.extendLifetime).toBeTypeOf('function');
    await sb.pause!();
    await sb.resume!();
    await sb.extendLifetime!(3_600_000);
    await sb.destroy();

    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/sandboxes/sbx-test-1/exec'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/sandboxes/sbx-test-1/execs'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/sandboxes/sbx-test-1/pause'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/sandboxes/sbx-test-1/resume'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/sandboxes/sbx-test-1/lifetime'))).toBe(true);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/v1/sandboxes/sbx-test-1'))).toBe(true);

    // Every mutating create/pause/resume/lifetime/delete call sent an Idempotency-Key
    for (const c of calls) {
      if (
        (c.method === 'POST' &&
          (c.url.endsWith('/v1/sandboxes') ||
            c.url.endsWith('/execs') ||
            c.url.endsWith('/pause') ||
            c.url.endsWith('/resume') ||
            c.url.endsWith('/lifetime'))) ||
        c.method === 'DELETE'
      ) {
        expect(c.headers?.['Idempotency-Key']).toBeTruthy();
      }
    }
  });
});
