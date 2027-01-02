import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import * as indexExports from '../index';
import { archil } from '../index';
import { adaptFetchMock } from './fetch-mock';

const originalFetch = global.fetch;

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('archil export shape', () => {
  it('is resolvable via camelCase conversion of the hyphenated provider name', () => {
    // Workbench resolves provider names by camelCase conversion. 'archil' is
    // already a single token, so the export must literally be `archil`.
    const exportName = 'archil'.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    expect(typeof (indexExports as Record<string, unknown>)[exportName]).toBe('function');
  });

  it('uses the correct provider name', () => {
    const provider = archil({ apiKey: 'test', region: 'aws-us-east-1' });
    expect(provider.name).toBe('archil');
  });
});

describe('archil getById semantics', () => {
  it('resolves an existing disk by id', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            id: 'disk_123',
            name: 'my-workspace',
            organization: 'org',
            status: 'ready',
            provider: 'archil',
            region: 'aws-us-east-1',
            createdAt: new Date().toISOString(),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.getById('disk_123');

    expect(sandbox?.sandboxId).toBe('disk_123');
    // Disk lookup + egress pointer probe (reattaches a running router, if any).
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = String((fetchMock.mock.calls as any[][])[0][0]);
    expect(firstUrl).toContain('/api/disks/disk_123');
  });

  it('does not fall back to name lookup when id lookup fails', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ success: false, error: 'not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.getById('my-workspace');

    expect(sandbox).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstUrl = String((fetchMock.mock.calls as any[][])[0][0]);
    expect(firstUrl).toContain('/api/disks/my-workspace');
    expect((fetchMock.mock.calls as any[][]).some((call) => String(call[0]).endsWith('/api/disks'))).toBe(false);
  });
});

