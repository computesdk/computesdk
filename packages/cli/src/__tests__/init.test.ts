import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerInitCommand, renderInit, runInit, skillsCommand, type AuthState, type InitDeps, type InitOpts } from '../init.js';
import type { LoginOptions } from '../login.js';
import { atomicWrite, detectClients, findTomlTable, parseClientList, spawnSpec, upsertCodexToml, type InitHost, type RunResult } from '../init-clients.js';

const URL_ = 'https://platform.computesdk.com/mcp';
let home: string;
let cwd: string;
let bins: Record<string, string>;
let runs: string[][];
let runResult: (bin: string, args: string[]) => RunResult;

function host(): InitHost {
  return {
    home, cwd, env: {},
    which: (bin) => bins[bin] ?? null,
    run: async (bin, args) => { runs.push([bin, ...args]); return runResult(bin, args); },
  };
}

function deps(over: Partial<InitDeps> & { auth?: AuthState | AuthState[] } = {}) {
  const states = Array.isArray(over.auth) ? [...over.auth] : [over.auth ?? { status: 'signed-in', organization: 'acme', via: 'login' }];
  const loginMock = vi.fn(async (_options: LoginOptions): Promise<void> => {});
  const d: InitDeps & { loginMock: typeof loginMock } = {
    host: host(),
    interactive: false,
    checkAuth: async () => (states.length > 1 ? states.shift()! : states[0]),
    login: loginMock,
    loginMock,
    ...over,
  };
  return d;
}

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const base: InitOpts = { json: true, yes: true };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'compute-init-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'compute-init-cwd-'));
  bins = { npx: '/usr/bin/npx' };
  runs = [];
  runResult = () => ({ code: 0, stdout: '', stderr: '' });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('client detection and --client', () => {
  it('finds a client by its binary on PATH or its config directory', () => {
    mkdirSync(join(home, '.cursor'));
    bins.codex = '/opt/bin/codex';
    const found = Object.fromEntries(detectClients(host()).map((d) => [d.id, d]));
    expect(found.cursor).toMatchObject({ detected: true, evidence: ['~/.cursor'], bin: null });
    expect(found.codex).toMatchObject({ detected: true, evidence: ['codex on PATH'], bin: '/opt/bin/codex' });
    expect(found['claude-code'].detected).toBe(false);
    expect(found.droid.detected).toBe(false);
  });

  it('accepts aliases, all and none, and rejects unknown names', () => {
    expect(parseClientList('claude,factory,cursor,claude-code')).toEqual(['claude-code', 'droid', 'cursor']);
    expect(parseClientList('all')).toEqual(['claude-code', 'codex', 'cursor', 'droid']);
    expect(parseClientList('none')).toEqual([]);
    expect(() => parseClientList('vim')).toThrow(/Unknown client "vim"/);
  });
});

