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

  it('declares an unknown lifetime, and pause without memory', () => {
    const p = provider();
    expect(p.instances.lifetime).toEqual({ unknown: true, extendable: false });
    expect(p.instances.pause).toEqual({ memory: false });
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
