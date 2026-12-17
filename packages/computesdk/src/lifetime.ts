/**
 * Instance lifetime. A `timeout` or extension goes to the provider unchanged:
 * the declared {@link LifetimeCapabilities} are the known limits, and an
 * account may have higher ones. Only `minLifetimeMs`, a caller's explicit
 * requirement, is checked against the declaration before anything is created,
 * so compute's fallback can move on to a provider that fits.
 */

import type { CreateInstanceOptions, LifetimeCapabilities } from './types/universal-instance';

export type InstanceLifetimeErrorCode =
  /** A `timeout`, `minLifetimeMs` or extend value that isn't a positive number of ms. */
  | 'invalid'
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
 * The lifetime for an account on a stated vendor plan: that plan's maximum
 * becomes `maxMs` and the per-plan list is dropped, since the plan is known.
 * Without a plan the declaration is returned as is (`maxMs` is the lowest
 * plan's limit). Adapters whose limits depend on the plan take a
 * `lifetimePlan` config and pass it here.
 */
export function lifetimeForPlan<T extends { readonly maxMs: number; readonly maxMsByPlan?: Readonly<Record<string, number>> }>(
  providerName: string,
  lifetime: T,
  plan: string | undefined,
): T {
  if (plan === undefined) return lifetime;
  const planMax = lifetime.maxMsByPlan?.[plan];
  if (planMax === undefined) {
    const known = Object.keys(lifetime.maxMsByPlan ?? {});
    throw new Error(`${providerName} lifetimePlan must be one of ${known.map(k => `'${k}'`).join(', ')} (got '${plan}')`);
  }
  const { maxMsByPlan: _known, ...rest } = lifetime;
  return { ...rest, maxMs: planMax } as T;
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
 * Throws {@link InstanceLifetimeError} before any create for an invalid value,
 * or a `minLifetimeMs` the declaration can't meet. A `timeout` is never
 * refused for its length.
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
        `${providerName} keeps an instance running at most ${lifetime.maxMs} ms; ${minLifetimeMs} ms was required` +
          (lifetime.maxMsByPlan ? ' (set lifetimePlan if your account allows longer)' : ''),
        lifetime.maxMs,
      );
    }
  }
  const effective = timeout ?? minLifetimeMs;
  const { minLifetimeMs: _consumed, ...rest } = options;
  return effective === undefined ? rest : { ...rest, timeout: effective };
}

/** Validates an `extendLifetime(ms)` argument: a positive duration, of any length. */
export function validateExtendMs(ms: unknown): number {
  const value = requireMs('extendLifetime(ms)', ms);
  if (value === undefined) throw new InstanceLifetimeError('invalid', 'extendLifetime(ms) requires a duration');
  return value;
}

/**
 * For a vendor API that sets the deadline `n` ms from now: the `n` that moves
 * the current deadline (`deadlineMs`, epoch ms) `ms` later, which is what
 * `extendLifetime(ms)` means. A deadline already passed counts from now.
 */
export function extendFromNowMs(deadlineMs: number, ms: number, now = Date.now()): number {
  return Math.max(0, deadlineMs - now) + ms;
}

/** ms → whole seconds for a vendor lifetime/timeout field: rounded up, at least 1. */
export function lifetimeSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** ms → whole minutes for a vendor lifetime/timeout field: rounded up, at least 1. */
export function lifetimeMinutes(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60_000));
}
