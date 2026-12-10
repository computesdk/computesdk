/**
 * Shared create-option translation for the factory seam.
 *
 * Standard `CreateInstanceOptions` fields have one meaning across providers,
 * but each adapter used to re-derive stripping, image precedence, and list
 * draining locally — and fixed the same bugs one provider at a time. The
 * helpers here are that shared logic; the factory applies the declarative
 * part (`CreateOptionsDeclaration`) in `prepareCreate`.
 */

/** A page source as vendor SDKs expose it (`hasNext` / `nextItems`). */
export interface Paginator<T> {
  hasNext: boolean;
  nextItems: () => Promise<T[]>;
}

/** Drain every page of a paginator, optionally capped at `limit` items. */
export async function drainPaginator<T>(paginator: Paginator<T>, limit?: number): Promise<T[]> {
  if (limit !== undefined && limit <= 0) return [];
  const items: T[] = [];
  while (paginator.hasNext && (limit === undefined || items.length < limit)) {
    items.push(...await paginator.nextItems());
  }
  return limit === undefined ? items : items.slice(0, limit);
}

const nonBlank = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

/**
 * The image a create boots, with the precedence every adapter was
 * re-deriving: a create-time `image` beats `templateId`, which beats the
 * caller's configured/runtime fallback. Blank strings count as unset.
 */
export function imageForCreate(
  options?: { image?: unknown; templateId?: unknown },
  fallback?: string,
): string | undefined {
  return nonBlank(options?.image) || nonBlank(options?.templateId) || nonBlank(fallback) || undefined;
}

/** Shallow copy of `options` without `fields`; the caller's object is never mutated. */
export function stripCreateOptions<T extends object>(
  options: T | undefined,
  fields: readonly string[],
): T | undefined {
  if (!options || fields.length === 0) return options;
  const copy: Record<string, unknown> = { ...(options as Record<string, unknown>) };
  for (const field of fields) delete copy[field];
  return copy as T;
}

/**
 * Fields the factory itself consumes after `prepareCreate` (abort racing,
 * volume-settle retry, egress setup). An adapter declaration can never
 * strip these — silently losing `signal` would disable cancellation.
 */
const FACTORY_OWNED_CREATE_FIELDS = new Set(['signal', 'volumes', 'egress']);

/** Declarative create-option handling an adapter opts into via `defineProvider`. */
export interface CreateOptionsDeclaration {
  /**
   * Standard option fields removed before adapter `create` runs — declare
   * only fields `create` does not read (they would otherwise ride along in
   * a `...providerOptions` spread onto the vendor wire). Factory-owned
   * fields (`signal`, `volumes`, `egress`) are never stripped.
   */
  strip?: readonly string[];
}

/** Apply an adapter's {@link CreateOptionsDeclaration} to a create request. */
export function applyCreateOptionsDeclaration<T extends object>(
  options: T | undefined,
  declaration?: CreateOptionsDeclaration,
): T | undefined {
  const fields = declaration?.strip?.filter((field) => !FACTORY_OWNED_CREATE_FIELDS.has(field));
  return fields?.length ? stripCreateOptions(options, fields) : options;
}
