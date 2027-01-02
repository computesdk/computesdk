/**
 * `compute sandboxes settings` / `compute actions settings` — one lane's
 * router, over `GET/PATCH /api/v1/{lane}/routing`. The lane's strategy
 * (`--routing auto|cheapest|custom|<providers>`) orders providers; a custom
 * order can carry a traffic split (`--weights`) and a fallback strategy for
 * every other provider after it (`--fallback-strategy none|auto|cheapest`). BYOK routing is org-wide (the same
 * on both lanes): `--byok-only` drops ComputeSDK's managed accounts, and
 * `--byok-provider <provider>=first|fallback|only` says whether a provider's
 * key goes before its managed account, after it, or alone. Sizes and pools stay
 * on `GET/PATCH /api/v1/{lane}/settings`. Keys themselves are `compute byok`.
 *
 * `--cap`/`--general-cap` prices use the same parser as `--max-price` — a
 * unit is required (`0.12/hour`), so a bare dollar amount never silently
 * becomes per-second pricing.
 */

import { Command, Option } from 'commander';
import pc from 'picocolors';
import { ActionsApiError, ActionsCliError, type ActionsClient } from './actions-client.js';

import { formatDuration, parseDuration } from './lifetime.js';
import { parsePauseMode, type PauseMode } from './pause.js';
import { parseOs } from './os.js';
import { canonicalPlatformSize, PLATFORM_SIZE_SPELLINGS } from './sizes.js';
import { safeTerm } from './term.js';
import type { CommonOpts } from './actions.js';

/**
 * The helpers these commands need from `actions.js`, injected by the caller —
 * `actions.ts` imports this module, so a runtime import the other way would
 * create a cycle.
 */
export interface SettingsDeps {
  client: (opts: CommonOpts) => Promise<ActionsClient>;
  output: <T>(opts: CommonOpts, data: T, render: (data: T) => void) => void;
  fail: (error: unknown, opts?: CommonOpts) => never;
  usageErrorOutput: (str: string, write: (str: string) => void, argv?: string[]) => void;
}


type Rate = { usd: number; per: string };

/** The settings GET/PATCH wire shape — fields shared by both lanes; the
 * `actions*` keys are the sandbox lane's inherit references. */
export interface LaneSettings {
  providerOrder: string[];
  actionsProviderOrder?: string[];
  marketCap?: Rate | null;
  actionsMarketCap?: Rate | null;
  marketOrderType?: 'market' | 'limit' | null;
  actionsMarketOrderType?: 'market' | 'limit';
  marketCaps?: Record<string, Rate | null>;
  referencePrices?: Record<string, Rate | null>;
  warmPool?: Record<string, number>;
  snapshotPool?: Record<string, number>;
  /** Actions lane: the order an org with no providerOrder stored places on. */
  defaultProviderOrder?: string[];
  /** Actions lane: which workflows cap snapshots and which hold live ones. */
  snapshotSummary?: {
    workflows: { repoFullName: string; path: string; name: string; snapshotCap: number | null }[];
    live: { repoFullName: string; workflowPath: string | null; count: number }[];
  };
}

/**
 * `--max-price <usd>/<unit>` (and the `--cap`/`--general-cap` rates): the
 * unit is required — inline (`0.12/hour`) or via the `per` argument — so a
 * bare `--max-price 0.12` never silently defaults to per-second pricing.
 */
export function parseMaxPrice(
  value: string | undefined,
  per: string | undefined,
): { usd: number; per: 'second' | 'minute' | 'hour' } | undefined {
  if (value === undefined) {
    if (per !== undefined) throw new Error('--max-price-per requires --max-price.');
    return undefined;
  }
  let usdText = value;
  let unit: string | undefined = per;
  const slash = value.indexOf('/');
  if (slash !== -1) {
    usdText = value.slice(0, slash);
    const inline = value.slice(slash + 1);
    if (per !== undefined && per !== inline) {
      throw new Error(`--max-price "${value}" conflicts with --max-price-per "${per}".`);
    }
    unit = inline;
  }
  const usd = Number(usdText);
  if (!/^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(usdText) || !Number.isFinite(usd) || usd <= 0) {
    throw new Error(`Invalid --max-price "${value}". Expected a positive dollar amount like 0.12/hour.`);
  }
  if (unit !== 'second' && unit !== 'minute' && unit !== 'hour') {
    throw new Error(
      'a unit is required — write it as <usd>/<unit> (e.g. 0.12/hour)',
    );
  }
  return { usd, per: unit };
}

