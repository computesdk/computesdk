import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

interface RecordedCall {
  url: string;
  method: string;
  body?: any;
}

/**
 * readFile transport shape: one folded exec decides size and (when the file
 * fits the capture cap) returns the base64 in that same round trip; a
 * `__BIG__<bytes>` marker switches to offset slices. Slice offsets must be
 * exact — reassembly is plain base64 concatenation, so a boundary off by one
 * byte corrupts the content.
 */
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

function mockApi(mode: 'clean' | 'big' | 'async-fallback') {
  const calls: RecordedCall[] = [];
  let execCount = 0;
  const syncReply = (stdout: string, truncated = false): Response =>
    new Response(
      JSON.stringify({ exit_code: 0, stdout, stderr: '', stdout_truncated: truncated, stderr_truncated: false }),
      { status: 200 },
    );
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes') && method === 'POST') {
      return new Response(
        JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-23T00:00:00Z' }),
        { status: 200 },
      );
    }
    if (url.match(/\/v1\/boxes\/box-1\/exec$/) && method === 'POST') {
      execCount += 1;
      if (mode === 'clean') return syncReply(b64('hello file'));
      if (mode === 'big') {
        if (execCount === 1) return syncReply('__BIG__13631488'); // 13 MiB
        // Slice n answers with distinct content so reassembly order is checkable.
        return syncReply(b64(`part-${execCount - 1}`)); // 6-byte pieces: multiple of 3, so the concatenated base64 carries no padding (mirrors real 6 MiB slices)
      }
      // async-fallback: the folded read itself comes back as 201 async
      // (server without sync exec); the async execution completes normally
      // so the failure must come from the capture guard, not the poll.
      if (execCount === 1) return new Response(JSON.stringify({ execution_id: 'exec-1' }), { status: 201 });
      return new Response('not found', { status: 404 });
    }
    if (mode === 'async-fallback' && url.match(/\/executions\/exec-1$/) && method === 'GET') {
      return new Response(JSON.stringify({ execution_id: 'exec-1', status: 'completed', exit_code: 0 }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, execCount: () => execCount };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const execsOf = (calls: RecordedCall[]): RecordedCall[] => calls.filter((c) => c.url.endsWith('/exec'));
const sliceCommands = (calls: RecordedCall[]): string[] =>
  execsOf(calls).map((c) => c.body?.args?.[1] ?? '').filter((cmd) => cmd.includes('tail -c'));

describe('boxlite readFile transport', () => {
  it('reads a fitting file in exactly one folded exec — size check rides along', async () => {
    const { calls, execCount } = mockApi('clean');
    const provider = boxlite({ apiKey: 'read-small-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create({});

    await expect(sandbox.filesystem.readFile('/tmp/data.txt')).resolves.toBe('hello file');
    expect(execCount()).toBe(1);
    const cmd = execsOf(calls)[0]?.body?.args?.[1] ?? '';
    expect(cmd).toContain('wc -c');
    expect(cmd).toContain('base64');
    expect(cmd).toContain('7340032');
  });

  it('slices a marker-sized file at exact 6 MiB offsets and reassembles in order', async () => {
    const { calls, execCount } = mockApi('big');
    const provider = boxlite({ apiKey: 'read-big-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create({});

    await expect(sandbox.filesystem.readFile('/tmp/data.txt')).resolves.toBe('part-1part-2part-3');
    // 1 folded exec (marker) + 3 slices for 13 MiB.
    expect(execCount()).toBe(4);
    const cmds = sliceCommands(calls);
    expect(cmds.length).toBe(3);
    expect(cmds[0]).toContain('tail -c +1 ');
    expect(cmds[1]).toContain('tail -c +6291457');
    expect(cmds[2]).toContain('tail -c +12582913');
  });

  it('fails on a server without sync exec instead of returning empty content', async () => {
    mockApi('async-fallback');
    const provider = boxlite({ apiKey: 'read-fallback-key', baseUrl: 'https://api.boxlite.test' });
    const sandbox = await provider.sandbox.create({});

    await expect(sandbox.filesystem.readFile('/tmp/data.txt')).rejects.toThrow(/does not honor sync exec/);
  });
});
