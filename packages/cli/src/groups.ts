// Sandbox groups: `compute new --count N` creates N sandboxes together and
// returns once all of them are ready (or the group gives up), through the
// platform's POST /api/v1/sandboxes/groups. `compute sandboxes group <id>`
// reads one (`--wait` holds until it's done) or releases it (`--release`).

import type { Command } from 'commander';
import pc from 'picocolors';
import type { ActionsClient } from './actions-client.js';
import { client, fail, output, safeTerm, type CommonOpts } from './actions.js';
import { parseDuration } from './lifetime.js';

export interface GroupFlagOpts {
  count?: string;
  spares?: string;
  readyTimeout?: string;
  deadline?: string;
  maxAttempts?: string;
}

export interface SandboxGroupWire {
  id: string;
  state: 'starting' | 'ready' | 'partial' | 'failed' | 'released';
  count: number;
  spares: number;
  readyTimeoutMs: number;
  replace: boolean;
  deadline: string;
  maxAttempts: number;
  attempts: number;
  counts: { starting: number; ready: number; failed: number; released: number };
  failure: { status: number; message: string; code?: string } | null;
  errors?: { message: string; count: number }[];
  sandboxes: { id: string; provider: string | null; status: string; label: string | null }[];
  createdAt: string;
  finishedAt: string | null;
}

const GROUPS = '/api/v1/sandboxes/groups';
/** The platform's longest single `wait=ready` hold. */
const WAIT_MS = 25_000;
const DEFAULT_READY_TIMEOUT_MS = 60_000;

/** The group flags `compute new` / `compute sandboxes create` take. */
export function addGroupFlags(c: Command): Command {
  return c
    .option('--count <n>', 'create N sandboxes together and return once all are ready (a sandbox group)')
    .option('--spares <n>', 'with --count: start N extra; the first --count ready are kept and the rest destroyed')
    .option('--ready-timeout <duration>', 'with --count: how long one sandbox may take to be ready, e.g. 45s (default 60s)')
    .option('--deadline <duration>', 'with --count: replace slow and failed creates until this, e.g. 3m; then keep what is ready')
    .option('--max-attempts <n>', 'with --count: most creates the group may start, replacements included (default 2 × (count + spares))');
}

function positiveInt(value: string, flag: string, min = 1): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`${flag} must be an integer of at least ${min}`);
  return n;
}

/**
 * The group fields for the create body, or null without `--count`. The other
 * group flags only mean something with it.
 */
export function groupFields(opts: GroupFlagOpts): Record<string, number> | null {
  if (opts.count === undefined) {
    const stray = (['spares', 'readyTimeout', 'deadline', 'maxAttempts'] as const).find((k) => opts[k] !== undefined);
    if (stray) throw new Error(`--${stray.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} needs --count`);
    return null;
  }
  const fields: Record<string, number> = { count: positiveInt(opts.count, '--count') };
  if (opts.spares !== undefined) fields.spares = positiveInt(opts.spares, '--spares', 0);
  if (opts.readyTimeout !== undefined) fields.readyTimeoutMs = parseDuration(opts.readyTimeout, '--ready-timeout');
  if (opts.deadline !== undefined) fields.deadlineMs = parseDuration(opts.deadline, '--deadline');
  if (opts.maxAttempts !== undefined) fields.maxAttempts = positiveInt(opts.maxAttempts, '--max-attempts');
  return fields;
}

/** Reads the group until it stops starting, holding each request up to 25s. */
export async function waitForGroup(c: ActionsClient, group: SandboxGroupWire, budgetMs: number): Promise<SandboxGroupWire> {
  const until = Date.now() + budgetMs;
  while (group.state === 'starting' && Date.now() < until) {
    const waitMs = String(Math.max(0, Math.min(WAIT_MS, until - Date.now())));
    group = (await c.get<{ group: SandboxGroupWire }>(`${GROUPS}/${group.id}`, { wait: 'ready', waitMs })).group;
  }
  return group;
}

/** POST the group (the create body plus `fields`), then wait for it. */
export async function createGroup(c: ActionsClient, body: Record<string, unknown>, fields: Record<string, number>): Promise<SandboxGroupWire> {
  const { group } = await c.post<{ group: SandboxGroupWire }>(GROUPS, { ...body, ...fields });
  // The server gives up by its own deadline; allow a minute beyond it.
  const serverMs = fields.deadlineMs ?? fields.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  return waitForGroup(c, group, serverMs + 60_000);
}

