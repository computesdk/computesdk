/** ComputeSDK adapter for Amber Level 0 microVM sandboxes. */

import { defineProvider, escapeShellArg } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
} from '@computesdk/provider';
import { posix } from 'node:path';

import {
  AmberClient,
  AmberSandbox,
  type AmberConfig,
  type AmberCreateOptions,
} from './client.js';

export {
  AmberClient,
  AmberSandbox,
  amberTestHooks,
  connectPinnedDoor,
  resolveAmberConfig,
  verifyDoorCertificate,
  verifyPlacementToken,
  type AmberBoxData,
  type AmberClientDependencies,
  type AmberConfig,
  type AmberCreateOptions,
  type AmberExecOptions,
  type AmberExecResult,
  type PlacementAnswer,
} from './client.js';

const UNSUPPORTED_LARGE_SIZE = 'Amber Level 0 max discrete microVM size is l (8 vCPUs / 16 GiB).';
const SHAPES = {
  mu: { vcpus: 1, memoryMiB: 2_048 },
  s: { vcpus: 2, memoryMiB: 4_096 },
  m: { vcpus: 4, memoryMiB: 8_192 },
  l: { vcpus: 8, memoryMiB: 16_384 },
} as const;

function createLabels(options?: CreateInstanceOptions): Record<string, string> | undefined {
  const direct = options?.labels;
  const source = direct && typeof direct === 'object' && !Array.isArray(direct) ? direct : options?.metadata;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const labels = Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  return Object.keys(labels).length ? labels : undefined;
}

