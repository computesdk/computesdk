/**
 * Devsky Provider - Factory-based Implementation
 *
 * Debian 13 microVMs in Paris (https://devsky.cloud). Devsky's Agent API is a
 * small JSON surface with Bearer-key auth, so this adapter uses `fetch` and
 * has no vendor SDK dependency. https://devsky.cloud/agent-openapi.json
 */

import { defineProvider, escapeShellArg } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '@computesdk/provider';
import {
  DEVSKY_API_KEY_ENV,
  DEVSKY_BASE_URL_ENV,
  DEVSKY_COMMAND_MAX_CHARS,
  DEVSKY_COMMAND_MAX_MS,
  DEVSKY_DEFAULT_BASE_URL,
  DEVSKY_OUTPUT_CAP_BYTES,
  DEVSKY_UPLOAD_MAX_BYTES,
  devskyCommandLimit,
  devskyLifetime,
  devskySizes,
  isDevskyEgress,
  isDevskySize,
} from './metadata';
import type { DevskyConfig, DevskyEgress, DevskySize } from './metadata';

export {
  DEVSKY_API_KEY_ENV,
  DEVSKY_BASE_URL_ENV,
  DEVSKY_COMMAND_MAX_CHARS,
  DEVSKY_COMMAND_MAX_MS,
  DEVSKY_DEFAULT_BASE_URL,
  DEVSKY_EGRESS_VALUES,
  DEVSKY_OUTPUT_CAP_BYTES,
  DEVSKY_SIZE_VALUES,
  DEVSKY_SIZES,
  DEVSKY_UPLOAD_MAX_BYTES,
  devskyCommandLimit,
  devskyLifetime,
  devskyMetadata,
  devskySizes,
  isDevskyEgress,
  isDevskySize,
} from './metadata';
export type { DevskyConfig, DevskyEgress, DevskySize } from './metadata';

/** A sandbox record as the Devsky Agent API returns it. */
export interface DevskySandboxData {
  name: string;
  /** `running`, `saved` or `arrêtée` (stopped). */
  status?: string;
  size?: string;
  os?: string;
  free?: boolean;
  ip?: string | null;
  state?: string | null;
  vcpus?: number | null;
  ram_mb?: number | null;
  disk_gb?: number | null;
  next_charge_in?: number | null;
  ssh?: string;
  password?: string;
  terminal?: string | null;
  cost_usd?: number;
  [key: string]: unknown;
}

/** Native handle exposed through `sandbox.getInstance()` and passed to methods. */
export interface DevskySandbox extends DevskySandboxData {
  name: string;
  apiKey: string;
  baseUrl: string;
  /** Environment requested at create; also applied to every command. */
  envs?: Record<string, string>;
  createdAt?: Date;
  terminal?: string | null;
}

type DevskyAuth = { apiKey: string; baseUrl: string };
type FsRunCommand = (sandbox: DevskySandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

export class DevskyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'DevskyApiError';
  }
}

