/**
 * Instance lifetime: what a create's `timeout` / `minLifetimeMs` may ask of a
 * provider, checked against the provider's declared {@link LifetimeCapabilities}
 * before anything is created, so compute's fallback can move on to a provider
 * that fits (the same way sizes and regions do).
 */

import type { CreateInstanceOptions, LifetimeCapabilities } from './types/universal-instance';

export type InstanceLifetimeErrorCode =
  /** A `timeout`, `minLifetimeMs` or extend value that isn't a positive number of ms. */
  | 'invalid'
  /** The provider declares a `maxMs` below the requested `timeout` or extend. */
  | 'exceeds'
  /** The provider declares a `maxMs` below the requested `minLifetimeMs`. */
  | 'insufficient'
  /** A `minLifetimeMs` was asked of a provider that declares no lifetime. */
  | 'unknown';

export class InstanceLifetimeError extends Error {
  readonly code: InstanceLifetimeErrorCode;
  constructor(code: InstanceLifetimeErrorCode, message: string, readonly maxMs?: number) {
    super(message);
    this.name = 'InstanceLifetimeError';
    this.code = code;
  }
}

/** Whether `value` is a usable duration: a finite number of ms above zero. */
export function isLifetimeMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function requireMs(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isLifetimeMs(value)) {
    throw new InstanceLifetimeError(
      'invalid',
      `${name} must be a positive number of milliseconds (got ${String(value)}); omit it for the provider's default`,
    );
  }
  return value;
}

/**
 * The longest `timeout` or extension the provider accepts on any plan: the
 * highest of `maxMs` and `maxMsByPlan`. A timeout is a budget, not a promise,
 * so it is refused only above what no plan allows; promises use `maxMs`.
 */
export function lifetimeCeilingMs(lifetime: LifetimeCapabilities | undefined): number | undefined {
  if (lifetime?.maxMs === undefined) return undefined;
  return Math.max(lifetime.maxMs, ...Object.values(lifetime.maxMsByPlan ?? {}));
}

/**
 * Whether the declared lifetime can keep an instance running `ms`:
 * `unbounded` always, `maxMs` when at least `ms`, unknown (no declaration) never.
 */
export function lifetimeFits(lifetime: LifetimeCapabilities | undefined, ms: number): boolean {
  if (!isLifetimeMs(ms) || !lifetime || lifetime.unknown) return false;
  if (lifetime.routed || lifetime.unbounded) return true;
  return lifetime.maxMs !== undefined && lifetime.maxMs >= ms;
}

/**
 * Validates a create's `timeout` and `minLifetimeMs` against the provider's
 * declared lifetime and returns the options the adapter should see:
 * `minLifetimeMs` is consumed here (it fills an omitted `timeout`), except on a
 * routed provider, which forwards it to the backend that does the routing.
 *
 * Throws {@link InstanceLifetimeError} before any create when the provider
 * can't serve the request.
 */
export function resolveLifetimeOptions(
  providerName: string,
  lifetime: LifetimeCapabilities | undefined,
  options: CreateInstanceOptions | undefined,
): CreateInstanceOptions | undefined {
  if (!options) return options;
  const timeout = requireMs('timeout', options.timeout);
  const minLifetimeMs = requireMs('minLifetimeMs', options.minLifetimeMs);
  if (timeout === undefined && minLifetimeMs === undefined) {
    if ('minLifetimeMs' in options) {
      const { minLifetimeMs: _drop, ...rest } = options;
      return rest;
    }
    return options;
  }
  if (timeout !== undefined && minLifetimeMs !== undefined && timeout < minLifetimeMs) {
    throw new InstanceLifetimeError('invalid', `timeout (${timeout}) cannot be shorter than minLifetimeMs (${minLifetimeMs})`);
  }
  if (lifetime?.routed) return options;

  if (minLifetimeMs !== undefined) {
    if (!lifetime || (!lifetime.unbounded && lifetime.maxMs === undefined)) {
      throw new InstanceLifetimeError('unknown', `${providerName} declares no lifetime, so it can't promise ${minLifetimeMs} ms`);
    }
    if (!lifetimeFits(lifetime, minLifetimeMs)) {
      throw new InstanceLifetimeError(
        'insufficient',
        `${providerName} keeps an instance running at most ${lifetime.maxMs} ms; ${minLifetimeMs} ms was required`,
        lifetime.maxMs,
      );
    }
  }
  const effective = timeout ?? minLifetimeMs;
  const ceiling = lifetimeCeilingMs(lifetime);
  if (effective !== undefined && ceiling !== undefined && effective > ceiling) {
    throw new InstanceLifetimeError(
      'exceeds',
      `${providerName} keeps an instance running at most ${ceiling} ms; timeout ${effective} ms is longer`,
      ceiling,
    );
  }
  const { minLifetimeMs: _consumed, ...rest } = options;
  return effective === undefined ? rest : { ...rest, timeout: effective };
}

/** Validates an `extendLifetime(ms)` argument against the declared lifetime. */
export function validateExtendMs(providerName: string, lifetime: LifetimeCapabilities | undefined, ms: unknown): number {
  const value = requireMs('extendLifetime(ms)', ms);
  if (value === undefined) throw new InstanceLifetimeError('invalid', 'extendLifetime(ms) requires a duration');
  const ceiling = lifetimeCeilingMs(lifetime);
  if (ceiling !== undefined && value > ceiling) {
    throw new InstanceLifetimeError(
      'exceeds',
      `${providerName} keeps an instance running at most ${ceiling} ms; can't extend by ${value} ms`,
      ceiling,
    );
  }
  return value;
}

/** ms → whole seconds for a vendor lifetime/timeout field: rounded up, at least 1. */
export function lifetimeSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** ms → whole minutes for a vendor lifetime/timeout field: rounded up, at least 1. */
export function lifetimeMinutes(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60_000));
}
