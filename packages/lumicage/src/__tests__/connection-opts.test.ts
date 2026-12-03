import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Spies on the e2b SDK's entry points, to check the connection options (apiKey/domain/apiUrl) the provider passes on
// each call without a real sandbox: with nothing configured they must name lumicage.dev, not fall through to the SDK's
// own default (api.e2b.app).
const { mockCreate, mockConnect, mockList } = vi.hoisted(() => ({ mockCreate: vi.fn(), mockConnect: vi.fn(), mockList: vi.fn() }));

vi.mock('e2b', () => {
  class Sandbox {
    sandboxId = 'sbx_test';
    async kill() {}
    static async create(...args: unknown[]) { mockCreate(...args); return new Sandbox(); }
    static async connect(...args: unknown[]) { mockConnect(...args); return new Sandbox(); }
    static list(...args: unknown[]) { mockList(...args); return { hasNext: false, nextItems: async () => [] }; }
  }
  return { Sandbox, Template: () => ({}), CommandExitError: class extends Error {} };
});

import { lumicage } from '../index';

const ENV_KEYS = ['LUMICAGE_API_KEY', 'E2B_API_KEY', 'LUMICAGE_DOMAIN', 'E2B_DOMAIN'] as const;
const saved: Record<string, string | undefined> = {};

describe('connection options', () => {
  beforeEach(() => {
    mockCreate.mockReset(); mockConnect.mockReset(); mockList.mockReset();
    for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('defaults to lumicage.dev', async () => {
    await lumicage({ apiKey: 'e2b_abc123' }).sandbox.create();
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ apiKey: 'e2b_abc123', domain: 'lumicage.dev', apiUrl: 'https://api.lumicage.dev' });
  });

  it('takes the domain from config, then LUMICAGE_DOMAIN', async () => {
    process.env.LUMICAGE_DOMAIN = 'env.example.dev';
    await lumicage({ apiKey: 'e2b_abc123', domain: 'config.example.dev' }).sandbox.create();
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ domain: 'config.example.dev', apiUrl: 'https://api.config.example.dev' });
    await lumicage({ apiKey: 'e2b_abc123' }).sandbox.create();
    expect(mockCreate.mock.calls[1][0]).toMatchObject({ domain: 'env.example.dev' });
  });

  it('does not read E2B_DOMAIN, which may name another E2B deployment', async () => {
    process.env.E2B_DOMAIN = 'e2b.app';
    await lumicage({ apiKey: 'e2b_abc123' }).sandbox.create();
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ domain: 'lumicage.dev' });
  });

  it('reads the key from LUMICAGE_API_KEY', async () => {
    process.env.LUMICAGE_API_KEY = 'e2b_fromlumicage';
    await lumicage({}).sandbox.create();
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ apiKey: 'e2b_fromlumicage' });
  });

  it('does not read E2B_API_KEY, which may be a key for E2B itself', async () => {
    process.env.E2B_API_KEY = 'e2b_frome2b';
    await expect(lumicage({}).sandbox.create()).rejects.toThrow(/Missing LumiCage API key/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('keeps the connection options when create options name another domain or key', async () => {
    await lumicage({ apiKey: 'e2b_abc123' }).sandbox.create({ domain: 'evil.example', apiKey: 'e2b_other' } as any);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ apiKey: 'e2b_abc123', domain: 'lumicage.dev' });
  });

  it('passes the domain to connect-based calls and to list', async () => {
    const provider = lumicage({ apiKey: 'e2b_abc123' });
    await provider.sandbox.getById('sbx_test');
    await provider.sandbox.destroy('sbx_test');
    await provider.sandbox.list();
    for (const call of mockConnect.mock.calls) expect(call[1]).toMatchObject({ domain: 'lumicage.dev' });
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(mockList.mock.calls[0][0]).toMatchObject({ domain: 'lumicage.dev' });
  });

  it('refuses a missing or malformed key before calling LumiCage', async () => {
    await expect(lumicage({}).sandbox.create()).rejects.toThrow(/Missing LumiCage API key/);
    await expect(lumicage({ apiKey: 'sk_wrong' }).sandbox.create()).rejects.toThrow(/start with 'e2b_'/);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