/** One `<size>=<usd>/<unit>` or `<size>=none` `--cap` flag value. */
function parseSizeCap(entry: string): { size: string; cap: Rate | null } {
  const eq = entry.indexOf('=');
  const spelled = eq === -1 ? entry : entry.slice(0, eq);
  const size = canonicalPlatformSize(spelled);
  if (size === undefined) {
    throw new Error(
      `Invalid --cap "${entry}" — size must be one of ${PLATFORM_SIZE_SPELLINGS}.`,
    );
  }
  const value = eq === -1 ? '' : entry.slice(eq + 1);
  if (value === 'none') return { size, cap: null };
  const cap = parseMaxPrice(value, undefined);
  if (!cap) {
    throw new Error(
      `Invalid --cap "${entry}" — expected <size>=<usd>/<unit> (e.g. small=0.11/hour) or <size>=none.`,
    );
  }
  return { size, cap };
}

/** Mirrors MAX_WARM_POOL_SIZE in benchmarks-platform lib/providers/org-settings.ts. */
export const MAX_WARM_POOL_SIZE = 16;

/** Mirrors MAX_SNAPSHOT_POOL_SIZE in benchmarks-platform lib/providers/org-settings.ts. */
export const MAX_SNAPSHOT_POOL_SIZE = 32;

/** One `<provider[:region]>=<n>` pool-flag value, n in 0..max (0 clears the entry). */
function parsePoolFlag(flag: string, entry: string, max: number): { key: string; size: number } {
  const eq = entry.indexOf('=');
  const key = eq === -1 ? '' : entry.slice(0, eq).trim();
  const value = eq === -1 ? '' : entry.slice(eq + 1).trim();
  const size = Number(value);
  if (key === '' || !/^\d+$/.test(value) || size > max) {
    throw new ActionsCliError(
      'invalid_argument',
      `Invalid ${flag} "${entry}" — expected <provider>[:<region>]=<n> with n in 0..${max} (0 clears it).`,
    );
  }
  return { key, size };
}

/** One `<provider[:region]>=<n>` `--warm-pool` value, n in 0..16 (0 clears the entry). */
export function parseWarmPoolFlag(entry: string): { key: string; size: number } {
  return parsePoolFlag('--warm-pool', entry, MAX_WARM_POOL_SIZE);
}

/** One `<provider[:region]>=<n>` `--snapshot-pool` value, n in 0..32 (0 clears the entry). */
export function parseSnapshotPoolFlag(entry: string): { key: string; size: number } {
  return parsePoolFlag('--snapshot-pool', entry, MAX_SNAPSHOT_POOL_SIZE);
}

/** Repeated pool flags as the settings patch: entry → size. */
function poolPatch(entries: string[], parse: (entry: string) => { key: string; size: number }): Record<string, number> {
  const pool: Record<string, number> = {};
  for (const entry of entries) {
    const { key, size } = parse(entry);
    pool[key] = size;
  }
  return pool;
}

export const BYOK_MODES = ['off', 'first', 'fallback', 'only'] as const;
export type ByokMode = (typeof BYOK_MODES)[number];

const BYOK_MODE_HELP: Record<ByokMode, string> = {
  off: "not used: managed accounts only",
  first: 'your keys first, then managed accounts',
  fallback: 'managed accounts first, then your keys',
  only: 'your keys only, never managed accounts',
};

