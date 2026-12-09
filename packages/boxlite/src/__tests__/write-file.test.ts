import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

const MAX_ARG_STRLEN = 128 * 1024;

interface RecordedExec {
  command: string;
  args: string[];
}

function mockBoxLiteApi(onExec: (exec: RecordedExec, callIndex: number) => { exit_code: number; stdout?: string; stderr?: string }) {
  const execs: RecordedExec[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-09T00:00:00Z' }),
        { status: 200 },
      );
    }
    if (url.endsWith('/v1/boxes/box-1/exec') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as RecordedExec;
      const idx = execs.length;
      execs.push(body);
      const reply = onExec(body, idx);
      return new Response(
        JSON.stringify({ exit_code: reply.exit_code, stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { execs, fetchMock };
}

describe('boxlite filesystem.writeFile', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes >192 KiB via chunks below 128 KiB MAX_ARG_STRLEN and atomically renames a sibling temp file', async () => {
    const { execs } = mockBoxLiteApi(() => ({ exit_code: 0 }));
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    const payload = 'a'.repeat(256 * 1024 + 137);
    await sandbox.filesystem.writeFile('/workspace/big.txt', payload);

    // 1 create (: > tmp) + 5 chunks (ceil(262281 / 65536)) + 1 rename (mv -f tmp dest)
    expect(execs).toHaveLength(7);

    for (const exec of execs) {
      expect(exec.command).toBe('sh');
      expect(exec.args[0]).toBe('-c');
      expect(Buffer.byteLength(exec.args[1], 'utf8')).toBeLessThan(MAX_ARG_STRLEN);
    }

    const createCmd = execs[0].args[1];
    const tmpMatch = createCmd.match(/^: > "(\/workspace\/big\.txt\.tmp-[^"]+)"$/);
    expect(tmpMatch).not.toBeNull();
    const tmpPath = tmpMatch![1];

    const decodedChunks: Buffer[] = [];
    for (const chunkExec of execs.slice(1, -1)) {
      const cmd = chunkExec.args[1];
      expect(cmd).toContain(`>> "${tmpPath}"`);
      expect(cmd).not.toContain('"/workspace/big.txt"');
      const b64Match = cmd.match(/^printf %s '?([A-Za-z0-9+/=]+)'? \| base64 -d >> /);
      expect(b64Match).not.toBeNull();
      decodedChunks.push(Buffer.from(b64Match![1], 'base64'));
    }

    expect(Buffer.concat(decodedChunks).toString('utf8')).toBe(payload);
    expect(execs[execs.length - 1].args[1]).toBe(`mv -f "${tmpPath}" "/workspace/big.txt"`);
  });

  it('preserves the destination and removes the temp file when a chunk write fails', async () => {
    const { execs } = mockBoxLiteApi((_exec, idx) => {
      // idx 0 = : > tmp, idx 1 = chunk 1, idx 2 = chunk 2 (fail), idx 3 = rm -f tmp
      if (idx === 2) return { exit_code: 1, stderr: 'disk full' };
      return { exit_code: 0 };
    });
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    const payload = 'b'.repeat(100 * 1024);
    await expect(sandbox.filesystem.writeFile('/workspace/existing.txt', payload)).rejects.toThrow(
      'Failed to write /workspace/existing.txt: disk full',
    );

    expect(execs).toHaveLength(4);
    const tmpMatch = execs[0].args[1].match(/^: > "(\/workspace\/existing\.txt\.tmp-[^"]+)"$/);
    expect(tmpMatch).not.toBeNull();
    const tmpPath = tmpMatch![1];

    // Destination was never truncated, written to, or renamed over
    for (const exec of execs) {
      expect(exec.args[1]).not.toContain('"/workspace/existing.txt"');
    }
    expect(execs[3].args[1]).toBe(`rm -f "${tmpPath}"`);
  });

  it('writes empty content atomically via a sibling temp file', async () => {
    const { execs } = mockBoxLiteApi(() => ({ exit_code: 0 }));
    const provider = boxlite({ apiKey: 'test-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create();

    await sandbox.filesystem.writeFile('/workspace/empty.txt', '');

    expect(execs).toHaveLength(2);
    const tmpMatch = execs[0].args[1].match(/^: > "(\/workspace\/empty\.txt\.tmp-[^"]+)"$/);
    expect(tmpMatch).not.toBeNull();
    expect(execs[1].args[1]).toBe(`mv -f "${tmpMatch![1]}" "/workspace/empty.txt"`);
  });
});
