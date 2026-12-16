/**
 * The provider through ComputeSDK's own front door (`compute({ provider })` and the instances it
 * returns), with Promigence faked at the SDK boundary: `FakeClient` replaces the client, and
 * the Promigence SDK's own `Sandbox` class runs for real on top of it. No test touches the network.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compute } from 'computesdk';
import { AuthError, CommandTimeoutError, EnvFailedError, PreviewsUnavailableError, PromigenceError } from '@promigence/sdk';
import { promigence } from '../index';
import type { PromigenceConfig, PromigenceInstance } from '../index';
import { FakeClient } from './fake-client';
import type { FakeOptions } from './fake-client';

type Opts = Record<string, unknown>;

/** Every variable a key or an API address could be read from, cleared for each test and restored after. */
const CREDENTIAL_VAR = /^PROMIGENCE_|_API_KEY$|_API_URL$|_DOMAIN$|^XDG_CONFIG_HOME$/;
/** A proxy in the environment would send the SDK's requests past a stubbed `fetch`. */
const PROXY_VAR = /^(https?|all|no)_proxy$/i;
let savedEnv: NodeJS.ProcessEnv;
let configHome: string;

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (CREDENTIAL_VAR.test(k) || PROXY_VAR.test(k)) delete process.env[k];
  // No sign-in stored on this machine is ever read: only a file in an empty directory is looked at.
  configHome = mkdtempSync(join(tmpdir(), 'promigence-test-'));
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.PROMIGENCE_CREDENTIAL_STORE = 'file';
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  rmSync(configHome, { recursive: true, force: true });
});

/** A provider over a fresh fake, as the one ComputeSDK provider. */
function setup(fake: FakeOptions = {}, config: Omit<PromigenceConfig, 'client'> = {}) {
  const client = new FakeClient(fake);
  const provider = promigence({ client: client.asClient(), ...config });
  const c = compute({ provider, fallbackOnError: false });
  return { client, provider, c };
}

const arg = (args: unknown[], i: number): Opts => args[i] as Opts;

