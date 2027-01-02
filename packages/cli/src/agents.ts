/**
 * `compute agents` (alias `ag`) — agents on sandboxes, over the platform's
 * `/api/v1/agents` API: a persistent sandbox running an agent harness
 * (Claude Code, OpenCode, Pi, Hermes, OpenClaw, …) you create, prompt, read
 * replies from, pause, resume and destroy. An agent's id is its sandbox id,
 * so `compute sandboxes …` reaches the same box. Plain sandboxes with a
 * harness module take prompts with `compute sandboxes prompt|replies|fleet`,
 * and repo-bound coding tasks are `compute tasks`.
 *
 * Auth: identical to `compute sandboxes`/`compute actions` — --api-key /
 * COMPUTE_API_KEY / the stored `compute login` session, --org for a one-off
 * org. Types mirror benchmarks-platform lib/api/v1-contract/agents.ts by hand;
 * the API is the contract.
 */

import { Command } from 'commander';
import pc from 'picocolors';
import { readFileSync } from 'node:fs';
import { client, fail, output, safeTerm, usageErrorOutput, type CommonOpts } from './actions.js';
import { confirmWrite } from './confirm.js';
import {
  messageFrom,
  polling,
  printConversation,
  printTurn,
  readConversation,
  turnExitCode,
  waitForTurn,
  type ConversationTurn,
} from './conversation.js';
import { parseDuration } from './lifetime.js';
import { printLaneRouting, type LaneRouting } from './settings.js';

// ─── Wire types (mirror benchmarks-platform lib/api/v1-contract/agents.ts) ──

export type AgentVisibility = 'private' | 'team' | 'org' | 'crew';

export interface Agent {
  sandboxId: string;
  name: string;
  slug: string | null;
  kind: string;
  apps: string[];
  visibility: AgentVisibility;
  teamId: string | null;
  crewId: string | null;
  provider: string;
  size: string;
  status: string;
  providerSandboxId: string | null;
  createdAt: string;
  expiresAt: string | null;
  managed: boolean;
  pageUrl: string;
  mine: boolean;
  promptable: boolean;
}

export interface AgentProgress {
  step: string;
  state: 'running' | 'ready' | 'failed';
  error?: string;
  updatedAt?: string;
}

export interface AgentDetail extends Agent {
  progress: AgentProgress | null;
  urls: Record<string, string> | null;
}

export interface ModelSource {
  id: string;
  kind: 'subscription' | 'gateway' | 'org-default';
  name: string;
  account: string | null;
  forBox: { kinds: string[]; create: Record<string, unknown>; privateOnly: boolean } | null;
  forSubBoxes: { agents: string[]; create: Record<string, unknown>; privateOnly: boolean } | null;
  boxUnavailable: string | null;
}

export interface ModelSources {
  sources: ModelSource[];
  personal: boolean;
  defaults: { box: string | null; subBoxes: string | null };
}

const AGENTS = '/api/v1/agents';
const agentPath = (id: string) => `${AGENTS}/${encodeURIComponent(id)}`;
/** Default `--wait` budgets: setup takes minutes; a turn can run for hours. */
const SETUP_WAIT_MS = 15 * 60_000;
const TURN_WAIT_MS = 30 * 60_000;

// ─── Shared helpers ──────────────────────────────────────────────────────────

/** `--body '{"…"}'` or `--body @file.json`: a JSON object merged under the flags. */
export function readJsonObject(value: string, flag: string): Record<string, unknown> {
  const text = value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${flag} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${flag} must be a JSON object`);
  return parsed as Record<string, unknown>;
}

/** Drops undefined fields so the server sees only what was set. */
export function compact<T extends Record<string, unknown>>(body: T): T {
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

export function authOpts(cmd: Command): Command {
  return cmd
    .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--org <slug>', 'organization slug (or COMPUTE_ORG)')
    .option('--json', 'print the raw response');
}

export function formatLocalTime(iso: string | null): string {
  if (iso === null) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** `owner/repo` or a GitHub URL → the URL the create takes. */
function githubRepoUrl(repo: string): string {
  if (/^https?:\/\//.test(repo)) return repo;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`--repo "${repo}" must be owner/repo or a GitHub URL`);
  return `https://github.com/${repo}`;
}

