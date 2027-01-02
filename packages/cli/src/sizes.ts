/**
 * Platform sizes, as the CLI sends them: by the platform's name. Every flag
 * that takes a size takes either spelling, in any case: a size class (`lg`)
 * and its platform name (`large`) are the same shape (computesdk's
 * `INSTANCE_SIZE_NAMES`; `__tests__/sizes.test.ts` keeps the two tables equal).
 */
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

/** Each platform size's exact shape: what `--size-exact` holds a create to (and the floor without it). */
export const PLATFORM_SIZE_SHAPES: Readonly<Record<PlatformSizeName, { cpus: number; memoryGb: number }>> = {
  xsmall: { cpus: 1, memoryGb: 1 },
  small: { cpus: 1, memoryGb: 2 },
  medium: { cpus: 2, memoryGb: 4 },
  large: { cpus: 4, memoryGb: 8 },
  xlarge: { cpus: 8, memoryGb: 16 },
  '2xlarge': { cpus: 16, memoryGb: 32 },
  '3xlarge': { cpus: 32, memoryGb: 64 },
};

/** "2 vCPU · 4 GB" for a platform size. */
export function platformSizeShape(size: PlatformSizeName): string {
  const { cpus, memoryGb } = PLATFORM_SIZE_SHAPES[size];
  return `${cpus} vCPU · ${memoryGb} GB`;
}

/** `--size-exact` help, with every size's shape. */
export const SIZE_EXACT_HELP = `place only on providers whose box is exactly the size's vCPU and memory (${PLATFORM_SIZES.map((size) => `${size} = ${platformSizeShape(size)}`).join(', ')}); without it a size is a minimum and a provider may boot more (e.g. 4 vCPU · 16 GB for large). Linux only, not with --gpu-*`;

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
