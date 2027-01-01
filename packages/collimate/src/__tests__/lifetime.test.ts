import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collimate, collimateLifetime } from '../index';

// Collimate's session cap comes from the API key's tier; the create API has no
// lifetime field, so `timeout` is never sent. Suspend/resume keep memory.
const calls: Array<{ method: string; url: string; body?: unknown }> = [];

function respond(method: string, url: string): unknown {
  if (method === 'POST' && url.endsWith('/v1/sessions')) {
    return { session_id: 'sbx_1', template_id: 'python', fork_time_ms: 1, create_time_ms: 2 };
  }
  if (method === 'GET') return { session_id: 'sbx_1', template_id: 'python', age_secs: 5, idle_secs: 1, exec_count: 0 };
  if (url.endsWith('/exec')) return { id: 'e', stdout: 'ok', stderr: '', exit_code: 0, fork_time_ms: 0, exec_time_ms: 1, total_time_ms: 1 };
  return { id: 'sbx_1', state: url.endsWith('/suspend') ? 'suspended' : 'running' };
}

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string; body?: string }) => {
    calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(respond(init.method, url)), { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const provider = () => collimate({ apiKey: 'col_test', templateId: 'python', serverUrl: 'https://api.example' });

describe('collimate lifetime', () => {
  it('guarantees the Demo one-hour session cap, with Pro at 24 hours by plan, not extendable', () => {
    expect(collimateLifetime).toEqual({ maxMs: 3_600_000, maxMsByPlan: { demo: 3_600_000, pro: 86_400_000 } });
    expect(provider().instances.lifetime).toEqual({ ...collimateLifetime, extendable: false });
  });

  it('declares the stated tier as maxMs with lifetimePlan, so minLifetimeMs can route on it', async () => {
    const pro = collimate({ apiKey: 'col_test', templateId: 'python', serverUrl: 'https://api.example', lifetimePlan: 'pro' });
    expect(pro.instances.lifetime).toEqual({ maxMs: 86_400_000, extendable: false });
    await expect(provider().instances.create({ minLifetimeMs: 7_200_000 })).rejects.toMatchObject({ code: 'insufficient' });
    expect(calls).toHaveLength(0);
    await pro.instances.create({ minLifetimeMs: 7_200_000 });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://api.example/v1/sessions' });
  });

  it('declares the 300 s fetch ceiling as its command limit', () => {
    expect(provider().instances.commandLimit).toEqual({ maxMs: 300_000 });
  });

  it.each([undefined, 60_000, 86_400_000])('creates with only the template for timeout %s', async (timeout) => {
    await provider().instances.create(timeout === undefined ? {} : { timeout });
    expect(calls[0]).toEqual({ method: 'POST', url: 'https://api.example/v1/sessions', body: { template_id: 'python' } });
  });

  it('reports no adapter-set lifetime in getInfo', async () => {
    const instance = await provider().instances.create({ timeout: 3_600_000 });
    expect((await instance.getInfo()).timeout).toBe(0);
  });

  it('pauses with suspend and resumes the same id, keeping memory', async () => {
    const p = provider();
    expect(p.sandbox.pause).toEqual({ memory: true });
    const instance = await p.instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.example/v1/sandboxes/sbx_1/suspend',
      'POST https://api.example/v1/sandboxes/sbx_1/resume',
    ]);
  });
});
