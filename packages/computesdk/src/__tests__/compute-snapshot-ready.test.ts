// `compute.snapshot.waitUntilReady` forwards to the provider that owns the
// snapshot. Ways it could go wrong, checked below: waiting on a provider that
// doesn't own the snapshot; throwing on a provider with immediate snapshots
// (no `waitUntilReady`); guessing among several providers for an id it never
// saw; dropping the caller's timeout; reporting a snapshot ready when no
// configured provider has snapshots at all.
import { describe, expect, it, vi } from 'vitest';
import { compute, type DirectProvider } from '../compute';

function provider(name: string, waitUntilReady?: (id: string, options?: { timeoutMs?: number }) => Promise<void>): DirectProvider {
  return {
    name,
    sandbox: {
      create: async () => ({ sandboxId: `${name}-box`, provider: name }) as never,
      getById: async () => null,
      destroy: async () => {},
    } as never,
    snapshot: {
      create: async (instanceId: string) => ({ id: `${name}:${instanceId}`, provider: name, createdAt: new Date() }),
      list: async () => [],
      delete: async () => {},
      ...(waitUntilReady ? { waitUntilReady } : {}),
    },
  };
}

describe('compute.snapshot.waitUntilReady', () => {
  it('waits through the provider that created the snapshot, with the caller timeout', async () => {
    const tuistWait = vi.fn(async () => {});
    const otherWait = vi.fn(async () => {});
    const sdk = compute({ providers: [provider('other', otherWait), provider('tuist', tuistWait)] } as never);
    const snapshot = await sdk.snapshot.create('box-1', { provider: 'tuist' } as never);
    await sdk.snapshot.waitUntilReady(snapshot.id, { timeoutMs: 1234 });
    expect(tuistWait).toHaveBeenCalledWith('tuist:box-1', { timeoutMs: 1234 });
    expect(otherWait).not.toHaveBeenCalled();
  });

  it('resolves at once on a provider whose snapshots are ready when create returns', async () => {
    const sdk = compute({ provider: provider('vercel') } as never);
    const snapshot = await sdk.snapshot.create('box-1');
    await expect(sdk.snapshot.waitUntilReady(snapshot.id)).resolves.toBeUndefined();
  });

  it('uses the only snapshot provider for an id it has not seen', async () => {
    const wait = vi.fn(async () => {});
    const sdk = compute({ provider: provider('tangle', wait) } as never);
    await sdk.snapshot.waitUntilReady('box-9:snap-1');
    expect(wait).toHaveBeenCalledWith('box-9:snap-1', undefined);
  });

  it('refuses to guess among several providers for an id it has not seen', async () => {
    const sdk = compute({ providers: [provider('a', vi.fn()), provider('b', vi.fn())] } as never);
    await expect(sdk.snapshot.waitUntilReady('unknown')).rejects.toThrow(/provider is unknown/);
  });

  it('refuses when no configured provider has snapshots', async () => {
    const { snapshot: _none, ...plain } = provider('e2b');
    const sdk = compute({ provider: plain } as never);
    await expect(sdk.snapshot.waitUntilReady('snap-1')).rejects.toThrow(/No configured provider supports snapshots/);
  });
});
