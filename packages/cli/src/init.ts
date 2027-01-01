/**
 * `compute init` — set ComputeSDK up for the agents on this machine, in one
 * command a person or an agent can run:
 *
 *   1. sign in (device flow), or reuse a stored login / COMPUTE_API_KEY;
 *   2. detect Claude Code, Codex, Cursor and Factory Droid, and add the
 *      ComputeSDK MCP server to each (src/init-clients.ts);
 *   3. install or update the ComputeSDK agent skills with the skills CLI;
 *   4. print what changed and the exact next steps.
 *
 * Agents: `--json` (or no TTY / CI) never prompts or blocks. A sign-in it can't finish alone answers
 * `auth.status: "pending"` with the URL and code to show the user; run it
 * again with `--wait` once they approve. `--dry-run` changes nothing.
 */
import { Command, Option } from 'commander';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { homedir } from 'node:os';
import { DEFAULT_BASE_URL, isSecurePlatformTransport, isTrustedPlatformHost } from '@computesdk/platform';
import { ActionsApiError, ActionsCliError } from './actions-client.js';
import { client, fail, type CommonOpts } from './actions.js';
import { login, type LoginOptions, type PendingSignIn } from './login.js';
import { envBaseUrl } from './session.js';
import { safeTerm, safeTermText } from './term.js';
import {
  API_KEY_ENV,
  CLIENT_IDS,
  applyClientPlan,
  detectClients,
  parseClientList,
  planClient,
  runProcess,
  shellLine,
  tildify,
  whichOnPath,
  type ClientId,
  type ClientResult,
  type Detection,
  type InitHost,
  type McpAuth,
  type McpScope,
} from './init-clients.js';

/** The skills `init` installs, from github.com/computesdk/computesdk/skills. */
export const INIT_SKILLS = ['sandbox-router', 'compute-sandboxes-cli', 'compute-actions-cli'] as const;
export const SKILLS_SOURCE = 'computesdk/computesdk';

export interface InitOpts extends CommonOpts {
  yes?: boolean;
  client?: string;
  scope?: McpScope;
  auth?: McpAuth;
  login?: boolean;
  mcp?: boolean;
  skills?: boolean;
  wait?: boolean;
  browser?: boolean;
  dryRun?: boolean;
}

export type AuthStatus = 'signed-in' | 'pending' | 'signed-out' | 'planned' | 'skipped' | 'failed';

export interface AuthState {
  status: AuthStatus;
  organization?: string;
  via?: 'api-key' | 'login';
  login?: PendingSignIn;
  /** For `pending`: the command that finishes the sign-in once the user approves. */
  resume?: string;
  detail?: string;
}

export interface SkillsResult {
  status: 'installed' | 'planned' | 'skipped' | 'manual' | 'failed';
  skills: string[];
  command: string;
  detail?: string;
}

export interface InitResult {
  ok: boolean;
  dryRun: boolean;
  platform: string;
  mcpUrl: string;
  auth: AuthState;
  clients: Array<ClientResult & { detected: boolean; evidence: string[] }>;
  /** Clients found on this machine that weren't selected (pass --client to include them). */
  notSelected: ClientId[];
  skills: SkillsResult;
  nextSteps: string[];
}

export interface InitDeps {
  host: InitHost;
  /** Whether init may prompt (a TTY, not CI, not --json). */
  interactive: boolean;
  checkAuth(opts: InitOpts): Promise<AuthState>;
  login(options: LoginOptions): Promise<void>;
  /** Choose clients and confirm writes; only called when interactive and not --yes. */
  prompt?: {
    clients(detections: Detection[], initial: ClientId[]): Promise<ClientId[]>;
    confirm(message: string): Promise<boolean>;
  };
}

