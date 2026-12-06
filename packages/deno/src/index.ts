/**
 * Deno Deploy Provider - Factory-based Implementation
 *
 * Linux microVM sandboxes on Deno Deploy (https://docs.deno.com/deploy/sandbox/),
 * driven through Deno's own SDK, @deno/sandbox. The SDK opens a WebSocket per
 * sandbox: commands run through `bash -lc`, files through the sandbox file API,
 * and a port is published with `exposeHttp`.
 */

import { Client, Sandbox } from '@deno/sandbox';
import type { ConnectOptions, SandboxOptions } from '@deno/sandbox';
import { defineProvider, isUnifiedVolumeMounts, resolveVolumeRef } from '@computesdk/provider';

import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '@computesdk/provider';

/** Regions Deno Deploy offers today (`AVAILABLE_REGIONS` in @deno/sandbox). */
export type DenoRegion = 'ord' | 'ams';

export interface DenoConfig {
  /**
   * Deno Deploy access token - falls back to DENO_DEPLOY_TOKEN.
   * An organization token (`ddo_...`) works alone; a personal token (`ddp_...`)
   * also needs `org` (or DENO_DEPLOY_ORG).
   */
  token?: string;
  /** Deno Deploy organization slug - falls back to DENO_DEPLOY_ORG. */
  org?: string;
  /** Region to create sandboxes in. Deno Deploy defaults to `ord` (Chicago). */
  region?: DenoRegion;
  /** Execution timeout in milliseconds, when a call does not set its own. */
  timeout?: number;
}

export type DenoSandbox = Sandbox;

/** Options the SDK accepts, plus the ComputeSDK fields it does not use. */
type DenoCreateOptions = SandboxOptions;

function connection(config: DenoConfig): ConnectOptions {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const token = config.token || env?.DENO_DEPLOY_TOKEN || '';
  if (!token) {
    throw new Error(
      'Missing Deno Deploy access token. Provide `token` in config or set DENO_DEPLOY_TOKEN. ' +
        'Create one at https://dash.deno.com/account#access-tokens',
    );
  }
  const org = config.org || env?.DENO_DEPLOY_ORG || undefined;
  return { token, ...(org ? { org } : {}) };
}

/** Deno Deploy rejects a personal token with no organization before any work starts. */
function explainAuthError(error: unknown): Error | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (/token/i.test(message) && /org/i.test(message)) {
    return new Error(
      `Deno Deploy needs an organization for a personal token. Set \`org\` (or DENO_DEPLOY_ORG), ` +
        `or use an organization token that starts with 'ddo_'. Original error: ${message}`,
    );
  }
  if (/invalid token|missing token|unauthor/i.test(message)) {
    return new Error('Deno Deploy authentication failed. Check DENO_DEPLOY_TOKEN and DENO_DEPLOY_ORG.');
  }
  return undefined;
}

/** Maps ComputeSDK's create options onto `Sandbox.create`'s. */
export function createOptions(config: DenoConfig, options: CreateInstanceOptions = {}): DenoCreateOptions {
  const {
    timeout: _timeout,
    envs,
    name,
    metadata,
    templateId,
    snapshotId,
    sandboxId: _sandboxId,
    namespace: _namespace,
    directory: _directory,
    volumes,
    ...providerOptions
  } = options;

  const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
  const denoVolumes: Record<string, string> = {};
  if (unifiedVolumes) {
    for (const mount of unifiedVolumes) {
      const ref = resolveVolumeRef(mount.volume);
      const name = ref.name ?? ref.id;
      if (!name) throw new Error(`Deno volumes need a volume name or id (mount ${mount.mountPath})`);
      denoVolumes[mount.mountPath] = name;
    }
  }

  const labels: Record<string, string> = {
    ...((providerOptions as { labels?: Record<string, string> }).labels ?? {}),
    ...(metadata ? Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, String(value)])) : {}),
  };
  if (name) labels.name = name;

  return {
    ...(providerOptions as Partial<DenoCreateOptions>),
    ...(config.region ? { region: config.region } : {}),
    ...(envs && Object.keys(envs).length > 0 ? { env: envs } : {}),
    ...(snapshotId || templateId ? { root: snapshotId ?? templateId } : {}),
    ...(Object.keys(denoVolumes).length > 0 ? { volumes: denoVolumes } : {}),
    ...(Object.keys(labels).length > 0 ? { labels } : {}),
  };
}

async function run(sandbox: Sandbox, command: string, options?: RunCommandOptions) {
  const start = Date.now();
  const child = await sandbox.spawn('bash', {
    args: ['-lc', command],
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    ...(options?.env ? { env: options.env } : {}),
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
    ...(options?.timeout ? { signal: AbortSignal.timeout(options.timeout) } : {}),
  });
  return { child, start };
}

async function drain(stream: ReadableStream<Uint8Array> | null, onData?: (chunk: string) => void): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      const chunk = decoder.decode(value, { stream: true });
      text += chunk;
      if (chunk) onData?.(chunk);
    }
  }
  const rest = decoder.decode();
  if (rest) {
    text += rest;
    onData?.(rest);
  }
  return text;
}

