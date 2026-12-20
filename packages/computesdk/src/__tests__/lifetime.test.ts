import { describe, expect, it } from 'vitest';
import {
  InstanceLifetimeError,
  extendFromNowMs,
  lifetimeFits,
  lifetimeForPlan,
  resolveLifetimeOptions,
  validateExtendMs,
} from '../lifetime';

const HOUR = 3_600_000;
const planned = { maxMs: HOUR, maxMsByPlan: { hobby: HOUR, pro: 24 * HOUR }, extendable: true } as const;

function lifetimeError(fn: () => unknown): InstanceLifetimeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(InstanceLifetimeError);
    return error as InstanceLifetimeError;
  }
  throw new Error('expected an InstanceLifetimeError');
}

describe('resolveLifetimeOptions', () => {
  it('sends a timeout as given, whatever its length', () => {
    expect(resolveLifetimeOptions('p', planned, { timeout: 99 * HOUR })).toEqual({ timeout: 99 * HOUR });
    expect(resolveLifetimeOptions('p', { unknown: true, extendable: false }, { timeout: 99 * HOUR })).toEqual({ timeout: 99 * HOUR });
  });

  it('fills an omitted timeout from minLifetimeMs and consumes it', () => {
    expect(resolveLifetimeOptions('p', planned, { minLifetimeMs: HOUR })).toEqual({ timeout: HOUR });
    expect(resolveLifetimeOptions('p', planned, { timeout: 2 * HOUR, minLifetimeMs: HOUR })).toEqual({ timeout: 2 * HOUR });
  });

  it('refuses invalid durations and a timeout below the minimum', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1h']) {
      expect(lifetimeError(() => resolveLifetimeOptions('p', planned, { timeout: bad as never })).code).toBe('invalid');
    }
    expect(lifetimeError(() => resolveLifetimeOptions('p', planned, { timeout: HOUR, minLifetimeMs: 2 * HOUR })).code).toBe('invalid');
  });

  it('holds minLifetimeMs to the lowest plan when the plan is unknown, and says how to state it', () => {
    const error = lifetimeError(() => resolveLifetimeOptions('vercel', planned, { minLifetimeMs: 2 * HOUR }));
    expect(error.code).toBe('insufficient');
    expect(error.maxMs).toBe(HOUR);
    expect(error.message).toMatch(/lifetimePlan/);
  });

  it('meets minLifetimeMs from a stated plan', () => {
    const pro = lifetimeForPlan('vercel', planned, 'pro');
    expect(resolveLifetimeOptions('vercel', pro, { minLifetimeMs: 2 * HOUR })).toEqual({ timeout: 2 * HOUR });
  });

  it('never treats an unknown or missing lifetime as meeting a minimum', () => {
    expect(lifetimeError(() => resolveLifetimeOptions('p', undefined, { minLifetimeMs: HOUR })).code).toBe('unknown');
    expect(lifetimeError(() => resolveLifetimeOptions('p', { unknown: true, extendable: false }, { minLifetimeMs: HOUR })).code).toBe('unknown');
  });

  it('passes everything through on a routed provider', () => {
    const options = { timeout: 2 * HOUR, minLifetimeMs: HOUR };
    expect(resolveLifetimeOptions('platform', { routed: true, extendable: true }, options)).toBe(options);
  });

  it('drops an undefined minLifetimeMs key', () => {
    expect(resolveLifetimeOptions('p', planned, { minLifetimeMs: undefined, name: 'x' })).toEqual({ name: 'x' });
  });
});

describe('lifetimeFits', () => {
  it('fits unbounded and routed always, maxMs up to its limit, unknown never', () => {
    expect(lifetimeFits({ unbounded: true, extendable: false }, 999 * HOUR)).toBe(true);
    expect(lifetimeFits({ routed: true, extendable: true }, 999 * HOUR)).toBe(true);
    expect(lifetimeFits(planned, HOUR)).toBe(true);
    expect(lifetimeFits(planned, HOUR + 1)).toBe(false);
    expect(lifetimeFits({ unknown: true, extendable: false }, 1)).toBe(false);
    expect(lifetimeFits(undefined, 1)).toBe(false);
  });
});

describe('lifetimeForPlan', () => {
  it('uses the stated plan as the maximum and drops the per-plan list', () => {
    expect(lifetimeForPlan('p', planned, 'pro')).toEqual({ maxMs: 24 * HOUR, extendable: true });
  });

  it('returns the declaration unchanged without a plan', () => {
    expect(lifetimeForPlan('p', planned, undefined)).toBe(planned);
  });

  it('refuses a plan the provider does not list', () => {
    expect(() => lifetimeForPlan('vercel', planned, 'enterprise')).toThrow(/'hobby', 'pro'/);
  });
});

describe('extend helpers', () => {
  it('moves the deadline ms later, counting a passed deadline from now', () => {
    const now = 1_000_000;
    expect(extendFromNowMs(now + 50 * 60_000, 10 * 60_000, now)).toBe(60 * 60_000);
    expect(extendFromNowMs(now - 5_000, 10 * 60_000, now)).toBe(10 * 60_000);
  });

  it('accepts any positive duration and refuses the rest', () => {
    expect(validateExtendMs(365 * 24 * HOUR)).toBe(365 * 24 * HOUR);
    expect(lifetimeError(() => validateExtendMs(0)).code).toBe('invalid');
    expect(lifetimeError(() => validateExtendMs(undefined)).code).toBe('invalid');
  });
});
