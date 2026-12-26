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

  /** A platform whose GET returns `current` and whose POSTs echo it back. */
  function lifecycle(current: Record<string, unknown>) {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url: String(url), body: init?.body ? JSON.parse(init.body as string) : undefined });
      return json({ sandbox: { ...detail, ...current } });
    });
    const provider = platform({ apiKey: 'csdk_test', fetch: fetcher as unknown as typeof fetch });
    return { provider, calls };
  }

  it('extends by adding to the current timeout, so paused time is not counted', async () => {
    // Created 5h ago, paused for 3h of that, timeout 4h: adding 1h makes it 5h of running time.
    const { provider, calls } = lifecycle({ timeoutMs: 4 * 3_600_000, pausedMs: 3 * 3_600_000 });
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(3_600_000);
    const posted = calls.filter(c => c.method === 'POST' && c.url.endsWith('/sb_route/extend'));
    expect(posted).toHaveLength(1);
    expect(posted[0].body).toEqual({ timeoutMs: 5 * 3_600_000 });
    expect(calls.at(-2)).toMatchObject({ method: 'GET' });
  });

  it('reports the deadline as creation + paused time + timeout, and none without a timeout', async () => {
    const created = Date.parse(detail.createdAt);
    const { provider } = lifecycle({ timeoutMs: 4 * 3_600_000, pausedMs: 3 * 3_600_000, pausedAt: null });
    const sandbox = await provider.sandbox.create();
    expect((await sandbox.getExpiresAt!())?.getTime()).toBe(created + 7 * 3_600_000);
    const none = lifecycle({ timeoutMs: null });
    expect(await (await none.provider.sandbox.create()).getExpiresAt!()).toBeNull();
  });

  it('leaves a sandbox without a timeout as it is', async () => {
    const { provider, calls } = lifecycle({ timeoutMs: null });
    const sandbox = await provider.sandbox.create();
    await sandbox.extendLifetime!(60_000);
    expect(calls.some(c => c.url.endsWith('/extend'))).toBe(false);
  });

  it('pauses and resumes through the platform', async () => {
    const { provider, calls } = lifecycle({ timeoutMs: 3_600_000 });
    const sandbox = await provider.sandbox.create();
    await sandbox.pause!();
    await sandbox.resume!();
    expect(calls.slice(-2).map(c => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /api/v1/sandboxes/sb_route/pause',
      'POST /api/v1/sandboxes/sb_route/resume',
    ]);
    expect(provider.sandbox.pause).toEqual({ memory: false, createOptions: { requirePause: 'files' } });
  });

  it('forwards requirePause and refuses an unknown mode', async () => {
    const { provider, sent } = setup();
    await provider.sandbox.create({ requirePause: 'memory' } as never);
    expect(sent()).toEqual({ requirePause: 'memory' });
    await expect(provider.sandbox.create({ requirePause: 'disk' } as never)).rejects.toThrow(/requirePause/);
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

  it('rejects provider-native resource selectors and bad nested resources locally', async () => {
    const native: Record<string, unknown>[] = [
      { vmTier: 'Large' },
      { cpuLimit: 2 },
      { deploymentPlan: 'nf-compute-100-1' },
      { launch_parameters: { resource_size_request: 'X_LARGE' } },
      { resources: { memory: 4096 } },
      { resources: { vcpus: '4' } },
    ];
    for (const options of native) {
      const { provider, fetcher } = setup();
      await expect(provider.instances!.create(options as never)).rejects.toThrow(/supports size|resources/);
      expect(fetcher).not.toHaveBeenCalled();
    }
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

describe('platform compose options', () => {
  it('forwards template, modules, connections, repos, prompt, and setupScript on create and plan', async () => {
    const { provider, sent } = setup();
    const compose = {
      template: 'pi',
      modules: ['pi', 'node'],
      connections: ['openrouter', { id: 'anthropic', model: 'claude-sonnet-4-6' }],
      repos: ['computesdk/computesdk'],
      prompt: 'Run tests and fix failures',
      setupScript: 'npm ci',
    };
    await provider.instances!.create(compose);
    expect(sent()).toEqual(compose);

    await provider.instances!.plan!(compose);
    expect(sent()).toEqual({ ...compose, dryRun: true });
  });
});