describe('compute init — sign-in', () => {
  it('reuses an existing login and never starts the device flow', async () => {
    const d = deps();
    const result = await runInit({ ...base, client: 'none', skills: false }, d);
    expect(result.auth).toEqual({ status: 'signed-in', organization: 'acme', via: 'login' });
    expect(d.loginMock).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
  });

  it('--json without a login hands back the URL and code instead of waiting, and still configures the clients', async () => {
    mkdirSync(join(home, '.cursor'));
    const pending = { verificationUrl: 'https://platform.computesdk.com/device?user_code=ABCD', code: 'ABCD', expiresAt: '2027-01-01T00:00:00.000Z' };
    const d = deps({ auth: { status: 'signed-out' } });
    d.loginMock.mockImplementation(async (o: LoginOptions) => { o.onPending?.(pending); });
    const result = await runInit({ ...base, skills: false }, d);
    expect(d.loginMock).toHaveBeenCalledWith(expect.objectContaining({ json: true, wait: false, silent: true, baseUrl: 'https://platform.computesdk.com' }));
    expect(result.auth).toMatchObject({ status: 'pending', login: pending });
    expect(result.nextSteps[0]).toBe(`Open ${pending.verificationUrl} and confirm code ABCD, then run: compute init --json --wait`);
    expect(result.clients.map((c) => [c.id, c.status])).toEqual([['cursor', 'added']]);
    expect(result.ok).toBe(true);
  });

  it('without a TTY (CI, an agent that forgot --json) it never blocks on the device flow: pending, then --wait', async () => {
    const pending = { verificationUrl: 'https://platform.computesdk.com/device?user_code=WXYZ', code: 'WXYZ', expiresAt: '2027-01-01T00:00:00.000Z' };
    const d = deps({ auth: { status: 'signed-out' } });
    d.loginMock.mockImplementation(async (o: LoginOptions) => { o.onPending?.(pending); });
    const result = await runInit({ json: false, yes: true, client: 'none', skills: false }, d);
    expect(d.loginMock).toHaveBeenCalledTimes(1);
    expect(d.loginMock).toHaveBeenCalledWith(expect.objectContaining({ json: true, wait: false, silent: true }));
    expect(result.auth).toMatchObject({ status: 'pending', login: pending, resume: 'compute init --wait' });
    expect(result.nextSteps[0]).toBe(`Open ${pending.verificationUrl} and confirm code WXYZ, then run: compute init --wait`);

    const waited = deps({ auth: [{ status: 'signed-out' }, { status: 'signed-in', organization: 'acme', via: 'login' }] });
    const after = await runInit({ json: false, yes: true, wait: true, client: 'none', skills: false }, waited);
    expect(waited.loginMock).toHaveBeenCalledWith(expect.objectContaining({ json: true, wait: true, silent: true }));
    expect(after.auth.status).toBe('signed-in');
  });

  it('at a terminal it runs the device flow and waits, as compute login does', async () => {
    const d = deps({ auth: [{ status: 'signed-out' }, { status: 'signed-in', organization: 'acme', via: 'login' }], interactive: true });
    const result = await runInit({ yes: true, client: 'none', skills: false }, d);
    expect(d.loginMock).toHaveBeenCalledWith(expect.not.objectContaining({ wait: false }));
    expect(d.loginMock.mock.calls[0][0].silent).toBe(false);
    expect(result.auth.status).toBe('signed-in');
  });

  it('--json --wait finishes the pending sign-in', async () => {
    const d = deps({ auth: [{ status: 'signed-out' }, { status: 'signed-in', organization: 'acme', via: 'login' }] });
    const result = await runInit({ ...base, wait: true, client: 'none', skills: false }, d);
    expect(d.loginMock).toHaveBeenCalledWith(expect.objectContaining({ json: true, wait: true, silent: true }));
    expect(result.auth.status).toBe('signed-in');
  });

  it('--no-login leaves a signed-out CLI alone and says how to sign in', async () => {
    const d = deps({ auth: { status: 'signed-out' } });
    const result = await runInit({ ...base, login: false, client: 'none', skills: false }, d);
    expect(d.loginMock).not.toHaveBeenCalled();
    expect(result.auth.status).toBe('skipped');
    expect(result.nextSteps[0]).toMatch(/compute login/);
  });

  it('refuses an untrusted platform host', async () => {
    await expect(runInit({ ...base, baseUrl: 'https://evil.example.com' }, deps())).rejects.toThrow(/not a computesdk.com HTTPS host/);
  });
});