export function platformBase(opts: Pick<InitOpts, 'baseUrl' | 'allowUntrustedHost'>, env: NodeJS.ProcessEnv = process.env): string {
  const base = (opts.baseUrl || envBaseUrl(env) || DEFAULT_BASE_URL).replace(/\/+$/, '').replace(/\/api\/v1$/, '');
  if (!opts.allowUntrustedHost && (!isTrustedPlatformHost(base) || !isSecurePlatformTransport(base))) {
    throw new ActionsCliError('untrusted_host', `Refusing to configure agents for ${base}: not a computesdk.com HTTPS host (or localhost). Pass --allow-untrusted-host if you trust it.`);
  }
  return base;
}

export function skillsCommand(scope: McpScope): string[] {
  return ['npx', '-y', 'skills', 'add', SKILLS_SOURCE, ...INIT_SKILLS.flatMap((s) => ['--skill', s]), '-y', ...(scope === 'user' ? ['-g'] : [])];
}

/** Signed in already? A stored login or COMPUTE_API_KEY that the platform accepts. */
export async function checkAuth(opts: InitOpts): Promise<AuthState> {
  try {
    const c = await client(opts);
    const org = await c.org();
    const via = opts.apiKey || process.env[API_KEY_ENV] || process.env.BENCHMARKS_PLATFORM_API_KEY ? 'api-key' : 'login';
    return { status: 'signed-in', organization: org.slug, via };
  } catch (error) {
    if (error instanceof ActionsCliError && error.code === 'no_credentials') return { status: 'signed-out' };
    if (error instanceof ActionsApiError && error.status === 401) return { status: 'signed-out', detail: 'the stored login has expired' };
    return { status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}

async function authStep(opts: InitOpts, deps: InitDeps, base: string): Promise<AuthState> {
  if (opts.login === false) {
    const current = await deps.checkAuth(opts);
    return current.status === 'signed-in' ? current : { status: 'skipped', detail: 'skipped with --no-login' };
  }
  const current = await deps.checkAuth(opts);
  if (current.status === 'signed-in' || current.status === 'failed') return current;
  if (opts.dryRun) return { status: 'planned', detail: 'would sign in with the device flow' };
  // Only a person at a terminal can approve a sign-in while init waits. With
  // --json, no TTY or CI, nobody may be watching, so hand back the URL and code
  // and carry on; --wait finishes it once they approve.
  const loginOpts: LoginOptions = { baseUrl: base, org: opts.org, browser: opts.browser, silent: !deps.interactive };
  const resume = `compute init ${opts.json ? '--json ' : ''}--wait`;
  try {
    if (deps.interactive) {
      await deps.login(loginOpts);
    } else if (!opts.wait) {
      let pending: PendingSignIn | undefined;
      await deps.login({ ...loginOpts, json: true, wait: false, onPending: (info) => { pending = info; } });
      return { status: 'pending', login: pending, resume, detail: `show the URL and code to the user; once they approve, run ${resume}` };
    } else {
      try {
        await deps.login({ ...loginOpts, json: true, wait: true });
      } catch (error) {
        if (!(error instanceof Error) || !/No pending sign-in/.test(error.message)) throw error;
        // Nothing to finish: start one and wait, printing the URL for whoever watches stderr.
        await deps.login({
          ...loginOpts,
          onPending: (info) => process.stderr.write(opts.json
            ? `${JSON.stringify({ signIn: info })}\n`
            : `Open ${info.verificationUrl} and confirm code ${info.code}; waiting for approval…\n`),
        });
      }
    }
  } catch (error) {
    return { status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
  const after = await deps.checkAuth(opts);
  return after.status === 'signed-in' ? after : { ...after, status: after.status === 'failed' ? 'failed' : 'signed-out' };
}

async function skillsStep(opts: InitOpts, deps: InitDeps, scope: McpScope): Promise<SkillsResult> {
  const argv = skillsCommand(scope);
  const base = { skills: [...INIT_SKILLS], command: shellLine(argv) };
  if (opts.skills === false) return { ...base, status: 'skipped', detail: 'skipped with --no-skills' };
  if (opts.dryRun) return { ...base, status: 'planned' };
  const npx = deps.host.which('npx');
  if (!npx) return { ...base, status: 'manual', detail: 'npx is not on PATH; install Node.js, then run the command' };
  const result = await deps.host.run(npx, argv.slice(1), { timeoutMs: 180_000 });
  if (result.code === 0) return { ...base, status: 'installed' };
  const why = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ');
  return { ...base, status: 'failed', detail: `exited ${result.code}${why ? `: ${why}` : ''}` };
}

const SIGN_IN_HINT: Record<ClientId, string> = {
  'claude-code': 'Claude Code: restart it, then run /mcp and choose computesdk → Authenticate (or it asks on the first tool call).',
  codex: 'Codex: run `codex mcp login computesdk` to sign in.',
  cursor: 'Cursor: open Settings → MCP and sign in to computesdk (or it asks on the first tool call).',
  droid: 'Factory Droid: run `droid mcp auth computesdk` to sign in.',
};

function nextSteps(result: Omit<InitResult, 'nextSteps' | 'ok'>): string[] {
  const steps: string[] = [];
  const { auth, clients, skills } = result;
  if (auth.status === 'pending' && auth.login) {
    steps.push(`Open ${auth.login.verificationUrl} and confirm code ${auth.login.code}, then run: ${auth.resume ?? 'compute init --wait'}`);
  } else if (auth.status === 'signed-out' || auth.status === 'skipped') {
    steps.push(`Sign the CLI in: compute login (or set ${API_KEY_ENV} to an org API key from Settings → API keys).`);
  } else if (auth.status === 'failed') {
    steps.push(`Sign-in didn't finish (${auth.detail ?? 'unknown error'}). Run: compute login`);
  } else if (auth.status === 'planned') {
    steps.push('Run without --dry-run to sign in.');
  }
  for (const c of clients) {
    if (c.status === 'manual' || c.status === 'failed') steps.push(`${c.name}: ${c.manual}`);
    if (c.status === 'unsupported') steps.push(`${c.name}: ${c.detail}`);
    if ((c.status === 'added' || c.status === 'updated') && c.auth === 'oauth') steps.push(SIGN_IN_HINT[c.id]);
    if ((c.status === 'added' || c.status === 'updated') && c.auth === 'api-key') steps.push(`${c.name}: set ${API_KEY_ENV} in the environment it starts from.`);
  }
  if (clients.length === 0 && !result.dryRun) steps.push(`No agent client selected. Pass --client ${CLIENT_IDS.join(',')} (or add ${result.mcpUrl} to your MCP client by hand).`);
  if (skills.status === 'manual' || skills.status === 'failed') steps.push(`Install the skills: ${skills.command}`);
  if (result.dryRun) steps.push('Nothing was changed. Run again without --dry-run (add --yes to skip prompts).');
  else {
    steps.push('Check it: compute status --check');
    steps.push('Try it: compute run "uname -a" — or ask your agent: "Spin up a ComputeSDK sandbox, write a small web server in it, and give me its preview URL."');
  }
  return steps;
}

export async function runInit(opts: InitOpts, deps: InitDeps): Promise<InitResult> {
  const base = platformBase(opts, deps.host.env);
  const mcpUrl = `${base}/mcp`;
  const scope: McpScope = opts.scope ?? 'user';
  const auth: McpAuth = opts.auth ?? 'oauth';
  if (scope !== 'user' && scope !== 'project') throw new ActionsCliError('invalid_argument', '--scope must be user or project');
  if (auth !== 'oauth' && auth !== 'api-key') throw new ActionsCliError('invalid_argument', '--auth must be oauth or api-key');

  const authState = await authStep(opts, deps, base);

  const detections = detectClients(deps.host);
  let selected: ClientId[] = opts.client !== undefined ? parseClientList(opts.client) : detections.filter((d) => d.detected).map((d) => d.id);
  if (opts.mcp === false) selected = [];
  const ask = deps.interactive && !opts.yes && !opts.dryRun && deps.prompt;
  if (ask && opts.mcp !== false && opts.client === undefined) selected = await deps.prompt!.clients(detections, selected);

  const plans = selected.map((id) => planClient(id, { scope, auth, url: mcpUrl, bin: detections.find((d) => d.id === id)?.bin ?? null }, deps.host));
  const writes = plans.filter((pl) => pl.action === 'add' || pl.action === 'update');
  let dryRun = !!opts.dryRun;
  if (ask && writes.length > 0) {
    const list = writes.map((pl) => `  ${pl.name}: ${pl.method === 'cli' ? pl.commands.map((c) => shellLine([c[0].split('/').pop()!, ...c.slice(1)])).join(' && ') : tildify(pl.configPath!, deps.host.home)}`).join('\n');
    if (!(await deps.prompt!.confirm(`Add the ComputeSDK MCP server (${mcpUrl}):\n${list}\nContinue?`))) dryRun = true;
  }
  const clientResults = [];
  for (const plan of plans) {
    const d = detections.find((x) => x.id === plan.id)!;
    clientResults.push({ ...(await applyClientPlan(plan, deps.host, { dryRun })), detected: d.detected, evidence: d.evidence });
  }

  let skills: SkillsResult;
  if (ask && opts.skills !== false && !dryRun && !(await deps.prompt!.confirm(`Install the ComputeSDK agent skills (${INIT_SKILLS.join(', ')})?`))) {
    skills = { status: 'skipped', skills: [...INIT_SKILLS], command: shellLine(skillsCommand(scope)), detail: 'declined' };
  } else {
    skills = await skillsStep({ ...opts, dryRun }, deps, scope);
  }

  const partial = {
    dryRun, platform: base, mcpUrl, auth: authState, clients: clientResults,
    notSelected: detections.filter((d) => d.detected && !selected.includes(d.id)).map((d) => d.id),
    skills,
  };
  const ok = authState.status !== 'failed' && skills.status !== 'failed' && clientResults.every((c) => c.status !== 'failed');
  return { ok, ...partial, nextSteps: nextSteps(partial) };
}

// ─── output ─────────────────────────────────────────────────────────────────

const STATUS_COLOR: Record<string, (s: string) => string> = {
  'signed-in': pc.green, added: pc.green, updated: pc.green, installed: pc.green, unchanged: pc.dim,
  pending: pc.yellow, planned: pc.cyan, manual: pc.yellow, unsupported: pc.yellow, skipped: pc.dim, 'signed-out': pc.yellow,
  failed: pc.red,
};

function paint(status: string): string {
  return (STATUS_COLOR[status] ?? ((s: string) => s))(status);
}

export function renderInit(result: InitResult, home: string = homedir()): string[] {
  // Server and subprocess text (org slug, error details, paths) is untrusted: no control sequences.
  const t = (s: string) => safeTerm(s);
  const lines: string[] = [];
  const a = result.auth;
  const who = a.organization ? ` · org ${t(a.organization)}${a.via === 'api-key' ? ` (${API_KEY_ENV})` : ''}` : '';
  lines.push(`Sign-in    ${paint(a.status)}${who}${a.detail && a.status !== 'signed-in' ? pc.dim(` — ${t(a.detail)}`) : ''}`);
  if (a.login) lines.push(`           open ${t(a.login.verificationUrl)}  code ${pc.bold(t(a.login.code))}`);
  lines.push(`MCP server ${t(result.mcpUrl)}`);
  if (result.clients.length === 0) lines.push(`  ${pc.dim('no agent clients selected')}`);
  for (const c of result.clients) {
    const where = c.configPath ? pc.dim(` ${t(tildify(c.configPath, home))}`) : '';
    lines.push(`  ${c.name.padEnd(14)} ${paint(c.status)}${where}${c.detail ? pc.dim(` — ${t(c.detail)}`) : ''}`);
  }
  if (result.notSelected.length) lines.push(pc.dim(`  also found: ${result.notSelected.join(', ')} (add with --client)`));
  lines.push(`Skills     ${paint(result.skills.status)} ${pc.dim(result.skills.skills.join(', '))}${result.skills.detail ? pc.dim(` — ${t(result.skills.detail)}`) : ''}`);
  if (result.skills.status === 'planned') lines.push(pc.dim(`           ${t(result.skills.command)}`));
  return lines;
}

function realDeps(opts: InitOpts): InitDeps {
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY && !process.env.CI && !opts.json;
  return {
    host: {
      home: homedir(),
      cwd: process.cwd(),
      env: process.env,
      which: (bin) => whichOnPath(bin),
      run: (bin, args, o) => runProcess(bin, args, o),
    },
    interactive,
    checkAuth,
    login,
    prompt: {
      async clients(detections, initial) {
        const picked = await p.multiselect({
          message: 'Add the ComputeSDK MCP server to which agents?',
          options: detections.map((d) => ({
            value: d.id,
            label: d.name,
            hint: d.detected ? `found: ${d.evidence.join(', ')}` : 'not found',
          })),
          initialValues: initial,
          required: false,
        });
        if (p.isCancel(picked)) throw new ActionsCliError('cancelled', 'Cancelled.');
        return picked as ClientId[];
      },
      async confirm(message) {
        const answer = await p.confirm({ message });
        if (p.isCancel(answer)) throw new ActionsCliError('cancelled', 'Cancelled.');
        return answer === true;
      },
    },
  };
}

export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .description('Set up ComputeSDK for your agents: sign in, add the MCP server to Claude Code, Codex, Cursor and Factory Droid, install the skills')
    .option('-y, --yes', 'accept every step without asking (implied by --json or no TTY)')
    .option('--client <ids>', `agent clients to configure, comma-separated: ${CLIENT_IDS.join(', ')}, all or none (default: the ones found on this machine)`)
    .addOption(new Option('--scope <scope>', 'where the MCP config goes: user (every project) or project (this directory)').choices(['user', 'project']).default('user'))
    .addOption(new Option('--auth <mode>', `how clients authenticate: oauth (they sign in themselves) or api-key (they read $${API_KEY_ENV})`).choices(['oauth', 'api-key']).default('oauth'))
    .option('--no-login', 'skip signing the CLI in')
    .option('--no-mcp', 'skip the MCP client config')
    .option('--no-skills', 'skip installing the agent skills')
    .option('--wait', 'without a TTY or with --json: wait for the pending sign-in to be approved')
    .option('--no-browser', 'print the sign-in URL instead of opening a browser')
    .option('--dry-run', 'print what init would do; change nothing')
    .option('--api-key <key>').option('--base-url <url>', 'platform URL (default https://platform.computesdk.com)').option('--org <slug>')
    .option('--allow-untrusted-host')
    .option('--json', 'print machine-readable JSON; never prompts')
    .action(async (opts: InitOpts) => {
      let result: InitResult;
      try {
        const deps = realDeps(opts);
        if (!opts.json) {
          console.log();
          p.intro(pc.cyan(opts.dryRun ? 'compute init (dry run)' : 'compute init'));
        }
        result = await runInit(opts, deps);
      } catch (error) {
        fail(error, opts);
      }
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        for (const line of renderInit(result)) console.log(line);
        console.log();
        p.note(result.nextSteps.map((s) => `• ${safeTermText(s)}`).join('\n'), 'Next steps');
        p.outro(result.ok ? pc.green(result.dryRun ? 'Dry run — nothing changed.' : 'ComputeSDK is set up.') : pc.red('Some steps failed; see above.'));
      }
      if (!result.ok) process.exitCode = 1;
    });
}