function parseEnvPairs(pairs: string[]): Record<string, string> | undefined {
  if (pairs.length === 0) return undefined;
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new Error(`--env "${pair}" must be KEY=VALUE`);
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return env;
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function statusTone(status: string): (s: string) => string {
  return status === 'running' ? pc.green : status === 'destroyed' || status === 'failed' ? pc.red : pc.yellow;
}

export function printAgent(a: Agent): void {
  const flags = [a.mine ? 'mine' : null, a.promptable ? 'promptable' : null, a.managed ? 'managed' : 'byok'].filter(Boolean).join(' · ');
  console.log(
    `${safeTerm(a.sandboxId)}  ${pc.cyan(safeTerm(a.name))}  ${safeTerm(a.kind)}  ${statusTone(a.status)(safeTerm(a.status))}  ${safeTerm(a.provider)}/${safeTerm(a.size)}  ${safeTerm(a.visibility)}  ${pc.dim(flags)}  ${pc.dim(formatLocalTime(a.createdAt))}`,
  );
}

function printAgentDetail(a: AgentDetail | Agent): void {
  printAgent(a);
  console.log(pc.dim(`  apps: ${safeTerm(a.apps.join(', ') || '—')}  expires: ${formatLocalTime(a.expiresAt)}`));
  console.log(`  page: ${safeTerm(a.pageUrl)}`);
  if ('progress' in a && a.progress) {
    const p = a.progress;
    const tone = p.state === 'ready' ? pc.green : p.state === 'failed' ? pc.red : pc.yellow;
    console.log(`  setup: ${tone(safeTerm(p.state))}  ${safeTerm(p.step)}${p.error ? `  ${pc.red(safeTerm(p.error))}` : ''}`);
  }
  if ('urls' in a && a.urls) {
    for (const [name, url] of Object.entries(a.urls)) console.log(`  ${safeTerm(name)}: ${safeTerm(url)}`);
  }
}

function printModelSources(r: ModelSources): void {
  if (r.sources.length === 0) console.log('No model sources: connect a gateway or save a subscription on the dashboard.');
  for (const s of r.sources) {
    const isDefault = [r.defaults.box === s.id ? 'default for the agent' : null, r.defaults.subBoxes === s.id ? 'default for sub-boxes' : null].filter(Boolean).join(', ');
    console.log(`${pc.cyan(safeTerm(s.id))}  ${safeTerm(s.name)}  ${safeTerm(s.kind)}${s.account ? `  ${safeTerm(s.account)}` : ''}${isDefault ? `  ${pc.green(isDefault)}` : ''}`);
    if (s.forBox) console.log(pc.dim(`  agent kinds: ${safeTerm(s.forBox.kinds.join(', '))}  create: ${safeTerm(JSON.stringify(s.forBox.create))}${s.forBox.privateOnly ? '  (private only)' : ''}`));
    if (s.forSubBoxes) console.log(pc.dim(`  sub-box agents: ${safeTerm(s.forSubBoxes.agents.join(', '))}  create: ${safeTerm(JSON.stringify(s.forSubBoxes.create))}`));
    if (s.boxUnavailable) console.log(pc.dim(`  not for the agent itself: ${safeTerm(s.boxUnavailable)}`));
  }
  if (!r.personal) console.log(pc.dim('An org API key lists the org\'s sources only: subscriptions belong to a person.'));
}

/** Reads the agent until its setup stops running (ready or failed) or it stops running. */
async function waitForSetup(c: Awaited<ReturnType<typeof client>>, id: string, budgetMs: number): Promise<{ agent: AgentDetail; timedOut: boolean }> {
  const until = Date.now() + budgetMs;
  for (;;) {
    const { agent } = await c.get<{ agent: AgentDetail }>(agentPath(id));
    const settled = agent.progress?.state === 'ready' || agent.progress?.state === 'failed'
      || !['creating', 'running', 'starting'].includes(agent.status);
    if (settled) return { agent, timedOut: false };
    if (Date.now() >= until) return { agent, timedOut: true };
    await polling.sleep(Math.max(0, Math.min(polling.intervalMs, until - Date.now())));
  }
}

const setupFailed = (a: AgentDetail) => a.progress?.state === 'failed';

// ─── Commands ────────────────────────────────────────────────────────────────

type CreateOpts = CommonOpts & {
  name?: string; visibility?: string; team?: string; provider?: string; size?: string; timeout?: string;
  prompt?: string; promptFile?: string; subscription?: string; gateway?: string; model?: string;
  repo: string[]; env: string[]; body?: string; wait?: boolean; waitTimeout?: string;
};

/** The POST /api/v1/agents body from the create flags, over `--body`. */
export function buildAgentCreateBody(kind: string, opts: CreateOpts): Record<string, unknown> {
  const body: Record<string, unknown> = opts.body ? readJsonObject(opts.body, '--body') : {};
  body.kind = kind;
  if (opts.prompt !== undefined && opts.promptFile !== undefined) throw new Error('Pass --prompt or --prompt-file, not both.');
  const prompt = opts.promptFile !== undefined ? readFileSync(opts.promptFile === '-' ? 0 : opts.promptFile, 'utf8') : opts.prompt;
  if (opts.model !== undefined && opts.gateway === undefined) throw new Error('--model picks a model on --gateway; pass both.');
  if (opts.subscription !== undefined && opts.gateway !== undefined) throw new Error('Pass --subscription or --gateway, not both.');
  if (opts.subscription !== undefined) {
    if (opts.subscription === 'claude') body.model = { provider: 'claude', saved: true };
    else if (opts.subscription === 'chatgpt') body.model = { provider: 'chatgpt' };
    else throw new Error('--subscription must be claude (your saved Claude login) or chatgpt (signs in on the agent\'s page)');
  }
  if (opts.gateway !== undefined) {
    if (opts.model === undefined) throw new Error('--gateway needs --model (see `compute agents model-sources`).');
    body.inference = { gateway: opts.gateway, model: opts.model };
  }
  if (opts.repo.length > 0) body.github = { app: true, repos: opts.repo.map(githubRepoUrl) };
  if (opts.visibility !== undefined && !['private', 'team', 'org'].includes(opts.visibility)) {
    throw new Error('--visibility must be private, team or org');
  }
  if (opts.team !== undefined && opts.visibility === undefined) body.visibility = 'team';
  return compact(Object.assign(body, {
    name: opts.name,
    visibility: opts.visibility ?? body.visibility,
    teamId: opts.team,
    provider: opts.provider,
    size: opts.size,
    timeoutMs: opts.timeout === undefined ? undefined : parseDuration(opts.timeout, '--timeout'),
    env: parseEnvPairs(opts.env) ?? body.env,
    prompt: prompt ?? body.prompt,
  }));
}

const collect = (v: string, a: string[]) => a.concat(v);

export function registerAgentsCommands(program: Command): void {
  const cmd = program
    .command('agents')
    .alias('ag')
    .description('Agents on sandboxes: create, prompt, read replies, pause, resume and destroy (Claude Code, OpenCode, Pi, Hermes, …)')
    .enablePositionalOptions()
    .configureOutput({ outputError: usageErrorOutput });

  authOpts(cmd.command('list').alias('ls').description('List the agents you may use, newest first')).action(async (opts: CommonOpts) => {
    try {
      const c = await client(opts);
      const res = await c.get<{ agents: Agent[] }>(AGENTS);
      output(opts, res, (r) => {
        if (r.agents.length === 0) console.log('No agents yet — `compute agents create <kind>`.');
        for (const a of r.agents) printAgent(a);
      });
    } catch (e) {
      fail(e, opts);
    }
  });

  authOpts(
    cmd
      .command('create <kind>')
      .description('Create an agent: a persistent sandbox running <kind> (claudecode, opencode, pi, hermes, openclaw, full, nanobot, orca, n8n, …); bills until destroyed')
      .option('--name <name>', 'its name (default: generated)')
      .option('--visibility <visibility>', 'private (default: yours alone), team (with --team) or org')
      .option('--team <teamId>', 'the team a team agent belongs to')
      .option('--provider <provider>', 'the VM provider (default: your Agents router)')
      .option('--size <size>', 'platform size, e.g. medium or large (default: what its apps need)')
      .option('--timeout <duration>', 'destroy it this long after creation, e.g. 24h (default: runs until destroyed)')
      .option('--prompt <text>', 'a first prompt (Claude Code, OpenCode and Pi agents): runs once setup is done')
      .option('--prompt-file <path>', 'read the first prompt from a file (- for stdin)')
      .option('--subscription <claude|chatgpt>', 'run its agent on your saved Claude login, or your ChatGPT account (signs in on its page)')
      .option('--gateway <id>', 'run its agent on an org model gateway (with --model; see `compute agents model-sources`)')
      .option('--model <id>', 'the gateway model, with --gateway')
      .option('--repo <owner/repo>', 'GitHub repository (on the org\'s ComputeSDK GitHub App) to clone for it (repeatable)', collect, [] as string[])
      .option('--env <KEY=VALUE>', 'an environment variable for its agent (repeatable)', collect, [] as string[])
      .option('--body <json|@file>', 'the full create body (POST /api/v1/agents) as JSON; flags override its fields')
      .option('--wait', 'hold until its setup is ready (or failed)')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 15m)'),
  ).action(async (kind: string, opts: CreateOpts) => {
    try {
      const body = buildAgentCreateBody(kind, opts);
      const budgetMs = opts.waitTimeout ? parseDuration(opts.waitTimeout, '--wait-timeout') : SETUP_WAIT_MS;
      const c = await client(opts);
      const res = await c.post<{ agent: Agent; turn: ConversationTurn | null; note?: string }>(AGENTS, body);
      let detail: AgentDetail | null = null;
      let timedOut = false;
      if (opts.wait) {
        ({ agent: detail, timedOut } = await waitForSetup(c, res.agent.sandboxId, budgetMs));
      }
      const data = detail ? { ...res, agent: detail } : res;
      output(opts, data, (r) => {
        printAgentDetail(r.agent);
        if (r.turn) printTurn(r.turn);
        if (r.note) console.log(pc.yellow(safeTerm(r.note)));
        const id = safeTerm(r.agent.sandboxId);
        console.error(pc.dim(r.turn
          ? `Follow its reply: compute agents replies ${id} --wait`
          : `Prompt it: compute agents prompt ${id} "…" --wait`));
      });
      if (detail && (setupFailed(detail) || timedOut)) process.exitCode = 1;
    } catch (e) {
      fail(e, opts);
    }
  });

  authOpts(
    cmd
      .command('get <agentId>')
      .alias('describe')
      .description('Show one agent: status, setup progress, public URLs and its page')
      .option('--wait', 'hold until its setup is ready (or failed)')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 15m)'),
  ).action(async (id: string, opts: CommonOpts & { wait?: boolean; waitTimeout?: string }) => {
    try {
      const c = await client(opts);
      let agent: AgentDetail;
      let timedOut = false;
      if (opts.wait) ({ agent, timedOut } = await waitForSetup(c, id, opts.waitTimeout ? parseDuration(opts.waitTimeout, '--wait-timeout') : SETUP_WAIT_MS));
      else ({ agent } = await c.get<{ agent: AgentDetail }>(agentPath(id)));
      output(opts, { agent }, (r) => printAgentDetail(r.agent));
      if (opts.wait && (setupFailed(agent) || timedOut)) process.exitCode = 1;
    } catch (e) {
      fail(e, opts);
    }
  });

  authOpts(
    cmd
      .command('destroy <agentId>')
      .alias('delete')
      .alias('rm')
      .description('Destroy an agent: its VM, its disk and every agent\'s data on it')
      .option('-y, --yes', 'skip the confirmation'),
  ).action(async (id: string, opts: CommonOpts & { yes?: boolean }) => {
    try {
      await confirmWrite(`Destroy agent ${id}: its VM, disk and every agent's data on it?`, opts);
      const c = await client(opts);
      const res = await c.del<{ deleted: true; agent: Agent; note?: string }>(agentPath(id));
      output(opts, res, (r) => {
        console.log(`destroyed ${safeTerm(r.agent.sandboxId)} (${safeTerm(r.agent.name)})`);
        if (r.note) console.log(pc.yellow(safeTerm(r.note)));
      });
    } catch (e) {
      fail(e, opts);
    }
  });

  for (const [verb, description] of [
    ['pause', 'Pause an agent: files and apps are kept, compute stops (a managed agent pays for its disk instead)'],
    ['resume', 'Resume a paused agent: its apps start again with their files'],
  ] as const) {
    authOpts(cmd.command(`${verb} <agentId>`).description(description)).action(async (id: string, opts: CommonOpts) => {
      try {
        const c = await client(opts);
        const res = await c.post<{ agent: Agent }>(`${agentPath(id)}/${verb}`, {});
        output(opts, res, (r) => printAgent(r.agent));
      } catch (e) {
        fail(e, opts);
      }
    });
  }

  authOpts(
    cmd
      .command('prompt <agentId> [message]')
      .alias('send')
      .description('Prompt an agent: a turn starts on its sandbox and runs on after this returns; a follow-up continues the session')
      .option('--file <path>', 'read the message from a file (- for stdin)')
      .option('--new', 'start a new session instead of continuing the last one')
      .option('--wait', 'hold until the turn ends and print its reply (exit 1 unless it is done)')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 30m)'),
  ).action(async (id: string, message: string | undefined, opts: PromptOpts) => {
    await promptCommand(agentPath(id), 'agents', id, message, opts);
  });

  authOpts(
    cmd
      .command('replies <agentId>')
      .alias('messages')
      .description('An agent\'s conversation, newest turn first: prompts, state, what it is doing, replies')
      .option('--limit <n>', 'how many turns (default 5)')
      .option('--turn <turnId>', 'one turn, with its whole reply')
      .option('--wait', 'hold while the newest (or --turn) turn is queued or running')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 30m)'),
  ).action(async (id: string, opts: RepliesOpts) => {
    await repliesCommand(agentPath(id), opts);
  });

  authOpts(cmd.command('model-sources').description('The model sources you may pick for a new agent and its sub-boxes (no keys are returned)')).action(
    async (opts: CommonOpts) => {
      try {
        const c = await client(opts);
        const res = await c.get<ModelSources>(`${AGENTS}/model-sources`);
        output(opts, res, printModelSources);
      } catch (e) {
        fail(e, opts);
      }
    },
  );

  authOpts(cmd.command('routing').description('Show the org\'s Agents router: strategy, provider order and BYOK routing (change it on the dashboard or over MCP)')).action(
    async (opts: CommonOpts) => {
      try {
        const c = await client(opts);
        const res = await c.get<LaneRouting>(`${AGENTS}/routing`);
        output(opts, res, (r) => printLaneRouting(r, 'actions'));
      } catch (e) {
        fail(e, opts);
      }
    },
  );
}

