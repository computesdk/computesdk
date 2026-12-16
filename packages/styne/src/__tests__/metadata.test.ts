// `styneMetadata` (the package's ./metadata entry) must answer exactly as the full
// adapter does, and must not import a provider SDK or cycle back to ./index.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { styne } from '../index';
import { styneMetadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [
  {},
  { apiKey: 'k', apiUrl: 'https://api.styne.ai' },
  { apiKey: 'k', timeout: 600_000 },
];

function declarations(
  build: (config: never) => {
    name: string;
    sizes: { resolve(sizeClass: never, options?: never): unknown };
    regions?: { support(options?: never): unknown; catalog?(): unknown };
    sandbox?: { lifetime?: unknown; pause?: unknown; commandLimit?: unknown };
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
    restoreSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { snapshotId: 'snap' } as never))])),
    regions: read(() => built.regions?.support()),
    restoreRegions: read(() => built.regions?.support({ snapshotId: 'snap' } as never)),
    catalog: read(() => built.regions?.catalog?.()),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    commandLimit: read(() => built.sandbox?.commandLimit),
  };
}

describe('styneMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(styneMetadata as never, config)).toEqual(declarations(styne as never, config));
  });

  it('declares the lifetime unknown because plan limits depend on time already used', () => {
    expect(styne({ apiKey: 'k' } as never).sandbox.lifetime).toEqual({
      unknown: true,
      defaultMs: 300_000,
      extendable: true,
    });
  });

  it('declares its command limit', () => {
    expect(styneMetadata().sandbox.commandLimit).toEqual({ unknown: true });
    expect(styne({ apiKey: 'k' } as never).sandbox.commandLimit).toEqual({ unknown: true });
  });

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
