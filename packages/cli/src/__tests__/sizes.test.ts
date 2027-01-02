import { describe, expect, it } from 'vitest';
import { INSTANCE_SIZE_NAMES, INSTANCE_SIZE_PROFILES } from 'computesdk';
import { canonicalPlatformSize, parsePlatformSize, PLATFORM_SIZE_CLASSES, PLATFORM_SIZE_SHAPES, PLATFORM_SIZES } from '../sizes.js';

// The CLI's sizes: either spelling (`lg` or `large`), in any case, sent by the
// platform's name. Ways it can fail:
// - a flag takes only one spelling, so `--size lg` is refused or sent as `lg`
// - the CLI's table drifts from the SDK's, so a size works in one and not the other
// - one flag's list lacks a size (--cap had no xsmall)
// - a near miss is read as a size, or a refusal names only one spelling
describe('CLI platform sizes', () => {
  it('keeps the same table as the SDK', () => {
    expect(Object.fromEntries(Object.entries(PLATFORM_SIZE_CLASSES).map(([name, sizeClass]) => [sizeClass, name]))).toEqual(INSTANCE_SIZE_NAMES);
    expect(PLATFORM_SIZES).toEqual(['xsmall', 'small', 'medium', 'large', 'xlarge', '2xlarge', '3xlarge']);
  });

  it('gives every size exactly the SDK profile\'s shape', () => {
    for (const size of PLATFORM_SIZES) {
      const profile = INSTANCE_SIZE_PROFILES[PLATFORM_SIZE_CLASSES[size]];
      expect(PLATFORM_SIZE_SHAPES[size], size).toEqual({ cpus: profile.vcpus, memoryGb: profile.memoryMiB / 1024 });
    }
    expect(Object.keys(PLATFORM_SIZE_SHAPES)).toEqual(PLATFORM_SIZES);
  });

  it.each(Object.entries(PLATFORM_SIZE_CLASSES))('reads %s and %s as the same size', (name, sizeClass) => {
    expect(parsePlatformSize(name)).toBe(name);
    expect(parsePlatformSize(sizeClass)).toBe(name);
    expect(parsePlatformSize(` ${sizeClass.toUpperCase()} `)).toBe(name);
  });

  it('reads nothing else as a size, and names both spellings when it refuses', () => {
    for (const raw of ['larg', 'l', 'xxl', '']) expect(canonicalPlatformSize(raw)).toBeUndefined();
    expect(() => parsePlatformSize('huge', '--cap')).toThrow(/--cap must be one of .*large \(lg\)/);
  });
});