function resolveConfig(config: DevskyConfig): DevskyAuth & { size?: DevskySize; egress?: DevskyEgress } {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = (config.apiKey || env?.[DEVSKY_API_KEY_ENV] || '').trim();
  if (!apiKey) {
    throw new Error(
      `Missing Devsky API key. Create an Agent API key (vm:read and vm:write scopes) at https://devsky.cloud/docs ` +
        `and pass it as apiKey or set ${DEVSKY_API_KEY_ENV}.`,
    );
  }
  const baseUrl = (config.baseUrl || env?.[DEVSKY_BASE_URL_ENV] || DEVSKY_DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error('Devsky baseUrl must not be empty.');
  if (config.size !== undefined && !isDevskySize(config.size)) {
    throw new Error(`Unknown Devsky size '${String(config.size)}'; use one of ${['s', 'm', 'l', 'xl', 'small', 'medium', 'big', 'huge'].join(', ')}.`);
  }
  if (config.egress !== undefined && !isDevskyEgress(config.egress)) {
    throw new Error(`Unknown Devsky egress mode '${String(config.egress)}'; use one of open, locked, strict.`);
  }
  return { apiKey, baseUrl, size: config.size, egress: config.egress };
}

function apiErrorCode(data: unknown): string | undefined {
  return data && typeof data === 'object' && typeof (data as { code?: unknown }).code === 'string'
    ? (data as { code: string }).code
    : undefined;
}

function apiErrorMessage(data: unknown, text: string, statusText: string): string {
  if (data && typeof data === 'object') {
    const err = (data as { error?: unknown; message?: unknown }).error;
    if (typeof err === 'string' && err.trim()) return err;
    if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
      return (err as { message: string }).message;
    }
    const message = (data as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return text.trim() || statusText || 'request failed';
}

async function request<T>(
  auth: DevskyAuth,
  method: string,
  path: string,
  opts: { body?: unknown; idempotencyKey?: string; signal?: AbortSignal; allowNotFound?: boolean } = {},
): Promise<T | null> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${auth.apiKey}`,
    'User-Agent': 'computesdk-devsky',
  };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.idempotencyKey !== undefined) {
    if (opts.idempotencyKey.length > 200) throw new Error('Devsky Idempotency-Key must be at most 200 characters.');
    headers['Idempotency-Key'] = opts.idempotencyKey;
  }
  const response = await fetch(`${auth.baseUrl}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (response.status === 404 && opts.allowNotFound) return null;
  if (!response.ok) {
    const code = apiErrorCode(data);
    const message = apiErrorMessage(data, text, response.statusText);
    throw new DevskyApiError(
      response.status,
      `Devsky API error (${response.status}${code ? ` ${code}` : ''}) on ${method} ${path}: ${message}`,
      code,
    );
  }
  return (data ?? {}) as T;
}

function toSandbox(
  auth: DevskyAuth,
  data: Record<string, unknown>,
  extra: { envs?: Record<string, string>; createdAt?: Date; terminal?: string | null } = {},
): DevskySandbox {
  const name = typeof data.name === 'string' ? data.name : '';
  if (!name) throw new Error('Devsky API returned a sandbox without a name.');
  return {
    ...(data as DevskySandboxData),
    name,
    apiKey: auth.apiKey,
    baseUrl: auth.baseUrl,
    ...(extra.envs && Object.keys(extra.envs).length > 0 ? { envs: extra.envs } : {}),
    ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
    ...(extra.terminal !== undefined ? { terminal: extra.terminal } : {}),
  };
}

function sandboxFromGetResponse(
  auth: DevskyAuth,
  response: { sandbox?: unknown; terminal?: unknown } | Record<string, unknown>,
): DevskySandbox | null {
  const nested = response && typeof response === 'object' ? (response as { sandbox?: unknown }).sandbox : undefined;
  const data = nested && typeof nested === 'object' ? nested as Record<string, unknown> : response as Record<string, unknown>;
  if (!data || typeof data.name !== 'string') return null;
  const terminal = (response as { terminal?: unknown }).terminal;
  return toSandbox(auth, data, { terminal: typeof terminal === 'string' ? terminal : undefined });
}

export function infoStatus(status: string | undefined): InstanceInfo['status'] {
  if (status === 'running') return 'running';
  if (status === 'error' || status === 'failed') return 'error';
  return 'stopped';
}

/** Quotes a path for `/bin/sh`; double quotes still expand $() and backticks. */
function shellPath(path: string): string {
  return `"${escapeShellArg(path.startsWith('-') ? `./${path}` : path)}"`;
}

const TRUNCATION_NOTICE = `Devsky truncated command output at ${DEVSKY_OUTPUT_CAP_BYTES / 1024} KiB.`;

/**
 * Composes env/cwd/background/timeout options around the command Devsky's
 * `/exec` endpoint takes. The API only accepts the command string; it runs it
 * through the VM user's shell and caps it at 300 s and 256 KiB of output.
 */
export function wrapCommand(
  command: string,
  options?: RunCommandOptions,
  baseEnvs?: Record<string, string>,
): string {
  let cmd = command;
  const envs = { ...(baseEnvs ?? {}), ...(options?.env ?? {}) };
  if (Object.keys(envs).length > 0) {
    const exports = Object.entries(envs).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `export ${key}="${escapeShellArg(String(value))}"`;
    });
    cmd = `${exports.join(' && ')} && ${cmd}`;
  }
  if (options?.cwd) cmd = `cd "${escapeShellArg(options.cwd)}" && ${cmd}`;
  if (options?.background) return `nohup sh -c "${escapeShellArg(cmd)}" >/dev/null 2>&1 &`;
  if (options?.timeout !== undefined) {
    if (typeof options.timeout !== 'number' || !Number.isFinite(options.timeout) || options.timeout <= 0) {
      throw new Error('timeout must be a positive number of milliseconds.');
    }
    // Devsky stops commands at 300 s itself; enforce a shorter caller timeout
    // in the VM with coreutils timeout, which exits 124 on expiry.
    if (options.timeout <= DEVSKY_COMMAND_MAX_MS) {
      cmd = `timeout ${Math.max(1, Math.ceil(options.timeout / 1000))}s sh -c "${escapeShellArg(cmd)}"`;
    }
  }
  return cmd;
}

function commandError(result: CommandResult): string {
  return result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
}

async function mustSucceed(
  run: FsRunCommand,
  sandbox: DevskySandbox,
  command: string,
  what: string,
): Promise<CommandResult> {
  const result = await run(sandbox, command);
  if (result.exitCode !== 0) throw new Error(`Failed to ${what}: ${commandError(result)}`);
  return result;
}

