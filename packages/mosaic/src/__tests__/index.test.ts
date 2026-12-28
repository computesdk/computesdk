import { afterEach, describe, expect, it, vi } from 'vitest';
import { compute } from 'computesdk';
import { mosaic } from '../index.js';
import type { MosaicTemplateOptions } from '../index.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

interface Call {
  url: string;
  method: string;
  body?: any;
}

/** Route a fake Mosaic gateway, recording what the provider asked it for. */
function gateway(routes: Record<string, (body: any, url: URL) => Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(input), method, body });
    const route = routes[`${method} ${url.pathname}`];
    if (!route) throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    return route(body, url);
  }) as typeof fetch;
  return calls;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const config = { baseUrl: 'https://sandbox.example.test', apiKey: 'secret' };

describe('Mosaic ComputeSDK provider', () => {
  it('measures the public ComputeSDK create and runCommand path', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-1', state: 'running', tti_ms: 11 }),
      'POST /v1/sandboxes/sbx-1/exec': () =>
        json({ stdout: 'v20.11.0\n', stderr: '', exit_code: 0, tti_ms: 18 }),
      'DELETE /v1/sandboxes/sbx-1': () => new Response(null, { status: 204 }),
    });

    const sdk = compute({ provider: mosaic(config) });
    const sandbox = await sdk.sandbox.create({ templateId: 'node-20', memoryMb: 4096, vcpus: 2 });
    const result = await sandbox.runCommand('node -v');
    await sandbox.destroy();

    expect(result.stdout).toBe('v20.11.0\n');
    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => [call.method, new URL(call.url).pathname])).toEqual([
      ['POST', '/v1/sandboxes'],
      ['POST', '/v1/sandboxes/sbx-1/exec'],
      ['DELETE', '/v1/sandboxes/sbx-1'],
    ]);
    expect(calls[0].body).toEqual({
      template: 'node-20',
      memory_mb: 4096,
      vcpu: 2,
      enable_ssh: false,
      network_enabled: true,
    });
  });

  it('maps ComputeSDK runtime and resource options', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-python', state: 'running', tti_ms: 1 }),
    });

    const provider = mosaic({ baseUrl: config.baseUrl });
    await provider.sandbox.create({ runtime: 'python', memoryMiB: 2048, cpus: 1 });

    expect(calls[0].body).toEqual({
      template: 'python-3.11',
      memory_mb: 2048,
      vcpu: 1,
      enable_ssh: false,
      network_enabled: true,
    });
  });

  it('gives a sandbox egress unless the caller turns it off', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-air', state: 'running', tti_ms: 1 }),
    });

    await mosaic({ ...config, networkEnabled: false }).sandbox.create();

    expect(calls[0].body.network_enabled).toBe(false);
  });

  it('boots an environment when the template is not stock and passes OCI image directly', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-env', state: 'running', tti_ms: 1 }),
    });

    const provider = mosaic(config);
    await provider.sandbox.create({ templateId: 'my-toolchain' });
    await provider.sandbox.create({ image: 'python:3.12-slim' });
    await provider.sandbox.create({ snapshotId: 'snap-123' });

    expect(calls[0].body.snapshot_id).toBe('my-toolchain');
    expect(calls[1].body.image).toBe('python:3.12-slim');
    expect(calls[1].body.snapshot_id).toBeUndefined();
    expect(calls[2].body.snapshot_id).toBe('snap-123');
    expect(calls.every((call) => call.body.template === undefined)).toBe(true);
  });

  it('labels a sandbox so an agent can find it again', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-labelled', state: 'running', tti_ms: 1 }),
    });

    await mosaic(config).sandbox.create({ metadata: { session_id: 'abc' } });

    expect(calls[0].body.metadata).toEqual({ session_id: 'abc' });
  });

  it('detaches a background command through the shell tier, not a durable process', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-bg', state: 'running', tti_ms: 1 }),
      'POST /v1/sandboxes/sbx-bg/exec': () =>
        json({ stdout: '@@computesdk-job ok 4242\n', stderr: '', exit_code: 0 }),
    });

    const sandbox = await mosaic(config).sandbox.create();
    const result = await sandbox.runCommand('npm run dev', { background: true, cwd: '/workspace/app' });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'POST /v1/sandboxes',
      'POST /v1/sandboxes/sbx-bg/exec',
    ]);
    const encoded = /printf '%s' '([^']+)'/.exec(calls[1].body.cmd as string)?.[1] ?? '';
    const launch = Buffer.from(encoded, 'base64').toString('utf8');
    expect(launch).toContain('setsid');
    expect(launch).toContain('npm run dev');
    expect(launch).toContain('/workspace/app');
  });

  it('mints a preview URL for a port', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-web', state: 'running', tti_ms: 1 }),
      'POST /v1/sandboxes/sbx-web/previews': () =>
        json({ id: 'pv-1', sandbox_id: 'sbx-web', port: 3000, url: 'https://pv-1.preview.example', expires_at_ns: 1 }),
    });

    const sandbox = await mosaic(config).sandbox.create();

    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://pv-1.preview.example');
    expect(calls[1].body).toEqual({ port: 3000, expires_in_seconds: 3600 });
  });

  it('refuses a non-https preview without minting one', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-http', state: 'running', tti_ms: 1 }),
    });

    const sandbox = await mosaic(config).sandbox.create();

    await expect(sandbox.getUrl({ port: 3000, protocol: 'http' })).rejects.toThrow(/served over https/);
    expect(calls).toHaveLength(1);
  });

  it('treats a configured default that is not stock as an environment', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-default-env', state: 'running', tti_ms: 1 }),
    });

    await mosaic({ ...config, template: 'my-toolchain' }).sandbox.create();

    expect(calls[0].body.snapshot_id).toBe('my-toolchain');
    expect(calls[0].body.template).toBeUndefined();
  });

  it('reads and writes workspace files over the files API', async () => {
    const written: string[] = [];
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-fs', state: 'running', tti_ms: 1 }),
      'PUT /v1/sandboxes/sbx-fs/files/content': (body) => {
        written.push(Buffer.from(body.content_base64, 'base64').toString('utf8'));
        return json({ path: body.path, content_base64: body.content_base64, size: 5 });
      },
      'GET /v1/sandboxes/sbx-fs/files/content': (_body, url) =>
        json({
          path: url.searchParams.get('path'),
          content_base64: Buffer.from('hello').toString('base64'),
          size: 5,
        }),
      'GET /v1/sandboxes/sbx-fs/files': () =>
        json({
          path: '/workspace',
          entries: [
            { name: 'app', path: '/workspace/app', kind: 'directory', size: 0, modified_at_ns: 1_000_000 },
            { name: 'a.txt', path: '/workspace/a.txt', kind: 'file', size: 5, modified_at_ns: 2_000_000 },
          ],
        }),
      'POST /v1/sandboxes/sbx-fs/files/mkdir': () => new Response(null, { status: 204 }),
      'DELETE /v1/sandboxes/sbx-fs/files/content': () => new Response(null, { status: 204 }),
    });

    const sandbox = await mosaic(config).sandbox.create();
    await sandbox.filesystem.writeFile('/workspace/a.txt', 'hello');
    const content = await sandbox.filesystem.readFile('/workspace/a.txt');
    await sandbox.filesystem.mkdir('/workspace/app');
    const entries = await sandbox.filesystem.readdir('/workspace');
    await sandbox.filesystem.remove('/workspace/a.txt');

    expect(written).toEqual(['hello']);
    expect(content).toBe('hello');
    expect(entries).toEqual([
      { name: 'app', type: 'directory', size: 0, modified: new Date(1) },
      { name: 'a.txt', type: 'file', size: 5, modified: new Date(2) },
    ]);
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true);
  });

  it('falls back to the shell for paths the files API cannot reach', async () => {
    const commands: string[] = [];
    gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-etc', state: 'running', tti_ms: 1 }),
      'POST /v1/sandboxes/sbx-etc/exec': (body) => {
        commands.push(body.cmd);
        return json({ stdout: 'outside\n', stderr: '', exit_code: 0, tti_ms: 1 });
      },
    });

    const sandbox = await mosaic(config).sandbox.create();

    expect(await sandbox.filesystem.readFile('/etc/note')).toBe('outside\n');
    expect(commands[0]).toBe("cat -- '/etc/note'");
  });

  it('checkpoints a sandbox as a named snapshot', async () => {
    const calls = gateway({
      'POST /v1/sandboxes/sbx-1/snapshots': () =>
        json({
          id: 'snap-1',
          name: 'my-toolchain',
          source_sandbox_id: 'sbx-1',
          template: 'node-20',
          memory_mb: 4096,
          vcpu: 2,
          created_at_ns: 3_000_000,
          state: 'ready',
        }),
    });

    const snapshot = await mosaic(config).snapshot!.create('sbx-1', { name: 'my-toolchain' });

    expect(calls[0].body).toEqual({ name: 'my-toolchain' });
    expect(snapshot).toEqual({
      id: 'snap-1',
      provider: 'mosaic',
      createdAt: new Date(3),
      metadata: { name: 'my-toolchain', template: 'node-20', memoryMb: 4096, vcpu: 2 },
    });
  });

  it('builds a template from a container image and waits for it', async () => {
    let polls = 0;
    gateway({
      'POST /v1/environments': () => json({ id: 'op-1', kind: 'environment.build', status: 'pending' }, 202),
      'GET /v1/operations/op-1': () => {
        polls += 1;
        if (polls < 2) return json({ id: 'op-1', status: 'running' });
        return json({
          id: 'op-1',
          status: 'succeeded',
          environment: {
            id: 'snap-img',
            name: 'my-env',
            source_sandbox_id: 'sbx-builder',
            template: 'custom-image',
            memory_mb: 4096,
            vcpu: 2,
            created_at_ns: 4_000_000,
            state: 'ready',
            source_image: 'python:3.12-slim',
            source_image_digest: 'sha256:abc',
          },
        });
      },
    });

    const options: MosaicTemplateOptions = { name: 'my-env', image: 'python:3.12-slim' };
    const template = await mosaic(config).template!.create(options);

    expect(template.id).toBe('snap-img');
    expect(template.metadata.sourceImage).toBe('python:3.12-slim');
    expect(template.metadata.sourceImageDigest).toBe('sha256:abc');
  }, 30_000);

  it('says what a template needs when no image is given', async () => {
    await expect(mosaic(config).template!.create({ name: 'my-env' })).rejects.toThrow(/pass `image`/);
  });

  it('lists only image-built environments as templates', async () => {
    gateway({
      'GET /v1/snapshots': () =>
        json({
          snapshots: [
            {
              id: 'snap-plain',
              source_sandbox_id: 'sbx-1',
              template: 'node-20',
              memory_mb: 4096,
              vcpu: 2,
              created_at_ns: 1_000_000,
              state: 'ready',
            },
            {
              id: 'snap-img',
              source_sandbox_id: 'sbx-2',
              template: 'custom-image',
              memory_mb: 4096,
              vcpu: 2,
              created_at_ns: 2_000_000,
              state: 'ready',
              source_image: 'golang:1.23',
            },
          ],
        }),
    });

    const provider = mosaic(config);

    expect((await provider.template!.list()).map((entry) => entry.id)).toEqual(['snap-img']);
    expect((await provider.snapshot!.list()).map((entry) => entry.id)).toEqual(['snap-plain', 'snap-img']);
    expect((await provider.snapshot!.list({ sandboxId: 'sbx-2' })).map((entry) => entry.id)).toEqual(['snap-img']);
  });

  it('reports a missing sandbox as absent rather than as a failure', async () => {
    gateway({
      'GET /v1/sandboxes/gone': () => json({ error: 'not_found', message: 'no such sandbox' }, 404),
      'DELETE /v1/sandboxes/gone': () => json({ error: 'not_found', message: 'no such sandbox' }, 404),
    });

    const provider = mosaic(config);

    expect(await provider.sandbox.getById('gone')).toBeNull();
    await expect(provider.sandbox.destroy('gone')).resolves.toBeUndefined();
  });

  it('creates a burst of sandboxes without putting every request in flight at once', async () => {
    let inFlight = 0;
    let peak = 0;
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    globalThis.fetch = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await answered;
      inFlight -= 1;
      return json({ id: 'sbx-burst', state: 'running', tti_ms: 9 });
    }) as typeof fetch;

    const provider = mosaic({ ...config, maxConcurrentRequests: 4 });
    const burst = Promise.all(Array.from({ length: 20 }, () => provider.sandbox.create({})));
    // Let every create reach the queue before any of them is answered.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(peak).toBe(4);

    answer();
    await burst;
    expect(peak).toBe(4);
  });

  it('lets a queued request through when the ones ahead of it are long-running', async () => {
    let started = 0;
    globalThis.fetch = vi.fn(async () => {
      started += 1;
      // A command that runs for minutes never frees its slot on its own.
      await new Promise(() => {});
      return json({});
    }) as typeof fetch;

    const provider = mosaic({ ...config, maxConcurrentRequests: 1 });
    void provider.sandbox.create({}).catch(() => {});
    void provider.sandbox.create({}).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(started).toBe(2);
  });

  it('spends the caller timeout on the request, not on the queue', async () => {
    let released = () => {};
    const holder = new Promise<void>((resolve) => {
      released = resolve;
    });
    let answered = 0;
    globalThis.fetch = vi.fn(async (_url, init?: RequestInit) => {
      if (answered === 0) {
        answered += 1;
        await holder;
      } else {
        answered += 1;
      }
      expect((init?.signal as AbortSignal | undefined)?.aborted).toBe(false);
      return json({ id: 'sbx-timeout', state: 'running', tti_ms: 4 });
    }) as typeof fetch;

    const first = mosaic({ ...config, maxConcurrentRequests: 1 }).sandbox.create({});
    // Queued behind a request that outlives the second caller's own deadline.
    const second = mosaic({ ...config, maxConcurrentRequests: 1, requestTimeoutMs: 300 }).sandbox.create({});

    await expect(second).resolves.toMatchObject({ sandboxId: 'sbx-timeout' });
    released();
    await first;
  });

  it('keeps the gateway remediation in the error it throws', async () => {
    gateway({
      'POST /v1/sandboxes': () =>
        json(
          {
            error: 'unsupported_shape',
            message: 'node-20 is served at 4096 MB / 2 vCPU',
            remediation: 'Ask for one of the published shapes',
          },
          400,
        ),
    });

    await expect(mosaic(config).sandbox.create({ memoryMb: 65_536 })).rejects.toThrow(
      /unsupported_shape: node-20 is served at 4096 MB \/ 2 vCPU: Ask for one of the published shapes/,
    );
  });
  it('reads a file larger than one files request in pinned 8 MiB ranges', async () => {
    const chunk = 8 * 1024 * 1024;
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-big', state: 'running' }),
      'GET /v1/sandboxes/sbx-big/files/content': (_body, url) => {
        const offset = Number(url.searchParams.get('offset'));
        const size = offset === 0 ? chunk : 3;
        const content = Buffer.alloc(size, offset === 0 ? 'a' : 'b').toString('base64');
        return json({ path: 'big', content_base64: content, size, offset, total_size: chunk + 3, version: 'v1', eof: offset > 0 });
      },
    });

    const sandbox = await mosaic(config).sandbox.create();
    const text = await sandbox.filesystem.readFile('/workspace/big');

    expect(text.length).toBe(chunk + 3);
    expect(text.endsWith('bbb')).toBe(true);
    const reads = calls.filter((call) => call.method === 'GET').map((call) => new URL(call.url).searchParams);
    expect(reads.map((query) => [query.get('offset'), query.get('version')])).toEqual([
      ['0', null],
      [String(chunk), 'v1'],
    ]);
  });

  it('reads through a symlink the files API refuses to follow', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-link', state: 'running' }),
      'GET /v1/sandboxes/sbx-link/files/content': () =>
        json({ error: { code: 'invalid_path', message: 'path is a symlink' } }, 400),
      'POST /v1/sandboxes/sbx-link/exec': () => json({ stdout: 'payload', stderr: '', exit_code: 0 }),
    });

    const sandbox = await mosaic(config).sandbox.create();

    expect(await sandbox.filesystem.readFile('/workspace/link.txt')).toBe('payload');
    expect(calls.at(-1)?.body.cmd).toContain("cat -- '/workspace/link.txt'");
  });

  it('writes a file too big for one exec body through staged uploads', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-up', state: 'running' }),
      'PUT /v1/sandboxes/sbx-up/files/content': () => json({ path: 'part', size: 1 }),
      'POST /v1/sandboxes/sbx-up/exec': (body) => {
        if (body.cmd.startsWith('mktemp -d')) {
          return json({ stdout: '/tmp/.mosaic-stage-12345678\n', stderr: '', exit_code: 0 });
        }
        return json({ stdout: '', stderr: '', exit_code: 0 });
      },
    });

    const sandbox = await mosaic(config).sandbox.create();
    await sandbox.filesystem.writeFile('/var/tmp/big.txt', 'x'.repeat(100 * 1024));

    const execs = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/exec'));
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    expect(execs.every((call) => JSON.stringify(call.body).length < 1024)).toBe(true);
    expect(execs[1].body.cmd).toContain("cat -- '/tmp/.mosaic-stage-12345678/data' > '/var/tmp/big.txt'");
    expect(execs[2].body.cmd).toBe("rm -rf -- '/tmp/.mosaic-stage-12345678'");
  });

  it('routes /tmp natively through the files API, uses native exists, and treats absent remove as idempotent', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-native', state: 'running' }),
      'PUT /v1/sandboxes/sbx-native/files/content': () => json({ path: '/tmp/a.txt', size: 2 }),
      'GET /v1/sandboxes/sbx-native/files': () =>
        json({ entries: [{ name: 'a.txt', path: '/tmp/a.txt', kind: 'file', size: 2, modified_at_ns: 1_000_000 }] }),
      'DELETE /v1/sandboxes/sbx-native/files/content': () =>
        json({ error: 'delete_failed', message: 'not found' }, 404),
    });

    const sandbox = await mosaic(config).sandbox.create();
    await sandbox.filesystem.writeFile('/tmp/a.txt', 'hi');
    expect(await sandbox.filesystem.exists('/tmp/a.txt')).toBe(true);
    expect(await sandbox.filesystem.exists('/tmp/missing.txt')).toBe(false);
    await expect(sandbox.filesystem.remove('/tmp/missing.txt')).resolves.toBeUndefined();
    expect(calls.some((call) => call.url.endsWith('/exec'))).toBe(false);
  });

  it('pauses and resumes the same sandbox through its native handle', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-nap', state: 'running' }),
      'POST /v1/sandboxes/sbx-nap/pause': () => json({ id: 'sbx-nap', state: 'paused' }),
      'POST /v1/sandboxes/sbx-nap/resume': () => json({ id: 'sbx-nap', state: 'running' }),
    });

    const sandbox = await mosaic(config).sandbox.create();
    const native = sandbox.getInstance();
    await native.pause({ killProcesses: true });
    expect(native.state).toBe('paused');
    await native.resume();

    expect(native.state).toBe('running');
    expect(calls.slice(1).map((call) => [new URL(call.url).pathname, call.body])).toEqual([
      ['/v1/sandboxes/sbx-nap/pause', { kill_processes: true }],
      ['/v1/sandboxes/sbx-nap/resume', {}],
    ]);
  });

  it('pauses and resumes through the ComputeSDK instance and declares what survives', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-life', state: 'running' }),
      'POST /v1/sandboxes/sbx-life/pause': () => json({ id: 'sbx-life', state: 'paused' }),
      'POST /v1/sandboxes/sbx-life/resume': () => json({ id: 'sbx-life', state: 'running' }),
    });

    const provider = mosaic(config);
    const sandbox = await provider.sandbox.create();
    await sandbox.pause!();
    expect(sandbox.getInstance().state).toBe('paused');
    await sandbox.resume!();

    expect(sandbox.getInstance().state).toBe('running');
    expect(calls.slice(1).map((call) => [new URL(call.url).pathname, call.body])).toEqual([
      ['/v1/sandboxes/sbx-life/pause', {}],
      ['/v1/sandboxes/sbx-life/resume', {}],
    ]);
    expect(provider.sandbox.pause).toEqual({ memory: true });
    expect(provider.snapshot!.capabilities).toEqual({ scope: 'rootfs', memory: true, destroysSource: false });
  });

  it('runs long commands detached, polls logs through draining, and preserves stdout, stderr, and exitCode', async () => {
    vi.useFakeTimers();
    const logQueries: string[] = [];
    let pollCount = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-long', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-long/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-long/processes' && init?.method === 'POST') {
        const headers = init.headers as Record<string, string>;
        expect(headers['idempotency-key']).toBeTruthy();
        expect(JSON.parse(String(init.body))).toEqual({
          cmd: 'build.sh',
          timeout_ms: 600_000,
          pty: false,
        });
        return json({ id: 'proc-1', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-long/processes/proc-1/input' && init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ data: '', close: true });
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-long/processes/proc-1/logs') {
        logQueries.push(url.search);
        pollCount += 1;
        if (pollCount === 1) {
          return json({
            stdout: 'step 1\n',
            stderr: '',
            next_stdout_offset: 7,
            next_stderr_offset: 0,
            state: 'running',
          });
        }
        if (pollCount === 2) {
          return json({
            stdout: 'step 2\n',
            stderr: 'warn\n',
            next_stdout_offset: 14,
            next_stderr_offset: 5,
            state: 'finished',
            draining: true,
          });
        }
        if (pollCount === 3) {
          return json({
            stdout: 'done\n',
            stderr: '',
            next_stdout_offset: 19,
            next_stderr_offset: 5,
            state: 'finished',
            draining: false,
          });
        }
        if (pollCount === 4) {
          // Simulate final bytes written between the guest's log read and exit check.
          return json({
            stdout: 'tail\n',
            stderr: '',
            next_stdout_offset: 24,
            next_stderr_offset: 5,
            state: 'finished',
            draining: false,
          });
        }
        return json({
          stdout: '',
          stderr: '',
          next_stdout_offset: 24,
          next_stderr_offset: 5,
          state: 'finished',
          draining: false,
        });
      }
      if (url.pathname === '/v1/sandboxes/sbx-long/processes/proc-1' && init?.method === 'GET') {
        return json({ id: 'proc-1', state: 'finished', exit_code: 2 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const runPromise = sandbox.runCommand('build.sh', { timeout: 600_000 });

    await vi.runAllTimersAsync();
    const result = await runPromise;

    expect(result.stdout).toBe('step 1\nstep 2\ndone\ntail\n');
    expect(result.stderr).toBe('warn\n');
    expect(result.exitCode).toBe(2);
    expect(logQueries).toEqual([
      '?stdout_offset=0&stderr_offset=0',
      '?stdout_offset=7&stderr_offset=0',
      '?stdout_offset=14&stderr_offset=5',
      '?stdout_offset=19&stderr_offset=5',
      '?stdout_offset=24&stderr_offset=5',
    ]);
  });

  it('returns a detached command once it exits even if background descendants keep it draining', async () => {
    vi.useFakeTimers();
    const methods: string[] = [];
    let logPolls = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      methods.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-bg', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-bg/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-bg/processes' && init?.method === 'POST') {
        return json({ id: 'proc-bg', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-bg/processes/proc-bg/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-bg/processes/proc-bg/logs') {
        logPolls += 1;
        const first = logPolls === 1;
        return json({
          stdout: first ? '321\n' : '',
          stderr: '',
          next_stdout_offset: 4,
          next_stderr_offset: 0,
          state: 'finished',
          draining: true,
        });
      }
      if (url.pathname === '/v1/sandboxes/sbx-bg/processes/proc-bg' && init?.method === 'GET') {
        return json({ id: 'proc-bg', state: 'finished', draining: true, exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const started = Date.now();
    const runPromise = sandbox.runCommand('nohup sh -c "while :; do sleep 1; done" >/dev/null 2>&1 & echo $!', {
      timeout: 120_000,
    });

    await vi.runAllTimersAsync();
    const result = await runPromise;

    expect(result.stdout).toBe('321\n');
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(methods).not.toContain('DELETE /v1/sandboxes/sbx-bg/processes/proc-bg');
  });

  it('survives dropped connections and transient 502/409 errors on start, poll, and info without duplicate launches', async () => {
    vi.useFakeTimers();
    const seenStartKeys: string[] = [];
    let startAttempts = 0;
    let pollAttempts = 0;
    let infoAttempts = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-retry', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-retry/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-retry/processes' && init?.method === 'POST') {
        startAttempts += 1;
        seenStartKeys.push((init.headers as Record<string, string>)['idempotency-key']);
        if (startAttempts === 1) throw new TypeError('fetch failed: socket hang up');
        if (startAttempts === 2) {
          return json({ error: 'idempotency_key_in_flight', retryable: true }, 409);
        }
        return json({ id: 'proc-retry', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-retry/processes/proc-retry/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-retry/processes/proc-retry/logs') {
        pollAttempts += 1;
        if (pollAttempts === 1) throw new TypeError('fetch failed: ECONNRESET');
        if (pollAttempts === 2) return new Response('bad gateway', { status: 502 });
        if (pollAttempts === 3) {
          return json({
            stdout: 'recovered\n',
            stderr: '',
            next_stdout_offset: 10,
            next_stderr_offset: 0,
            state: 'finished',
          });
        }
        return json({
          stdout: '',
          stderr: '',
          next_stdout_offset: 10,
          next_stderr_offset: 0,
          state: 'finished',
        });
      }
      if (url.pathname === '/v1/sandboxes/sbx-retry/processes/proc-retry' && init?.method === 'GET') {
        infoAttempts += 1;
        if (infoAttempts === 1) return new Response('service unavailable', { status: 503 });
        return json({ id: 'proc-retry', state: 'finished', exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const runPromise = sandbox.runCommand('long-task', { timeout: 60_000 });

    await vi.runAllTimersAsync();
    const result = await runPromise;

    expect(result.stdout).toBe('recovered\n');
    expect(result.exitCode).toBe(0);
    expect(startAttempts).toBe(3);
    expect(new Set(seenStartKeys).size).toBe(1);
    expect(pollAttempts).toBe(4);
    expect(infoAttempts).toBe(2);
  });

  it('fails immediately on non-transient 4xx errors and stops after bounded retries', async () => {
    vi.useFakeTimers();
    let pollCalls = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-err', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/processes' && init?.method === 'POST') {
        return json({ id: 'proc-err', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/processes/proc-err/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/processes/proc-err/logs') {
        pollCalls += 1;
        return json({ error: 'not_found', message: 'sandbox destroyed' }, 404);
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    await expect(sandbox.runCommand('task', { timeout: 60_000 })).rejects.toThrow(/404.*sandbox destroyed/);
    expect(pollCalls).toBe(1);

    let transientCalls = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes/sbx-err/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/processes' && init?.method === 'POST') {
        return json({ id: 'proc-flaky', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/processes/proc-flaky/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-err/processes/proc-flaky/logs') {
        transientCalls += 1;
        return new Response('bad gateway', { status: 502 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const flaky = sandbox.runCommand('task', { timeout: 60_000 });
    const rejection = expect(flaky).rejects.toThrow(/502/);
    await vi.runAllTimersAsync();
    await rejection;
    expect(transientCalls).toBe(6);
  });

  it('kills the detached process and rejects when the command timeout expires', async () => {
    vi.useFakeTimers();
    let killed = false;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-to', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-to/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-to/processes' && init?.method === 'POST') {
        return json({ id: 'proc-to', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-to/processes/proc-to/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-to/processes/proc-to/logs') {
        return json({
          stdout: '',
          stderr: '',
          next_stdout_offset: 0,
          next_stderr_offset: 0,
          state: 'running',
        });
      }
      if (url.pathname === '/v1/sandboxes/sbx-to/processes/proc-to' && init?.method === 'DELETE') {
        killed = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const runPromise = sandbox.runCommand('sleep 120', { timeout: 60_000 });
    const rejection = expect(runPromise).rejects.toThrow(/timed out after 60000ms/);
    await vi.runAllTimersAsync();
    await rejection;
    expect(killed).toBe(true);
  });

  it('falls back to /exec when POST /processes is refused before launch for keep_no_output or isolated live recovery', async () => {
    for (const refusal of [
      { status: 409, body: JSON.stringify({ error: 'keep_no_output' }) },
      { status: 400, body: JSON.stringify({ error: 'process deadlines is outside the isolated live recovery subset' }) },
    ]) {
      let execCalls = 0;
      globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
          return json({ id: 'sbx-fb', state: 'running', tti_ms: 5 });
        }
        if (url.pathname === '/v1/sandboxes/sbx-fb/processes' && init?.method === 'POST') {
          return new Response(refusal.body, { status: refusal.status });
        }
        if (url.pathname === '/v1/sandboxes/sbx-fb/exec' && init?.method === 'POST') {
          execCalls += 1;
          return json({ stdout: 'fallback-ok\n', stderr: '', exit_code: 0, duration_ms: 12 });
        }
        throw new Error(`Unexpected request: ${init?.method} ${url}`);
      }) as typeof fetch;

      const sandbox = await mosaic(config).sandbox.create();
      const result = await sandbox.runCommand('long-task', { timeout: 60_000 });
      expect(result.stdout).toBe('fallback-ok\n');
      expect(result.exitCode).toBe(0);
      expect(execCalls).toBe(1);
    }
  });

  it('does not retry non-transport errors such as invalid env var names', async () => {
    let fetchCalls = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-env-err', state: 'running', tti_ms: 5 });
      }
      fetchCalls += 1;
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    await expect(
      sandbox.runCommand('echo hi', { timeout: 60_000, env: { 'BAD-NAME': '1' } }),
    ).rejects.toThrow(/Invalid environment variable name/);
    expect(fetchCalls).toBe(0);
  });

  it('kills the detached process best-effort when polling or stdin-close fails after start', async () => {
    for (const failureStage of ['stdin-close', 'poll'] as const) {
      let killed = false;
      globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
          return json({ id: 'sbx-kill', state: 'running', tti_ms: 5 });
        }
        if (url.pathname === '/v1/sandboxes/sbx-kill/exec' && init?.method === 'POST') {
          return new Response(null, { status: 405 });
        }
        if (url.pathname === '/v1/sandboxes/sbx-kill/processes' && init?.method === 'POST') {
          return json({ id: 'proc-kill', state: 'running', exit_code: null }, 201);
        }
        if (url.pathname === '/v1/sandboxes/sbx-kill/processes/proc-kill/input' && init?.method === 'POST') {
          if (failureStage === 'stdin-close') {
            return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 });
          }
          return new Response(null, { status: 204 });
        }
        if (url.pathname === '/v1/sandboxes/sbx-kill/processes/proc-kill/logs' && init?.method === 'GET') {
          return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 });
        }
        if (url.pathname === '/v1/sandboxes/sbx-kill/processes/proc-kill' && init?.method === 'DELETE') {
          killed = true;
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected request: ${init?.method} ${url}`);
      }) as typeof fetch;

      const sandbox = await mosaic(config).sandbox.create();
      await expect(sandbox.runCommand('long-task', { timeout: 60_000 })).rejects.toThrow(/500/);
      expect(killed).toBe(true);
    }
  });

  it('streams detached command logs over SSE without polling backoff', async () => {
    const encoder = new TextEncoder();
    const logQueries: string[] = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-sse', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse/processes' && init?.method === 'POST') {
        return json({ id: 'proc-sse', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse/processes/proc-sse/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse/processes/proc-sse/stream' && init?.method === 'GET') {
        expect(url.search).toBe('?stdout_offset=0&stderr_offset=0');
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `event: logs\ndata: ${JSON.stringify({ stdout: 'hello\n', stderr: '', next_stdout_offset: 6, next_stderr_offset: 0, state: 'running' })}\n\n`,
            ));
            controller.enqueue(encoder.encode(
              `event: logs\ndata: ${JSON.stringify({ stdout: 'world\n', stderr: 'warn\n', next_stdout_offset: 12, next_stderr_offset: 5, state: 'finished', draining: false })}\n\n`,
            ));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse/processes/proc-sse/logs' && init?.method === 'GET') {
        logQueries.push(url.search);
        return json({ stdout: '', stderr: '', next_stdout_offset: 12, next_stderr_offset: 5, state: 'finished', draining: false });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse/processes/proc-sse' && init?.method === 'GET') {
        return json({ id: 'proc-sse', state: 'finished', exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const result = await sandbox.runCommand('build.sh', { timeout: 120_000 });

    expect(result.stdout).toBe('hello\nworld\n');
    expect(result.stderr).toBe('warn\n');
    expect(result.exitCode).toBe(0);
    // Only the single trailing drain call after SSE delivered state=finished.
    expect(logQueries).toEqual(['?stdout_offset=12&stderr_offset=5']);
  });

  it('falls back to /logs polling from the last streamed offset when SSE drops mid-command', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const logQueries: string[] = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-drop', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-drop/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-drop/processes' && init?.method === 'POST') {
        return json({ id: 'proc-drop', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-drop/processes/proc-drop/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-drop/processes/proc-drop/stream' && init?.method === 'GET') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `event: logs\ndata: ${JSON.stringify({ stdout: 'part1\n', stderr: '', next_stdout_offset: 6, next_stderr_offset: 0, state: 'running' })}\n\n`,
            ));
            controller.enqueue(encoder.encode('event: error\ndata: {"error":"dropped"}\n\n'));
            controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/v1/sandboxes/sbx-drop/processes/proc-drop/logs' && init?.method === 'GET') {
        logQueries.push(url.search);
        if (logQueries.length === 1) {
          return json({ stdout: 'part2\n', stderr: '', next_stdout_offset: 12, next_stderr_offset: 0, state: 'finished', draining: false });
        }
        return json({ stdout: '', stderr: '', next_stdout_offset: 12, next_stderr_offset: 0, state: 'finished', draining: false });
      }
      if (url.pathname === '/v1/sandboxes/sbx-drop/processes/proc-drop' && init?.method === 'GET') {
        return json({ id: 'proc-drop', state: 'finished', exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const runPromise = sandbox.runCommand('build.sh', { timeout: 120_000 });
    await vi.runAllTimersAsync();
    const result = await runPromise;

    expect(result.stdout).toBe('part1\npart2\n');
    expect(result.exitCode).toBe(0);
    expect(logQueries).toEqual([
      '?stdout_offset=6&stderr_offset=0',
      '?stdout_offset=12&stderr_offset=0',
    ]);
  });

  it('bounds SSE draining grace when background descendants keep a finished process draining', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-sse-bg', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-bg/exec' && init?.method === 'POST') {
        return new Response(null, { status: 405 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-bg/processes' && init?.method === 'POST') {
        return json({ id: 'proc-sse-bg', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-bg/processes/proc-sse-bg/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-bg/processes/proc-sse-bg/stream' && init?.method === 'GET') {
        const signal = init.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `event: logs\ndata: ${JSON.stringify({ stdout: 'bg\n', stderr: '', next_stdout_offset: 3, next_stderr_offset: 0, state: 'finished', draining: true })}\n\n`,
            ));
            signal?.addEventListener('abort', () => {
              controller.error(signal.reason ?? new Error('aborted'));
            }, { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-bg/processes/proc-sse-bg/logs' && init?.method === 'GET') {
        return json({ stdout: '', stderr: '', next_stdout_offset: 3, next_stderr_offset: 0, state: 'finished', draining: true });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-bg/processes/proc-sse-bg' && init?.method === 'GET') {
        return json({ id: 'proc-sse-bg', state: 'finished', draining: true, exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const started = Date.now();
    try {
      const runPromise = sandbox.runCommand('bg.sh', { timeout: 120_000 });
      await vi.runAllTimersAsync();
      const result = await runPromise;

      expect(result.stdout).toBe('bg\n');
      expect(result.exitCode).toBe(0);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not hold a requestQueue slot across an open SSE stream', async () => {
    const { subscribe, unsubscribe } = await import('node:diagnostics_channel');
    const encoder = new TextEncoder();
    let finishStream!: () => void;
    let streamOpened!: () => void;
    const streamOpenedPromise = new Promise<void>((resolve) => {
      streamOpened = resolve;
    });
    const queueEvents: Array<{ event: string; inFlight: number; queued: boolean }> = [];
    const onQueue = (msg: unknown) => {
      queueEvents.push(msg as { event: string; inFlight: number; queued: boolean });
    };
    subscribe('mosaic:benchmark:adapter_queue', onQueue);

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-sse-slot', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-slot/processes' && init?.method === 'POST') {
        return json({ id: 'proc-sse-slot', state: 'running', exit_code: null });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-slot/processes/proc-sse-slot/input' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-slot/processes/proc-sse-slot/stream' && init?.method === 'GET') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamOpened();
            finishStream = () => {
              controller.enqueue(encoder.encode(
                `event: logs\ndata: ${JSON.stringify({ stdout: 'done\n', stderr: '', next_stdout_offset: 5, next_stderr_offset: 0, state: 'finished', draining: false })}\n\n`,
              ));
              controller.close();
            };
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-slot/exec' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body ?? '{}')) as { stream?: boolean };
        if (parsed.stream) {
          return new Response(JSON.stringify({ error: 'unsupported' }), { status: 400 });
        }
        return json({ exit_code: 0, stdout: 'quick\n', stderr: '' });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-slot/processes/proc-sse-slot/logs' && init?.method === 'GET') {
        return json({ stdout: '', stderr: '', next_stdout_offset: 5, next_stderr_offset: 0, state: 'finished', draining: false });
      }
      if (url.pathname === '/v1/sandboxes/sbx-sse-slot/processes/proc-sse-slot' && init?.method === 'GET') {
        return json({ id: 'proc-sse-slot', state: 'finished', draining: false, exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    try {
      const sandbox = await mosaic(config).sandbox.create();
      const longRun = sandbox.runCommand('long.sh', { timeout: 120_000 });
      await streamOpenedPromise;

      const acquiredBeforeQuick = queueEvents.filter((e) => e.event === 'acquire').length;
      const releasedBeforeQuick = queueEvents.filter((e) => e.event === 'release').length;
      // All prior RPC slots (create, start, stdin-close) are released while SSE stays open.
      expect(acquiredBeforeQuick).toBe(releasedBeforeQuick);

      const quickResult = await sandbox.runCommand('echo quick', { timeout: 5_000 });
      expect(quickResult.stdout).toBe('quick\n');

      finishStream();
      const longResult = await longRun;
      expect(longResult.stdout).toBe('done\n');
      expect(longResult.exitCode).toBe(0);
    } finally {
      unsubscribe('mosaic:benchmark:adapter_queue', onQueue);
    }
  });

  it('streams long commands in a single POST /exec (stream: true) request when supported', async () => {
    const encoder = new TextEncoder();
    const seenPaths: string[] = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seenPaths.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-stream-exec', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-stream-exec/exec' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body ?? '{}')) as { cmd?: string; timeout_ms?: number; stream?: boolean };
        expect(parsed.stream).toBe(true);
        expect(parsed.timeout_ms).toBe(120_000);
        expect(parsed.cmd).toContain('build.sh');
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `event: start\ndata: ${JSON.stringify({ process_id: 'proc-se-1', sandbox_id: 'sbx-stream-exec' })}\n\n`,
            ));
            controller.enqueue(encoder.encode(
              `event: stdout\ndata: ${JSON.stringify({ text: 'hello\n' })}\n\n`,
            ));
            controller.enqueue(encoder.encode(
              `event: stderr\ndata: ${JSON.stringify({ text: 'warn\n' })}\n\n`,
            ));
            controller.enqueue(encoder.encode(
              `event: exit\ndata: ${JSON.stringify({ process_id: 'proc-se-1', exit_code: 0, state: 'finished' })}\n\n`,
            ));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-mosaic-process-id': 'proc-se-1' },
        });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const result = await sandbox.runCommand('build.sh', { timeout: 120_000 });

    expect(result.stdout).toBe('hello\n');
    expect(result.stderr).toBe('warn\n');
    expect(result.exitCode).toBe(0);
    expect(seenPaths).toEqual([
      'POST /v1/sandboxes',
      'POST /v1/sandboxes/sbx-stream-exec/exec',
    ]);
  });

  it('reattaches via /processes/{id}/logs when POST /exec (stream: true) is interrupted mid-command', async () => {
    const encoder = new TextEncoder();
    const logQueries: string[] = [];

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-se-drop', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-drop/exec' && init?.method === 'POST') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `event: start\ndata: ${JSON.stringify({ process_id: 'proc-se-drop' })}\n\n`,
            ));
            controller.enqueue(encoder.encode(
              `event: stdout\ndata: ${JSON.stringify({ text: 'part1\n' })}\n\n`,
            ));
            controller.enqueue(encoder.encode(
              `event: error\ndata: ${JSON.stringify({ error: 'stream_interrupted', process_id: 'proc-se-drop' })}\n\n`,
            ));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-mosaic-process-id': 'proc-se-drop' },
        });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-drop/processes/proc-se-drop/logs' && init?.method === 'GET') {
        logQueries.push(url.search);
        if (logQueries.length === 1) {
          return json({ stdout: 'part2\n', stderr: '', next_stdout_offset: 12, next_stderr_offset: 0, state: 'finished', draining: false });
        }
        return json({ stdout: '', stderr: '', next_stdout_offset: 12, next_stderr_offset: 0, state: 'finished', draining: false });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-drop/processes/proc-se-drop' && init?.method === 'GET') {
        return json({ id: 'proc-se-drop', state: 'finished', draining: false, exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const result = await sandbox.runCommand('build.sh', { timeout: 120_000 });
    expect(result.stdout).toBe('part1\npart2\n');
    expect(result.exitCode).toBe(0);
    expect(logQueries[0]).toBe('?stdout_offset=6&stderr_offset=0');
  });

  it('does not re-run a command over /processes when streaming POST /exec fails with 5xx without a process id', async () => {
    vi.useFakeTimers();
    const seenPaths: string[] = [];
    const seenKeys: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seenPaths.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-se-502', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-502/exec' && init?.method === 'POST') {
        seenKeys.push((init.headers as Record<string, string>)['idempotency-key']);
        return json({ error: 'bad_gateway', message: 'upstream error' }, 502);
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const pending = sandbox.runCommand('migrate.sh', { timeout: 120_000 });
    const expectation = expect(pending).rejects.toThrow(/502/);
    await vi.runAllTimersAsync();
    await expectation;
    expect(seenPaths.filter((p) => p.includes('/processes'))).toEqual([]);
    expect(seenKeys.length).toBeGreaterThan(1);
    expect(new Set(seenKeys).size).toBe(1);
  });

  it('does not re-run a command over /processes on transport errors before start', async () => {
    vi.useFakeTimers();
    const seenPaths: string[] = [];
    const seenKeys: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seenPaths.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-se-net', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-net/exec' && init?.method === 'POST') {
        seenKeys.push((init.headers as Record<string, string>)['idempotency-key']);
        throw new TypeError('socket hang up');
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const pending = sandbox.runCommand('migrate.sh', { timeout: 120_000 });
    const expectation = expect(pending).rejects.toThrow('socket hang up');
    await vi.runAllTimersAsync();
    await expectation;
    expect(seenPaths.filter((p) => p.includes('/processes'))).toEqual([]);
    expect(seenKeys.length).toBeGreaterThan(1);
    expect(new Set(seenKeys).size).toBe(1);
  });

  it('retries transient failures on initial streaming POST /exec with the same idempotency key', async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const seenKeys: string[] = [];
    let execAttempts = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-se-retry', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-retry/exec' && init?.method === 'POST') {
        execAttempts += 1;
        seenKeys.push((init.headers as Record<string, string>)['idempotency-key']);
        if (execAttempts === 1) throw new TypeError('socket hang up');
        if (execAttempts === 2) return json({ error: 'service_unavailable' }, 503);
        if (execAttempts === 3) return json({ error: 'idempotency_key_in_flight', retryable: true }, 409);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: start\ndata: {"process_id":"proc-se-ok"}\n\n'));
            controller.enqueue(encoder.encode('event: stdout\ndata: {"text":"recovered\\n"}\n\n'));
            controller.enqueue(encoder.encode('event: exit\ndata: {"exit_code":0}\n\n'));
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const pending = sandbox.runCommand('build.sh', { timeout: 120_000 });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.stdout).toBe('recovered\n');
    expect(result.exitCode).toBe(0);
    expect(execAttempts).toBe(4);
    expect(new Set(seenKeys).size).toBe(1);
  });

  it('falls back to plain /exec when streaming POST /exec returns 409 keep_no_output', async () => {
    const seenRequests: Array<{ path: string; hasKey: boolean; stream?: boolean }> = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as { stream?: boolean }) : {};
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-se-kno', state: 'running', tti_ms: 5 });
      }
      seenRequests.push({
        path: url.pathname,
        hasKey: Boolean(headers['idempotency-key']),
        stream: parsedBody.stream,
      });
      if (url.pathname === '/v1/sandboxes/sbx-se-kno/exec' && parsedBody.stream === true) {
        return json({ error: 'keep_no_output', message: 'Keyed replay disabled', remediation: 'Retry without key' }, 409);
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-kno/processes') {
        return json({ error: 'keep_no_output', message: 'Keyed replay disabled', remediation: 'Retry without key' }, 409);
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-kno/exec' && !parsedBody.stream) {
        return json({ stdout: 'plain-ok\n', stderr: '', exit_code: 0, duration_ms: 5 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const result = await sandbox.runCommand('echo hi', { timeout: 120_000 });
    expect(result.stdout).toBe('plain-ok\n');
    expect(result.exitCode).toBe(0);
    expect(seenRequests).toEqual([
      { path: '/v1/sandboxes/sbx-se-kno/exec', hasKey: true, stream: true },
      { path: '/v1/sandboxes/sbx-se-kno/processes', hasKey: true, stream: undefined },
      { path: '/v1/sandboxes/sbx-se-kno/exec', hasKey: false, stream: undefined },
    ]);
  });

  it('propagates callback errors from JSON /exec responses without re-running over /processes', async () => {
    const seenPaths: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seenPaths.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        return json({ id: 'sbx-se-cb', state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-se-cb/exec' && init?.method === 'POST') {
        return json({ stdout: 'done\n', stderr: '', exit_code: 0 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const sandbox = await mosaic(config).sandbox.create();
    const raw = sandbox as unknown as {
      methods: { runCommand: (instance: unknown, cmd: string, opts: unknown) => Promise<unknown> };
      instance: unknown;
    };
    await expect(
      raw.methods.runCommand(raw.instance, 'migrate.sh', {
        timeout: 120_000,
        onStdout: () => {
          throw new Error('callback boom');
        },
      }),
    ).rejects.toThrow('callback boom');
    expect(seenPaths).toEqual([
      'POST /v1/sandboxes',
      'POST /v1/sandboxes/sbx-se-cb/exec',
    ]);
  });

  it('throws CommandTimeoutError when streaming POST /exec exit event reports a server timeout', async () => {
    const encoder = new TextEncoder();
    for (const exitPayload of [
      { process_id: 'proc-se-to1', exit_code: null, state: 'timed_out' },
      { process_id: 'proc-se-to2', exit_code: 137, state: 'finished', termination: { timed_out: true } },
    ]) {
      globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
          return json({ id: 'sbx-se-to', state: 'running', tti_ms: 5 });
        }
        if (url.pathname === '/v1/sandboxes/sbx-se-to/exec' && init?.method === 'POST') {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(
                `event: start\ndata: ${JSON.stringify({ process_id: exitPayload.process_id })}\n\n`,
              ));
              controller.enqueue(encoder.encode(
                `event: exit\ndata: ${JSON.stringify(exitPayload)}\n\n`,
              ));
              controller.close();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          });
        }
        throw new Error(`Unexpected request: ${init?.method} ${url}`);
      }) as typeof fetch;

      const sandbox = await mosaic(config).sandbox.create();
      await expect(sandbox.runCommand('sleep 999', { timeout: 120_000 })).rejects.toMatchObject({
        name: 'CommandTimeoutError',
      });
    }
  });

  it('prioritizes queued exec requests when requestQueuePolicy is exec-first and honors abort while queued', async () => {
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve; });
    const order: string[] = [];
    let createCalls = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/sandboxes' && init?.method === 'POST') {
        createCalls += 1;
        const call = createCalls;
        order.push(`create-${call}`);
        if (call === 2) {
          markFirstEntered();
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
        }
        return json({ id: `sbx-q-${call}`, state: 'running', tti_ms: 5 });
      }
      if (url.pathname === '/v1/sandboxes/sbx-q-1/exec' && init?.method === 'POST') {
        order.push('exec');
        return json({ stdout: 'ok\n', stderr: '', exit_code: 0, duration_ms: 1 });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url}`);
    }) as typeof fetch;

    const provider = mosaic({ ...config, maxConcurrentRequests: 1, requestQueuePolicy: 'exec-first' });
    const seed = await provider.sandbox.create();
    order.length = 0;

    // Hold the single slot with create-2, then queue create-3, an aborted create-4, and an exec.
    const firstCreate = provider.sandbox.create();
    await firstEntered;
    const secondCreate = provider.sandbox.create();
    const abortController = new AbortController();
    const abortedCreate = provider.sandbox.create({ signal: abortController.signal });
    abortController.abort(new Error('caller cancelled'));
    const prioritizedExec = seed.runCommand('echo hi');

    await expect(abortedCreate).rejects.toThrow(/abort|caller cancelled/i);
    releaseFirst();
    await Promise.all([firstCreate, secondCreate, prioritizedExec]);

    expect(order).toEqual(['create-2', 'exec', 'create-3']);
  });

  it('keeps bare options.image on snapshot_id for backward compatibility while routing OCI refs to image', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-img', state: 'running', tti_ms: 5 }),
    });
    const provider = mosaic(config);
    await provider.sandbox.create({ image: 'my-toolchain' });
    await provider.sandbox.create({ image: 'python:3.12-slim' });
    expect(calls[0].body.snapshot_id).toBe('my-toolchain');
    expect(calls[0].body.image).toBeUndefined();
    expect(calls[1].body.image).toBe('python:3.12-slim');
    expect(calls[1].body.snapshot_id).toBeUndefined();
  });

  it('falls back to shell test -e when exists() receives a non-404 4xx from the files API', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-ex', state: 'running', tti_ms: 5 }),
      'GET /v1/sandboxes/sbx-ex/files': () =>
        json({ error: 'symlink_forbidden', message: 'refusing to follow symlink' }, 403),
      'POST /v1/sandboxes/sbx-ex/exec': () =>
        json({ stdout: '', stderr: '', exit_code: 0, duration_ms: 1 }),
    });
    const sandbox = await mosaic(config).sandbox.create();
    expect(await sandbox.filesystem.exists('/workspace/link/file')).toBe(true);
    expect(calls.at(-1)?.body.cmd).toBe("test -e '/workspace/link/file'");
  });

  it('rethrows sandbox_not_found from exists() without falling back to /exec', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-gone', state: 'running', tti_ms: 5 }),
      'GET /v1/sandboxes/sbx-gone/files': () =>
        json({ error: 'sandbox_not_found', message: 'sandbox expired' }, 404),
      'POST /v1/sandboxes/sbx-gone/exec': () =>
        json({ error: 'insufficient_scope' }, 403),
    });
    const sandbox = await mosaic(config).sandbox.create();
    await expect(sandbox.filesystem.exists('/workspace/a.txt')).rejects.toThrow(/sandbox_not_found/);
    expect(calls.some((call) => call.url.endsWith('/exec'))).toBe(false);
  });

  it('creates, inspects, lists, deletes, and mounts persistent volumes', async () => {
    const calls = gateway({
      'POST /v1/volumes': (body) => json({ name: body.name, mount_path: '/mnt/data' }, 201),
      'GET /v1/volumes/datasets': () =>
        json({ name: 'datasets', mount_path: '/mnt/data', objects: 4, size_bytes: 1024 }),
      'GET /v1/volumes/missing': () =>
        json({ error: 'not_found', message: "This organization has no volume named 'missing'." }, 404),
      'GET /v1/volumes': () =>
        json({
          volumes: [
            { name: 'alpha', created_at: '2026-01-01T00:00:00Z', mount_path: '/mnt/data' },
            { name: 'datasets', created_at: '2026-01-02T00:00:00Z', mount_path: '/mnt/data' },
          ],
        }),
      'POST /v1/sandboxes': () => json({ id: 'sbx-vol', state: 'running', tti_ms: 9 }),
      'DELETE /v1/volumes/datasets': () => json({ deleted: 'datasets', deleted_objects: 4 }),
      'DELETE /v1/volumes/missing': () => json({ error: 'not_found' }, 404),
    });

    const sdk = compute({ provider: mosaic(config) });
    const created = await sdk.volume.create({ name: 'datasets' });
    expect(created).toMatchObject({ id: 'datasets', name: 'datasets', mountPath: '/mnt/data' });

    const inspected = await sdk.volume.get('datasets');
    expect(inspected).toMatchObject({
      id: 'datasets',
      name: 'datasets',
      mountPath: '/mnt/data',
      objects: 4,
      sizeBytes: 1024,
    });
    expect(await sdk.volume.get('missing')).toBeNull();

    const all = await sdk.volume.list();
    expect(all.map((v) => v.name)).toEqual(['alpha', 'datasets']);
    const limited = await sdk.volume.list({ limit: 1 });
    expect(limited.map((v) => v.name)).toEqual(['alpha']);

    await sdk.sandbox.create({
      volumes: [
        { volume: created, mountPath: '/mnt/csdk-vol' },
        { volume: 'alpha', mountPath: '/mnt/alpha', readOnly: true },
      ],
    });
    const createCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/sandboxes'));
    expect(createCall?.body.volumes).toEqual([
      { name: 'datasets', mount_path: '/mnt/csdk-vol', read_only: false },
      { name: 'alpha', mount_path: '/mnt/alpha', read_only: true },
    ]);

    await sdk.volume.delete('datasets');
    await sdk.volume.delete('missing');
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => new URL(c.url).pathname)).toEqual([
      '/v1/volumes/datasets',
      '/v1/volumes/missing',
    ]);
  });

  it('passes through native Mosaic volume specs untouched and omits empty volumes arrays', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-native', state: 'running', tti_ms: 5 }),
    });

    const provider = mosaic(config);
    await provider.sandbox.create({ volumes: [] });
    await provider.sandbox.create({
      volumes: [{ name: 'datasets', mount_path: '/mnt/data', read_only: false }] as any,
    });

    expect(calls[0].body.volumes).toBeUndefined();
    expect(calls[1].body.volumes).toEqual([
      { name: 'datasets', mount_path: '/mnt/data', read_only: false },
    ]);
  });

  it.each([
    { timeout: 240_000, expected: 240 },
    { timeout: 5_100, expected: 6 },
    { timeout: 250, expected: 1 },
  ])('forwards create timeout $timeout ms as max_lifetime_seconds=$expected', async ({ timeout, expected }) => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-deadline', state: 'running', tti_ms: 8 }),
    });

    await mosaic(config).sandbox.create({ templateId: 'node-20', timeout });
    expect(calls[0].body.max_lifetime_seconds).toBe(expected);
  });

  it('omits max_lifetime_seconds when create has no timeout, and refuses a non-positive one before create', async () => {
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-no-deadline', state: 'running', tti_ms: 8 }),
      'GET /v1/sandboxes/sbx-no-deadline': () =>
        json({ id: 'sbx-no-deadline', template: 'node-20', state: 'running', memory_mb: 4096, vcpu: 2 }),
    });

    const provider = mosaic(config);
    const sandbox = await provider.sandbox.create({ templateId: 'node-20' });
    await expect(provider.sandbox.create({ templateId: 'node-20', timeout: 0 })).rejects.toMatchObject({ name: 'InstanceLifetimeError' });
    await expect(provider.sandbox.create({ templateId: 'node-20', timeout: -5_000 })).rejects.toMatchObject({ name: 'InstanceLifetimeError' });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).not.toHaveProperty('max_lifetime_seconds');
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });

  it('reports the configured lifetime from getInfo and declares an unknown limit', async () => {
    gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-life', state: 'running', tti_ms: 8 }),
      'GET /v1/sandboxes/sbx-life': () =>
        json({ id: 'sbx-life', template: 'node-20', state: 'running', memory_mb: 4096, vcpu: 2 }),
    });
    const provider = mosaic(config);
    expect(provider.instances.lifetime).toEqual({ unknown: true, extendable: false });
    const sandbox = await provider.sandbox.create({ snapshotId: 'snap-1', timeout: 5_100 });
    expect((await sandbox.getInfo()).timeout).toBe(6_000);
  });

  it('volume.list returns empty array when gateway omits volumes field', async () => {
    gateway({
      'GET /v1/volumes': () => json({}),
    });

    const sdk = mosaic(config);
    expect(await sdk.volume!.list()).toEqual([]);
  });

  it('waits on create by requestTimeoutMs (or the image default), never by the sandbox lifetime', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const calls = gateway({
      'POST /v1/sandboxes': () => json({ id: 'sbx-long-create', state: 'running', tti_ms: 8 }),
    });

    await mosaic(config).sandbox.create({ image: 'python:3.12-slim', timeout: 600_000 });
    expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 210_000)).toBe(true);
    expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 600_000)).toBe(false);
    expect(calls[0].body.max_lifetime_seconds).toBe(600);

    setTimeoutSpy.mockClear();
    await mosaic({ ...config, requestTimeoutMs: 45_000 }).sandbox.create({
      image: 'python:3.12-slim',
      timeout: 600_000,
    });
    expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 45_000)).toBe(true);
    expect(setTimeoutSpy.mock.calls.some(([, ms]) => ms === 600_000)).toBe(false);
  });
});