describe('archil create semantics', () => {
  it('requires top-level disk id', async () => {
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    await expect(provider.sandbox.create()).rejects.toThrow(/requires an existing disk id on the top-level options/i);
  });

  it('uses an existing disk id without fetching it', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as typeof fetch;

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const created = await provider.sandbox.create({ diskId: 'disk_abc123' });
    const info = await created.getInfo();

    expect(created.sandboxId).toBe('disk_abc123');
    expect(info).toMatchObject({ id: 'disk_abc123', status: 'running' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('archil filesystem mapping', () => {
  function execResponse(
    stdout = '',
    exitCode = 0,
    stderr = '',
  ): Response {
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          stdout,
          stderr,
          exitCode,
          timing: { totalMs: 0, queueMs: 0, executeMs: 0 },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  function commands(fetchMock: { mock: { calls: any[][] } }): string[] {
    return (fetchMock.mock.calls as any[][]).map((call) => {
      const body = JSON.parse(String((call[1] as RequestInit).body)) as {
        command: string;
      };
      return body.command;
    });
  }

  it('maps public filesystem paths to the Archil mount', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { command: string };
      return body.command.includes('wc -c')
        ? execResponse('5\n')
        : execResponse(Buffer.from('hello').toString('base64'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(sandbox.filesystem.readFile('/tmp/hello.txt')).resolves.toBe(
      'hello',
    );

    expect(commands(fetchMock)[0]).toContain(
      "wc -c < '/mnt/archil/tmp/hello.txt'",
    );
    expect(commands(fetchMock)[1]).toContain(
      "dd if='/mnt/archil/tmp/hello.txt' bs=1 skip=0 count=5",
    );
  });

  it('checks out and checks in mutating filesystem operations', async () => {
    const fetchMock = vi.fn(async () => execResponse());
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await sandbox.filesystem.mkdir('/tmp/data');
    await sandbox.filesystem.writeFile('/tmp/data/hello.txt', 'hello');
    await sandbox.filesystem.remove('/tmp/data/hello.txt');

    const mutationCommands = commands(fetchMock);
    expect(mutationCommands).toHaveLength(3);
    for (const command of mutationCommands) {
      expect(command).toContain("archil checkout --force --yes '/mnt/archil'");
      expect(command).toContain("archil checkin '/mnt/archil'");
    }
    expect(mutationCommands[0]).toContain(
      "mkdir -p '/mnt/archil/tmp/data'",
    );
    expect(mutationCommands[1]).toContain(
      "printf %s 'aGVsbG8=' | base64 -d > '/mnt/archil/tmp/data/hello.txt.computesdk-write-",
    );
    expect(mutationCommands[1]).toContain(
      "'/mnt/archil/tmp/data/hello.txt'",
    );
    expect(mutationCommands[1]).toContain(
      "if [ -d '/mnt/archil/tmp/data/hello.txt' ]; then",
    );
    expect(mutationCommands[2]).toContain(
      "rm -rf '/mnt/archil/tmp/data/hello.txt'",
    );
  });

  it('chunks large writes within Archil exec limits', async () => {
    const fetchMock = vi.fn(async () => execResponse());
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await sandbox.filesystem.writeFile('/tmp/large.txt', 'x'.repeat(100_000));

    const writeCommands = commands(fetchMock);
    const chunkCommands = writeCommands.filter((command) =>
      command.includes('base64 -d'),
    );
    expect(chunkCommands.length).toBeGreaterThan(1);
    expect(
      writeCommands.every(
        (command) => Buffer.byteLength(command, 'utf8') <= 102_400,
      ),
    ).toBe(true);
    expect(writeCommands.at(-1)).toContain(
      "mv '/mnt/archil/tmp/large.txt.computesdk-write-",
    );
    expect(writeCommands.at(-1)).toContain(
      " '/mnt/archil/tmp/large.txt'",
    );
  });

  it('reads files larger than the Archil response limit in chunks', async () => {
    const content = '0123456789abcdef'.repeat(400_000);
    const bytes = Buffer.from(content, 'utf8');
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { command: string };
      if (body.command.includes('wc -c')) {
        return execResponse(`${bytes.length}\n`);
      }

      const match = body.command.match(/skip=(\d+) count=(\d+)/);
      if (!match) throw new Error(`Unexpected read command: ${body.command}`);
      const offset = Number(match[1]);
      const count = Number(match[2]);
      return execResponse(
        bytes.subarray(offset, offset + count).toString('base64'),
      );
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(
      sandbox.filesystem.readFile('/tmp/large.txt'),
    ).resolves.toBe(content);

    expect(fetchMock.mock.calls.length).toBeGreaterThan(2);
    expect(commands(fetchMock)[0]).toContain('wc -c');
    expect(
      commands(fetchMock).filter((command) => command.includes('dd if=')).length,
    ).toBeGreaterThan(1);
  });

  it('reads empty files without issuing a chunk command', async () => {
    const fetchMock = vi.fn(async () => execResponse('0\n'));
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(sandbox.filesystem.readFile('/tmp/empty.txt')).resolves.toBe(
      '',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('writes empty files without emitting a base64 chunk', async () => {
    const fetchMock = vi.fn(async () => execResponse());
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await sandbox.filesystem.writeFile('/tmp/empty.txt', '');

    const [command] = commands(fetchMock);
    expect(command).toContain(": > '/mnt/archil/tmp/empty.txt.computesdk-write-");
    expect(command).toContain(
      "mv '/mnt/archil/tmp/empty.txt.computesdk-write-",
    );
    expect(command).toContain(" '/mnt/archil/tmp/empty.txt'");
    expect(command).not.toContain('base64 -d');
  });

  it('rejects non-empty writes to existing directories', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(execResponse('', 1, 'destination is a directory'))
      .mockResolvedValueOnce(execResponse());
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(
      sandbox.filesystem.writeFile('/tmp/existing-dir', 'hello'),
    ).rejects.toThrow(
      'Failed to write /tmp/existing-dir: destination is a directory',
    );
    expect(commands(fetchMock)[0]).toContain(
      "if [ -d '/mnt/archil/tmp/existing-dir' ]; then",
    );
    expect(commands(fetchMock)[0]).toContain(
      "mv '/mnt/archil/tmp/existing-dir.computesdk-write-",
    );
  });

  it('rejects empty writes to existing directories', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(execResponse('', 1, 'destination is a directory'))
      .mockResolvedValueOnce(execResponse());
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(
      sandbox.filesystem.writeFile('/tmp/existing-dir', ''),
    ).rejects.toThrow(
      'Failed to write /tmp/existing-dir: destination is a directory',
    );
    expect(commands(fetchMock)[0]).toContain(
      "if [ -d '/mnt/archil/tmp/existing-dir' ]; then",
    );
    expect(commands(fetchMock)[0]).toContain(
      "mv '/mnt/archil/tmp/existing-dir.computesdk-write-",
    );
  });

  it('stops after a failed chunk and cleans up the staged file', async () => {
    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      return callCount === 2
        ? execResponse('', 1, 'chunk failed')
        : execResponse();
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(
      sandbox.filesystem.writeFile('/tmp/partial.txt', 'x'.repeat(200_000)),
    ).rejects.toThrow('Failed to write /tmp/partial.txt: chunk failed');

    const writeCommands = commands(fetchMock);
    expect(
      writeCommands.filter((command) => command.includes('base64 -d')),
    ).toHaveLength(2);
    expect(writeCommands.at(-1)).toContain(
      "rm -f '/mnt/archil/tmp/partial.txt.computesdk-write-",
    );
  });

  it('refuses to remove the disk mount root', async () => {
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_abc123' });

    await expect(sandbox.filesystem.remove('/')).rejects.toThrow(
      /refusing to remove the Archil disk mount root/i,
    );
  });
});

describe('archil persistent mode', () => {
  const originalWebSocket = globalThis.WebSocket;

  function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify({ success: true, data }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function sandboxWire(status = 'running', id = 'sbx_123') {
    return {
      sandbox_id: id,
      name: 'test-sandbox',
      status,
      vcpu_count: 2,
      mem_size_mib: 2048,
      base_image: 'ubuntu:26.04',
      max_ttl_seconds: 3600,
      max_concurrent_execs: 8,
      created_at: new Date().toISOString(),
      last_active_at: new Date().toISOString(),
    };
  }

  class FakeWebSocket {
    static OPEN = 1;
    static instances: FakeWebSocket[] = [];
    readyState = 0;
    readonly sent: string[] = [];
    private readonly listeners = new Map<string, Set<(event: any) => void>>();

    constructor(readonly url: string) {
      FakeWebSocket.instances.push(this);
      queueMicrotask(() => this.emit('open', {}));
    }

    addEventListener(type: string, fn: (event: any) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(type: string, fn: (event: any) => void) {
      this.listeners.get(type)?.delete(fn);
    }

    send(data: unknown) {
      if (typeof data !== 'string') return;
      this.sent.push(data);
      const request = JSON.parse(data) as { type: string };
      if (request.type !== 'start') return;
      queueMicrotask(() => {
        this.emit('message', {
          data: JSON.stringify({ type: 'started', process_id: 'proc_1' }),
        });
        this.emit('message', { data: FakeWebSocket.outputFrame(1, 0, 'hello') });
        this.emit('message', {
          data: JSON.stringify({
            type: 'exit',
            status: 'completed',
            exit_code: 0,
            cursor: 5,
          }),
        });
      });
    }

    close() {
      this.readyState = 3;
      this.emit('close', {});
    }

    private emit(type: string, event: any) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }

    static outputFrame(stream: 1 | 2, offset: number, text: string): ArrayBuffer {
      const payload = new TextEncoder().encode(text);
      const buffer = new ArrayBuffer(9 + payload.byteLength);
      const view = new DataView(buffer);
      view.setUint8(0, stream);
      view.setBigUint64(1, BigInt(offset));
      new Uint8Array(buffer, 9).set(payload);
      return buffer;
    }
  }

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    FakeWebSocket.instances = [];
    vi.unstubAllEnvs();
  });

  it('provisions a persistent VM on create by default', async () => {
    const fetchMock = vi.fn(async () => json(sandboxWire()));
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);
    vi.stubEnv('ARCHIL_EXECUTION', '');

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    const sandbox = await provider.sandbox.create({
      name: 'ci-job',
      baseImage: 'node:24-bookworm',
      vcpus: 4,
      memoryMiB: 8192,
      maxTtlSeconds: 600,
    });

    expect(sandbox.sandboxId).toBe('sbx_123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as any[];
    expect(String(url)).toContain('/api/sandboxes');
    expect(String(url)).toContain('wait=true');
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body).toMatchObject({
      name: 'ci-job',
      base_image: 'node:24-bookworm',
      vcpu_count: 4,
      mem_size_mib: 8192,
      max_ttl_seconds: 600,
    });
  });

  it('rejects a disk id unless exec mode is opted into', async () => {
    vi.stubEnv('ARCHIL_EXECUTION', '');
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    await expect(provider.sandbox.create({ diskId: 'dsk-1' })).rejects.toThrow(/execution: "exec"/);
  });

  it('selects exec mode from ARCHIL_EXECUTION', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as typeof fetch;
    vi.stubEnv('ARCHIL_EXECUTION', 'exec');
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    const sandbox = await provider.sandbox.create({ diskId: 'dsk-1' });
    expect(sandbox.sandboxId).toBe('dsk-1');
    expect(fetchMock).not.toHaveBeenCalled();
    // Explicit config wins over the env var.
    vi.stubEnv('ARCHIL_EXECUTION', 'persistent');
    const explicit = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    expect((await explicit.sandbox.create({ diskId: 'dsk-2' })).sandboxId).toBe('dsk-2');
  });

  it('rejects an unknown ARCHIL_EXECUTION value', async () => {
    vi.stubEnv('ARCHIL_EXECUTION', 'serverless');
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    await expect(provider.sandbox.create()).rejects.toThrow(/Invalid ARCHIL_EXECUTION/);
  });

  it('still requires a disk id in exec mode', async () => {
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    await expect(provider.sandbox.create()).rejects.toThrow(/disk id/i);
  });

  it('exposes pause/resume on the persistent instance handle', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/pause')) return json(sandboxWire('paused'));
      if (method === 'POST' && url.endsWith('/resume')) return json(sandboxWire('running'));
      return json(sandboxWire('running'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const sandbox = await provider.sandbox.getById('sbx_123');
    const handle = sandbox!.getInstance() as indexExports.ArchilSandbox;
    await handle.pause!();
    await handle.resume!();

    const posts = (fetchMock.mock.calls as any[][])
      .filter(([, init]) => (init as RequestInit)?.method === 'POST')
      .map(([url]) => String(url));
    expect(posts.some((u) => u.includes('/api/sandboxes/sbx_123/pause'))).toBe(true);
    expect(posts.some((u) => u.includes('/api/sandboxes/sbx_123/resume'))).toBe(true);
  });

  it('resolves relative file paths from / for reads and writes, as mkdir does', async () => {
    global.fetch = adaptFetchMock(vmFetchMock() as typeof fetch);
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'persistent' });
    const sandbox = await provider.sandbox.create();
    const { files } = (sandbox.getInstance() as indexExports.ArchilSandbox).vm!;
    const upload = vi.spyOn(files, 'uploadFile').mockResolvedValue(undefined as never);
    const download = vi.spyOn(files, 'downloadFile').mockImplementation((async (
      _path: string,
      onChunk: (chunk: Uint8Array) => void,
    ) => {
      onChunk(new TextEncoder().encode('probe'));
    }) as never);

    await sandbox.filesystem.writeFile('bench/fs-archil/.probe', 'probe');
    await expect(sandbox.filesystem.readFile('bench/fs-archil/.probe')).resolves.toBe('probe');
    expect(upload).toHaveBeenCalledWith(expect.anything(), '/bench/fs-archil/.probe');
    expect(download).toHaveBeenCalledWith('/bench/fs-archil/.probe', expect.any(Function));
  });

  it('exposes native pause/resume on the instance with declared capabilities', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/pause')) return json(sandboxWire('paused'));
      if (method === 'POST' && url.endsWith('/resume')) return json(sandboxWire('running'));
      return json(sandboxWire('running'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'persistent' });
    expect(provider.sandbox.pause).toEqual({ memory: true, createOptions: { ephemeral: false } });
    expect(provider.snapshot!.capabilities).toEqual({
      scope: 'rootfs',
      memory: true,
      destroysSource: false,
      createOptions: { ephemeral: false },
    });
    const sandbox = await provider.sandbox.getById('sbx_123');
    await sandbox!.pause!();
    await sandbox!.resume!();

    const posts = (fetchMock.mock.calls as any[][])
      .filter(([, init]) => (init as RequestInit)?.method === 'POST')
      .map(([url]) => String(url));
    expect(posts.some((u) => u.includes('/api/sandboxes/sbx_123/pause'))).toBe(true);
    expect(posts.some((u) => u.includes('/api/sandboxes/sbx_123/resume'))).toBe(true);
  });

  it('refuses to pause a disk exec handle', async () => {
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_123' });
    await expect(sandbox.pause!()).rejects.toThrow(/cannot pause/);
  });

  it('exports env for compound exec-mode commands', async () => {
    let body = '';
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      body = String(init?.body ?? '');
      return new Response(
        JSON.stringify({ success: true, data: { exitCode: 0, stdout: '', stderr: '', timing: { totalMs: 1, queueMs: 0, executeMs: 1 } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const sandbox = await provider.sandbox.create({ diskId: 'disk_123' });
    await sandbox.runCommand('(echo a; echo b)', { env: { FOO: 'bar' }, cwd: '/w' });
    const command = JSON.parse(body).command as string;
    expect(command).toMatch(/^export HOME='[^']*' FOO='bar'; cd '\/w' && \(echo a; echo b\)$/);
  });

  it('resumes a paused sandbox on getById', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/resume')) {
        return json(sandboxWire('running'));
      }
      return json(sandboxWire('paused'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const sandbox = await provider.sandbox.getById('sbx_123');

    expect(sandbox?.sandboxId).toBe('sbx_123');
    const calls = fetchMock.mock.calls as any[][];
    expect(
      calls.some(
        ([url, init]) =>
          String(url).includes('/api/sandboxes/sbx_123/resume') &&
          (init as RequestInit)?.method === 'POST',
      ),
    ).toBe(true);
  });

  it('runs commands through the process WebSocket and refreshes the connection URL per command', async () => {
    let connectionCalls = 0;
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.includes('/api/sandboxes')) {
        if (url.endsWith('/connections')) {
          connectionCalls += 1;
          return json({ url: `wss://fake-${connectionCalls}.example.com` });
        }
        return json(sandboxWire());
      }
      return json(sandboxWire());
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const sandbox = await provider.sandbox.create({ name: 'ci-job' });

    const first = await sandbox.runCommand('echo hello', {
      cwd: '/app',
      env: { FOO: 'bar' },
    });
    expect(first.stdout).toBe('hello');
    expect(first.exitCode).toBe(0);

    await sandbox.runCommand('true');
    // Each command fetches a fresh short-lived connection URL.
    expect(connectionCalls).toBe(2);
  });

  function vmFetchMock() {
    return vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? 'GET') === 'POST' && url.endsWith('/connections')) {
        return json({ url: 'wss://fake.example.com' });
      }
      return json(sandboxWire());
    });
  }

  function startFrames() {
    return FakeWebSocket.instances
      .flatMap((ws) => ws.sent.map((frame) => JSON.parse(frame)))
      .filter((frame) => frame.type === 'start');
  }

  it('passes env natively and runs every part of a compound command in cwd', async () => {
    global.fetch = adaptFetchMock(vmFetchMock() as typeof fetch);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'persistent' });
    const sandbox = await provider.sandbox.create();

    await sandbox.runCommand('echo a; echo b && echo c', { cwd: '/app dir', env: { FOO: 'b r' }, timeout: 2500 });
    const [start] = startFrames();
    expect(start.command).toBe("cd '/app dir' || exit 1\necho a; echo b && echo c");
    expect(start.env).toEqual({ FOO: 'b r' });
    expect(start.timeout_seconds).toBe(3);
  });

  it('streams output natively through the process WebSocket', async () => {
    global.fetch = adaptFetchMock(vmFetchMock() as typeof fetch);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'persistent' });
    const sandbox = await provider.sandbox.create();
    expect(sandbox.processRuntime).toEqual({ streaming: 'native', processes: 'native' });

    const chunks: string[] = [];
    const result = await sandbox.runCommand('echo hello', { onStdout: (c) => chunks.push(c) });
    expect(chunks.join('')).toBe('hello');
    expect(result).toMatchObject({ stdout: 'hello', exitCode: 0 });
  });

  it('starts native processes and closes stdin unless requested', async () => {
    global.fetch = adaptFetchMock(vmFetchMock() as typeof fetch);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'persistent' });
    const sandbox = await provider.sandbox.create();

    const proc = await sandbox.startProcess('echo hello', { env: { A: '1' } });
    expect(proc.runtime).toBe('native');
    expect(proc.jobId).toBe('proc_1');
    const result = await proc.wait({ timeout: 5000 });
    expect(result).toMatchObject({ stdout: 'hello', exitCode: 0, signal: null });
    expect(await proc.status()).toMatchObject({ status: 'exited', exitCode: 0 });
    await expect(proc.write('x')).rejects.toThrow(/stdin: true/);
    const [start] = startFrames();
    expect(start.env).toEqual({ A: '1' });
  });

  it('lists VMs without snapshot forks', async () => {
    const snap = { ...sandboxWire('paused', 'sbx_snap'), name: 'csdk-snap-golden-1234abcd' };
    const fetchMock = vi.fn(async () => json({ sandboxes: [sandboxWire('running', 'sbx_a'), snap] }));
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);
    vi.stubEnv('ARCHIL_EXECUTION', '');
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });

    const listed = await provider.sandbox.list();
    expect(listed.map((s) => s.sandboxId)).toEqual(['sbx_a']);
    const snapshots = await provider.snapshot!.list();
    expect(snapshots.map((s: any) => s.id)).toEqual(['sbx_snap']);
  });

  it('explains fork-before-parent ordering when Archil returns 409', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify({ success: false, error: 'sandbox has forks' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return json(sandboxWire('stopped'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'persistent' });
    await expect(provider.sandbox.destroy('sbx_parent')).rejects.toThrow(/forks .* before their parent/);
  });

  it('deletes the sandbox on destroy', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return json(sandboxWire());
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await provider.sandbox.destroy('sbx_123');

    const calls = fetchMock.mock.calls as any[][];
    expect(
      calls.some(
        ([url, init]) =>
          String(url).includes('/api/sandboxes/sbx_123') &&
          (init as RequestInit)?.method === 'DELETE',
      ),
    ).toBe(true);
  });

  it('stops a running sandbox before deleting it', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (String(input).endsWith('/stop')) return json(sandboxWire('stopped'));
      return json(sandboxWire('running'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await provider.sandbox.destroy('sbx_123');

    const ops = (fetchMock.mock.calls as any[][])
      .map(([url, init]) => `${(init as RequestInit)?.method ?? 'GET'} ${String(url).replace(/^.*\/api/, '')}`)
      .filter((op) => !op.startsWith('GET'));
    expect(ops).toEqual(['POST /sandboxes/sbx_123/stop', 'DELETE /sandboxes/sbx_123']);
  });

  it('deletes an exited sandbox without stopping it', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return json(sandboxWire('exited'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await provider.sandbox.destroy('sbx_123');

    const calls = fetchMock.mock.calls as any[][];
    expect(calls.some(([url]) => String(url).endsWith('/stop'))).toBe(false);
    expect(calls.some(([, init]) => (init as RequestInit)?.method === 'DELETE')).toBe(true);
  });

  it('honors the ephemeral create option over the configured mode', async () => {
    const fetchMock = vi.fn(async () => json(sandboxWire()));
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    // Persistent-mode provider, ephemeral sandbox request -> exec handle.
    const persistent = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const execSandbox = await persistent.sandbox.create({
      ephemeral: true,
      diskId: 'disk_abc123',
    });
    expect(execSandbox.sandboxId).toBe('disk_abc123');
    expect(fetchMock).not.toHaveBeenCalled();

    // Exec-mode provider, ephemeral: false -> provisions a sandbox.
    const exec = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const vmSandbox = await exec.sandbox.create({
      ephemeral: false,
      name: 'ci-job',
    });
    expect(vmSandbox.sandboxId).toBe('sbx_123');
    const [url] = fetchMock.mock.calls[0] as any[];
    expect(String(url)).toContain('/api/sandboxes');
  });

  it('destroys using the mode the sandbox was created with', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return json(sandboxWire());
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);
    const calls = fetchMock.mock.calls as any[][];
    const deletesFor = (id: string) =>
      calls.filter(
        ([url, init]) =>
          String(url).includes(`/api/sandboxes/${id}`) &&
          (init as RequestInit)?.method === 'DELETE',
      );

    // Exec-mode provider, ephemeral:false sandbox -> destroy deletes the VM.
    const exec = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    const vmSandbox = await exec.sandbox.create({ ephemeral: false });
    await exec.sandbox.destroy(vmSandbox.sandboxId);
    expect(deletesFor('sbx_123').length).toBeGreaterThan(0);

    // Persistent-mode provider, ephemeral:true sandbox -> destroy stays a
    // no-op on the disk reference instead of fetching it as a sandbox.
    const persistent = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const execSandbox = await persistent.sandbox.create({
      ephemeral: true,
      diskId: 'disk_abc123',
    });
    const before = calls.length;
    await persistent.sandbox.destroy(execSandbox.sandboxId);
    expect(calls.length).toBe(before);
  });

  it('keeps exec-mode destroy a no-op', async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as typeof fetch;
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    await provider.sandbox.destroy('disk_123');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('archil snapshots and forks', () => {
  function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify({ success: true, data }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function sandboxWire(status = 'running', id = 'sbx_123') {
    return {
      sandbox_id: id,
      name: 'test-sandbox',
      status,
      vcpu_count: 2,
      mem_size_mib: 2048,
      base_image: 'ubuntu:26.04',
      max_ttl_seconds: 3600,
      max_concurrent_execs: 8,
      created_at: new Date().toISOString(),
      last_active_at: new Date().toISOString(),
    };
  }

  it('forks a new sandbox when snapshotId is passed', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.includes('/fork')) {
        return json(sandboxWire('running', 'sbx_fork'));
      }
      return json(sandboxWire());
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const sandbox = await provider.sandbox.create({
      snapshotId: 'sbx_123',
      name: 'ci-fork',
    });

    expect(sandbox.sandboxId).toBe('sbx_fork');
    const calls = fetchMock.mock.calls as any[][];
    const forkCall = calls.find(
      ([url, init]) =>
        String(url).includes('/api/sandboxes/sbx_123/fork') &&
        (init as RequestInit)?.method === 'POST',
    );
    expect(forkCall).toBeDefined();
    expect(String(forkCall![0])).toContain('wait=true');
    expect(
      JSON.parse(String((forkCall![1] as RequestInit).body)),
    ).toMatchObject({ name: 'ci-fork' });
  });

  it.each([
    [900_000, 900],
    [60_001, 61],
    [1_000, 60],
  ])('sets a %i ms timeout on the restored VM only', async (timeout, seconds) => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/fork')) return json(sandboxWire('running', 'sbx_fork'));
      if (path.endsWith('/timeout')) {
        return json({ ...sandboxWire('running', 'sbx_fork'), max_ttl_seconds: seconds });
      }
      return json(sandboxWire('paused'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    const sandbox = await provider.sandbox.create({ snapshotId: 'sbx_123', timeout });
    expect(await sandbox.getInfo()).toMatchObject({ id: 'sbx_fork', timeout: seconds * 1000 });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/sandboxes/sbx_fork/timeout'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ timeout: seconds }) }),
    );
  });

  it('deletes only the new fork if its timeout update fails', async () => {
    const requests: string[] = [];
    global.fetch = adaptFetchMock(async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(`${init?.method} ${path}`);
      if (path.endsWith('/fork')) return json(sandboxWire('running', 'sbx_fork'));
      if (path.endsWith('/timeout')) return Response.json({ success: false, error: 'timeout refused' }, { status: 403 });
      if (path.endsWith('/stop')) return json(sandboxWire('stopped', 'sbx_fork'));
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return json(sandboxWire('paused'));
    });
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    await expect(provider.sandbox.create({ snapshotId: 'sbx_123', timeout: 900_000 })).rejects.toThrow(/timeout refused/);
    expect(requests.slice(-3)).toEqual([
      'POST /api/sandboxes/sbx_fork/timeout',
      'POST /api/sandboxes/sbx_fork/stop',
      'DELETE /api/sandboxes/sbx_fork',
    ]);
  });

  it('attaches to a live sandbox when sandboxId is passed', async () => {
    const fetchMock = vi.fn(async () => json(sandboxWire()));
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const sandbox = await provider.sandbox.create({ sandboxId: 'sbx_123' });

    expect(sandbox.sandboxId).toBe('sbx_123');
    const calls = fetchMock.mock.calls as any[][];
    expect(
      calls.every(([_url, init]) => ((init as RequestInit)?.method ?? 'GET') === 'GET'),
    ).toBe(true);
    expect(
      calls.some(([url]) => String(url).includes('/api/sandboxes/sbx_123')),
    ).toBe(true);
  });

  it.each([undefined, 900_000])('keeps the inherited lifetime without an update for timeout %s', async (timeout) => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.includes('/fork')) {
        return json({ ...sandboxWire('running', 'sbx_fork'), max_ttl_seconds: 900 });
      }
      return json(sandboxWire());
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1' });
    const sandbox = await provider.sandbox.create({ snapshotId: 'sbx_123', timeout });

    expect(sandbox.sandboxId).toBe('sbx_fork');
    const calls = fetchMock.mock.calls as any[][];
    expect(calls.some(([url]) => String(url).includes('/timeout'))).toBe(false);
    expect(
      calls.some(
        ([url, init]) =>
          String(url).includes('/api/sandboxes/sbx_123/fork') &&
          (init as RequestInit)?.method === 'POST',
      ),
    ).toBe(true);
  });

  it('rejects ephemeral: true combined with snapshotId', async () => {
    const provider = archil({ apiKey: 'key_test', region: 'aws-us-east-1', execution: 'exec' });
    await expect(
      provider.sandbox.create({ snapshotId: 'sbx_123', ephemeral: true }),
    ).rejects.toThrow(/cannot be restored in exec mode/i);
  });

  it('rejects attaching to an existing sandbox with an abort signal', async () => {
    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await expect(
      provider.sandbox.create({
        sandboxId: 'sbx_123',
        signal: AbortSignal.timeout(1000),
      }),
    ).rejects.toThrow(/cannot be combined with an abort signal/i);
  });

  it('creates a snapshot by forking the source sandbox', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.includes('/fork')) {
        return json(sandboxWire('running', 'sbx_snap'));
      }
      if (method === 'POST' && url.endsWith('/pause')) {
        return json(sandboxWire('paused', 'sbx_snap'));
      }
      return json(sandboxWire());
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    const snapshot = await provider.snapshot!.create('sbx_123', {
      name: 'Golden Image',
    });

    expect(snapshot).toMatchObject({ id: 'sbx_snap', provider: 'archil', metadata: { name: 'Golden Image' } });
    const calls = fetchMock.mock.calls as any[][];
    const forkCall = calls.find(([url]) => String(url).includes('/api/sandboxes/sbx_123/fork'))!;
    expect(JSON.parse(String((forkCall[1] as RequestInit).body)).name).toMatch(/^csdk-snap-golden-image-[0-9a-f]{8}$/);
    // The fork is paused so the snapshot holds state without running.
    expect(calls.some(([url, init]) => String(url).endsWith('/api/sandboxes/sbx_snap/pause') && (init as RequestInit)?.method === 'POST')).toBe(true);
    expect(
      calls.some(
        ([url, init]) =>
          String(url).includes('/api/sandboxes/sbx_123/fork') &&
          (init as RequestInit)?.method === 'POST',
      ),
    ).toBe(true);
  });

  it('deletes a snapshot by deleting its backing sandbox', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return json(sandboxWire('running', 'sbx_snap'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await provider.snapshot!.delete('sbx_snap');

    const calls = fetchMock.mock.calls as any[][];
    expect(
      calls.some(
        ([url, init]) =>
          String(url).includes('/api/sandboxes/sbx_snap') &&
          (init as RequestInit)?.method === 'DELETE',
      ),
    ).toBe(true);
  });

  it('ignores a 404 when deleting an unknown snapshot', async () => {
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }));
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await expect(provider.snapshot!.delete('sbx_gone')).resolves.toBeUndefined();
  });

  it('propagates real deletion failures instead of reporting success', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'DELETE') return new Response('boom', { status: 500 });
      return json(sandboxWire('running', 'sbx_snap'));
    });
    global.fetch = adaptFetchMock(fetchMock as typeof fetch);

    const provider = archil({
      apiKey: 'key_test',
      region: 'aws-us-east-1',
      execution: 'persistent',
    });
    await expect(provider.snapshot!.delete('sbx_snap')).rejects.toThrow();
  });
});

// Persistent VMs are the default; the suite runs against them with a bounded
// TTL so an interrupted run cannot leave a VM running for Archil's 24h default.
runProviderTestSuite({
  name: 'archil',
  provider: (() => {
    const provider = archil({
      apiKey: process.env.ARCHIL_API_KEY,
      region: process.env.ARCHIL_REGION,
      execution: 'persistent',
    });
    const originalCreate = provider.sandbox.create.bind(provider.sandbox);
    provider.sandbox.create = (options?: any) => originalCreate({ maxTtlSeconds: 900, ...options });
    return provider;
  })(),
  supportsFilesystem: true,
  supportsGetUrl: false,
  supportsStreaming: true,
  supportsProcesses: true,
  // Pause/resume is proven in live.test.ts instead: the suite's memory check
  // backgrounds `nohup sleep &` inside runCommand, and Archil reaps a
  // command's process group when it exits, before any pause happens.
  supportsSnapshots: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  skipIntegration: !process.env.ARCHIL_API_KEY || !process.env.ARCHIL_REGION,
});
