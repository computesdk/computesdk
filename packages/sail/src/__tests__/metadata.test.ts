// `sailMetadata` (the package's ./metadata entry) must answer exactly as the full
// adapter does, and must not import the provider's SDK — that is the point of
// the entry: callers that only price, size or route skip the SDK.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sail } from '../index';
import { sailMetadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [{}, { apiKey: "k", region: "us-east" }];

function declarations(build: (config: never) => { sizes: { resolve(sizeClass: never, options?: never): unknown }; regions?: { support(options?: never): unknown; catalog?(): unknown }; sandbox?: { lifetime?: unknown; pause?: unknown; concurrentCommands?: unknown; ociImages?: unknown; docker?: unknown; commandLimit?: unknown }; snapshot?: { capabilities?: unknown } }, config: Record<string, unknown>) {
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
    commandLimit: read(() => built.sandbox?.commandLimit),
    pause: read(() => built.sandbox?.pause),
    concurrentCommands: read(() => built.sandbox?.concurrentCommands),
    ociImages: read(() => built.sandbox?.ociImages),
    docker: read(() => built.sandbox?.docker),
    snapshot: read(() => built.snapshot?.capabilities),
  };
}

describe('sailMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(sailMetadata as never, config)).toEqual(declarations(sail as never, config));
  });

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [...source.matchAll(/^import\s+[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });

  it('declares its command limit', () => {
    const expected = { unknown: true };
    expect(sailMetadata().sandbox.commandLimit).toEqual(expected);
    expect(sail({} as never).sandbox.commandLimit).toEqual(expected);
  });
});
