import { describe, expect, it, vi } from 'vitest';
import { defineProvider } from '../provider/factory';
import { platform } from '../router/provider';
import { canonicalInstanceSizeClass, getInstanceSizeProfile, INSTANCE_SIZE_NAMES, INSTANCE_SIZE_PROFILES } from '../sizes';

// Size spellings: a size class (`lg`) and its platform name (`large`) are the
// same size, so either spelling works wherever a size does. Ways it can fail:
// - `sizeClass: 'large'` is refused as an invalid size, though the platform takes `large`
// - an adapter's size resolver sees the long spelling in `options.sizeClass`
//   and can't read it
// - `platform()` refuses `size: 'lg'`, or `size: 'xsmall'` (its list lacked
//   xsmall), or sends `lg` to the API as given
// - `platform()` refuses `sizeClass`, so code written for a direct provider
//   breaks on it; or it takes `sizeClass` beside `size`
// - a near miss (`larg`, `S`) is read as a size
// - a refusal names only one spelling

const PAIRS = Object.entries(INSTANCE_SIZE_NAMES);

function adapter() {
  const create = vi.fn(async (_config: unknown, options?: Record<string, unknown>) => ({ instance: { options }, instanceId: 'sb_1' }));
  const resolver = vi.fn((_config: unknown, profile: { vcpus: number; memoryMiB: number }, _options?: Record<string, unknown>) => (
    { status: 'supported', nativeOptions: { vcpus: profile.vcpus }, resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB } }
  ));
  const factory = defineProvider<any, Record<string, unknown>>({
    name: 'size-test',
    sizes: resolver,
    methods: {
      instances: {
        create: create as any,
        getById: vi.fn(async () => null),
        list: vi.fn(async () => []),
        destroy: vi.fn(async () => {}),
        runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 })),
        getInfo: vi.fn(async () => ({ id: 'sb_1', provider: 'size-test', status: 'running', createdAt: new Date(), timeout: 0 })),
        getUrl: vi.fn(async () => ''),
      },
    },
  } as any);
  return { provider: factory({}), create, resolver };
}

function hosted() {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({
    sandbox: { id: 'sb_1', status: 'running', provider: 'modal', region: null, label: null, size: 'large', createdAt: '2026-12-30T00:00:00Z', cost: {}, attach: null },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const provider = platform({ apiKey: 'csdk_test', fetch: fetcher as unknown as typeof fetch });
  const sent = () => JSON.parse((fetcher.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body as string);
  return { provider, fetcher, sent };
}

describe('size spellings', () => {
  it.each(PAIRS)('reads %s and %s as the same size class', (sizeClass, name) => {
    expect(canonicalInstanceSizeClass(sizeClass)).toBe(sizeClass);
    expect(canonicalInstanceSizeClass(name)).toBe(sizeClass);
    expect(canonicalInstanceSizeClass(` ${name.toUpperCase()} `)).toBe(sizeClass);
    expect(getInstanceSizeProfile(name)).toBe(INSTANCE_SIZE_PROFILES[sizeClass as keyof typeof INSTANCE_SIZE_PROFILES]);
  });

  it('reads nothing else as a size, and names both spellings when it refuses', () => {
    for (const value of ['larg', 'S', 'xxl', '', 4, null, undefined]) expect(canonicalInstanceSizeClass(value)).toBeUndefined();
    expect(() => getInstanceSizeProfile('huge')).toThrow(/lg \(large\)/);
  });
});

describe('a direct provider', () => {
  it('takes the long spelling, and its resolver only ever sees the size class', async () => {
    const { provider, create, resolver } = adapter();
    await provider.instances!.create({ sizeClass: 'large' } as never);
    expect(resolver).toHaveBeenCalledTimes(1);
    const [, profile, options] = resolver.mock.calls[0]!;
    expect(profile).toMatchObject({ sizeClass: 'lg', vcpus: 4, memoryMiB: 8192 });
    expect(options?.sizeClass).toBe('lg');
    expect(create.mock.calls[0]![1]).toMatchObject({ vcpus: 4 });
    expect(create.mock.calls[0]![1]).not.toHaveProperty('sizeClass');
    expect(provider.sizes.resolve('xlarge' as never)).toMatchObject({ status: 'supported', requested: { sizeClass: 'xl' } });
  });
});

describe('the hosted platform', () => {
  it.each([['lg', 'large'], ['large', 'large'], ['XL', 'xlarge'], ['xs', 'xsmall'], ['xsmall', 'xsmall']])(
    'sends size %s as %s', async (given, name) => {
      const { provider, sent } = hosted();
      await provider.instances!.create({ size: given } as never);
      expect(sent().size).toBe(name);
    },
  );

  it('takes sizeClass too, sent as the size', async () => {
    const { provider, sent } = hosted();
    await provider.instances!.create({ sizeClass: 'xl' });
    expect(sent().size).toBe('xlarge');
    await provider.instances!.create({ sizeClass: '2xlarge' } as never);
    expect(sent().size).toBe('2xlarge');
    expect(sent()).not.toHaveProperty('sizeClass');
  });

  it('refuses an unknown size, naming both spellings, and sizeClass beside size', async () => {
    const { provider, fetcher } = hosted();
    await expect(provider.instances!.create({ size: 'huge' } as never)).rejects.toThrow(/large \(lg\)/);
    await expect(provider.instances!.create({ sizeClass: 'lg', size: 'large' } as never)).rejects.toThrow(/sizeClass/);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
