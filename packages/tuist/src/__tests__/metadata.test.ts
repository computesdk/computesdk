// `tuistMetadata` (the package's ./metadata entry) must answer exactly as the
// full adapter does, and must not import anything but `@computesdk/provider`
// and `computesdk` types: callers that only price, size or route skip the
// HTTP client.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tuist } from '../index';
import { tuistMetadata } from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [{}, { token: 't', accountHandle: 'acme' }, { platform: 'darwin' }];
const CREATE_OPTIONS: Record<string, unknown>[] = [{}, { os: 'macos' }, { platform: 'darwin' }, { xcodeVersion: '16.2' }, { snapshotId: 'snap' }, { vcpus: 4 }];

function declarations(
  build: (config: never) => {
    sizes: { resolve(sizeClass: never, options?: never): unknown };
    regions?: { support(options?: never): unknown; catalog?(): unknown };
    os?: { list(): unknown; resolve(os: never): unknown };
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
    sizes: CREATE_OPTIONS.map((options) =>
      Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, options as never))])),
    ),
    regions: read(() => built.regions?.support()),
    restoreRegions: read(() => built.regions?.support({ snapshotId: 'snap' } as never)),
    catalog: read(() => built.regions?.catalog?.()),
    os: read(() => built.os?.list()),
    osResolved: ['linux', 'macos', 'windows'].map((os) => read(() => built.os?.resolve(os as never))),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    concurrentCommands: read(() => built.sandbox?.concurrentCommands),
    ociImages: read(() => built.sandbox?.ociImages),
    docker: read(() => built.sandbox?.docker),
    commandLimit: read(() => built.sandbox?.commandLimit),
    snapshot: read(() => built.snapshot?.capabilities),
  };
}

describe('tuistMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(tuistMetadata as never, config)).toEqual(declarations(tuist as never, config));
  });

  it('declares eventual rootfs snapshots without memory', () => {
    expect(tuistMetadata().snapshot.capabilities).toEqual({
      scope: 'rootfs',
      memory: false,
      destroysSource: false,
      source: 'kept',
      fork: true,
      readiness: 'eventual',
    });
    expect(typeof tuist({ token: 't', accountHandle: 'acme' }).snapshot?.waitUntilReady).toBe('function');
  });

  it('imports no runtime code but @computesdk/provider, and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
