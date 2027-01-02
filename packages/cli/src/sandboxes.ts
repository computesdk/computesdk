/**
 * `compute instances` (alias `compute sandboxes`) — drive instances placed through the platform's
 * `/api/v1/sandboxes` API: create/list/get/destroy, exec commands, spawn and
 * control detached processes, read/write the filesystem, and resolve port
 * URLs.
 *
 * Auth: identical to `compute actions`/`compute market` — --api-key /
 * COMPUTE_API_KEY / the stored `compute login` session. Types
 * mirror the wire shapes in benchmarks-platform `lib/sandboxes/*` — keep
 * them in sync by hand; the API is the contract.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { Readable } from 'node:stream';
import { Command, Option } from 'commander';
import pc from 'picocolors';
import * as tar from 'tar';
import { ActionsApiError, type ActionsClient } from './actions-client.js';
import {
  client,
  fail,
  output,
  parseInputs,
  safeTerm,
  usageErrorOutput,
  type CommonOpts,
} from './actions.js';
import {
  clearCurrentInstance,
  dirKey,
  isUuid,
  orgKey,
  readFileCurrent,
  resolveInstanceId,
  setCurrentInstance,
  shortId,
} from './current-instance.js';
import { formatMoney, formatRateAllUnits, formatUsd, formatUsdPer, rateAllUnits } from './rate-display.js';
import { parseMaxPrice, registerSettingsCommands } from './settings.js';
import { registerBillingCommands } from './sandbox-billing.js';
import { syncOnce, sourceFilter, type SyncPlan } from './sync.js';
import { localTree } from './sync-fs.js';
import { creationClient } from './onboarding.js';
import { registerSandboxAgentCommands } from './sandbox-agents.js';
import { addGroupFlags, createGroup, groupFields, printGroup, printGroupNextSteps, registerGroupCommands, type GroupFlagOpts } from './groups.js';
import { execute, execCommand, execTimeout, type ExecOpts } from './exec.js';
import { checkLifetime, checkTimeoutCoversMinimum, formatDuration, parseDuration, parseTimeoutMs } from './lifetime.js';
import { PAUSE_HELP, parsePauseMode, pauseLines, printPause, printResume, runsUntil, type PauseResponse, type ResumeResponse } from './pause.js';
import { parseConnectionFlag, registerConnectionsCommand, registerTemplatesCommand, resolveScriptInput } from './templates-connections.js';
import { registerBackupsCommand, registerSandboxDirectOpsCommands } from './sandbox-ops.js';
import { OS_HELP, parseOs } from './os.js';
import { canonicalPlatformSize, parsePlatformSize, PLATFORM_SIZE_SPELLINGS, PLATFORM_SIZES, SIZE_EXACT_HELP } from './sizes.js';

// ─── Wire types (mirror benchmarks-platform lib/sandboxes) ──────────────────
// The definitions moved to @computesdk/platform in cli 2.x — re-exported here
// for one release so the CLI's public names don't change.
export type {
  CommandResult,
  FileEntry,
  PathView,
  SandboxCost,
  SandboxDetail,
  SandboxProcess,
  SandboxProcessStatus,
  SandboxSnapshot,
  SandboxSummary,
} from '@computesdk/platform';
import type {
  PathView,
  SandboxDetail,
  SandboxPlan,
  SandboxProcess,
  SandboxProcessStatus,
  SandboxSnapshot,
  SandboxSummary,
} from '@computesdk/platform';
import { settleDryRunResponse } from '@computesdk/platform';

/** POSIX single-quote: argv survives intact through the remote `sh -lc`. */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

// ─── Rendering ───────────────────────────────────────────────────────────────

/** `$0.12/h` — the compact one-unit rate the instance line shows. */
function shortRate(rate: { usd: number; per: string }): string {
  return `${formatUsd(rateAllUnits(rate).perHour)}/h`;
}

/**
 * Who the sandbox runs under: a ComputeSDK managed account (billed from
 * prepaid credit) or the org's own BYOK key (billed by the provider).
 */
export function placementLane(source: string | undefined): string {
  if (source === 'house') return 'managed';
  if (source === 'own-key') return 'BYOK';
  return source === undefined ? '—' : safeTerm(source);
}

/** Where a placement's compute is billed. */
function billedBy(source: string | undefined, provider: string): string {
  if (source === 'house') return 'billed from your ComputeSDK credit';
  if (source === 'own-key') return `billed by ${provider} to your account`;
  return 'billed from your ComputeSDK credit';
}

/** `2026-10-27 14:02` — a timestamp in the viewer's local time. */
function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return safeTerm(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The default instance view: one line of ID, status, provider, size and
 * rate, plus a label line when one is set. `--verbose` adds everything the
 * old output printed (providerSandboxId, image, full placement, command
 * count, attach). `attach` never leaves `--json`.
 */
function printSandbox(s: SandboxSummary, verbose = false): void {
  const p = s.placement;
  console.log(
    `${pc.cyan(s.id)}  ${s.status}  ${p?.box?.provider ?? s.provider ?? '—'} · ${placementLane(p?.source)}${s.os === 'macos' ? ' · macOS' : s.os === 'windows' ? ' · Windows' : ''}  ${p?.size ?? '—'}  ${p ? shortRate(p.rate) : '—'}`,
  );
  if (s.label) {
    console.log(`  label: ${s.label}   created: ${formatLocalTime(s.createdAt)}`);
  }
  if (s.destroyError) console.log(`  destroyError: ${pc.red(s.destroyError)}`);
  for (const line of pauseLines(s, formatLocalTime)) console.log(line);
  if (!verbose) return;
  console.log(`  providerSandboxId: ${s.providerSandboxId ?? '—'}   commands: ${s.commandCount}${s.os === undefined ? '' : `   os: ${s.os}`}`);
  if (s.image !== undefined) {
    console.log(`  image: ${s.image ?? '—'}${s.requestedImage !== null && s.requestedImage !== s.image ? `  ${pc.dim(`(requested: ${s.requestedImage})`)}` : ''}`);
  }
  if (p) {
    const box = p.box
      ? ` / ${p.box.sizeName ?? 'custom'}${p.box.resources ? ` (${p.box.resources.cpus ?? '?'} vCPU / ${p.box.resources.memoryMb ?? '?'} MB)` : ''}`
      : '';
    const provider = p.box?.provider ?? s.provider ?? 'the provider';
    console.log(
      `  placement: ${placementLane(p.source)}${box}   rate: ${formatUsdPer(p.rate)}   ${pc.dim(billedBy(p.source, provider))}`,
    );
  }
  const attach = 'attach' in s ? (s as SandboxDetail).attach : undefined;
  if (attach !== undefined) {
    console.log(
      attach === null
        ? '  attach: none (managed account or platform provider — drive it through ComputeSDK)'
        : `  attach: ${attach.provider} / ${attach.providerSandboxId}${attach.region ? ` (${attach.region})` : ''}`,
    );
  }
}

/** The GET /sandboxes/quote payload — mirrors SandboxQuote on the platform. */
interface SandboxQuoteWire {
  ok: boolean;
  reason?: string;
  providerOrder: string[];
  orderType: 'market' | 'limit';
  placement?: {
    source: 'house' | 'own-key' | 'market';
    provider: string;
    region: string | null;
    size: string | null;
    box?: {
      provider: string;
      sizeName: string | null;
      resources?: { cpus: number | null; memoryMb: number | null; ephemeralDiskMb: number | null };
    };
  };
  rate?: { usd: number; per: string };
  rateUsd?: { perSecond: number; perMinute: number; perHour: number };
  maxPrice?: { usd: number; per: string };
  estimatedCostUsd?: number;
  marketCapUsdPerHour?: number;
  protectionLimitUsdPerHour?: number;
  cheapestLiveUsdPerHour?: number;
  referenceUsdPerHour?: number;
  liveAskDepth?: number;
  creditBalanceUsd: number;
  requiredHoldUsd?: number;
  topUpPath?: string;
  houseSpread?: SandboxPlan['houseSpread'];
  /** `exact` when the quote held the size to its exact shape. */
  sizeMatch?: 'minimum' | 'exact';
  /** Set when the pick boots a bigger shape than the size (a size is a minimum without --size-exact). */
  sizeNote?: string;
}


const usdAmount = (n: number | undefined): string => (n === undefined ? '—' : formatMoney(n));

/** A walk entry as people read it: `daytona (managed)`, `e2b (BYOK)`. */
function walkEntry(raw: string): string {
  const entry = safeTerm(raw);
  if (entry.startsWith('managed/')) return `${entry.slice('managed/'.length)} (managed)`;
  if (entry === 'market' || entry.startsWith('market:')) return entry;
  return `${entry} (BYOK)`;
}

/**
 * How a shared strategy (auto, cheapest) spreads creates across managed
 * accounts: the walk shows the ranking, and each create draws by weight.
 */
function spreadLine(spread: NonNullable<SandboxPlan['houseSpread']>): string {
  const shares = spread.accounts.map((a) => `${safeTerm(a.provider)}${a.region ? ` (${safeTerm(a.region)})` : ''} ${Math.round(a.share * 100)}%${a.rate ? ` at ${shortRate(a.rate)}` : ''}`).join(', ');
  return `each create picks a managed account by weight (${safeTerm(spread.strategy)}): ${shares}`;
}

/** Why a quote or dry-run plan can't place, in the caller's terms. */
function quoteRefusal(q: { reason?: string; requiredHoldUsd?: number; creditBalanceUsd: number }): string {
  switch (q.reason) {
    case 'insufficient_credits':
      return `not enough ComputeSDK credit for the hold (need ${usdAmount(q.requiredHoldUsd)}, have ${usdAmount(q.creditBalanceUsd)})`;
    case 'no_provider_configured':
      return 'nothing in the router can place this size: no live managed account prices it, and no BYOK key covers it';
    case 'no_market_capacity':
      return 'no market seller has capacity at this size and price (no_market_capacity)';
    case 'api_key_spend_limit':
      return "this API key's spend limit doesn't cover the hold (api_key_spend_limit)";
    case 'provider_resources_unavailable':
      return "the provider can't supply the requested resources (provider_resources_unavailable)";
    default:
      return q.reason === undefined ? 'nothing in the router can place it' : safeTerm(q.reason);
  }
}

/**
 * Where a create would land and what it would cost: the provider and whether
 * it's a managed account (billed from credit, with a hold) or your BYOK key
 * (billed by the provider), the rate, and the router's walk.
 */
function printQuote(q: SandboxQuoteWire, timeoutMs?: string): void {
  const row = (label: string, value: string) => console.log(`${label.padEnd(10)} ${value}`);
  if (!q.ok || !q.placement) {
    row('Lands on', pc.red(`nowhere — ${quoteRefusal(q)}`));
    if (q.reason === 'insufficient_credits' && q.topUpPath) row('Top up', safeTerm(q.topUpPath));
  } else {
    const p = q.placement;
    const provider = safeTerm(p.box?.provider ?? p.provider);
    row('Lands on', `${provider} · ${placementLane(p.source)} · ${safeTerm(p.size ?? p.box?.sizeName ?? 'custom size')}`);
    row('Rate', q.rateUsd ? formatRateAllUnits(q.rateUsd) : q.rate ? formatUsdPer(q.rate) : '—');
    if (q.sizeNote) row('Size', pc.yellow(safeTerm(q.sizeNote)));
    else if (q.sizeMatch === 'exact') row('Size', 'exact shape');
    if (p.source === 'own-key') {
      row('Billing', `billed by ${provider} to your account`);
    } else if (q.requiredHoldUsd !== undefined) {
      const timeout = timeoutMs !== undefined ? ` for ${formatDuration(Number(timeoutMs))}` : ' for the timeout';
      row('Billing', `from your ComputeSDK credit: ${usdAmount(q.requiredHoldUsd)} held${timeout}, settled at actual runtime (balance ${usdAmount(q.creditBalanceUsd)})`);
    } else {
      // No hold quoted: the estimate is just that.
      row('Billing', `from your ComputeSDK credit (balance ${usdAmount(q.creditBalanceUsd)})`);
      if (q.estimatedCostUsd !== undefined) row('Estimate', usdAmount(q.estimatedCostUsd));
    }
  }
  row('Tries', q.providerOrder.map(walkEntry).join(' → ') || '—');
  if (q.houseSpread) row('Spread', spreadLine(q.houseSpread));
}

const PLAN_ACCOUNT: Record<SandboxPlan['walk'][number]['account'], string> = {
  'own-key': 'BYOK',
  house: 'managed',
  market: 'market',
};

/**
 * A dry-run create's plan: where it would land and how it's billed, the
 * router's walk with each entry's verdict, cooling providers, warm-pool
 * eligibility and any idempotent replay. Says outright that nothing was created.
 */
function printPlan(plan: SandboxPlan, timeoutMs?: string): void {
  const row = (label: string, value: string) => console.log(`${label.padEnd(10)} ${value}`);
  if (!plan.ok || !plan.placement) {
    row('Would land', pc.red(`nowhere — ${quoteRefusal(plan)}`));
    if (plan.reason === 'insufficient_credits' && plan.topUpPath) row('Top up', safeTerm(plan.topUpPath));
  } else {
    const p = plan.placement;
    const provider = safeTerm(p.box?.provider ?? p.provider);
    const region = p.region ? ` (${safeTerm(p.region)})` : '';
    row('Would land', `${provider}${region} · ${placementLane(p.source)} · ${safeTerm(p.size ?? p.box?.sizeName ?? 'custom size')}`);
    row('Rate', plan.rate ? formatUsdPer(plan.rate) : '—');
    if (p.source === 'own-key') {
      row('Billing', `billed by ${provider} to your account`);
    } else if (plan.requiredHoldUsd !== undefined) {
      const timeout = timeoutMs !== undefined ? ` for ${formatDuration(Number(timeoutMs))}` : ' for the timeout';
      row('Billing', `from your ComputeSDK credit: ${usdAmount(plan.requiredHoldUsd)} held${timeout} of your ${usdAmount(plan.creditBalanceUsd)} balance`);
    } else {
      row('Billing', `from your ComputeSDK credit (balance ${usdAmount(plan.creditBalanceUsd)})`);
    }
    if (plan.estimatedCostUsd !== undefined) row('Estimate', usdAmount(plan.estimatedCostUsd));
  }
  if (plan.maxPrice) row('Max price', `${formatUsdPer(plan.maxPrice)} (${safeTerm(plan.orderType)} order)`);
  if (plan.walk.length > 0) {
    console.log('Walk');
    const entries = plan.walk.map((w) => safeTerm(w.entry));
    const width = Math.max(...entries.map((entry) => entry.length));
    plan.walk.forEach((w, i) => {
      const verdict = w.verdict === 'places' ? pc.green(w.verdict) : w.verdict === 'skipped' ? pc.dim(w.verdict) : pc.yellow(safeTerm(w.verdict));
      const region = w.region ? ` ${safeTerm(w.region)}` : '';
      const account = Object.prototype.hasOwnProperty.call(PLAN_ACCOUNT, w.account) ? PLAN_ACCOUNT[w.account] : safeTerm(w.account);
      console.log(`  ${entries[i]!.padEnd(width)}  ${account.padEnd(7)}  ${verdict}${region}${w.reason ? pc.dim(` — ${safeTerm(w.reason)}`) : ''}`);
    });
  } else {
    row('Tries', plan.providerOrder.map(walkEntry).join(' → ') || '—');
  }
  if (plan.houseSpread) row('Spread', spreadLine(plan.houseSpread));
  if (plan.cooling.length > 0) row('Cooling', plan.cooling.map(safeTerm).join(', '));
  row('Pool', plan.pool.eligible ? `eligible (${plan.pool.banked} banked)` : 'not eligible');
  if (plan.replay) {
    row('Replay', `this idempotency key already created ${safeTerm(plan.replay.sandboxId)} (${safeTerm(plan.replay.status)}); a create would return it`);
  }
  console.log(pc.dim('Dry run: nothing was created.'));
}

function printProcess(p: SandboxProcess | SandboxProcessStatus): void {
  const exit = p.status === 'exited' ? `exit=${p.exitCode ?? '?'}${p.signal ? ` (${p.signal})` : ''}` : '';
  const stdin = p.stdin && p.status === 'running' ? '  [stdin open]' : '';
  console.log(`${pc.cyan(p.jobId)}  ${p.status}${exit ? '  ' + exit : ''}${stdin}  ${p.command}`);
}

function printSnapshot(s: SandboxSnapshot): void {
  const state = s.deletedAt !== null ? `  ${pc.dim(`(deleted ${s.deletedAt})`)}` : '';
  console.log(`${pc.cyan(s.id)}  ${s.providerSnapshotId}${state}`);
  console.log(
    `  provider: ${s.provider}${s.region ? ` (${s.region})` : ''}   label: ${s.label ?? '—'}   created: ${s.createdAt}${s.expiresAt ? `   expires: ${s.expiresAt}` : ''}`,
  );
}

/** `POST /api/v1/sandboxes/{id}/extend`. */
interface ExtendResponse {
  sandbox: SandboxDetail;
  hold: { addedUsd: number; heldUsd: number } | null;
}

/** When the instance now ends, and the credit a managed one reserved for it. */
function printExtend({ sandbox, hold }: ExtendResponse, requestedMs?: number): void {
  const timeoutMs = sandbox.timeoutMs;
  if (timeoutMs === null) {
    console.log(`${pc.cyan(sandbox.id)}  extended`);
    return;
  }
  // Paused time doesn't count toward the timeout, so the deadline moves by it.
  const ends = runsUntil(sandbox);
  const lifetime = pc.dim(`(${formatDuration(timeoutMs)} of running time)`);
  console.log(`${pc.cyan(sandbox.id)}  ${ends ? `runs until ${formatLocalTime(ends)}` : 'extended'}  ${lifetime}`);
  // A paid extend always reserves something, so addedUsd 0 is the no-op
  // (including a retry of the same --to); own-key (hold null) can't tell.
  if (requestedMs !== undefined && (timeoutMs > requestedMs || hold?.addedUsd === 0)) {
    console.log(`  unchanged: it already runs at least ${formatDuration(requestedMs)} in total`);
    return;
  }
  if (hold) {
    console.log(`  held ${formatUsd(hold.addedUsd)} more from your credit (${formatUsd(hold.heldUsd)} held in total)`);
  }
}

// ─── Commands ────────────────────────────────────────────────────────────────

interface LeadOptSpec {
  /** Accepted spellings, e.g. ['-e', '--env']. */
  aliases: string[];
  /** Commander-style camelCase key merged into the parsed options. */
  key: string;
  /** 'bool' takes no value; 'value' takes one; 'repeat' collects repeated values. */
  flag: 'bool' | 'value' | 'repeat';
}

const AUTH_LEAD_OPTS: LeadOptSpec[] = [
  { aliases: ['--api-key'], key: 'apiKey', flag: 'value' },
  { aliases: ['--base-url'], key: 'baseUrl', flag: 'value' },
  { aliases: ['--allow-untrusted-host'], key: 'allowUntrustedHost', flag: 'bool' },
  { aliases: ['--org'], key: 'org', flag: 'value' },
  { aliases: ['--json'], key: 'json', flag: 'bool' },
];

const COMMAND_LEAD_OPTS: LeadOptSpec[] = [
  ...AUTH_LEAD_OPTS,
  { aliases: ['--cwd'], key: 'cwd', flag: 'value' },
  { aliases: ['-e', '--env'], key: 'env', flag: 'repeat' },
  { aliases: ['--timeout-ms'], key: 'timeoutMs', flag: 'value' },
];

const EXEC_LEAD_OPTS: LeadOptSpec[] = [
  ...COMMAND_LEAD_OPTS,
  { aliases: ['--timeout'], key: 'timeout', flag: 'value' },
  { aliases: ['--stream'], key: 'stream', flag: 'bool' },
  { aliases: ['-d', '--detach'], key: 'detach', flag: 'bool' },
];

const SPAWN_LEAD_OPTS: LeadOptSpec[] = [
  ...AUTH_LEAD_OPTS,
  { aliases: ['-q', '--quiet'], key: 'quiet', flag: 'bool' },
  { aliases: ['--cwd'], key: 'cwd', flag: 'value' },
  { aliases: ['-e', '--env'], key: 'env', flag: 'repeat' },
  { aliases: ['--stdin'], key: 'stdin', flag: 'bool' },
];

const SERVE_LEAD_OPTS: LeadOptSpec[] = [
  ...SPAWN_LEAD_OPTS,
  { aliases: ['--port'], key: 'port', flag: 'value' },
  { aliases: ['--timeout-ms'], key: 'timeoutMs', flag: 'value' },
];

/**
 * `exec`/`spawn` run under `.passThroughOptions()`: everything after
 * `<sandboxId>` arrives in the variadic `<command...>` untouched, so a flag
 * like `uname -a` or `node -e …` reaches the sandbox instead of being eaten
 * as a CLI option. CLI options still parse when placed *before* the sandbox
 * id; this helper additionally accepts them between the id and the command —
 * parse leading known options, stop at the first non-option word or `--`.
 */
export function takeLeadingOptions(
  argv: string[],
  specs: LeadOptSpec[],
): { command: string[]; inline: Record<string, string | string[] | true> } {
  const byAlias = new Map<string, LeadOptSpec>();
  for (const spec of specs) for (const alias of spec.aliases) byAlias.set(alias, spec);
  const inline: Record<string, string | string[] | true> = {};
  let i = 0;
  for (; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      i++;
      break;
    }
    if (!token.startsWith('-') || token === '-') break;
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    let spec = byAlias.get(flag);
    // Attached short-option value, e.g. `-eFOO=bar` (commander accepts the
    // same form before the sandbox id).
    let attached: string | undefined;
    if (!spec && !flag.startsWith('--') && flag.length > 2) {
      const shortSpec = byAlias.get(flag.slice(0, 2));
      if (shortSpec && shortSpec.flag !== 'bool') {
        spec = shortSpec;
        attached = flag.slice(2);
        if (attached.startsWith('=')) attached = attached.slice(1);
        if (eq !== -1) attached += token.slice(eq);
      }
    }
    if (!spec) {
      throw new Error(
        `unknown option '${flag}' — pass CLI options before the command, or use -- to separate them`,
      );
    }
    if (spec.flag === 'bool') {
      if (eq !== -1) throw new Error(`option '${flag}' takes no value`);
      inline[spec.key] = true;
    } else {
      const value = attached ?? (eq !== -1 ? token.slice(eq + 1) : argv[++i]);
      if (value === undefined) throw new Error(`option '${flag}' requires a value`);
      if (spec.flag === 'repeat') {
        ((inline[spec.key] ??= []) as string[]).push(value);
      } else {
        inline[spec.key] = value;
      }
    }
  }
  return { command: argv.slice(i), inline };
}

