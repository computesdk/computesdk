import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Spies on the e2b SDK's entry points, to check what the provider passes on each call without a real sandbox.
const { mockCreate, mockConnect, mockList, mockKill, NotFoundError } = vi.hoisted(() => ({
  mockCreate: vi.fn(), mockConnect: vi.fn(), mockList: vi.fn(), mockKill: vi.fn(),
  NotFoundError: class NotFoundError extends Error {},
}));

vi.mock('e2b', () => {
  class Sandbox {
    sandboxId = 'sbx_test';
    static async create(...args: unknown[]) { mockCreate(...args); return new Sandbox(); }
    static async connect(...args: unknown[]) { await mockConnect(...args); return new Sandbox(); }
    static list(...args: unknown[]) { mockList(...args); return { hasNext: false, nextItems: async () => [] }; }
    static async kill(...args: unknown[]) { mockKill(...args); return true; }
  }
  return { Sandbox, NotFoundError, CommandExitError: class extends Error {} };
});

import { phron } from '../index';

const ENV_KEYS = ['PHRON_API_KEY', 'E2B_API_KEY', 'PHRON_DOMAIN', 'E2B_DOMAIN'] as const;
const saved: Record<string, string | undefined> = {};
const defaults = { domain: 'phronsandbox.com', apiUrl: 'https://api.phronsandbox.com' };

describe('connection options', () => {
  beforeEach(() => {
    mockCreate.mockReset(); mockConnect.mockReset(); mockList.mockReset(); mockKill.mockReset();
    for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('defaults to phronsandbox.com and the template the SDK picks', async () => {
    await phron({ apiKey: 'key' }).sandbox.create();
    expect(mockCreate.mock.calls[0]).toHaveLength(1);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ apiKey: 'key', ...defaults, timeoutMs: 300_000 });
  });

  it('takes the domain from config, then PHRON_DOMAIN, and never E2B_DOMAIN', async () => {
    process.env.E2B_DOMAIN = 'e2b.app';
    await phron({ apiKey: 'key' }).sandbox.create();
    process.env.PHRON_DOMAIN = 'env.example.com';
    await phron({ apiKey: 'key' }).sandbox.create();
    await phron({ apiKey: 'key', domain: 'config.example.com' }).sandbox.create();
    expect(mockCreate.mock.calls.map((call) => call[0].domain))
      .toEqual(['phronsandbox.com', 'env.example.com', 'config.example.com']);
  });

  it('reads the key from PHRON_API_KEY and never E2B_API_KEY', async () => {
    process.env.E2B_API_KEY = 'e2b_key';
    await expect(phron({}).sandbox.create()).rejects.toThrow(/Missing Phron API key/);
    expect(mockCreate).not.toHaveBeenCalled();
    process.env.PHRON_API_KEY = 'from-env';
    await phron({}).sandbox.create();
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ apiKey: 'from-env' });
  });

  it('keeps the connection options when create options name another domain or key', async () => {
    await phron({ apiKey: 'key' }).sandbox.create({ domain: 'evil.example', apiKey: 'other' } as any);
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ apiKey: 'key', ...defaults });
  });

  it.each(['base', 'computer', 'computer@cpu=performance'])('passes the template %s through', async (templateId) => {
    await phron({ apiKey: 'key' }).sandbox.create({ templateId, envs: { A: '1' }, metadata: { b: '2' } });
    expect(mockCreate.mock.calls[0][0]).toBe(templateId);
    expect(mockCreate.mock.calls[0][1]).toMatchObject({ envs: { A: '1' }, metadata: { b: '2' } });
  });

  it('sends a size class as cpuCount and memoryMB with the template', async () => {
    const sandbox = await phron({ apiKey: 'key' }).instances.create({ sizeClass: 'lg', templateId: 'computer' });
    expect(mockCreate.mock.calls[0][0]).toBe('computer');
    expect(mockCreate.mock.calls[0][1]).toMatchObject({ cpuCount: 4, memoryMB: 8192 });
    expect(mockCreate.mock.calls[0][1]).not.toHaveProperty('sizeClass');
    expect(sandbox.sizing).toMatchObject({ resolved: { vcpus: 4, memoryMiB: 8192 } });
  });

  it('refuses snapshots and volumes before calling Phron', async () => {
    await expect(phron({ apiKey: 'key' }).sandbox.create({ snapshotId: 'snap' })).rejects.toThrow(/no snapshots/);
    await expect(phron({ apiKey: 'key' }).sandbox.create({ volumes: [] } as any)).rejects.toThrow(/no volumes/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('deletes a sandbox without connecting to it', async () => {
    await phron({ apiKey: 'key' }).sandbox.destroy('sbx_test');
    expect(mockKill).toHaveBeenCalledWith('sbx_test', expect.objectContaining(defaults));
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it('returns null from getById only for a missing sandbox', async () => {
    const provider = phron({ apiKey: 'key' });
    mockConnect.mockRejectedValueOnce(new NotFoundError('not found'));
    await expect(provider.sandbox.getById('gone')).resolves.toBeNull();
    mockConnect.mockRejectedValueOnce(new Error('balance used up'));
    await expect(provider.sandbox.getById('sbx_test')).rejects.toThrow(/balance used up/);
  });

  it('passes the domain and the configured timeout to connect, and the domain to list', async () => {
    const provider = phron({ apiKey: 'key', timeout: 3_600_000 });
    await provider.sandbox.getById('sbx_test');
    await provider.sandbox.list();
    expect(mockConnect.mock.calls[0][1]).toMatchObject({ ...defaults, timeoutMs: 3_600_000 });
    expect(mockList.mock.calls[0][0]).toMatchObject(defaults);
  });
});