function amberCreateOptions(config: AmberConfig, options?: CreateInstanceOptions): AmberCreateOptions {
  if (options?.snapshotId !== undefined && (options.network !== undefined || options.egress !== undefined)) {
    throw new Error('Amber forked sandboxes inherit their parent network mode, so snapshotId cannot be combined with network or egress overrides.');
  }
  const rawEgress = options?.egress;
  if (rawEgress === 'none') {
    throw new Error(
      'Amber Level 0 private networking still allows the Amber model gateway, so egress "none" cannot promise zero-network isolation.',
    );
  }
  if (Array.isArray(rawEgress)) {
    throw new Error('Amber Level 0 does not support a native hostname allowlist. Use ComputeSDK egress router options instead.');
  }
  if (typeof rawEgress === 'string' && rawEgress !== 'public' && rawEgress !== 'default') {
    throw new Error(`Amber Level 0 does not support egress mode ${JSON.stringify(rawEgress)}.`);
  }
  const rawNetwork = options?.network;
  if (rawNetwork !== undefined && rawNetwork !== 'public' && rawNetwork !== 'default') {
    throw new Error('Amber network must be "public" or "default".');
  }
  const timeoutTtl = options?.timeout === undefined ? config.ttlSeconds : Math.max(1, Math.ceil(options.timeout / 1_000));
  return {
    size: options?.snapshotId !== undefined
      ? options.size as AmberCreateOptions['size'] | undefined
      : (options?.size as AmberCreateOptions['size'] | undefined) ?? config.size ?? 'mu',
    name: options?.name,
    labels: createLabels(options),
    network: rawNetwork ?? (rawEgress === 'public' ? 'public' : config.network),
    ttlSeconds: timeoutTtl,
    readyTimeoutMs: options?.readyTimeoutMs,
    template: options?.templateId,
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Aborted');
}

async function createAmberInstance(
  config: AmberConfig,
  options?: CreateInstanceOptions,
  suppliedClient?: AmberClient,
): Promise<{ instance: AmberSandbox; instanceId: string }> {
  const signal = options?.signal;
  if (signal?.aborted) throw abortReason(signal);
  const client = suppliedClient ?? new AmberClient(config);
  const mapped = amberCreateOptions(config, options);
  let sandbox: AmberSandbox;
  try {
    sandbox = options?.snapshotId !== undefined
      ? await client.fork(options.snapshotId, mapped, options.envs)
      : await client.create(mapped, options?.envs);
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  }
  if (signal?.aborted) {
    await sandbox.destroy().catch(() => undefined);
    throw abortReason(signal);
  }
  return { instance: sandbox, instanceId: sandbox.id };
}

function statusOf(state: string | undefined): InstanceInfo['status'] {
  if (state === 'deleted' || state === 'stopped' || state === 'sleeping' || state === 'cold') return 'stopped';
  if (state === 'failed' || state === 'error' || state === 'lost') return 'error';
  return 'running';
}

function shellArg(value: string): string {
  const safeLeadingDash = value.startsWith('-') ? `./${value}` : value;
  return `"${escapeShellArg(safeLeadingDash)}"`;
}

async function mustRun(sandbox: AmberSandbox, command: string, operation: string): Promise<CommandResult> {
  const result = await sandbox.exec(command);
  if (result.exitCode !== 0) {
    throw new Error(`Amber failed to ${operation}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
  return result;
}

function parseDirectory(raw: string): FileEntry[] {
  return raw.split('\0').filter(Boolean).map((record) => {
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    const third = record.indexOf('\t', second + 1);
    if (first < 0 || second < 0 || third < 0) throw new Error('Amber returned an invalid directory listing');
    const kind = record.slice(0, first);
    const size = Number(record.slice(first + 1, second));
    const modified = Number(record.slice(second + 1, third));
    return {
      name: record.slice(third + 1),
      type: kind === 'd' ? 'directory' as const : 'file' as const,
      size: Number.isFinite(size) ? size : undefined,
      modified: Number.isFinite(modified) ? new Date(modified * 1_000) : undefined,
    };
  });
}

export const amber = defineProvider<AmberSandbox, AmberConfig>({
  name: 'amber',
  sizes: (_config, profile) => {
    const native = profile.sizeClass === 'xs' || profile.sizeClass === 'sm'
      ? 'mu'
      : profile.sizeClass === 'md'
        ? 's'
        : profile.sizeClass === 'lg'
          ? 'm'
          : profile.sizeClass === 'xl'
            ? 'l'
            : undefined;
    if (!native) return { status: 'unsupported', reason: UNSUPPORTED_LARGE_SIZE };
    return { status: 'supported', nativeOptions: { size: native }, resolved: SHAPES[native] };
  },
  methods: {
    instances: {
      create: createAmberInstance,

      getById: async (config, instanceId) => {
        const sandbox = await new AmberClient(config).get(instanceId);
        return sandbox ? { instance: sandbox, instanceId: sandbox.id } : null;
      },

      list: async (config) => {
        const sandboxes = await new AmberClient(config).list();
        return sandboxes.map((sandbox) => ({ instance: sandbox, instanceId: sandbox.id }));
      },

      destroy: async (config, instanceId) => {
        await new AmberClient(config).destroy(instanceId);
      },

      runCommand: async (sandbox, command, options?: RunCommandOptions): Promise<CommandResult> => {
        return sandbox.exec(command, {
          cwd: options?.cwd,
          env: options?.env,
          timeoutMs: options?.timeout,
          background: options?.background,
          onStdout: options?.onStdout,
          onStderr: options?.onStderr,
        });
      },

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        const data = await sandbox.refresh();
        return {
          id: sandbox.id,
          provider: 'amber',
          status: statusOf(data.state),
          createdAt: data.created_at ? new Date(data.created_at) : new Date(),
          timeout: DEFAULT_COMMAND_TIMEOUT_MS,
          metadata: {
            state: data.state,
            size: data.size,
            template: data.template,
            vcpus: data.vcpus,
            memoryMiB: data.memory_mib,
            name: data.name,
            labels: data.labels,
            expiresAt: data.expires_at,
            forkOf: data.fork_of,
          },
        };
      },

      getUrl: async (_sandbox, options): Promise<string> => {
        throw new Error(`Amber Level 0 does not expose preview URLs through this provider (port ${options.port} requested).`);
      },

      lifetime: { defaultMs: 3_600_000, maxMs: 604_800_000 },
      extendLifetime: async (sandbox, ms) => {
        await sandbox.extendLease(Math.max(1, Math.ceil(ms / 1_000)));
      },

      getInstance: (sandbox): AmberSandbox => sandbox,

      filesystem: {
        readFile: async (sandbox, path): Promise<string> => {
          return (await sandbox.copyOut(path)).toString('utf8');
        },

        writeFile: async (sandbox, path, content): Promise<void> => {
          const parent = posix.dirname(path);
          if (parent && parent !== '.') await mustRun(sandbox, `mkdir -p -- ${shellArg(parent)}`, `create parent directory for ${path}`);
          await sandbox.copyIn(path, Buffer.from(content, 'utf8'));
        },

        mkdir: async (sandbox, path): Promise<void> => {
          await mustRun(sandbox, `mkdir -p -- ${shellArg(path)}`, `create ${path}`);
        },

        readdir: async (sandbox, path): Promise<FileEntry[]> => {
          const result = await sandbox.exec(
            `cd ${shellArg(path)} 2>/dev/null || exit 9; find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'`,
          );
          if (result.exitCode === 9) throw new Error(`Amber cannot list ${path}: not a directory or not found`);
          if (result.exitCode !== 0) throw new Error(`Amber cannot list ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
          return parseDirectory(result.stdout);
        },

        exists: async (sandbox, path): Promise<boolean> => {
          const result = await sandbox.exec(`test -e ${shellArg(path)}`);
          if (result.exitCode === 0) return true;
          if (result.exitCode === 1) return false;
          throw new Error(`Amber cannot test ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
        },

        remove: async (sandbox, path): Promise<void> => {
          await mustRun(sandbox, `rm -rf -- ${shellArg(path)}`, `remove ${path}`);
        },
      },
    },
  },
});

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export const amberProviderTestHooks = {
  shellArg,
  parseDirectory,
  amberCreateOptions,
  createAmberInstance,
};

export default amber;