describe('promigence provider (unit, fake client)', () => {
  it('create, run a command and destroy through compute.instances', async () => {
    const { client, provider, c } = setup();
    expect(provider.name).toBe('promigence');

    const sandbox = await c.instances.create();
    expect(sandbox.provider).toBe('promigence');
    expect(sandbox.instanceId).toMatch(/^sbx_\d+$/);

    // One sandbox of the built-in base, handed over when ready.
    const start = arg(client.last('runs.start'), 0);
    expect(start.snapshot).toBe('promigence/base');
    expect(start.count).toBe(1);
    expect(client.names()).not.toContain('runs.waitReady');

    const r = await sandbox.runCommand('node -v');
    expect(r).toMatchObject({ exitCode: 0, stdout: 'v22.12.0\n', stderr: '' });
    expect(typeof r.durationMs).toBe('number');
    const exec = client.last('sandboxes.exec');
    expect(exec[0]).toBe(sandbox.instanceId);
    expect(arg(exec, 1).sh).toBe('node -v');

    await sandbox.destroy();
    expect(client.last('sandboxes.kill')[0]).toBe(sandbox.instanceId);
    // Destroy is one request.
    expect(client.names().slice(-2)).toEqual(['sandboxes.exec', 'sandboxes.kill']);
  });

  it('hands over a sandbox that starts queued once it is ready', async () => {
    const { client, c } = setup({ readyLater: true });
    const sandbox = await c.instances.create();
    expect(sandbox.instanceId).toMatch(/^sbx_/);
    expect(client.names()).toContain('runs.waitReady');
  });

  it('filesystem: write, read, exists, mkdir, readdir, remove', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    const fs = sandbox.filesystem;

    await fs.writeFile('/work/hello.txt', 'Hello, ComputeSDK filesystem!');
    expect(client.last('files.put')[2]).toBe('Hello, ComputeSDK filesystem!');
    expect(await fs.readFile('/work/hello.txt')).toBe('Hello, ComputeSDK filesystem!');
    expect(await fs.exists('/work/hello.txt')).toBe(true);
    expect(await fs.exists('/work/nope')).toBe(false);

    await fs.mkdir('/work/dir with space');
    expect(arg(client.last('sandboxes.exec'), 1).sh).toBe('mkdir -p -- "/work/dir with space"');
    expect(await fs.exists('/work/dir with space')).toBe(true);

    await fs.writeFile('/work/dir with space/a.txt', 'a');
    const entries = await fs.readdir('/work');
    expect(entries.map((e) => [e.name, e.type, e.size]).sort()).toEqual([
      ['dir with space', 'directory', 4096],
      ['hello.txt', 'file', 29],
    ]);
    expect(entries[0].modified).toBeInstanceOf(Date);

    await fs.remove('/work/dir with space');
    expect(arg(client.last('sandboxes.exec'), 1).sh).toBe('rm -rf -- "/work/dir with space"');
    expect(await fs.exists('/work/dir with space')).toBe(false);
    expect(await fs.exists('/work/dir with space/a.txt')).toBe(false);

    await expect(fs.readFile('/nonexistent/file.txt')).rejects.toMatchObject({
      name: 'NotFoundError',
      code: 'not_found',
      message: expect.stringMatching(/^Promigence read of \/nonexistent\/file\.txt failed \(not_found\)/),
    });
  });

  it('filesystem: when the API refuses the files API, files go through shell commands', async () => {
    const refusal = new PromigenceError({
      code: 'usage',
      message: "this client names the file in the request's URL, which is no longer accepted",
      fix: 'Update the CLI and SDK.',
    });
    const { client, c } = setup({ fail: { files: refusal } });
    const sandbox = await c.instances.create();
    // The fake's shell knows none of these commands, so each fails with exit 127 after it is sent.
    await expect(sandbox.filesystem.writeFile('/work/a b.txt', 'hi')).rejects.toThrow(/write of \/work\/a b\.txt failed \(exit 127\)/);
    expect(client.names().filter((n) => n === 'files.put')).toHaveLength(1);
    expect(arg(client.last('sandboxes.exec'), 1).sh).toBe(
      `mkdir -p -- "$(dirname -- "/work/a b.txt")" && printf '%s' 'aGk=' | base64 -d > "/work/a b.txt"`
    );
    // Once refused, the files API is not asked again for this sandbox.
    await expect(sandbox.filesystem.readFile('/work/a b.txt')).rejects.toThrow(/read of .* failed \(exit 127\)/);
    expect(client.names()).not.toContain('files.get');
    expect(arg(client.last('sandboxes.exec'), 1).sh).toMatch(/base64 < "\/work\/a b\.txt"/);
  });

  it('filesystem: a path is quoted with escapeShellArg inside double quotes', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    const path = '/work/a "b" $HOME `id` \\ c';

    await sandbox.filesystem.mkdir(path);
    expect(arg(client.last('sandboxes.exec'), 1).sh).toBe('mkdir -p -- "/work/a \\"b\\" \\$HOME \\`id\\` \\\\ c"');
    // The shell reads the quoted text back as the same path.
    expect(client.fs.has(path)).toBe(true);

    await sandbox.filesystem.remove(path);
    expect(arg(client.last('sandboxes.exec'), 1).sh).toBe('rm -rf -- "/work/a \\"b\\" \\$HOME \\`id\\` \\\\ c"');
    expect(client.fs.has(path)).toBe(false);
  });

  it('filesystem: a failed mkdir is an error naming the operation', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    client.sandboxes.exec = async () => ({ exec_id: 'exec_x', exit_code: 1, stdout: '', stderr: 'mkdir: Permission denied\n' });
    await expect(sandbox.filesystem.mkdir('/root/x')).rejects.toThrow('Promigence mkdir of /root/x failed (exit 1): mkdir: Permission denied');
  });

  it('getUrl: mints a preview URL once per port and reuses it', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    const url = await sandbox.getUrl({ port: 3000 });
    expect(url).toMatch(/^https:\/\/tok\d+\.preview\.test\/$/);
    expect(client.last('ports.expose').slice(1, 2)).toEqual([3000]);
    expect(await sandbox.getUrl({ port: 3000 })).toBe(url);
    expect(client.names().filter((n) => n === 'ports.expose')).toHaveLength(1);
    // A different port gets its own URL.
    expect(await sandbox.getUrl({ port: 8080 })).not.toBe(url);
    expect(client.names().filter((n) => n === 'ports.expose')).toHaveLength(2);
  });

  it('getUrl: protocol replaces the scheme', async () => {
    const { c } = setup();
    const sandbox = await c.instances.create();
    expect(await sandbox.getUrl({ port: 8080, protocol: 'wss' })).toMatch(/^wss:\/\/tok\d+\.preview\.test\/$/);
    expect(await sandbox.getUrl({ port: 8080, protocol: 'wss:' })).toMatch(/^wss:\/\/tok\d+\.preview\.test\/$/);
  });

  it('getUrl: an expired URL for the port is not reused', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    client.portsStore.set(sandbox.instanceId, [
      { sandbox_id: sandbox.instanceId, port: 3000, token: 'old', url: 'https://old.preview.test/', expires_unix_ns: 1 },
    ]);
    const url = await sandbox.getUrl({ port: 3000 });
    expect(url).not.toContain('old');
    expect(client.names()).toContain('ports.expose');
  });

  it('getUrl: previews switched off for the account is a clear UnsupportedError', async () => {
    const { c } = setup({ fail: { ports: new PreviewsUnavailableError() } });
    const sandbox = await c.instances.create();
    await expect(sandbox.getUrl({ port: 3000 })).rejects.toMatchObject({
      name: 'UnsupportedError',
      code: 'unsupported',
      message: expect.stringContaining('Preview URLs are switched off for this Promigence account'),
    });
  });

  it('getUrl: another Promigence error names the operation', async () => {
    const { c } = setup({ fail: { ports: new AuthError('bad key', 'Check PROMIGENCE_API_KEY.') } });
    const sandbox = await c.instances.create();
    await expect(sandbox.getUrl({ port: 3000 })).rejects.toThrow(/Promigence preview URL for port 3000 failed/);
  });

  it("getInfo: the sandbox's state folds into running | stopped", async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create({ timeout: 600_000 });
    const info = await sandbox.getInfo();
    expect(info).toMatchObject({ id: sandbox.instanceId, provider: 'promigence', status: 'running', timeout: 600_000 });
    expect(info.createdAt.toISOString()).toBe('2030-01-02T03:04:05.000Z');
    expect(info.metadata).toMatchObject({ state: 'ready', snapshot: 'promigence/base' });
    expect(info.metadata?.runId).toMatch(/^run_/);

    await sandbox.destroy();
    client.sandboxes.get = async (id: string) => ({ sandbox_id: id, state: 'ended', outcome: 'completed' }) as never;
    const after = await sandbox.getInfo();
    expect(after.status).toBe('stopped');
    expect(after.metadata?.outcome).toBe('completed');
  });

  it('getInfo: a lifetime neither the sandbox nor the config names is reported as 0', async () => {
    const { c } = setup();
    const sandbox = await c.instances.create();
    const info = await sandbox.getInfo();
    expect(info.timeout).toBe(0);
    expect(info.status).toBe('running');

    // When the sandbox does not say, the config's lifetime answers.
    const withConfig = setup({}, { timeout: 120_000 });
    const other = await withConfig.c.instances.create();
    const get = withConfig.client.sandboxes.get;
    withConfig.client.sandboxes.get = async (id: string) => {
      const rec = await get(id);
      delete rec.timeout_ms;
      return rec;
    };
    expect((await other.getInfo()).timeout).toBe(120_000);
  });

  it('create options: templateId / snapshotId pick the snapshot; timeout, envs, metadata and network are passed on', async () => {
    const { client, c } = setup();
    await c.instances.create({
      templateId: 'myapp@0123abc',
      timeout: 600_000,
      envs: { A: '1' },
      metadata: { run: 'nightly', n: 3 },
      allowInternetAccess: false,
    });
    let start = arg(client.last('runs.start'), 0);
    expect(start).toMatchObject({ snapshot: 'myapp@0123abc', timeoutMs: 600_000, labels: { run: 'nightly', n: '3' }, network: 'none' });

    await c.instances.create({ snapshotId: 'snap_abc', allowHosts: ['example.com'] });
    start = arg(client.last('runs.start'), 0);
    expect(start).toMatchObject({ snapshot: 'snap_abc', network: { allow: ['example.com'] } });

    // envs ride along on every command of that sandbox.
    const sandbox = await c.instances.create({ envs: { A: '1' } });
    await sandbox.runCommand('env', { env: { B: '2' } });
    expect(arg(client.last('sandboxes.exec'), 1).env).toEqual({ A: '1', B: '2' });
  });

  it('create options: an image is built on first use or reused; image with a snapshot is refused', async () => {
    const { client, c } = setup();
    const digest = `registry.example.com/team/app@sha256:${'a'.repeat(64)}`;
    const sandbox = await c.instances.create({ image: digest, tier: 'medium' });
    expect(arg(client.last('snapshots.create'), 0)).toMatchObject({ image: digest, tier: 'medium' });
    expect(arg(client.last('runs.start'), 0).snapshot).toBe('snap_img1');
    expect(sandbox.instanceId).toMatch(/^sbx_/);

    const calls = client.calls.length;
    await expect(c.instances.create({ image: digest, templateId: 'x' })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      message: expect.stringContaining("takes 'image' or a snapshot"),
    });
    expect(client.calls.length).toBe(calls);

    // A tag is sent as written.
    await c.instances.create({ image: 'node:22' });
    expect(arg(client.last('snapshots.create'), 0).image).toBe('node:22');
    // A malformed reference is refused before any request, with the SDK's code kept.
    await expect(c.instances.create({ image: 'Node:22' })).rejects.toMatchObject({
      name: 'InvalidArgumentError',
      code: 'invalid_argument',
      message: expect.stringMatching(/^Promigence sandbox create failed \(invalid_argument\)/),
    });
  });

  it('provider config: default snapshot, timeout and spendCap; create options override it', async () => {
    const { client, c } = setup({}, { snapshot: 'myorg/base', timeout: 120_000, spendCap: 0.5 });
    const sandbox = await c.instances.create();
    let start = arg(client.last('runs.start'), 0);
    expect(start).toMatchObject({ snapshot: 'myorg/base', timeoutMs: 120_000, spendCap: 0.5 });

    // The config's timeout is the sandbox's lifetime, never a command's bound.
    // Sent as timeoutMs 0, which the SDK turns into its no-limit bound (COMMAND_NO_LIMIT_MS, 30 days).
    await sandbox.runCommand('node -v');
    expect(arg(client.last('sandboxes.exec'), 1).timeoutMs).toBe(30 * 86_400_000);
    await sandbox.runCommand('node -v', { timeout: 5000 });
    expect(arg(client.last('sandboxes.exec'), 1).timeoutMs).toBe(5000);

    await c.instances.create({ templateId: 'other', timeout: 1000, spendCap: 3 });
    start = arg(client.last('runs.start'), 0);
    expect(start).toMatchObject({ snapshot: 'other', timeoutMs: 1000, spendCap: 3 });
  });

  // Failure case: discarding a requested tier on the snapshot path boots its
  // original size, which can silently be smaller than the caller requested.
  it.each([undefined, 'snap_abc'])('rejects a tier without an image instead of silently using snapshot %s size', async (snapshotId) => {
    const { client, c } = setup();
    await expect(c.instances.create({ tier: 'medium', ...(snapshotId ? { snapshotId } : {}) }))
      .rejects.toMatchObject({ code: 'invalid_argument', message: expect.stringContaining('needs an image') });
    expect(client.names()).not.toContain('runs.start');
  });

  it('rejects a configured image tier when creating from a snapshot', async () => {
    const { client, c } = setup({}, { tier: 'medium' });
    await expect(c.instances.create()).rejects.toMatchObject({
      code: 'invalid_argument', message: expect.stringContaining('needs an image'),
    });
    expect(client.names()).not.toContain('runs.start');
  });

  it('create options: optimizeFor reaches the start request, with the config as the default', async () => {
    const { client, c } = setup({}, { optimizeFor: 'compute' });
    await c.instances.create();
    expect(arg(client.last('runs.start'), 0).optimizeFor).toBe('compute');
    await c.instances.create({ optimizeFor: 'start' });
    expect(arg(client.last('runs.start'), 0).optimizeFor).toBe('start');

    const plain = setup();
    await plain.c.instances.create();
    expect('optimizeFor' in arg(plain.client.last('runs.start'), 0)).toBe(false);
  });

  it('spend cap: PROMIGENCE_SPEND_CAP applies when neither the config nor the options name one', async () => {
    const { client, c } = setup();
    process.env.PROMIGENCE_SPEND_CAP = '0.25';
    await c.instances.create();
    expect(arg(client.last('runs.start'), 0).spendCap).toBe(0.25);

    delete process.env.PROMIGENCE_SPEND_CAP;
    await c.instances.create();
    // None named: the organization's default applies.
    expect(arg(client.last('runs.start'), 0).spendCap).toBeUndefined();

    process.env.PROMIGENCE_SPEND_CAP = 'lots';
    const calls = client.calls.length;
    await expect(c.instances.create()).rejects.toThrow(/PROMIGENCE_SPEND_CAP \("lots"\) must be a number of US dollars/);
    await expect(c.instances.create({ spendCap: -1 })).rejects.toThrow(/'spendCap' must be a number of US dollars/);
    expect(client.calls.length).toBe(calls);
  });

  it('runCommand: a non-zero exit is a result, not an error; cwd, env and timeout reach the command', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();

    const bad = await sandbox.runCommand('nonexistent-command-12345');
    expect(bad.exitCode).toBe(127);
    expect(bad.stderr).toMatch(/not found/);

    const r = await sandbox.runCommand('exit 3', { cwd: '/work', env: { X: 'y' }, timeout: 9000 });
    expect(r.exitCode).toBe(3);
    expect(arg(client.last('sandboxes.exec'), 1)).toMatchObject({ cwd: '/work', env: { X: 'y' }, timeoutMs: 9000 });
  });

  it('runCommand background: started and answered at once with exit 0', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    const r = await sandbox.runCommand('sleep 1', { background: true });
    expect(r.exitCode).toBe(0);
    expect(arg(client.last('sandboxes.execBackground'), 1).sh).toBe('sleep 1');
    expect(client.names()).not.toContain('sandboxes.exec');
  });

  it('streaming: onStdout fires while the command runs, stderr is separate, the exit code is kept', async () => {
    const { client, c } = setup({ tickMs: 60 });
    const sandbox = await c.instances.create();

    const chunks: string[] = [];
    const startedAt = Date.now();
    let firstChunkAt: number | undefined;
    const r = await sandbox.runCommand(`sh -c 'for i in 1 2 3 4 5; do echo tick $i; sleep 1; done'`, {
      onStdout: (t: string) => {
        firstChunkAt ??= Date.now();
        chunks.push(t);
      },
    });
    expect(r.exitCode).toBe(0);
    expect(firstChunkAt).toBeDefined();
    expect((firstChunkAt as number) - startedAt).toBeLessThan(r.durationMs / 2);
    expect(chunks.join('')).toBe(r.stdout);
    for (let i = 1; i <= 5; i++) expect(r.stdout).toContain(`tick ${i}`);
    // Served by the provider: no command was run to start anything else first.
    expect(client.names()).toContain('execs.read');
    expect(client.names()).not.toContain('sandboxes.exec');

    const out: string[] = [];
    const err: string[] = [];
    const r2 = await sandbox.runCommand(`sh -c 'echo out; echo err 1>&2; exit 3'`, {
      onStdout: (t: string) => out.push(t),
      onStderr: (t: string) => err.push(t),
    });
    expect(r2.exitCode).toBe(3);
    expect(out.join('')).toContain('out');
    expect(err.join('')).toContain('err');
    expect(out.join('')).not.toContain('err');
  });

  it('streaming: a command that outruns its timeout is stopped and reported as exit 124', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    const r = await sandbox.runCommand(`sh -c 'echo starting; sleep 60'`, { timeout: 300, onStdout: () => {} });
    expect(r.exitCode).toBe(124);
    expect(r.durationMs).toBeLessThan(5000);
    expect(arg(client.last('sandboxes.execBackground'), 1).timeoutMs).toBe(300);
  });

  it("streaming: the config's lifetime timeout does not bound a command", async () => {
    const { client, c } = setup({}, { timeout: 300 });
    const sandbox = await c.instances.create();
    void sandbox.runCommand(`sh -c 'echo starting; sleep 60'`, { onStdout: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(arg(client.last('sandboxes.execBackground'), 1).timeoutMs).toBeUndefined();
  });

  it('foreground: a command killed at its own timeout (137 from Promigence) is reported as exit 124', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    client.sandboxes.exec = async () => {
      throw new CommandTimeoutError({ stdout: 'partial', stderr: '', exitCode: 137 } as never, 500);
    };
    const r = await sandbox.runCommand('sleep 60', { timeout: 500 });
    expect(r).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('foreground: the answer for a command killed at its bound (timed_out, exit 137) is reported as exit 124', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    client.sandboxes.exec = async () => ({ exec_id: 'x1', exit_code: 137, stdout: 'partial', stderr: '', timed_out: true }) as never;
    const r = await sandbox.runCommand('sleep 60', { timeout: 500 });
    expect(r).toMatchObject({ exitCode: 124, stdout: 'partial' });
  });

  it('foreground: an exit 137 that was not the bound (an OOM kill) stays 137', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    client.sandboxes.exec = async () => ({ exec_id: 'x1', exit_code: 137, stdout: '', stderr: '' }) as never;
    expect((await sandbox.runCommand('hog', { timeout: 60_000 })).exitCode).toBe(137);
  });

  it('streaming: a command that ended before its timeout keeps its exit code when its result arrives late', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    // Every read of the command's output answers 400 ms after this point, past its 100 ms timeout.
    const read = client.sandboxes.execs.read;
    const answerAt = Date.now() + 400;
    client.sandboxes.execs.read = async (...args: Parameters<typeof read>) => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, answerAt - Date.now())));
      return read(...args);
    };
    const r = await sandbox.runCommand(`sh -c 'echo out; echo err 1>&2; exit 3'`, { timeout: 100, onStdout: () => {} });
    expect(r.exitCode).toBe(3);
    expect(r.stdout).toBe('out\n');
    expect(r.stderr).toBe('err\n');
    expect(r.durationMs).toBeGreaterThanOrEqual(100);
    // At the deadline its state was read (no long-poll); it had ended, so nothing was killed.
    expect(client.calls.some((x) => x.name === 'execs.get' && x.args[2] === 0)).toBe(true);
    expect(client.names()).not.toContain('execs.signal');
  });

  it('streaming: a command still running at its deadline is asked about first, then stopped and reported as 124', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    // Here the command has no bound of its own in the sandbox, so only the deadline stops it.
    const start = client.sandboxes.execBackground;
    client.sandboxes.execBackground = async (...[id, req]: Parameters<typeof start>) => start(id, { ...req, timeoutMs: undefined });
    const r = await sandbox.runCommand(`sh -c 'echo starting; sleep 60'`, { timeout: 200, onStdout: () => {} });
    expect(r.exitCode).toBe(124);
    expect(r.stdout).toBe('starting\n');
    expect(r.durationMs).toBeLessThan(5000);
    // A status read (no long-poll) came before the kill.
    const asked = client.calls.findIndex((x) => x.name === 'execs.get' && x.args[2] === 0);
    const killed = client.names().indexOf('execs.signal');
    expect(asked).toBeGreaterThanOrEqual(0);
    expect(killed).toBeGreaterThan(asked);
    expect(client.last('execs.signal')[2]).toBe('SIGKILL');
  });

  it('errors: a Promigence error keeps its name, code and fix; the original is its cause', async () => {
    const failure = new EnvFailedError('env_failed', 'the sandbox stopped answering', 'Run the command again.');
    const { client, c } = setup({ fail: { exec: failure } });
    const sandbox = await c.instances.create();
    await expect(sandbox.runCommand('node -v')).rejects.toMatchObject({
      name: 'EnvFailedError',
      code: 'env_failed',
      fix: 'Run the command again.',
      message: 'Promigence command failed (env_failed): the sandbox stopped answering. Run the command again.',
      cause: failure,
    });
    client.cfg.fail = {};

    const denied = setup({ fail: { create: new AuthError() } });
    await expect(denied.c.instances.create()).rejects.toMatchObject({
      name: 'AuthError',
      code: 'auth',
      message: expect.stringMatching(/^Promigence sandbox create failed \(auth\)/),
    });
    expect(denied.client.names().slice(-1)).toEqual(['runs.start']);
  });

  it('getById: a live sandbox connects, an unknown id is null; destroy of an unknown id is quiet', async () => {
    const { client, c } = setup();
    const created = await c.instances.create();
    const found = await c.instances.getById(created.instanceId);
    expect(found?.instanceId).toBe(created.instanceId);
    expect(client.last('sandboxes.get')[0]).toBe(created.instanceId);
    expect((await found!.runCommand('node -v')).exitCode).toBe(0);
    const info = await found!.getInfo();
    expect(info.metadata?.snapshot).toBe('promigence/base');
    expect(info.createdAt.toISOString()).toBe('2030-01-02T03:04:05.000Z');

    expect(await c.instances.getById('sbx_nope')).toBeNull();
    await expect(c.instances.destroy('sbx_nope')).resolves.toBeUndefined();
  });

  it('getById: an ended sandbox is null, though its record still answers', async () => {
    const { client, c } = setup();
    const created = await c.instances.create();
    await c.instances.destroy(created.instanceId);
    expect((await client.asClient().sandboxes.get(created.instanceId)).state).toBe('ended');
    expect(await c.instances.getById(created.instanceId)).toBeNull();
  });

  it('list: every sandbox that has not ended, each as a handle', async () => {
    const { client, c } = setup();
    const a = await c.instances.create();
    const b = await c.instances.create();
    await b.destroy();
    const all = await c.instances.list();
    expect(all.map((s) => s.instanceId)).toEqual([a.instanceId]);
    expect(arg(client.last('sandboxes.listPage'), 0)).toEqual({ limit: 50, state: ['queued', 'ready', 'running', 'paused'] });
  });

  it('list: sandboxes past the first page are listed too', async () => {
    const { c } = setup();
    const live: string[] = [];
    for (let i = 0; i < 3; i++) live.push((await c.instances.create()).instanceId);
    for (let i = 0; i < 55; i++) await (await c.instances.create()).destroy();
    for (let i = 0; i < 60; i++) live.push((await c.instances.create()).instanceId);
    const all = await c.instances.list();
    expect(all.length).toBe(63);
    expect(new Set(all.map((s) => s.instanceId))).toEqual(new Set(live));
  });

  it('getInstance(): the Promigence SDK sandbox, its client and the provider config', async () => {
    const client = new FakeClient();
    const provider = promigence({ client: client.asClient(), timeout: 42_000 });
    const sandbox = await provider.instances.create();
    const inst: PromigenceInstance = sandbox.getInstance();
    expect(inst.client).toBe(client);
    expect(inst.config.timeout).toBe(42_000);
    expect(inst.sandbox.sandboxId).toBe(sandbox.instanceId);
    expect(typeof inst.sandbox.fork).toBe('function');
  });

  it('pause / resume: the sandbox is paused and resumed natively; memory is declared kept', async () => {
    const { client, provider, c } = setup();
    expect(provider.sandbox.pause).toEqual({ memory: true });
    const sandbox = await c.instances.create();
    await sandbox.pause!();
    expect(client.last('sandboxes.pause')[0]).toBe(sandbox.instanceId);
    expect((await sandbox.getInfo()).metadata?.state).toBe('paused');
    await sandbox.resume!();
    expect(client.last('sandboxes.resume')[0]).toBe(sandbox.instanceId);
    expect((await sandbox.getInfo()).metadata?.state).toBe('ready');
  });

  it('pause / resume: a Promigence error names the operation', async () => {
    const { provider } = setup();
    const sandbox = await provider.instances.create();
    await provider.instances.destroy(sandbox.instanceId);
    await expect(sandbox.pause!()).rejects.toThrow(/sandbox pause failed/);
    await expect(sandbox.resume!()).rejects.toThrow(/sandbox resume failed/);
  });

  it('snapshots: capabilities declare a whole-sandbox snapshot that leaves the source running', () => {
    const { provider } = setup();
    expect(provider.snapshot?.capabilities).toEqual({ scope: 'rootfs', memory: true, destroysSource: false });
  });

  it('snapshots: create takes a live snapshot that restores into a new sandbox; list and delete map', async () => {
    const { client, provider, c } = setup({
      snapshots: [{ snapshot_id: 'snap_1', alias: 'myapp', commit: '0123abc4567', tier: 'medium', verified: true, created_at: '2030-02-03T00:00:00Z' }],
    });
    const sandbox = await c.instances.create();
    const snap = await c.snapshot.create(sandbox.instanceId, { name: 'nightly', metadata: { run: '7' } });
    expect(client.last('sandboxes.snapshot')[0]).toBe(sandbox.instanceId);
    expect(snap).toMatchObject({
      id: 'snap_live2',
      provider: 'promigence',
      metadata: { name: 'nightly', run: '7', sandboxId: sandbox.instanceId, tier: 'small', backgroundExecsKilled: 0 },
    });
    await c.instances.create({ snapshotId: snap.id });
    expect(arg(client.last('runs.start'), 0).snapshot).toBe('snap_live2');
    await expect(provider.snapshot!.create('sbx_unknown')).rejects.toThrow(/snapshot create failed/);
    client.snapshotsStore.pop();

    const list = await c.snapshot.list();
    expect(list.map((s) => [s.id, s.provider, s.metadata?.alias, s.metadata?.verified])).toEqual([['snap_1', 'promigence', 'myapp', true]]);
    expect(list[0].createdAt.toISOString()).toBe('2030-02-03T00:00:00.000Z');

    await c.snapshot.delete('snap_1');
    expect(client.last('snapshots.delete')[0]).toBe('snap_1');
    await expect(provider.snapshot!.delete('snap_unknown')).resolves.toBeUndefined();
  });

  it('snapshots: list honours limit, across pages too; with no limit it lists every snapshot', async () => {
    const snapshots = Array.from({ length: 620 }, (_, i) => ({ snapshot_id: `snap_${i}`, created_at: '2030-02-03T00:00:00Z' }));
    const { client, provider, c } = setup({ snapshots });

    const five = await provider.snapshot!.list({ limit: 5 });
    expect(five.map((s) => s.id)).toEqual(['snap_0', 'snap_1', 'snap_2', 'snap_3', 'snap_4']);
    // The limit is asked of the API, not only applied here.
    expect(arg(client.last('snapshots.listPage'), 0)).toEqual({ limit: 5 });

    const many = await provider.snapshot!.list({ limit: 550 });
    expect(many.length).toBe(550);
    expect(many[549].id).toBe('snap_549');

    // No limit: every page.
    expect((await provider.snapshot!.list()).length).toBe(620);
    expect((await c.snapshot.list()).length).toBe(620);

    // 0 is an empty list; a limit that is not a whole number of 0 or more is refused. Neither sends a request.
    const calls = client.calls.length;
    expect(await provider.snapshot!.list({ limit: 0 })).toEqual([]);
    for (const limit of [-1, 2.5, Number.NaN]) {
      await expect(provider.snapshot!.list({ limit })).rejects.toMatchObject({
        name: 'InvalidArgumentError',
        message: expect.stringContaining("'limit' must be a whole number, 0 or more"),
      });
    }
    expect(client.calls.length).toBe(calls);
  });

  it('templates: every template method throws, naming snapshots as the alternative', async () => {
    const { client, provider } = setup();
    for (const call of [
      () => provider.template!.create({ name: 'x' }),
      () => provider.template!.list(),
      () => provider.template!.delete('x'),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'UnsupportedError', message: expect.stringContaining('a template is a snapshot') });
    }
    expect(client.calls).toEqual([]);
  });

  it('config: no key anywhere is a clear error before any request', async () => {
    const { client, c } = setup({ apiKey: '' });
    await expect(c.instances.create()).rejects.toMatchObject({
      name: 'AuthError',
      message: expect.stringContaining('Missing Promigence API key.'),
    });
    await expect(c.instances.create()).rejects.toThrow(/PROMIGENCE_API_KEY/);
    expect(client.calls).toEqual([]);
  });

  it('config: a bad value is refused before any request', async () => {
    const client = new FakeClient();
    const cases: Array<[PromigenceConfig, RegExp]> = [
      [{ apiUrl: 'not a url' }, /'apiUrl' must be an http\(s\) URL/],
      [{ timeout: 0 }, /'timeout' must be a number of milliseconds above 0/],
      [{ spendCap: Number.NaN }, /'spendCap' must be a number of US dollars/],
      [{ apiKey: 42 as unknown as string }, /'apiKey' must be a string/],
    ];
    for (const [config, message] of cases) {
      const provider = promigence({ client: client.asClient(), ...config });
      await expect(provider.instances.create()).rejects.toThrow(message);
    }
    process.env.PROMIGENCE_API_URL = 'ftp://example.com';
    await expect(promigence({ client: client.asClient() }).instances.create()).rejects.toThrow(/PROMIGENCE_API_URL must be an http\(s\) URL/);
    expect(client.calls).toEqual([]);
  });

  it('config: with no client, PROMIGENCE_API_KEY and PROMIGENCE_API_URL are read, and that API is called', async () => {
    const calls: Array<{ method: string; path: string; auth: string | undefined }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
      const u = new URL(String(url));
      const headers = new Headers(init.headers);
      calls.push({ method: init.method ?? 'GET', path: u.pathname, auth: headers.get('authorization') ?? undefined });
      const json = (status: number, v: unknown) =>
        new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
      if (init.method === 'POST' && u.pathname === '/v1/runs') {
        return json(201, { run_id: 'run_9', state: 'running', sandboxes: [{ sandbox_id: 'sbx_9', state: 'ready' }] });
      }
      if (init.method === 'POST' && u.pathname === '/v1/sandboxes/sbx_9/execs') {
        return json(200, { exec_id: 'exec_1', exit_code: 0, stdout: 'v22.12.0\n', stderr: '' });
      }
      if (init.method === 'DELETE' && u.pathname === '/v1/sandboxes/sbx_9') return json(200, { ok: true });
      return json(404, { error: { code: 'not_found', message: `no route ${init.method} ${u.pathname}`, fix: 'Check the route.' } });
    }) as typeof fetch;
    process.env.PROMIGENCE_API_KEY = 'prom_api_env';
    process.env.PROMIGENCE_API_URL = 'http://api.test/v1';
    process.env.PROMIGENCE_HTTP2 = '0';
    try {
      const sandbox = await compute({ provider: promigence({}) }).instances.create({ timeout: 60_000 });
      expect(sandbox.instanceId).toBe('sbx_9');
      expect((await sandbox.runCommand('node -v')).stdout).toBe('v22.12.0\n');
      await sandbox.destroy();
      expect(calls.map((x) => [x.method, x.path, x.auth])).toEqual([
        ['POST', '/v1/runs', 'Bearer prom_api_env'],
        ['POST', '/v1/sandboxes/sbx_9/execs', 'Bearer prom_api_env'],
        ['DELETE', '/v1/sandboxes/sbx_9', 'Bearer prom_api_env'],
      ]);

      // No key in the environment either: refused before any request.
      delete process.env.PROMIGENCE_API_KEY;
      await expect(compute({ provider: promigence({}), fallbackOnError: false }).instances.create()).rejects.toThrow(
        /Missing Promigence API key/
      );
      expect(calls.length).toBe(3);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('a multi-line heredoc command is sent as written', async () => {
    const { client, c } = setup();
    const sandbox = await c.instances.create();
    const script = '#!/usr/bin/env bash\necho $HOME `date`\n';
    const cmd = `cat > /tmp/job.sh <<'__END_OF_JOB__'\n${script}\n__END_OF_JOB__\nJOB=1 bash /tmp/job.sh`;
    const r = await sandbox.runCommand(cmd, { timeout: 600_000 });
    expect(r.exitCode).toBe(0);
    expect(arg(client.last('sandboxes.exec'), 1).sh).toBe(cmd);
    expect(new TextDecoder().decode(client.fs.get('/tmp/job.sh')?.data)).toBe(script);
  });

  it('lifetime: declares the 24 h Dedicated cap, 1 h on Pay as you go, and extends', () => {
    expect(setup().provider.instances.lifetime).toEqual({
      maxMs: 86_400_000,
      maxMsByPlan: { 'pay-as-you-go': 3_600_000, dedicated: 86_400_000 },
      extendable: true,
    });
  });

  it('lifetime: a long create timeout goes to timeoutMs as is; a config timeout is clamped to 24 h', async () => {
    const { client, c } = setup({}, { timeout: 48 * 3_600_000 });
    await c.instances.create({ timeout: 20 * 3_600_000 });
    expect(arg(client.last('runs.start'), 0).timeoutMs).toBe(20 * 3_600_000);
    await c.instances.create();
    expect(arg(client.last('runs.start'), 0).timeoutMs).toBe(86_400_000);
  });

  /** A sandbox that has run `elapsed` ms, in a fake whose account caps sessions at `maxSessionS`. */
  async function running(elapsed: number | null, maxSessionS?: number) {
    const { client, c } = setup({ maxSessionS });
    const sandbox = await c.instances.create({ timeout: 300_000 });
    client.store.get(sandbox.instanceId)!.elapsed_ms = elapsed;
    const patched = () => client.calls.filter((call) => call.name === 'sandboxes.patch').map((call) => arg(call.args, 1).timeoutMs);
    return { client, sandbox, patched };
  }

  it('extendLifetime: sets the total running time to what the sandbox has run plus ms', async () => {
    const { sandbox, patched } = await running(120_000);
    await sandbox.extendLifetime!(600_000.4);
    expect(patched()).toEqual([720_001]);
  });

  it("extendLifetime: clamps to the account's session limit", async () => {
    const { sandbox, patched } = await running(120_000, 3600);
    await sandbox.extendLifetime!(86_400_000);
    expect(patched()).toEqual([3_600_000]);
  });

  it('extendLifetime: never asks for less than 60 s past what it has run, which Promigence refuses', async () => {
    const { sandbox, patched } = await running(120_000);
    await sandbox.extendLifetime!(10_000);
    expect(patched()).toEqual([180_000]);
  });

  it("extendLifetime: without the running time, counts the sandbox's age, which is never less", async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2030-01-02T03:14:05.000Z') });
    try {
      const { sandbox, patched } = await running(null);
      await sandbox.extendLifetime!(60_000);
      expect(patched()).toEqual([660_000]);
    } finally {
      vi.useRealTimers();
    }
  });
});
