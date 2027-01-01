/**
 * The agent clients `compute init` knows: how to tell one is installed, where
 * its MCP config lives, and how to add the ComputeSDK server to it. Claude
 * Code and Factory Droid are configured through their own `mcp add`, so each
 * owns its file format (~/.claude.json is large and rewritten by the app);
 * Cursor, Codex (whose `mcp add` blocks on an OAuth sign-in) and
 * project-scoped files are JSON/TOML merges that touch only the `computesdk`
 * entry. A file that doesn't parse is never overwritten.
 *
 * Everything reaches the machine through `InitHost`, so tests run it against
 * a temp home directory and a fake process runner.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';

export const SERVER_NAME = 'computesdk';
export const API_KEY_ENV = 'COMPUTE_API_KEY';

export type ClientId = 'claude-code' | 'codex' | 'cursor' | 'droid';
export type McpAuth = 'oauth' | 'api-key';
export type McpScope = 'user' | 'project';

export const CLIENT_IDS: readonly ClientId[] = ['claude-code', 'codex', 'cursor', 'droid'];

/** Spellings `--client` accepts for each client. */
const CLIENT_ALIASES: Record<string, ClientId> = {
  claude: 'claude-code', 'claude-code': 'claude-code', claudecode: 'claude-code',
  codex: 'codex',
  cursor: 'cursor',
  droid: 'droid', factory: 'droid', 'factory-droid': 'droid',
};

export const CLIENT_NAMES: Record<ClientId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  droid: 'Factory Droid',
};

export interface RunResult { code: number | null; stdout: string; stderr: string }

export interface InitHost {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The executable's path on PATH, or null. */
  which(bin: string): string | null;
  run(bin: string, args: string[], opts?: { timeoutMs?: number }): Promise<RunResult>;
}

