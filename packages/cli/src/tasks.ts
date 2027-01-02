/**
 * `compute tasks` — coding tasks over the platform's `/api/v1/tasks` API:
 * each runs a coding agent (Claude Code, OpenCode, Codex, Antigravity, Pi) on
 * its own routed sandbox against a GitHub repository the org's ComputeSDK
 * GitHub App is on, and reports back a reply, files or a pull request. Start
 * one, or a fleet of up to 50 (`--tasks-file`); follow, answer, revise,
 * cancel, and fetch the files a task handed back.
 *
 * Auth: identical to `compute sandboxes`/`compute agents`. Types mirror
 * benchmarks-platform lib/api/v1-contract/tasks.ts by hand; the API is the
 * contract.
 */

import { Command } from 'commander';
import pc from 'picocolors';
import { readFileSync, writeFileSync } from 'node:fs';
import { client, fail, output, safeTerm, usageErrorOutput, type CommonOpts } from './actions.js';
import { authOpts, compact, formatLocalTime, readJsonObject } from './agents.js';
import { confirmWrite } from './confirm.js';
import { polling } from './conversation.js';
import { parseDuration } from './lifetime.js';
import { SIZE_EXACT_HELP } from './sizes.js';

export const TASK_STATES = ['queued', 'starting', 'running', 'pr_open', 'needs_input', 'done', 'failed', 'canceled'] as const;
export type TaskState = (typeof TASK_STATES)[number];

