import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { medo } from '../index';
import { medoMetadata, medoSnapshotCapabilities } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [
  {},
  { apiKey: 'medo_k' },
  { diskMiB: 20480 },
  { region: 'us-west-2' },
  { region: 'eu-west-1' },
  { region: 'custom-dc-1' },
  { apiUrl: 'https://custom.sandbox.example' },
  { domain: 'custom.sandbox.example' },
  { apiUrl: 'https://eu.sandbox.example', region: 'eu-west-1' },
  { timeout: 600_000, maxLifetimeMs: 3_600_000 },
];

function declarations(
  build: (config: never) => {
    sizes: { resolve(sizeClass: never, options?: never): unknown };
    regions?: { support(options?: never): unknown; catalog?(): unknown };
    sandbox?: {
      lifetime?: unknown;
      pause?: unknown;
      concurrentCommands?: unknown;
      ociImages?: unknown;
      docker?: unknown;
      commandLimit?: unknown;
    };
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
    sizes: Object.fromEntries(
      SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never))]),
    ),
    restoreSizes: Object.fromEntries(
      SIZE_CLASSES.map((sizeClass) => [
        sizeClass,
        read(() => built.sizes.resolve(sizeClass as never, { snapshotId: 'snap' } as never)),
      ]),
    ),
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

describe('medoMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(medoMetadata as never, config)).toEqual(declarations(medo as never, config));
  });

  it('declares memory + rootfs snapshots, concurrent commands, and OCI images', () => {
    const meta = medoMetadata();
    expect(meta.snapshot.capabilities).toEqual(medoSnapshotCapabilities);
    expect(meta.sandbox.concurrentCommands).toBe(true);
    expect(meta.sandbox.ociImages).toBe(true);
    expect(meta.sandbox.commandLimit).toEqual({ unbounded: true });
  });

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [
      ...source.matchAll(
        /(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm,
      ),
    ].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