export function parseClientList(value: string): ClientId[] {
  const out: ClientId[] = [];
  for (const raw of value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (raw === 'all') return [...CLIENT_IDS];
    if (raw === 'none') return [];
    const id = CLIENT_ALIASES[raw];
    if (!id) throw new Error(`Unknown client "${raw}". Use one of: ${CLIENT_IDS.join(', ')}, all or none.`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function codexHome(host: InitHost): string {
  return host.env.CODEX_HOME || join(host.home, '.codex');
}

/** The file each client keeps its MCP servers in, for a scope. Null: that scope isn't supported. */
export function configPath(id: ClientId, scope: McpScope, host: InitHost): string | null {
  if (scope === 'project') {
    switch (id) {
      case 'claude-code': return join(host.cwd, '.mcp.json');
      case 'cursor': return join(host.cwd, '.cursor', 'mcp.json');
      case 'droid': return join(host.cwd, '.factory', 'mcp.json');
      case 'codex': return null;
    }
  }
  switch (id) {
    case 'claude-code': return join(host.home, '.claude.json');
    case 'codex': return join(codexHome(host), 'config.toml');
    case 'cursor': return join(host.home, '.cursor', 'mcp.json');
    case 'droid': return join(host.home, '.factory', 'mcp.json');
  }
}

const BINS: Record<ClientId, string | null> = { 'claude-code': 'claude', codex: 'codex', cursor: 'cursor', droid: 'droid' };

export interface Detection { id: ClientId; name: string; detected: boolean; evidence: string[]; bin: string | null }

/** A client counts as installed when its binary is on PATH or its config directory exists. */
export function detectClients(host: InitHost): Detection[] {
  const dirs: Record<ClientId, string> = {
    'claude-code': join(host.home, '.claude'),
    codex: codexHome(host),
    cursor: join(host.home, '.cursor'),
    droid: join(host.home, '.factory'),
  };
  return CLIENT_IDS.map((id) => {
    const evidence: string[] = [];
    const binName = BINS[id];
    const bin = binName ? host.which(binName) : null;
    if (bin) evidence.push(`${binName} on PATH`);
    if (existsSync(dirs[id])) evidence.push(tildify(dirs[id], host.home));
    if (id === 'claude-code' && existsSync(join(host.home, '.claude.json'))) evidence.push('~/.claude.json');
    return { id, name: CLIENT_NAMES[id], detected: evidence.length > 0, evidence, bin };
  });
}

export function tildify(path: string, home: string): string {
  return path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

// ─── what is configured now ─────────────────────────────────────────────────

export interface ExistingEntry {
  /** The file could be read and parsed (or doesn't exist yet). */
  readable: boolean;
  present: boolean;
  url?: string;
  auth?: McpAuth;
  error?: string;
}

function readJsonFile(path: string): { ok: true; value: Record<string, unknown> | null } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: true, value: null };
  try {
    const text = readFileSync(path, 'utf8');
    if (!text.trim()) return { ok: true, value: {} };
    const value = JSON.parse(text) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'not a JSON object' };
    return { ok: true, value: value as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: `not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
}

function jsonEntry(doc: Record<string, unknown> | null): ExistingEntry {
  const servers = doc?.mcpServers;
  const entry = servers && typeof servers === 'object' ? (servers as Record<string, unknown>)[SERVER_NAME] : undefined;
  if (!entry || typeof entry !== 'object') return { readable: true, present: false };
  const e = entry as { url?: unknown; headers?: Record<string, unknown> };
  const url = typeof e.url === 'string' ? e.url : undefined;
  const hasAuthHeader = !!e.headers && Object.keys(e.headers).some((k) => k.toLowerCase() === 'authorization');
  return { readable: true, present: true, url, auth: hasAuthHeader ? 'api-key' : 'oauth' };
}

/** The `[mcp_servers.computesdk]` table of a Codex config.toml: its line range and fields. */
export function findTomlTable(text: string, table = `mcp_servers.${SERVER_NAME}`): { start: number; end: number; url?: string; bearer?: string } | null {
  const lines = text.split('\n');
  const header = new RegExp(`^\\s*\\[\\s*${table.replace(/\./g, '\\.')}\\s*\\]\\s*(#.*)?$`);
  const start = lines.findIndex((l) => header.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const body = lines.slice(start + 1, end).join('\n');
  const url = /^\s*url\s*=\s*"([^"]*)"/m.exec(body)?.[1];
  const bearer = /^\s*bearer_token_env_var\s*=\s*"([^"]*)"/m.exec(body)?.[1];
  return { start, end, url, bearer };
}

export function readExisting(id: ClientId, scope: McpScope, host: InitHost): ExistingEntry {
  const path = configPath(id, scope, host);
  if (!path) return { readable: true, present: false };
  if (id === 'codex') {
    if (!existsSync(path)) return { readable: true, present: false };
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch (error) { return { readable: false, present: false, error: String(error) }; }
    const table = findTomlTable(text);
    if (!table) return { readable: true, present: false };
    return { readable: true, present: true, url: table.url, auth: table.bearer ? 'api-key' : 'oauth' };
  }
  const parsed = readJsonFile(path);
  if (!parsed.ok) return { readable: false, present: false, error: parsed.error };
  return jsonEntry(parsed.value);
}

// ─── the plan for one client ────────────────────────────────────────────────

export type ClientAction = 'add' | 'update' | 'none' | 'manual' | 'unsupported';

export interface ClientPlan {
  id: ClientId;
  name: string;
  scope: McpScope;
  auth: McpAuth;
  url: string;
  configPath: string | null;
  action: ClientAction;
  /** `cli`: through the client's own `mcp add`; `file`: a merge into its config file. */
  method: 'cli' | 'file' | 'none';
  /** The commands `apply` runs (method `cli`), in order. */
  commands: string[][];
  /** The exact command a person would type to do the same by hand. */
  manual: string;
  reason?: string;
  existing: ExistingEntry;
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function shellLine(argv: string[]): string {
  return argv.map(quote).join(' ');
}

function addCommand(id: ClientId, scope: McpScope, auth: McpAuth, url: string): string[] | null {
  switch (id) {
    case 'claude-code':
      return ['claude', 'mcp', 'add', '--transport', 'http', '--scope', scope, SERVER_NAME, url];
    case 'codex':
      return ['codex', 'mcp', 'add', SERVER_NAME, '--url', url, ...(auth === 'api-key' ? ['--bearer-token-env-var', API_KEY_ENV] : [])];
    case 'droid':
      return ['droid', 'mcp', 'add', SERVER_NAME, url, '--type', 'http'];
    case 'cursor':
      return null;
  }
}

function removeCommand(id: ClientId, scope: McpScope): string[] | null {
  switch (id) {
    case 'claude-code': return ['claude', 'mcp', 'remove', '--scope', scope, SERVER_NAME];
    case 'codex': return ['codex', 'mcp', 'remove', SERVER_NAME];
    case 'droid': return ['droid', 'mcp', 'remove', SERVER_NAME];
    case 'cursor': return null;
  }
}

/** The JSON entry a file-based config gets; `${…}` references an env var, never the key itself. */
export function jsonServerEntry(id: ClientId, auth: McpAuth, url: string): Record<string, unknown> {
  const header = id === 'cursor' ? `Bearer \${env:${API_KEY_ENV}}` : `Bearer \${${API_KEY_ENV}}`;
  const headers = auth === 'api-key' ? { headers: { Authorization: header } } : {};
  return id === 'cursor' ? { url, ...headers } : { type: 'http', url, ...headers };
}

export function planClient(id: ClientId, opts: { scope: McpScope; auth: McpAuth; url: string; bin: string | null }, host: InitHost): ClientPlan {
  let scope = opts.scope;
  let scopeNote: string | undefined;
  if (id === 'codex' && scope === 'project') {
    scope = 'user';
    scopeNote = 'Codex keeps MCP servers in its user config; wrote the user scope.';
  }
  const path = configPath(id, scope, host);
  const existing = readExisting(id, scope, host);
  const base = { id, name: CLIENT_NAMES[id], scope, auth: opts.auth, url: opts.url, configPath: path, existing };
  const add = addCommand(id, scope, opts.auth, opts.url);
  // Written as a file merge: Cursor (no CLI for it), project-scope files, and
  // Codex, whose `codex mcp add` starts an interactive OAuth sign-in and
  // blocks (`codex mcp login computesdk` is the next step instead).
  const useFile = id === 'cursor' || id === 'codex' || scope === 'project';
  const manual = useFile && id !== 'codex'
    ? `add ${JSON.stringify({ [SERVER_NAME]: jsonServerEntry(id, opts.auth, opts.url) })} under "mcpServers" in ${path ? tildify(path, host.home) : '(none)'}`
    : shellLine(add!);

  if (opts.auth === 'api-key' && (id === 'droid' || (id === 'claude-code' && scope === 'user'))) {
    return {
      ...base, action: 'unsupported', method: 'none', commands: [], manual,
      reason: id === 'droid'
        ? `${CLIENT_NAMES[id]} can't read ${API_KEY_ENV} from the environment in its MCP config; connect with OAuth (the default) instead.`
        : `Claude Code expands \${${API_KEY_ENV}} only in a project .mcp.json; use --scope project, or OAuth (the default).`,
    };
  }
  if (!existing.readable) {
    return { ...base, action: 'manual', method: 'none', commands: [], manual, reason: `${path ? tildify(path, host.home) : 'config'} is ${existing.error}; left untouched` };
  }
  const same = existing.present && existing.url === opts.url && (existing.auth ?? 'oauth') === opts.auth;
  if (same) return { ...base, action: 'none', method: useFile ? 'file' : 'cli', commands: [], manual, reason: scopeNote };
  const action: ClientAction = existing.present ? 'update' : 'add';
  if (useFile) return { ...base, action, method: 'file', commands: [], manual, reason: scopeNote };
  if (!opts.bin) {
    return {
      ...base, action: 'manual', method: 'none', commands: [], manual,
      reason: `${BINS[id]} isn't on PATH; run the command once it is installed`,
    };
  }
  const remove = removeCommand(id, scope);
  const commands = existing.present && remove ? [remove, add!] : [add!];
  return { ...base, action, method: 'cli', commands: commands.map(([, ...rest]) => [opts.bin!, ...rest]), manual, reason: scopeNote };
}

// ─── applying a plan ────────────────────────────────────────────────────────

export type ClientStatus = 'added' | 'updated' | 'unchanged' | 'planned' | 'manual' | 'unsupported' | 'failed';

export interface ClientResult {
  id: ClientId;
  name: string;
  status: ClientStatus;
  scope: McpScope;
  auth: McpAuth;
  url: string;
  configPath: string | null;
  method: ClientPlan['method'];
  /** The exact command (or edit) that does this by hand. */
  manual: string;
  detail?: string;
}

/** Write via a temp file and rename. A symlinked config (stow, chezmoi, …) is
 *  written through to its target, so the link and the dotfiles repo stay. */
export function atomicWrite(path: string, content: string): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  mkdirSync(dirname(target), { recursive: true });
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o644;
  const tmp = `${target}.${process.pid}.computesdk-tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, target);
}

/** `text` with the computesdk table set to `url` (and the bearer env var for API-key auth). */
export function upsertCodexToml(text: string, url: string, auth: McpAuth): string {
  const body = [`[mcp_servers.${SERVER_NAME}]`, `url = ${JSON.stringify(url)}`, ...(auth === 'api-key' ? [`bearer_token_env_var = ${JSON.stringify(API_KEY_ENV)}`] : [])];
  const table = findTomlTable(text);
  if (!table) {
    const trimmed = text.replace(/\s+$/, '');
    return `${trimmed ? `${trimmed}\n\n` : ''}${body.join('\n')}\n`;
  }
  const lines = text.split('\n');
  // Keep the table's other keys (timeouts, enabled, …); replace only url and the bearer.
  const kept = lines.slice(table.start + 1, table.end).filter((l) => !/^\s*(url|bearer_token_env_var)\s*=/.test(l));
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const next = [...body, ...kept, ...(table.end < lines.length ? [''] : [])];
  return [...lines.slice(0, table.start), ...next, ...lines.slice(table.end)].join('\n');
}

function writeFileEntry(plan: ClientPlan): void {
  const path = plan.configPath!;
  if (plan.id === 'codex') {
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    atomicWrite(path, upsertCodexToml(text, plan.url, plan.auth));
    return;
  }
  const parsed = readJsonFile(path);
  if (!parsed.ok) throw new Error(`${path} is ${parsed.error}`);
  const doc = parsed.value ?? {};
  const servers = (doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {}) as Record<string, unknown>;
  doc.mcpServers = { ...servers, [SERVER_NAME]: jsonServerEntry(plan.id, plan.auth, plan.url) };
  atomicWrite(path, `${JSON.stringify(doc, null, 2)}\n`);
}

export async function applyClientPlan(plan: ClientPlan, host: InitHost, opts: { dryRun: boolean }): Promise<ClientResult> {
  const base = {
    id: plan.id, name: plan.name, scope: plan.scope, auth: plan.auth, url: plan.url,
    configPath: plan.configPath, method: plan.method, manual: plan.manual,
  };
  if (plan.action === 'none') return { ...base, status: 'unchanged', detail: plan.reason };
  if (plan.action === 'manual') return { ...base, status: 'manual', detail: plan.reason };
  if (plan.action === 'unsupported') return { ...base, status: 'unsupported', detail: plan.reason };
  if (opts.dryRun) {
    const what = plan.method === 'cli'
      ? `run ${plan.commands.map(shellLine).join(' && ')}`
      : `${plan.action} the ${SERVER_NAME} entry in ${tildify(plan.configPath!, host.home)}`;
    return { ...base, status: 'planned', detail: `would ${what}` };
  }
  try {
    if (plan.method === 'file') {
      writeFileEntry(plan);
    } else {
      for (const [bin, ...args] of plan.commands) {
        const result = await host.run(bin, args, { timeoutMs: 60_000 });
        // A remove of an entry the CLI keeps elsewhere may fail; the add after it decides.
        const isRemove = args[1] === 'remove';
        if (result.code !== 0 && !isRemove) {
          const why = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ');
          throw new Error(`${shellLine([bin.split('/').pop()!, ...args])} exited ${result.code}${why ? `: ${why}` : ''}`);
        }
      }
    }
    return { ...base, status: plan.action === 'add' ? 'added' : 'updated', detail: plan.reason };
  } catch (error) {
    return { ...base, status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}

// ─── the real machine ───────────────────────────────────────────────────────

export function whichOnPath(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, `${bin}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* not here */ }
    }
  }
  return null;
}

