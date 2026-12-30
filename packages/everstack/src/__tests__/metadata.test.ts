// `everstackMetadata` (the package's ./metadata entry) must answer exactly as the full
// adapter does, and must not import a provider SDK: that is the point of
// the entry: callers that only price, size or route skip the SDK.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { everstack } from '../index';
import { everstackMetadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [{}, { apiKey: 'k', baseUrl: 'https://x.example' }];

function declarations(
  build: (config: never) => {
    sizes: { resolve(sizeClass: never, options?: never): unknown };
    regions?: { support(options?: never): unknown; catalog?(): unknown };
    sandbox?: { lifetime?: unknown; pause?: unknown; concurrentCommands?: unknown; ociImages?: unknown; docker?: unknown; commandLimit?: unknown };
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
    conflictSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { size: 'small' } as never))])),
    regions: read(() => built.regions?.support()),
    catalog: read(() => built.regions?.catalog?.()),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    concurrentCommands: read(() => built.sandbox?.concurrentCommands),
    ociImages: read(() => built.sandbox?.ociImages),
    docker: read(() => built.sandbox?.docker),
    commandLimit: read(() => built.sandbox?.commandLimit),
  };
}

describe('everstackMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(everstackMetadata as never, config)).toEqual(declarations(everstack as never, config));
  });

  it('declares its command limit', () => {
    expect(everstackMetadata().sandbox.commandLimit).toEqual({ maxMs: 3_540_000, defaultMs: 300_000 });
    expect(everstack({ apiKey: 'k', baseUrl: 'https://x.example' } as never).sandbox.commandLimit).toEqual({ maxMs: 3_540_000, defaultMs: 300_000 });
  });

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