function mergeLeadOpts<T>(opts: T, inline: Record<string, string | string[] | true>): T {
  const merged = { ...opts } as Record<string, unknown>;
  for (const [key, value] of Object.entries(inline)) {
    if (Array.isArray(value)) {
      merged[key] = [...((merged[key] as string[] | undefined) ?? []), ...value];
    } else {
      merged[key] = value;
    }
  }
  return merged as T;
}

// ─── Output modes and current-instance resolution ────────────────────────────

type QuietOpts = CommonOpts & { quiet?: boolean; verbose?: boolean; browser?: boolean };

/** `--quiet` and `--json` together is a usage error. */
function checkQuietJson(opts: QuietOpts): void {
  if (opts.quiet && opts.json) throw new Error('--quiet and --json cannot be combined');
}

/** --quiet prints only `quietLine(data)`; otherwise the --json/human path. */
function emitResult<T>(
  opts: QuietOpts,
  data: T,
  quietLine: (d: T) => string,
  render: (d: T) => void,
): void {
  if (opts.quiet) {
    console.log(quietLine(data));
    return;
  }
  output(opts, data, render);
}

const NO_INSTANCE_HINT =
  'No sandbox selected. Run `compute new`, pass an ID, or run `compute use <id>`.';

interface ResolvedSandbox {
  id: string;
  /** Clears the stored pick when the API proves it stale (404), and says so. */
  clearStale: (error: unknown) => void;
}

/**
 * Resolves the instance a command runs on: explicit UUID > COMPUTE_INSTANCE >
 * this directory's stored pick. When the pick was implicit a dim line names
 * it on stderr so a human sees which box the command hit (silent in
 * --json/--quiet so scripts stay clean).
 */
function resolveSandbox(argId: string | undefined, opts: QuietOpts): ResolvedSandbox {
  const r = resolveInstanceId(argId, opts);
  if (!r) throw new Error(NO_INSTANCE_HINT);
  if (r.source !== 'argument' && !opts.json && !opts.quiet) {
    console.error(
      pc.dim(
        `instance ${shortId(r.id)} (${r.source === 'env' ? 'COMPUTE_INSTANCE' : `current for ${r.dir}`})`,
      ),
    );
  }
  const org = orgKey(opts);
  return {
    id: r.id,
    clearStale: (error) => {
      if (
        r.source === 'file' &&
        error instanceof ActionsApiError &&
        error.status === 404 &&
        readFileCurrent(org) === r.id
      ) {
        clearCurrentInstance(org);
        console.error(pc.dim(`cleared stale current instance ${shortId(r.id)}`));
      }
    },
  };
}

/** The positional-id rule: only a UUID may occupy the `[sandboxId]` slot. */
function requireUuidOrImplicit(argId: string | undefined, opts: QuietOpts): ResolvedSandbox {
  if (argId !== undefined && !isUuid(argId)) {
    throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
  }
  return resolveSandbox(argId, opts);
}

/**
 * `[resourceOrSandboxId] [resourceId]` commands (logs/wait/kill/stdin/
 * close-stdin/snapshot-delete): one positional is the resource on the
 * implicit instance — UUID-shaped or not; two positionals are always
 * `<sandboxId> <resourceId>`.
 */
function resolveTwoArgTarget(
  argId: string | undefined,
  resourceId: string | undefined,
  opts: QuietOpts,
  label: string,
): { resolved: ResolvedSandbox; resource: string } {
  if (resourceId === undefined) {
    if (argId === undefined) throw new Error(`missing ${label}`);
    return { resolved: resolveSandbox(undefined, opts), resource: argId };
  }
  if (argId !== undefined && !isUuid(argId)) {
    throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
  }
  return { resolved: resolveSandbox(argId, opts), resource: resourceId };
}

// ─── create/run shared flags ─────────────────────────────────────────────────

