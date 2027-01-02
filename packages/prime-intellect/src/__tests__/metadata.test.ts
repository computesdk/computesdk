// `primeIntellectMetadata` (the package's ./metadata entry) must answer like the full
// adapter and import nothing but `@computesdk/provider` / `computesdk`: routers
// (the ComputeSDK platform among them) read declarations there without the transport.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { primeIntellect } from '../index';
import { PRIME_INTELLECT_COMMAND_DEFAULT_MS, PRIME_INTELLECT_DEFAULT_LIFETIME_MS, primeIntellectMetadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const GPU_REQUESTS = [
  { model: 'h100' }, { model: 'h100', spot: true }, { size: 'gpu-80', count: 8 }, { size: 'gpu-96', spot: true },
  { size: 'gpu-24' }, { model: ['h200', 'a100-80'], count: 4, spot: true }, { size: 'gpu-192', vendor: 'amd' },
] as const;
const CONFIGS: Record<string, unknown>[] = [
  {}, { apiKey: 'k' }, { apiKey: 'k', gpuLimit: 2 }, { apiKey: 'k', gpuLimit: 0 }, { apiKey: 'k', timeout: 1_800_000 },
  { apiKey: 'k', diskSizeGb: 100 }, { apiKey: 'k', commandTimeoutMs: 60_000 },
];

function declarations(build: (config: never) => any, config: Record<string, unknown>) {
  const read = (f: () => unknown) => {
    try {
      return JSON.parse(JSON.stringify(f() ?? null)) as unknown;
    } catch (error) {
      return { throws: (error as Error).message };
    }
  };
  const built = build(config as never);
  return {
    name: built.name,
    sizes: Object.fromEntries(SIZE_CLASSES.map(s => [s, read(() => built.sizes.resolve(s))])),
    conflictSizes: read(() => built.sizes.resolve('md', { cpu_cores: 2 })),
    gpus: read(() => built.gpus.list()),
    gpuResolutions: GPU_REQUESTS.map(r => read(() => built.gpus.resolve(r))),
    gpuWithSize: read(() => built.gpus.resolve({ model: 'h100' }, { sizeClass: '3xl' })),
    regions: read(() => built.regions.support()),
    lifetime: read(() => built.sandbox.lifetime),
    pause: read(() => built.sandbox.pause),
    commandLimit: read(() => built.sandbox.commandLimit),
    ociImages: read(() => built.sandbox.ociImages),
  };
}

describe('primeIntellectMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(primeIntellectMetadata as never, config)).toEqual(declarations(primeIntellect as never, config));
  });

  it('sends every standard size as exact cpu_cores / memory_gb with the 32 GB default disk', () => {
    const meta = primeIntellectMetadata();
    expect(meta.sizes.resolve('xs')).toMatchObject({ status: 'supported', nativeOptions: { cpu_cores: 1, memory_gb: 1 }, resolved: { vcpus: 1, memoryMiB: 1024, diskMiB: 32 * 1024 } });
    expect(meta.sizes.resolve('3xl')).toMatchObject({ status: 'supported', nativeOptions: { cpu_cores: 32, memory_gb: 64 } });
    expect(meta.sizes.resolve('md', { disk_size_gb: 100 } as never)).toMatchObject({ resolved: { diskMiB: 100 * 1024 } });
    expect(() => meta.sizes.resolve('md', { memory_gb: 8 } as never)).toThrow(/combine sizeClass/);
  });

  it('declares provider placement (no region field on create)', () => {
    expect(primeIntellectMetadata().regions.support()).toMatchObject({ placement: 'provider-placed' });
  });

  it('declares an unbounded, extendable lifetime with a 60 minute default', () => {
    expect(primeIntellectMetadata().sandbox.lifetime).toEqual({ unbounded: true, defaultMs: PRIME_INTELLECT_DEFAULT_LIFETIME_MS, extendable: true });
    expect(primeIntellectMetadata({ timeout: 7_200_000 }).sandbox.lifetime).toMatchObject({ defaultMs: 7_200_000 });
    expect(() => primeIntellectMetadata({ timeout: 0 })).toThrow(/positive/);
  });

  it('declares memory-preserving pause, an unknown command maximum, and OCI images', () => {
    const meta = primeIntellectMetadata();
    expect(meta.sandbox.pause).toEqual({ memory: true });
    expect(meta.sandbox.commandLimit).toEqual({ unknown: true, defaultMs: PRIME_INTELLECT_COMMAND_DEFAULT_MS });
    expect(meta.sandbox.ociImages).toBe(true);
  });

  it('imports no transport and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [
      ...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm),
    ].map(m => m[1]);
    expect(specifiers.filter(s => !['@computesdk/provider', 'computesdk'].includes(s!))).toEqual([]);
  });
});