describe('compute init — MCP clients', () => {
  it('--dry-run plans every step and writes nothing', async () => {
    mkdirSync(join(home, '.cursor'));
    bins.claude = '/bin/claude';
    const d = deps({ auth: { status: 'signed-out' } });
    const result = await runInit({ ...base, dryRun: true }, d);
    expect(result.dryRun).toBe(true);
    expect(result.auth.status).toBe('planned');
    expect(result.clients.map((c) => [c.id, c.status])).toEqual([['claude-code', 'planned'], ['cursor', 'planned']]);
    expect(result.clients[0].detail).toBe(`would run /bin/claude mcp add --transport http --scope user computesdk ${URL_}`);
    expect(result.skills).toMatchObject({ status: 'planned', command: skillsCommand('user').join(' ') });
    expect(runs).toEqual([]);
    expect(d.loginMock).not.toHaveBeenCalled();
    expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(false);
    expect(result.clients[1].detail).toBe('would add the computesdk entry in ~/.cursor/mcp.json');
  });

  it('Cursor: merges the entry into mcp.json, keeps other servers, and is idempotent', async () => {
    mkdirSync(join(home, '.cursor'));
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { url: 'https://x' } }, theme: 'dark' }));
    const first = await runInit({ ...base, client: 'cursor', skills: false }, deps());
    expect(first.clients[0]).toMatchObject({ status: 'added', method: 'file' });
    expect(json(join(home, '.cursor', 'mcp.json'))).toEqual({ mcpServers: { other: { url: 'https://x' }, computesdk: { url: URL_ } }, theme: 'dark' });
    const second = await runInit({ ...base, client: 'cursor', skills: false }, deps());
    expect(second.clients[0].status).toBe('unchanged');
  });

  it('never overwrites a config file that does not parse', async () => {
    mkdirSync(join(home, '.cursor'));
    writeFileSync(join(home, '.cursor', 'mcp.json'), '{ not json');
    const result = await runInit({ ...base, client: 'cursor', skills: false }, deps());
    expect(result.clients[0].status).toBe('manual');
    expect(result.clients[0].detail).toMatch(/not valid JSON/);
    expect(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).toBe('{ not json');
    expect(result.nextSteps.some((s) => s.startsWith('Cursor: add {"computesdk":'))).toBe(true);
  });

  it('Claude Code: adds through `claude mcp add` at user scope, and skips it when already there', async () => {
    bins.claude = '/bin/claude';
    const result = await runInit({ ...base, client: 'claude', skills: false }, deps());
    expect(result.clients[0]).toMatchObject({ status: 'added', method: 'cli' });
    expect(runs).toEqual([['/bin/claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'computesdk', URL_]]);
    expect(result.nextSteps).toContain('Claude Code: restart it, then run /mcp and choose computesdk → Authenticate (or it asks on the first tool call).');

    runs = [];
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { computesdk: { type: 'http', url: URL_ } } }));
    const again = await runInit({ ...base, client: 'claude', skills: false }, deps());
    expect(again.clients[0].status).toBe('unchanged');
    expect(runs).toEqual([]);
  });

  it('Claude Code: an entry pointing elsewhere is removed and re-added', async () => {
    bins.claude = '/bin/claude';
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { computesdk: { type: 'http', url: 'https://old/mcp' } } }));
    const result = await runInit({ ...base, client: 'claude', skills: false }, deps());
    expect(result.clients[0].status).toBe('updated');
    expect(runs.map((r) => r.slice(1, 3))).toEqual([['mcp', 'remove'], ['mcp', 'add']]);
  });

  it('Claude Code without its CLI: prints the exact command instead', async () => {
    mkdirSync(join(home, '.claude'));
    const result = await runInit({ ...base, skills: false }, deps());
    expect(result.clients[0]).toMatchObject({ id: 'claude-code', status: 'manual' });
    expect(result.nextSteps).toContain(`Claude Code: claude mcp add --transport http --scope user computesdk ${URL_}`);
  });

  it('--auth api-key references $COMPUTE_API_KEY, never a key, and only where the client expands it', async () => {
    bins.claude = '/bin/claude';
    const user = await runInit({ ...base, client: 'claude,droid', auth: 'api-key', skills: false }, deps());
    expect(user.clients.map((c) => c.status)).toEqual(['unsupported', 'unsupported']);
    expect(runs).toEqual([]);

    const project = await runInit({ ...base, client: 'claude,cursor', auth: 'api-key', scope: 'project', skills: false, apiKey: 'csdk_secret_value' }, deps());
    expect(project.clients.map((c) => c.status)).toEqual(['added', 'added']);
    expect(json(join(cwd, '.mcp.json')).mcpServers.computesdk).toEqual({ type: 'http', url: URL_, headers: { Authorization: 'Bearer ${COMPUTE_API_KEY}' } });
    expect(json(join(cwd, '.cursor', 'mcp.json')).mcpServers.computesdk).toEqual({ url: URL_, headers: { Authorization: 'Bearer ${env:COMPUTE_API_KEY}' } });
    expect(readFileSync(join(cwd, '.mcp.json'), 'utf8')).not.toContain('csdk_secret_value');
  });

  it('Codex: writes config.toml itself (codex mcp add blocks on OAuth), with the bearer env var for API-key auth', async () => {
    bins.codex = '/bin/codex';
    const result = await runInit({ ...base, client: 'codex', auth: 'api-key', skills: false }, deps());
    expect(result.clients[0]).toMatchObject({ status: 'added', method: 'file' });
    expect(runs).toEqual([]);
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe(`[mcp_servers.computesdk]\nurl = "${URL_}"\nbearer_token_env_var = "COMPUTE_API_KEY"\n`);
    expect(result.clients[0].manual).toBe(`codex mcp add computesdk --url ${URL_} --bearer-token-env-var COMPUTE_API_KEY`);
    expect(result.nextSteps).toContain('Codex: set COMPUTE_API_KEY in the environment it starts from.');
  });

  it('Codex with OAuth: the next step is its own sign-in; CODEX_HOME is honoured', async () => {
    const codexHome = join(home, 'custom-codex');
    const h = { ...host(), env: { CODEX_HOME: codexHome } };
    const result = await runInit({ ...base, client: 'codex', skills: false }, deps({ host: h }));
    expect(result.clients[0].configPath).toBe(join(codexHome, 'config.toml'));
    expect(existsSync(join(codexHome, 'config.toml'))).toBe(true);
    expect(result.nextSteps).toContain('Codex: run `codex mcp login computesdk` to sign in.');
  });

  it('Codex: updates an existing config.toml table, keeping the rest of the file', async () => {
    mkdirSync(join(home, '.codex'));
    const file = join(home, '.codex', 'config.toml');
    writeFileSync(file, 'model = "o4"\n\n[mcp_servers.computesdk]\nurl = "https://old/mcp"\nstartup_timeout_sec = 30\n\n[profiles.x]\nmodel = "y"\n');
    const result = await runInit({ ...base, client: 'codex', skills: false }, deps());
    expect(result.clients[0]).toMatchObject({ status: 'updated', method: 'file' });
    const text = readFileSync(file, 'utf8');
    expect(text).toBe(`model = "o4"\n\n[mcp_servers.computesdk]\nurl = "${URL_}"\nstartup_timeout_sec = 30\n\n[profiles.x]\nmodel = "y"\n`);
    expect((await runInit({ ...base, client: 'codex', skills: false }, deps())).clients[0].status).toBe('unchanged');
  });

  it('Factory Droid: adds through `droid mcp add --type http`', async () => {
    bins.droid = '/bin/droid';
    const result = await runInit({ ...base, client: 'droid', skills: false }, deps());
    expect(result.clients[0].status).toBe('added');
    expect(runs).toEqual([['/bin/droid', 'mcp', 'add', 'computesdk', URL_, '--type', 'http']]);
    expect(result.nextSteps).toContain('Factory Droid: run `droid mcp auth computesdk` to sign in.');
  });

  it('a failing client CLI fails the run and names the command to run by hand', async () => {
    bins.droid = '/bin/droid';
    runResult = () => ({ code: 2, stdout: '', stderr: 'boom' });
    const result = await runInit({ ...base, client: 'droid', skills: false }, deps());
    expect(result.ok).toBe(false);
    expect(result.clients[0]).toMatchObject({ status: 'failed', detail: expect.stringContaining('exited 2: boom') });
    expect(result.nextSteps).toContain(`Factory Droid: droid mcp add computesdk ${URL_} --type http`);
  });

  it('uses --base-url for the server it configures', async () => {
    mkdirSync(join(home, '.cursor'));
    const result = await runInit({ ...base, baseUrl: 'http://localhost:3000/api/v1', skills: false }, deps());
    expect(result.mcpUrl).toBe('http://localhost:3000/mcp');
    expect(json(join(home, '.cursor', 'mcp.json')).mcpServers.computesdk.url).toBe('http://localhost:3000/mcp');
  });
});