/** A provider's key vs ComputeSDK's managed account for it: key first, managed first, or key alone. */
export const PROVIDER_BYOK_MODES = ['first', 'fallback', 'only'] as const;
export type ProviderByokMode = (typeof PROVIDER_BYOK_MODES)[number];

/** How a router orders providers. `computesdk` is `auto`'s old name, still accepted; `custom` switches to the saved custom order. */
export const MANAGED_STRATEGIES = ['auto', 'cheapest', 'computesdk', 'custom'] as const;
export type ManagedStrategy = (typeof MANAGED_STRATEGIES)[number] | 'custom' | 'free';

const STRATEGY_LABEL: Record<ManagedStrategy, string> = {
  auto: 'Auto (recommended)',
  computesdk: 'Auto (recommended)',
  cheapest: 'Cheapest',
  custom: 'Custom',
  free: 'Free (the promo pool)',
};

/** A strategy's label; a newer server's unknown strategy prints as sent. */
function strategyLabel(strategy: string): string {
  return STRATEGY_LABEL[strategy as ManagedStrategy] ?? safeTerm(strategy);
}

/** `GET/PATCH /api/v1/{lane}/routing`. */
export interface LaneRouting {
  /** `auto` (the default; `computesdk` from older servers), `cheapest` or `custom`; absent from the oldest servers. */
  strategy?: ManagedStrategy;
  /** The org's own managed order when custom, else "default" (older servers: the only field). */
  routing: 'default' | string[];
  /** The managed accounts the router walks now, in order. */
  managed: string[];
  /** The size `managed` is ordered for (cheapest ranks by price at a size). */
  size?: string;
  /** Every live managed account a custom order may name. */
  available: string[];
  /** The custom order, its traffic split and what runs after it (`none`, `auto` or `cheapest`); absent from older servers. */
  custom?: { order: string[] | null; weights: Record<string, number> | null; fallbackStrategy?: string };
  /** The providers the router walks, in the strategy's order; absent from older servers. */
  order?: string[];
  /**
   * Newer servers: org-wide `only` (BYOK-only) and each keyed provider's mode;
   * `mode` is the deprecated single mode. Older servers: `mode` and the BYOK
   * `order` (`inherits` on Sandboxes when it comes from the Actions router).
   */
  byok: {
    mode: ByokMode;
    only?: boolean;
    providers?: Record<string, ProviderByokMode>;
    order?: string[];
    inherits?: boolean;
  };
  /** The routing rules; only the fields the CLI reads. Absent from older servers. */
  rules?: { minLifetimeMs?: number | null; requirePause?: PauseMode | null; defaultOs?: 'linux' | 'macos' | 'windows' | null };
}

const PROVIDER_MODE_HELP: Record<ProviderByokMode, string> = {
  first: 'key → managed',
  fallback: 'managed → key',
  only: 'key only',
};

const arrow = (list: string[]): string => list.join(' → ');

/** The router: managed routing first (the default path), then BYOK. */
export function printLaneRouting(r: LaneRouting, lane: 'actions' | 'sandboxes'): void {
  if (r.byok.providers !== undefined) printProviderRouting(r, r.byok.providers);
  else printModeRouting(r, lane);
  printMinLifetime(r);
  printPauseRule(r);
  if (lane === 'sandboxes') printOsRule(r);
}

/** The Sandboxes OS rule, when the server reports it: what a create that names no OS boots. */
function printOsRule(r: LaneRouting): void {
  const os = r.rules?.defaultOs;
  if (os === undefined) return;
  const what = os === 'macos'
    ? `macos  ${pc.dim('(sandboxes that name no OS run on a Mac; --os linux on a create still boots Linux)')}`
    : os === 'windows'
      ? `windows  ${pc.dim('(sandboxes that name no OS run on Windows; --os linux on a create still boots Linux)')}`
      : `linux  ${pc.dim('(sandboxes that name no OS run on Linux)')}`;
  console.log(`${'OS'.padEnd(12)} ${what}`);
}