export function printGroup(g: SandboxGroupWire): void {
  const tone = g.state === 'ready' ? pc.green : g.state === 'partial' || g.state === 'starting' ? pc.yellow : pc.red;
  const took = g.finishedAt && g.state !== 'released'
    ? ` in ${((Date.parse(g.finishedAt) - Date.parse(g.createdAt)) / 1000).toFixed(1)}s`
    : '';
  const ready = g.state === 'released' ? '' : `  ${g.counts.ready}/${g.count} ready${took}`;
  console.log(`group ${safeTerm(g.id)}  ${tone(safeTerm(g.state))}${ready}`);
  if (g.state === 'starting') console.log(pc.yellow(`  still starting: \`compute sandboxes group ${safeTerm(g.id)} --wait\` to keep waiting`));
  const extra = [
    g.spares > 0 ? `${g.spares} spare${g.spares === 1 ? '' : 's'}` : null,
    `${g.attempts} create${g.attempts === 1 ? '' : 's'} started`,
    g.counts.failed > 0 ? `${g.counts.failed} failed` : null,
    g.counts.released > 0 ? `${g.counts.released} released` : null,
  ].filter(Boolean).join(' · ');
  console.log(pc.dim(`  ${extra}`));
  if (g.failure) console.log(pc.red(`  stopped: ${safeTerm(g.failure.message)}`));
  for (const e of g.errors ?? []) console.log(pc.dim(`  ${e.count}× ${safeTerm(e.message)}`));
  for (const s of g.sandboxes) console.log(`  ${safeTerm(s.id)}  ${safeTerm(s.status)}  ${safeTerm(s.provider ?? 'unknown')}`);
}

/** How to use and release a group, on stderr so stdout stays scriptable. */
export function printGroupNextSteps(g: SandboxGroupWire): void {
  if (g.sandboxes.length === 0) return;
  console.error('');
  console.error('Use them:');
  const steps: [string, string][] = [
    [`compute exec ${safeTerm(g.sandboxes[0].id)} echo hello`, 'run a command on one'],
    [`compute sandboxes group ${safeTerm(g.id)} --release`, 'destroy every sandbox in the group'],
  ];
  const width = Math.max(...steps.map(([command]) => command.length));
  for (const [command, does] of steps) console.error(`  ${command.padEnd(width)}  ${pc.dim(does)}`);
  console.error(pc.dim('They run and bill until they time out or are destroyed.'));
}

/** `compute sandboxes group <id>`: read a group, wait for it, or release it. */
export function registerGroupCommands(cmd: Command): void {
  cmd
    .command('group')
    .description('Show a sandbox group (from `compute new --count`); --wait holds until it is ready, --release destroys it')
    .argument('<groupId>', 'the group ID `compute new --count` printed')
    .option('--wait', 'hold until the group stops starting')
    .option('--release', 'stop the group and destroy every sandbox it started, the ready ones included')
    .option('-q, --quiet', 'print only the ready sandbox IDs')
    .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--json', 'print the raw response')
    .action(async (groupId: string, opts: CommonOpts & { wait?: boolean; release?: boolean; quiet?: boolean }) => {
      try {
        if (opts.wait && opts.release) throw new Error('--wait and --release cannot be combined');
        if (opts.quiet && opts.json) throw new Error('--quiet and --json cannot be combined');
        const c = await client(opts);
        let group: SandboxGroupWire;
        if (opts.release) {
          group = (await c.del<{ group: SandboxGroupWire }>(`${GROUPS}/${groupId}`)).group;
        } else {
          group = (await c.get<{ group: SandboxGroupWire }>(`${GROUPS}/${groupId}`)).group;
          if (opts.wait) group = await waitForGroup(c, group, Date.parse(group.deadline) - Date.now() + 60_000);
        }
        if (opts.quiet) {
          for (const s of group.sandboxes) console.log(safeTerm(s.id));
          return;
        }
        output(opts, group, printGroup);
        if (opts.release && !opts.json) console.error(pc.dim('Released: its sandboxes are being destroyed.'));
        if (opts.wait && group.state === 'starting') process.exitCode = 1;
      } catch (e) {
        fail(e, opts);
      }
    });
}
