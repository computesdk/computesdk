import { afterEach, describe, expect, it, vi } from 'vitest';
import { namespace } from '../index';

const createdInstance = {
  metadata: { instanceId: 'inst-123' },
  extendedMetadata: { commandServiceEndpoint: 'https://cmd.example.com' },
};

function mockFetch() {
  const calls: Array<{ url: string; body: any }> = [];
  const spy = vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return {
      ok: true,
      json: async () => createdInstance,
    } as any;
  });
  vi.stubGlobal('fetch', spy);
  return calls;
}

describe('namespace create deadline', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sets the instance deadline from options.timeout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    const provider = namespace({ token: 'ns_test' });
    await provider.sandbox.create({ timeout: 6 * 60 * 60 * 1000 } as any);
    expect(calls[0].body.deadline).toBe('2026-10-02T21:30:00.000Z');
  });

  it('defaults the deadline to one hour when no timeout is passed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    const provider = namespace({ token: 'ns_test' });
    await provider.sandbox.create({} as any);
    expect(calls[0].body.deadline).toBe('2026-10-02T16:30:00.000Z');
  });

  it('rejects nonpositive lifetimes before making a request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    const provider = namespace({ token: 'ns_test' });
    await expect(provider.sandbox.create({ timeout: 0 })).rejects.toMatchObject({ code: 'invalid' });
    await expect(provider.sandbox.create({ timeout: -5000 })).rejects.toMatchObject({ code: 'invalid' });
    expect(calls).toHaveLength(0);
  });

  it('declares an unknown, extendable lifetime with the one-hour default', () => {
    expect(namespace({ token: 'ns_test' }).sandbox.lifetime).toEqual({ unknown: true, defaultMs: 3_600_000, extendable: true });
  });

  it('sets a 72 h deadline from the create timeout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    await namespace({ token: 'ns_test' }).sandbox.create({ timeout: 72 * 60 * 60 * 1000 });
    expect(calls[0].body.deadline).toBe('2026-10-05T15:30:00.000Z');
  });

  it('uses config.timeout when the create passes none', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    const sandbox = await namespace({ token: 'ns_test', timeout: 2 * 60 * 60 * 1000 }).sandbox.create();
    expect(calls[0].body.deadline).toBe('2026-10-02T17:30:00.000Z');
    expect((await sandbox.getInfo()).timeout).toBe(2 * 60 * 60 * 1000);
  });

  it('treats a config timeout of 0 or less as unset, not a deadline of now', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    await namespace({ token: 'ns_test', timeout: 0 }).sandbox.create();
    await namespace({ token: 'ns_test', timeout: -5 }).sandbox.create();
    expect(calls[0].body.deadline).toBe('2026-10-02T16:30:00.000Z');
    expect(calls.at(-1)!.body.deadline).toBe('2026-10-02T16:30:00.000Z');
  });

  it('rounds a fractional-ms lifetime up', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    await namespace({ token: 'ns_test' }).sandbox.create({ timeout: 1000.2 });
    expect(calls[0].body.deadline).toBe('2026-10-02T15:30:01.001Z');
  });

  it('extends by setting new_deadline to now + ms', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-02T15:30:00Z'));
    const calls = mockFetch();
    const sandbox = await namespace({ token: 'ns_test' }).sandbox.create();
    vi.setSystemTime(new Date('2026-10-02T16:00:00Z'));
    await sandbox.extendLifetime!(48 * 60 * 60 * 1000);
    expect(calls[1].url).toMatch(/ComputeService\/ExtendInstance$/);
    expect(calls[1].body).toEqual({ instance_id: 'inst-123', new_deadline: '2026-10-04T16:00:00.000Z' });
  });
});