describe('compute init — skills', () => {
  it('installs the skills globally with the skills CLI, non-interactively', async () => {
    const result = await runInit({ ...base, client: 'none' }, deps());
    expect(result.skills.status).toBe('installed');
    expect(runs).toEqual([['/usr/bin/npx', '-y', 'skills', 'add', 'computesdk/computesdk', '--skill', 'sandbox-router', '--skill', 'compute-sandboxes-cli', '--skill', 'compute-actions-cli', '-y', '-g']]);
  });

  it('project scope installs into the project', () => {
    expect(skillsCommand('project')).not.toContain('-g');
  });

  it('without npx it prints the command; a failed install fails the run', async () => {
    delete bins.npx;
    const manual = await runInit({ ...base, client: 'none' }, deps());
    expect(manual.skills.status).toBe('manual');
    expect(manual.nextSteps).toContain(`Install the skills: ${skillsCommand('user').join(' ')}`);

    bins.npx = '/usr/bin/npx';
    runResult = () => ({ code: 1, stdout: '', stderr: 'network down' });
    const failed = await runInit({ ...base, client: 'none' }, deps());
    expect(failed.ok).toBe(false);
    expect(failed.skills.detail).toContain('network down');
  });
});

describe('compute init — interactive', () => {
  it('asks which clients, confirms writes, and a "no" leaves everything as a plan', async () => {
    mkdirSync(join(home, '.cursor'));
    const clients = vi.fn(async () => ['cursor' as const]);
    const confirm = vi.fn(async () => false);
    const result = await runInit({}, deps({ interactive: true, prompt: { clients, confirm } }));
    expect(clients).toHaveBeenCalledWith(expect.any(Array), ['cursor']);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(result.clients[0].status).toBe('planned');
    expect(result.skills.status).toBe('planned');
    expect(existsSync(join(home, '.cursor', 'mcp.json'))).toBe(false);
  });

  it('--yes skips every question', async () => {
    mkdirSync(join(home, '.cursor'));
    const clients = vi.fn();
    const confirm = vi.fn();
    const result = await runInit({ yes: true }, deps({ interactive: true, prompt: { clients, confirm } }));
    expect(clients).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(result.clients[0].status).toBe('added');
  });
});

