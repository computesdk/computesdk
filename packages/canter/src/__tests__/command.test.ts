import { describe, expect, it, vi } from 'vitest';
import { canter } from '../index';

const instance = { id: 'sbx_one', workspaceId: 'wrk_one', phase: 'ready' };
const job = { jobId: 'job_one', status: 'running' };
const create = async () => canter({ apiKey: 'secret', workspaceId: instance.workspaceId }).instances.create();

function chunk(stream: string, bytes: Buffer, offset = 0, overrides = {}) {
  return Response.json({
    ...job, stream, dataBase64: bytes.toString('base64'), offset, nextOffset: offset + bytes.length,
    eof: true, status: 'completed', exitCode: 0, ...overrides,
  });
}

function mock() {
  const fetch = vi.fn<[string, RequestInit], Promise<Response>>()
    .mockResolvedValueOnce(Response.json(instance)).mockResolvedValueOnce(Response.json(job, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('Canter job protocol', () => {
  it('resumes at byte offsets across UTF-8 boundaries and preserves stderr and a nonzero exit', async () => {
    const fetch = mock();
    const bytes = Buffer.from('a🌍b');
    const failed = { exitCode: 7, status: 'failed' };
    fetch.mockResolvedValueOnce(chunk('stdout', bytes.subarray(0, 3), 0, { ...failed, eof: false }))
      .mockResolvedValueOnce(chunk('stderr', Buffer.from('err'), 0, failed))
      .mockResolvedValueOnce(chunk('stdout', bytes.subarray(3), 3, failed));
    const box = await create();
    const stdout: string[] = [], stderr: string[] = [];
    const result = await box.runCommand('my command', {
      cwd: '/workspace/project', env: { FLAG: 'a b' }, timeout: 2500,
      onStdout: text => stdout.push(text), onStderr: text => stderr.push(text),
    });
    expect(result).toMatchObject({ stdout: 'a🌍b', stderr: 'err', exitCode: 7 });
    expect(stdout.join('')).toBe('a🌍b');
    expect(stderr.join('')).toBe('err');
    expect(fetch.mock.calls[4][0]).toContain('stream=stdout&offset=3');
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({
      command: 'my command', env: { FLAG: 'a b' }, directory: '/workspace/project', timeoutSeconds: 3, secretRefs: {},
    });
  });

  it('waits past temporary EOF without reissuing the command', async () => {
    const fetch = mock();
    fetch.mockResolvedValueOnce(chunk('stdout', Buffer.alloc(0), 0, { status: 'running' }))
      .mockResolvedValueOnce(chunk('stderr', Buffer.alloc(0)))
      .mockResolvedValueOnce(chunk('stdout', Buffer.from('later')));
    const box = await create();
    expect((await box.runCommand('echo later')).stdout).toBe('later');
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(1);
  });

  it.each([
    [{ nextOffset: 4 }, 'cursor'],
    [{ jobId: 'job_wrong' }, 'cursor'],
    [{ logTruncated: true }, 'truncated'],
    [{ exitCode: undefined, status: 'failed' }, 'without an exit code'],
  ] as const)('rejects invalid output %j without returning false success', async (overrides, reason) => {
    const fetch = mock();
    fetch.mockResolvedValueOnce(chunk('stdout', Buffer.alloc(0), 0, overrides))
      .mockResolvedValueOnce(chunk('stderr', Buffer.alloc(0)))
      .mockResolvedValueOnce(Response.json({ status: 'cancelled' }));
    const box = await create();
    await expect(box.runCommand('echo test')).rejects.toThrow(reason);
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/job_one\/stop$/);
  });

  it('stops the original job on timeout, retaining its partial output', async () => {
    const fetch = mock();
    fetch.mockResolvedValueOnce(chunk('stdout', Buffer.from('partial'), 0, { status: 'running' }))
      .mockResolvedValueOnce(chunk('stderr', Buffer.alloc(0), 0, { status: 'running' }))
      .mockResolvedValueOnce(Response.json({ status: 'cancelled' }));
    const box = await create();
    await expect(box.runCommand('sleep 10', { timeout: 50 })).resolves.toMatchObject({ stdout: 'partial', exitCode: 124 });
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/job_one\/stop$/);
  });

  it('acknowledges a running background job and quotes the scratch directory', async () => {
    const fetch = mock();
    const box = await create();
    const result = await box.runCommand('echo hello', { cwd: '/tmp/a "$demo"', background: true });
    expect(result.exitCode).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1][1].body)).command).toBe('cd -- "/tmp/a \\"\\$demo\\"" || exit\necho hello');
  });

  it('retries a transient log read from the same offset without repeating a command or its output', async () => {
    const fetch = mock();
    fetch.mockResolvedValueOnce(chunk('stdout', Buffer.from('a🌍'), 0, { eof: false, status: 'running' }))
      .mockResolvedValueOnce(chunk('stderr', Buffer.alloc(0)))
      .mockResolvedValueOnce(Response.json({ error: { message: 'computer SSH connection or command failed' } }, { status: 400 }))
      .mockResolvedValueOnce(chunk('stdout', Buffer.from('b'), 5));
    const box = await create();
    const output: string[] = [];
    const result = await box.runCommand('echo data', { onStdout: text => output.push(text) });
    expect(result.stdout).toBe('a🌍b');
    expect(output.join('')).toBe(result.stdout);
    expect(fetch.mock.calls[4][0]).toContain('stream=stdout&offset=5');
    expect(fetch.mock.calls[5][0]).toBe(fetch.mock.calls[4][0]);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/jobs'))).toHaveLength(1);
  });

  it.each([[400, 1], [403, 1], [503, 3]])('bounds retries for a %i log response', async (status, attempts) => {
    const fetch = mock();
    fetch.mockImplementation(async url => {
      if (url.endsWith('/stop')) return Response.json({ status: 'cancelled' });
      if (url.includes('stream=stderr')) return chunk('stderr', Buffer.alloc(0));
      return Response.json({ error: { message: 'read failed' } }, { status });
    });
    const box = await create();
    await expect(box.runCommand('echo data')).rejects.toMatchObject({ status });
    expect(fetch.mock.calls.filter(([url]) => url.includes('stream=stdout'))).toHaveLength(attempts);
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/job_one\/stop$/);
  });

  it('cancels a pending read retry at the command deadline', async () => {
    const fetch = mock();
    fetch.mockResolvedValueOnce(Response.json({}, { status: 502 }))
      .mockResolvedValueOnce(chunk('stderr', Buffer.alloc(0)))
      .mockResolvedValueOnce(Response.json({ status: 'cancelled' }));
    const box = await create();
    await expect(box.runCommand('sleep 10', { timeout: 40 })).resolves.toMatchObject({ exitCode: 124 });
    expect(fetch.mock.calls.filter(([url]) => url.includes('stream=stdout'))).toHaveLength(1);
    expect(fetch.mock.calls.at(-1)?.[0]).toMatch(/\/job_one\/stop$/);
  });

  it('does not replay a command after an ambiguous POST failure', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(instance)).mockRejectedValueOnce(new Error('lost response'));
    vi.stubGlobal('fetch', fetch);
    const box = await create();
    await expect(box.runCommand('touch file')).rejects.toThrow('lost response');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
