/**
 * Platform sizes, as the CLI sends them: by the platform's name. Every flag
 * that takes a size takes either spelling, in any case: a size class (`lg`)
 * and its platform name (`large`) are the same shape (computesdk's
 * `INSTANCE_SIZE_NAMES`; `__tests__/sizes.test.ts` keeps the two tables equal).
 */
import { INSTANCE_SIZE_PROFILES } from 'computesdk';

export const PLATFORM_SIZE_CLASSES = {
  xsmall: 'xs',
  small: 'sm',
  medium: 'md',
  large: 'lg',
  xlarge: 'xl',
  '2xlarge': '2xl',
  '3xlarge': '3xl',
} as const;

export type PlatformSizeName = keyof typeof PLATFORM_SIZE_CLASSES;

export const PLATFORM_SIZES = Object.keys(PLATFORM_SIZE_CLASSES) as PlatformSizeName[];

/**
 * Each platform size's exact shape: what `--size-exact` holds a create to (and
 * the floor without it). Read from computesdk's size profiles, so the two can't drift.
 */
export const PLATFORM_SIZE_SHAPES = Object.fromEntries(
  PLATFORM_SIZES.map((size) => {
    const profile = INSTANCE_SIZE_PROFILES[PLATFORM_SIZE_CLASSES[size]];
    return [size, { cpus: profile.vcpus, memoryGb: profile.memoryMiB / 1024 }];
  }),
) as Readonly<Record<PlatformSizeName, { cpus: number; memoryGb: number }>>;

/** "2 vCPU · 4 GB" for a platform size. */
export function platformSizeShape(size: PlatformSizeName): string {
  const { cpus, memoryGb } = PLATFORM_SIZE_SHAPES[size];
  return `${cpus} vCPU · ${memoryGb} GB`;
}

/** `--size-exact` help, with every size's shape. */
export const SIZE_EXACT_HELP = `place only on providers whose box is exactly the size's vCPU and memory (${PLATFORM_SIZES.map((size) => `${size} = ${platformSizeShape(size)}`).join(', ')}); without it a size is a minimum and a provider may boot more (e.g. 4 vCPU · 16 GB for large). Linux CPU only`;

/** "xsmall (xs), small (sm), …": every size with both spellings, for help and errors. */
export const PLATFORM_SIZE_SPELLINGS = PLATFORM_SIZES.map((size) => `${size} (${PLATFORM_SIZE_CLASSES[size]})`).join(', ');

const SIZE_BY_SPELLING: ReadonlyMap<string, PlatformSizeName> = new Map(
  PLATFORM_SIZES.flatMap((size) => [[size, size], [PLATFORM_SIZE_CLASSES[size], size]] as const),
);

/** The platform size a spelling names: `lg`, `LARGE` and `large` are `large`. Anything else is undefined. */
export function canonicalPlatformSize(raw: string): PlatformSizeName | undefined {
  return SIZE_BY_SPELLING.get(raw.trim().toLowerCase());
}

/** A size flag's value as the platform names it; anything else is refused before a request. */
export function parsePlatformSize(raw: string, flag = '--size'): PlatformSizeName {
  const size = canonicalPlatformSize(raw);
  if (size === undefined) throw new Error(`${flag} must be one of ${PLATFORM_SIZE_SPELLINGS} (got "${raw}").`);
  return size;
}
