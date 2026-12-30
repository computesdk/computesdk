// `daytonaMetadata` and `daytonaV0Metadata` (the package's ./metadata entry)
// must answer exactly as the full adapters do, and must not import the
// provider's SDK or cycle back to ./index or ./v0.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { daytona, daytonaV0 } from '../index';
import { daytonaMetadata, daytonaV0Metadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [{}, { apiKey: 'k', sizeImage: 'python:3.12' }];

function declarations(
  build: (config: never) => {
    name: string;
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
    name: built.name,
    sizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never))])),
    templateSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { templateId: 'tpl' } as never))])),
    restoreSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { snapshotId: 'snap' } as never))])),
    conflictSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { disk: 10 } as never))])),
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

describe('daytona metadata', () => {
  it.each(CONFIGS)('daytonaMetadata answers like daytona for %j', (config) => {
    expect(declarations(daytonaMetadata as never, config)).toEqual(declarations(daytona as never, config));
  });

  it.each(CONFIGS)('daytonaV0Metadata answers like daytonaV0 for %j', (config) => {
    expect(declarations(daytonaV0Metadata as never, config)).toEqual(declarations(daytonaV0 as never, config));
  });

  it('declares its command limit', () => {
    expect(daytonaMetadata().sandbox.commandLimit).toEqual({ unbounded: true });
    expect(daytona({} as never).sandbox.commandLimit).toEqual({ unbounded: true });
    expect(daytonaV0Metadata().sandbox.commandLimit).toEqual({ maxMs: 86_400_000, defaultMs: 10_000 });
    expect(daytonaV0({} as never).sandbox.commandLimit).toEqual({ maxMs: 86_400_000, defaultMs: 10_000 });
  });

  it('imports no provider SDK and does not cycle back to ./index or ./v0', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
