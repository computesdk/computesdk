/**
 * TestMu Embody provider for ComputeSDK.
 *
 * An Embody "lease" is one Ubuntu or macOS desktop VM held for a limited time.
 * This adapter leases it, runs commands and moves files through the official
 * `@testmuai/embody-sdk`.
 */

import { AgentInfraError, Client, type Lease } from '@testmuai/embody-sdk';
import { defineProvider, escapeShellArg, InstanceOsError, lifetimeForPlan, lifetimeSeconds, ShellFileSystem, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceInfo,
  InstanceOsResolver,
  RunCommandOptions,
} from '@computesdk/provider';

export type EmbodyPlan = 'free' | 'builder' | 'team';

export interface EmbodyConfig {
  /** TestMu AI username. Defaults to `LT_USERNAME`. */
  username?: string;
  /** TestMu AI access key. Defaults to `LT_ACCESS_KEY`. */
  accessKey?: string;
  /** Embody API. Defaults to `EMBODY_API_URL`, then `https://embody-api.lambdatest.com`. */
  baseUrl?: string;
  /** Machine to lease when create names none: `ubuntu` (default) or a `macos-*` template. */
  template?: string;
  /** Lifetime in ms when create passes no `timeout`. Defaults to 30 minutes. */
  timeout?: number;
  /** End a machine after this many seconds without a call. Defaults to its lifetime, up to 4 hours. */
  idleTimeoutSeconds?: number;
  /** Your Embody plan, so `lifetime` declares that plan's maximum instead of the free plan's. */
  lifetimePlan?: EmbodyPlan;
}

/** The native handle returned by `sandbox.getInstance()`. */
export interface EmbodySandbox {
  /** The Embody SDK lease, for what ComputeSDK doesn't cover: screenshots, input, recording. */
  readonly lease: Lease;
  /** `envs` from create, applied to every command run through this handle. */
  readonly envs: Record<string, string>;
}

const PROVIDER = 'embody';
const DEFAULT_TEMPLATE = 'ubuntu';
const DEFAULT_MACOS_TEMPLATE = 'macos-tahoe';
const DEFAULT_LIFETIME_MS = 30 * 60_000;
const MIN_LIFETIME_SECONDS = 60;
const MAX_IDLE_SECONDS = 4 * 3600;
const LIST_PAGE_SIZE = 50;

// "Free accounts: a lease lasts at most 30 min ... (Builder 4 h, Team 6 h)": the Embody MCP server's
// `limits` guide. CreateLeaseRequest.ttl_seconds in @testmuai/embody-sdk documents the same 1800 s and 21600 s.
const EMBODY_LIFETIME = {
  maxMs: 30 * 60_000,
  defaultMs: DEFAULT_LIFETIME_MS,
  maxMsByPlan: { free: 30 * 60_000, builder: 4 * 3_600_000, team: 6 * 3_600_000 },
};

// "Timeout. timeout_seconds is 1 to 600, default 60": https://www.testmuai.com/support/docs/embody-linux-backend/
const MAX_COMMAND_MS = 600_000;
const EMBODY_COMMAND_LIMIT: DeclaredCommandLimit = { maxMs: MAX_COMMAND_MS };

const isMacos = (template: string | undefined) => template?.startsWith('macos-') ?? false;

const embodyOs: InstanceOsResolver<EmbodyConfig> = {
  supported: (config) => (isMacos(config.template) ? ['macos', 'linux'] : ['linux', 'macos']),
  nativeOptions: (os) => ({ platform: os }),
};

function connect(config: EmbodyConfig): Client {
  const username = config.username ?? process.env.LT_USERNAME;
  const accessKey = config.accessKey ?? process.env.LT_ACCESS_KEY;
  if (!username || !accessKey) {
    throw new Error(
      'Missing TestMu Embody credentials.\n\n' +
        'Get your username and access key from your TestMu AI account settings:\n' +
        '  https://www.testmuai.com/register/?redirectTo=https://embody.lambdatest.com/\n' +
        'Then pass them: embody({ username: "...", accessKey: "..." })\n' +
        'Or set LT_USERNAME and LT_ACCESS_KEY in your environment.',
    );
  }
  return new Client({ username, accessKey, ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}) });
}

