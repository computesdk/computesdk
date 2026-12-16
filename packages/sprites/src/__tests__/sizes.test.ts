import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_SIZE_PROFILES, InstanceSizeError, type InstanceSizeClass } from 'computesdk';
import { sprites } from '../index';

// S2 sizes per create with config.max_cpus (1-16) and config.max_ram_gb (<=32).
// Ways the mapping could fail:
// - wrong shape: some class resolves 'supported' and claims a size Sprites can't pick;
// - silent default boot: create({ sizeClass }) reaches POST /v1/sprites and
//   boots the fixed shape labelled as the requested size;
// - dropped/leaked field: sizeClass (or a size patch) is spread into the
//   create body, which the API ignores;
// - conflict accepted: generic native CPU/RAM fields next to sizeClass are
//   accepted instead of rejected with 'conflict';
// - wrong status: 'unknown' instead of 'unsupported', or no reason given;
// - regression: a create without sizeClass stops working.
const CLASSES = Object.keys(INSTANCE_SIZE_PROFILES) as InstanceSizeClass[];

describe('sprites standard sizes', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ id: 'sprite-1', name: 'sprite-1', status: 'cold' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('declares the sizing contract and lists every standard class', () => {
    const provider = sprites({ apiKey: 'test' });
    expect(provider.sizes.contract).toBe('computesdk.instance-sizes.v1');
    expect(provider.sizes.list().map(r => r.requested.sizeClass)).toEqual(CLASSES);
  });

  const SUPPORTED = CLASSES.filter(c => INSTANCE_SIZE_PROFILES[c].vcpus <= 16 && INSTANCE_SIZE_PROFILES[c].memoryMiB <= 32768);
  const UNSUPPORTED = CLASSES.filter(c => !SUPPORTED.includes(c));

  it('supports xs-2xl and refuses larger classes', () => {
    expect(SUPPORTED).toEqual(['xs', 'sm', 'md', 'lg', 'xl', '2xl']);
    expect(UNSUPPORTED).toEqual(['3xl']);
  });

  it.each(SUPPORTED)('resolves %s to S2 config.max_cpus / max_ram_gb', sizeClass => {
    const { vcpus, memoryMiB } = INSTANCE_SIZE_PROFILES[sizeClass];
    const resolution = sprites({ apiKey: 'test' }).sizes.resolve(sizeClass);
    expect(resolution.status).toBe('supported');
    expect((resolution as { nativeOptions: unknown }).nativeOptions).toEqual({ config: { max_cpus: vcpus, max_ram_gb: memoryMiB / 1024 } });
  });

  it.each(SUPPORTED)('sends create({ sizeClass: %s }) as config in the POST body', async sizeClass => {
    const { vcpus, memoryMiB } = INSTANCE_SIZE_PROFILES[sizeClass];
    await sprites({ apiKey: 'test' }).sandbox.create({ name: 'sized', sizeClass });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.config).toMatchObject({ max_cpus: vcpus, max_ram_gb: memoryMiB / 1024 });
    expect(body).not.toHaveProperty('sizeClass');
  });

  it.each(UNSUPPORTED)('refuses create({ sizeClass: %s }) without calling the API', async sizeClass => {
    const error = await sprites({ apiKey: 'test' }).sandbox.create({ sizeClass }).catch((e: any) => e);
    expect(error).toBeInstanceOf(InstanceSizeError);
    expect(error.code).toBe('unsupported');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{ cpu: 8 }, { memory: 16384 }, { vcpus: 8, memoryMiB: 16384 }])(
    'rejects sizeClass combined with native resources %j as a conflict', async native => {
      const error = await sprites({ apiKey: 'test' }).sandbox.create({ sizeClass: 'xl', ...native }).catch(e => e);
      expect(error).toBeInstanceOf(InstanceSizeError);
      expect(error.code).toBe('conflict');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('still creates without sizeClass and sends no sizing fields (only the idle defaults)', async () => {
    const sandbox = await sprites({ apiKey: 'test' }).sandbox.create({ name: 'plain' });
    expect(sandbox.sizing).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.sprites.dev/v1/sprites');
    const body = JSON.parse(init.body);
    expect(body).toEqual({ name: 'plain', url_settings: { auth: 'public' }, config: { auto_idle: 'suspend', idle_timeout_ms: 300000 } });
  });

  it('maps timeout to idle_timeout_ms and lets caller config win', async () => {
    await sprites({ apiKey: 'test' }).sandbox.create({ name: 't', timeout: 90_000 } as any);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).config).toEqual({ auto_idle: 'suspend', idle_timeout_ms: 90000 });
    fetchMock.mockClear();
    await sprites({ apiKey: 'test' }).sandbox.create({ name: 'u', config: { auto_idle: false } } as any);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).config).toEqual({ auto_idle: false, idle_timeout_ms: 300000 });
  });

  it('treats sizeClass: undefined as no request', async () => {
    await sprites({ apiKey: 'test' }).sandbox.create({ name: 'plain', sizeClass: undefined });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty('sizeClass');
  });
});

describe('sprites lifetime', () => {
  it('declares its lifetime unknown: no documented limit, but no run-until-deleted statement', () => {
    expect(sprites({ apiKey: 'test' }).sandbox.lifetime).toEqual({ unknown: true, extendable: false });
  });
});
