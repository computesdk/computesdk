/**
 * Sandbox lifetimes on the command line: `--min-lifetime`, `extend --for/--to`
 * and the routing rule's `settings set --min-lifetime`. Durations need a unit
 * (`90s`, `30m`, `2h`, `3d`), like `--max-price`, so a bare number is never
 * silently read as milliseconds.
 */

/** The platform's ceiling for a lifetime or timeout (a signed 32-bit ms). */
export const MAX_LIFETIME_MS = 2_147_483_647;

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `2h` → 7_200_000. Positive, a whole number of ms, at most MAX_LIFETIME_MS. */
export function parseDuration(value: string, flag: string): number {
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`${flag} "${value}" needs a unit: ms, s, m, h or d (e.g. ${text}h).`);
  }
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(text);
  const ms = match ? Number(match[1]) * UNIT_MS[match[2]] : NaN;
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new Error(`Invalid ${flag} "${value}". Expected a positive duration like 90s, 30m, 2h or 3d.`);
  }
  checkLifetime(ms, flag);
  return ms;
}

/**
 * `--timeout-ms`: a whole number of ms (`7200000`), or a duration with a unit
 * (`2h`). Positive and at most MAX_LIFETIME_MS, so a typo never reaches the
 * platform as `null` and silently becomes its default.
 */
export function parseTimeoutMs(value: string, flag = '--timeout-ms'): number {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return parseDuration(text, flag);
  const ms = Number(text);
  if (ms <= 0) throw new Error(`${flag} must be above 0; omit it for the provider's default.`);
  checkLifetime(ms, flag);
  return ms;
}

/** `--timeout-ms` below `--min-lifetime` can't keep the sandbox running that long. */
export function checkTimeoutCoversMinimum(timeoutMs: number | undefined, minLifetimeMs: number | undefined): void {
  if (timeoutMs !== undefined && minLifetimeMs !== undefined && timeoutMs < minLifetimeMs) {
    throw new Error(`--timeout-ms (${formatDuration(timeoutMs)}) is shorter than --min-lifetime (${formatDuration(minLifetimeMs)}).`);
  }
}

/** A lifetime past the platform's ceiling is refused before any request. */
export function checkLifetime(ms: number, flag: string): void {
  if (ms > MAX_LIFETIME_MS) {
    throw new Error(`${flag} comes to ${formatDuration(ms)}; a sandbox lifetime is at most 2,147,483,647 ms (about 24.8 days).`);
  }
}

/** `72h`, `30m`, `90s`, `10m 9s`, `1500ms`: hours down to seconds, sub-second as ms. */
export function formatDuration(ms: number): string {
  if (ms % 1_000 !== 0) return `${ms}ms`;
  const parts: string[] = [];
  let rest = ms / 1_000;
  for (const [unit, size] of [['h', 3_600], ['m', 60], ['s', 1]] as const) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0) parts.push(`${n}${unit}`);
  }
  return parts.length > 0 ? parts.join(' ') : '0s';
}
