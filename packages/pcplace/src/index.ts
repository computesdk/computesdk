/**
 * PC Place Provider - Factory-based Implementation
 *
 * Always-on Linux VMs on PC Place (https://pc.place), driven through its REST API (https://pc.place/docs/agents.md).
 * Each PC is a full virtual machine with its own kernel (Ubuntu 24.04, sudo, systemd, Docker, Chrome), SSH, a
 * desktop a person can watch, and every web port public at https://<port>-<name>.on.pc.place.
 */

import { defineProvider, escapeShellArg, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';

import { pcplaceCommandLimit, pcplaceLifetime, pcplacePauseCapabilities, pcplaceSizes } from './metadata';
import type { PcplaceConfig } from './metadata';

export type { PcplaceConfig } from './metadata';
export { PCPLACE_SIZE_TYPES, pcplaceMetadata } from './metadata';

const DEFAULT_API_URL = 'https://api.pc.place';
const DEFAULT_READY_TIMEOUT_MS = 300_000;
const POLL_INTERVAL_MS = 3_000;
/**
 * The exec endpoint takes up to 600 s, but it answers only when the command ends and Node's fetch stops waiting for
 * an answer after 300 s; 270 s leaves room for the API's own grace time.
 */
const EXEC_MAX_TIMEOUT_S = 270;
/** Request time limits stay under fetch's 300 s wait for an answer. */
const SLOW_REQUEST_MS = 290_000;
/** The most readFile returns: base64 of this fits the API's 1 MiB output cap. */
const READ_MAX_BYTES = 768 * 1024;
const EXEC_DEFAULT_TIMEOUT_S = 60;

/** A PC as the API describes it (`GET /v1/pcs/{name}`). */
export interface PcplaceView {
  name: string;
  size?: string;
  cpus?: number;
  state: string;
  desktop?: string;
  created?: string;
  host_name?: string;
  ssh?: string;
  ssh_host?: string;
  ssh_port?: number;
  error?: string;
}

/** An error answer from the PC Place API. `payUrl` is set when the account needs a card first (HTTP 402). */
export class PcplaceApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly payUrl?: string,
  ) {
    super(message);
    this.name = 'PcplaceApiError';
  }
}

interface Client {
  request<T = any>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
}

export interface PcplaceInstance {
  /** The PC's name on the API (its instance ID). */
  readonly name: string;
  /** The PC's host, `<name>.on.pc.place`; ports are served at `https://<port>-<host>`. */
  readonly host: string;
  readonly view: PcplaceView;
  /** @internal */
  readonly client: Client;
  /** @internal */
  readonly readyTimeoutMs: number;
}

