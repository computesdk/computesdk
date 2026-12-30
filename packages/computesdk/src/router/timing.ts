/**
 * Whose time a platform request spent, as the platform reports it: a
 * `Server-Timing` header on a JSON reply, and `timing` on a streamed
 * command's last event (`exit` or `error`). Creates, commands, pauses and
 * resumes carry it; 401 and 403 replies don't.
 */

/** The provider doing what was asked. */
export type GatewayProviderOp = 'create' | 'exec' | 'pause' | 'resume' | 'destroy' | 'boot';

/**
 * Calls the gateway adds at the provider, which a caller going to the
 * provider directly wouldn't make: the gateway's time, though the provider
 * answers them.
 */
export type GatewayAddedCall = 'reconnect' | 'readiness' | 'runtimeSetup' | 'extend' | 'templates';

/** Times by part name: the known names typed, and any the platform adds later passed through. */
export type GatewayTimingParts<K extends string> = Partial<Record<K, number>> & Record<string, number | undefined>;

/** One request's split, in whole milliseconds. */
export interface GatewayTiming {
  /**
   * The platform's time handling the request: `gatewayMs + providerMs +
   * runtimeMs`. The network between you and the platform comes before it, so
   * measure your own round trip and subtract this to see it.
   */
  totalMs: number;
  /** The gateway's own work, and the calls it adds at the provider (`gateway`). */
  gatewayMs: number;
  /** The provider doing what was asked, per operation in `provider`. */
  providerMs: number;
  /**
   * A command run through ComputeSDK's in-sandbox Runtime: its tunnel and the
   * command's own run, which can't be told apart yet. 0 otherwise.
   */
  runtimeMs: number;
  /** Provider time per operation, adding up to `providerMs`. A part that came to 0 is absent. */
  provider: GatewayTimingParts<GatewayProviderOp>;
  /** The calls the gateway adds at the provider, within `gatewayMs`. A part that came to 0 is absent. */
  gateway: GatewayTimingParts<GatewayAddedCall>;
}

/** A timing and the request that carried it, as `onTiming` gets it. */
export interface GatewayTimingEvent {
  method: string;
  /** The API path, e.g. `/api/v1/sandboxes/<id>/commands`. */
  path: string;
  /** The reply's status; for a streamed command, 200 on `exit` or its `error` event's status. */
  status: number;
  timing: GatewayTiming;
}

const TOTALS = { total: 'totalMs', gateway: 'gatewayMs', provider: 'providerMs', runtime: 'runtimeMs' } as const;
type Total = (typeof TOTALS)[keyof typeof TOTALS];

const isMs = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The platform's split from a `Server-Timing` value, or undefined when it
 * carries none. Entries it doesn't know (another proxy's, a route's own
 * stages), and entries whose `dur` isn't whole milliseconds, are skipped;
 * without `total`, `gateway` and `provider` there is no split. `runtime` is
 * 0 when absent.
 */
export function parseServerTiming(value: string | null | undefined): GatewayTiming | undefined {
  if (!value) return undefined;
  const totals: Partial<Record<Total, number>> = {};
  const parts = { provider: {} as Record<string, number>, gateway: {} as Record<string, number> };
  for (const entry of value.split(',')) {
    const [name, ...params] = entry.split(';').map((piece) => piece.trim());
    const dur = params.find((param) => /^dur=/i.test(param))?.slice(4);
    // Whole milliseconds, as the platform sends them: Number() would read '' as 0, and 0x10 or 1e3 too.
    if (dur === undefined || !/^\d+$/.test(dur)) continue;
    const ms = Number(dur);
    if (!isMs(ms)) continue;
    const dot = /^(provider|gateway)\.([A-Za-z][A-Za-z0-9]*)$/.exec(name ?? '');
    if (dot) parts[dot[1] as 'provider' | 'gateway'][dot[2]] = ms;
    else if (name && name in TOTALS) totals[TOTALS[name as keyof typeof TOTALS]] = ms;
  }
  if (totals.totalMs === undefined || totals.gatewayMs === undefined || totals.providerMs === undefined) return undefined;
  return {
    totalMs: totals.totalMs,
    gatewayMs: totals.gatewayMs,
    providerMs: totals.providerMs,
    runtimeMs: totals.runtimeMs ?? 0,
    provider: parts.provider,
    gateway: parts.gateway,
  };
}

/** The split on a streamed command's `exit` or `error` event, or undefined when it has none or it's malformed. */
export function timingFromEvent(value: unknown): GatewayTiming | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const t = value as Record<string, unknown>;
  if (!isMs(t.totalMs) || !isMs(t.gatewayMs) || !isMs(t.providerMs)) return undefined;
  const partsOf = (from: unknown) =>
    from && typeof from === 'object'
      ? Object.fromEntries(Object.entries(from as Record<string, unknown>).filter(([, ms]) => isMs(ms))) as Record<string, number>
      : {};
  return {
    totalMs: t.totalMs,
    gatewayMs: t.gatewayMs,
    providerMs: t.providerMs,
    runtimeMs: isMs(t.runtimeMs) ? t.runtimeMs : 0,
    provider: partsOf(t.provider),
    gateway: partsOf(t.gateway),
  };
}