describe('writing config files', () => {
  it('writes through a symlinked config (stow, chezmoi) instead of replacing the link', () => {
    const dotfiles = join(cwd, 'dotfiles');
    mkdirSync(dotfiles);
    const real = join(dotfiles, 'mcp.json');
    writeFileSync(real, '{}\n');
    mkdirSync(join(home, '.cursor'));
    const link = join(home, '.cursor', 'mcp.json');
    symlinkSync(real, link);
    atomicWrite(link, '{"mcpServers":{}}\n');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(real);
    expect(readFileSync(real, 'utf8')).toBe('{"mcpServers":{}}\n');
  });

  it('Cursor through a symlinked mcp.json keeps the link', async () => {
    const real = join(cwd, 'cursor-mcp.json');
    writeFileSync(real, '{"mcpServers":{"other":{"url":"https://x"}}}\n');
    mkdirSync(join(home, '.cursor'));
    symlinkSync(real, join(home, '.cursor', 'mcp.json'));
    const result = await runInit({ ...base, client: 'cursor', skills: false }, deps());
    expect(result.clients[0].status).toBe('added');
    expect(lstatSync(join(home, '.cursor', 'mcp.json')).isSymbolicLink()).toBe(true);
    expect(Object.keys(json(real).mcpServers)).toEqual(['other', 'computesdk']);
  });
});

describe('spawning client CLIs', () => {
  const args = ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'computesdk', URL_];
  it('runs the program itself, never a shell, off Windows and for a Windows .exe', () => {
    expect(spawnSpec('/usr/local/bin/claude', args, 'darwin')).toEqual({ file: '/usr/local/bin/claude', args, verbatim: false });
    expect(spawnSpec('C:\\tools\\droid.exe', args, 'win32')).toEqual({ file: 'C:\\tools\\droid.exe', args, verbatim: false });
  });

  it('on Windows a .cmd shim runs through cmd.exe /d /s /c with the path quoted (Node refuses to spawn .cmd directly)', () => {
    const bin = 'C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\claude.cmd';
    expect(spawnSpec(bin, args, 'win32', 'C:\\Windows\\system32\\cmd.exe')).toEqual({
      file: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', `""${bin}" mcp add --transport http --scope user computesdk ${URL_}"`],
      verbatim: true,
    });
    expect(spawnSpec('C:\\npm\\npx.CMD', skillsCommand('user').slice(1), 'win32')).not.toHaveProperty('error');
  });

  it('on Windows refuses anything cmd.exe would re-interpret, rather than run it', () => {
    for (const bad of ['https://x.computesdk.com/mcp?a=1&b=2', 'a|b', '"quoted"', '%PATH%', 'a^b', 'a b', '(x)']) {
      expect(spawnSpec('C:\\npm\\claude.cmd', ['mcp', 'add', bad], 'win32')).toHaveProperty('error');
    }
    expect(spawnSpec('C:\\100%\\claude.cmd', ['mcp'], 'win32')).toHaveProperty('error');
  });
});

describe('codex TOML helpers', () => {
  it('appends a table to a file without one and finds it again', () => {
    const out = upsertCodexToml('model = "o4"\n', URL_, 'oauth');
    expect(out).toBe(`model = "o4"\n\n[mcp_servers.computesdk]\nurl = "${URL_}"\n`);
    expect(findTomlTable(out)).toMatchObject({ url: URL_, bearer: undefined });
    expect(upsertCodexToml('', URL_, 'api-key')).toBe(`[mcp_servers.computesdk]\nurl = "${URL_}"\nbearer_token_env_var = "COMPUTE_API_KEY"\n`);
  });
});

describe('the command', () => {
  it('registers init with the non-interactive flags agents need', () => {
    const program = new Command();
    registerInitCommand(program);
    const init = program.commands.find((c) => c.name() === 'init')!;
    const flags = init.options.map((o) => o.long);
    for (const flag of ['--yes', '--client', '--scope', '--auth', '--no-login', '--no-mcp', '--no-skills', '--wait', '--dry-run', '--json', '--base-url']) {
      expect(flags).toContain(flag);
    }
  });

  it('renders server-provided text without control sequences', () => {
    const lines = renderInit({
      ok: true, dryRun: false, platform: 'https://platform.computesdk.com', mcpUrl: URL_,
      auth: { status: 'signed-in', organization: 'ev\u001b[31mil' },
      clients: [], notSelected: [], nextSteps: [],
      skills: { status: 'skipped', skills: [], command: '' },
    }, home);
    expect(lines.join('\n')).not.toContain('\u001b[31m');
  });
});