/** The minimum lifetime rule, when the server reports its rules. */
function printMinLifetime(r: LaneRouting): void {
  const min = r.rules?.minLifetimeMs;
  if (min === undefined) return;
  console.log(
    `${'Min lifetime'.padEnd(12)} ${min === null ? `none  ${pc.dim('(any provider, whatever its lifetime limit)')}` : `${formatDuration(min)}  ${pc.dim('(only providers that keep a sandbox running at least this long)')}`}`,
  );
}

/** The pause rule, when the server reports it. */
function printPauseRule(r: LaneRouting): void {
  const pause = r.rules?.requirePause;
  if (pause === undefined) return;
  const what = pause === null
    ? `none  ${pc.dim('(any provider, whether or not it can pause)')}`
    : `${safeTerm(pause)}  ${pc.dim(pause === 'memory' ? '(only providers whose pause keeps running processes and memory)' : '(only providers that can pause; the filesystem survives)')}`;
  console.log(`${'Pause'.padEnd(12)} ${what}`);
}

/** Older servers: one BYOK mode and the BYOK order. */
function printModeRouting(r: LaneRouting, lane: 'actions' | 'sandboxes'): void {
  const label = (text: string) => text.padEnd(12);
  const managed = r.managed.length > 0 ? arrow(r.managed) : pc.dim('no managed account is live');
  const strategy = r.strategy ?? (r.routing === 'default' ? 'auto' : 'custom');
  const size = r.size !== undefined && strategy === 'cheapest' ? pc.dim(`  (priced at ${r.size})`) : '';
  console.log(`${label('Routing')}${strategyLabel(strategy)}`);
  console.log(`${label('Order')}${managed}${size}`);
  console.log(`${label('BYOK')}${r.byok.mode}  ${pc.dim(`(${BYOK_MODE_HELP[r.byok.mode]})`)}`);
  if (r.byok.mode !== 'off') {
    const byokOrder = r.byok.order ?? [];
    const list = byokOrder.length > 0 ? arrow(byokOrder) : '—';
    const order =
      lane === 'sandboxes' && r.byok.inherits === true
        ? `${list}  ${pc.dim('(inherited from the Actions router)')}`
        : byokOrder.length > 0
          ? list
          : pc.dim('none set — add keys with `compute byok configure`');
    console.log(`${label('BYOK order')}${order}`);
  }
}

/** Newer servers: the strategy's provider order, the custom order and split, then the org-wide BYOK routing. */
function printProviderRouting(r: LaneRouting, providers: Record<string, ProviderByokMode>): void {
  const label = (text: string) => text.padEnd(12);
  const strategy = r.strategy ?? 'auto';
  const order = r.order ?? r.managed;
  const size = r.size !== undefined && strategy === 'cheapest' ? pc.dim(`  (priced at ${r.size})`) : '';
  console.log(`${label('Routing')}${strategyLabel(strategy)}`);
  console.log(`${label('Order')}${order.length > 0 ? safeTerm(arrow(order)) : pc.dim('no provider can run')}${size}`);
  const custom = r.custom;
  if (custom && custom.order !== null) {
    const weights = custom.weights;
    const list = custom.order
      .map((entry) => (weights ? `${entry} ${weights[entry] ?? 0}%` : entry))
      .join(' → ');
    const fallback = custom.fallbackStrategy;
    const tail = fallback === 'auto' || fallback === 'cheapest' ? pc.dim(`  then the rest in ${fallback} order`) : '';
    const unused = strategy === 'custom' ? '' : pc.dim('  (saved, not in use)');
    console.log(`${label('Custom')}${safeTerm(list)}${tail}${unused}`);
  }
  console.log(`${label('BYOK only')}${r.byok.only === true ? 'on  ' + pc.dim("(ComputeSDK's managed accounts aren't used)") : 'off'}`);
  const keyed = Object.entries(providers);
  console.log(
    `${label('BYOK')}${
      keyed.length > 0
        ? keyed.map(([provider, mode]) => `${safeTerm(provider)} ${safeTerm(String(mode))}${PROVIDER_MODE_HELP[mode] ? ' ' + pc.dim(`(${PROVIDER_MODE_HELP[mode]})`) : ''}`).join(', ')
        : pc.dim('every keyed provider is first (key → managed)')
    }`,
  );
}