// ─── prompt / replies, shared with `compute sandboxes prompt|replies` ────────

export type PromptOpts = CommonOpts & { file?: string; new?: boolean; wait?: boolean; waitTimeout?: string };
export type RepliesOpts = CommonOpts & { limit?: string; turn?: string; wait?: boolean; waitTimeout?: string };

/** POST `<base>/messages`, then (`--wait`) poll the turn until it ends. */
export async function promptCommand(base: string, noun: 'agents' | 'sandboxes', id: string, message: string | undefined, opts: PromptOpts): Promise<void> {
  try {
    const text = messageFrom(message, opts.file);
    const budgetMs = opts.waitTimeout ? parseDuration(opts.waitTimeout, '--wait-timeout') : TURN_WAIT_MS;
    const c = await client(opts);
    const res = await c.post<{ turn: ConversationTurn } & Record<string, unknown>>(`${base}/messages`, compact({ message: text, newConversation: opts.new ? true : undefined }));
    if (!opts.wait) {
      output(opts, res, (r) => {
        printTurn(r.turn);
        console.error(pc.dim(`Its reply: compute ${noun} replies ${safeTerm(id)} --turn ${safeTerm(r.turn.id)} --wait`));
      });
      return;
    }
    const { turn, timedOut } = await waitForTurn(c, base, { turnId: res.turn.id, budgetMs, quiet: opts.json });
    const final = turn ?? res.turn;
    output(opts, { ...res, turn: final }, (r) => {
      printTurn(r.turn);
      if (timedOut) console.error(pc.yellow(`Still ${safeTerm(r.turn.state)}: compute ${noun} replies ${safeTerm(id)} --turn ${safeTerm(r.turn.id)} --wait`));
    });
    process.exitCode = turnExitCode(final, timedOut);
  } catch (e) {
    fail(e, opts);
  }
}

/** GET `<base>/messages`; `--wait` polls while the turn is queued or running. */
export async function repliesCommand(base: string, opts: RepliesOpts): Promise<void> {
  try {
    if (opts.limit !== undefined && !/^\d+$/.test(opts.limit)) throw new Error('--limit must be a whole number');
    const budgetMs = opts.waitTimeout ? parseDuration(opts.waitTimeout, '--wait-timeout') : TURN_WAIT_MS;
    const c = await client(opts);
    if (!opts.wait) {
      output(opts, await readConversation(c, base, { limit: opts.limit, turnId: opts.turn }), (r) => printConversation(r.conversation));
      return;
    }
    const { conversation, turn, timedOut } = await waitForTurn(c, base, { turnId: opts.turn, limit: opts.limit, budgetMs, quiet: opts.json });
    output(opts, { conversation }, (r) => {
      printConversation(r.conversation);
      if (timedOut && turn) console.error(pc.yellow(`Still ${safeTerm(turn.state)} after --wait-timeout`));
    });
    process.exitCode = turn ? turnExitCode(turn, timedOut) : undefined;
  } catch (e) {
    fail(e, opts);
  }
}
