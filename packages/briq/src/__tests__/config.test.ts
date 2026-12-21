import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => vi.fn());
vi.mock('@briq-cloud/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@briq-cloud/sdk')>()),
  nativeSandbox: (options: unknown) => {
    native(options);
    return { connect: async (id: string) => ({ id, labels: {} }) };
  },
}));

import { briq } from '../index';

/** The REST reads: the account's list, and the status read before a sandbox is connected to. */
const api = vi.fn(async (url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
  Response.json(
    new URL(String(url)).pathname === '/v1/briqs'
      ? { briqs: [], costLine: '' }
      : { briq: { id: 'bq_1', state: 'running', labels: { 'briq/computesdk-provider': '1' } }, costLine: '' },
  ),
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
    const provider = briq();
    await provider.instances.list();
    expect(sent()).toEqual([['https://api.example.test', 'Bearer env-key']]);
    await provider.instances.getById('bq_1');
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'env-key', baseUrl: 'https://api.example.test' }),
    );
  });

  it('prefers the config over the environment and builds the client once', async () => {
    vi.stubEnv('BRIQ_API_KEY', 'env-key');
    const provider = briq({ apiKey: 'config-key', baseUrl: 'https://custom.test' });
    await provider.instances.list();
    expect(sent()).toEqual([['https://custom.test', 'Bearer config-key']]);
    await provider.instances.getById('bq_1');
    await provider.instances.getById('bq_1');
    expect(native).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'config-key', baseUrl: 'https://custom.test' }),
    );
    expect(native.mock.calls[0]?.[0]).not.toHaveProperty('stack');
  });
});