/** Arguments cmd.exe passes through untouched inside double quotes. */
const CMD_SAFE_ARG = /^[\w@+:./\\-]+$/;

export type SpawnSpec = { file: string; args: string[]; verbatim: boolean } | { error: string };

/**
 * How to start `bin`. On Windows, npm installs `claude`, `droid` and `npx` as
 * `.cmd` shims, and Node refuses to spawn `.cmd`/`.bat` without a shell
 * (CVE-2024-27980), so those run as `cmd.exe /d /s /c "…"`. cmd.exe re-parses
 * that line, so only arguments with no cmd metacharacters are allowed through;
 * anything else is refused, and the caller prints the command to run by hand.
 * Everywhere else: the program itself, never a shell.
 */
export function spawnSpec(bin: string, args: string[], platform: NodeJS.Platform = process.platform, comspec = process.env.ComSpec ?? 'cmd.exe'): SpawnSpec {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { file: bin, args, verbatim: false };
  if (/["%!^\r\n]/.test(bin)) return { error: `refusing to run ${bin} through cmd.exe: unsafe characters in its path` };
  const unsafe = args.find((a) => !CMD_SAFE_ARG.test(a));
  if (unsafe !== undefined) return { error: `refusing to pass ${JSON.stringify(unsafe)} through cmd.exe` };
  return { file: comspec, args: ['/d', '/s', '/c', `""${bin}" ${args.join(' ')}"`], verbatim: true };
}

/** Runs a program with arguments, never through a shell (cmd.exe only for a Windows .cmd shim), with a timeout. */
export function runProcess(bin: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  const spec = spawnSpec(bin, args);
  if ('error' in spec) return Promise.resolve({ code: null, stdout: '', stderr: spec.error });
  return new Promise((resolve) => {
    const child = spawn(spec.file, spec.args, {
      stdio: ['ignore', 'pipe', 'pipe'], env: opts.env ?? process.env, timeout: opts.timeoutMs ?? 60_000, windowsVerbatimArguments: spec.verbatim,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.once('error', (error) => resolve({ code: null, stdout, stderr: stderr || error.message }));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}
