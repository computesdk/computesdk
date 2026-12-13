import { describe, expect, it, vi } from 'vitest';
import { platform, type PlatformConfig } from '../router/provider';

const detail = {
  id: 'sb_route', status: 'running', provider: 'modal', region: null,
  label: null, size: 'small', createdAt: '2026-12-02T00:00:00Z',
  cost: {}, attach: null,
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

function setup(defaults?: PlatformConfig['defaults']) {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    return body.dryRun ? json({ dryRun: true, plan: { ok: true, providerOrder: [], orderType: 'market' } }) : json({ sandbox: detail });
  });
  const provider = platform({ apiKey: 'csdk_test', fetch: fetcher as unknown as typeof fetch, defaults });
  const sent = () => {
    const body = JSON.parse(fetcher.mock.calls.at(-1)![1]?.body as string);
    delete body.idempotencyKey;
    return body;
  };
  return { provider, fetcher, sent };
}

describe('platform router options', () => {
  it('forwards strategy, byok, only and ignore per create', async () => {
    const { provider, sent } = setup();
    await provider.instances!.create({ size: 'large', strategy: 'cheapest', byok: 'first', only: ['e2b', 'modal'], ignore: ['modal'] });
    expect(sent()).toEqual({ size: 'large', strategy: 'cheapest', byok: 'first', only: ['e2b', 'modal'], ignore: ['modal'] });
  });

  it('forwards ports at create', async () => {
    const { provider, sent } = setup();
    await provider.instances!.create({ ports: [3000, 8080] });
    expect(sent()).toEqual({ ports: [3000, 8080] });
  });

  it('pins one provider through only + byok', async () => {
    const { provider, sent } = setup();
    await provider.instances!.create({ only: ['e2b'], byok: 'only' });
    expect(sent()).toEqual({ only: ['e2b'], byok: 'only' });
  });

  it('sends the same options on plan()', async () => {
    const { provider, sent } = setup();
    await provider.instances!.plan!({ strategy: 'auto', ignore: ['modal'] });
    expect(sent()).toEqual({ strategy: 'auto', ignore: ['modal'], dryRun: true });
  });

  it('applies defaults and merges a call over them field by field', async () => {
    const { provider, sent } = setup({ strategy: 'cheapest', byok: 'off' });
    await provider.instances!.create({});
    expect(sent()).toEqual({ strategy: 'cheapest', byok: 'off' });
    await provider.instances!.create({ byok: 'first' });
    expect(sent()).toEqual({ strategy: 'cheapest', byok: 'first' });
  });

  it('lets a call providerOrder replace default router options, and the reverse', async () => {
    const routed = setup({ strategy: 'cheapest' });
    await routed.provider.instances!.create({ providerOrder: ['e2b'] });
    expect(routed.sent()).toEqual({ providerOrder: ['e2b'] });

    const ordered = setup({ providerOrder: ['e2b'] });
    await ordered.provider.instances!.create({ strategy: 'auto' });
    expect(ordered.sent()).toEqual({ strategy: 'auto' });
    await ordered.provider.instances!.create({});
    expect(ordered.sent()).toEqual({ providerOrder: ['e2b'] });
  });

  it('refuses providerOrder alongside router options before networking', async () => {
    const { provider, fetcher } = setup();
    await expect(provider.instances!.create({ providerOrder: ['e2b'], strategy: 'auto' })).rejects.toThrow("providerOrder skips the router");
    await expect(platform({ apiKey: 'k', defaults: { providerOrder: ['e2b'], byok: 'off' } }).instances!.create({}))
      .rejects.toThrow('defaults.providerOrder skips the router');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('accepts universal create options instead of rejecting them as resource keys', async () => {
    const { provider, sent } = setup();
    await provider.instances!.create({
      metadata: { team: 'a' },
      namespace: 'ns',
      directory: '/work',
      runtime: 'node',
      ephemeral: true,
    });
    // None of these have a platform field, so nothing is forwarded — but the
    // create must not fail with the size/resources error.
    expect(sent()).toEqual({});
  });

  it('maps cpu and nested resources.vcpus onto resources.cpus', async () => {
    const { provider, sent } = setup();
    await provider.instances!.create({ cpu: 2 });
    expect(sent()).toEqual({ resources: { cpus: 2 } });
    await provider.instances!.create({ resources: { vcpus: 4 } });
    expect(sent()).toEqual({ resources: { cpus: 4 } });
  });

  it('still rejects truly unknown create keys before networking', async () => {
    const { provider, fetcher } = setup();
    await expect(provider.instances!.create({ bogusOption: 1 } as never)).rejects.toThrow('supports size');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('validates values before networking', async () => {
    const { provider, fetcher } = setup();
    await expect(provider.instances!.create({ strategy: 'fastest' })).rejects.toThrow('strategy must be');
    await expect(provider.instances!.create({ byok: 'yes' })).rejects.toThrow('byok must be');
    await expect(provider.instances!.create({ only: [] })).rejects.toThrow('only must be a non-empty array');
    await expect(provider.instances!.create({ ignore: [' '] })).rejects.toThrow('ignore must be a non-empty array');
    await expect(provider.instances!.create({ only: ['e2b'], ignore: ['e2b'] })).rejects.toThrow('ignore removes every provider in only');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