/** Phones and emulators are leased through the same API, but aren't shell sandboxes. */
const isDesktop = (lease: Lease) => lease.kind === 'linux' || lease.kind === 'macos';
const isOver = (lease: Lease) => ['releasing', 'ended', 'failed'].includes(lease.state);
const isNotFound = (error: unknown) => error instanceof AgentInfraError && error.code === 'NOT_FOUND';

/** The template to lease. `platform` is what the standard `os` option resolves to. */
function templateFor(config: EmbodyConfig, options: CreateInstanceOptions): string {
  const chosen: string | undefined = options.templateId ?? options.template;
  const fits = (template: string) => options.platform === undefined || isMacos(template) === (options.platform === 'macos');
  const fallback = config.template ?? DEFAULT_TEMPLATE;
  const template = chosen ?? (fits(fallback) ? fallback : options.platform === 'macos' ? DEFAULT_MACOS_TEMPLATE : DEFAULT_TEMPLATE);
  if (template !== DEFAULT_TEMPLATE && !isMacos(template)) {
    throw new Error(`Embody template "${template}" is not supported. Use "ubuntu" or a "macos-*" template.`);
  }
  if (!fits(template)) throw new InstanceOsError('conflict', `Embody template "${template}" does not boot ${options.platform}`);
  return template;
}

/** Labels are string to string, so other `metadata` values are dropped. */
function labelsOf(metadata: Record<string, unknown> | undefined): Record<string, string> | undefined {
  const labels = Object.entries(metadata ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return labels.length > 0 ? Object.fromEntries(labels) : undefined;
}

async function runCommand(sandbox: EmbodySandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const start = Date.now();
  let script = command;
  if (options.background) {
    script = `nohup bash -c "${escapeShellArg(command)}" </dev/null >/dev/null 2>&1 &`;
  }
  // Embody runs the command in the home directory when `cwd` doesn't exist, so change directory in the shell instead.
  if (options.cwd) script = `cd -- "${escapeShellArg(options.cwd)}" || exit 1\n${script}`;

  const result = await sandbox.lease.process.exec(script, {
    env: { ...sandbox.envs, ...options.env },
    // Embody stops a command after 60 s unless told otherwise, and takes at most 600 s.
    timeoutSeconds: Math.min(MAX_COMMAND_MS / 1000, Math.max(1, Math.ceil((options.timeout ?? MAX_COMMAND_MS) / 1000))),
  });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.timed_out ? TIMEOUT_EXIT_CODE : result.exit_code,
    durationMs: Date.now() - start,
  };
}

const shellFs = (sandbox: EmbodySandbox) => new ShellFileSystem((command, options) => runCommand(sandbox, command, options));

/** The files API needs an absolute path or `~/`; commands resolve relative paths from the home directory too. */
const filePath = (path: string) => (path.startsWith('/') ? path : `~/${path}`);

