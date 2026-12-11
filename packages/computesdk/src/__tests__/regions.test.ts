import { afterEach, describe, expect, it, vi } from 'vitest';
import { compute, type DirectProvider } from '../compute';
import { defineProvider } from '../provider/factory';
import { createRegionManager, type RegionResolver } from '../provider/regions';
import { REGION_CLASSES, REGION_UMBRELLAS, US_REGION_CLASSES, RegionError, isRegionManager, regionIdsFor, type RegionClass, type RegionManager } from '../regions';
import { platform } from '../router/provider';

const selectable: RegionResolver<unknown> = {
  support: () => ({ placement: 'selectable', regions: { 'us-east': ['iad1', 'cle1'], 'us-west': ['sfo1'] } }),
  nativeOptions: region => ({ region }),
};

function adapter(regions?: RegionResolver<Record<string, unknown>>) {
  const create = vi.fn(async (_config: unknown, options?: Record<string, unknown>) => ({ instance: { options }, instanceId: 'sb_1' }));
  const factory = defineProvider<any, Record<string, unknown>>({
    name: 'regional',
    ...(regions ? { regions } : {}),
    methods: {
      instances: {
        create: create as any,
        getById: vi.fn(async () => null),
        list: vi.fn(async () => []),
        destroy: vi.fn(async () => {}),
        runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 })),
        getInfo: vi.fn(async () => ({ id: 'sb_1', provider: 'regional', status: 'running', createdAt: new Date(), timeout: 0 })),
        getUrl: vi.fn(async () => ''),
      },
    },
  } as any);
  return { provider: factory({}), create };
}

