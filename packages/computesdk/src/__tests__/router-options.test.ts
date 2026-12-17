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

  it('forwards a 72-hour minimum for create and plan', async () => {
    const { provider, sent } = setup();
    const minLifetimeMs = 72 * 3_600_000;
    await provider.sandbox.create({ minLifetimeMs });
    expect(sent()).toEqual({ minLifetimeMs });
    await provider.sandbox.plan!({ minLifetimeMs, timeout: minLifetimeMs });
    expect(sent()).toEqual({ minLifetimeMs, timeoutMs: minLifetimeMs, dryRun: true });
  });

  it('converts an extension from now to the router total from creation', async () => {
    const { provider, fetcher, sent } = setup();
    const sandbox = await provider.sandbox.create();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(detail.createdAt) + 1_500);
    try {
      await sandbox.extendLifetime!(60_000);
      expect(String(fetcher.mock.calls.at(-1)![0])).toContain('/api/v1/sandboxes/sb_route/extend');
      expect(sent()).toEqual({ timeoutMs: 62_000 });
    } finally {
      clock.mockRestore();
    }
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

describe('platform egress flag', () => {
  const egress = { injectorUrl: 'https://injector.example', injectorToken: 'secret-token', credentialedHosts: ['api.example.com'] };

  function reconnect(detailEgress: boolean | null | undefined) {
    const urls: string[] = [];
    const fetcher = vi.fn(async (url: string) => {
      urls.push(String(url));
      if (String(url).includes('/files')) return json({ error: 'path does not exist' }, 404);
      return json({ sandbox: { ...detail, ...(detailEgress === undefined ? {} : { egress: detailEgress }) } });
    });
    const provider = platform({ apiKey: 'csdk_test', fetch: fetcher as unknown as typeof fetch });
    return { provider, fileReads: () => urls.filter((url) => url.includes('/files')).length };
  }

  it('sends egress: true on create, never the injector settings', async () => {
    const { provider, sent } = setup();
    await provider.instances!.plan!({ egress });
    expect(sent()).toEqual({ egress: true, dryRun: true });
  });

  it('skips the router probe on getById when the platform recorded no egress', async () => {
    const { provider, fileReads } = reconnect(false);
    const instance = await provider.instances!.getById('sb_route');
    expect(instance?.egress).toBeUndefined();
    expect(fileReads()).toBe(0);
  });

  it('still probes when egress was requested or is unknown', async () => {
    for (const value of [true, null, undefined]) {
      const { provider, fileReads } = reconnect(value);
      await provider.instances!.getById('sb_route');
      expect(fileReads()).toBe(1);
    }
  });
});
