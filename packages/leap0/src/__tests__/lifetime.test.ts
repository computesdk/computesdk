import { beforeEach, describe, expect, it, vi } from 'vitest';

const created: Array<Record<string, unknown>> = [];
const executed: Array<Record<string, unknown>> = [];
const paused: string[] = [];

vi.mock('leap0', () => {
  class Leap0Client {
    sandboxes = {
      create: async (params: Record<string, unknown>) => {
        created.push(params);
        return {
          id: 'sb-1',
          templateId: 't',
          timeout: params.timeout ?? 300,
          pause: async () => { paused.push('sb-1'); },
          process: { execute: async (p: Record<string, unknown>) => { executed.push(p); return { stdout: '', stderr: '', exitCode: 0 }; } },
        };
      },
    };
  }
  return { Leap0Client };
});

import { leap0 } from '../index';

describe('leap0 lifetime and pause (mocked SDK)', () => {
  beforeEach(() => {
    created.length = 0;
    executed.length = 0;
    paused.length = 0;
  });

  const provider = () => leap0({ apiKey: 'k' });

  it('declares an 8-hour maximum and the 5-minute default, with memory-keeping pause', () => {
    expect(provider().sandbox.lifetime).toEqual({ maxMs: 8 * 3_600_000, defaultMs: 300_000, extendable: false });
    expect(provider().sandbox.pause).toEqual({ memory: true });
  });

  it('sends the lifetime in seconds, rounded up, at least 60', async () => {
    await provider().sandbox.create({ timeout: 3_600_000 });
    await provider().sandbox.create({ timeout: 90_500 });
    await provider().sandbox.create({ timeout: 5_000 });
    await provider().sandbox.create({ timeout: 8 * 3_600_000 });
    expect(created.map((c) => c.timeout)).toEqual([3_600, 91, 60, 28_800]);
  });

  it('leaves the timeout to the API default (300 s) when none is given, and reports it in ms', async () => {
    const sandbox = await provider().sandbox.create();
    expect(created[0].timeout).toBeUndefined();
    expect((await sandbox.getInfo()).timeout).toBe(300_000);
  });

  it('refuses a timeout past 8 hours before creating', async () => {
    await expect(provider().sandbox.create({ timeout: 8 * 3_600_000 + 1 })).rejects.toMatchObject({ name: 'InstanceLifetimeError' });
    expect(created).toHaveLength(0);
  });

  it('pauses through the API and resumes with a request', async () => {
    const sandbox = await provider().sandbox.create();
    await sandbox.pause!();
    expect(paused).toEqual(['sb-1']);
    await sandbox.resume!();
    expect(executed).toEqual([{ command: 'true' }]);
  });
});
