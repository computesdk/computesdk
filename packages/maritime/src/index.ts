/**
 * Maritime Provider - Factory-based Implementation
 *
 * Wraps `maritime-sdk` (the Sandboxes API) to expose the ComputeSDK provider interface.
 */

import { randomUUID } from 'node:crypto';
import { constants as osConstants } from 'node:os';
import { Maritime, MaritimeAuthError, MaritimeNotFoundError, MaritimeSandboxError } from 'maritime-sdk';
import type {
  CreateSandboxParams,
  CreateTemplateParams,
  Sandbox as MaritimeSandbox,
  SandboxData,
  SandboxTemplate,
  SavedSnapshot,
} from 'maritime-sdk';
import { defineProvider, escapeShellArg, lifetimeSeconds, runCommandViaShell, TIMEOUT_EXIT_CODE } from '@computesdk/provider';

import type {
  CommandResult,
  CreateInstanceOptions,
  CreateTemplateOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  RunCommandOptions,
} from '@computesdk/provider';

export interface MaritimeConfig {
  /** Maritime API key (`mk_...`). Falls back to the `MARITIME_API_KEY` env var. */
  apiKey?: string;
  /** API base URL. Falls back to `MARITIME_API_URL`, then `https://api.maritime.sh` (both resolved by `maritime-sdk`). */
  baseUrl?: string;
  /**
   * Default sandbox time limit in milliseconds when a create passes no `timeout`.
   * Maritime kills the sandbox when it passes (60 s to 24 h; shorter rounds up
   * to 60 s). Unset, or longer than 24 h: no time limit.
   */
  timeout?: number;
}

/** Maritime-native create fields accepted alongside the standard ComputeSDK options. */
const NATIVE_CREATE_KEYS = [
  'size', 'vcpu', 'memoryMib', 'diskGib', 'screen', 'network', 'endUser', 'forEndUser',
  'idleTimeoutSeconds', 'onIdle', 'keepAwake', 'failFast',
] as const satisfies ReadonlyArray<keyof CreateSandboxParams>;

/**
 * One foreground command's `timeoutSeconds` is 1 to 3,600 and defaults to 60
 * (maritime-sdk `RunParams.timeoutSeconds`). With no caller timeout, pass the
 * API maximum; a longer caller timeout runs as a shell job.
 */
const MAX_COMMAND_TIMEOUT_SECONDS = 3600;
/** The adapter's own short helpers (pwd, mkdir, test) run as one exec with this deadline. */
const HELPER_TIMEOUT_MS = 60_000;

/**
 * `timeLimitSeconds` is 60 to 86,400 (maritime-sdk `CreateSandboxParams.timeLimitSeconds`);
 * without it a sandbox has no time limit, only an idle timer that pauses (and
 * resumes on use) by default. A lifetime beyond 24 h therefore sets no limit.
 */
const MIN_TIME_LIMIT_SECONDS = 60;
const MAX_TIME_LIMIT_SECONDS = 86_400;

/** ms → `timeLimitSeconds`: rounded up, at least 60 s; undefined (no limit) when unset, non-positive or over 24 h. */
function maritimeTimeLimitSeconds(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  const seconds = lifetimeSeconds(ms);
  if (seconds > MAX_TIME_LIMIT_SECONDS) return undefined;
  return Math.max(MIN_TIME_LIMIT_SECONDS, seconds);
}

const clients = new Map<string, Maritime>();

function getClient(config: MaritimeConfig): Maritime {
  const apiKey = config.apiKey || process.env.MARITIME_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing Maritime API key.\n\n' +
      'Create one in the Maritime dashboard (Settings -> API keys) at https://maritime.sh\n' +
      'Then pass it: maritime({ apiKey: "mk_..." })\n' +
      'Or set MARITIME_API_KEY in your environment.',
    );
  }
  const key = `${apiKey}\n${config.baseUrl ?? ''}`;
  let client = clients.get(key);
  if (!client) {
    client = new Maritime({ apiKey, ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}) });
    clients.set(key, client);
  }
  return client;
}

