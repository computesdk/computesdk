import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => vi.fn());
vi.mock('@briq-cloud/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@briq-cloud/sdk')>()),
  nativeSandbox: (options: unknown) => {
    native(options);
    return { list: async () => [] };
  },
}));

import { briq } from '../index';

/** `list` reads the account's briqs over REST. */
const api = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
  Response.json({ briqs: [], costLine: '' }),
);
const sent = () =>
  api.mock.calls.map(([url, init]) => [
    new URL(String(url)).origin,
    new Headers(init?.headers).get('authorization'),
  ]);

describe('briq config', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', api);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    api.mockClear();
    vi.unstubAllEnvs();
    native.mockClear();
  });

  it('reports a missing key on first use, with the setup steps', async () => {
    vi.stubEnv('BRIQ_API_KEY', '');
    const provider = briq();
    await expect(provider.instances.list()).rejects.toThrow(/BRIQ_API_KEY/);
    expect(native).not.toHaveBeenCalled();
  });

  it('reads the key and the API address from the environment', async () => {
    vi.stubEnv('BRIQ_API_KEY', 'env-key');
    vi.stubEnv('BRIQ_API_URL', 'https://api.example.test');
    await briq().instances.list();
    expect(sent()).toEqual([['https://api.example.test', 'Bearer env-key']]);
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'env-key', baseUrl: 'https://api.example.test' }),
    );
  });

  it('prefers the config over the environment and builds the client once', async () => {
    vi.stubEnv('BRIQ_API_KEY', 'env-key');
    const provider = briq({ apiKey: 'config-key', baseUrl: 'https://custom.test' });
    await provider.instances.list();
    await provider.instances.list();
    expect(sent()).toEqual(Array(2).fill(['https://custom.test', 'Bearer config-key']));
    expect(native).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'config-key', baseUrl: 'https://custom.test' }),
    );
    expect(native.mock.calls[0]?.[0]).not.toHaveProperty('stack');
  });
});