async function runCommand(sandbox: Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  // A background command keeps running after the call returns; its output stays in the sandbox.
  if (options?.background) {
    const { start } = await run(sandbox, command, options);
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
  }
  const { child, start } = await run(sandbox, command, options);
  const output = await child.output();
  return {
    stdout: output.stdoutText ?? '',
    stderr: output.stderrText ?? '',
    exitCode: output.status.code,
    durationMs: Date.now() - start,
  };
}

/** Streams through the process's own pipes, so callbacks fire while the command runs. */
async function streamCommand(sandbox: Sandbox, command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.background) return runCommand(sandbox, command, options);
  const { child, start } = await run(sandbox, command, options);
  const [stdout, stderr] = await Promise.all([
    drain(child.stdout, options.onStdout),
    drain(child.stderr, options.onStderr),
  ]);
  const status = await child.status;
  return { stdout, stderr, exitCode: status.code, durationMs: Date.now() - start };
}

/** Info known at create, so getInfo does not need the list endpoint for our own sandboxes. */
const created = new WeakMap<Sandbox, { createdAt: Date; region?: string }>();

/** The list endpoint returns metadata only; connect so every listed entry is usable. */
async function metadataOf(config: DenoConfig, sandboxId: string) {
  try {
    const rows = await new Client(connection(config)).sandboxes.list();
    return rows.find((row) => row.id === sandboxId);
  } catch {
    return undefined;
  }
}

export const deno = defineProvider<DenoSandbox, DenoConfig>({
  name: 'deno',
  methods: {
    instances: {
      create: async (config: DenoConfig, options?: CreateInstanceOptions) => {
        try {
          const sandbox = await Sandbox.create({
            ...connection(config),
            ...createOptions(config, options ?? {}),
          });
          created.set(sandbox, {
            createdAt: new Date(),
            ...(config.region ? { region: config.region } : {}),
          });
          return { instance: sandbox, instanceId: sandbox.id };
        } catch (error) {
          throw explainAuthError(error) ?? new Error(`Failed to create Deno sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getById: async (config: DenoConfig, instanceId: string) => {
        try {
          const sandbox = await Sandbox.connect(instanceId, connection(config));
          return { instance: sandbox, instanceId: sandbox.id };
        } catch {
          return null;
        }
      },

      list: async (config: DenoConfig) => {
        const rows = await new Client(connection(config)).sandboxes.list();
        const sandboxes = await Promise.all(
          rows.map((row) => Sandbox.connect(row.id, connection(config)).catch(() => null)),
        );
        return sandboxes
          .filter((sandbox): sandbox is Sandbox => sandbox !== null)
          .map((sandbox) => ({ instance: sandbox, instanceId: sandbox.id }));
      },

      // `kill` terminates the sandbox itself; `close` would only drop this client.
      destroy: async (config: DenoConfig, instanceId: string) => {
        try {
          const sandbox = await Sandbox.connect(instanceId, connection(config));
          await sandbox.kill();
        } catch (error) {
          // A sandbox that is already gone is already destroyed.
          if (/not found|closed|connect/i.test(error instanceof Error ? error.message : String(error))) return;
          throw error;
        }
      },

      runCommand,
      streamCommand,

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        // The handle exposes only its id; status and creation come from create or the list endpoint.
        const local = created.get(sandbox);
        const metadata = local ? undefined : await metadataOf({}, sandbox.id);
        const region = local?.region ?? metadata?.region;
        return {
          id: sandbox.id,
          provider: 'deno',
          status: metadata?.status === 'stopped' ? 'stopped' : 'running',
          createdAt: local?.createdAt ?? metadata?.createdAt ?? new Date(),
          timeout: 0,
          metadata: {
            ...(region ? { region } : {}),
            ...(metadata?.labels ? { labels: metadata.labels } : {}),
          },
        };
      },

      // `exposeHttp` publishes the port on a public HTTPS URL; nothing is authenticated.
      getUrl: async (sandbox: Sandbox, options: { port: number; protocol?: string }): Promise<string> => {
        const url = await sandbox.exposeHttp({ port: options.port });
        return options.protocol === 'ws' || options.protocol === 'wss'
          ? url.replace(/^https/, 'wss')
          : url;
      },

      getInstance: (sandbox: Sandbox): Sandbox => sandbox,

      filesystem: {
        readFile: async (sandbox: Sandbox, path: string): Promise<string> => sandbox.fs.readTextFile(path),
        writeFile: async (sandbox: Sandbox, path: string, content: string): Promise<void> => {
          await sandbox.fs.writeTextFile(path, content);
        },
        mkdir: async (sandbox: Sandbox, path: string): Promise<void> => {
          await sandbox.fs.mkdir(path, { recursive: true });
        },
        readdir: async (sandbox: Sandbox, path: string): Promise<FileEntry[]> => {
          const entries: FileEntry[] = [];
          for await (const entry of sandbox.fs.readDir(path)) {
            // Deno's directory entries carry the name and type only; stat each one for size and mtime.
            entries.push({ name: entry.name, type: entry.isDirectory ? 'directory' : 'file' });
          }
          return entries;
        },
        exists: async (sandbox: Sandbox, path: string): Promise<boolean> => {
          try {
            await sandbox.fs.stat(path);
            return true;
          } catch {
            return false;
          }
        },
        remove: async (sandbox: Sandbox, path: string): Promise<void> => {
          await sandbox.fs.remove(path, { recursive: true });
        },
      },
    },
  },
});

export default deno;