export const embody = (embodyConfig: EmbodyConfig = {}) => defineProvider<EmbodySandbox, EmbodyConfig>({
  name: PROVIDER,
  os: embodyOs,
  methods: {
    instances: {
      lifetime: lifetimeForPlan('Embody', EMBODY_LIFETIME, embodyConfig.lifetimePlan),
      commandLimit: EMBODY_COMMAND_LIMIT,

      create: async (config, options = {}) => {
        for (const key of ['snapshotId', 'image', 'volumes'] as const) {
          const value = options[key];
          if (value !== undefined && !(Array.isArray(value) && value.length === 0)) {
            throw new Error(`Embody does not support ${key}.`);
          }
        }
        const template = templateFor(config, options);
        const client = connect(config);
        const ttlSeconds = Math.max(MIN_LIFETIME_SECONDS, lifetimeSeconds(options.timeout ?? config.timeout ?? DEFAULT_LIFETIME_MS));
        try {
          const lease = await client.leases.create({
            template,
            ttlSeconds,
            // Embody's own default ends a machine after 10 idle minutes, before the lifetime the caller asked for.
            idleTimeoutSeconds: config.idleTimeoutSeconds ?? Math.min(ttlSeconds, MAX_IDLE_SECONDS),
            name: options.name,
            labels: labelsOf(options.metadata),
            signal: options.signal,
          });
          return { instance: { lease, envs: { ...options.envs } }, instanceId: lease.id };
        } catch (error) {
          // After a network failure the SDK keeps the lease and names it. The caller never gets its ID, so end it here.
          const leaseId = error instanceof AgentInfraError ? error.details.leaseId : undefined;
          if (leaseId) await client.leases.release(leaseId).catch(() => undefined);
          throw error;
        }
      },

      getById: async (config, instanceId) => {
        try {
          const lease = await connect(config).leases.get(instanceId);
          return isDesktop(lease) && !isOver(lease) ? { instance: { lease, envs: {} }, instanceId: lease.id } : null;
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config) => {
        const client = connect(config);
        const leases: Lease[] = [];
        let before: string | undefined;
        do {
          const page = await client.leases.list({ status: ['queued', 'running'], limit: LIST_PAGE_SIZE, before });
          leases.push(...page.leases.filter((lease) => isDesktop(lease) && !isOver(lease)));
          before = page.nextBefore;
        } while (before);
        return leases.map((lease) => ({ instance: { lease, envs: {} }, instanceId: lease.id }));
      },

      destroy: async (config, instanceId) => {
        try {
          await connect(config).leases.release(instanceId);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },

      runCommand,

      getInfo: async ({ lease }): Promise<InstanceInfo> => {
        await lease.refresh();
        const { view } = lease;
        return {
          id: lease.id,
          provider: PROVIDER,
          status: lease.state === 'failed' ? 'error' : isOver(lease) ? 'stopped' : 'running',
          createdAt: new Date(view.created_at),
          timeout: view.ttl_seconds * 1000,
          metadata: {
            template: lease.template,
            state: lease.state,
            region: view.region,
            expiresAt: view.expires_at,
            releaseReason: lease.releaseReason,
            labels: view.labels ?? {},
          },
        };
      },

      getUrl: async () => {
        throw new Error('Embody machines have no public ports, so getUrl is not supported.');
      },

      getExpiresAt: async ({ lease }) => (await lease.refresh()).expiresAt ?? null,

      extendLifetime: async ({ lease }, ms) => {
        const before = (await lease.refresh()).expiresAt;
        await lease.extend(lifetimeSeconds(ms));
        // Embody stops at the account's maximum lifetime without an error.
        const gained = before && lease.expiresAt ? lease.expiresAt.getTime() - before.getTime() : ms;
        if (gained < ms - 5_000) {
          throw new Error(
            `Embody extended ${lease.id} by ${Math.max(0, Math.round(gained / 1000))} s of the ${lifetimeSeconds(ms)} s asked: ` +
              `it reached your plan's maximum lifetime and ends at ${lease.expiresAt?.toISOString()}.`,
          );
        }
      },

      getInstance: (sandbox) => sandbox,

      filesystem: {
        readFile: async ({ lease }, path) => {
          try {
            return await lease.fs.readText(filePath(path));
          } catch (error) {
            if (isNotFound(error)) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
            throw error;
          }
        },
        writeFile: async ({ lease }, path, content) => {
          await lease.fs.write(filePath(path), content);
        },
        mkdir: (sandbox, path) => shellFs(sandbox).mkdir(path),
        readdir: (sandbox, path) => shellFs(sandbox).readdir(path),
        exists: (sandbox, path) => shellFs(sandbox).exists(path),
        remove: (sandbox, path) => shellFs(sandbox).remove(path),
      },
    },
  },
})(embodyConfig);