/** The pools kept on the org's own keys, per provider[:region] entry. */
export function printLaneSettings(s: LaneSettings): void {
  const pool = Object.entries(s.warmPool ?? {});
  console.log('warm pool:');
  if (pool.length === 0) console.log('  —');
  for (const [entry, floor] of pool) console.log(`  ${entry}  ${floor}`);
  if (s.snapshotPool !== undefined) {
    const snap = Object.entries(s.snapshotPool);
    console.log('snapshot pool:');
    if (snap.length === 0) console.log('  —');
    for (const [entry, cap] of snap) console.log(`  ${safeTerm(entry)}  ${cap}`);
  }
  if (s.snapshotSummary !== undefined) printSnapshotSummary(s.snapshotSummary);
}

/** Workflows carrying their own snapshot cap, then the workflows holding live snapshots. */
function printSnapshotSummary(summary: NonNullable<LaneSettings['snapshotSummary']>): void {
  const capped = summary.workflows.filter((w) => w.snapshotCap !== null);
  console.log('workflow snapshot caps:');
  if (capped.length === 0) console.log(`  ${pc.dim('— (every workflow uses the dynamic pool)')}`);
  for (const w of capped) {
    const cap = w.snapshotCap === 0 ? 'off' : String(w.snapshotCap);
    console.log(`  ${safeTerm(w.repoFullName)}  ${safeTerm(w.path)}  ${cap}`);
  }
  console.log('live snapshots:');
  if (summary.live.length === 0) console.log('  —');
  for (const row of summary.live) {
    console.log(`  ${safeTerm(row.repoFullName)}  ${row.workflowPath === null ? pc.dim('(no workflow)') : safeTerm(row.workflowPath)}  ${row.count}`);
  }
}

function settingsFail(
  e: unknown,
  opts: CommonOpts,
  lane: string,
  verb: 'view' | 'change',
  deps: SettingsDeps,
): never {
  if (e instanceof ActionsApiError && e.status === 403) {
    return deps.fail(
      new ActionsApiError(
        403,
        `Only org owners/admins can ${verb} ${lane} settings`,
        e.body,
      ),
      opts,
    );
  }
  return deps.fail(e, opts);
}

/** `--weights daytona=70,e2b=30` → { daytona: 70, e2b: 30 }; `none` clears the split. Whole percents, checked locally to total 100. */
export function parseWeights(value: string): Record<string, number> | null {
  if (value.trim() === 'none') return null;
  const weights: Record<string, number> = {};
  for (const part of value.split(',').map((p) => p.trim()).filter(Boolean)) {
    const eq = part.lastIndexOf('=');
    const entry = eq === -1 ? '' : part.slice(0, eq).trim();
    const text = eq === -1 ? '' : part.slice(eq + 1).trim().replace(/%$/, '');
    const percent = Number(text);
    if (entry === '' || !/^\d+$/.test(text) || percent > 100) {
      throw new ActionsCliError('invalid_argument', `Invalid --weights "${part}" — expected <provider[:region]>=<whole percent 0..100>, e.g. daytona=70,e2b=30.`);
    }
    weights[entry] = percent;
  }
  if (Object.keys(weights).length === 0) throw new ActionsCliError('invalid_argument', '--weights names no providers — e.g. daytona=70,e2b=30, or none.');
  const total = Object.values(weights).reduce((sum, n) => sum + n, 0);
  if (total !== 100) throw new ActionsCliError('invalid_argument', `--weights adds up to ${total}%; it must add up to 100.`);
  return weights;
}

const FALLBACK_STRATEGIES = ['none', 'auto', 'cheapest'] as const;

