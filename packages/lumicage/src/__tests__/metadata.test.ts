import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lumicage } from '../index';
import { lumicageMetadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [
  {},
  { apiKey: 'e2b_k' },
  { lifetimePlan: 'base' },
  { lifetimePlan: 'pro' },
  { sizeTemplates: { md: 'custom-md', '2xl': 'custom-2xl' } },
];

function declarations(
  build: (config: never) => {
    sizes: { resolve(sizeClass: never, options?: never): unknown };
    regions?: { support(options?: never): unknown; catalog?(): unknown };
    sandbox?: { lifetime?: unknown; pause?: unknown; concurrentCommands?: unknown; ociImages?: unknown; docker?: unknown; commandLimit?: unknown };
    snapshot?: { capabilities?: unknown };
  },
  config: Record<string, unknown>,
) {
  const read = (f: () => unknown) => {
    try {
      return JSON.parse(JSON.stringify(f() ?? null)) as unknown;
    } catch (error) {
      return { throws: (error as Error).message };
    }
  };
  const built = build(config as never);
  return {
    sizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never))])),
    restoreSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { snapshotId: 'snap' } as never))])),
    regions: read(() => built.regions?.support()),
    restoreRegions: read(() => built.regions?.support({ snapshotId: 'snap' } as never)),
    catalog: read(() => built.regions?.catalog?.()),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    concurrentCommands: read(() => built.sandbox?.concurrentCommands),
    ociImages: read(() => built.sandbox?.ociImages),
    docker: read(() => built.sandbox?.docker),
    commandLimit: read(() => built.sandbox?.commandLimit),
    snapshot: read(() => built.snapshot?.capabilities),
  };
}

describe('lumicageMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(lumicageMetadata as never, config)).toEqual(declarations(lumicage as never, config));
  });

  it('declares its one fixed region, Singapore', () => {
    expect(lumicageMetadata().regions.support()).toMatchObject({ placement: 'fixed', regions: { 'ap-southeast': ['singapore'] } });
  });

  it('declares memory + rootfs snapshots that keep the source', () => {
    expect(lumicageMetadata().snapshot.capabilities).toEqual({ scope: 'rootfs', memory: true, destroysSource: false });
  });

  it('declares its command limit', () => {
    expect(lumicageMetadata().sandbox.commandLimit).toEqual({ unknown: true });
    expect(lumicage({ apiKey: 'e2b_k' }).sandbox.commandLimit).toEqual({ unknown: true });
  });

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
