/**
 * InstaBox Provider - Factory-based Implementation
 *
 * Firecracker Linux machines on InstaBox (https://instabox.sh), driven through InstaBox's own TypeScript SDK,
 * @insforge/instabox-sdk. The SDK sends the Idempotency-Key and X-Confirm-Delete headers the API asks for, waits for
 * create, pause, resume and delete operations to finish, and retries transient errors.
 */

import type { ProcessRuntimeOptions } from '@computesdk/provider';
import { CommandExitError, InstaboxError, Sandbox } from '@insforge/instabox-sdk';
import type { ConnectionOptions, Snapshot as InstaboxSnapshot, SandboxOpts } from '@insforge/instabox-sdk';
import { defineProvider, escapeShellArg, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';

import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import type { Snapshot } from 'computesdk';

export interface InstaboxConfig {
  /** InstaBox API key (`ibk_...`) - if not provided, will fallback to INSTABOX_API_KEY environment variable */
  apiKey?: string;
  /** API base URL - if not provided, will fallback to INSTABOX_API_URL, then https://api.instabox.sh */
  apiUrl?: string;
  /** Your InstaBox plan, so the declared maximum lifetime is that plan's (only Free has one). */
  lifetimePlan?: 'free';
}

export type InstaboxSandbox = Sandbox;

/** Free's shortest max-run pause; paid plans are unlimited, with no number to list (see `lifetime` below). */
const instaboxLifetime = { maxMs: 7_200_000, maxMsByPlan: { free: 7_200_000 } } as const;

// InstaBox sizes (vCPU / MiB) by plan: Free 4/8 only; Pro 2/4, 4/8, 8/16; Builder up to 16/32; Team up to 32/64.
// There is no 1 vCPU size. A size the plan doesn't offer is refused at create (`spec_not_allowed`).
// https://instabox.sh/docs/limits
export const INSTABOX_SIZES: Readonly<Record<string, { vcpus: number; memMiB: number }>> = Object.freeze({
  md: { vcpus: 2, memMiB: 4096 },
  lg: { vcpus: 4, memMiB: 8192 },
  xl: { vcpus: 8, memMiB: 16384 },
  '2xl': { vcpus: 16, memMiB: 32768 },
  '3xl': { vcpus: 32, memMiB: 65536 },
});

// A command runs at most 10 minutes; longer ones go in the background.
const EXEC_MAX_TIMEOUT_MS = 600_000;
const SNAPSHOT_READY_TIMEOUT_MS = 600_000;

function connection(config: InstaboxConfig): ConnectionOptions {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.INSTABOX_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing InstaBox API key. Provide 'apiKey' in config or set INSTABOX_API_KEY environment variable. ` +
        `Create one at https://dashboard.instabox.sh/api-keys`,
    );
  }
  const apiUrl = config.apiUrl || env?.INSTABOX_API_URL || undefined;
  return { apiKey, ...(apiUrl ? { apiUrl } : {}) };
}

const isNotFound = (error: unknown) => error instanceof InstaboxError && error.code === 'not_found';

/** Maps ComputeSDK's create options onto `Sandbox.create`'s. */
export function createOptions(options: CreateInstanceOptions = {}): SandboxOpts {
  const opts: SandboxOpts = {};
  if (options.name) opts.name = options.name;
  if (options.metadata) opts.metadata = Object.fromEntries(Object.entries(options.metadata).map(([k, v]) => [k, String(v)]));
  if (options.envs) opts.envs = options.envs;
  if (typeof options.vcpus === 'number') opts.vcpus = options.vcpus;
  if (typeof options.memMiB === 'number') opts.memMiB = options.memMiB;
  if (options.keepAwake === true) opts.autoSuspendMs = 0;
  return opts;
}

// InstaBox states: creating, starting, running, stopping, stopped, suspending, suspended, resuming, deleting,
// deleted and error. A suspended (paused) machine wakes on the next command, but is not running until then.
export function infoStatus(state: string): InstanceInfo['status'] {
  if (state === 'running') return 'running';
  if (state === 'error') return 'error';
  return 'stopped';
}

function toSnapshot(data: InstaboxSnapshot): Snapshot {
  return {
    id: data.id,
    provider: 'instabox',
    createdAt: new Date(data.createdAt),
    metadata: {
      name: data.name,
      sourceMachineId: data.sourceMachineId,
      status: data.status ?? 'ready',
      template: data.template.id,
      rootSizeBytes: data.rootSizeBytes,
      ...(data.dataSizeBytes !== undefined && { dataSizeBytes: data.dataSizeBytes }),
    },
  };
}

function toResult(result: { stdout: string; stderr: string; exitCode: number }, start: number): CommandResult {
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, durationMs: Date.now() - start };
}

function commandTimeout(options?: RunCommandOptions): number | undefined {
  return options?.timeout ? Math.min(EXEC_MAX_TIMEOUT_MS, options.timeout) : undefined;
}