describe('standard regions', () => {
  it('defines global standard areas with US areas first and continent umbrellas', () => {
    expect(US_REGION_CLASSES).toEqual(['us', 'us-east', 'us-central', 'us-south', 'us-west']);
    expect(REGION_CLASSES.slice(0, 5)).toEqual(US_REGION_CLASSES);
    expect(REGION_CLASSES).toEqual(expect.arrayContaining(['ca', 'ca-central', 'eu', 'eu-west', 'eu-central', 'eu-north', 'ap', 'ap-southeast', 'ap-northeast', 'sa', 'me', 'af']));
    expect(Object.isFrozen(REGION_CLASSES)).toBe(true);
    expect(Object.isFrozen(US_REGION_CLASSES)).toBe(true);
    expect(Object.isFrozen(REGION_UMBRELLAS)).toBe(true);
  });

  it('restricts broad umbrellas strictly to their own sub-areas', () => {
    const multiRegion = {
      placement: 'selectable' as const,
      regions: { 'us-west': ['sfo1'], 'us-east': ['iad1'], 'ca-central': ['yul1'], 'eu-west': ['lhr1'], 'eu-central': ['fra1'], 'ap-southeast': ['sin1'] },
    };
    expect(regionIdsFor(multiRegion, 'us')).toEqual(['sfo1', 'iad1']);
    expect(regionIdsFor(multiRegion, 'ca')).toEqual(['yul1']);
    expect(regionIdsFor(multiRegion, 'eu')).toEqual(['lhr1', 'fra1']);
    expect(regionIdsFor(multiRegion, 'ap')).toEqual(['sin1']);
    expect(regionIdsFor(multiRegion, 'sa')).toEqual([]);
    expect(regionIdsFor(multiRegion, 'us-east')).toEqual(['iad1']);
    expect(regionIdsFor(multiRegion, 'us-central')).toEqual([]);

    const euOnly = createRegionManager({}, { support: () => ({ placement: 'fixed', regions: { 'eu-west': ['fr'] } }) });
    expect(euOnly.resolve('eu')).toMatchObject({ status: 'supported', region: 'fr' });
    expect(euOnly.resolve('eu-west')).toMatchObject({ status: 'supported', region: 'fr' });
    expect(euOnly.resolve('eu-central')).toMatchObject({ status: 'unsupported' });
    expect(euOnly.resolve('us')).toMatchObject({ status: 'unsupported' });
  });

  it('exposes catalog() defaulting to support() and allowing per-account providers to list all offered regions', () => {
    const selectableMgr = createRegionManager({}, selectable);
    expect(selectableMgr.catalog?.()).toEqual(selectableMgr.support());

    const perAccountMgr = createRegionManager({ region: 'aws-us-east-1' }, {
      support: (cfg: { region?: string }) => cfg.region === 'aws-us-east-1'
        ? { placement: 'per-account', regions: { 'us-east': ['aws-us-east-1'] } }
        : { placement: 'per-account', regions: {} },
      catalog: () => ({
        placement: 'per-account',
        regions: { 'us-east': ['aws-us-east-1'], 'us-west': ['aws-us-west-2'], 'us-central': ['gcp-us-central1'] },
      }),
    });
    expect(perAccountMgr.support().regions).toEqual({ 'us-east': ['aws-us-east-1'] });
    expect(perAccountMgr.catalog?.().regions).toEqual({
      'us-east': ['aws-us-east-1'],
      'us-west': ['aws-us-west-2'],
      'us-central': ['gcp-us-central1'],
    });
    expect(perAccountMgr.resolve('us-west')).toMatchObject({ status: 'unsupported' });

    const legacyMgr: RegionManager = {
      contract: 'computesdk.regions.v1',
      support: () => ({ placement: 'fixed', regions: { 'us-east': ['iad1'] } }),
      resolve: () => ({ status: 'unsupported', requested: 'us-west', placement: 'fixed', reason: 'fixed', provenance: 'adapter-declared' }),
    };
    expect(isRegionManager(legacyMgr)).toBe(true);
    expect((legacyMgr.catalog?.() ?? legacyMgr.support()).regions).toEqual({ 'us-east': ['iad1'] });
  });

  it('maps an area to the first declared id, and us to any declared id', () => {
    const manager = createRegionManager({}, selectable);
    expect(manager.resolve('us-east')).toMatchObject({ status: 'supported', region: 'iad1', nativeOptions: { region: 'iad1' } });
    expect(manager.resolve('us')).toMatchObject({ status: 'supported', region: 'iad1' });
    expect(manager.resolve('us-central')).toMatchObject({ status: 'unsupported' });
  });

  it('never matches an area request with a broad us-only declaration', () => {
    const manager = createRegionManager({}, { support: () => ({ placement: 'selectable', regions: { us: ['us'] } }), nativeOptions: r => ({ target: r }) });
    expect(manager.resolve('us')).toMatchObject({ status: 'supported', nativeOptions: { target: 'us' } });
    expect(manager.resolve('us-west')).toMatchObject({ status: 'unsupported' });
  });

  it('sends nothing for per-account and fixed placements, and rejects a mismatched area', () => {
    const manager = createRegionManager({}, { support: () => ({ placement: 'per-account', regions: { 'us-west': ['us-west-1'] } }) });
    expect(manager.resolve('us-west')).toMatchObject({ status: 'supported', placement: 'per-account', region: 'us-west-1', nativeOptions: {} });
    expect(manager.resolve('us-east')).toMatchObject({ status: 'unsupported' });
  });

  it('treats undeclared and provider-placed adapters as unknown', () => {
    expect(createRegionManager({}).resolve('us')).toMatchObject({ status: 'unknown', placement: 'unknown' });
    expect(createRegionManager({}, { support: () => ({ placement: 'provider-placed', regions: {} }) }).resolve('us')).toMatchObject({ status: 'unknown' });
  });

  it('applies the native region on create, strips regionClass and records the placement', async () => {
    const { provider, create } = adapter(selectable as RegionResolver<Record<string, unknown>>);
    const instance = await provider.instances.create({ regionClass: 'us-west' });
    expect(create.mock.calls[0][1]).toEqual({ region: 'sfo1' });
    expect(instance.regionPlacement).toEqual({
      requested: ['us-west'], mode: 'prefer', matched: 'us-west', placement: 'selectable', region: 'sfo1', provenance: 'adapter-declared',
    });
  });

  it('takes the first listed area the provider can serve', async () => {
    const { provider, create } = adapter(selectable as RegionResolver<Record<string, unknown>>);
    const instance = await provider.instances.create({ regionClass: ['us-south', 'us-west', 'us-east'] });
    expect(create.mock.calls[0][1]).toEqual({ region: 'sfo1' });
    expect(instance.regionPlacement).toMatchObject({ requested: ['us-south', 'us-west', 'us-east'], matched: 'us-west' });
  });

  it.each([
    ['unsupported area', selectable, 'selectable'],
    ['undeclared adapter', undefined, 'unknown'],
  ] as const)('creates at the provider default when a preference cannot be met (%s)', async (_label, regions, placement) => {
    const { provider, create } = adapter(regions as RegionResolver<Record<string, unknown>> | undefined);
    const instance = await provider.instances.create({ regionClass: 'us-south', name: 'n' });
    expect(create.mock.calls[0][1]).toEqual({ name: 'n' });
    expect(instance.regionPlacement).toMatchObject({ requested: ['us-south'], mode: 'prefer', matched: null, placement, region: null });
  });

  it('leaves create untouched without regionClass', async () => {
    const { provider, create } = adapter(selectable as RegionResolver<Record<string, unknown>>);
    const instance = await provider.instances.create({ name: 'n' });
    expect(create.mock.calls[0][1]).toEqual({ name: 'n' });
    expect(instance.regionPlacement).toBeUndefined();
  });

  it.each([
    ['unknown', undefined, { regionClass: 'us-west', regionMode: 'only' }],
    ['unsupported', selectable, { regionClass: ['us-south', 'us-central'], regionMode: 'only' }],
    ['conflict', selectable, { regionClass: 'us-west', region: 'iad1' }],
    ['invalid', selectable, { regionClass: 'us-west-1' }],
    ['invalid', selectable, { regionClass: [] }],
    ['invalid', selectable, { regionClass: 'us-west', regionMode: 'strict' }],
    ['invalid', selectable, { regionMode: 'only' }],
  ] as const)('fails %s before create', async (code, regions, options) => {
    const { provider, create } = adapter(regions as RegionResolver<Record<string, unknown>> | undefined);
    await expect(provider.instances.create(options as never)).rejects.toMatchObject({ name: 'RegionError', code, fallback: false });
    expect(create).not.toHaveBeenCalled();
  });

  it('lets the declaration depend on create options that bypass region selection', async () => {
    const attach: RegionResolver<Record<string, unknown>> = {
      support: (_config, options) => options?.sandboxId !== undefined
        ? { placement: 'unknown', regions: {}, reason: 'attached' }
        : { placement: 'selectable', regions: { 'us-west': ['sfo1'] } },
      nativeOptions: region => ({ region }),
    };
    const { provider, create } = adapter(attach);
    await expect(provider.instances.create({ regionClass: 'us-west', regionMode: 'only', sandboxId: 'sb_0' })).rejects.toMatchObject({ code: 'unknown' });
    expect(create).not.toHaveBeenCalled();
    const instance = await provider.instances.create({ regionClass: 'us-west', sandboxId: 'sb_0' });
    expect(create.mock.calls[0][1]).toEqual({ sandboxId: 'sb_0' });
    expect(instance.regionPlacement).toMatchObject({ matched: null, placement: 'unknown' });
  });

  it('allows a native selector that matches the resolved id', async () => {
    const { provider, create } = adapter(selectable as RegionResolver<Record<string, unknown>>);
    await provider.instances.create({ regionClass: 'us-east', region: 'iad1' });
    expect(create.mock.calls[0][1]).toEqual({ region: 'iad1' });
  });

  it('passes a preference to a provider with no region contract without the SDK-only fields', async () => {
    const legacy: DirectProvider = { name: 'legacy', sandbox: { create: vi.fn(async () => ({ sandboxId: 'sb_1' }) as never), getById: vi.fn(), destroy: vi.fn() } };
    const client = compute({ provider: legacy });
    await client.instances.create({ regionClass: 'us-east', name: 'n' });
    expect(legacy.sandbox!.create).toHaveBeenCalledWith({ name: 'n' });
  });

  it('pins the selected provider and does not fall back in compute with regionMode only', async () => {
    const legacy: DirectProvider = { name: 'legacy', sandbox: { create: vi.fn(), getById: vi.fn(), destroy: vi.fn() } };
    const next: DirectProvider = { name: 'next', sandbox: { create: vi.fn(), getById: vi.fn(), destroy: vi.fn() } };
    const client = compute({ providers: [legacy, next], fallbackOnError: true });
    await expect(client.instances.create({ regionClass: 'us-east', regionMode: 'only' })).rejects.toBeInstanceOf(RegionError);
    expect(legacy.sandbox!.create).not.toHaveBeenCalled();
    expect(next.sandbox!.create).not.toHaveBeenCalled();
  });
});