async function uploadFile(sandbox: DevskySandbox, path: string, content: string): Promise<void> {
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > DEVSKY_UPLOAD_MAX_BYTES) {
    throw new Error(
      `Devsky upload accepts at most ${DEVSKY_UPLOAD_MAX_BYTES} bytes (16 MiB) per file; ${path} is ${bytes} bytes.`,
    );
  }
  await request(sandbox, 'POST', `/sandboxes/${encodeURIComponent(sandbox.name)}/files`, {
    body: { path, content },
  });
}

export const devsky = defineProvider<DevskySandbox, DevskyConfig>({
  name: 'devsky',
  sizes: devskySizes,
  methods: {
    instances: {
      lifetime: devskyLifetime,
      commandLimit: devskyCommandLimit,

      create: async (config: DevskyConfig, options: CreateInstanceOptions = {}) => {
        const auth = resolveConfig(config);
        if (options.snapshotId !== undefined || options.templateId !== undefined || options.image !== undefined) {
          throw new Error(
            'Devsky always boots its Debian 13 image and does not expose snapshots, templates or image selection through the Agent API.',
          );
        }
        const body: Record<string, unknown> = {};
        const size = (options as { size?: unknown }).size ?? auth.size;
        if (size !== undefined) {
          if (!isDevskySize(size)) {
            throw new Error(`Unknown Devsky size '${String(size)}'; use one of s, m, l, xl, small, medium, big, huge.`);
          }
          body.size = size;
        }
        const optionEgress = (options as { egress?: unknown }).egress;
        const egress = typeof optionEgress === 'string' ? optionEgress : auth.egress;
        if (egress !== undefined) {
          if (!isDevskyEgress(egress)) {
            throw new Error(`Unknown Devsky egress mode '${String(egress)}'; use one of open, locked, strict.`);
          }
          body.egress = egress;
        }
        const envs = (options as { envs?: Record<string, string> }).envs;
        if (envs && Object.keys(envs).length > 0) body.env = envs;
        const setupScript = (options as { setupScript?: unknown }).setupScript;
        if (typeof setupScript === 'string' && setupScript.length > 0) body.setup_script = setupScript;
        const idempotencyKey = (options as { idempotencyKey?: unknown }).idempotencyKey;
        const payload = await request<Record<string, unknown>>(auth, 'POST', '/sandboxes', {
          body,
          signal: options.signal,
          ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
        });
        const nested = payload && typeof payload === 'object' ? payload.sandbox : undefined;
        const data = nested && typeof nested === 'object' ? nested as Record<string, unknown> : payload;
        if (!data || typeof data.name !== 'string') throw new Error('Devsky API returned no sandbox name on create.');
        const terminal = payload && typeof payload === 'object' && typeof payload.terminal === 'string'
          ? payload.terminal
          : undefined;
        return {
          instance: toSandbox(auth, data, { envs, createdAt: new Date(), terminal }),
          instanceId: data.name,
        };
      },

      getById: async (config: DevskyConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        const response = await request<Record<string, unknown>>(auth, 'GET', `/sandboxes/${encodeURIComponent(instanceId)}`, {
          allowNotFound: true,
        });
        if (!response) return null;
        const sandbox = sandboxFromGetResponse(auth, response);
        return sandbox ? { instance: sandbox, instanceId: sandbox.name } : null;
      },

      list: async (config: DevskyConfig) => {
        const auth = resolveConfig(config);
        const response = await request<{ sandboxes?: unknown }>(auth, 'GET', '/sandboxes');
        const rows = Array.isArray(response?.sandboxes) ? response.sandboxes : [];
        return rows
          .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && typeof (row as { name?: unknown }).name === 'string')
          .map((row) => ({ instance: toSandbox(auth, row), instanceId: row.name as string }));
      },

      // The stop route releases the VM's slot; a sandbox that is already gone is fine.
      destroy: async (config: DevskyConfig, instanceId: string) => {
        const auth = resolveConfig(config);
        await request(auth, 'POST', `/sandboxes/${encodeURIComponent(instanceId)}/stop`, {
          body: { keep: false },
          allowNotFound: true,
        });
      },

      runCommand: async (sandbox: DevskySandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const start = Date.now();
        const wrapped = wrapCommand(command, options, sandbox.envs);
        if (wrapped.length > DEVSKY_COMMAND_MAX_CHARS) {
          throw new Error(
            `Devsky Agent API accepts commands up to ${DEVSKY_COMMAND_MAX_CHARS} characters (got ${wrapped.length}); ` +
              'write a script with filesystem.writeFile and run it instead.',
          );
        }
        const result = await request<{ output?: unknown; exit_code?: unknown; truncated?: unknown }>(
          sandbox,
          'POST',
          `/sandboxes/${encodeURIComponent(sandbox.name)}/exec`,
          { body: { command: wrapped } },
        );
        if (!result) throw new Error(`Devsky sandbox ${sandbox.name} not found.`);
        const stdout = typeof result.output === 'string' ? result.output : '';
        const truncated = result.truncated === true;
        const exitCode = typeof result.exit_code === 'number' ? result.exit_code : 1;
        return {
          stdout,
          stderr: truncated ? TRUNCATION_NOTICE : '',
          exitCode,
          durationMs: Date.now() - start,
        };
      },

      getInfo: async (sandbox: DevskySandbox): Promise<InstanceInfo> => {
        const response = await request<Record<string, unknown>>(
          sandbox,
          'GET',
          `/sandboxes/${encodeURIComponent(sandbox.name)}`,
          { allowNotFound: true },
        );
        const nested = response && typeof response === 'object' ? response.sandbox : undefined;
        const data = response
          ? (nested && typeof nested === 'object' ? nested as Record<string, unknown> : response)
          : undefined;
        const metadata: Record<string, unknown> = {};
        if (typeof data?.size === 'string') metadata.size = data.size;
        if (typeof data?.os === 'string') metadata.os = data.os;
        if (typeof data?.free === 'boolean') metadata.free = data.free;
        if (typeof data?.ip === 'string') metadata.ip = data.ip;
        if (typeof data?.state === 'string') metadata.state = data.state;
        if (typeof data?.vcpus === 'number') metadata.vcpus = data.vcpus;
        if (typeof data?.ram_mb === 'number') metadata.ramMb = data.ram_mb;
        if (typeof data?.disk_gb === 'number') metadata.diskGb = data.disk_gb;
        if (typeof data?.next_charge_in === 'number') metadata.nextChargeInSeconds = data.next_charge_in;
        if (typeof data?.ssh === 'string') metadata.ssh = data.ssh;
        if (response && typeof response.terminal === 'string') metadata.terminal = response.terminal;
        return {
          id: sandbox.name,
          provider: 'devsky',
          status: data ? infoStatus(typeof data.status === 'string' ? data.status : undefined) : 'stopped',
          createdAt: sandbox.createdAt ?? new Date(),
          timeout: 0,
          metadata,
        };
      },

      // Devsky has no preview-URL endpoint; only SSH and a web terminal link are exposed.
      getUrl: async (_sandbox: DevskySandbox, _options: { port: number; protocol?: string }): Promise<string> => {
        throw new Error(
          'Devsky does not expose port preview URLs through its Agent API; connect over SSH or the terminal link in getInfo().metadata.',
        );
      },

      getInstance: (sandbox: DevskySandbox): DevskySandbox => sandbox,

      filesystem: {
        readFile: async (sandbox: DevskySandbox, path: string, run: FsRunCommand): Promise<string> => {
          const result = await run(sandbox, `cat ${shellPath(path)}`);
          if (result.exitCode !== 0) throw new Error(`Failed to read ${path}: ${commandError(result)}`);
          if (result.stderr === TRUNCATION_NOTICE) {
            throw new Error(
              `Failed to read ${path}: file exceeds Devsky's ${DEVSKY_OUTPUT_CAP_BYTES / 1024} KiB command output cap; read it in chunks or over SSH.`,
            );
          }
          return result.stdout;
        },
        writeFile: async (sandbox: DevskySandbox, path: string, content: string): Promise<void> => {
          await uploadFile(sandbox, path, content);
        },
        mkdir: async (sandbox: DevskySandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `mkdir -p ${shellPath(path)}`, `create ${path}`);
        },
        readdir: async (sandbox: DevskySandbox, path: string, run: FsRunCommand): Promise<FileEntry[]> => {
          const result = await mustSucceed(
            run,
            sandbox,
            `find ${shellPath(path)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n'`,
            `list ${path}`,
          );
          const entries: FileEntry[] = [];
          for (const line of result.stdout.split('\n')) {
            if (!line) continue;
            const [kind, size, modified, ...name] = line.split('\t');
            if (!kind || size === undefined || modified === undefined || name.length === 0) continue;
            entries.push({
              name: name.join('\t'),
              type: kind === 'd' ? 'directory' : 'file',
              size: Number(size),
              modified: new Date(Number(modified) * 1000),
            });
          }
          return entries;
        },
        exists: async (sandbox: DevskySandbox, path: string, run: FsRunCommand): Promise<boolean> => {
          const result = await run(sandbox, `test -e ${shellPath(path)}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: DevskySandbox, path: string, run: FsRunCommand): Promise<void> => {
          await mustSucceed(run, sandbox, `rm -rf ${shellPath(path)}`, `remove ${path}`);
        },
      },
    },
  },
});

export default devsky;
