import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstanceSizeError } from '@computesdk/provider';
import { corevelos, corevelosMetadata } from '../index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

function sseResponse(events: unknown[]): Response {
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function makeSandboxDto(overrides: Record<string, unknown> = {}) {
  return {
    sandboxId: 'sbx-123',
    template: 'corevelos-base',
    state: 'running',
    metadata: { env: 'test' },
    startedAt: '2026-12-16T00:00:00.000Z',
    timeoutSeconds: 600,
    cpuCount: 2,
    memoryMB: 4096,
    domain: 'corevelos.com',
    exposure: 'restricted',
    autoPause: true,
    autoResume: false,
    ...overrides,
  };
}

describe('@computesdk/corevelos unit tests', () => {
  const originalKey = process.env.COREVELOS_API_KEY;
  const originalUrl = process.env.COREVELOS_API_URL;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.COREVELOS_API_KEY;
    else process.env.COREVELOS_API_KEY = originalKey;
    if (originalUrl === undefined) delete process.env.COREVELOS_API_URL;
    else process.env.COREVELOS_API_URL = originalUrl;
    vi.restoreAllMocks();
  });

  describe('config validation', () => {
    it('fails with a clear setup message when API key is missing', async () => {
      delete process.env.COREVELOS_API_KEY;
      const provider = corevelos({});
      await expect(provider.instances.create()).rejects.toThrow(/Missing Corevelos API key[\s\S]*COREVELOS_API_KEY/);
    });

    it('rejects invalid API base URLs and non-http protocols', async () => {
      const badUrlProvider = corevelos({ apiKey: 'cv_test_secret', apiBaseUrl: 'not-a-url' });
      await expect(badUrlProvider.instances.create()).rejects.toThrow(/Invalid Corevelos API base URL/);

      const badProtoProvider = corevelos({ apiKey: 'cv_test_secret', apiBaseUrl: 'ftp://api.corevelos.com' });
      await expect(badProtoProvider.instances.create()).rejects.toThrow(/Expected http: or https:/);
    });

    it('never leaks API keys in thrown validation errors', async () => {
      const secret = 'cv_super_secret_token_999';
      const provider = corevelos({ apiKey: secret, apiBaseUrl: 'ftp://bad.example' });
      try {
        await provider.instances.create();
        expect.unreachable('expected error');
      } catch (error) {
        expect((error as Error).message).not.toContain(secret);
      }
    });
  });

  describe('standard sizes', () => {
    it('resolves xs through lg, marks xl and 2xl unknown, and marks 3xl unsupported', () => {
      const provider = corevelos({ apiKey: 'cv_test' });
      expect(provider.sizes.resolve('xs')).toMatchObject({
        status: 'supported',
        resolved: { vcpus: 1, memoryMiB: 2048 },
        nativeOptions: { cpu: 1000, memory: 2048 },
      });
      expect(provider.sizes.resolve('sm')).toMatchObject({
        status: 'supported',
        resolved: { vcpus: 1, memoryMiB: 2048 },
        nativeOptions: { cpu: 1000, memory: 2048 },
      });
      expect(provider.sizes.resolve('md')).toMatchObject({
        status: 'supported',
        resolved: { vcpus: 2, memoryMiB: 4096 },
        nativeOptions: { cpu: 2000, memory: 4096 },
      });
      expect(provider.sizes.resolve('lg')).toMatchObject({
        status: 'supported',
        resolved: { vcpus: 4, memoryMiB: 8192 },
        nativeOptions: { cpu: 4000, memory: 8192 },
      });
      expect(provider.sizes.resolve('xl').status).toBe('unknown');
      expect(provider.sizes.resolve('2xl').status).toBe('unknown');
      expect(provider.sizes.resolve('3xl').status).toBe('unsupported');
    });

    it('throws InstanceSizeError on conflict with native cpu/memory', () => {
      const provider = corevelos({ apiKey: 'cv_test' });
      expect(() => provider.sizes.resolve('md', { cpu: 2000 })).toThrow(InstanceSizeError);
      expect(() => provider.sizes.resolve('md', { memory: 4096 })).toThrow(InstanceSizeError);
      expect(() => provider.sizes.resolve('md', { vcpus: 2 })).toThrow(InstanceSizeError);
    });

    it('marks snapshotId and custom templateId as unsupported for sizeClass', () => {
      const meta = corevelosMetadata();
      expect(meta.sizes.resolve('md', { snapshotId: 'snap-123' }).status).toBe('unsupported');
      expect(meta.sizes.resolve('md', { templateId: 'tpl-custom' }).status).toBe('unsupported');
      expect(meta.sizes.resolve('md', { templateId: 'corevelos-base' }).status).toBe('supported');
    });
  });

  describe('lifecycle, commands, streaming, processes, files, and URLs', () => {
    it('creates a sandbox with sizeClass, volumes, envs, and metadata, then destroys it', async () => {
      const calls: Array<{ url: string; method: string; body?: unknown; auth?: string | null }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body, auth: headers.get('authorization') });

        if (method === 'POST' && url.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto(), 201);
        }
        if (method === 'GET' && url.endsWith('/api/v1/sandboxes/sbx-123')) {
          return jsonResponse(makeSandboxDto());
        }
        if (method === 'DELETE' && url.endsWith('/api/v1/sandboxes/sbx-123')) {
          return emptyResponse(204);
        }
        return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
      };

      const provider = corevelos({
        apiKey: 'cv_test_123',
        apiBaseUrl: 'https://api.corevelos.test',
        fetch: mockFetch,
      });

      const sandbox = await provider.instances.create({
        sizeClass: 'md',
        timeout: 900_000,
        rootfsSize: '10Gi',
        envs: { FOO: 'bar' },
        metadata: { run: 42 },
        name: 'demo-box',
        volumes: [{ volume: { id: 'vol-1', name: 'shared-data' }, mountPath: '/mnt/data', readOnly: true }],
      });

      expect(sandbox.instanceId).toBe('sbx-123');
      expect(sandbox.sizing?.resolved).toEqual({ vcpus: 2, memoryMiB: 4096 });
      expect(calls[0]).toMatchObject({
        url: 'https://api.corevelos.test/api/v1/sandboxes',
        method: 'POST',
        auth: 'Bearer cv_test_123',
        body: {
          cpu: 2000,
          memory: 4096,
          rootfsSize: '10Gi',
          timeoutSeconds: 900,
          envs: { FOO: 'bar' },
          metadata: { run: '42', name: 'demo-box' },
          volumeMounts: [{ name: 'shared-data', path: '/mnt/data', readOnly: true }],
        },
      });

      const info = await sandbox.getInfo();
      expect(info.id).toBe('sbx-123');
      expect(info.provider).toBe('corevelos');
      expect(info.status).toBe('running');
      expect(info.timeout).toBe(600_000);

      await sandbox.destroy();
      expect(calls.at(-1)?.method).toBe('DELETE');
    });

    it('maps snapshotId to template on create and rejects raw image or conflicting options', async () => {
      let sentBody: Record<string, unknown> | undefined;
      const mockFetch: typeof fetch = async (_input, init) => {
        sentBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        return jsonResponse(makeSandboxDto({ template: 'snap-abc' }), 201);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      await provider.instances.create({ snapshotId: 'snap-abc' });
      expect(sentBody?.template).toBe('snap-abc');

      await expect(provider.instances.create({ snapshotId: 'snap-abc', templateId: 'tpl-1' })).rejects.toThrow(
        /cannot combine snapshotId and templateId/,
      );
      await expect(provider.instances.create({ image: 'ubuntu:24.04' })).rejects.toThrow(/provider\.template\.create/);
    });

    it('returns null from getById on 404', async () => {
      const mockFetch: typeof fetch = async () =>
        jsonResponse({ error: { code: 'sandbox_not_found', message: 'missing' } }, 404);

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      expect(await provider.instances.getById('sbx-missing')).toBeNull();
    });

    it('runs foreground, background, and streaming commands with SSE chunks', async () => {
      const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        requests.push({ url, method, body });

        if (method === 'POST' && url.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto(), 201);
        }
        if (method === 'POST' && url.endsWith('/commands') && body?.background === true) {
          return jsonResponse(
            { pid: 4242, command: body.command, startedAt: '2026-12-16T00:00:00.000Z', stdinOpen: Boolean(body.stdin), captured: true },
            202,
          );
        }
        if (method === 'POST' && url.endsWith('/commands')) {
          return jsonResponse({ stdout: 'hi\n', stderr: '', exitCode: 0, durationMs: 12 });
        }
        if (method === 'GET' && url.endsWith('/processes/4242/output/stream')) {
          return sseResponse([
            {
              type: 'snapshot',
              output: { pid: 4242, running: true, stdout: 'tick 1\n', stderr: '', truncated: false, droppedChars: 0 },
            },
            { type: 'append', stream: 'stdout', chunk: 'tick 2\n' },
            { type: 'append', stream: 'stderr', chunk: 'warn\n' },
            { type: 'exit', exitCode: 0 },
          ]);
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();

      const fg = await sandbox.runCommand('echo hi', { cwd: '/tmp', env: { K: 'v' }, timeout: 5000 });
      expect(fg).toEqual({ stdout: 'hi\n', stderr: '', exitCode: 0, durationMs: 12 });

      const bg = await sandbox.runCommand('sleep 5', { background: true });
      expect(bg.exitCode).toBe(0);
      const bgDefaultReq = requests.find((r) => r.body?.command === 'sleep 5');
      expect(bgDefaultReq?.body?.timeoutMs).toBe(600_000);

      await sandbox.runCommand('sleep 3', { background: true, timeout: 30_000 });
      const bgExplicitReq = requests.find((r) => r.body?.command === 'sleep 3');
      expect(bgExplicitReq?.body?.timeoutMs).toBe(30_000);

      const fgDefaultReq = requests.find((r) => r.body?.command === 'echo hi');
      expect(fgDefaultReq?.body?.timeoutMs).toBe(5000);

      await sandbox.runCommand('echo default-fg');
      expect(requests.find((r) => r.body?.command === 'echo default-fg')?.body?.timeoutMs).toBe(120_000);

      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const streamed = await sandbox.runCommand('stream-test', {
        onStdout: (c) => outChunks.push(c),
        onStderr: (c) => errChunks.push(c),
      });
      expect(streamed.exitCode).toBe(0);
      expect(streamed.stdout).toBe('tick 1\ntick 2\n');
      expect(streamed.stderr).toBe('warn\n');
      expect(outChunks).toEqual(['tick 1\n', 'tick 2\n']);
      expect(errChunks).toEqual(['warn\n']);
    });

    it('supports startProcess stdin write, closeStdin, status, wait, and kill', async () => {
      const stdinPayloads: Array<{ data: string; eof: boolean }> = [];
      let killedPid: number | undefined;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

        if (method === 'POST' && url.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto(), 201);
        }
        if (method === 'POST' && url.endsWith('/commands')) {
          return jsonResponse(
            { pid: 77, command: body?.command, startedAt: '2026-12-16T00:00:00.000Z', stdinOpen: true, captured: true },
            202,
          );
        }
        if (method === 'POST' && url.endsWith('/processes/77/stdin')) {
          stdinPayloads.push(body as { data: string; eof: boolean });
          return jsonResponse({ pid: 77, bytesSent: (body?.data as string).length, stdinClosed: Boolean(body?.eof) });
        }
        if (method === 'DELETE' && url.endsWith('/processes/77')) {
          killedPid = 77;
          return emptyResponse(204);
        }
        if (method === 'GET' && url.endsWith('/processes/77/output/stream')) {
          return sseResponse([
            { type: 'snapshot', output: { pid: 77, running: true, stdout: '', stderr: '', truncated: false, droppedChars: 0 } },
            { type: 'append', stream: 'stdout', chunk: 'echoed\n' },
            { type: 'exit', exitCode: 0 },
          ]);
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();

      const proc = await sandbox.startProcess('cat', { stdin: true });
      expect(proc.pid).toBe(77);
      expect(proc.runtime).toBe('native');
      await proc.write('echoed\n');
      await proc.closeStdin();
      const waited = await proc.wait({ timeout: 5000 });
      expect(waited.stdout).toBe('echoed\n');
      expect(waited.exitCode).toBe(0);
      expect(stdinPayloads).toEqual([
        { data: 'echoed\n', eof: false },
        { data: '', eof: true },
      ]);
      await proc.kill('SIGTERM');
      expect(killedPid).toBe(77);
    });

    it('supports native binary-safe filesystem operations', async () => {
      const store = new Map<string, Uint8Array>();
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const path = url.searchParams.get('path') ?? '';

        if (method === 'POST' && url.pathname.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto(), 201);
        }
        if (method === 'POST' && url.pathname.endsWith('/files/upload')) {
          store.set(path, new Uint8Array(init?.body as Uint8Array));
          return jsonResponse({ path, bytesWritten: (init?.body as Uint8Array).byteLength }, 201);
        }
        if (method === 'GET' && url.pathname.endsWith('/files/download')) {
          const data = store.get(path);
          if (!data) return jsonResponse({ error: { code: 'not_found', message: 'missing' } }, 404);
          return new Response(new Uint8Array(data), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
        }
        if (method === 'GET' && url.pathname.endsWith('/files/exists')) {
          return jsonResponse({ path, exists: store.has(path) });
        }
        if (method === 'POST' && url.pathname.endsWith('/files/mkdir')) {
          const body = JSON.parse(init?.body as string) as { path: string };
          return jsonResponse({ path: body.path, created: true });
        }
        if (method === 'GET' && url.pathname.endsWith('/files/list')) {
          return jsonResponse({
            path,
            entries: [
              {
                name: 'hello.txt',
                path: '/tmp/hello.txt',
                type: 'file',
                size: 5,
                mode: 0o644,
                permissions: '-rw-r--r--',
                owner: 'root',
                group: 'root',
                modifiedTime: '2026-12-16T00:00:00.000Z',
              },
              {
                name: 'sub',
                path: '/tmp/sub',
                type: 'dir',
                size: 4096,
                mode: 0o755,
                permissions: 'drwxr-xr-x',
                owner: 'root',
                group: 'root',
              },
            ],
          });
        }
        if (method === 'DELETE' && url.pathname.endsWith('/files')) {
          store.delete(path);
          return emptyResponse(204);
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();

      await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hello');
      expect(await sandbox.filesystem.exists('/tmp/hello.txt')).toBe(true);
      expect(await sandbox.filesystem.readFile('/tmp/hello.txt')).toBe('hello');
      await sandbox.filesystem.mkdir('/tmp/sub');
      const entries = await sandbox.filesystem.readdir('/tmp');
      expect(entries).toEqual([
        { name: 'hello.txt', type: 'file', size: 5, modified: new Date('2026-12-16T00:00:00.000Z') },
        { name: 'sub', type: 'directory', size: 4096 },
      ]);
      await sandbox.filesystem.remove('/tmp/hello.txt');
      expect(await sandbox.filesystem.exists('/tmp/hello.txt')).toBe(false);
    });

    it('handles restricted (signed) and public preview URLs and rejects public on restricted boxes', async () => {
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

        if (method === 'POST' && url.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto({ exposure: body?.exposure ?? 'restricted' }), 201);
        }
        if (method === 'GET' && url.endsWith('/preview-urls')) {
          return jsonResponse({ sandboxId: 'sbx-123', domain: 'corevelos.com', exposure: 'restricted' });
        }
        if (method === 'POST' && url.endsWith('/preview-token')) {
          return jsonResponse({
            sandboxId: 'sbx-123',
            port: body?.port,
            exposure: 'restricted',
            token: 'pt_signed_tok',
            url: `https://preview.corevelos.com/sbx-123/${body?.port}/?token=pt_signed_tok`,
            expiresAt: '2026-12-16T01:00:00.000Z',
          });
        }
        return emptyResponse(204);
      };

      const restrictedProvider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const restrictedBox = await restrictedProvider.instances.create();
      expect(await restrictedBox.getUrl({ port: 3000 })).toBe(
        'https://preview.corevelos.com/sbx-123/3000/?token=pt_signed_tok',
      );
      expect(await restrictedBox.getUrl({ port: 3000, protocol: 'wss' })).toBe(
        'wss://preview.corevelos.com/sbx-123/3000/?token=pt_signed_tok',
      );
      await expect(restrictedBox.getUrl({ port: 3000, public: true })).rejects.toThrow(/configured at sandbox creation/);

      const publicProvider = corevelos({
        apiKey: 'cv_test',
        apiBaseUrl: 'https://api.corevelos.test',
        exposure: 'public',
        fetch: mockFetch,
      });
      const publicBox = await publicProvider.instances.create();
      expect(await publicBox.getUrl({ port: 8080 })).toBe('https://8080-sbx-123.corevelos.com');
      expect(await publicBox.getUrl({ port: 8080, protocol: 'wss' })).toBe('wss://8080-sbx-123.corevelos.com');
    });

    it('supports pause, resume, extendLifetime, snapshots, templates, and volumes', async () => {
      const seen: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        seen.push(`${method} ${url.pathname}`);

        if (method === 'POST' && url.pathname === '/api/v1/sandboxes') {
          return jsonResponse(makeSandboxDto({ endAt: '2026-12-16T00:10:00.000Z' }), 201);
        }
        if (method === 'GET' && url.pathname === '/api/v1/sandboxes/sbx-123') {
          return jsonResponse(makeSandboxDto({ endAt: '2026-12-16T00:10:00.000Z' }));
        }
        if (method === 'POST' && url.pathname === '/api/v1/sandboxes/sbx-123/pause') {
          return jsonResponse({ status: 'paused', sandboxId: 'sbx-123' });
        }
        if (method === 'POST' && url.pathname === '/api/v1/sandboxes/sbx-123/resume') {
          return jsonResponse({ status: 'running', sandboxId: 'sbx-123' });
        }
        if (method === 'POST' && url.pathname === '/api/v1/sandboxes/sbx-123/refresh') {
          expect(body?.extendBySeconds).toBe(1200);
          return jsonResponse({
            sandboxId: 'sbx-123',
            appliedSeconds: 1800,
            clamped: false,
            previousEndAt: '2026-12-16T00:10:00.000Z',
            endAt: '2026-12-16T00:30:00.000Z',
            remainingSeconds: 1800,
          });
        }
        if (method === 'POST' && url.pathname === '/api/v1/sandboxes/sbx-123/snapshots') {
          return jsonResponse(
            {
              snapshotId: 'snap-1',
              sandboxId: 'sbx-123',
              createdAt: '2026-12-16T00:05:00.000Z',
              mode: body?.mode ?? 'full',
              names: body?.name ? [body.name] : [],
            },
            201,
          );
        }
        if (method === 'GET' && url.pathname === '/api/v1/snapshots') {
          return jsonResponse({
            snapshots: [
              {
                snapshotId: 'snap-1',
                mode: 'fs-only',
                names: ['checkpoint'],
                status: 'READY',
                originSandboxId: 'sbx-123',
                createdAt: '2026-12-16T00:05:00.000Z',
              },
            ],
          });
        }
        if (method === 'DELETE' && url.pathname === '/api/v1/snapshots/snap-1') {
          return jsonResponse({ status: 'deleted', snapshotId: 'snap-1' });
        }
        if (method === 'POST' && url.pathname === '/api/v1/templates') {
          return jsonResponse(
            { templateId: 'tpl-1', buildId: 'bld-1', status: 'BUILDING', state: 'building', progress: 10 },
            202,
          );
        }
        if (method === 'GET' && url.pathname === '/api/v1/templates') {
          return jsonResponse({
            templates: [
              { templateId: 'tpl-1', status: 'READY', public: false, aliases: ['ubuntu'], kind: 'template', image: 'ubuntu:24.04' },
            ],
          });
        }
        if (method === 'DELETE' && url.pathname === '/api/v1/templates/tpl-1') {
          return jsonResponse({ status: 'deleted', templateId: 'tpl-1' });
        }
        if (method === 'POST' && url.pathname === '/api/v1/volumes') {
          return jsonResponse({ volumeId: 'vol-1', name: 'cache', hasToken: false, mountedBy: [] }, 201);
        }
        if (method === 'GET' && url.pathname === '/api/v1/volumes/vol-1') {
          return jsonResponse({ volumeId: 'vol-1', name: 'cache', hasToken: false, mountedBy: [] });
        }
        if (method === 'GET' && url.pathname === '/api/v1/volumes') {
          return jsonResponse({ volumes: [{ volumeId: 'vol-1', name: 'cache' }] });
        }
        if (method === 'POST' && url.pathname === '/api/v1/sandboxes/sbx-123/volumes') {
          return emptyResponse(204);
        }
        if (method === 'DELETE' && url.pathname === '/api/v1/volumes/vol-1') {
          return jsonResponse({ status: 'deleted', volumeId: 'vol-1' });
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();

      await sandbox.pause!();
      await sandbox.resume!();
      expect(await sandbox.getExpiresAt!()).toEqual(new Date('2026-12-16T00:10:00.000Z'));
      await sandbox.extendLifetime!(1_200_000);

      const snap = await provider.snapshot!.create('sbx-123', { name: 'checkpoint', scope: 'disk' });
      expect(snap.id).toBe('snap-1');
      expect((snap as { mode?: string }).mode).toBe('fs-only');
      expect((await provider.snapshot!.list()).map((s) => s.id)).toEqual(['snap-1']);
      await provider.snapshot!.delete('snap-1');

      const tpl = await provider.template!.create({ name: 'ubuntu', image: 'ubuntu:24.04' } as never);
      expect(tpl.id).toBe('tpl-1');
      expect((await provider.template!.list()).map((t) => t.id)).toEqual(['tpl-1']);
      await provider.template!.delete('tpl-1');

      const vol = await provider.volume!.create({ name: 'cache' });
      expect(vol).toMatchObject({ id: 'vol-1', name: 'cache' });
      expect(await provider.volume!.get('vol-1')).toMatchObject({ id: 'vol-1', name: 'cache' });
      expect((await provider.volume!.list!()).map((v) => v.id)).toEqual(['vol-1']);
      await sandbox.attachVolume!(vol, '/mnt/cache');
      await provider.volume!.delete('vol-1');

      expect(seen).toContain('POST /api/v1/sandboxes/sbx-123/pause');
      expect(seen).toContain('POST /api/v1/sandboxes/sbx-123/resume');
      expect(seen).toContain('POST /api/v1/sandboxes/sbx-123/refresh');
      expect(seen).toContain('POST /api/v1/sandboxes/sbx-123/volumes');
    });

    it('returns null from getExpiresAt and skips refresh for unlimited sandboxes', async () => {
      const seen: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        seen.push(`${method} ${url.pathname}`);
        if (method === 'POST' && url.pathname === '/api/v1/sandboxes') {
          return jsonResponse(makeSandboxDto({ timeoutSeconds: -1 }), 201);
        }
        if (method === 'GET' && url.pathname === '/api/v1/sandboxes/sbx-123') {
          return jsonResponse(makeSandboxDto({ timeoutSeconds: -1 }));
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();

      expect(await sandbox.getExpiresAt!()).toBeNull();
      await sandbox.extendLifetime!(600_000);
      expect(seen).not.toContain('POST /api/v1/sandboxes/sbx-123/refresh');
    });

    it('kills guest process and returns exitCode 124 when a streaming command times out', async () => {
      let killed = false;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (method === 'POST' && url.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto(), 201);
        }
        if (method === 'POST' && url.endsWith('/commands')) {
          return jsonResponse(
            { pid: 909, command: 'sleep 60', startedAt: '2026-12-16T00:00:00.000Z', stdinOpen: false, captured: true },
            202,
          );
        }
        if (method === 'GET' && url.endsWith('/processes/909/output/stream')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
              once: true,
            });
          });
        }
        if (method === 'DELETE' && url.endsWith('/processes/909')) {
          killed = true;
          return emptyResponse(204);
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();
      const result = await sandbox.runCommand('sleep 60', { timeout: 30, onStdout: () => {} });

      expect(result.exitCode).toBe(124);
      expect(killed).toBe(true);
    });

    it('reports SIGKILL when kill(signal) stops a running process and clears killedWith when kill throws', async () => {
      let resolveKillSeen: (() => void) | undefined;
      let rejectStream: ((err: Error) => void) | undefined;
      let resolveStreamRequested: (() => void) | undefined;
      let streamRequested = new Promise<void>((resolve) => {
        resolveStreamRequested = resolve;
      });
      const killSeen = new Promise<void>((resolve) => {
        resolveKillSeen = resolve;
      });
      let mode: 'ok' | 'fail' = 'ok';
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (method === 'POST' && url.endsWith('/api/v1/sandboxes')) {
          return jsonResponse(makeSandboxDto(), 201);
        }
        if (method === 'POST' && url.endsWith('/commands')) {
          return jsonResponse(
            { pid: 505, command: 'sleep 60', startedAt: '2026-12-16T00:00:00.000Z', stdinOpen: false, captured: true },
            202,
          );
        }
        if (method === 'GET' && url.endsWith('/processes/505/output/stream')) {
          resolveStreamRequested?.();
          if (mode === 'ok') {
            await killSeen;
            return sseResponse([
              { type: 'snapshot', output: { pid: 505, running: true, stdout: '', stderr: '', truncated: false, droppedChars: 0 } },
              { type: 'exit', exitCode: 137 },
            ]);
          }
          return new Promise<Response>((_resolve, reject) => {
            rejectStream = reject;
          });
        }
        if (method === 'DELETE' && url.endsWith('/processes/505')) {
          if (mode === 'fail') {
            return jsonResponse({ error: { code: 'internal_error', message: 'kill failed' } }, 500);
          }
          resolveKillSeen?.();
          return emptyResponse(204);
        }
        return emptyResponse(204);
      };

      const provider = corevelos({ apiKey: 'cv_test', apiBaseUrl: 'https://api.corevelos.test', fetch: mockFetch });
      const sandbox = await provider.instances.create();

      // Calling kill('SIGTERM') while running should report SIGKILL, not SIGTERM.
      mode = 'ok';
      const exited: Array<{ exitCode: number | null; signal: string | null }> = [];
      const proc = await sandbox.startProcess('sleep 60', {
        onExit: (event) => exited.push(event),
      });
      await streamRequested;
      await proc.kill('SIGTERM');
      const waited = await proc.wait({ timeout: 5000 });
      expect(waited.exitCode).toBe(137);
      expect(waited.signal).toBe('SIGKILL');
      expect((await proc.status()).signal).toBe('SIGKILL');
      expect(exited).toEqual([{ exitCode: 137, signal: 'SIGKILL' }]);

      // If commands.kill rejects before exit, killedWith must reset so stream errors surface.
      mode = 'fail';
      streamRequested = new Promise<void>((resolve) => {
        resolveStreamRequested = resolve;
      });
      const failingProc = await sandbox.startProcess('sleep 60');
      await streamRequested;
      await expect(failingProc.kill('SIGTERM')).rejects.toThrow();
      rejectStream?.(new Error('stream dropped'));
      await expect(failingProc.wait({ timeout: 5000 })).rejects.toThrow(/stream dropped/);
    });
  });
});
