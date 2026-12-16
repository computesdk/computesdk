import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  creates: vi.fn(),
  run: vi.fn(),
  stop: vi.fn(async (id: string) => ({ briq: { id } })),
  start: vi.fn(async (id: string) => ({ briq: { id } })),
  destroy: vi.fn(async (_id: string) => {}),
}));

vi.mock('@briq-cloud/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@briq-cloud/sdk')>();
  class Briq {
    stop = state.stop;
    start = state.start;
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

import { briq } from '../index';
import { briqMetadata } from '../metadata';

describe('briq lifetime (mock-only)', () => {
  beforeEach(() => {
    state.creates.mockClear();
    state.run.mockReset();
    state.destroy.mockClear();
  });

  it('declares an unknown lifetime and stop/start pause without memory, in index and metadata alike', () => {
    const provider = briq({ apiKey: 'fixture' });
    expect(provider.instances.lifetime).toEqual({ unknown: true, extendable: false });
    expect(provider.instances.pause).toEqual({ memory: false });
    expect(briqMetadata().sandbox).toEqual({
      lifetime: { unknown: true, extendable: false },
      pause: { memory: false },
      commandLimit: { maxMs: 3_600_000, defaultMs: 30_000 },
    });
  });

  it('accepts a create timeout without sending it (no lifetime field)', async () => {
    await briq({ apiKey: 'fixture' }).instances.create({ timeout: 72 * 3_600_000 });
    expect(state.creates).toHaveBeenCalledTimes(1);
    expect(state.creates.mock.calls[0][0]).not.toHaveProperty('timeoutMs');
  });

  it('pauses with stop and resumes with start', async () => {
    const instance = await briq({ apiKey: 'fixture' }).instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(state.stop).toHaveBeenCalledWith('bq_owned');
    expect(state.start).toHaveBeenCalledWith('bq_owned');
  });
});