/** `--fallback-strategy none|auto|cheapest`: what follows the custom order. */
export function parseFallbackStrategy(value: string): (typeof FALLBACK_STRATEGIES)[number] {
  const strategy = value.trim().toLowerCase();
  if (!(FALLBACK_STRATEGIES as readonly string[]).includes(strategy)) {
    throw new ActionsCliError('invalid_argument', `--fallback-strategy must be none, auto or cheapest, got "${value}"`);
  }
  return strategy as (typeof FALLBACK_STRATEGIES)[number];
}

/** One `<provider>=first|fallback|only` `--byok-provider` value. */
export function parseByokProvider(entry: string): { provider: string; mode: ProviderByokMode } {
  const eq = entry.indexOf('=');
  const provider = eq === -1 ? '' : entry.slice(0, eq).trim();
  const mode = eq === -1 ? '' : entry.slice(eq + 1).trim();
  if (provider === '' || !(PROVIDER_BYOK_MODES as readonly string[]).includes(mode)) {
    throw new ActionsCliError('invalid_argument', `Invalid --byok-provider "${entry}" — expected <provider>=${PROVIDER_BYOK_MODES.join('|')}, e.g. e2b=fallback.`);
  }
  return { provider, mode: mode as ProviderByokMode };
}

/** A comma-separated provider list flag; empty is a usage error. */
function providerList(flag: string, value: string): string[] {
  const list = value.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (list.length === 0) throw new Error(`${flag} "${value}" names no providers — pass a comma-separated list.`);
  return list;
}

/**
 * Register `settings` / `settings set` on a lane's command group
 * (`compute sandboxes` or `compute actions`).
 */