function client(config: PcplaceConfig): Client {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.PCPLACE_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing PC Place API token. Provide 'apiKey' in config or set the PCPLACE_API_KEY environment variable. ` +
        `An account's token (pcp_...) comes with its first PC; see https://pc.place/docs/agents.md`,
    );
  }
  const base = (config.apiUrl || env?.PCPLACE_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
  const doFetch = config.fetch ?? globalThis.fetch;
  return {
    async request(method, path, body, timeoutMs = 60_000) {
      const res = await doFetch(base + path, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { error: text.slice(0, 500) };
      }
      if (!res.ok) {
        const why = typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`;
        throw new PcplaceApiError(res.status, `PC Place ${method} ${path}: ${why}`, data?.pay_url);
      }
      return data;
    },
  };
}

const isNotFound = (error: unknown) => error instanceof PcplaceApiError && error.status === 404;
const pcPath = (name: string) => `/v1/pcs/${encodeURIComponent(name)}`;

function hostOf(view: PcplaceView): string {
  if (view.desktop) {
    try {
      return new URL(view.desktop).host;
    } catch {
      // fall through
    }
  }
  return `${view.host_name ?? view.name}.on.pc.place`;
}

function toInstance(view: PcplaceView, c: Client, readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS): PcplaceInstance {
  return { name: view.name, host: hostOf(view), view, client: c, readyTimeoutMs };
}

/** PC Place states: creating, running, paused, failed. */
export function infoStatus(state: string): InstanceInfo['status'] {
  if (state === 'running') return 'running';
  if (state === 'failed') return 'error';
  return 'stopped';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `GET /v1/pcs/{name}` until the PC is running. A new PC takes about 40 seconds. */
async function waitRunning(c: Client, name: string, timeoutMs: number, pollMs = POLL_INTERVAL_MS): Promise<PcplaceView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let view: PcplaceView;
    try {
      view = await c.request<PcplaceView>('GET', pcPath(name));
    } catch (error) {
      // A passing network or server error is retried until the deadline; anything the API refused is not.
      if (error instanceof PcplaceApiError && error.status < 500) throw error;
      if (Date.now() + pollMs > deadline) throw error;
      await sleep(pollMs);
      continue;
    }
    if (view.state === 'running') return view;
    if (view.state === 'failed') throw new Error(`PC Place could not make ${name}: ${view.error ?? 'failed'}`);
    if (Date.now() + pollMs > deadline) {
      throw new Error(`PC Place ${name} is still ${view.state} after ${Math.round(timeoutMs / 1000)} s; it may yet start (GET ${pcPath(name)})`);
    }
    await sleep(pollMs);
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function exportLines(envs: Record<string, string>): string {
  return Object.entries(envs)
    .map(([key, value]) => {
      if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `export ${key}="${escapeShellArg(String(value))}"`;
    })
    .join('\n');
}

interface ExecAnswer {
  exit_code: number | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
}

/** `POST /v1/pcs/{name}/exec`: runs as the user `pc` in a bash login shell, in /home/pc unless `cwd` is given. */
async function exec(
  instance: PcplaceInstance,
  command: string,
  opts: { cwd?: string; timeoutS?: number; stdin?: string } = {},
): Promise<ExecAnswer> {
  const timeoutS = opts.timeoutS ?? EXEC_DEFAULT_TIMEOUT_S;
  return instance.client.request<ExecAnswer>(
    'POST',
    `${pcPath(instance.name)}/exec`,
    { command, timeout: timeoutS, ...(opts.cwd && { cwd: opts.cwd }), ...(opts.stdin !== undefined && { stdin: opts.stdin }) },
    Math.min(SLOW_REQUEST_MS, (timeoutS + 25) * 1000),
  );
}

/** Waits until a command runs on the PC: right after a resume, its agent answers "isn't currently running" for a few seconds. */
async function waitExec(instance: PcplaceInstance, timeoutMs: number, pollMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let r: ExecAnswer | undefined;
    try {
      r = await exec(instance, 'true', { timeoutS: 10 });
    } catch (error) {
      // 409 is "paused: start it first" while it comes back; other refusals (401, 402, 404) won't pass by waiting.
      if (error instanceof PcplaceApiError && error.status !== 409 && error.status < 500) throw error;
    }
    if (r?.exit_code === 0) return;
    if (Date.now() + pollMs > deadline) throw new Error(`PC Place ${instance.name} is running but does not run commands yet`);
    await sleep(pollMs);
  }
}

function commandTimeoutS(options?: RunCommandOptions): number | undefined {
  if (options?.timeout === undefined) return undefined;
  if (options.timeout <= 0) return EXEC_MAX_TIMEOUT_S;
  return Math.min(EXEC_MAX_TIMEOUT_S, Math.max(1, Math.ceil(options.timeout / 1000)));
}

async function runCommand(instance: PcplaceInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const start = Date.now();
  let cmd = options?.env && Object.keys(options.env).length ? `${exportLines(options.env)}\n${command}` : command;
  if (options?.background) {
    // Detached in its own session, so it outlives the exec call and its time limit; its output is discarded.
    cmd = `setsid nohup bash -lc "${escapeShellArg(cmd)}" </dev/null >/dev/null 2>&1 &`;
  }
  const r = await exec(instance, cmd, { cwd: options?.cwd, timeoutS: commandTimeoutS(options) });
  const exitCode = r.timed_out ? TIMEOUT_EXIT_CODE : (r.exit_code ?? 1);
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode, durationMs: Date.now() - start };
}

async function mustRun(instance: PcplaceInstance, command: string, what: string, stdin?: string): Promise<string> {
  const r = await exec(instance, command, { stdin });
  if (r.timed_out || r.exit_code !== 0) {
    throw new Error(`Failed to ${what}: ${(r.stderr ?? '').trim() || (r.timed_out ? 'timed out' : `exit code ${r.exit_code}`)}`);
  }
  return r.stdout ?? '';
}

const q = (path: string) => `"${escapeShellArg(path)}"`;

export const pcplace = defineProvider<PcplaceInstance, PcplaceConfig>({
  name: 'pcplace',
  sizes: pcplaceSizes,
  methods: {
    instances: {
      lifetime: pcplaceLifetime,
      commandLimit: pcplaceCommandLimit,

      // `POST /v1/pcs` answers 202 at once; the PC is ready about 40 seconds later. The PC runs (and is billed by
      // the minute) until it is paused or deleted, so `timeout` has nothing to set. `size` (`1gb` ... `32gb`) is
      // the native size; `sizeClass` maps to it.
      create: async (config: PcplaceConfig, options?: CreateInstanceOptions) => {
        if (options?.snapshotId !== undefined || options?.templateId !== undefined) {
          throw new Error('PC Place has no templates or snapshots to create from; every PC starts from the same Ubuntu 24.04 image.');
        }
        const c = client(config);
        if (options?.envs) exportLines(options.envs); // check the names before making a billed PC
        const size = (options as { size?: string } | undefined)?.size ?? config.size;
        const made = await c.request<{ name: string }>('POST', '/v1/pcs', {
          ...(size && { size }),
          ...(options?.name && { name: options.name }),
        });
        try {
          const view = await waitRunning(c, made.name, config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
          const instance = toInstance(view, c, config.readyTimeoutMs);
          if (options?.envs && Object.keys(options.envs).length) {
            // Every command runs in a login shell, which reads ~/.profile.
            await mustRun(instance, 'cat >> ~/.profile', 'set environment variables', `\n${exportLines(options.envs)}\n`);
          }
          return { instance, instanceId: instance.name };
        } catch (error) {
          // Don't leave a PC running (and billed) that the caller has no handle on. One still being made can't be
          // deleted yet (409), so the error names it for destroy().
          const gone = await c.request('DELETE', pcPath(made.name), undefined, SLOW_REQUEST_MS).then(() => true, () => false);
          if (gone) throw error;
          const why = error instanceof Error ? error.message : String(error);
          throw new Error(`${why}. ${made.name} could not be deleted yet: call destroy('${made.name}') once it is running.`);
        }
      },

      getById: async (config: PcplaceConfig, instanceId: string) => {
        const c = client(config);
        try {
          const view = await c.request<PcplaceView>('GET', pcPath(instanceId));
          return { instance: toInstance(view, c, config.readyTimeoutMs), instanceId: view.name };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config: PcplaceConfig) => {
        const c = client(config);
        const { pcs } = await c.request<{ pcs: PcplaceView[] }>('GET', '/v1/pcs');
        return pcs.map((view) => ({ instance: toInstance(view, c, config.readyTimeoutMs), instanceId: view.name }));
      },

      destroy: async (config: PcplaceConfig, instanceId: string) => {
        try {
          await client(config).request('DELETE', pcPath(instanceId), undefined, SLOW_REQUEST_MS);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },

      runCommand,

      getInfo: async (instance: PcplaceInstance): Promise<InstanceInfo> => {
        const view = await instance.client.request<PcplaceView>('GET', pcPath(instance.name));
        return {
          id: view.name,
          provider: 'pcplace',
          status: infoStatus(view.state),
          createdAt: view.created ? new Date(view.created) : new Date(0),
          timeout: 0,
          metadata: {
            state: view.state,
            size: view.size,
            cpus: view.cpus,
            host: hostOf(view),
            ...(view.desktop && { desktop: view.desktop }),
            ...(view.ssh && { ssh: view.ssh }),
          },
        };
      },

      // Every port is public over HTTPS at https://<port>-<host>; there are no private port URLs or tokens.
      getUrl: async (instance: PcplaceInstance, options: { port: number; protocol?: string; public?: boolean; newToken?: boolean }) => {
        if (options.public === false || options.newToken) {
          throw new Error('PC Place ports are always public (https://<port>-<name>.on.pc.place); add your own login for a private app.');
        }
        if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
          throw new Error(`Invalid port: ${options.port}`);
        }
        const ws = options.protocol === 'ws' || options.protocol === 'wss';
        return `${ws ? 'wss' : 'https'}://${options.port}-${instance.host}`;
      },

      // Pause saves the running PC with its memory; resume brings it back where it was.
      pause: async (instance: PcplaceInstance): Promise<void> => {
        await instance.client.request('POST', `${pcPath(instance.name)}/pause`, {}, SLOW_REQUEST_MS);
      },
      // The PC is running when start answers, but its exec agent takes a moment more: wait for it.
      resume: async (instance: PcplaceInstance): Promise<PcplaceInstance> => {
        const view = await instance.client.request<PcplaceView>('POST', `${pcPath(instance.name)}/start`, {}, SLOW_REQUEST_MS);
        const resumed = toInstance(view, instance.client, instance.readyTimeoutMs);
        await waitExec(resumed, instance.readyTimeoutMs);
        return resumed;
      },
      pauseCapabilities: pcplacePauseCapabilities,

      getInstance: (instance: PcplaceInstance): PcplaceInstance => instance,

      // Commands run as the user `pc`; relative paths start at /home/pc. Files are read as base64, up to 768 KiB.
      filesystem: {
        readFile: async (instance: PcplaceInstance, path: string): Promise<string> => {
          const out = await mustRun(
            instance,
            `f=${q(path)}; [ -f "$f" ] || { echo "no such file: $f" >&2; exit 1; }; ` +
              `n=$(stat -L -c %s -- "$f"); [ "$n" -le ${READ_MAX_BYTES} ] || { echo "$f is $n bytes; readFile reads up to ${READ_MAX_BYTES}" >&2; exit 1; }; ` +
              `base64 -w0 -- "$f"`,
            `read ${path}`,
          );
          return Buffer.from(out.trim(), 'base64').toString('utf8');
        },
        writeFile: async (instance: PcplaceInstance, path: string, content: string): Promise<void> => {
          await mustRun(instance, `mkdir -p -- "$(dirname -- ${q(path)})" && cat > ${q(path)}`, `write ${path}`, content);
        },
        mkdir: async (instance: PcplaceInstance, path: string): Promise<void> => {
          await mustRun(instance, `mkdir -p -- ${q(path)}`, `create ${path}`);
        },
        readdir: async (instance: PcplaceInstance, path: string): Promise<FileEntry[]> => {
          // %Y follows symlinks, so a link to a directory is listed as a directory. Entries end in NUL.
          const out = await mustRun(
            instance,
            `d=${q(path)}; [ -d "$d" ] || { echo "not a directory: $d" >&2; exit 1; }; find "$d" -mindepth 1 -maxdepth 1 -printf '%Y\\t%s\\t%f\\0'`,
            `list ${path}`,
          );
          return out
            .split('\0')
            .filter(Boolean)
            .map((line) => {
              const [kind, size, ...rest] = line.split('\t');
              return { name: rest.join('\t'), type: kind === 'd' ? ('directory' as const) : ('file' as const), size: Number(size) };
            });
        },
        exists: async (instance: PcplaceInstance, path: string): Promise<boolean> => {
          const r = await exec(instance, `test -e ${q(path)}`);
          return r.exit_code === 0;
        },
        remove: async (instance: PcplaceInstance, path: string): Promise<void> => {
          await mustRun(instance, `rm -rf -- ${q(path)}`, `remove ${path}`);
        },
      },
    },
  },
});

export default pcplace;