function isNotFound(error: unknown): boolean {
  return error instanceof MaritimeNotFoundError ||
    (error instanceof MaritimeSandboxError && error.code === 'sandbox_not_found');
}

function rethrowFriendly(error: unknown, prefix: string): never {
  if (error instanceof MaritimeAuthError ||
    (error instanceof MaritimeSandboxError && (error.code === 'unauthenticated' || error.code === 'scope_missing'))) {
    throw new Error(
      'Maritime authentication failed. Check MARITIME_API_KEY and that the key has the `sandboxes` scope.',
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  throw new Error(`${prefix}: ${message}`);
}

function signalExitCode(signal: string | null): number {
  const number = signal ? osConstants.signals[signal as NodeJS.Signals] : undefined;
  return 128 + (number ?? osConstants.signals.SIGKILL);
}

function toStringRecord(values: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
}

type CommandRunner = (sandbox: MaritimeSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

const runCommand: CommandRunner = async (sandbox, command, options) => {
  // One foreground command runs at most 3,600 s, so a command with no timeout, or a longer
  // one, runs as a shell job whose own short calls carry timeouts under that cap.
  if (!options?.background && (options?.timeout === undefined || options.timeout > MAX_COMMAND_TIMEOUT_SECONDS * 1000)) {
    return runCommandViaShell((cmd, opts) => runCommand(sandbox, cmd, opts), command, options ?? {});
  }
  const startTime = Date.now();
  const params = {
    cwd: options?.cwd,
    env: options?.env,
    timeoutSeconds: options?.timeout !== undefined
      ? Math.min(MAX_COMMAND_TIMEOUT_SECONDS, lifetimeSeconds(options.timeout))
      : undefined,
  };
  try {
    if (options?.background) {
      await sandbox.run(command, { ...params, background: true });
      return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startTime };
    }
    const result = await sandbox.run(command, {
      ...params,
      onStdout: options?.onStdout,
      onStderr: options?.onStderr,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      // A process ended by a signal has no exit code; report it like a shell does (128 + signal number).
      exitCode: result.exitCode ?? signalExitCode(result.signal),
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    if (error instanceof MaritimeSandboxError && error.code === 'command_timeout') {
      return {
        stdout: error.command?.stdout ?? '',
        stderr: error.command?.stderr || `Command timed out after ${params.timeoutSeconds}s`,
        exitCode: TIMEOUT_EXIT_CODE,
        durationMs: Date.now() - startTime,
      };
    }
    throw Object.assign(new Error(`Maritime runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
};

/** The Files API takes absolute paths; resolve relative ones against the directory commands run in. */
async function absolutePath(sandbox: MaritimeSandbox, path: string, run: CommandRunner): Promise<string> {
  if (path.startsWith('/')) return path;
  const result = await run(sandbox, 'pwd', { timeout: HELPER_TIMEOUT_MS });
  const dir = result.exitCode === 0 && result.stdout.trim().startsWith('/') ? result.stdout.trim() : '/';
  return `${dir.replace(/\/$/, '')}/${path}`;
}

function toSnapshot(snapshot: SavedSnapshot) {
  return {
    id: snapshot.name,
    provider: 'maritime',
    createdAt: new Date(snapshot.createdAt),
    metadata: {
      sourceSandboxId: snapshot.sourceSandboxId,
      size: snapshot.size,
      storedBytes: snapshot.storedBytes,
    },
  };
}

/** Options for `provider.template.create`: a customer template built from exactly one of `image` or `dockerfile`. */
export interface MaritimeCreateTemplateOptions extends CreateTemplateOptions {
  /** A public image reference. */
  image?: string;
  /** Dockerfile text (no multi-stage builds). */
  dockerfile?: string;
  /** The command that starts in every new sandbox. */
  startCmd?: string;
  /** The command whose success means a new sandbox is ready. */
  readyCmd?: string;
  /** A size preset; `vcpu`, `memoryMib` and `diskGib` override it. Every sandbox from the template gets this size. */
  size?: CreateTemplateParams['size'];
  vcpu?: number;
  memoryMib?: number;
  diskGib?: number;
  /** Wait for the build to finish (up to 40 minutes). Default `true`. */
  wait?: boolean;
}

export type MaritimeTemplate = SandboxTemplate & {
  /** The template name, which `create({ templateId })` takes. Maritime's `tpl-` id is in `templateId`. */
  id: string;
  templateId: string | null;
  provider: 'maritime';
};

function toTemplate(template: SandboxTemplate): MaritimeTemplate {
  return { ...template, id: template.name, templateId: template.id, provider: 'maritime' };
}

export const maritime = defineProvider<MaritimeSandbox, MaritimeConfig, MaritimeTemplate>({
  name: 'maritime',
  methods: {
    instances: {
      create: async (config: MaritimeConfig, options?: CreateInstanceOptions) => {
        const client = getClient(config);
        const { timeout, envs, name, metadata, templateId, snapshotId, image } = options || {};
        const native: Partial<CreateSandboxParams> = {};
        for (const key of NATIVE_CREATE_KEYS) {
          if (options?.[key] !== undefined) (native as Record<string, unknown>)[key] = options[key];
        }
        // A lifetime over 24 h can't be a Maritime time limit, so the sandbox gets none
        // (it runs until deleted; the ComputeSDK platform enforces the deadline).
        const timeLimitSeconds = maritimeTimeLimitSeconds(timeout ?? config.timeout);
        const from = snapshotId ?? templateId ?? image;
        try {
          const sandbox = await client.sandboxes.create({
            ...native,
            ...(name ? { name } : {}),
            ...(from ? { from } : {}),
            ...(envs ? { env: envs } : {}),
            ...(metadata ? { metadata: toStringRecord(metadata) } : {}),
            ...(timeLimitSeconds !== undefined ? { timeLimitSeconds } : {}),
            ...(timeout !== undefined && native.keepAwake === undefined && native.idleTimeoutSeconds === undefined
              ? { keepAwake: true }
              : {}),
          });
          return { instance: sandbox, instanceId: sandbox.id };
        } catch (error) {
          rethrowFriendly(error, 'Failed to create Maritime sandbox');
        }
      },

      getById: async (config: MaritimeConfig, sandboxId: string) => {
        const client = getClient(config);
        try {
          const sandbox = await client.sandboxes.get(sandboxId);
          if (sandbox.state === 'ended') return null;
          return { instance: sandbox, instanceId: sandbox.id };
        } catch (error) {
          if (isNotFound(error)) return null;
          rethrowFriendly(error, 'Failed to get Maritime sandbox');
        }
      },

      list: async (config: MaritimeConfig) => {
        const client = getClient(config);
        const sandboxes: SandboxData[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.sandboxes.list({
            state: ['starting', 'running', 'pausing', 'paused', 'resuming', 'error'],
            limit: 100,
            cursor,
          });
          sandboxes.push(...page.data);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        // connect() with a Sandbox object makes a client without a request or a resume.
        return Promise.all(sandboxes.map(async (data) => ({
          instance: await client.sandboxes.connect(data),
          instanceId: data.id,
        })));
      },

      destroy: async (config: MaritimeConfig, sandboxId: string) => {
        const client = getClient(config);
        try {
          const sandbox = await client.sandboxes.get(sandboxId);
          // kill() is safe to repeat on an ended sandbox.
          await sandbox.kill();
        } catch (error) {
          if (isNotFound(error)) return;
          rethrowFriendly(error, 'Failed to destroy Maritime sandbox');
        }
      },

      runCommand,
      // Foreground runs stream stdout/stderr over Server-Sent Events from the sandbox's data plane.
      streamCommand: runCommand,

      getInfo: async (sandbox: MaritimeSandbox): Promise<InstanceInfo> => {
        const data = await sandbox.refresh();
        const status: InstanceInfo['status'] =
          data.state === 'running' ? 'running' :
          data.state === 'error' ? 'error' :
          'stopped';
        return {
          id: data.id,
          provider: 'maritime',
          status,
          createdAt: new Date(data.createdAt),
          timeout: (data.lifecycle?.timeLimitSeconds ?? 0) * 1000,
          metadata: {
            ...data.metadata,
            name: data.name,
            size: data.size,
            from: data.from,
            state: data.state,
          },
        };
      },

      getUrl: async (sandbox: MaritimeSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        // The default URL carries the sandbox's url token, so the port stays private.
        const url = await sandbox.url(options.port);
        return options.protocol ? url.replace(/^https/, options.protocol) : url;
      },

      filesystem: {
        readFile: async (sandbox: MaritimeSandbox, path: string, run: CommandRunner): Promise<string> => {
          const bytes = await sandbox.files.read(await absolutePath(sandbox, path, run));
          return new TextDecoder().decode(bytes);
        },

        writeFile: async (sandbox: MaritimeSandbox, path: string, content: string, run: CommandRunner): Promise<void> => {
          await sandbox.files.write(await absolutePath(sandbox, path, run), content);
        },

        mkdir: async (sandbox: MaritimeSandbox, path: string, run: CommandRunner): Promise<void> => {
          const result = await run(sandbox, `mkdir -p "${escapeShellArg(path)}"`, { timeout: HELPER_TIMEOUT_MS });
          if (result.exitCode !== 0) {
            throw new Error(`mkdir failed: ${result.stderr || `exit code ${result.exitCode}`}`);
          }
        },

        readdir: async (sandbox: MaritimeSandbox, path: string, run: CommandRunner): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(await absolutePath(sandbox, path, run));
          return entries.map((entry) => ({
            name: entry.path.split('/').filter(Boolean).pop() ?? entry.path,
            type: entry.type === 'dir' ? 'directory' : 'file',
            size: entry.sizeBytes,
            modified: new Date(entry.modifiedAt),
          }));
        },

        exists: async (sandbox: MaritimeSandbox, path: string, run: CommandRunner): Promise<boolean> => {
          const result = await run(sandbox, `test -e "${escapeShellArg(path)}"`, { timeout: HELPER_TIMEOUT_MS });
          return result.exitCode === 0;
        },

        remove: async (sandbox: MaritimeSandbox, path: string, run: CommandRunner): Promise<void> => {
          await sandbox.files.remove(await absolutePath(sandbox, path, run), { recursive: true });
        },
      },

      pause: async (sandbox: MaritimeSandbox): Promise<void> => {
        await sandbox.pause();
      },

      // Maritime has no resume call: the next data plane call resumes a paused sandbox, and a
      // foreground `run` retries `sandbox_paused` until it has resumed.
      resume: async (sandbox: MaritimeSandbox): Promise<void> => {
        const result = await sandbox.run('true', { timeoutSeconds: 60 });
        if (result.exitCode !== 0) {
          throw new Error(`Failed to resume Maritime sandbox ${sandbox.id}: ${result.stderr || `exit code ${result.exitCode}`}`);
        }
        await sandbox.refresh();
      },

      // A resume may restore only the disk (`restoredFrom: 'disk_only'`), so running processes are not promised.
      pauseCapabilities: { memory: false },

      // https://maritime.sh/docs/ephemeral-sandboxes#from-the-api distinguishes
      // regular VMs without a time limit from the 24-hour ephemeral API.
      // Without `timeLimitSeconds` a Maritime sandbox runs until killed; the idle
      // timer only pauses it, and the next call resumes it (maritime-sdk README:
      // "After 2 minutes idle, it pauses and keeps its memory, processes, and disk";
      // `CreateSandboxParams.timeLimitSeconds` is optional). Maritime has no call
      // that moves a standard sandbox's time limit (`UpdateSandboxParams` has none;
      // `ephemeral.extendEphemeral` is for ephemeral sandboxes only), so no extend.
      lifetime: { unbounded: true },

      getInstance: (sandbox: MaritimeSandbox): MaritimeSandbox => sandbox,
    },

    template: {
      create: async (config: MaritimeConfig, options: MaritimeCreateTemplateOptions): Promise<MaritimeTemplate> => {
        const { name, image, dockerfile, startCmd, readyCmd, size, vcpu, memoryMib, diskGib, wait = true } = options;
        if (!name?.trim()) throw new Error('A Maritime template name is required.');
        if ((image === undefined) === (dockerfile === undefined)) {
          throw new Error('A Maritime template needs exactly one of `image` or `dockerfile`.');
        }
        if (options.description !== undefined || options.metadata !== undefined) {
          throw new Error('Maritime templates do not support description or metadata.');
        }
        const client = getClient(config);
        const source = image !== undefined ? { image } : { dockerfile: dockerfile as string };
        try {
          const created = await client.templates.create({ ...source, name, startCmd, readyCmd, size, vcpu, memoryMib, diskGib });
          return toTemplate(wait ? await client.templates.wait(created.name) : created);
        } catch (error) {
          rethrowFriendly(error, 'Failed to create Maritime template');
        }
      },
      // Customer templates newest first, then Maritime's stock templates.
      list: async (config: MaritimeConfig, options?: ListTemplatesOptions): Promise<MaritimeTemplate[]> => {
        const limit = options?.limit;
        if (limit === 0) return [];
        const client = getClient(config);
        const templates: SandboxTemplate[] = [];
        let cursor: string | undefined;
        try {
          do {
            const page = await client.templates.list({ limit: 100, cursor });
            templates.push(...page.data);
            cursor = page.nextCursor ?? undefined;
          } while (cursor && (limit === undefined || templates.length < limit));
        } catch (error) {
          rethrowFriendly(error, 'Failed to list Maritime templates');
        }
        return (limit === undefined ? templates : templates.slice(0, limit)).map(toTemplate);
      },
      delete: async (config: MaritimeConfig, templateId: string): Promise<void> => {
        const client = getClient(config);
        try {
          await client.templates.delete(templateId);
        } catch (error) {
          if (error instanceof MaritimeSandboxError && error.code === 'snapshot_not_found') return;
          if (error instanceof MaritimeSandboxError && error.code === 'scope_missing') {
            throw new Error(`Maritime template ${templateId} could not be deleted: stock templates cannot be deleted, and the key needs the \`sandboxes\` scope.`);
          }
          rethrowFriendly(error, 'Failed to delete Maritime template');
        }
      },
    },

    snapshot: {
      // `save` stores the disk and memory under a name; new sandboxes start from it with `snapshotId`.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: async (config: MaritimeConfig, sandboxId: string, options?: { name?: string }) => {
        const client = getClient(config);
        try {
          const sandbox = await client.sandboxes.get(sandboxId);
          return toSnapshot(await sandbox.save(options?.name ?? `csdk-${randomUUID().slice(0, 8)}`));
        } catch (error) {
          rethrowFriendly(error, 'Failed to create Maritime snapshot');
        }
      },
      list: async (config: MaritimeConfig, options?: ListSnapshotsOptions) => {
        const limit = options?.limit;
        if (limit === 0) return [];
        const instanceId = options?.instanceId ?? options?.sandboxId;
        const client = getClient(config);
        const snapshots: SavedSnapshot[] = [];
        let cursor: string | undefined;
        // The same listing carries Maritime's stock templates, which have no source sandbox.
        const matches = (s: SavedSnapshot) =>
          s.sourceSandboxId !== null && (instanceId === undefined || s.sourceSandboxId === instanceId);
        try {
          do {
            const page = await client.snapshots.list({ limit: 100, cursor });
            snapshots.push(...page.data.filter(matches));
            cursor = page.nextCursor ?? undefined;
          } while (cursor && (limit === undefined || snapshots.length < limit));
        } catch (error) {
          rethrowFriendly(error, 'Failed to list Maritime snapshots');
        }
        return (limit === undefined ? snapshots : snapshots.slice(0, limit)).map(toSnapshot);
      },
      delete: async (config: MaritimeConfig, snapshotId: string) => {
        const client = getClient(config);
        try {
          await client.snapshots.delete(snapshotId);
        } catch (error) {
          if (error instanceof MaritimeSandboxError && error.code === 'snapshot_not_found') return;
          rethrowFriendly(error, 'Failed to delete Maritime snapshot');
        }
      },
    },
  },
});

export type { Sandbox as MaritimeSandbox } from 'maritime-sdk';