export function registerSettingsCommands(
  group: Command,
  lane: 'actions' | 'sandboxes',
  common: (cmd: Command) => Command,
  deps: SettingsDeps,
): void {
  const routerName = lane === 'sandboxes' ? 'Sandboxes' : 'Actions';
  const show = async (c: ActionsClient) => {
    const [routing, settings] = await Promise.all([
      c.get<LaneRouting>(`/api/v1/${lane}/routing`),
      c.get<LaneSettings>(`/api/v1/${lane}/settings`),
    ]);
    return { routing, settings };
  };
  const print = ({ routing, settings }: { routing: LaneRouting; settings: LaneSettings }) => {
    printLaneRouting(routing, lane);
    printLaneSettings(settings);
  };

  const settings = common(
    group
      .command('settings')
      .description(`Show the ${routerName} router: managed routing, BYOK use, sizes and pools`)
      .configureOutput({
        outputError: (str, write) => deps.usageErrorOutput(str, write),
      }),
  ).action(async (opts: CommonOpts) => {
    try {
      deps.output(opts, await show(await deps.client(opts)), print);
    } catch (e) {
      settingsFail(e, opts, lane, 'view', deps);
    }
  });

  const set = common(
    settings
      .command('set')
      .description(`Change the ${routerName} router (owner/admin)`)
      .option(
        '--routing <strategy|providers>',
        'strategy: auto (default) | cheapest | custom (the saved custom order) | a custom provider order (e.g. daytona,e2b:us-east), which switches to custom',
      )
      .option(
        '--weights <entry=percent,...|none>',
        "the custom order's traffic split, adding up to 100 (e.g. daytona=70,e2b=30); none walks the order as saved",
      )
      .option(
        '--fallback-strategy <none|auto|cheapest>',
        'after the custom order: none stops there; auto or cheapest tries every other provider in that order',
      )
      .option('--byok-only', "org-wide: never use ComputeSDK's managed accounts")
      .option('--no-byok-only', "org-wide: use ComputeSDK's managed accounts alongside your keys")
      .option(
        '--byok-provider <provider=mode>',
        `org-wide: a provider's key vs its managed account: first (key, then managed) | fallback (managed, then key) | only (key alone) (repeatable)`,
        (v, a: string[]) => a.concat(v),
        [] as string[],
      )
      .option('--byok <mode>', `deprecated: one mode for every keyed provider: ${BYOK_MODES.join(' | ')}`)
      .option(
        '--byok-order <providers>',
        lane === 'sandboxes'
          ? 'the stored BYOK list (e.g. tensorlake,blaxel); "inherit" uses the Actions list. Placement order is --routing'
          : 'the stored BYOK list (e.g. tensorlake,blaxel). Placement order is --routing',
      )
      .option(
        '--min-lifetime <duration|none>',
        'only place on providers that keep a sandbox running at least this long, e.g. 24h; requests can ask for more, not less; none clears it',
      )
      .option(
        '--pause <files|memory|none>',
        'only place on providers that can pause a sandbox: files (the filesystem survives) or memory (running processes survive too); requests can raise it, not lower it; none clears it',
      )
      // Pre-router spelling of --byok-order, kept for existing scripts.
      .addOption(new Option('--order <providers>').hideHelp()),
  );
  set
    .option(
      '--warm-pool <provider[:region]=n>',
      `warm pool size per BYOK entry, 0..${MAX_WARM_POOL_SIZE}; 0 clears it (repeatable)`,
      (v, a: string[]) => a.concat(v),
      [] as string[],
    );
  if (lane === 'sandboxes') {
    set.option(
      '--os <linux|macos|windows|none>',
      'the OS a sandbox that names none boots: macos places it only on providers that boot macOS (Tuist, Offstage, Daytona, Namespace), windows only on providers that boot Windows (AWS EC2, Namespace), on your own key or a ComputeSDK managed account; a create can still pass --os linux unless routing is locked; none (or linux) clears it',
    );
  }
  if (lane === 'actions') {
    set.option(
      '--snapshot-pool <provider[:region]=n>',
      `snapshot cap per BYOK entry, 0..${MAX_SNAPSHOT_POOL_SIZE}; 0 clears it (repeatable)`,
      (v, a: string[]) => a.concat(v),
      [] as string[],
    );
  }
  // Caps and order types price the compute market, which is not generally
  // available; accepted, but kept out of help.
  set
    .addOption(new Option('--cap <size=rate>').hideHelp().argParser((v, a: string[] = []) => a.concat(v)).default([]))
    .addOption(new Option('--general-cap <rate|none>').hideHelp())
    .addOption(new Option('--order-type <type>').hideHelp());

  set.action(async (opts: CommonOpts & {
    routing?: string;
    weights?: string;
    fallbackStrategy?: string;
    byokOnly?: boolean;
    byokProvider?: string[];
    byok?: string;
    byokOrder?: string;
    order?: string;
    minLifetime?: string;
    pause?: string;
    os?: string;
    cap: string[];
    generalCap?: string;
    orderType?: string;
    warmPool?: string[];
    snapshotPool?: string[];
  }) => {
    try {
      const routing: Record<string, unknown> = {};
      if (opts.routing !== undefined) {
        // "default" is the old name of auto (formerly computesdk); older servers only know it.
        routing.routing =
          opts.routing === 'default' || (MANAGED_STRATEGIES as readonly string[]).includes(opts.routing)
            ? opts.routing
            : providerList('--routing', opts.routing);
      }
      if (opts.weights !== undefined) routing.customWeights = parseWeights(opts.weights);
      if (opts.fallbackStrategy !== undefined) routing.fallbackStrategy = parseFallbackStrategy(opts.fallbackStrategy);
      if (opts.byokOnly !== undefined) routing.byokOnly = opts.byokOnly;
      if (opts.byokProvider && opts.byokProvider.length > 0) {
        const modes: Record<string, ProviderByokMode> = {};
        for (const entry of opts.byokProvider) {
          const { provider, mode } = parseByokProvider(entry);
          modes[provider] = mode;
        }
        routing.byokProviders = modes;
      }
      if (opts.byok !== undefined) {
        if (!(BYOK_MODES as readonly string[]).includes(opts.byok)) {
          throw new Error(`--byok must be one of ${BYOK_MODES.join(', ')}.`);
        }
        routing.byok = opts.byok;
      }
      if (opts.byokOrder !== undefined && opts.order !== undefined) {
        throw new Error('--order is the old name of --byok-order; pass one.');
      }
      const byokOrder = opts.byokOrder ?? opts.order;
      if (byokOrder !== undefined) {
        const flag = opts.byokOrder !== undefined ? '--byok-order' : '--order';
        routing.byokOrder =
          (byokOrder === 'inherit' && lane === 'sandboxes') || (byokOrder === 'default' && lane === 'actions')
            ? []
            : providerList(flag, byokOrder);
      }
      // The server merges the rules it's sent; the others keep their saved values.
      const rules: Record<string, unknown> = {};
      if (opts.minLifetime !== undefined) {
        rules.minLifetimeMs = opts.minLifetime.trim() === 'none' ? null : parseDuration(opts.minLifetime, '--min-lifetime');
      }
      if (opts.pause !== undefined) {
        rules.requirePause = opts.pause.trim() === 'none' ? null : parsePauseMode(opts.pause, '--pause');
      }
      if (opts.os !== undefined) rules.defaultOs = opts.os.trim() === 'none' ? null : parseOs(opts.os);
      if (Object.keys(rules).length > 0) routing.rules = rules;

      const settingsBody: Record<string, unknown> = {};
      if (opts.cap.length > 0) {
        const caps: Record<string, Rate | null> = {};
        for (const entry of opts.cap) {
          const { size, cap } = parseSizeCap(entry);
          caps[size] = cap;
        }
        settingsBody.marketCaps = caps;
      }
      if (opts.generalCap !== undefined) {
        settingsBody.marketCap = opts.generalCap === 'none' ? null : parseMaxPrice(opts.generalCap, undefined);
      }
      if (opts.orderType !== undefined) {
        if (lane === 'sandboxes' && opts.orderType === 'inherit') {
          settingsBody.marketOrderType = null;
        } else if (opts.orderType === 'limit' || opts.orderType === 'market') {
          settingsBody.marketOrderType = opts.orderType;
        } else {
          throw new Error('--order-type must be limit or market.');
        }
      }
      if (opts.warmPool && opts.warmPool.length > 0) {
        settingsBody.warmPool = poolPatch(opts.warmPool, parseWarmPoolFlag);
      }
      if (opts.snapshotPool && opts.snapshotPool.length > 0) {
        settingsBody.snapshotPool = poolPatch(opts.snapshotPool, parseSnapshotPoolFlag);
      }
      // The router and the pools are two endpoints; one command never
      // half-applies, so it changes one or the other.
      if (Object.keys(routing).length > 0 && Object.keys(settingsBody).length > 0) {
        throw new Error(
          `Change routing (--routing, --weights, --fallback-strategy, --byok-only, --byok-provider, --byok, --byok-order, --min-lifetime, --pause${lane === 'sandboxes' ? ', --os' : ''}) and pools in separate commands.`,
        );
      }
      if (Object.keys(routing).length === 0 && Object.keys(settingsBody).length === 0) {
        throw new Error(
          lane === 'sandboxes'
            ? 'Nothing to change — pass --routing, --weights, --fallback-strategy, --byok-only, --byok-provider, --byok-order, --min-lifetime, --pause, --os, or --warm-pool.'
            : 'Nothing to change — pass --routing, --weights, --fallback-strategy, --byok-only, --byok-provider, --byok-order, --min-lifetime, --pause, --warm-pool, or --snapshot-pool.',
        );
      }
      const c = await deps.client(opts);
      if (Object.keys(routing).length > 0) await c.patch<LaneRouting>(`/api/v1/${lane}/routing`, routing);
      if (Object.keys(settingsBody).length > 0) await c.patch<LaneSettings>(`/api/v1/${lane}/settings`, settingsBody);
      deps.output(opts, await show(c), print);
    } catch (e) {
      settingsFail(e, opts, lane, 'change', deps);
    }
  });
}
