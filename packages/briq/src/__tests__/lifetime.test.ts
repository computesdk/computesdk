import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  creates: vi.fn(),
  run: vi.fn(),
  stop: vi.fn(async (id: string) => ({ briq: { id } })),
  start: vi.fn(async (id: string) => ({ briq: { id } })),
  setSleep: vi.fn(async (_id: string, _sleep: string) => ({})),
  destroy: vi.fn(async (_id: string) => {}),
}));

vi.mock('@briq-cloud/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@briq-cloud/sdk')>();
  class Briq {
    stop = state.stop;
    start = state.start;
    setSleep = state.setSleep;
  }
  return {
    ...actual,
    Briq,
    nativeSandbox: () => ({
      create: async (input: unknown) => {
        state.creates(input);
        return { id: 'bq_owned', labels: {}, state: 'running', createdAt: Date.now() };
      },
      run: (...args: unknown[]) => state.run(...args),
      destroy: (id: string) => state.destroy(id),
    }),
  };
});

import { briq, briqSleep } from '../index';
import { briqMetadata } from '../metadata';

describe('briq lifetime (mock-only)', () => {
  beforeEach(() => {
    state.creates.mockClear();
    state.run.mockReset();
    state.setSleep.mockReset();
    state.destroy.mockClear();
  });

  it('declares no fixed cap and stop/start pause without memory, in index and metadata alike', () => {
    const provider = briq({ apiKey: 'fixture' });
    expect(provider.instances.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(provider.instances.pause).toEqual({ memory: false });
    expect(briqMetadata().sandbox).toEqual({ lifetime: { unbounded: true, extendable: false }, pause: { memory: false } });
  });

  it.each([
    [60_000, '5m'],
    [90_500, '5m'],
    [3 * 3_600_000 + 1, '181m'],
    [7 * 24 * 3_600_000, '10080m'],
    [7 * 24 * 3_600_000 + 1, 'never'],
  ])('maps lifetime %s to sleep %s', (ms, sleep) => {
    expect(briqSleep(ms)).toBe(sleep);
  });

  it('sets the sleep window to cover a requested lifetime, beyond the native create', async () => {
    await briq({ apiKey: 'fixture' }).instances.create({ timeout: 72 * 3_600_000 });
    expect(state.creates).toHaveBeenCalledTimes(1);
    expect(state.creates.mock.calls[0][0]).not.toHaveProperty('timeoutMs');
    expect(state.creates.mock.calls[0][0]).not.toHaveProperty('idleTimeoutMs');
    expect(state.setSleep).toHaveBeenCalledWith('bq_owned', '4320m');
  });

  it('leaves the default sleep window without a lifetime', async () => {
    await briq({ apiKey: 'fixture' }).instances.create();
    expect(state.setSleep).not.toHaveBeenCalled();
  });

  it('destroys the briq when its sleep window cannot be set', async () => {
    state.setSleep.mockRejectedValueOnce(new Error('policy_violation: longest sleep is 7d'));
    await expect(briq({ apiKey: 'fixture' }).instances.create({ timeout: 30 * 24 * 3_600_000 })).rejects.toThrow();
    expect(state.destroy).toHaveBeenCalledWith('bq_owned');
  });

  it('pauses with stop and resumes with start', async () => {
    const instance = await briq({ apiKey: 'fixture' }).instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(state.stop).toHaveBeenCalledWith('bq_owned');
    expect(state.start).toHaveBeenCalledWith('bq_owned');
  });
});

describe('briq runCommand timeout (mock-only)', () => {
  beforeEach(() => { state.run.mockReset(); });

  it('returns 124 when Briq stops the command at its timeout', async () => {
    state.run.mockImplementation(async (_id: string, input: { onChunk(c: { stream: string; text: string }): void }) => {
      input.onChunk({ stream: 'stdout', text: 'partial' });
      return { exitCode: null, timedOut: true };
    });
    const instance = await briq({ apiKey: 'fixture' }).instances.create();
    const result = await instance.runCommand('sleep 100', { timeout: 2_000 });
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' });
    expect(state.run.mock.calls[0][1]).toMatchObject({ timeoutMs: 2_000 });
  });

  it('runs a command with no timeout as a polled shell job, never under the hour exec bound', async () => {
    state.run.mockResolvedValue({ exitCode: 1, timedOut: false });
    const instance = await briq({ apiKey: 'fixture' }).instances.create();
    await instance.runCommand('long-job').catch(() => {});
    expect(state.run).toHaveBeenCalled();
    for (const [, input] of state.run.mock.calls) {
      expect(input.cmd).not.toEqual(['/bin/sh', '-c', 'long-job']);
      expect(input.timeoutMs).toBeLessThanOrEqual(60_000);
    }
  });

  it('runs a command longer than one exec as a polled shell job', async () => {
    state.run.mockResolvedValue({ exitCode: 1, timedOut: false });
    const instance = await briq({ apiKey: 'fixture' }).instances.create();
    await instance.runCommand('long-job', { timeout: 2 * 3_600_000 }).catch(() => {});
    expect(state.run).toHaveBeenCalled();
    for (const [, input] of state.run.mock.calls) {
      expect(input.cmd).not.toEqual(['/bin/sh', '-c', 'long-job']);
      expect(input.timeoutMs).toBeLessThanOrEqual(3_600_000);
    }
  });
});
