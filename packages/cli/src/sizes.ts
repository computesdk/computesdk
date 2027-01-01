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
