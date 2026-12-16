import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentuity } from '../index';

type Call = { method: string; url: string; body?: any };

/** A fetch mock answering Agentuity routes with the given handler. */
function mockFetch(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const call = { method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return new Response(JSON.stringify({ success: true, data: answer(call) }), { status: 200 });
  }));
  return calls;
}

const provider = () => agentuity({ apiKey: 'key', baseURL: 'https://agentuity.test' });

describe('agentuity lifetime (mock-only)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('declares no fixed cap, and pause without memory', () => {
    const p = provider();
    expect(p.instances.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(p.instances.pause).toEqual({ memory: false });
  });

  it('sets the idle timeout to the requested lifetime, rounded up to seconds', async () => {
    const calls = mockFetch(() => ({ sandboxId: 'sbx_1', status: 'idle' }));
    await provider().instances.create({ timeout: 72 * 3_600_000 + 1 });
    expect(calls[0].body.timeout).toEqual({ idle: '259201s' });
  });

  it('keeps the configured idle timeout when no lifetime is requested', async () => {
    const calls = mockFetch(() => ({ sandboxId: 'sbx_1', status: 'idle' }));
    await agentuity({ apiKey: 'key', baseURL: 'https://agentuity.test', idleTimeout: '5m' }).instances.create();
    expect(calls[0].body.timeout).toEqual({ idle: '5m' });
    const bare = mockFetch(() => ({ sandboxId: 'sbx_2', status: 'idle' }));
    await provider().instances.create();
    expect(bare[0].body.timeout).toBeUndefined();
  });

  it('pauses and resumes through the native routes', async () => {
    const calls = mockFetch((call) => (call.url.endsWith('/sandbox') ? { sandboxId: 'sbx_1', status: 'idle' } : {}));
    const instance = await provider().instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://agentuity.test/sandbox/sbx_1/pause',
      'POST https://agentuity.test/sandbox/sbx_1/resume',
    ]);
  });
});

describe('agentuity runCommand timeout (mock-only)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends no command timeout when none is given', async () => {
    const calls = mockFetch((call) => (call.url.endsWith('/execute')
      ? { executionId: 'ex_1', status: 'completed', exitCode: 0, stdout: 'ok' }
      : { sandboxId: 'sbx_1', status: 'idle' }));
    const instance = await provider().instances.create();
    const result = await instance.runCommand('echo ok');
    expect(result.exitCode).toBe(0);
    expect(calls[1].body).toEqual({ command: ['sh', '-c', 'echo ok'] });
  });

  it('sends the timeout and maps a timed-out execution to 124', async () => {
    const calls = mockFetch((call) => {
      if (call.url.endsWith('/execute')) return { executionId: 'ex_1', status: 'running' };
      if (call.url.includes('/sandbox/execution/')) return { status: 'timeout', stdout: 'partial' };
      return { sandboxId: 'sbx_1', status: 'idle' };
    });
    const instance = await provider().instances.create();
    const result = await instance.runCommand('sleep 100', { timeout: 1_500 });
    expect(calls[1].body.timeout).toBe('2s');
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('waits past two minutes for a command without a timeout', async () => {
    let polls = 0;
    const now = vi.spyOn(Date, 'now');
    let clock = 0;
    now.mockImplementation(() => clock);
    mockFetch((call) => {
      if (call.url.endsWith('/execute')) return { executionId: 'ex_1', status: 'running' };
      if (call.url.includes('/sandbox/execution/')) {
        clock += 60_000;
        return ++polls < 5 ? { status: 'running' } : { status: 'completed', exitCode: 0, stdout: 'done' };
      }
      return { sandboxId: 'sbx_1', status: 'idle' };
    });
    const instance = await provider().instances.create();
    const result = await instance.runCommand('long');
    now.mockRestore();
    expect(result).toMatchObject({ exitCode: 0, stdout: 'done' });
    expect(polls).toBe(5);
  });
});
