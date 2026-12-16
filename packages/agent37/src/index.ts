/**
 * Agent37 Provider - Factory-based Implementation
 *
 * Linux sandboxes on the Agent37 API (https://www.agent37.com/docs). The API is a small
 * JSON surface, so this package talks to it with `fetch` and has no SDK dependency.
 *
 * Commands run as root by default, since Agent37 images ship no sudo. Pass
 * `runAsRoot: false` to run as the image's own user instead.
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { defineProvider, escapeShellArg, runCommandViaShell, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import { agent37Lifetime, agent37Regions, agent37Sizes, megabytesToGb } from './metadata';
import type { Agent37Config } from './metadata';

export { agent37Metadata } from './metadata';
export type { Agent37Config } from './metadata';

import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';

/** An instance as the Agent37 API returns it. */
export interface Agent37InstanceData {
  id: string;
  status: string;
  template: string;
  type: string;
  region: string;
  resources: { cpu: number; memory: number; disk: number };
  url: string;
  created: number;
  [key: string]: unknown;
}

export interface Agent37Sandbox {
  id: string;
  data: Agent37InstanceData;
  apiKey: string;
  baseUrl: string;
  execUrl: string;
  runAsRoot: boolean;
}

interface ExecResponse {
  exit_code: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}

type FsRunCommand = (sandbox: Agent37Sandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

// 48 KiB becomes 64 KiB of base64, leaving room for JSON and paths under exec's 128 KB request cap.
const WRITE_CHUNK_BYTES = 48 * 1024;
// Base64 plus the read-status trailer stays below exec's 512 KB output cap.
const READ_CHUNK_BYTES = 256 * 1024;
/**
 * The longest command one exec request carries. Exec answers within 15 minutes at most
 * (then `504 try_again`, the command left running), and Node's `fetch` gives up waiting for
 * response headers after 300 s (https://www.agent37.com/docs/agents-api/exec.md). A longer or
 * unlimited foreground command runs through the shell tier instead.
 */
const MAX_EXEC_TIMEOUT_MS = 240_000;
/** How long past a command's own timeout the client waits for the exec answer. */
const EXEC_GRACE_MS = 30_000;

function resolveConfig(config: Agent37Config) {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.AGENT37_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing Agent37 API key. Provide 'apiKey' in config or set AGENT37_API_KEY environment variable. ` +
        `Create one at https://www.agent37.com/dashboard/cloud/api-keys`,
    );
  }
  const baseUrl = (config.baseUrl || env?.AGENT37_BASE_URL || 'https://api.agent37.com').replace(/\/+$/, '');
  const execUrl = (config.execUrl || env?.AGENT37_EXEC_URL || 'https://sandbox.agent37.app').replace(/\/+$/, '');
  return { apiKey, baseUrl, execUrl, runAsRoot: config.runAsRoot !== false };
}

async function request<T>(
  auth: { apiKey: string; baseUrl: string },
  method: string,
  path: string,
  body?: unknown,
  timeoutMs?: number,
  keyHeader = false,
): Promise<{ status: number; data: T | null }> {
  const res = await fetch(`${auth.baseUrl}${path}`, {
    method,
    headers: {
      ...(keyHeader ? { 'X-Agent37-Key': auth.apiKey } : { Authorization: `Bearer ${auth.apiKey}` }),
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (res.status === 404) return { status: 404, data: null };
  const text = await res.text();
  if (!res.ok) throw new Error(`Agent37 API error (${res.status}) on ${method} ${path}: ${text}`);
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}

type PublicPortEntry = { port: number; url: string };

/** POST /v1/instances/{id}/public-ports, or the port's existing entry when it already has one (409 public_port_exists). */
async function publicPort(sandbox: Agent37Sandbox, port: number, label?: string): Promise<{ data: { url: string } | null }> {
  const path = `/v1/instances/${encodeURIComponent(sandbox.id)}/public-ports`;
  try {
    return await request<{ url: string }>(sandbox, 'POST', path, { port, ...(label !== undefined ? { label } : {}) });
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('Agent37 API error (409)') && error.message.includes('public_port_exists'))) throw error;
    const { data } = await request<PublicPortEntry[] | { data?: PublicPortEntry[]; public_ports?: PublicPortEntry[] }>(sandbox, 'GET', path).catch(() => {
      throw error;
    });
    const entries = Array.isArray(data) ? data : (data?.data ?? data?.public_ports ?? []);
    const existing = entries.find((entry) => entry.port === port);
    if (!existing) throw error;
    return { data: existing };
  }
}

function toSandbox(auth: { apiKey: string; baseUrl: string; execUrl: string; runAsRoot: boolean }, data: Agent37InstanceData): Agent37Sandbox {
  return { id: data.id, data, ...auth };
}

/** Maps ComputeSDK's create options onto the body of POST /v1/instances. */
function createBody(options: CreateInstanceOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (options.templateId) body.template = options.templateId;
  if (typeof options.type === 'string') body.type = options.type;
  if (typeof options.region === 'string') body.region = options.region;
  if (options.name) body.name = options.name;
  if (options.metadata) body.metadata = options.metadata;
  if (options.envs && Object.keys(options.envs).length > 0) body.env = options.envs;

  const cpu = options.cpu ?? options.vcpus ?? options.cpus;
  const memory = megabytesToGb(options.memory ?? options.memoryMiB ?? options.memoryMb ?? options.memMiB);
  const disk = megabytesToGb(options.diskMb ?? options.diskMiB);
  const resources = {
    ...(typeof cpu === 'number' ? { cpu } : {}),
    ...(memory ? { memory } : {}),
    ...(disk ? { disk } : {}),
  };
  if (Object.keys(resources).length > 0) body.resources = resources;
  return body;
}

function wrapCommand(command: string, options?: RunCommandOptions): string {
  let cmd = command;
  if (options?.env && Object.keys(options.env).length > 0) {
    const exports = Object.entries(options.env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `export ${key}="${escapeShellArg(value)}"`;
    });
    cmd = `${exports.join(' && ')} && ${cmd}`;
  }
  if (options?.cwd) cmd = `cd "${escapeShellArg(options.cwd)}" && ${cmd}`;
  if (options?.background) cmd = `nohup sh -c "${escapeShellArg(cmd)}" >/dev/null 2>&1 &`;
  return cmd;
}

