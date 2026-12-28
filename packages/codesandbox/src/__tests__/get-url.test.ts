/**
 * CodeSandbox getUrl shape (mock-only; no API key, no sandbox booted).
 *
 * CodeSandbox preview hosts are addressed as `<sandboxId>-<port>.csb.app`
 * (the port is encoded in the subdomain). Private sandboxes need a
 * `preview_token` query parameter minted via `sdk.hosts.createToken`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codesandbox } from '../index';

const mocks = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({
    id: 'sbx-1',
    cluster: 'test-cluster',
    bootupType: 'FORK',
    isUpToDate: true,
    connect: async () => ({
      hosts: {
        getUrl: (port: number, protocol = 'https') => `${protocol}://sbx-1-${port}.csb.app`,
      },
    }),
  })),
  get: vi.fn(async (..._args: unknown[]) => ({ id: 'sbx-1', privacy: 'public' })),
  createToken: vi.fn(async (sandboxId: string) => ({
    sandboxId,
    token: 'tok-1',
    tokenId: 'token-1',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    lastUsedAt: null,
  })),
  hostGetUrl: vi.fn((token: { sandboxId: string; token: string }, port: number, protocol = 'https') =>
    `${protocol}://${token.sandboxId}-${port}.csb.app?preview_token=${token.token}`),
}));

vi.mock('@codesandbox/sdk', () => ({
  CodeSandbox: class {
    sandboxes = {
      create: (...args: unknown[]) => mocks.create(...args),
      get: (...args: unknown[]) => mocks.get(...args),
    };
    hosts = {
      createToken: (...args: unknown[]) => mocks.createToken(...(args as [string])),
      getUrl: (...args: unknown[]) => mocks.hostGetUrl(...(args as [any, number, string?])),
    };
  },
}));

const provider = () => codesandbox({ apiKey: 'csb_test' });

describe('CodeSandbox getUrl (mock-only)', () => {
  afterEach(() => {
    mocks.create.mockClear();
    mocks.get.mockClear();
    mocks.createToken.mockClear();
    mocks.hostGetUrl.mockClear();
    mocks.get.mockResolvedValue({ id: 'sbx-1', privacy: 'public' } as never);
  });

  it('builds the <id>-<port>.csb.app shape for public sandboxes without minting a token', async () => {
    const instance = await provider().instances.create();
    await expect(instance.getUrl({ port: 3000 })).resolves.toBe('https://sbx-1-3000.csb.app');
    await expect(instance.getUrl({ port: 8080, protocol: 'wss' })).resolves.toBe('wss://sbx-1-8080.csb.app');
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.createToken).not.toHaveBeenCalled();
  });

  it('mints and caches a preview token for private sandboxes', async () => {
    mocks.get.mockResolvedValue({ id: 'sbx-1', privacy: 'private' } as never);
    const instance = await provider().instances.create();
    await expect(instance.getUrl({ port: 3000 })).resolves.toBe('https://sbx-1-3000.csb.app?preview_token=tok-1');
    await expect(instance.getUrl({ port: 5173, protocol: 'http' })).resolves.toBe('http://sbx-1-5173.csb.app?preview_token=tok-1');
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.createToken).toHaveBeenCalledTimes(1);
    expect(mocks.createToken).toHaveBeenCalledWith('sbx-1', expect.objectContaining({ expiresAt: expect.any(Date) }));
  });

  it('surfaces preview token failures for private sandboxes', async () => {
    mocks.get.mockResolvedValue({ id: 'sbx-1', privacy: 'private' } as never);
    mocks.createToken.mockRejectedValueOnce(new Error('token mint failed'));
    const instance = await provider().instances.create();
    await expect(instance.getUrl({ port: 3000 })).rejects.toThrow('token mint failed');
  });

  it('never produces the old <id>.<cluster>.csb.app:<port> shape', async () => {
    const instance = await provider().instances.create();
    const url = await instance.getUrl({ port: 3000 });
    expect(url).not.toContain('test-cluster');
    expect(url).not.toMatch(/\.csb\.app:\d+/);
  });
});
