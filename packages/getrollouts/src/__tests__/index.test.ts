import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { getrollouts, GETROLLOUTS_MAX_LIFETIME_MS } from '../index';
import { apiRequest } from '../client';

vi.mock('../client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client')>()),
  apiRequest: vi.fn(),
}));

runProviderTestSuite({
  name: 'getrollouts',
  provider: getrollouts({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  skipIntegration: !process.env.GETROLLOUTS_API_KEY,
  supportsPauseResume: true,
});

describe('getrollouts lifecycle capabilities', () => {
  it('declares pause/resume with memory', () => {
    expect(getrollouts({}).sandbox.pause).toEqual({ memory: true });
  });
});

describe('getrollouts lifetime, extend and commands (mocked API)', () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let commandStatus = 200;

  beforeEach(() => {
    calls.length = 0;
    commandStatus = 200;
    vi.mocked(apiRequest).mockImplementation(async (_origin: string, method: string, path: string, options: any) => {
      calls.push({ method, path, body: options.body });
      if (method === 'POST' && path === '/sandboxes') {
        return { status: 201, data: { sandboxID: 'sbx1', startedAt: new Date().toISOString() } } as any;
      }
      if (path.endsWith('/commands')) {
        return commandStatus === 504
          ? { status: 504, data: { stdout: 'partial', message: 'timed out' } } as any
          : { status: 200, data: { stdout: 'ok', stderr: '', exitCode: 0 } } as any;
      }
      return { status: 200, data: undefined } as any;
    });
  });
  afterEach(() => {
    vi.mocked(apiRequest).mockReset();
  });

  const createBody = () => calls.find((c) => c.path === '/sandboxes')!.body;

  it('declares a 24 h maximum, the 300 s default and extend', () => {
    expect(getrollouts({}).sandbox.lifetime).toEqual({
      maxMs: GETROLLOUTS_MAX_LIFETIME_MS,
      defaultMs: 300_000,
      maxMsByPlan: { trial: 3_600_000, paid: 86_400_000 },
      extendable: true,
    });
  });

  it('sends the default lifetime in seconds', async () => {
    await getrollouts({ apiKey: 'k' }).sandbox.create();
    expect(createBody().timeout).toBe(300);
  });

  it('rounds the requested timeout up to whole seconds, up to 24 h', async () => {
    await getrollouts({ apiKey: 'k' }).sandbox.create({ timeout: 1_500 });
    expect(createBody().timeout).toBe(2);
    calls.length = 0;
    await getrollouts({ apiKey: 'k' }).sandbox.create({ timeout: 86_400_000 });
    expect(createBody().timeout).toBe(86_400);
  });

  it('clamps a configured timeout to 24 h', async () => {
    await getrollouts({ apiKey: 'k', timeout: 100 * 3_600_000 }).sandbox.create();
    expect(createBody().timeout).toBe(86_400);
  });

  it('extends through POST /sandboxes/{id}/timeout with now + ms', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    await sandbox.extendLifetime!(7_200_000);
    const call = calls.find((c) => c.path === '/sandboxes/sbx1/timeout')!;
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ timeout: 7_200 });
  });

  it('pauses and resumes the sandbox', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    await sandbox.pause!();
    await sandbox.resume!();
    expect(calls.map((c) => c.path)).toEqual(['/sandboxes', '/sandboxes/sbx1/pause', '/sandboxes/sbx1/resume']);
    expect(calls[2].body).toEqual({ timeout: 300 });
  });

  it('runs an untimed or over-10-minute command as a shell job, never one capped exec', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    // The mock's reply is not a shell-tier reply, so the job start fails; only the route matters here.
    await expect(sandbox.runCommand('long-job')).rejects.toThrow();
    await expect(sandbox.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow();
    const execs = calls.filter((c) => c.path.endsWith('/commands'));
    expect(execs.length).toBe(2);
    expect(execs.every((c) => c.body.cmd !== 'long-job' && c.body.cmd.includes('base64'))).toBe(true);
  });

  it('runs filesystem helpers as single execs', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    await sandbox.filesystem.mkdir('/tmp/x');
    const exec = calls.find((c) => c.path.endsWith('/commands'))!;
    expect(exec.body.cmd).toContain('/tmp/x');
    expect(exec.body.timeout).toBe(600);
  });

  it('runs a timed command within the cap as one exec with that timeout', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    await sandbox.runCommand('echo hi', { timeout: 600_000 });
    const exec = calls.find((c) => c.path.endsWith('/commands'))!;
    expect(exec.body).toMatchObject({ cmd: 'echo hi', timeout: 600 });
  });

  it('maps a 504 command timeout to exit code 124', async () => {
    const sandbox = await getrollouts({ apiKey: 'k' }).sandbox.create();
    commandStatus = 504;
    const result = await sandbox.runCommand('sleep 99', { timeout: 2_000 });
    expect(result.exitCode).toBe(124);
    expect(calls.find((c) => c.path.endsWith('/commands'))!.body.timeout).toBe(2);
  });
});