// A leading dash would be read as an option by base64, find, mkdir and rm.
function shellPath(path: string): string {
  return `"${escapeShellArg(path.startsWith('-') ? `./${path}` : path)}"`;
}

// Exec is answered by the machine the instance runs on, at execUrl, which takes the key as X-Agent37-Key.
async function exec(sandbox: Agent37Sandbox, command: string, timeoutMs?: number): Promise<ExecResponse> {
  const { data } = await request<ExecResponse>(
    { apiKey: sandbox.apiKey, baseUrl: sandbox.execUrl },
    'POST',
    `/v1/instances/${encodeURIComponent(sandbox.id)}/exec`,
    { command, ...(sandbox.runAsRoot ? { user: 'root' } : {}) },
    timeoutMs,
    true,
  );
  if (!data) throw new Error(`Agent37 instance ${sandbox.id} not found`);
  return data;
}

/**
 * One exec request. With a timeout the command runs under coreutils `timeout`, which kills it
 * in the instance at that time (exit 124); the request is abandoned at timeout + grace and also
 * reported as 124.
 */
async function runOnce(sandbox: Agent37Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const start = Date.now();
  const timeout = options?.background ? undefined : options?.timeout || undefined;
  let script = wrapCommand(command, options);
  if (timeout !== undefined) script = `timeout -k 5 ${timeout / 1000} sh -c "${escapeShellArg(script)}"`;
  let data: ExecResponse;
  try {
    data = await exec(sandbox, script, timeout !== undefined ? timeout + EXEC_GRACE_MS : undefined);
  } catch (error) {
    const name = (error as Error)?.name;
    if (timeout !== undefined && (name === 'TimeoutError' || name === 'AbortError')) {
      return { stdout: '', stderr: `Command timed out after ${timeout}ms`, exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - start };
    }
    throw error;
  }
  const durationMs = Date.now() - start;
  // `timeout -k` escalates to SIGKILL (137) when the command ignores SIGTERM.
  const timedOut = timeout !== undefined && (data.exit_code === TIMEOUT_EXIT_CODE || (data.exit_code === 137 && durationMs >= timeout));
  return { stdout: data.stdout, stderr: data.stderr, exitCode: timedOut ? TIMEOUT_EXIT_CODE : data.exit_code, durationMs };
}

function infoStatus(status: string): InstanceInfo['status'] {
  if (status === 'failed') return 'error';
  if (status === 'stopped' || status === 'stopping' || status === 'deleting' || status === 'deleted') return 'stopped';
  return 'running';
}

