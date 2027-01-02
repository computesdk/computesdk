// `munitoMetadata` (the package's ./metadata entry) must answer identically to the full
// adapter, and must not import a provider SDK or cycle back to `./index`: callers that
// only price, size, or route skip the runtime transport.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { munito } from '../index';
import {
  MUNITO_COMMAND_DEFAULT_MS,
  MUNITO_COMMAND_MAX_MS,
  MUNITO_DEFAULT_LIFETIME_MS,
  MUNITO_EPHEMERAL_MAX_LIFETIME_MS,
  MUNITO_PERSISTENT_MAX_LIFETIME_MS,
  MUNITO_TRIAL_MAX_LIFETIME_MS,
  munitoMetadata,
} from '../metadata';

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const;
const CONFIGS: Record<string, unknown>[] = [
  {},
  { apiKey: 'mto_test' },
  { apiKey: 'mto_test', lifetimePlan: 'trial' },
  { apiKey: 'mto_test', lifetimePlan: 'paid' },
  { apiKey: 'mto_test', lifetimePlan: 'paid', persistent: false },
  { apiKey: 'mto_test', template: 'desktop' },
  { apiKey: 'mto_test', timeout: 1_800_000 },
];

function declarations(
  build: (config: never) => {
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
    sizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never))])),
    conflictSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { size: 'small' } as never))])),
    regions: read(() => built.regions?.support()),
    catalog: read(() => built.regions?.catalog?.()),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    commandLimit: read(() => built.sandbox?.commandLimit),
  };
}

describe('munitoMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(munitoMetadata as never, config)).toEqual(declarations(munito as never, config));
  });

  it('maps xs through 2xl and marks 3xl unsupported', () => {
    const meta = munitoMetadata();
    expect(meta.sizes.resolve('xs')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'small' },
      resolved: { vcpus: 1, memoryMiB: 1024, diskMiB: 10240 },
    });
    expect(meta.sizes.resolve('sm')).toMatchObject({
      status: 'supported',
      nativeOptions: { vcpus: 1, memory_mib: 2048 },
      resolved: { vcpus: 1, memoryMiB: 2048, diskMiB: 10240 },
    });
    expect(meta.sizes.resolve('md')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'default' },
      resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 10240 },
    });
    expect(meta.sizes.resolve('lg')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'large' },
      resolved: { vcpus: 4, memoryMiB: 8192, diskMiB: 10240 },
    });
    expect(meta.sizes.resolve('xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { vcpus: 8, memory_mib: 16384 },
      resolved: { vcpus: 8, memoryMiB: 16384, diskMiB: 10240 },
    });
    expect(meta.sizes.resolve('2xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { vcpus: 16, memory_mib: 32768 },
      resolved: { vcpus: 16, memoryMiB: 32768, diskMiB: 10240 },
    });
    expect(meta.sizes.resolve('3xl')).toMatchObject({ status: 'unsupported' });
  });

  it('reflects custom disk_gib, template floors, and size conflicts', () => {
    const meta = munitoMetadata();
    expect(meta.sizes.resolve('md', { disk_gib: 50 } as never)).toMatchObject({
      status: 'supported',
      resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 51200 },
    });
    expect(meta.sizes.resolve('xs', { templateId: 'desktop' })).toMatchObject({ status: 'unsupported' });
    expect(meta.sizes.resolve('sm', { templateId: 'ci' })).toMatchObject({ status: 'unsupported' });
    expect(meta.sizes.resolve('md', { templateId: 'desktop' })).toMatchObject({ status: 'supported' });
    expect(meta.sizes.resolve('md', { snapshotId: 'snap_1' })).toMatchObject({ status: 'unsupported' });
    expect(meta.sizes.resolve('md', { image: 'node:22' })).toMatchObject({ status: 'unsupported' });
    expect(() => meta.sizes.resolve('md', { vcpus: 4 } as never)).toThrow(/conflict|combine/i);
  });

  it('declares fixed EU placement in eu-west', () => {
    const meta = munitoMetadata();
    expect(meta.regions.resolve('eu-west')).toMatchObject({ status: 'supported', placement: 'fixed', region: 'eu-fr' });
    expect(meta.regions.resolve('eu')).toMatchObject({ status: 'supported', placement: 'fixed', region: 'eu-fr' });
    expect(meta.regions.resolve('us-east')).toMatchObject({ status: 'unsupported' });
  });

  it('declares lifetime by plan, pause capabilities, and command limit', () => {
    expect(munitoMetadata().sandbox.lifetime).toEqual({
      maxMs: MUNITO_TRIAL_MAX_LIFETIME_MS,
      defaultMs: MUNITO_DEFAULT_LIFETIME_MS,
      maxMsByPlan: {
        trial: MUNITO_TRIAL_MAX_LIFETIME_MS,
        paid: MUNITO_PERSISTENT_MAX_LIFETIME_MS,
      },
      extendable: true,
    });
    expect(munitoMetadata({ lifetimePlan: 'paid' }).sandbox.lifetime).toEqual({
      maxMs: MUNITO_PERSISTENT_MAX_LIFETIME_MS,
      defaultMs: MUNITO_DEFAULT_LIFETIME_MS,
      extendable: true,
    });
    expect(munitoMetadata({ lifetimePlan: 'paid', persistent: false }).sandbox.lifetime).toEqual({
      maxMs: MUNITO_EPHEMERAL_MAX_LIFETIME_MS,
      defaultMs: MUNITO_DEFAULT_LIFETIME_MS,
      extendable: true,
    });
    expect(munitoMetadata().sandbox.pause).toEqual({
      memory: true,
      createOptions: { persistent: true },
    });
    expect(munitoMetadata().sandbox.commandLimit).toEqual({
      maxMs: MUNITO_COMMAND_MAX_MS,
      defaultMs: MUNITO_COMMAND_DEFAULT_MS,
    });
  });

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    const specifiers = [
      ...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm),
    ].map((m) => m[1]);
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([]);
  });
});