describe('hosted platform regionClass', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function stubFetch() {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ sandbox: {
      id: 'sb_1', status: 'running', provider: 'vercel', region: null, label: null, size: 'small', createdAt: '2026-11-27T00:00:00Z', cost: {}, attach: null,
    } }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }

  it('forwards regionClass as an ordered list, without regionMode unless set', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test' }).instances.create({ regionClass: 'us-west', size: 'small' } as never);
    const body = JSON.parse(fetcher.mock.calls[0][1]?.body as string);
    expect(body).toMatchObject({ regionClass: ['us-west'], size: 'small' });
    expect(body).not.toHaveProperty('regionMode');
  });

  it('forwards regionMode only', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test' }).instances.create({ regionClass: ['us-west', 'us-east'], regionMode: 'only' } as never);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).toMatchObject({ regionClass: ['us-west', 'us-east'], regionMode: 'only' });
  });

  it('omits regionClass when not requested', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test' }).instances.create({ size: 'small' } as never);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).not.toHaveProperty('regionClass');
  });

  it('rejects a non-standard regionClass before calling the platform', async () => {
    const fetcher = stubFetch();
    await expect(platform({ apiKey: 'csdk_test' }).instances.create({ regionClass: 'sfo1' as RegionClass } as never)).rejects.toMatchObject({ code: 'invalid' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
