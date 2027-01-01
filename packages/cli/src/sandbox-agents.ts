/**
 * `compute sandboxes prompt|replies|fleet` — plain sandboxes with an agent
 * harness module (claudecode, opencode, pi, codex) take prompts like an
 * agent does: `/api/v1/sandboxes/{id}/messages`, the same conversation
 * `compute agents prompt|replies` reads, through the same harness adapters.
 * `fleet` creates up to 50 such sandboxes from one create body
 * (`/api/v1/sandboxes/fleet`), each with its own conversation and optional
 * first prompt.
 *
 * sandboxes.ts passes in its create flags, body builder and current-instance
 * resolution (it imports this module, so a runtime import back would cycle).
 */

import type { Command } from 'commander';
import pc from 'picocolors';
import { readFileSync } from 'node:fs';
import { client, fail, output, safeTerm, type CommonOpts } from './actions.js';
import { promptCommand, repliesCommand, type PromptOpts, type RepliesOpts } from './agents.js';
import { printTurn, type ConversationTurn } from './conversation.js';

export const FLEET_MAX = 50;

export interface FleetResponse {
  fleet: { id: string; count: number; harness: string; created: number; failed: number };
  sandboxes: { index: number; sandbox: { id: string; provider?: string | null; status?: string; setupStatus?: string; label?: string | null }; turn: ConversationTurn | null; replayed?: true }[];
  errors: { index: number; status: number; error: string }[];
}

export interface SandboxAgentDeps {
  addCreateFlags: (c: Command) => Command;
  buildCreateBody: (opts: Record<string, unknown>) => Record<string, unknown>;
  /** The `[sandboxId]` slot: a UUID, COMPUTE_INSTANCE, or this directory's pick. */
  resolveId: (argId: string | undefined, opts: CommonOpts) => string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sandboxPath = (id: string) => `/api/v1/sandboxes/${encodeURIComponent(id)}`;

const authFlags = (c: Command) =>
  c.option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--org <slug>', 'organization slug for this command (or $COMPUTE_ORG)')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--json', 'print the raw response');

/** `--prompts-file`: a JSON array with one first prompt (or null) per sandbox. */
function readPrompts(path: string, count: number): (string | null)[] {
  const parsed: unknown = JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf8'));
  if (!Array.isArray(parsed) || !parsed.every((p) => p === null || typeof p === 'string')) {
    throw new Error('--prompts-file must hold a JSON array of strings (or null for no first prompt)');
  }
  if (parsed.length !== count) throw new Error(`--prompts-file has ${parsed.length} prompts for --count ${count}`);
  return parsed as (string | null)[];
}

export function buildFleetBody(opts: Record<string, unknown> & { count?: string; promptsFile?: string; idempotencyKey?: string; prompt?: string; module?: string[] }, deps: Pick<SandboxAgentDeps, 'buildCreateBody'>): Record<string, unknown> {
  const count = Number(opts.count);
  if (!Number.isInteger(count) || count < 1 || count > FLEET_MAX) throw new Error(`--count must be a whole number from 1 to ${FLEET_MAX}`);
  if (opts.prompt !== undefined && opts.promptsFile !== undefined) throw new Error('Pass --prompt or --prompts-file, not both.');
  if (!opts.module?.length && opts.template === undefined) {
    throw new Error('A fleet runs an agent harness: pass --module claudecode|opencode|pi|codex (or a --template with one).');
  }
  const body = deps.buildCreateBody(opts);
  body.count = count;
  if (opts.promptsFile !== undefined) body.prompts = readPrompts(opts.promptsFile, count);
  if (opts.idempotencyKey !== undefined) body.idempotencyKey = opts.idempotencyKey;
  return body;
}

