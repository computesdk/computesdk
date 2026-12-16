/**
 * Pause and resume on the command line: `instances pause|resume`, `--pause`
 * on create, run and quote, and the routing rule's `settings set --pause`.
 *
 * The platform bills a sandbox's running time only: paused time is charged as
 * disk storage (managed accounts) and doesn't count toward its timeout. So a
 * sandbox's deadline is `createdAt + pausedMs + timeoutMs`, and the time it
 * has run is wall time since creation minus every pause.
 */
import pc from 'picocolors';
import type { SandboxDetail } from '@computesdk/platform';
import { formatUsd } from './rate-display.js';
import { safeTerm } from './term.js';

/** `files`: any native pause (the filesystem survives). `memory`: running processes and memory survive too. */
export const PAUSE_MODES = ['files', 'memory'] as const;
export type PauseMode = (typeof PAUSE_MODES)[number];

export const PAUSE_HELP =
  'place only on providers that can pause it: files (the filesystem survives) or memory (running processes survive too)';

export function parsePauseMode(value: string, flag: string): PauseMode {
  const mode = value.trim();
  if (!(PAUSE_MODES as readonly string[]).includes(mode)) {
    throw new Error(`${flag} must be files or memory (got "${value}").`);
  }
  return mode as PauseMode;
}

type PauseClock = Pick<SandboxDetail, 'createdAt' | 'pausedAt' | 'pausedMs'>;

/** Running time so far: wall time since creation, less completed pauses and the current one. */
export function runningMs(s: PauseClock, now = Date.now()): number {
  const current = s.pausedAt ? Math.max(0, now - Date.parse(s.pausedAt)) : 0;
  return Math.max(0, now - Date.parse(s.createdAt) - (s.pausedMs ?? 0) - current);
}

/** When a running sandbox's timeout ends, or null while paused or without a timeout. */
export function runsUntil(s: PauseClock & Pick<SandboxDetail, 'timeoutMs'>): string | null {
  if (s.timeoutMs === null || s.pausedAt) return null;
  return new Date(Date.parse(s.createdAt) + (s.pausedMs ?? 0) + s.timeoutMs).toISOString();
}

/** `POST /api/v1/sandboxes/{id}/pause`. */
export interface PauseResponse {
  sandbox: SandboxDetail;
  /** Managed accounts only: credit reserved for the 7-day keep window. */
  hold: { reservedUsd: number } | null;
}

/** `POST /api/v1/sandboxes/{id}/resume`. */
export interface ResumeResponse {
  sandbox: SandboxDetail;
  /** Managed accounts only: what this pause's disk cost. Null when it was already running. */
  storage: { chargedUsd: number } | null;
}

// Every field below comes from the API; a platform the operator doesn't control
// (a preview behind --allow-untrusted-host) could put control sequences in it.
const termTime = (formatTime: (iso: string) => string, iso: string): string => safeTerm(formatTime(iso));

export function printPause({ sandbox, hold }: PauseResponse, formatTime: (iso: string) => string): void {
  const since = sandbox.pausedAt ? `  since ${termTime(formatTime, sandbox.pausedAt)}` : '';
  console.log(`${pc.cyan(safeTerm(sandbox.id))}  paused${since}`);
  console.log(pc.dim('  no compute is billed and its timeout is stopped; it is destroyed after 7 days paused'));
  if (hold) {
    console.log(`  reserved ${formatUsd(hold.reservedUsd)} of credit for 7 days of storage; resume or destroy charges the time actually paused`);
  } else {
    console.log(pc.dim('  your provider bills its storage to your account'));
  }
}

export function printResume({ sandbox, storage }: ResumeResponse, formatTime: (iso: string) => string): void {
  const until = runsUntil(sandbox);
  console.log(`${pc.cyan(safeTerm(sandbox.id))}  ${safeTerm(sandbox.status)}${until ? `  runs until ${termTime(formatTime, until)}` : ''}`);
  if (storage) console.log(`  storage while paused: ${formatUsd(storage.chargedUsd)}`);
}

/** `paused since …` and the totals of completed pauses, for the instance view. */
export function pauseLines(s: PauseClock & Pick<SandboxDetail, 'pausedStorageUsd'>, formatTime: (iso: string) => string): string[] {
  const lines: string[] = [];
  if (s.pausedAt) lines.push(`  paused since ${termTime(formatTime, s.pausedAt)}  ${pc.dim('(resume with `compute instances resume`)')}`);
  const pausedMs = s.pausedMs ?? 0;
  if (pausedMs > 0 || (s.pausedStorageUsd ?? 0) > 0) {
    const storage = (s.pausedStorageUsd ?? 0) > 0 ? `, storage ${formatUsd(s.pausedStorageUsd!)}` : '';
    lines.push(`  paused before: ${formatPausedMs(pausedMs)}${storage}`);
  }
  return lines;
}

function formatPausedMs(ms: number): string {
  const s = Math.round(ms / 1_000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