async function runCommand(sandbox: Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const start = Date.now();
  const base = { cwd: options?.cwd, envs: options?.env, timeoutMs: commandTimeout(options) };
  if (options?.background) {
    // A detached job in its own session, not limited to 10 minutes; its output stays in the machine.
    await sandbox.commands.run(command, { cwd: base.cwd, envs: base.envs, background: true });
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
  }
  return toResult(await sandbox.commands.exec(command, base), start);
}

// Exec streams output as server-sent events while the command runs.
async function streamCommand(sandbox: Sandbox, command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.background) return runCommand(sandbox, command, options);
  const start = Date.now();
  try {
    const result = await sandbox.commands.run(command, {
      cwd: options.cwd,
      envs: options.env,
      timeoutMs: commandTimeout(options),
      onStdout: options.onStdout,
      onStderr: options.onStderr,
    });
    return toResult(result, start);
  } catch (error) {
    if (error instanceof CommandExitError) return toResult(error, start);
    throw error;
  }
}

async function connect(config: InstaboxConfig, instanceId: string): Promise<Sandbox> {
  return Sandbox.connect(instanceId, { ...connection(config), resume: false });
}

export const instabox = (config: InstaboxConfig & ProcessRuntimeOptions = {}) => defineProvider<InstaboxSandbox, InstaboxConfig>({
  name: 'instabox',
  sizes: (_config, profile, options) => {
    if (options?.vcpus !== undefined || options?.memMiB !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native InstaBox vcpus/memMiB fields');
    }
    const shape = INSTABOX_SIZES[profile.sizeClass];
    if (!shape) {
      return { status: 'unsupported', reason: `InstaBox has no ${profile.sizeClass} size; it offers 2/4, 4/8, 8/16, 16/32 and 32/64 (vCPU / GiB), by plan.` };
    }
    return { status: 'supported', nativeOptions: { ...shape }, resolved: { vcpus: shape.vcpus, memoryMiB: shape.memMiB } };
  },
  methods: {
    instances: {
      // No lifetime timeout since SDK 0.6.0: a machine is deleted only by kill(). But the max-run
      // limit pauses a busy run: "Free runs pause after 120 to 480 minutes", while "Paid plans ...:
      // unlimited by default" (https://instabox.sh/docs/limits). Free's shortest is the maximum;
      // paid has no number to list.
      lifetime: lifetimeForPlan('instabox', instaboxLifetime, config.lifetimePlan),
      // "A command runs at most 10 minutes (`--timeout`, 60 seconds by default)"
      // (https://instabox.sh/docs/limits). But runCommand answers in one non-streaming request
      // (`commands.exec` in @insforge/instabox-sdk 0.11, global fetch), and Node's fetch waits at
      // most 300 s for the response headers, so 300 s is the most a command's result survives.
      commandLimit: { maxMs: 300_000, defaultMs: 60_000 },
      // `templateId` is a template (default `agent-browser`); `snapshotId` is a snapshot ID (`sn_...`) or name.
      create: async (config: InstaboxConfig, options?: CreateInstanceOptions) => {
        const conn = connection(config);
        const from = options?.snapshotId ?? options?.templateId;
        const opts = { ...conn, ...createOptions(options) };
        const sandbox = from ? await Sandbox.create(from, opts) : await Sandbox.create(opts);
        return { instance: sandbox, instanceId: sandbox.sandboxId };
      },

      // Attaches without waking a paused or stopped machine.
      getById: async (config: InstaboxConfig, instanceId: string) => {
        try {
          const sandbox = await connect(config, instanceId);
          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config: InstaboxConfig) => {
        const rows = await Sandbox.list(connection(config));
        const live = rows.filter((row) => row.state !== 'deleting' && row.state !== 'deleted');
        // A machine deleted between the list and the connect is skipped; any other error is thrown.
        const sandboxes = await Promise.all(
          live.map((row) =>
            connect(config, row.sandboxId).catch((error) => {
              if (isNotFound(error)) return null;
              throw error;
            }),
          ),
        );
        return sandboxes.filter((s): s is Sandbox => s !== null).map((s) => ({ instance: s, instanceId: s.sandboxId }));
      },

      destroy: async (config: InstaboxConfig, instanceId: string) => {
        await Sandbox.kill(instanceId, connection(config));
      },

      runCommand,
      streamCommand,

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        const info = await sandbox.getInfo();
        return {
          id: info.sandboxId,
          provider: 'instabox',
          status: infoStatus(info.state),
          createdAt: info.startedAt,
          timeout: 0,
          metadata: {
            ...info.metadata,
            name: info.name,
            state: info.state,
            templateId: info.templateId,
            ...(info.snapshotId && { snapshotId: info.snapshotId }),
            vcpus: info.machine.spec.vcpus,
            memMiB: info.machine.spec.memMiB,
            diskGiB: info.machine.spec.persistentDiskGiB,
          },
        };
      },

      replacesUrlTokens: true,

      // Publishes the port at `https://<port>-<id>.<domain>`. `public: true` makes it public; `public: false` makes it
      // private, with the port's token in the URL. Without `public`, a new port is public and an existing one keeps
      // its access, as InstaBox does. InstaBox returns a private port's token only when it is created or rotated, so a
      // port that is already private needs `newToken: true` to get a URL again.
      getUrl: async (
        sandbox: Sandbox,
        options: { port: number; protocol?: string; public?: boolean; newToken?: boolean },
      ): Promise<string> => {
        if (options.newToken && options.public) throw new Error('A public InstaBox port has no token to replace');
        const access = options.public === true ? 'public' : options.public === false || options.newToken ? 'private' : undefined;
        const port = await sandbox.ports.publish(options.port, {
          ...(access && { access }),
          ...(options.newToken && { rotateToken: true }),
        });
        let url = port.url;
        if (port.access === 'private') {
          if (!port.tokenUrl) {
            throw new Error(
              `InstaBox port ${options.port} of ${sandbox.sandboxId} is already private and its token is only returned once; ` +
                `pass newToken: true to get a new URL (the old one stops working)`,
            );
          }
          url = port.tokenUrl;
        }
        const ws = options.protocol === 'ws' || options.protocol === 'wss';
        return ws ? url.replace(/^https/, 'wss') : url;
      },

      // Pause suspends the machine with its memory; resume (or any command) brings it back where it was.
      pause: async (sandbox: Sandbox): Promise<void> => {
        await sandbox.pause();
      },
      resume: async (sandbox: Sandbox): Promise<void> => {
        await sandbox.resume();
      },
      pauseCapabilities: { memory: true },

      getInstance: (sandbox: Sandbox): Sandbox => sandbox,

      // Relative paths start at HOME (/data/home).
      filesystem: {
        readFile: async (sandbox: Sandbox, path: string): Promise<string> => sandbox.files.read(path),
        writeFile: async (sandbox: Sandbox, path: string, content: string): Promise<void> => {
          await sandbox.files.write(path, content);
        },
        mkdir: async (sandbox: Sandbox, path: string): Promise<void> => {
          const result = await sandbox.commands.exec(`mkdir -p -- "${escapeShellArg(path)}"`);
          if (result.exitCode !== 0) throw new Error(`Failed to create ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
        },
        readdir: async (sandbox: Sandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(path);
          return entries.map((entry) => ({ name: entry.name, type: entry.type === 'dir' ? ('directory' as const) : ('file' as const) }));
        },
        exists: async (sandbox: Sandbox, path: string): Promise<boolean> => sandbox.files.exists(path),
        remove: async (sandbox: Sandbox, path: string): Promise<void> => {
          await sandbox.files.remove(path);
        },
      },
    },

    snapshot: {
      // A snapshot keeps the machine's system disk and /data, not its memory or running programs. A running machine
      // is saved live and keeps running; the snapshot is `pending` until saved, so wait with waitUntilReady().
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' },
      create: async (config: InstaboxConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<Snapshot> => {
        const sandbox = await connect(config, instanceId);
        const name = options?.name ?? `snapshot-${Date.now()}`;
        return toSnapshot(await sandbox.createSnapshot({ name }));
      },
      list: async (config: InstaboxConfig, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const source = options?.instanceId ?? options?.sandboxId;
        const rows = (await Sandbox.listSnapshots(connection(config))).filter((s) => !source || s.sourceMachineId === source);
        return rows.slice(0, options?.limit ?? rows.length).map(toSnapshot);
      },
      delete: async (config: InstaboxConfig, snapshotId: string): Promise<void> => {
        await Sandbox.deleteSnapshot(snapshotId, connection(config));
      },
      waitUntilReady: async (config: InstaboxConfig, snapshotId: string, options?: { timeoutMs?: number }): Promise<void> => {
        const deadline = Date.now() + (options?.timeoutMs ?? SNAPSHOT_READY_TIMEOUT_MS);
        for (let delay = 500; ; delay = Math.min(delay * 1.5, 5000)) {
          const snapshot = await Sandbox.getSnapshot(snapshotId, connection(config));
          const status = snapshot.status ?? 'ready';
          if (status === 'ready') return;
          if (status !== 'pending') throw new Error(`InstaBox snapshot ${snapshotId} is ${status}, not ready`);
          if (Date.now() + delay > deadline) throw new Error(`InstaBox snapshot ${snapshotId} is not ready yet`);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      },
    },

    // InstaBox's templates (agent-browser, universal, ci, ...) are its own; accounts can't build or delete them.
    // To make your own starting point, set up a machine and save it with snapshot.create().
    template: {
      create: async () => {
        throw new Error('InstaBox has no template builds; set up a machine and save it with snapshot.create() instead.');
      },
      list: async (config: InstaboxConfig, options?: ListTemplatesOptions) => {
        const rows = (await Sandbox.listTemplates(connection(config))).filter((t) => t.latest !== false && !t.hidden);
        return rows.slice(0, options?.limit ?? rows.length);
      },
      delete: async () => {
        throw new Error("InstaBox templates are InstaBox's own and can't be deleted; delete a snapshot with snapshot.delete().");
      },
    },
  },
})(config);

export default instabox;