async function mustSucceed(run: FsRunCommand, sandbox: Agent37Sandbox, command: string, what: string): Promise<CommandResult> {
  const result = await run(sandbox, command);
  if (result.exitCode !== 0) throw new Error(`Failed to ${what}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  return result;
}

export const agent37 = defineProvider<Agent37Sandbox, Agent37Config>({
  name: 'agent37',
  regions: agent37Regions,
  sizes: agent37Sizes,
  methods: {
    instances: {
      lifetime: agent37Lifetime,
      create: async (config: Agent37Config, options?: CreateInstanceOptions) => {
        const auth = resolveConfig(config);
        const { data } = await request<Agent37InstanceData>(auth, 'POST', '/v1/instances', createBody(options));
        if (!data) throw new Error('Agent37 API returned no instance on create');
        return { instance: toSandbox(auth, data), instanceId: data.id };
      },

      getById: async (config: Agent37Config, instanceId: string) => {
        const auth = resolveConfig(config);
        const { data } = await request<Agent37InstanceData>(auth, 'GET', `/v1/instances/${encodeURIComponent(instanceId)}`);
        return data ? { instance: toSandbox(auth, data), instanceId: data.id } : null;
      },

      list: async (config: Agent37Config) => {
        const auth = resolveConfig(config);
        const { data } = await request<{ data: Agent37InstanceData[] }>(auth, 'GET', '/v1/instances');
        return (data?.data ?? []).map((row) => ({ instance: toSandbox(auth, row), instanceId: row.id }));
      },

      destroy: async (config: Agent37Config, instanceId: string) => {
        const auth = resolveConfig(config);
        await request(auth, 'DELETE', `/v1/instances/${encodeURIComponent(instanceId)}`);
      },

      runCommand: async (sandbox: Agent37Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        // One exec can't outlast Node's 300 s response wait (nor Agent37's 15-minute cap), so an
        // unlimited or longer foreground command runs as a shell job killed only at its timeout.
        if (!options?.background && (!options?.timeout || options.timeout > MAX_EXEC_TIMEOUT_MS)) {
          return runCommandViaShell((cmd, opts) => runOnce(sandbox, cmd, opts), command, { ...options, timeout: options?.timeout || undefined });
        }
        return runOnce(sandbox, command, options);
      },

      getInfo: async (sandbox: Agent37Sandbox): Promise<InstanceInfo> => {
        const { data } = await request<Agent37InstanceData>(sandbox, 'GET', `/v1/instances/${encodeURIComponent(sandbox.id)}`);
        const current = data ?? { ...sandbox.data, status: 'deleted' };
        return {
          id: sandbox.id,
          provider: 'agent37',
          status: infoStatus(current.status),
          createdAt: new Date(current.created * 1000),
          timeout: 0,
          metadata: {
            status: current.status,
            template: current.template,
            type: current.type,
            region: current.region,
            resources: current.resources,
            url: current.url,
          },
        };
      },

      // A signed URL that reaches the port without an API key, valid for one hour.
      // With `public: true` returns a permanent, unauthenticated public-port URL
      // instead (https://www.agent37.com/docs/agents-api/public-ports); the app
      // behind the port then carries all of the auth.
      // A port has one public URL: asking again returns the one it already has.
      getUrl: async (sandbox: Agent37Sandbox, options: { port: number; protocol?: string; public?: boolean; label?: string }): Promise<string> => {
        const { data } = options.public
          ? await publicPort(sandbox, options.port, options.label)
          : await request<{ url: string }>(
              sandbox,
              'POST',
              `/v1/instances/${encodeURIComponent(sandbox.id)}/signed-url`,
              { port: options.port },
            );
        if (!data?.url) throw new Error(`Agent37 instance ${sandbox.id} not found`);
        // The URL carries its own access token, so it is only ever handed out encrypted.
        return options.protocol === 'ws' || options.protocol === 'wss' ? data.url.replace(/^https/, 'wss') : data.url;
      },

      getInstance: (sandbox: Agent37Sandbox): Agent37Sandbox => sandbox,

      filesystem: {
        readFile: async (sandbox: Agent37Sandbox, path: string): Promise<string> => {
          const target = shellPath(path);
          const read = async (command: string) => {
            const result = await exec(sandbox, command);
            if (result.exit_code !== 0) throw new Error(`Failed to read ${path}: ${result.stderr.trim() || `exit code ${result.exit_code}`}`);
            if (result.truncated) throw new Error(`Failed to read ${path}: truncated exec output`);
            return result;
          };
          const metadataCommand = `test -f ${target} && stat -Lc '%s:%d:%i:%y:%z' -- ${target}`;
          const metadata = (await read(metadataCommand)).stdout;
          const size = Number(metadata.split(':', 1)[0]);
          if (!/^\d+:/.test(metadata) || !Number.isSafeInteger(size)) throw new Error(`Failed to read ${path}: invalid file size`);
          const decoder = new StringDecoder('utf8');
          const parts: string[] = [];
          for (let index = 0; index < Math.max(1, Math.ceil(size / READ_CHUNK_BYTES)); index++) {
            // Carry dd's exit status through base64: sh pipelines otherwise hide producer failures.
            const result = await read(`{ dd if=${target} bs=${READ_CHUNK_BYTES} skip=${index} count=1 iflag=fullblock status=none; printf '\\n%03d' "$?"; } | base64 -w0`);
            if (result.stdout.length > 4 * Math.ceil((READ_CHUNK_BYTES + 4) / 3)) throw new Error(`Failed to read ${path}: oversized read chunk`);
            const bytes = Buffer.from(result.stdout, 'base64');
            if (bytes.toString('base64') !== result.stdout || !/^\n\d{3}$/.test(bytes.subarray(-4).toString('utf8'))) {
              throw new Error(`Failed to read ${path}: invalid read chunk`);
            }
            const status = bytes.subarray(-3).toString('utf8');
            if (status !== '000') throw new Error(`Failed to read ${path}: ${result.stderr.trim() || `exit code ${Number(status)}`}`);
            const expected = Math.min(READ_CHUNK_BYTES, size - index * READ_CHUNK_BYTES);
            if (bytes.length !== expected + 4) throw new Error(`Failed to read ${path}: unexpected read length (expected ${expected}, received ${bytes.length - 4})`);
            parts.push(decoder.write(bytes.subarray(0, -4)));
          }
          if ((await read(metadataCommand)).stdout !== metadata) throw new Error(`Failed to read ${path}: file changed during read`);
          return parts.join('') + decoder.end();
        },
        writeFile: async (sandbox: Agent37Sandbox, path: string, content: string, _run: FsRunCommand): Promise<void> => {
          const run = runOnce; // fs commands are short: one exec, not the shell tier
          const bytes = Buffer.from(content, 'utf8');
          const target = shellPath(path);
          const directory = shellPath(posix.dirname(path));
          const temporary = `"\${TMPDIR:-/tmp}/.computesdk-write-${randomUUID()}"`;
          try {
            await mustSucceed(run, sandbox, `mkdir -p -- ${directory} && (umask 077; set -C; : > ${temporary})`, `write ${path}`);
            for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK_BYTES) {
              const encoded = bytes.subarray(offset, offset + WRITE_CHUNK_BYTES).toString('base64');
              await mustSucceed(run, sandbox, `printf '%s' '${encoded}' | base64 -d >> ${temporary}`, `write ${path}`);
            }
            // Custom images may omit flock; only that case falls back to ordinary redirection.
            const copy = `cat ${temporary} > ${target}`;
            await mustSucceed(run, sandbox, `if command -v flock >/dev/null 2>&1; then (flock -x 9 && ${copy}) 9>> ${target}; else ${copy}; fi`, `write ${path}`);
          } finally {
            await run(sandbox, `rm -f -- ${temporary}`).catch(() => {});
          }
        },
        mkdir: async (sandbox: Agent37Sandbox, path: string, _run: FsRunCommand): Promise<void> => {
          const run = runOnce; // fs commands are short: one exec, not the shell tier
          await mustSucceed(run, sandbox, `mkdir -p ${shellPath(path)}`, `create ${path}`);
        },
        readdir: async (sandbox: Agent37Sandbox, path: string, _run: FsRunCommand): Promise<FileEntry[]> => {
          const run = runOnce; // fs commands are short: one exec, not the shell tier
          const result = await mustSucceed(
            run,
            sandbox,
            // find lists nothing for a plain file, so reject non-directories first; the trailing slash follows a symlinked directory.
            `test -d ${shellPath(path)} || { echo "Not a directory" >&2; exit 1; }; find ${shellPath(`${path}/`)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'`,
            `list ${path}`,
          );
          return result.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [kind, size, modified, ...name] = line.split('\t');
              return {
                name: name.join('\t'),
                type: kind === 'd' ? ('directory' as const) : ('file' as const),
                size: Number(size),
                modified: new Date(Number(modified) * 1000),
              };
            });
        },
        exists: async (sandbox: Agent37Sandbox, path: string, _run: FsRunCommand): Promise<boolean> => {
          const run = runOnce; // fs commands are short: one exec, not the shell tier
          const result = await run(sandbox, `test -e ${shellPath(path)}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: Agent37Sandbox, path: string, _run: FsRunCommand): Promise<void> => {
          const run = runOnce; // fs commands are short: one exec, not the shell tier
          await mustSucceed(run, sandbox, `rm -rf ${shellPath(path)}`, `remove ${path}`);
        },
      },
    },
  },
});

export default agent37;