function printFleet(r: FleetResponse): void {
  const tone = r.fleet.failed === 0 ? pc.green : r.fleet.created === 0 ? pc.red : pc.yellow;
  console.log(`fleet ${safeTerm(r.fleet.id)}  ${safeTerm(r.fleet.harness)}  ${tone(`${r.fleet.created}/${r.fleet.count} created`)}${r.fleet.failed ? pc.red(`  ${r.fleet.failed} failed`) : ''}`);
  for (const s of r.sandboxes) {
    const setup = s.sandbox.setupStatus ? `  setup ${safeTerm(s.sandbox.setupStatus)}` : '';
    const turn = s.turn ? `  turn ${safeTerm(s.turn.id)} ${safeTerm(s.turn.state)}` : '';
    console.log(`  #${s.index}  ${safeTerm(s.sandbox.id)}  ${safeTerm(s.sandbox.provider ?? 'unknown')}${setup}${turn}${s.replayed ? pc.dim('  (replayed)') : ''}`);
  }
  for (const e of r.errors) console.log(pc.red(`  #${e.index} refused (${e.status}): ${safeTerm(e.error)}`));
}

export function registerSandboxAgentCommands(cmd: Command, deps: SandboxAgentDeps): void {
  authFlags(
    cmd
      .command('prompt [sandboxId] [message]')
      .description('Prompt the agent harness on a sandbox (claudecode, opencode, pi or codex module): a turn starts and runs on; a follow-up continues the session')
      .option('--file <path>', 'read the message from a file (- for stdin)')
      .option('--new', 'start a new session instead of continuing the last one')
      .option('--wait', 'hold until the turn ends and print its reply (exit 1 unless it is done)')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 30m)'),
  ).action(async (argId: string | undefined, message: string | undefined, opts: PromptOpts) => {
    let id: string;
    try {
      // One operand that isn't a sandbox ID is the message, for the current sandbox.
      if (argId !== undefined && message === undefined && !UUID_RE.test(argId)) [argId, message] = [undefined, argId];
      id = deps.resolveId(argId, opts);
    } catch (e) {
      fail(e, opts);
    }
    await promptCommand(sandboxPath(id), 'sandboxes', id, message, opts);
  });

  authFlags(
    cmd
      .command('replies [sandboxId]')
      .alias('messages')
      .description('A sandbox agent harness\'s conversation, newest turn first: prompts, state, what it is doing, replies')
      .option('--limit <n>', 'how many turns (default 5)')
      .option('--turn <turnId>', 'one turn, with its whole reply')
      .option('--wait', 'hold while the newest (or --turn) turn is queued or running')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 30m)'),
  ).action(async (argId: string | undefined, opts: RepliesOpts) => {
    let id: string;
    try {
      id = deps.resolveId(argId, opts);
    } catch (e) {
      fail(e, opts);
    }
    await repliesCommand(sandboxPath(id), opts);
  });

  authFlags(
    deps.addCreateFlags(
      cmd
        .command('fleet')
        .description(`Create up to ${FLEET_MAX} promptable sandboxes with an agent harness module from one create body, each with its own conversation and first prompt`)
        .requiredOption('--count <n>', `how many sandboxes, 1 to ${FLEET_MAX}`),
    )
      .option('--prompts-file <path>', 'one first prompt per sandbox: a JSON array of strings or null (- for stdin); --prompt gives them all the same one')
      .option('--idempotency-key <key>', 'a retry with the same key returns the sandboxes already made and creates only the missing ones'),
  ).action(async (opts: CommonOpts & Record<string, unknown>) => {
    try {
      const body = buildFleetBody(opts, deps);
      const c = await client(opts);
      const res = await c.post<FleetResponse>('/api/v1/sandboxes/fleet', body);
      output(opts, res, (r) => {
        printFleet(r);
        const first = r.sandboxes[0];
        if (first) {
          console.error(pc.dim(first.turn
            ? `Follow a reply: compute sandboxes replies ${safeTerm(first.sandbox.id)} --wait`
            : `Prompt one: compute sandboxes prompt ${safeTerm(first.sandbox.id)} "…" --wait`));
        }
        for (const s of r.sandboxes) if (s.turn && s.turn.state === 'failed') printTurn(s.turn);
      });
      if (res.errors.length > 0) process.exitCode = 1;
    } catch (e) {
      fail(e, opts);
    }
  });
}