export interface CodingTask {
  id: string;
  agent: string;
  repo: string;
  baseBranch: string;
  branch: string;
  deliver: 'report' | 'branch' | 'pr';
  webSearch: boolean | null;
  files: number;
  brief: string;
  model: string | null;
  answer: string | null;
  fromDashboard: boolean;
  startedVia: 'agent' | 'dashboard' | 'api';
  leadSandboxId: string | null;
  fleet: string | null;
  gateway: string | null;
  sandboxId: string | null;
  timeoutMs: number;
  deadlineAt: string | null;
  state: TaskState;
  reply: string | null;
  prUrl: string | null;
  error: string | null;
  modelUsage: {
    calls: number; failed: number; inputTokens: number; cacheReadTokens: number; outputTokens: number; costUsd: number | null;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface StartTasksResponse {
  fleet: string | null;
  tasks: CodingTask[];
  errors: { index: number; error: string }[];
}

const TASKS = '/api/v1/tasks';
const taskPath = (id: string) => `${TASKS}/${encodeURIComponent(id)}`;
const WAIT_MS = 60 * 60_000;

/** Still working: a later read may differ. needs_input and pr_open wait on you. */
export const taskActive = (t: CodingTask): boolean => t.state === 'queued' || t.state === 'starting' || t.state === 'running';

function stateTone(state: TaskState): (s: string) => string {
  if (state === 'done' || state === 'pr_open') return pc.green;
  if (state === 'failed' || state === 'canceled') return pc.red;
  return pc.yellow;
}

export function printTaskRow(t: CodingTask): void {
  console.log(
    `${safeTerm(t.id)}  ${stateTone(t.state)(safeTerm(t.state))}  ${safeTerm(t.repo)}  ${safeTerm(t.agent)}${t.model ? `/${safeTerm(t.model)}` : ''}  ${safeTerm(t.deliver)}${t.fleet ? `  fleet ${safeTerm(t.fleet)}` : ''}  ${pc.dim(formatLocalTime(t.createdAt))}`,
  );
}

export function printTask(t: CodingTask): void {
  printTaskRow(t);
  console.log(pc.dim(`  branch ${safeTerm(t.branch)} from ${safeTerm(t.baseBranch)}${t.sandboxId ? `  sandbox ${safeTerm(t.sandboxId)}` : ''}${t.gateway ? `  on ${safeTerm(t.gateway)}` : ''}`));
  console.log(pc.dim(`  > ${safeTerm(t.brief.length > 200 ? `${t.brief.slice(0, 200)}…` : t.brief)}`));
  if (t.reply) console.log(safeTerm(t.reply));
  if (t.prUrl) console.log(`  pull request: ${safeTerm(t.prUrl)}`);
  if (t.files > 0) console.log(pc.dim(`  ${t.files} file${t.files === 1 ? '' : 's'} handed back: compute tasks files ${safeTerm(t.id)}`));
  if (t.error) console.log(pc.red(`  ${safeTerm(t.error)}`));
  if (t.modelUsage) {
    const u = t.modelUsage;
    console.log(pc.dim(`  model: ${u.calls} calls, ${u.inputTokens} in / ${u.outputTokens} out${u.costUsd !== null ? `, $${u.costUsd.toFixed(4)}` : ''}`));
  }
  if (t.state === 'needs_input') console.log(pc.yellow(`  it asked a question: compute tasks answer ${safeTerm(t.id)} "…"`));
  if (t.state === 'pr_open') console.log(pc.dim(`  ask for changes: compute tasks revise ${safeTerm(t.id)} "…"`));
}

/** Reads each task until none is queued, starting or running, or the budget runs out. */
export async function waitForTasks(c: Awaited<ReturnType<typeof client>>, tasks: CodingTask[], budgetMs: number): Promise<{ tasks: CodingTask[]; timedOut: boolean }> {
  const until = Date.now() + budgetMs;
  let current = tasks;
  for (;;) {
    if (!current.some(taskActive)) return { tasks: current, timedOut: false };
    if (Date.now() >= until) return { tasks: current, timedOut: true };
    await polling.sleep(Math.max(0, Math.min(polling.intervalMs * 5, until - Date.now())));
    current = await Promise.all(current.map(async (t) => (taskActive(t) ? (await c.get<{ task: CodingTask }>(taskPath(t.id))).task : t)));
  }
}

const failedTask = (t: CodingTask) => t.state === 'failed' || t.state === 'canceled';

type StartOpts = CommonOpts & {
  repo?: string; brief?: string; briefFile?: string; agent?: string; model?: string; deliver?: string;
  baseBranch?: string; branch?: string; pr?: string; webSearch?: boolean; fleet?: string; gateway?: string;
  size?: string; sizeExact?: boolean; provider?: string; timeout?: string; tasksFile?: string; body?: string; wait?: boolean; waitTimeout?: string;
};

/** The POST /api/v1/tasks body from the start flags, over `--body`. */
export function buildTasksBody(opts: StartOpts): Record<string, unknown> {
  const body: Record<string, unknown> = opts.body ? readJsonObject(opts.body, '--body') : {};
  if (opts.brief !== undefined && opts.briefFile !== undefined) throw new Error('Pass --brief or --brief-file, not both.');
  const brief = opts.briefFile !== undefined ? readFileSync(opts.briefFile === '-' ? 0 : opts.briefFile, 'utf8') : opts.brief;
  if (opts.deliver !== undefined && !['report', 'branch', 'pr'].includes(opts.deliver)) throw new Error('--deliver must be report, branch or pr');
  let prNumber: number | undefined;
  if (opts.pr !== undefined) {
    prNumber = Number(opts.pr);
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('--pr must be a pull request number');
  }
  if (opts.tasksFile !== undefined) {
    const parsed: unknown = JSON.parse(readFileSync(opts.tasksFile === '-' ? 0 : opts.tasksFile, 'utf8'));
    const tasks = Array.isArray(parsed) ? parsed : (parsed as { tasks?: unknown })?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('--tasks-file must hold a JSON array of tasks (or {"tasks": [...]})');
    body.tasks = tasks;
  }
  const sandbox = compact({
    ...(body.sandbox as Record<string, unknown> | undefined),
    size: opts.size,
    sizeMatch: opts.sizeExact ? 'exact' : undefined,
    provider: opts.provider,
    timeoutMs: opts.timeout === undefined ? undefined : parseDuration(opts.timeout, '--timeout'),
  });
  compact(Object.assign(body, {
    repo: opts.repo,
    brief,
    agent: opts.agent,
    model: opts.model,
    deliver: opts.deliver,
    baseBranch: opts.baseBranch,
    branch: opts.branch,
    prNumber,
    webSearch: opts.webSearch,
    fleet: opts.fleet,
    gateway: opts.gateway,
    sandbox: Object.keys(sandbox).length > 0 ? sandbox : undefined,
  }));
  if (body.tasks === undefined && (body.repo === undefined || body.brief === undefined)) {
    throw new Error('A task needs --repo and --brief (or --brief-file); a fleet takes --tasks-file.');
  }
  return body;
}

function textArg(arg: string | undefined, file: string | undefined, what: string): string {
  if (arg !== undefined && file !== undefined) throw new Error(`Pass the ${what} or --file, not both.`);
  const text = file !== undefined ? readFileSync(file === '-' ? 0 : file, 'utf8') : arg;
  if (text === undefined || !text.trim()) throw new Error(`The ${what} is required: pass it as an argument or with --file.`);
  return text;
}

export function registerTasksCommands(program: Command): void {
  const cmd = program
    .command('tasks')
    .description('Coding tasks: a coding agent works a GitHub repo on its own sandbox and reports back (one, or a fleet of up to 50)')
    .enablePositionalOptions()
    .configureOutput({ outputError: usageErrorOutput });

  authOpts(
    cmd
      .command('start')
      .alias('create')
      .description('Start a coding task (--repo and --brief), or a fleet (--tasks-file); their sandboxes start after this returns')
      .option('--repo <owner/repo>', 'a repository the org\'s ComputeSDK GitHub App is on')
      .option('--brief <text>', 'the whole task: the agent sees only this and the repo')
      .option('--brief-file <path>', 'read the brief from a file (- for stdin)')
      .option('--agent <agent>', 'claude, opencode, codex, antigravity or pi (default: the model source\'s first)')
      .option('--model <model>', 'the model, as the model source names it')
      .option('--deliver <mode>', 'report (default: hand back a reply and files), branch, or pr')
      .option('--base-branch <branch>', 'the branch to start from (default: the repo\'s default)')
      .option('--branch <branch>', 'with --deliver branch: the branch to commit to')
      .option('--pr <number>', 'add commits to this open pull request (--deliver pr)')
      .option('--web-search', 'let the agent search the web (the default for an API task)')
      .option('--no-web-search', 'keep the agent off the web')
      .option('--fleet <name>', 'group the tasks under this name (list them with --fleet)')
      .option('--gateway <id>', 'the model source: an org gateway (e.g. openrouter) or, signed in, claude-login or chatgpt')
      .option('--size <size>', 'the task sandbox\'s platform size')
      .option('--size-exact', SIZE_EXACT_HELP)
      .option('--provider <provider>', 'place the task sandbox on this provider')
      .option('--timeout <duration>', 'each run\'s sandbox timeout, e.g. 2h (default 1h)')
      .option('--tasks-file <path>', 'a fleet: a JSON array of tasks, each over the flags (- for stdin)')
      .option('--body <json|@file>', 'the full start body (POST /api/v1/tasks) as JSON; flags override its fields')
      .option('--wait', 'hold until every task stops running (exit 1 if any failed)')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 1h)'),
  ).action(async (opts: StartOpts) => {
    try {
      const body = buildTasksBody(opts);
      const budgetMs = opts.waitTimeout ? parseDuration(opts.waitTimeout, '--wait-timeout') : WAIT_MS;
      const c = await client(opts);
      let res = await c.post<StartTasksResponse>(TASKS, body);
      let timedOut = false;
      if (opts.wait) {
        const waited = await waitForTasks(c, res.tasks, budgetMs);
        res = { ...res, tasks: waited.tasks };
        timedOut = waited.timedOut;
      }
      output(opts, res, (r) => {
        if (r.fleet) console.log(pc.bold(`fleet ${safeTerm(r.fleet)}`));
        for (const t of r.tasks) (opts.wait ? printTask : printTaskRow)(t);
        for (const e of r.errors) console.log(pc.red(`  task ${e.index} refused: ${safeTerm(e.error)}`));
        if (!opts.wait && r.tasks.length > 0) {
          console.error(pc.dim(r.fleet ? `Follow them: compute tasks list --fleet ${safeTerm(r.fleet)}` : `Follow it: compute tasks get ${safeTerm(r.tasks[0].id)} --wait`));
        }
      });
      if (res.errors.length > 0 || timedOut || (opts.wait && res.tasks.some(failedTask))) process.exitCode = 1;
    } catch (e) {
      fail(e, opts);
    }
  });

  authOpts(
    cmd
      .command('list')
      .alias('ls')
      .description('Coding tasks, newest first: the API\'s, and those of the agents you may edit')
      .option('--fleet <name>', 'only this fleet\'s tasks')
      .option('--state <state>', `only this state (repeatable): ${TASK_STATES.join(', ')}`, (v: string, a: string[]) => a.concat(v), [] as string[])
      .option('--limit <n>', 'at most this many (default 50, max 200)'),
  ).action(async (opts: CommonOpts & { fleet?: string; state: string[]; limit?: string }) => {
    try {
      const unknown = opts.state.filter((s) => !(TASK_STATES as readonly string[]).includes(s));
      if (unknown.length > 0) throw new Error(`--state must be one of ${TASK_STATES.join(', ')}`);
      if (opts.limit !== undefined && !/^\d+$/.test(opts.limit)) throw new Error('--limit must be a whole number');
      const c = await client(opts);
      const res = await c.get<{ tasks: CodingTask[]; counts: Record<string, number> }>(TASKS, {
        fleet: opts.fleet,
        state: opts.state.length > 0 ? opts.state : undefined,
        limit: opts.limit,
      });
      output(opts, res, (r) => {
        if (r.tasks.length === 0) console.log('No coding tasks — `compute tasks start --repo owner/repo --brief "…"`.');
        for (const t of r.tasks) printTaskRow(t);
        const counts = Object.entries(r.counts).map(([s, n]) => `${n} ${safeTerm(s)}`).join(' · ');
        if (counts) console.log(pc.dim(counts));
      });
    } catch (e) {
      fail(e, opts);
    }
  });

  authOpts(
    cmd
      .command('get <taskId>')
      .alias('status')
      .description('One coding task: its state, reply or question, pull request and model usage')
      .option('--wait', 'hold until it stops running (exit 1 if it failed)')
      .option('--wait-timeout <duration>', 'with --wait: give up after this long (default 1h)'),
  ).action(async (id: string, opts: CommonOpts & { wait?: boolean; waitTimeout?: string }) => {
    try {
      const c = await client(opts);
      let { task } = await c.get<{ task: CodingTask }>(taskPath(id));
      let timedOut = false;
      if (opts.wait) {
        const waited = await waitForTasks(c, [task], opts.waitTimeout ? parseDuration(opts.waitTimeout, '--wait-timeout') : WAIT_MS);
        task = waited.tasks[0];
        timedOut = waited.timedOut;
      }
      output(opts, { task }, (r) => printTask(r.task));
      if (opts.wait && (timedOut || failedTask(task))) process.exitCode = 1;
    } catch (e) {
      fail(e, opts);
    }
  });

  for (const [verb, field, description] of [
    ['answer', 'answer', 'Answer a task\'s question (state needs_input): it resumes its saved session on a new sandbox'],
    ['revise', 'feedback', 'Ask for changes on a task\'s open pull request (state pr_open): the same task pushes more commits'],
  ] as const) {
    authOpts(
      cmd
        .command(`${verb} <taskId> [${field}]`)
        .description(description)
        .option('--file <path>', `read the ${field} from a file (- for stdin)`),
    ).action(async (id: string, text: string | undefined, opts: CommonOpts & { file?: string }) => {
      try {
        const value = textArg(text, opts.file, field);
        const c = await client(opts);
        const res = await c.post<{ task: CodingTask }>(`${taskPath(id)}/${verb}`, { [field]: value });
        output(opts, res, (r) => printTaskRow(r.task));
      } catch (e) {
        fail(e, opts);
      }
    });
  }

  authOpts(
    cmd
      .command('cancel <taskId>')
      .description('Stop a task and delete its sandbox; one that already ended stays as it is')
      .option('-y, --yes', 'skip the confirmation'),
  ).action(async (id: string, opts: CommonOpts & { yes?: boolean }) => {
    try {
      await confirmWrite(`Cancel task ${id} and delete its sandbox?`, opts);
      const c = await client(opts);
      const res = await c.post<{ task: CodingTask }>(`${taskPath(id)}/cancel`, {});
      output(opts, res, (r) => printTaskRow(r.task));
    } catch (e) {
      fail(e, opts);
    }
  });

  authOpts(
    cmd
      .command('files <taskId>')
      .description('A 10-minute link to the files a task handed back (a .tar.gz); -o downloads it')
      .option('-o, --output <path>', 'download the archive to this path'),
  ).action(async (id: string, opts: CommonOpts & { output?: string }) => {
    try {
      const c = await client(opts);
      const res = await c.get<{ task: CodingTask; url: string | null }>(`${taskPath(id)}/files`);
      if (opts.output !== undefined) {
        if (res.url === null) throw new Error('This task handed back no files.');
        const url = new URL(res.url);
        if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw new Error('Refusing a non-https download link.');
        const download = await fetch(url);
        if (!download.ok) throw new Error(`Download failed (${download.status}); the link lasts 10 minutes: run this again.`);
        writeFileSync(opts.output, Buffer.from(await download.arrayBuffer()));
      }
      output(opts, res, (r) => {
        if (r.url === null) console.log('No files: the task handed back none.');
        else if (opts.output !== undefined) console.log(`saved ${safeTerm(opts.output)}`);
        else console.log(safeTerm(r.url));
      });
    } catch (e) {
      fail(e, opts);
    }
  });
}