/** The create options `create` and `run` share — declared once. */
function addCreateFlags(c: Command): Command {
  return c
    .option('--provider <names>', 'place only on these providers, through your router (its BYOK mode and order), e.g. daytona or daytona,e2b')
    .option('--byok', 'use only your own keys for this create')
    .option('--managed', 'use only ComputeSDK managed accounts for this create')
    .option('--strategy <strategy>', 'order managed accounts for this create: auto (recommended), cheapest, or custom (your saved order)')
    .option('--ignore <names>', 'never place on these providers for this create, e.g. e2b or e2b,modal')
    // Pre-router: walk exactly these BYOK providers. --provider + --byok covers it.
    .addOption(new Option('--order <providers>').hideHelp())
    .option('--size <size>', `platform size, either spelling: ${PLATFORM_SIZE_SPELLINGS}. ${'Linux defaults to medium; a Mac (--os macos) comes in large and up, and no --size gets each provider\'s smallest Mac'}`)
    .option('--size-exact', SIZE_EXACT_HELP)
    .option('--os <os>', OS_HELP)
    .option('--region <regions>', REGION_HELP)
    .addOption(new Option('--region-class <areas>').hideHelp())
    .option('--region-prefer', REGION_PREFER_HELP)
    .addOption(new Option('--region-only').hideHelp())
    .option('--label <label>', 'label for the sandbox')
    .option('--image <image>', 'container image to boot')
    .option('--snapshot-id <id>', 'provider snapshot to resume')
    .option('--cpus <n>', 'CPU cores (raw resources — mutually exclusive with --size)')
    .option('--memory-mb <n>', 'memory in MB (raw resources)')
    .option('--disk-mb <n>', 'ephemeral disk in MB (raw resources)')
    .addOption(new Option('--max-price <usd/unit>').hideHelp())
    .addOption(new Option('--max-price-per <unit>').hideHelp())
    .addOption(new Option('--market').hideHelp())
    .addOption(new Option('--order-type <type>').hideHelp())
    .option('--timeout-ms <ms>', 'sandbox timeout: ms, or a duration like 2h (provider minimums apply, e.g. blaxel ≥5m)')
    .option('--min-lifetime <duration>', MIN_LIFETIME_HELP)
    .option('--pause <files|memory>', PAUSE_HELP)
    .option('--template <id-or-slug>', 'sandbox template id or slug (e.g. claude-code, pi, or an org template)')
    .option('--module <id>', 'software module to compose into the sandbox (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
    .option('--connection <id[:model]>', 'org model gateway connection to wire (repeatable, e.g. openrouter or anthropic:claude-sonnet-4-6)', (v, a: string[]) => a.concat(v), [] as string[])
    .option('--repo <owner/repo>', 'connected GitHub repository to clone and authorize (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
    .option('--prompt <text>', 'initial prompt to launch automatically with the installed coding agent module')
    .option('--setup-script <script>', 'shell script run once during setup (prefix with @ to read from a file)')
    .option('--secret <name>', 'vault secret name to inject (repeatable)', (v, a: string[]) => a.concat(v), [] as string[]);
}

interface CreateFlagOpts {
  order?: string; provider?: string; byok?: boolean; managed?: boolean; strategy?: string; ignore?: string; label?: string; image?: string; snapshotId?: string;
  size?: string; sizeExact?: boolean; cpus?: string; memoryMb?: string; diskMb?: string; timeoutMs?: string; minLifetime?: string; pause?: string;
  os?: string; region?: string; regionClass?: string; regionOnly?: boolean; regionPrefer?: boolean;
  maxPrice?: string; maxPricePer?: string; market?: boolean; orderType?: string;
  template?: string; module?: string[]; connection?: string[]; repo?: string[]; prompt?: string; setupScript?: string;
  secret?: string[];
}

const MIN_LIFETIME_HELP = 'place only on providers that keep a sandbox running at least this long, e.g. 72h (also the timeout when --timeout-ms is omitted)';

const REGION_HELP = 'standard areas to place in, in order: us, us-east, us-central, us-south, us-west (e.g. us-west,us-east); fails if none fits unless --region-prefer; with one --provider, also its own region id (e.g. sfo1); default: your router\'s region rules';
const REGION_PREFER_HELP = 'try the --region areas first, then place anywhere if none fits';
const REGION_AREAS = ['us', 'us-east', 'us-central', 'us-south', 'us-west'];

type RegionOpts = { region?: string; regionClass?: string; regionOnly?: boolean; regionPrefer?: boolean; provider?: string };

/**
 * `--region us-west,us-east` (+ `--region-prefer`) → the API's `region` areas and
 * `regionMode` (the API defaults to `only`; `--region-only` is the old flag for it). `--region sfo1` with one `--provider vercel` → that provider's
 * own region id, so `provider` names it exactly. `--region-class` is the old
 * name. No flag → no region fields, so the router's rules apply.
 */
function regionFields(opts: RegionOpts): { region?: string[] | string; regionMode?: 'only' | 'prefer'; provider?: string } {
  if (opts.region !== undefined && opts.regionClass !== undefined) throw new Error('--region-class is the old name of --region; pass one.');
  if (opts.regionOnly && opts.regionPrefer) throw new Error('--region-only and --region-prefer are opposites; pass one.');
  const modeFlag = opts.regionPrefer ? '--region-prefer' : '--region-only';
  const mode = opts.regionPrefer ? 'prefer' as const : opts.regionOnly ? 'only' as const : undefined;
  const raw = opts.region ?? opts.regionClass;
  if (raw === undefined) {
    if (mode !== undefined) throw new Error(`${modeFlag} needs --region.`);
    return {};
  }
  const regions = raw.split(',').map((region) => region.trim()).filter(Boolean);
  if (regions.length === 0) throw new Error(`--region "${raw}" names no regions.`);
  const lowered = regions.map((region) => region.toLowerCase());
  if (lowered.every((area) => REGION_AREAS.includes(area))) {
    return { region: lowered, ...(mode === undefined ? {} : { regionMode: mode }) };
  }
  const areas = REGION_AREAS.join(', ');
  if (regions.length > 1) throw new Error(`A --region list takes standard areas only: ${areas}.`);
  const providers = opts.provider === undefined ? [] : providerNames(opts.provider);
  if (providers.length !== 1) {
    throw new Error(`--region ${regions[0]} isn't a standard area (${areas}); a provider's own region id needs exactly one --provider.`);
  }
  if (mode !== undefined) throw new Error(`${modeFlag} applies to standard areas, not a provider's own region id.`);
  return { region: regions[0], provider: providers[0] };
}

/**
 * The same fields as `GET /api/v1/sandboxes/quote` query params. A provider's
 * own region id names that provider exactly (`provider`, with `--byok`/`--managed`
 * as its `credentialSource`) instead of narrowing the router (`only`).
 */
function regionParams(opts: RegionOpts & { byok?: boolean; managed?: boolean }): Record<string, string | undefined> {
  const fields = regionFields(opts);
  const mode = accountMode(opts);
  return {
    only: opts.provider === undefined || fields.provider !== undefined ? undefined : providerNames(opts.provider).join(','),
    byok: fields.provider === undefined ? mode : undefined,
    ...(fields.provider === undefined ? {} : { provider: fields.provider, credentialSource: credentialSource(mode) }),
    ...(fields.region === undefined ? {} : { region: Array.isArray(fields.region) ? fields.region.join(',') : fields.region }),
    ...(fields.regionMode === undefined ? {} : { regionMode: fields.regionMode }),
  };
}

/** `--byok` / `--managed` for one exact provider: its key, or the managed account. */
function credentialSource(mode: 'only' | 'off' | undefined): 'byok' | 'house' | undefined {
  return mode === 'only' ? 'byok' : mode === 'off' ? 'house' : undefined;
}

/** `--provider daytona,e2b` → ['daytona', 'e2b']; empty is a usage error. */
function providerNames(value: string, flag = '--provider'): string[] {
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) throw new Error(`${flag} "${value}" names no providers.`);
  return names;
}

const STRATEGIES = ['auto', 'cheapest', 'custom'] as const;
/** `auto`'s old name, still accepted. */
const LEGACY_STRATEGY = 'computesdk';

/** `--strategy` and `--ignore`: one-off router overrides, checked before any request. */
function routerOverrides(opts: RegionOpts & { strategy?: string; ignore?: string; order?: string; byok?: boolean }): { strategy?: string; ignore?: string[] } {
  const out: { strategy?: string; ignore?: string[] } = {};
  if (opts.strategy !== undefined) {
    if (opts.strategy !== LEGACY_STRATEGY && !(STRATEGIES as readonly string[]).includes(opts.strategy)) {
      throw new Error(`--strategy must be one of ${STRATEGIES.join(', ')}`);
    }
    out.strategy = opts.strategy;
  }
  if (opts.ignore !== undefined) out.ignore = providerNames(opts.ignore, '--ignore');
  if (opts.order && (out.strategy || out.ignore)) throw new Error('--strategy/--ignore apply to your router; --order skips it.');
  if (opts.byok && out.strategy) throw new Error('--strategy orders managed accounts; --byok uses only your own keys.');
  if ((out.strategy || out.ignore) && regionFields(opts).provider !== undefined) {
    throw new Error("--strategy/--ignore apply to your router; a provider's own --region id names one provider exactly.");
  }
  return out;
}

/** The quote's query form of `routerOverrides`. */
function overrideParams(opts: RegionOpts & { strategy?: string; ignore?: string; order?: string; byok?: boolean }): Record<string, string | undefined> {
  const { strategy, ignore } = routerOverrides(opts);
  return { strategy, ignore: ignore?.join(',') };
}

/** `--byok` → the router's BYOK mode "only"; `--managed` → "off"; neither → the router's own. */
function accountMode(opts: { byok?: boolean; managed?: boolean }): 'only' | 'off' | undefined {
  if (opts.byok && opts.managed) throw new Error('--byok and --managed are mutually exclusive.');
  return opts.byok ? 'only' : opts.managed ? 'off' : undefined;
}

/** `--pause memory` as the quote's `requirePause` query param. */
function pauseParam(value: string | undefined): string | undefined {
  return value === undefined ? undefined : parsePauseMode(value, '--pause');
}

/** `--min-lifetime 72h` as the quote's `minLifetimeMs` query param. */
function minLifetimeParam(value: string | undefined): string | undefined {
  return value === undefined ? undefined : String(parseDuration(value, '--min-lifetime'));
}

/**
 * The timeout the platform will give the sandbox, as `--timeout-ms` text:
 * the flag, else `--min-lifetime` (an omitted timeout is set to it).
 */
function requestedTimeoutMs(opts: { timeoutMs?: string; minLifetime?: string }): string | undefined {
  return timeoutParam(opts) ?? minLifetimeParam(opts.minLifetime);
}

/** `--timeout-ms` checked (and `2h` turned into ms) for a quote's query, alongside `--min-lifetime`. */
function timeoutParam(opts: { timeoutMs?: string; minLifetime?: string }): string | undefined {
  if (opts.timeoutMs === undefined) return undefined;
  const timeoutMs = parseTimeoutMs(opts.timeoutMs);
  checkTimeoutCoversMinimum(timeoutMs, opts.minLifetime === undefined ? undefined : parseDuration(opts.minLifetime, '--min-lifetime'));
  return String(timeoutMs);
}

/** The POST /api/v1/sandboxes body `create` and `run` share. */
function buildCreateBody(opts: CreateFlagOpts): Record<string, unknown> {
  const resources: Record<string, number> = {};
  if (opts.cpus) resources.cpus = Number(opts.cpus);
  if (opts.memoryMb) resources.memoryMb = Number(opts.memoryMb);
  if (opts.diskMb) resources.ephemeralDiskMb = Number(opts.diskMb);
  const body: Record<string, unknown> = {};
  if (opts.provider && opts.order) {
    throw new Error('--provider narrows your router; --order skips it. Pass one.');
  }
  const { provider, ...region } = regionFields(opts);
  if (provider !== undefined) body.provider = provider;
  else if (opts.provider) body.only = providerNames(opts.provider);
  const mode = accountMode(opts);
  if (mode !== undefined) {
    if (opts.order) throw new Error('--byok/--managed apply to your router; --order skips it.');
    if (provider === undefined) body.byok = mode;
    else body.credentialSource = credentialSource(mode);
  }
  Object.assign(body, routerOverrides(opts));
  if (opts.order) body.providerOrder = opts.order.split(',').map((s) => s.trim());
  if (opts.size) body.size = parsePlatformSize(opts.size);
  if (opts.sizeExact) body.sizeMatch = 'exact';
  const os = parseOs(opts.os);
  if (os !== undefined) body.os = os;
  Object.assign(body, region);
  if (opts.label) body.label = opts.label;
  if (opts.image) body.image = opts.image;
  if (opts.snapshotId) body.snapshotId = opts.snapshotId;
  if (opts.timeoutMs !== undefined) body.timeoutMs = parseTimeoutMs(opts.timeoutMs);
  if (opts.minLifetime !== undefined) body.minLifetimeMs = parseDuration(opts.minLifetime, '--min-lifetime');
  checkTimeoutCoversMinimum(body.timeoutMs as number | undefined, body.minLifetimeMs as number | undefined);
  if (opts.pause !== undefined) body.requirePause = parsePauseMode(opts.pause, '--pause');
  if (opts.template !== undefined) body.template = opts.template;
  if (opts.module && opts.module.length > 0) body.modules = opts.module;
  if (opts.connection && opts.connection.length > 0) body.connections = opts.connection.map(parseConnectionFlag);
  if (opts.repo && opts.repo.length > 0) body.repos = opts.repo;
  if (opts.prompt !== undefined) body.prompt = opts.prompt;
  if (opts.setupScript !== undefined) body.setupScript = resolveScriptInput(opts.setupScript);
  if (opts.secret && opts.secret.length > 0) body.secrets = opts.secret;
  if (Object.keys(resources).length > 0) body.resources = resources;
  const maxPrice = parseMaxPrice(opts.maxPrice, opts.maxPricePer);
  if (maxPrice) body.maxPrice = { usd: maxPrice.usd, per: maxPrice.per };
  if (opts.orderType && opts.market) {
    throw new Error('--market and --order-type are mutually exclusive.');
  }
  if (opts.orderType) body.orderType = opts.orderType;
  if (opts.market) body.orderType = 'market';
  return body;
}

/** Mirrors DEFAULT_SANDBOX_TIMEOUT_MS in benchmarks-platform lib/sandboxes/acquire.ts. */
const PLATFORM_DEFAULT_TIMEOUT_MS = 30 * 60_000;

type ListOpts = {
  status?: string;
  customerOnly?: boolean;
  search?: string;
  sort?: string;
  direction?: string;
  limit?: string;
  cursor?: string;
};

const LIST_SORTS = ['created', 'name', 'cost', 'runtime'];

/** The `GET /api/v1/sandboxes` query for `compute instances list`. */
export function listQuery(opts: ListOpts): Record<string, string | undefined> {
  if (opts.sort !== undefined && !LIST_SORTS.includes(opts.sort)) {
    throw new Error(`--sort must be one of ${LIST_SORTS.join(', ')}`);
  }
  if (opts.direction !== undefined && opts.direction !== 'asc' && opts.direction !== 'desc') {
    throw new Error('--direction must be asc or desc');
  }
  return {
    status: opts.status,
    customerOnly: opts.customerOnly ? 'true' : undefined,
    q: opts.search,
    sort: opts.sort,
    direction: opts.direction,
    limit: opts.limit,
    cursor: opts.cursor,
  };
}

/** GET /api/v1/sandboxes/options. */
interface SandboxOptionsWire {
  byokMode: 'off' | 'first' | 'fallback' | 'only';
  /** How managed rows are ordered, and the size that order is for (absent from older servers). */
  strategy?: 'auto' | 'computesdk' | 'cheapest' | 'custom';
  size?: string;
  options: Array<
    | { account: 'managed'; provider: string; sizes: { name: string; label: string; rate: { usd: number; per: string } | null }[] }
    | { account: 'byok'; provider: string; region: string | null; ready: boolean }
  >;
}

const STRATEGY_LINE: Record<NonNullable<SandboxOptionsWire['strategy']>, string> = {
  auto: "ComputeSDK's order (Sandboxes: weekly composite score)",
  computesdk: "ComputeSDK's order (Sandboxes: weekly composite score)",
  cheapest: 'cheapest first',
  custom: 'your own order',
};

const BYOK_MODE_LINE: Record<SandboxOptionsWire['byokMode'], string> = {
  off: 'managed accounts only',
  first: 'your keys first, then managed accounts',
  fallback: 'managed accounts first, then your keys',
  only: 'your keys only',
};

/**
 * Everything a create can land on, in the router's order: managed accounts
 * with a price per size (billed from credit), BYOK providers (billed by the
 * provider). The first usable row is where a plain `compute new` goes.
 */
function printSandboxOptions(o: SandboxOptionsWire): void {
  if (o.options.length === 0) {
    console.log('Nothing to create on yet: no managed account is live and no BYOK key is set up.');
    return;
  }
  const sizeNames = [...new Set(o.options.flatMap((row) => (row.account === 'managed' ? row.sizes.map((size) => size.name) : [])))]
    .filter((name) => name !== 'default');
  // Smallest first, every platform size (a Mac comes in large, xlarge and 2xlarge); a size this
  // CLI doesn't know yet (one the platform added later) goes after them, never ahead of xsmall.
  const order: readonly string[] = PLATFORM_SIZES;
  const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
  sizeNames.sort((a, b) => rank(a) - rank(b));
  const providerWidth = Math.max(8, ...o.options.map((row) => (row.account === 'byok' && row.region ? `${row.provider}:${row.region}` : row.provider).length));
  const cell = (text: string) => text.padEnd(11);
  console.log(pc.dim(`${'Provider'.padEnd(providerWidth)}  ${'Account'.padEnd(8)}  ${sizeNames.map(cell).join(' ')}`.trimEnd()));
  let first: string | null = null;
  for (const row of o.options) {
    const name = row.account === 'byok' && row.region ? `${row.provider}:${row.region}` : row.provider;
    let detail: string;
    let usable: boolean;
    if (row.account === 'managed') {
      const fixed = row.sizes.length === 1 && row.sizes[0]!.name === 'default';
      usable = row.sizes.some((size) => size.rate !== null);
      detail = fixed
        ? row.sizes[0]!.rate ? `default size ${shortRate(row.sizes[0]!.rate)}` : pc.dim('not priced yet')
        : sizeNames.map((size) => {
            const priced = row.sizes.find((entry) => entry.name === size)?.rate;
            return cell(priced ? shortRate(priced) : '—');
          }).join(' ').trimEnd();
    } else {
      usable = row.ready;
      detail = row.ready ? pc.dim(`billed by ${row.provider} to your account`) : pc.dim('key not tested — compute byok verify ' + row.provider);
    }
    if (usable && first === null) first = row.provider;
    console.log(`${name.padEnd(providerWidth)}  ${(row.account === 'managed' ? 'managed' : 'BYOK').padEnd(8)}  ${detail}`);
  }
  console.log('');
  console.log(`Router: ${BYOK_MODE_LINE[o.byokMode]} (BYOK ${o.byokMode}).`);
  if (o.strategy !== undefined && o.byokMode !== 'only') {
    const size = o.strategy === 'cheapest' && o.size !== undefined ? ` at ${o.size}` : '';
    console.log(`Managed accounts: ${STRATEGY_LINE[o.strategy]}${size} — change with compute sandboxes settings set --routing <auto|cheapest|providers>.`);
  }
  if (first !== null) console.log(pc.dim(`A plain \`compute new\` lands on ${first}. Pick one: compute new --${first} --size <size>`));
}

async function showSandboxOptions(opts: CommonOpts & { os?: string }): Promise<void> {
  // Parsed before the client, so a bad --os fails without a request.
  const os = parseOs(opts.os);
  const c = await client(opts);
  const options = os === undefined
    ? await c.get<SandboxOptionsWire>('/api/v1/sandboxes/options')
    : await c.get<SandboxOptionsWire>('/api/v1/sandboxes/options', { os });
  output(opts, options, printSandboxOptions);
}

/**
 * The `create` flags and action, on `compute sandboxes create` and on the
 * `compute new` shorthand. With `providerShorthand`, the command's operands
 * — `vercel` or an unknown `--vercel` flag, which commander hands over as
 * operands — name providers, as `--provider` does.
 */
function registerCreate(command: Command, { providerShorthand = false }: { providerShorthand?: boolean } = {}): void {
  addGroupFlags(addCreateFlags(command))
    .option('--no-use', 'do not mark the new instance as this directory\'s current instance')
    .option('--no-browser', 'print the sign-in URL instead of opening a browser')
    .option('-q, --quiet', 'print only the new instance ID')
    .option('--verbose', 'print the full instance details')
    .option('--dry-run', 'run every create check and print where it would land and what it would cost, creating nothing (exit 1 if it could not place)')
    .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--json', 'print the raw response');
  if (providerShorthand) {
    command
      .option('--org <slug>', 'organization slug for this command (or $COMPUTE_ORG)')
      .option('--list', 'list what you can create on, with prices, instead of creating (= compute sandboxes options)');
  }
  command
    .action(async (...args: unknown[]) => {
      const operands = providerShorthand ? (args[0] as string[]) : [];
      const opts = args[providerShorthand ? 1 : 0] as QuietOpts & CreateFlagOpts & GroupFlagOpts & { use?: boolean; list?: boolean; dryRun?: boolean };
      try {
        if (opts.list) {
          if (operands.length > 0) throw new Error('--list shows every option; drop the provider names.');
          await showSandboxOptions(opts);
          return;
        }
        checkQuietJson(opts);
        const { providers, project } = splitCreateOperands(operands);
        if (project) await localTree({ root: project }, sourceFilter(project));
        const named = shorthandProviders(providers);
        if (named.length > 0) {
          if (opts.provider) throw new Error('Name providers either as words/flags or with --provider, not both.');
          opts.provider = named.join(',');
        }
        const body = buildCreateBody(opts);
        const group = groupFields(opts);
        if (group) {
          // A group hands back several sandboxes: there's no one to sync a
          // project into, plan, or make this directory's current instance.
          if (project) throw new Error('--count creates several sandboxes; sync a project into each with `compute sync` after.');
          if (opts.dryRun) throw new Error('--dry-run plans one sandbox; drop --count (`compute sandboxes route` shows where it would land).');
          const c = await creationClient(opts);
          if (!opts.json && !opts.quiet) await previewPlacement(c, opts);
          const result = await createGroup(c, body, group);
          emitResult(opts, result, (g) => g.sandboxes.map((s) => safeTerm(s.id)).join('\n'), printGroup);
          if (!opts.json && !opts.quiet) printGroupNextSteps(result);
          // Only ready or partial is a result; failed, or still starting when
          // the wait gave up, must not read as success to a script.
          if (result.state !== 'ready' && result.state !== 'partial') process.exitCode = 1;
          return;
        }
        if (opts.dryRun) {
          if (opts.quiet) throw new Error('--dry-run prints a plan; drop --quiet (use --json for scripts).');
          const c = await creationClient(opts);
          const plan = await settleDryRunResponse(
            await c.post<unknown>('/api/v1/sandboxes', { ...body, dryRun: true }),
            (id) => c.del(`/api/v1/sandboxes/${id}`),
          );
          output(opts, plan, (p) => printPlan(p, requestedTimeoutMs(opts)));
          if (!plan.ok) process.exitCode = 1;
          return;
        }
        const c = await creationClient(opts);
        if (!opts.json && !opts.quiet) await previewPlacement(c, opts);
        const res = await c.post<{ sandbox: SandboxDetail; promptProcessId?: string }>('/api/v1/sandboxes', body);
        let projectSync: SyncPlan | undefined;
        if (project) {
          try {
            projectSync = await syncOnce(c, { local: project }, { id: res.sandbox.id, remote: '/app' }, opts);
          } catch (error) {
            let destroyed = false;
            try {
              const cleanup = await c.del<{ sandbox: SandboxSummary }>(`/api/v1/sandboxes/${res.sandbox.id}`);
              destroyed = cleanup.sandbox.status === 'destroyed';
            } catch { /* include the handle for manual cleanup below */ }
            throw new Error(`Initial sync failed for ${res.sandbox.id}: ${error instanceof Error ? error.message : String(error)}. ` +
              (destroyed ? 'The new sandbox was destroyed.' : `Cleanup unconfirmed; run compute destroy ${res.sandbox.id}.`));
          }
        }
        // Commander stores --no-use as `use: false`.
        if (opts.use !== false) {
          setCurrentInstance(res.sandbox.id, orgKey(opts));
          if (!opts.json && !opts.quiet) {
            console.error(pc.dim(`instance ${shortId(res.sandbox.id)} (current for ${dirKey()})`));
          }
        }
        const detail = {
          ...res.sandbox,
          ...(res.promptProcessId ? { promptProcessId: res.promptProcessId } : {}),
          ...(projectSync?.snapshot ? { syncSnapshot: projectSync.snapshot } : {}),
        };
        emitResult(opts, detail, (s) => s.id, (s) => {
          printSandbox(s, opts.verbose);
          if (s.promptProcessId) {
            const safeId = safeTerm(s.id);
            const safePromptId = safeTerm(s.promptProcessId);
            console.log(`  promptProcessId: ${pc.cyan(safePromptId)}  ${pc.dim(`(follow: compute logs ${safeId} ${safePromptId} -f)`)}`);
          }
          if (s.syncSnapshot) console.log(`Snapshot ${s.syncSnapshot.id} retained until ${s.syncSnapshot.expiresAt}.`);
        });
        if (!opts.json && !opts.quiet) printNextSteps(res.sandbox.id, opts, project ? '/app' : undefined);
      } catch (e) {
        fail(e, opts);
      }
    });
}

/**
 * Before the create (which only returns once the box is up), say where the
 * router will place it: the same quote `compute sandboxes route` prints.
 * It's the router's first choice; if that provider fails at create time the
 * walk moves on, and the created sandbox's line says where it landed. On
 * stderr, and never fatal: a failed quote just skips the line.
 */
async function previewPlacement(c: Awaited<ReturnType<typeof client>>, opts: CreateFlagOpts): Promise<void> {
  // --order and the market flags don't walk the router the quote describes.
  if (opts.order || opts.market || opts.orderType || opts.maxPrice) return;
  const params: Record<string, string | undefined> = {
    size: opts.size === undefined ? undefined : canonicalPlatformSize(opts.size) ?? opts.size,
    sizeMatch: opts.sizeExact ? 'exact' : undefined,
    os: parseOs(opts.os),
    cpus: opts.cpus,
    memoryMb: opts.memoryMb,
    ephemeralDiskMb: opts.diskMb,
    timeoutMs: timeoutParam(opts),
    minLifetimeMs: minLifetimeParam(opts.minLifetime),
    requirePause: pauseParam(opts.pause),
    ...regionParams(opts),
    ...overrideParams(opts),
  };
  let quote: SandboxQuoteWire;
  try {
    quote = (await c.get<{ quote: SandboxQuoteWire }>('/api/v1/sandboxes/quote', params)).quote;
  } catch {
    return; // A preview only; the create below reports any real problem.
  }
  if (!quote.ok || !quote.placement) {
    console.error(pc.dim(`→ the router can't place this: ${quoteRefusal(quote)}`));
    return;
  }
  const p = quote.placement;
  const provider = p.box?.provider ?? p.provider;
  console.error(
    pc.dim(`→ placing on ${provider} · ${placementLane(p.source)} · ${p.size ?? p.box?.sizeName ?? 'custom size'} (${billedBy(p.source, provider)}) …`),
  );
}

/**
 * Suggest commands for the newly selected instance. An explicit ID is needed
 * when --no-use or COMPUTE_INSTANCE prevents it from becoming current.
 * Keep one-off org/base URL flags and leave stdout available to scripts.
 */
function printNextSteps(id: string, opts: { org?: string; baseUrl?: string; use?: boolean }, cwd?: string): void {
  const context = `${opts.org ? ` --org ${opts.org}` : ''}${opts.baseUrl ? ` --base-url ${opts.baseUrl}` : ''}`;
  const target = opts.use === false || (process.env.COMPUTE_INSTANCE && process.env.COMPUTE_INSTANCE !== id) ? ` ${id}` : '';
  const steps: [string, string][] = [
    [`compute exec${target}${context}${cwd ? ` --cwd ${cwd}` : ''} echo hello`, 'run your first command'],
    [`compute list${context}`, 'see your sandboxes'],
    [`compute destroy${target}${context}`, 'stop billing'],
  ];
  const width = Math.max(...steps.map(([command]) => command.length));
  console.error('');
  console.error('Use it:');
  for (const [command, does] of steps) console.error(`  ${command.padEnd(width)}  ${pc.dim(does)}`);
  console.error(pc.dim('It runs and bills until it times out or is destroyed.'));
}

/** Explicit path syntax avoids confusing provider names with local folder names. */
export function splitCreateOperands(operands: string[]): { providers: string[]; project?: string } {
  const index = operands.findIndex((value) => value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../') || path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value));
  if (index === -1) return { providers: operands };
  if (index !== operands.length - 1) throw new Error('Put the local project directory after the providers: compute new e2b ./my-app.');
  return { providers: operands.slice(0, index), project: path.resolve(operands[index]) };
}

/** `['--vercel', 'e2b']` → `['vercel', 'e2b']`; anything else is a usage error. */
function shorthandProviders(operands: string[]): string[] {
  return operands.map((operand) => {
    const name = operand.startsWith('--') ? operand.slice(2) : operand;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new Error(`"${operand}" isn't a provider name — use e.g. \`compute new vercel\` or \`compute new --vercel\`.`);
    }
    return name;
  });
}

export function registerSandboxesCommands(program: Command): void {
  const cmd = program
    .command('instances')
    .alias('sandboxes')
    .alias('sbx')
    .description('Create and drive compute instances through the platform')
    .enablePositionalOptions()
    .configureOutput({ outputError: usageErrorOutput });

  registerCreate(
    cmd
      .command('create')
      .description('Create a sandbox through your Sandboxes router (`compute sandboxes route` shows where it lands)'),
  );

  // `compute new` — the short form of `compute sandboxes create`. Providers
  // narrow the router like --provider, as words or as flags:
  // `compute new vercel` / `compute new --vercel` = `--provider vercel`.
  registerCreate(
    program
      .command('new')
      .description('Create a sandbox; compute new e2b . creates on e2b and syncs a local project to /app')
      .argument('[providersAndPath...]', 'provider names followed by an optional local directory (e.g. e2b ./my-app)')
      .allowUnknownOption()
      .configureOutput({ outputError: usageErrorOutput }),
    { providerShorthand: true },
  );

  registerSandboxOperations(cmd);
  registerGroupCommands(cmd);
  registerSandboxAgentCommands(cmd, {
    addCreateFlags,
    buildCreateBody: (opts) => buildCreateBody(opts as CreateFlagOpts),
    resolveId: (argId, opts) => requireUuidOrImplicit(argId, opts).id,
  });

  // Each spelling needs its own Command (Commander stores parser state and
  // its parent on the object); both sets use the registrations below.
  const shortcuts = new Command().enablePositionalOptions();
  registerSandboxOperations(shortcuts);
  const rootCommands = new Set(['list', 'get', 'use', 'destroy', 'run', 'serve', 'exec', 'spawn', 'ps', 'logs', 'kill', 'wait', 'cp', 'url', 'restart', 'move', 'resize', 'templates', 'connections', 'backups']);
  for (const sub of shortcuts.commands) {
    if (rootCommands.has(sub.name())) {
      sub.configureOutput({ outputError: usageErrorOutput });
      program.addCommand(sub);
    }
  }
}

function registerSandboxOperations(cmd: Command): void {
  // `options`: everything a create can land on, with prices, in router order.
  cmd
    .command('options')
    .description('List what you can create sandboxes on: managed accounts with prices per size, and your BYOK providers, in router order')
    .option('--os <os>', 'only providers that boot this OS: linux (the default), macos, whose managed accounts list Mac sizes at Mac prices, or windows')
    .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--json', 'print the raw response')
    .action(async (opts: CommonOpts & { os?: string }) => {
      try {
        await showSandboxOptions(opts);
      } catch (e) {
        fail(e, opts);
      }
    });

  // `route`: where a create would land under the Sandboxes router, and what
  // it costs — managed (ComputeSDK credit) or BYOK (billed by the provider).
  // `quote` is its pre-router name, kept hidden for existing scripts; the
  // market-only flags are accepted but stay out of help.
  for (const name of ['route', 'quote'] as const) {
    const command = cmd
      .command(name, { hidden: name === 'quote' })
      .description('Show where a sandbox create would land, how it is billed, and the price — creates nothing')
      .option('--size <size>', `platform size, either spelling: ${PLATFORM_SIZE_SPELLINGS}. ${'Linux defaults to medium; a Mac (--os macos) comes in large and up, and no --size gets each provider\'s smallest Mac'}`)
      .option('--provider <names>', 'only these providers, through your router (e.g. daytona)')
      .option('--byok', 'only your own keys')
      .option('--managed', 'only ComputeSDK managed accounts')
      .option('--strategy <strategy>', 'order managed accounts: auto (recommended), cheapest, or custom (your saved order)')
      .option('--ignore <names>', 'never these providers (e.g. e2b)')
      .option('--cpus <n>', 'CPU cores (raw resources instead of --size)')
      .option('--memory-mb <n>', 'memory in MB')
      .option('--disk-mb <n>', 'ephemeral disk in MB')
      .option('--size-exact', SIZE_EXACT_HELP)
      .option('--os <os>', OS_HELP)
      .option('--region <regions>', REGION_HELP)
      .addOption(new Option('--region-class <areas>').hideHelp())
      .option('--region-prefer', REGION_PREFER_HELP)
      .addOption(new Option('--region-only').hideHelp())
      .option('--timeout-ms <ms>', 'sandbox timeout: ms, or a duration like 2h; a managed account holds credit for it')
      .option('--min-lifetime <duration>', MIN_LIFETIME_HELP)
      .option('--pause <files|memory>', PAUSE_HELP)
      .addOption(new Option('--order-type <type>').hideHelp())
      .addOption(new Option('--market').hideHelp())
      .addOption(new Option('--max-price <usd/unit>').hideHelp())
      .addOption(new Option('--max-price-per <unit>').hideHelp())
      .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
      .option('--json', 'print the raw response');
    command.action(async (opts: CommonOpts & {
      size?: string; sizeExact?: boolean; provider?: string; byok?: boolean; managed?: boolean; strategy?: string; ignore?: string; cpus?: string; memoryMb?: string; diskMb?: string;
      region?: string; regionClass?: string; regionOnly?: boolean; regionPrefer?: boolean; timeoutMs?: string; orderType?: string; market?: boolean;
      maxPrice?: string; maxPricePer?: string; minLifetime?: string; pause?: string; os?: string;
    }) => {
      try {
        const c = await client(opts);
        const params: Record<string, string | undefined> = {
          size: opts.size === undefined ? undefined : parsePlatformSize(opts.size),
          sizeMatch: opts.sizeExact ? 'exact' : undefined,
          os: parseOs(opts.os),
          ...overrideParams(opts),
          cpus: opts.cpus,
          memoryMb: opts.memoryMb,
          ephemeralDiskMb: opts.diskMb,
          ...regionParams(opts),
          timeoutMs: timeoutParam(opts),
          minLifetimeMs: minLifetimeParam(opts.minLifetime),
          requirePause: pauseParam(opts.pause),
          orderType: opts.market ? 'market' : opts.orderType,
        };
        if (opts.orderType && opts.market) {
          throw new Error('--market and --order-type are mutually exclusive.');
        }
        const maxPrice = parseMaxPrice(opts.maxPrice, opts.maxPricePer);
        if (maxPrice) {
          params.maxPriceUsd = String(maxPrice.usd);
          params.maxPricePer = maxPrice.per;
        }
        const res = await c.get<{ quote: SandboxQuoteWire }>(
          '/api/v1/sandboxes/quote',
          params,
        );
        output(opts, res.quote, (quote) => printQuote(quote, requestedTimeoutMs(opts)));
      } catch (e) {
        fail(e, opts);
      }
    });
  }

  cmd
    .command('list')
    .description('List sandboxes')
    .option('--status <status>', 'active (not destroyed) | creating | running | paused | destroyed')
    .option('--customer-only', 'exclude idle platform sandboxes (warm pool, CI sync, snapshot builds); Actions job sandboxes stay')
    .option('--search <text>', 'match label, id, provider, provider sandbox id or product (Sandboxes, Actions)')
    .option('--sort <column>', 'created (default, newest first) | name | cost | runtime')
    .option('--direction <dir>', 'asc | desc (default: asc for name, desc for the others)')
    .option('--limit <n>', 'page size')
    .option('--cursor <cursor>', 'page cursor from a previous response (pass the same --sort and --direction)')
    .option('-q, --quiet', 'print only instance IDs, one per line')
    .option('--verbose', 'print the full instance details')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (opts: QuietOpts & ListOpts) => {
      try {
        checkQuietJson(opts);
        const c = await client(opts);
        const res = await c.get<{ sandboxes: SandboxSummary[]; nextCursor: string | null }>(
          '/api/v1/sandboxes',
          listQuery(opts),
        );
        emitResult(
          opts,
          res,
          (page) => page.sandboxes.map((s) => s.id).join('\n'),
          (page) => {
            page.sandboxes.forEach((s) => printSandbox(s, opts.verbose));
            if (page.nextCursor) console.log(pc.dim(`nextCursor: ${page.nextCursor}`));
          },
        );
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('get [sandboxId]')
    .description('Show one sandbox (includes the BYOK attach descriptor)')
    .option('--verbose', 'print the full instance details')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts) => {
      try {
        checkQuietJson(opts);
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.get<{ sandbox: SandboxDetail }>(`/api/v1/sandboxes/${resolved.id}`);
        output(opts, res.sandbox, (s) => printSandbox(s, opts.verbose));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('use [sandboxId]')
    .description('Show or set this directory\'s current instance (COMPUTE_INSTANCE always wins)')
    .option('--clear', 'forget this directory\'s current instance')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts & { clear?: boolean }) => {
      try {
        const org = orgKey(opts);
        if (opts.clear) {
          const prev = clearCurrentInstance(org);
          output(opts, { cleared: prev ?? null }, () =>
            console.log(
              prev
                ? `forgot ${shortId(prev)} (was current for ${dirKey()})`
                : 'nothing to forget',
            ),
          );
          return;
        }
        if (argId === undefined) {
          const r = resolveInstanceId(undefined, opts);
          output(opts, { id: r?.id ?? null, source: r?.source ?? null }, () => {
            if (!r) console.log(NO_INSTANCE_HINT);
            else {
              const where =
                r.source === 'env' ? 'COMPUTE_INSTANCE' : `current for ${r.dir}`;
              console.log(`instance ${shortId(r.id)} (${where})`);
            }
          });
          return;
        }
        if (!isUuid(argId)) {
          throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
        }
        const c = await client(opts);
        const res = await c.get<{ sandbox: SandboxDetail }>(`/api/v1/sandboxes/${argId}`);
        if (res.sandbox.status === 'destroyed') {
          throw new Error(`instance ${shortId(argId)} is destroyed — pick a running instance`);
        }
        setCurrentInstance(argId, org);
        output(opts, { id: argId, dir: dirKey() }, () =>
          console.log(`instance ${shortId(argId)} (current for ${dirKey()})`),
        );
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('destroy [sandboxId]')
    .description('Destroy a sandbox (verified teardown + cost settle)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts) => {
      try {
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.del<{ sandbox: SandboxSummary }>(`/api/v1/sandboxes/${resolved.id}`)
          .catch((e) => { resolved.clearStale(e); throw e; });
        // Never leave a dead instance as this directory's current pick.
        const org = orgKey(opts);
        if (readFileCurrent(org) === resolved.id) {
          clearCurrentInstance(org);
          if (!opts.json) {
            console.error(pc.dim(`cleared current instance ${shortId(resolved.id)}`));
          }
        }
        output(opts, res.sandbox, printSandbox);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('extend [sandboxId]')
    .description('Keep a running instance alive longer: --for moves its deadline later, --to sets its total running time (paused time never counts)')
    .option('--for <duration>', 'add this much to its timeout, e.g. 2h: due at 3pm, it is now due at 5pm')
    .option('--to <duration>', 'its total running time, e.g. 6h; paused time never counts (at or below the current one, nothing changes)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts & { for?: string; to?: string }) => {
      try {
        if ((opts.for === undefined) === (opts.to === undefined)) {
          throw new Error('Pass exactly one of --for or --to: --for 2h moves its deadline 2 hours later; --to 6h sets its total running time.');
        }
        const forMs = opts.for === undefined ? undefined : parseDuration(opts.for, '--for');
        const toMs = opts.to === undefined ? undefined : parseDuration(opts.to, '--to');
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        let timeoutMs = toMs;
        if (forMs !== undefined) {
          // The API takes the total running time (so a retried POST never adds
          // twice); --for adds to the current one, moving the deadline later.
          const { sandbox } = await c.get<{ sandbox: SandboxDetail }>(`/api/v1/sandboxes/${resolved.id}`)
            .catch((e) => { resolved.clearStale(e); throw e; });
          if (sandbox.timeoutMs === null) {
            throw new Error(`${shortId(resolved.id)} has no timeout: it runs until destroyed, so there is nothing to extend.`);
          }
          timeoutMs = sandbox.timeoutMs + forMs;
          checkLifetime(timeoutMs, '--for');
        }
        const res = await c.post<ExtendResponse>(`/api/v1/sandboxes/${resolved.id}/extend`, { timeoutMs })
          .catch((e) => { resolved.clearStale(e); throw e; });
        output(opts, res, (r) => printExtend(r, timeoutMs));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('pause [sandboxId]')
    .description('Pause a running instance: no compute is billed and its timeout stops; destroyed after 7 days paused')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts) => {
      try {
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.post<PauseResponse>(`/api/v1/sandboxes/${resolved.id}/pause`, {})
          .catch((e) => { resolved.clearStale(e); throw e; });
        output(opts, res, (r) => printPause(r, formatLocalTime));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('resume [sandboxId]')
    .description('Resume a paused instance with the running time it had left')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts) => {
      try {
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.post<ResumeResponse>(`/api/v1/sandboxes/${resolved.id}/resume`, {})
          .catch((e) => { resolved.clearStale(e); throw e; });
        output(opts, res, (r) => printResume(r, formatLocalTime));
      } catch (e) {
        fail(e, opts);
      }
    });

  addCreateFlags(
    cmd
      .command('run [command...]')
      .description(
        'Create an instance, run a command on it, and tear it down. ' +
          '`run <cmd>` waits and destroys; `--keep` waits and keeps; `-d` returns immediately.',
      ),
  )
    .option('--no-browser', 'print the sign-in URL instead of opening a browser')
    .option('--keep', 'keep the instance after the command exits (it becomes this directory\'s current instance)')
    .option('-d, --detach', 'start the command and return immediately (instance becomes current)')
    .option('--yes', 'non-interactive: Ctrl-C destroys without asking')
    .option('-q, --quiet', 'with --detach, print only the instance ID')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .passThroughOptions()
    .action(async (rawCommand: string[], rawOpts: QuietOpts & CreateFlagOpts & { keep?: boolean; detach?: boolean; yes?: boolean }) => {
      let opts = rawOpts;
      try {
        checkQuietJson(opts);
        if (opts.keep && opts.detach) throw new Error('--keep and --detach are mutually exclusive.');
        const lead = takeLeadingOptions(rawCommand, COMMAND_LEAD_OPTS);
        opts = mergeLeadOpts(rawOpts, lead.inline);
        const command = lead.command;
        if (command.length === 0) throw new Error('missing command to run');
        await runInstanceCommand(command, opts);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('serve [sandboxId] [command...]')
    .description('Start a server, wait for its port to listen publicly, and print the URL')
    .option('--port <n>', 'the TCP port the server listens on (required)')
    .option('--cwd <dir>', 'working directory')
    .option('-e, --env <key=value>', 'environment variable (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
    .option('--timeout-ms <ms>', 'give up waiting for the port after this (default 120000)')
    .option('-q, --quiet', 'print only the URL')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .passThroughOptions()
    .action(async (argId: string | undefined, rawCommand: string[], rawOpts: QuietOpts & { port: string; cwd?: string; env?: string[]; timeoutMs?: string }) => {
      let opts = rawOpts;
      try {
        checkQuietJson(opts);
        if (argId !== undefined && !isUuid(argId)) {
          rawCommand.unshift(argId);
          argId = undefined;
        }
        const lead = takeLeadingOptions(rawCommand, SERVE_LEAD_OPTS);
        opts = mergeLeadOpts(rawOpts, lead.inline);
        const command = lead.command;
        if (command.length === 0) throw new Error('missing command to serve');
        if (opts.port === undefined) throw new Error('--port is required');
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('--port must be an integer between 1 and 65535');
        }
        const resolved = resolveSandbox(argId, opts);
        await serveInstanceCommand(resolved.id, command, port, opts);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('exec [sandboxId] [command...]')
    .description('Run a shell command or argv in a sandbox; --stream follows output, --detach returns a job ID')
    .option('--cwd <dir>', 'working directory')
    .option('-e, --env <key=value>', 'environment variable (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
    .option('--timeout <seconds>', 'command timeout in seconds (0: no command time limit)')
    .option('--timeout-ms <ms>', 'command timeout in ms (legacy spelling)')
    .option('--stream', 'print stdout and stderr while the command runs')
    .option('-d, --detach', 'start a background process and print its job ID')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .passThroughOptions()
    .action(async (argId: string | undefined, rawCommand: string[], rawOpts: ExecOpts) => {
      let opts = rawOpts;
      try {
        // A non-UUID first positional is the first word of the command, not
        // an ID — `exec ls -la` works on the implicit instance.
        if (argId !== undefined && !isUuid(argId)) {
          rawCommand.unshift(argId);
          argId = undefined;
        }
        const lead = takeLeadingOptions(rawCommand, EXEC_LEAD_OPTS);
        opts = mergeLeadOpts(rawOpts, lead.inline);
        const command = lead.command;
        if (command.length === 0) throw new Error('missing command to run');
        // Reject incompatible options before resolving auth or starting work.
        execTimeout(opts);
        const resolved = resolveSandbox(argId, opts);
        const c = await client(opts);
        await execute(c, resolved.id, {
          command: execCommand(command),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.env && opts.env.length > 0 ? { env: parseInputs(opts.env) } : {}),
        }, opts).catch((e) => { resolved.clearStale(e); throw e; });
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('spawn [sandboxId] [command...]')
    .description('Start a detached process that outlives this request (options before the command; -- also works)')
    .option('--cwd <dir>', 'working directory')
    .option('-e, --env <key=value>', 'environment variable (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
    .option('--stdin', 'keep the process\'s stdin pipe open for `stdin`/`close-stdin`')
    .option('-q, --quiet', 'print only the job ID')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .passThroughOptions()
    .action(async (argId: string | undefined, rawCommand: string[], rawOpts: QuietOpts & { cwd?: string; env?: string[]; stdin?: boolean }) => {
      let opts = rawOpts;
      try {
        if (argId !== undefined && !isUuid(argId)) {
          rawCommand.unshift(argId);
          argId = undefined;
        }
        const lead = takeLeadingOptions(rawCommand, SPAWN_LEAD_OPTS);
        opts = mergeLeadOpts(rawOpts, lead.inline);
        checkQuietJson(opts);
        const command = lead.command;
        if (command.length === 0) throw new Error('missing command to spawn');
        const resolved = resolveSandbox(argId, opts);
        const c = await client(opts);
        const res = await c.post<{ process: SandboxProcess }>(
          `/api/v1/sandboxes/${resolved.id}/processes`,
          {
            command: execCommand(command),
            ...(opts.cwd ? { cwd: opts.cwd } : {}),
            ...(opts.env && opts.env.length > 0 ? { env: parseInputs(opts.env) } : {}),
            ...(opts.stdin ? { stdin: true } : {}),
          },
        ).catch((e) => { resolved.clearStale(e); throw e; });
        emitResult(opts, res.process, (p) => p.jobId, printProcess);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('ps [sandboxId]')
    .description('List the sandbox\'s tracked processes')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts) => {
      try {
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.get<{ processes: SandboxProcess[] }>(
          `/api/v1/sandboxes/${resolved.id}/processes`,
        );
        output(opts, res.processes, (list) => list.forEach(printProcess));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('logs [jobOrSandboxId] [jobId]')
    .description('Show a process\'s buffered output (--follow streams until exit)')
    .option('-f, --follow', 'stream output until the process exits')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, jobId: string | undefined, opts: QuietOpts & { follow?: boolean }) => {
      try {
        // `logs <jobId>` — a non-UUID first positional is the job, not the instance.
        const { resolved, resource: job } = resolveTwoArgTarget(argId, jobId, opts, 'jobId');
        const c = await client(opts);
        if (opts.follow) {
          await followProcess(c, resolved.id, job);
          return;
        }
        const res = await c.get<{ process: SandboxProcessStatus }>(
          `/api/v1/sandboxes/${resolved.id}/processes/${job}`,
        );
        output(opts, res.process, (p) => {
          if (p.stdout) process.stdout.write(p.stdout);
          if (p.stderr) process.stderr.write(p.stderr);
          if (!p.stdout && !p.stderr) printProcess(p);
        });
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('wait [jobOrSandboxId] [jobId]')
    .description('Block until a process exits')
    .option('--timeout-ms <ms>', 'bound the wait (job keeps running on timeout)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, jobId: string | undefined, opts: QuietOpts & { timeoutMs?: string }) => {
      try {
        const { resolved, resource: job } = resolveTwoArgTarget(argId, jobId, opts, 'jobId');
        const c = await client(opts);
        const res = await c.post<{ process: SandboxProcessStatus }>(
          `/api/v1/sandboxes/${resolved.id}/processes/${job}/wait`,
          opts.timeoutMs ? { timeoutMs: Number(opts.timeoutMs) } : {},
        );
        output(opts, res.process, printProcess);
        if (res.process.status === 'exited') {
          // A null exit code (signal-terminated) is still a failure, not 0.
          process.exitCode = res.process.exitCode ?? 128;
        }
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('kill [jobOrSandboxId] [jobId]')
    .description('Signal a process (default SIGTERM)')
    .option('--signal <signal>', 'signal name or number, e.g. SIGKILL or 9')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, jobId: string | undefined, opts: QuietOpts & { signal?: string }) => {
      try {
        const { resolved, resource: job } = resolveTwoArgTarget(argId, jobId, opts, 'jobId');
        const c = await client(opts);
        const res = await c.post<{ process: SandboxProcessStatus }>(
          `/api/v1/sandboxes/${resolved.id}/processes/${job}/kill`,
          opts.signal ? { signal: opts.signal } : {},
        );
        output(opts, res.process, printProcess);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('stdin [jobOrSandboxId] [jobId]')
    .description('Write to a process\'s stdin pipe (spawn with --stdin; --data, --file, or piped)')
    .option('--data <text>', 'data to write')
    .option('--file <local>', 'read data from a local file')
    .option('--base64', 'base64-encode the input before sending (binary-safe)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, jobId: string | undefined, opts: QuietOpts & { data?: string; file?: string; base64?: boolean }) => {
      try {
        const { resolved, resource: job } = resolveTwoArgTarget(argId, jobId, opts, 'jobId');
        let data = opts.data;
        if (data === undefined && opts.file) {
          const { readFile } = await import('node:fs/promises');
          data = opts.base64
            ? (await readFile(opts.file)).toString('base64')
            : await readFile(opts.file, 'utf8');
        }
        if (data === undefined && !process.stdin.isTTY) {
          // Buffer raw bytes — decoding as utf8 first would corrupt binary
          // input before --base64 could encode it.
          const piped = await new Promise<Buffer>((resolve) => {
            const chunks: Buffer[] = [];
            process.stdin.on('data', (chunk) => chunks.push(chunk));
            process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
          });
          data = opts.base64 ? piped.toString('base64') : piped.toString('utf8');
        }
        if (data === undefined || data === '') {
          console.error(pc.red('Pass --data, --file, or pipe stdin'));
          process.exit(1);
        }
        if (opts.base64 && opts.data !== undefined) {
          data = Buffer.from(data).toString('base64');
        }
        const c = await client(opts);
        const res = await c.post<{ ok: boolean }>(
          `/api/v1/sandboxes/${resolved.id}/processes/${job}/stdin`,
          { data, ...(opts.base64 ? { encoding: 'base64' } : {}) },
        );
        output(opts, res, () => console.log(`wrote ${data.length} chars to ${job}`));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('close-stdin [jobOrSandboxId] [jobId]')
    .description('Close a process\'s stdin pipe')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, jobId: string | undefined, opts: QuietOpts) => {
      try {
        const { resolved, resource: job } = resolveTwoArgTarget(argId, jobId, opts, 'jobId');
        const c = await client(opts);
        const res = await c.post<{ ok: boolean }>(
          `/api/v1/sandboxes/${resolved.id}/processes/${job}/close-stdin`,
          {},
        );
        output(opts, res, () => console.log(`closed stdin on ${job}`));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('ls [pathOrSandboxId] [path]')
    .description('List a directory (or stat a path) inside the sandbox')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, path: string | undefined, opts: QuietOpts) => {
      try {
        // `ls /app` — a non-UUID first positional is the path.
        let resolved: ResolvedSandbox;
        let p: string;
        if (argId !== undefined && !isUuid(argId)) {
          if (path !== undefined) throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
          resolved = resolveSandbox(undefined, opts);
          p = argId;
        } else {
          resolved = resolveSandbox(argId, opts);
          p = path ?? '/';
        }
        const c = await client(opts);
        const res = await c.get<PathView>(`/api/v1/sandboxes/${resolved.id}/files`, {
          path: p,
        });
        output(opts, res, (view) => {
          if (view.type === 'directory') {
            for (const e of view.entries) {
              console.log(`${e.type === 'directory' ? pc.blue('d') : ' '} ${e.name}${e.size !== undefined ? `  ${pc.dim(String(e.size))}` : ''}`);
            }
          } else {
            console.log(`${view.path}  file  ${view.content.length} chars`);
          }
        });
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('cat [pathOrSandboxId] [path]')
    .description('Print a file\'s contents')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, path: string | undefined, opts: QuietOpts) => {
      try {
        let resolved: ResolvedSandbox;
        let p: string;
        if (argId !== undefined && !isUuid(argId)) {
          if (path !== undefined) throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
          resolved = resolveSandbox(undefined, opts);
          p = argId;
        } else {
          resolved = resolveSandbox(argId, opts);
          if (path === undefined) throw new Error('missing path');
          p = path;
        }
        const c = await client(opts);
        const res = await c.get<PathView>(`/api/v1/sandboxes/${resolved.id}/files`, { path: p });
        output(opts, res, (view) => {
          if (view.type !== 'file') {
            console.error(pc.red(`${view.path} is a directory`));
            process.exit(1);
          }
          process.stdout.write(view.content);
          if (!view.content.endsWith('\n')) process.stdout.write('\n');
        });
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('write [pathOrSandboxId] [path]')
    .description('Write a file inside the sandbox (--content or --file <local>, else stdin)')
    .option('--content <text>', 'file contents')
    .option('--file <local>', 'read contents from a local file')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, path: string | undefined, opts: QuietOpts & { content?: string; file?: string }) => {
      try {
        let resolved: ResolvedSandbox;
        let p: string;
        if (argId !== undefined && !isUuid(argId)) {
          if (path !== undefined) throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
          resolved = resolveSandbox(undefined, opts);
          p = argId;
        } else {
          resolved = resolveSandbox(argId, opts);
          if (path === undefined) throw new Error('missing path');
          p = path;
        }
        let content = opts.content;
        if (content === undefined && opts.file) {
          const { readFile } = await import('node:fs/promises');
          content = await readFile(opts.file, 'utf8');
        }
        if (content === undefined && !process.stdin.isTTY) {
          content = await new Promise<string>((resolve) => {
            let data = '';
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', (chunk) => (data += chunk));
            process.stdin.on('end', () => resolve(data));
          });
        }
        if (content === undefined) {
          console.error(pc.red('Pass --content, --file, or pipe stdin'));
          process.exit(1);
        }
        const c = await client(opts);
        const res = await c.post<{ path: string; type: string }>(
          `/api/v1/sandboxes/${resolved.id}/files`,
          { path: p, content },
        );
        output(opts, res, (r) => console.log(`wrote ${r.path}`));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('mkdir [pathOrSandboxId] [path]')
    .description('Create a directory (parents included)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, path: string | undefined, opts: QuietOpts) => {
      try {
        let resolved: ResolvedSandbox;
        let p: string;
        if (argId !== undefined && !isUuid(argId)) {
          if (path !== undefined) throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
          resolved = resolveSandbox(undefined, opts);
          p = argId;
        } else {
          resolved = resolveSandbox(argId, opts);
          if (path === undefined) throw new Error('missing path');
          p = path;
        }
        const c = await client(opts);
        const res = await c.post<{ path: string }>(`/api/v1/sandboxes/${resolved.id}/files`, {
          path: p,
          mkdir: true,
        });
        output(opts, res, (r) => console.log(`created ${r.path}`));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('rm [pathOrSandboxId] [path]')
    .description('Remove a file or directory inside the sandbox')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, path: string | undefined, opts: QuietOpts) => {
      try {
        let resolved: ResolvedSandbox;
        let p: string;
        if (argId !== undefined && !isUuid(argId)) {
          if (path !== undefined) throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
          resolved = resolveSandbox(undefined, opts);
          p = argId;
        } else {
          resolved = resolveSandbox(argId, opts);
          if (path === undefined) throw new Error('missing path');
          p = path;
        }
        const c = await client(opts);
        const res = await c.del<{ path: string; removed: boolean }>(
          `/api/v1/sandboxes/${resolved.id}/files?path=${encodeURIComponent(p)}`,
        );
        output(opts, res, (r) => console.log(`removed ${r.path}`));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('cp <src> <dst>')
    .description('Copy files/dirs between here and an instance — remote side is [id:]/abs/path')
    .option('-q, --quiet', 'print nothing on success')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--org <slug>')
    .option('--json', 'print the raw response')
    .action(async (src: string, dst: string, opts: QuietOpts) => {
      try {
        checkQuietJson(opts);
        await cpCommand(src, dst, opts);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('url [sandboxId]')
    .description('Resolve the provider\'s public URL for a port')
    .requiredOption('--port <n>', 'port the service listens on')
    .option('--protocol <protocol>', 'protocol (default provider-chosen)')
    .option('-q, --quiet', 'print only the URL (the default)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts & { port: string; protocol?: string }) => {
      try {
        checkQuietJson(opts);
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.get<{ url: string }>(`/api/v1/sandboxes/${resolved.id}/urls`, {
          port: opts.port,
          protocol: opts.protocol,
        });
        emitResult(opts, res, (r) => safeTerm(r.url), (r) => console.log(safeTerm(r.url)));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('snapshots [sandboxId]')
    .description('List the sandbox\'s snapshots')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts) => {
      try {
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.get<{ snapshots: SandboxSnapshot[] }>(
          `/api/v1/sandboxes/${resolved.id}/snapshots`,
        );
        output(opts, res.snapshots, (list) => list.forEach(printSnapshot));
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('snapshot [sandboxId]')
    .description('Snapshot a running sandbox through its provider')
    .option('--label <label>', 'label for the snapshot')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: QuietOpts & { label?: string }) => {
      try {
        const resolved = requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c.post<{ snapshot: SandboxSnapshot }>(
          `/api/v1/sandboxes/${resolved.id}/snapshots`,
          opts.label ? { label: opts.label } : {},
        );
        output(opts, res.snapshot, printSnapshot);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('snapshot-delete [snapOrSandboxId] [snapshotId]')
    .description('Delete a snapshot\'s provider artifact')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, snapshotId: string | undefined, opts: QuietOpts) => {
      try {
        const { resolved, resource: snap } = resolveTwoArgTarget(argId, snapshotId, opts, 'snapshotId');
        const c = await client(opts);
        const res = await c.del<{ ok: boolean }>(
          `/api/v1/sandboxes/${resolved.id}/snapshots/${snap}`,
        );
        output(opts, res, () => console.log(`deleted snapshot ${snap}`));
      } catch (e) {
        fail(e, opts);
      }
    });

  const opsDeps = {
    requireUuidOrImplicit,
    resolveTwoArgTarget,
    checkQuietJson,
    printSnapshot,
    formatLocalTime,
  };
  registerSandboxDirectOpsCommands(cmd, opsDeps);

  // One-off org override on every subcommand — sent as X-Org-Slug.
  for (const sub of cmd.commands) {
    sub.option('--org <slug>', 'organization slug for this command (or $COMPUTE_ORG)');
  }

  // Registered after the --org pass so `settings`, `costs` and their subcommands declare
  // their own full option set (the loop above only covers direct children).
  const nestedCommon = (sub: Command) =>
    sub
      .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
      .option('--base-url <url>', 'platform base URL')
      .option('--org <slug>', 'organization slug for this command (or $COMPUTE_ORG)')
      .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
      .option('--json', 'print the raw response');
  registerSettingsCommands(cmd, 'sandboxes', nestedCommon, { client, fail, output, usageErrorOutput });
  registerBillingCommands(cmd, nestedCommon, { client, fail, output });
  registerTemplatesCommand(cmd);
  registerConnectionsCommand(cmd, requireUuidOrImplicit);
  registerBackupsCommand(cmd, opsDeps);
}

/** Streams a process's daemon-buffered output to the console until `exit`. */
async function followProcess(
  c: ActionsClient,
  sandboxId: string,
  jobId: string,
): Promise<void> {
  let exitCode = 0;
  for await (const { event, data } of c.sseNamed(
    `/api/v1/sandboxes/${sandboxId}/processes/${jobId}`,
  )) {
    const payload = data as Record<string, unknown>;
    if (event === 'stdout') process.stdout.write(String(payload.chunk ?? ''));
    else if (event === 'stderr') process.stderr.write(String(payload.chunk ?? ''));
    else if (event === 'exit') {
      // A null exit code means a signal killed the process — still a failure.
      exitCode = typeof payload.exitCode === 'number' ? payload.exitCode : 128;
      return finish();
    } else if (event === 'error') {
      console.error(pc.red(`Error: ${String(payload.error ?? 'stream error')}`));
      return finish(1);
    }
  }
  // The stream ended without an `exit` event — the process may still be
  // running; reporting success would be wrong either way.
  console.error(pc.yellow('stream ended before the process exited'));
  return finish(2);

  function finish(code?: number): void {
    if (code !== undefined) exitCode = code;
    if (exitCode !== 0) process.exitCode = exitCode;
  }
}

// ─── run ─────────────────────────────────────────────────────────────────────

/** The `-d`/`Ctrl-C d` summary — everything needed to re-attach later. */
function printDetachSummary(sandboxId: string, jobId: string, timeoutText: string): void {
  console.log(`instance ${sandboxId}  job ${jobId}  (running; ${timeoutText})`);
  // Explicit ids: COMPUTE_INSTANCE and the pick can point elsewhere.
  console.log(`  follow:   compute instances logs ${sandboxId} ${jobId}`);
  console.log(`  wait:     compute instances wait ${sandboxId} ${jobId}`);
  console.log(`  destroy:  compute instances destroy ${sandboxId}`);
}

/** The timeout text for the detach summary: requested, else the platform default. */
function runTimeoutText(opts: { timeoutMs?: string; minLifetime?: string }): string {
  const timeoutMs = requestedTimeoutMs(opts);
  return timeoutMs
    ? `instance timeout: ${formatDuration(Number(timeoutMs))}`
    : `instance timeout: ${formatDuration(PLATFORM_DEFAULT_TIMEOUT_MS)} (platform default)`;
}

function confirmedDestroyedSandbox(result: { sandbox: SandboxSummary }, id: string): SandboxSummary {
  if (result?.sandbox?.status !== 'destroyed') {
    throw new Error('Teardown was not confirmed; run compute destroy ' + id);
  }
  return result.sandbox;
}

/**
 * `compute instances run` — create, spawn, stream via repeated `wait` calls
 * (each returns the cumulative buffers; we print only the delta), then destroy
 * in a `finally`. `--keep` skips the destroy, `-d` skips the wait too; both
 * leave the instance as this directory's current one.
 */
async function runInstanceCommand(
  command: string[],
  opts: QuietOpts & CreateFlagOpts & { keep?: boolean; detach?: boolean; yes?: boolean },
): Promise<void> {
  const startedAt = Date.now();
  const body = buildCreateBody(opts);
  const c = await creationClient(opts);
  const created = await c.post<{ sandbox: SandboxDetail }>('/api/v1/sandboxes', body);
  const sandbox = created.sandbox;
  const org = orgKey(opts);
  // Before anything else: the ID on stderr, so a `kill -9` leaves a handle.
  if (!opts.json) console.error(pc.dim(`instance ${sandbox.id}`));

  const spawned = await c.post<{ process: SandboxProcess }>(
    `/api/v1/sandboxes/${sandbox.id}/processes`,
    { command: command.map(shellQuote).join(' ') },
  ).catch(async (e) => {
    try { await c.del(`/api/v1/sandboxes/${sandbox.id}`); } catch { /* best effort */ }
    throw e;
  });
  const jobId = spawned.process.jobId;

  if (opts.detach) {
    setCurrentInstance(sandbox.id, org);
    if (opts.json) console.log(JSON.stringify({ type: 'detached', sandboxId: sandbox.id, jobId }));
    else if (opts.quiet) console.log(sandbox.id);
    else printDetachSummary(sandbox.id, jobId, runTimeoutText(opts));
    return;
  }

  let exitCode: number | null = null;
  let destroyRequested = false;
  let detachRequested = false;
  let prompting = false;
  let deleted = false;
  let kept = false;
  let settledCostUsd: number | undefined;
  let cleanupError: string | undefined;
  let printedOut = 0;
  let printedErr = 0;

  const flush = (p: SandboxProcessStatus) => {
    if (prompting) return; // Ctrl-C prompt owns the terminal right now
    if (p.stdout.length > printedOut) {
      const data = p.stdout.slice(printedOut);
      if (opts.json) console.log(JSON.stringify({ type: 'stdout', data }));
      else process.stdout.write(data);
      printedOut = p.stdout.length;
    }
    if (p.stderr.length > printedErr) {
      const data = p.stderr.slice(printedErr);
      if (opts.json) console.log(JSON.stringify({ type: 'stderr', data }));
      else process.stderr.write(data);
      printedErr = p.stderr.length;
    }
  };

  const onSignal = () => {
    if (!process.stdin.isTTY || opts.json || opts.yes || prompting) {
      // Non-TTY, --yes, or a 2nd Ctrl-C mid-prompt: destroy outright
      // (a mid-prompt Ctrl-C counts as N — keep waiting — unless readline
      // already closed, in which case fall through to destroy below).
      if (prompting) return;
      destroyRequested = true;
      return;
    }
    prompting = true;
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(`Destroy instance ${shortId(sandbox.id)}? [y/N/d] `, (answer) => {
      rl.close();
      prompting = false;
      const a = answer.trim().toLowerCase();
      if (a === 'y') destroyRequested = true;
      else if (a === 'd') detachRequested = true;
      // N/Enter: keep waiting.
    });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const deadline = opts.timeoutMs ? Date.now() + Number(opts.timeoutMs) : undefined;
    // Repeated waits, streaming the cumulative buffers' new tail each round.
    // ~55s per call stays under the route's wall-clock cap.
    while (exitCode === null && !destroyRequested && !detachRequested) {
      const remaining = deadline === undefined ? 55_000 : Math.max(1, deadline - Date.now());
      const res = await c.post<{ process: SandboxProcessStatus }>(
        `/api/v1/sandboxes/${sandbox.id}/processes/${jobId}/wait`,
        { timeoutMs: Math.min(55_000, remaining) },
      );
      flush(res.process);
      if (res.process.status === 'exited') {
        exitCode = res.process.exitCode ?? 128;
      } else if (deadline !== undefined && Date.now() >= deadline) {
        destroyRequested = true;
      }
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (detachRequested) {
      kept = true;
      setCurrentInstance(sandbox.id, org);
      if (!opts.json) printDetachSummary(sandbox.id, jobId, runTimeoutText(opts));
    } else if (opts.keep && exitCode !== null) {
      kept = true;
      // --keep only keeps a run that reached an exit; a wait error or a
      // destroy request falls through to deletion so a failed run can't
      // leave a running instance behind.
      setCurrentInstance(sandbox.id, org);
      if (!opts.json && opts.quiet) console.log(sandbox.id);
      else if (!opts.json) {
        console.error(pc.dim(`kept instance ${shortId(sandbox.id)} (current for ${dirKey()})`));
        console.log(sandbox.id);
      }
    } else {
      try {
        const result = await c.del<{ sandbox: SandboxSummary }>(`/api/v1/sandboxes/${sandbox.id}`);
        const cost = confirmedDestroyedSandbox(result, sandbox.id).cost;
        deleted = true;
        if (cost?.settled && cost.costUsd !== null && Number.isFinite(cost.costUsd)) settledCostUsd = cost.costUsd;
      } catch (e) {
        cleanupError = e instanceof Error ? e.message : String(e);
        if (!opts.json) console.error(pc.red(`destroy failed for ${sandbox.id}: ${safeTerm(cleanupError)}`));
      }
      const orgNow = orgKey(opts);
      if (readFileCurrent(orgNow) === sandbox.id) clearCurrentInstance(orgNow);
    }
    const summary = {
      type: 'summary', sandboxId: sandbox.id, jobId, exitCode,
      elapsedSeconds: (Date.now() - startedAt) / 1000,
      provider: sandbox.placement?.box?.provider ?? sandbox.provider,
      deleted, kept,
      ...(cleanupError ? { cleanupError } : {}),
      ...(settledCostUsd !== undefined ? { costUsd: settledCostUsd } : {}),
    };
    if (opts.json) console.log(JSON.stringify(summary));
    else console.error(pc.dim(
      `exit ${exitCode ?? 'unknown'} · ${summary.elapsedSeconds.toFixed(1)}s · ${safeTerm(summary.provider ?? 'unknown provider')}` +
      (settledCostUsd !== undefined ? ` · $${settledCostUsd.toFixed(4)}` : '') +
      ` · ${sandbox.id} ${deleted ? 'deleted' : summary.kept ? 'kept' : 'cleanup unconfirmed'}`,
    ));
  }

  process.exitCode = detachRequested ? 0 : (cleanupError && exitCode === 0 ? 1 : exitCode ?? (destroyRequested ? 130 : 1));
}

// ─── serve ───────────────────────────────────────────────────────────────────

interface PortsResponse {
  ports: { port: number; address: string; public: boolean }[];
  waited?: boolean;
  found?: boolean;
}

/** Wait-cap per `/ports?wait=` call — the route caps at 60s. */
const SERVE_POLL_MS = 30_000;
const SERVE_DEFAULT_WAIT_MS = 120_000;

/**
 * `compute instances serve` — start a server process and wait until its port
 * listens on a public address, then print the provider URL.
 *
 * Failure modes per spec: a loopback-only bind fails with the bind hint; the
 * process exiting early prints its exit code and last log lines.
 */
async function serveInstanceCommand(
  id: string,
  command: string[],
  port: number,
  opts: QuietOpts & { cwd?: string; env?: string[]; timeoutMs?: string },
): Promise<void> {
  const c = await client(opts);
  const spawned = await c.post<{ process: SandboxProcess }>(
    `/api/v1/sandboxes/${id}/processes`,
    {
      command: command.map(shellQuote).join(' '),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env?.length ? { env: parseInputs(opts.env) } : {}),
    },
  );
  const jobId = spawned.process.jobId;

  const jobStatus = () =>
    c.get<{ process: SandboxProcessStatus }>(`/api/v1/sandboxes/${id}/processes/${jobId}`);
  const reportExit = (proc: SandboxProcessStatus): void => {
    if (!opts.json) {
      const logs = `${proc.stdout}${proc.stderr}`.trimEnd().split('\n');
      if (logs.length > 0 && logs[0] !== '') {
        console.error(pc.dim('--- last log lines ---'));
        for (const line of logs.slice(-50)) console.error(safeTerm(line));
      }
    }
    fail(new Error(`The server exited (code ${proc.exitCode ?? '?'}) before port ${port} listened.`), opts);
  };

  const waitMs = opts.timeoutMs ? Number(opts.timeoutMs) : SERVE_DEFAULT_WAIT_MS;
  const deadline = Date.now() + waitMs;
  let entry: PortsResponse['ports'][number] | undefined;
  let remaining = waitMs;
  while (!entry && remaining > 0) {
    const res = await c.get<PortsResponse>(
      `/api/v1/sandboxes/${id}/ports?wait=${port}&timeoutMs=${Math.min(SERVE_POLL_MS, remaining)}`,
    );
    entry = res.ports.find((p) => p.port === port);
    if (entry) break;
    // Not listening — did the server die?
    const proc = await jobStatus();
    if (proc.process.status === 'exited') {
      reportExit(proc.process);
      return; // fail() stubs process.exit in tests — don't keep polling.
    }
    remaining = deadline - Date.now();
  }

  if (entry) {
    // A listener doesn't prove our server bound the port — when another
    // process already owns it our job dies silently. Check before printing.
    const proc = await jobStatus();
    if (proc.process.status === 'exited') {
      reportExit(proc.process);
      return;
    }
  } else {
    if (!opts.json) printServeJobFooter(id, jobId);
    fail(new Error(`Port ${port} never listened within ${formatDuration(waitMs)}.`), opts);
    return;
  }

  if (!entry.public) {
    if (!opts.json) printServeJobFooter(id, jobId);
    fail(new Error(
      `Port ${port} is listening on ${safeTerm(entry.address)} only. ` +
      `Bind to 0.0.0.0 (e.g. --host 0.0.0.0) so it can be reached.`),
      opts,
    );
    return;
  }

  const { url } = await c.get<{ url: string }>(`/api/v1/sandboxes/${id}/urls?port=${port}`);
  if (opts.quiet) {
    console.log(safeTerm(url));
    return;
  }
  // --json emits the raw field; only terminal output is sanitized.
  output(opts, { url }, () => {
    console.log(safeTerm(url));
    printServeJobFooter(id, jobId);
  });
}

function printServeJobFooter(sandboxId: string, jobId: string): void {
  // Always name the instance: the implicit instance may be a different box.
  console.error(pc.dim(`  job ${jobId}`));
  console.error(pc.dim(`  logs:   compute instances logs ${sandboxId} ${jobId}`));
  console.error(pc.dim(`  kill:   compute instances kill ${sandboxId} ${jobId}`));
}



// ─── cp ─────────────────────────────────────────────────────────────────────

/** Wire shapes for the platform `/transfers` endpoints. */
interface TransferCreate {
  transferId: string;
  uploadUrl?: string;
  downloadUrl?: string;
  expiresAt?: string;
  bytes?: number;
  files?: number;
}
interface TransferComplete {
  path: string;
  bytes: number;
  files: number;
}

/** Stderr progress appears past this size on TTYs. */
const CP_PROGRESS_MIN_BYTES = 10 * 1024 * 1024;

/** Presigned transfer URLs must be https — except loopback, for local dev. */
function assertTransferUrl(raw: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('platform returned a malformed transfer URL');
  }
  if (u.protocol === 'https:') return;
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'http:' && loopback)) {
    throw new Error(`refusing insecure transfer URL: ${u.protocol}//${u.hostname} (expected https)`);
  }
}

/** tar entries that would write outside the extract root. */
function tarEntryIsSafe(p: string, entry: unknown): boolean {
  if (path.isAbsolute(p) || p.split('/').includes('..')) return false;
  const { type, linkpath } = entry as { type?: string; linkpath?: string };
  if ((type === 'Link' || type === 'SymbolicLink') && linkpath) {
    if (path.isAbsolute(linkpath) || linkpath.split('/').includes('..')) return false;
  }
  return true;
}

/**
 * One side of `cp <src> <dst>`: a remote endpoint is `[uuid:]/abs/path`
 * (omitted uuid = the current instance); anything else is a local path —
 * `box:./x` and `label:…` stay local, matching the positional-ID rule.
 */
function parseCpEndpoint(arg: string): { remoteId?: string; remotePath: string } | { local: string } {
  const m = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})?:(\/.*)$/.exec(arg);
  if (m) return { remoteId: m[1] || undefined, remotePath: m[2] };
  return { local: arg };
}

/**
 * `compute instances cp` — one side remote (`[id:]/abs/path`), one side local.
 * Upload: tar.gz the local path → PUT the presigned `uploadUrl` → `/complete`
 * makes the box pull + extract under the remote dir. Download: `/transfers`
 * makes the box tar + PUT; we GET the `downloadUrl` and extract into the
 * local dir (created if missing — the remote basename always stays the
 * top-level entry, docker-style `cp src dst/…` semantics; no rename form).
 */
async function cpCommand(src: string, dst: string, opts: QuietOpts): Promise<void> {
  const s = parseCpEndpoint(src);
  const d = parseCpEndpoint(dst);
  const sRemote = 'remotePath' in s;
  const dRemote = 'remotePath' in d;
  if (sRemote === dRemote) {
    throw new Error('cp needs exactly one remote side — write it as [id:]/abs/path (e.g. 3f2a…:/app or :/app)');
  }
  const c = await client(opts);
  if (!sRemote && 'remotePath' in d && 'local' in s) {
    const resolved = resolveSandbox(d.remoteId, opts);
    const r = await cpUpload(c, resolved.id, s.local, d.remotePath, opts);
    output(opts, r, (done) => {
      if (!opts.quiet) console.log(`copied ${done.files} files (${formatBytes(done.bytes)}) → ${shortId(resolved.id)}:${d.remotePath}`);
    });
  } else if ('remotePath' in s && 'local' in d) {
    const resolved = resolveSandbox(s.remoteId, opts);
    const r = await cpDownload(c, resolved.id, s.remotePath, d.local, opts);
    output(opts, r, (done) => {
      if (!opts.quiet) console.log(`copied ${done.files} files (${formatBytes(done.bytes)}) → ${d.local}`);
    });
  }
}

/** Write `X/Y MB` progress to stderr while a known total streams by. */
function cpProgress(total: number, opts: QuietOpts): { bump: (n: number) => void; done: () => void } {
  const show = !opts.quiet && !opts.json && process.stderr.isTTY && total > CP_PROGRESS_MIN_BYTES;
  let sent = 0;
  return {
    bump(n) {
      if (!show) return;
      sent += n;
      process.stderr.write(`\r${formatBytes(sent)} / ${formatBytes(total)} (${Math.round((sent / total) * 100)}%)`);
    },
    done() {
      if (show) process.stderr.write('\n');
    },
  };
}

async function cpUpload(
  c: ActionsClient,
  sandboxId: string,
  localPath: string,
  remotePath: string,
  opts: QuietOpts,
): Promise<TransferComplete> {
  // statSync first so a missing path errors before anything is created.
  const abs = path.resolve(localPath);
  fs.statSync(abs);
  // Private 0700 dir: a shared /tmp path can be pre-created by another
  // local user and the tarball written somewhere attacker-readable.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-cp-up-'));
  const tmp = path.join(tmpDir, 'archive.tar.gz');
  try {
    await tar.create({ gzip: true, file: tmp, cwd: path.dirname(abs) }, [path.basename(abs)]);
    const size = fs.statSync(tmp).size;
    const created = await c.post<TransferCreate>(
      `/api/v1/sandboxes/${sandboxId}/transfers`,
      { direction: 'upload', path: remotePath },
    );
    if (!created.uploadUrl) throw new Error('platform did not return an upload URL');
    assertTransferUrl(created.uploadUrl);
    const progress = cpProgress(size, opts);
    try {
      const stream = fs.createReadStream(tmp);
      stream.on('data', (chunk: Buffer | string) => progress.bump(typeof chunk === 'string' ? chunk.length : chunk.byteLength));
      const res = await fetch(created.uploadUrl, {
        method: 'PUT',
        headers: { 'content-length': String(size), 'content-type': 'application/gzip' },
        // @ts-expect-error Readable.toWeb body is supported at runtime; DOM types lag
        body: Readable.toWeb(stream),
        duplex: 'half',
      });
      if (!res.ok) throw new Error(`upload failed: HTTP ${res.status}`);
    } finally {
      progress.done();
    }
    return await c.post<TransferComplete>(
      `/api/v1/sandboxes/${sandboxId}/transfers/${created.transferId}/complete`,
      {},
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function cpDownload(
  c: ActionsClient,
  sandboxId: string,
  remotePath: string,
  localDir: string,
  opts: QuietOpts,
): Promise<TransferComplete> {
  const created = await c.post<TransferCreate>(
    `/api/v1/sandboxes/${sandboxId}/transfers`,
    { direction: 'download', path: remotePath },
  );
  if (!created.downloadUrl) throw new Error('platform did not return a download URL');
  assertTransferUrl(created.downloadUrl);
  const res = await fetch(created.downloadUrl);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-cp-dl-'));
  const tmp = path.join(tmpDir, 'archive.tar.gz');
  try {
    const progress = cpProgress(created.bytes ?? 0, opts);
    const ws = fs.createWriteStream(tmp);
    try {
      // A stream error (e.g. ENOSPC) must fail the copy, not hang on 'drain'.
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        const reader = res.body!.getReader();
        const pump = async (): Promise<void> => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || value === undefined) break;
            progress.bump(value.byteLength);
            if (!ws.write(value)) await new Promise<void>((r) => ws.once('drain', () => r()));
          }
        };
        pump().then(
          () => ws.end(() => resolve()),
          reject,
        );
      });
    } finally {
      ws.destroy();
    }
    progress.done();
    fs.mkdirSync(localDir, { recursive: true });
    await tar.extract({ file: tmp, cwd: localDir, filter: tarEntryIsSafe });
    return { path: localDir, bytes: created.bytes ?? fs.statSync(tmp).size, files: created.files ?? 0 };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Human byte count for the cp summary line and progress. */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
