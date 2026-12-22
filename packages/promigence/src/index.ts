/**
 * Promigence provider for ComputeSDK.
 *
 * Production-grade sandboxes for AI agents, with filesystem access and streaming output. Every
 * operation goes through the Promigence SDK (`@promigence/sdk`).
 */

import type { ProcessRuntimeOptions } from '@computesdk/provider';
import { defineProvider, escapeShellArg, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import {
  PROVIDER,
  PROMIGENCE_SIZE_TIERS,
  PROMIGENCE_SIZE_SNAPSHOTS,
  sizeSnapshotOf,
  promigenceRegions,
  promigenceSizes,
  promigenceLifetimeFor,
  promigenceCommandLimit,
  show,
  promigencePauseCapabilities,
} from './metadata';

export { PROMIGENCE_SIZE_TIERS, PROMIGENCE_SIZE_SNAPSHOTS, promigenceMetadata } from './metadata';
export type { PromigenceLifetimePlan, PromigenceMetadataConfig, PromigenceSizeTier } from './metadata';
import type { PromigenceLifetimePlan } from './metadata';
import {
  CommandExitError,
  CommandTimeoutError,
  NotFoundError,
  PromigenceClient,
  PromigenceError,
  PreviewsUnavailableError,
  Sandbox,
} from '@promigence/sdk';
import type {
  CommandHandle,
  CommandResult as PromigenceCommandResult,
  CommandRunOpts,
  EntryInfo,
  OptimizeFor,
  SandboxCreateOpts,
  SandboxRecord,
  SandboxSnapshotResult,
  SnapshotRecord,
  Tier,
} from '@promigence/sdk';

/** Configuration for `promigence(config)`. Every field is optional. */
export interface PromigenceConfig {
  /** Promigence API key. Falls back to `PROMIGENCE_API_KEY`, then to the key `promigence login` stored. */
  apiKey?: string;
  /** Promigence API URL. Falls back to `PROMIGENCE_API_URL`, then to the default Promigence API. */
  apiUrl?: string;
  /**
   * The most one sandbox may spend, in US dollars. Falls back to `PROMIGENCE_SPEND_CAP`, then to
   * your organization's default cap.
   */
  spendCap?: number;
  /**
   * The snapshot `create()` starts from when it names none: its id (`snap_...`), its alias, or
   * `alias@commit`. Default: the built-in base snapshot.
   */
  snapshot?: string;
  /**
   * Sandbox lifetime in milliseconds (running time) when `create()` sets none, sent as is;
   * also the bound on a command that sets none. Default: your account's (15 minutes unless raised).
   */
  timeout?: number;
  /** Size of a sandbox created from an `image`. Rejected without an image: a snapshot keeps its size. */
  tier?: Tier;
  /** `'start'` (the default) or `'compute'` (long, memory-heavy jobs on the larger tiers). */
  optimizeFor?: OptimizeFor;
  /** A Promigence SDK client to use instead of one built from `apiKey` and `apiUrl`. */
  client?: PromigenceClient;
  /** Snapshot (id or alias) to boot per standard `sizeClass`; defaults to {@link PROMIGENCE_SIZE_SNAPSHOTS}. */
  sizeSnapshots?: Partial<Record<InstanceSizeClass, string>>;
  /** Your Promigence plan, so the declared maximum lifetime is that plan's (default: the hour every account gets). */
  lifetimePlan?: PromigenceLifetimePlan;
}

/** What `sandbox.getInstance()` returns: the Promigence SDK sandbox, its client and the provider config. */
export interface PromigenceInstance {
  sandbox: Sandbox;
  client: PromigenceClient;
  config: PromigenceConfig;
}

/** `create()` options ComputeSDK does not name; they arrive through its index signature. */
interface PromigenceCreateOptions {
  spendCap?: unknown;
  tier?: Tier;
  optimizeFor?: OptimizeFor;
  allowInternetAccess?: boolean;
  allowHosts?: string[];
  registrySecret?: string;
}

/** Every state a sandbox reports before it has ended. */
const LIVE_STATES = ['queued', 'ready', 'running', 'paused'];

const TEMPLATE_FIX =
  'Pass a snapshot id or alias to create() as templateId, list snapshots with snapshot.list(), ' +
  'and build snapshots with the Promigence CLI (promigence snapshot create).';

function fromEnv(name: string): string | undefined {
  const value = typeof process === 'undefined' ? undefined : process.env?.[name];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function promigenceError(
  message: string,
  detail: { name?: string; code?: string; fix?: string; cause?: unknown } = {}
): Error {
  const { name, ...rest } = detail;
  const err = new Error(message);
  if (name) err.name = name;
  return Object.assign(err, rest);
}

function invalidArgument(message: string, fix: string): Error {
  return promigenceError(`${message}. ${fix}`, { name: 'InvalidArgumentError', code: 'invalid_argument', fix });
}

function unsupported(message: string, fix: string): Error {
  return promigenceError(`${message} ${fix}`, { name: 'UnsupportedError', code: 'unsupported', fix });
}

/** A Promigence error, re-thrown with the operation named; its `code`, `fix` and the original (`cause`) are kept. */
function rethrow(e: unknown, what: string): never {
  if (e instanceof PromigenceError) {
    const detail = [e.message.replace(/\.+$/, ''), e.fix].filter((part) => part.length > 0).join('. ');
    throw promigenceError(`Promigence ${what} failed (${e.code}): ${detail}`, {
      name: e.name,
      code: e.code,
      fix: e.fix,
      cause: e,
    });
  }
  throw e;
}

function checkString(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== 'string') {
    throw invalidArgument(`Promigence: '${field}' must be a string, got ${typeof value}`, `Pass '${field}' as a string, or leave it unset.`);
  }
}

function checkSpendCap(value: unknown, from: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  throw invalidArgument(
    `Promigence: ${from} must be a number of US dollars, 0 or more, got ${show(value)}`,
    "Pass the most one sandbox may spend, or leave it unset to use your organization's default cap."
  );
}

/** `snapshot.list()`'s `limit`: unset, or a whole number, 0 or more. */
function snapshotLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  throw invalidArgument(
    `Promigence: snapshot.list() 'limit' must be a whole number, 0 or more, got ${show(value)}`,
    'Pass the most snapshots to return, or leave it unset to list them all.'
  );
}

/** Checks the provider config before anything is sent. */
function checkConfig(config: PromigenceConfig): void {
  checkString(config.apiKey, 'apiKey');
  checkString(config.apiUrl, 'apiUrl');
  checkString(config.snapshot, 'snapshot');
  checkString(config.tier, 'tier');
  checkString(config.optimizeFor, 'optimizeFor');

  const apiUrl = config.apiUrl?.trim() || fromEnv('PROMIGENCE_API_URL');
  if (apiUrl !== undefined) {
    const from = config.apiUrl?.trim() ? "'apiUrl'" : 'PROMIGENCE_API_URL';
    let protocol = '';
    try {
      protocol = new URL(apiUrl).protocol;
    } catch {
      // reported below
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
      throw invalidArgument(
        `Promigence: ${from} must be an http(s) URL, got ${show(apiUrl)}`,
        'Leave it unset to use the default Promigence API.'
      );
    }
  }

  if (config.spendCap !== undefined) checkSpendCap(config.spendCap, "'spendCap'");

  const timeout: unknown = config.timeout;
  if (timeout !== undefined && !(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0)) {
    throw invalidArgument(
      `Promigence: 'timeout' must be a number of milliseconds above 0, got ${show(timeout)}`,
      "Pass the sandbox lifetime in milliseconds, or leave it unset to use your account's default."
    );
  }
}

function missingKey(client: PromigenceClient): Error {
  const problem = client.credentialsProblem;
  if (problem) {
    return promigenceError(`Promigence did not use the API key it found: ${problem.message}. ${problem.fix}`, {
      name: problem.name,
      code: problem.code,
      fix: problem.fix,
      cause: problem,
    });
  }
  const fix =
    "Pass it: promigence({ apiKey: 'prom_api_...' })\n" +
    'Or set PROMIGENCE_API_KEY in your environment.\n' +
    'Or sign in once with the Promigence CLI (npm install -g promigence, then promigence login); ' +
    'the key it stores is used when neither is set.\n' +
    'New to Promigence? promigence signup creates an account: https://www.promigence.ai/docs/quickstart';
  return promigenceError(`Missing Promigence API key.\n\n${fix}`, { name: 'AuthError', code: 'auth', fix });
}

const clients = new WeakMap<PromigenceConfig, PromigenceClient>();

/** The client for one provider config, built on first use, once the config has been checked. */
function clientFor(config: PromigenceConfig): PromigenceClient {
  const cached = clients.get(config);
  if (cached) return cached;
  checkConfig(config);
  const apiKey = config.apiKey?.trim() || fromEnv('PROMIGENCE_API_KEY');
  const apiUrl = config.apiUrl?.trim() || fromEnv('PROMIGENCE_API_URL');
  const client =
    config.client ??
    new PromigenceClient({
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(apiUrl === undefined ? {} : { apiUrl }),
    });
  if (!client.authenticated) throw missingKey(client);
  clients.set(config, client);
  return client;
}

/** The spend cap for one `create()`: its own option, then the config, then `PROMIGENCE_SPEND_CAP`. */
function spendCapFor(option: unknown, config: PromigenceConfig): number | undefined {
  if (option !== undefined) return checkSpendCap(option, "the create() option 'spendCap'");
  if (config.spendCap !== undefined) return config.spendCap;
  const env = fromEnv('PROMIGENCE_SPEND_CAP');
  return env === undefined ? undefined : checkSpendCap(Number(env), `PROMIGENCE_SPEND_CAP (${show(env)})`);
}

/** ComputeSDK `metadata` becomes the sandbox's labels, which are strings. */
function labelsOf(metadata: unknown): Record<string, string> | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    labels[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

/** The SDK options for one command: its own timeout, else the provider config's. */
function runOpts(options: RunCommandOptions | undefined, config: PromigenceConfig): Omit<CommandRunOpts, 'background'> {
  const timeoutMs = options?.timeout ?? config.timeout;
  return {
    throwOnExit: false,
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options?.env && Object.keys(options.env).length > 0 ? { envs: options.env } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function toComputeResult(r: PromigenceCommandResult, startedAt: number): CommandResult {
  return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, durationMs: Date.now() - startedAt };
}

function toFileEntry(e: EntryInfo): FileEntry {
  return { name: e.name, type: e.type === 'dir' ? 'directory' : 'file', size: e.size, modified: e.modifiedTime };
}

function createdAtOf(rec: SandboxRecord): Date {
  if (typeof rec.created_at === 'string') {
    const date = new Date(rec.created_at);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return new Date(0);
}

/**
 * A sandbox's timeout and deadline, read fresh. Its timeout is "the sandbox's total lifetime, counted from its
 * start" in running time, and `timeout_ms - elapsed_ms is the time left` (@promigence/sdk sandbox.d.ts
 * `setTimeout`, client.d.ts `timeout_ms`/`elapsed_ms`), so the deadline is now plus that. Paused time doesn't
 * count, so for a paused sandbox it is when it would end if resumed now. Every sandbox has a timeout (the
 * account default applies when none is asked for), so a missing one is an error.
 */
async function deadlineOf(inst: PromigenceInstance): Promise<{ timeoutMs: number; deadline: number }> {
  let rec: SandboxRecord;
  try {
    rec = await inst.sandbox.getInfo();
  } catch (e) {
    rethrow(e, 'sandbox info');
  }
  if (typeof rec.timeout_ms !== 'number' || typeof rec.elapsed_ms !== 'number') {
    throw invalidArgument(
      `Promigence: sandbox ${inst.sandbox.sandboxId} does not report its timeout and running time, so its deadline is unknown`,
      'Set the total running time with sandbox.getInstance().sandbox.setTimeout(ms).'
    );
  }
  return { timeoutMs: rec.timeout_ms, deadline: Date.now() + rec.timeout_ms - rec.elapsed_ms };
}

async function getExpiresAt(inst: PromigenceInstance): Promise<Date | null> {
  return new Date((await deadlineOf(inst)).deadline);
}

/**
 * Moves a sandbox's deadline (deadlineOf) `ms` later: its timeout becomes that plus `ms`, sent as is;
 * Promigence rejects one past the account's session limit (`me().limits.max_session_s`).
 */
async function extendLifetime(inst: PromigenceInstance, ms: number): Promise<void> {
  const { timeoutMs } = await deadlineOf(inst);
  try {
    await inst.sandbox.setTimeout(Math.ceil(timeoutMs + ms));
  } catch (e) {
    rethrow(e, 'lifetime extension');
  }
}

/** Runs a filesystem command; a non-zero exit is an error that names the operation. */
async function execOrThrow(inst: PromigenceInstance, command: string, what: string): Promise<void> {
  let r: PromigenceCommandResult;
  try {
    r = await inst.sandbox.commands.run(command, { throwOnExit: false });
  } catch (e) {
    rethrow(e, what);
  }
  if (r.exitCode !== 0) {
    throw promigenceError(`Promigence ${what} failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
  }
}

/** Runs a command and returns its stdout; a non-zero exit is an error that names the operation. */
async function execOutput(inst: PromigenceInstance, command: string, what: string): Promise<string> {
  let r: PromigenceCommandResult;
  try {
    r = await inst.sandbox.commands.run(command, { throwOnExit: false });
  } catch (e) {
    rethrow(e, what);
  }
  if (r.exitCode !== 0) {
    throw promigenceError(`Promigence ${what} failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
  }
  return r.stdout;
}

/**
 * Instances for which the Promigence API refused the files API of the installed `@promigence/sdk`
 * (older releases put the path in the URL; the API now takes it in the body). From then on, their
 * files are read, written, checked and listed with shell commands in the sandbox.
 */
const filesApiRefused = new WeakSet<PromigenceInstance>();

function isFilesApiRefusal(e: unknown): boolean {
  return e instanceof PromigenceError && e.code === 'usage' && /URL/.test(e.message);
}

/** Calls the files API; once the API has refused it, or when it refuses this call, runs `viaShell`. */
async function viaFilesApi<T>(
  inst: PromigenceInstance,
  api: () => Promise<T>,
  viaShell: () => Promise<T>,
  what: string
): Promise<T> {
  if (filesApiRefused.has(inst)) return viaShell();
  try {
    return await api();
  } catch (e) {
    if (!isFilesApiRefusal(e)) rethrow(e, what);
    filesApiRefused.add(inst);
    return viaShell();
  }
}

const shellFs = {
  readFile: async (inst: PromigenceInstance, path: string): Promise<string> => {
    const q = `"${escapeShellArg(path)}"`;
    const out = await execOutput(
      inst,
      `if [ -f ${q} ]; then base64 < ${q}; else echo "no such file: ${escapeShellArg(path)}" >&2; exit 1; fi`,
      `read of ${path}`
    );
    return Buffer.from(out.replace(/\s+/g, ''), 'base64').toString('utf8');
  },
  writeFile: async (inst: PromigenceInstance, path: string, content: string): Promise<void> => {
    const q = `"${escapeShellArg(path)}"`;
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    await execOutput(
      inst,
      `mkdir -p -- "$(dirname -- ${q})" && printf '%s' '${b64}' | base64 -d > ${q}`,
      `write of ${path}`
    );
  },
  exists: async (inst: PromigenceInstance, path: string): Promise<boolean> => {
    const q = `"${escapeShellArg(path)}"`;
    const out = await execOutput(inst, `if [ -e ${q} ] || [ -L ${q} ]; then echo yes; else echo no; fi`, `check of ${path}`);
    return out.trim() === 'yes';
  },
  readdir: async (inst: PromigenceInstance, path: string): Promise<FileEntry[]> => {
    const q = `"${escapeShellArg(path)}"`;
    const out = await execOutput(
      inst,
      `cd -- ${q} || exit 1; for f in * .[!.]* ..?*; do [ -e "$f" ] || [ -L "$f" ] || continue; ` +
        `if [ -d "$f" ]; then t=d; else t=f; fi; m=$(stat -c '%s %Y' -- "$f" 2>/dev/null); ` +
        `printf '%s\\t%s\\t%s\\n' "$t" "$m" "$f"; done`,
      `listing of ${path}`
    );
    return out
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => {
        const [t, meta, ...rest] = line.split('\t');
        const [size, mtime] = (meta ?? '').split(' ').map(Number);
        return {
          name: rest.join('\t'),
          type: t === 'd' ? 'directory' : 'file',
          ...(Number.isFinite(size) ? { size } : {}),
          ...(Number.isFinite(mtime) ? { modified: new Date(mtime * 1000) } : {}),
        } as FileEntry;
      });
  },
};

function toSnapshotInfo(s: SnapshotRecord) {
  return {
    id: s.snapshot_id,
    provider: PROVIDER,
    createdAt: typeof s.created_at === 'string' ? new Date(s.created_at) : new Date(0),
    metadata: {
      ...(s.alias ? { alias: s.alias } : {}),
      ...(s.repo ? { repo: s.repo } : {}),
      ...(s.commit ? { commit: s.commit } : {}),
      ...(s.tier ? { tier: s.tier } : {}),
      ...(typeof s.verified === 'boolean' ? { verified: s.verified } : {}),
    },
  };
}



/** A create that failed because a standard-size snapshot was never built in this account. */
function missingSizeSnapshot(config: PromigenceConfig, snapshot: unknown, e: unknown): string | undefined {
  if (typeof snapshot !== 'string' || !(e instanceof NotFoundError)) return undefined;
  const sizeClass = (Object.keys(PROMIGENCE_SIZE_TIERS) as InstanceSizeClass[]).find((c) => sizeSnapshotOf(config, c) === snapshot);
  if (!sizeClass) return undefined;
  return `Promigence snapshot ${show(snapshot)} for sizeClass ${sizeClass} is not built in this account. ` +
    `Build it with scripts/provider-setup.mjs promigence, or pass image to build at tier ${PROMIGENCE_SIZE_TIERS[sizeClass]!.tier}.`;
}

/** The ComputeSDK provider: `promigence({ apiKey })`, or `promigence({})` to read the environment. */
export const promigence = (config: PromigenceConfig & ProcessRuntimeOptions = {}) => defineProvider<PromigenceInstance, PromigenceConfig>({
  name: PROVIDER,
  regions: promigenceRegions,
  sizes: promigenceSizes,
  methods: {
    instances: {
      create: async (config: PromigenceConfig, options?: CreateInstanceOptions) => {
        const client = clientFor(config);
        const o = (options ?? {}) as CreateInstanceOptions & PromigenceCreateOptions;
        const snapshot = o.templateId ?? o.snapshotId;
        if (o.image !== undefined && snapshot !== undefined) {
          throw invalidArgument(
            "Promigence: create() takes 'image' or a snapshot ('templateId' / 'snapshotId'), not both",
            'Pass one of them.'
          );
        }
        const timeoutMs = o.timeout ?? config.timeout;
        const spendCap = spendCapFor(o.spendCap, config);
        const tier = o.tier ?? config.tier;
        const optimizeFor = o.optimizeFor ?? config.optimizeFor;
        const labels = labelsOf(o.metadata);

        const opts: SandboxCreateOpts = {
          client,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(spendCap === undefined ? {} : { spendCap }),
          ...(o.envs === undefined ? {} : { envs: o.envs }),
          ...(labels === undefined ? {} : { metadata: labels }),
          ...(o.allowInternetAccess === undefined ? {} : { allowInternetAccess: o.allowInternetAccess }),
          ...(Array.isArray(o.allowHosts) && o.allowHosts.length > 0 ? { allowHosts: o.allowHosts } : {}),
          ...(optimizeFor === undefined ? {} : { optimizeFor }),
          // Let the vendor SDK refuse a tier without an image. Discarding it
          // would silently boot a snapshot at its original, possibly smaller size.
          ...(tier === undefined ? {} : { tier }),
        };
        if (o.image !== undefined) {
          // Passing an image asks for its snapshot: built on first use, reused after.
          opts.image = o.image;
          opts.allowBuild = true;
          if (typeof o.registrySecret === 'string') opts.registrySecret = o.registrySecret;
        }

        let sandbox: Sandbox;
        try {
          sandbox =
            o.image !== undefined
              ? await Sandbox.create(opts)
              : await Sandbox.create(snapshot ?? config.snapshot ?? 'base', opts);
        } catch (e) {
          const notBuilt = o.image === undefined ? missingSizeSnapshot(config, snapshot, e) : undefined;
          if (notBuilt) throw promigenceError(notBuilt, { name: 'NotFoundError', code: 'not_found', cause: e });
          rethrow(e, 'sandbox create');
        }
        return { instance: { sandbox, client, config }, instanceId: sandbox.sandboxId };
      },

      getById: async (config: PromigenceConfig, instanceId: string) => {
        const client = clientFor(config);
        try {
          // `Sandbox.connect` answers for an ended sandbox too: its record remains.
          const rec = await client.sandboxes.get(instanceId);
          if (rec.state === 'ended') return null;
          const sandbox = await Sandbox.connect(instanceId, { client });
          return { instance: { sandbox, client, config }, instanceId: sandbox.sandboxId };
        } catch (e) {
          if (e instanceof NotFoundError) return null;
          rethrow(e, 'sandbox lookup');
        }
      },

      list: async (config: PromigenceConfig) => {
        const client = clientFor(config);
        const records: SandboxRecord[] = [];
        try {
          let cursor: string | null = null;
          do {
            const page = await Sandbox.listPage({ client, state: LIVE_STATES, ...(cursor ? { cursor } : {}) });
            records.push(...page.items);
            cursor = page.nextCursor;
          } while (cursor);
        } catch (e) {
          rethrow(e, 'sandbox list');
        }
        const sandboxes = await Promise.all(
          records
            .filter((r) => r.state !== 'ended')
            .map(async (r) => {
              try {
                return await Sandbox.connect(r.sandbox_id, { client });
              } catch (e) {
                if (e instanceof NotFoundError) return undefined;
                rethrow(e, 'sandbox lookup');
              }
            })
        );
        return sandboxes
          .filter((s): s is Sandbox => s !== undefined)
          .map((sandbox) => ({ instance: { sandbox, client, config }, instanceId: sandbox.sandboxId }));
      },

      destroy: async (config: PromigenceConfig, instanceId: string) => {
        const client = clientFor(config);
        try {
          await client.sandboxes.kill(instanceId);
        } catch (e) {
          // Already gone is what destroy asks for.
          if (e instanceof NotFoundError) return;
          rethrow(e, 'sandbox destroy');
        }
      },

      runCommand: async (inst: PromigenceInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startedAt = Date.now();
        if (options?.background) {
          // Started and left running; its output is not collected.
          try {
            await inst.sandbox.commands.run(command, { ...runOpts(options, inst.config), background: true });
            return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
          } catch (e) {
            rethrow(e, 'background command');
          }
        }
        try {
          const r = await inst.sandbox.commands.run(command, runOpts(options, inst.config));
          return toComputeResult(r, startedAt);
        } catch (e) {
          if (e instanceof CommandExitError) {
            return { stdout: e.stdout, stderr: e.stderr, exitCode: e.exitCode, durationMs: Date.now() - startedAt };
          }
          rethrow(e, 'command');
        }
      },

      /**
       * `onStdout` / `onStderr` receive the output while the command runs. A command still running
       * when its `timeout` is reached is stopped and reported with exit code 124; one that had
       * already ended keeps its own exit code, however late its result arrives.
       */
      streamCommand: async (inst: PromigenceInstance, command: string, options: RunCommandOptions): Promise<CommandResult> => {
        const startedAt = Date.now();
        let handle: CommandHandle;
        try {
          handle = await inst.sandbox.commands.run(command, {
            ...runOpts(options, inst.config),
            background: true,
            ...(options.onStdout ? { onStdout: options.onStdout } : {}),
            ...(options.onStderr ? { onStderr: options.onStderr } : {}),
          });
        } catch (e) {
          rethrow(e, 'command');
        }
        let timedOut = false;
        let settled = false;
        // At the deadline, the command's own state is asked first: one that has already ended is
        // neither killed nor reported as timed out, even when its result has not arrived yet.
        const atDeadline = async (): Promise<void> => {
          try {
            const status = await inst.client.sandboxes.execs.get(handle.sandboxId, handle.pid);
            if (status.state !== 'running') return;
          } catch {
            // Its state could not be read: it is treated as still running.
          }
          if (settled) return;
          timedOut = true;
          await handle.kill().catch(() => undefined);
        };
        const timer =
          options.timeout === undefined ? undefined : setTimeout(() => void atDeadline(), options.timeout);
        try {
          return toComputeResult(await handle.wait(), startedAt);
        } catch (e) {
          if (e instanceof CommandExitError) {
            const pastTimeout = timedOut || e instanceof CommandTimeoutError;
            return {
              stdout: e.stdout,
              stderr: e.stderr,
              exitCode: pastTimeout ? TIMEOUT_EXIT_CODE : e.exitCode,
              durationMs: Date.now() - startedAt,
            };
          }
          rethrow(e, 'command');
        } finally {
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
        }
      },

      getInfo: async (inst: PromigenceInstance): Promise<InstanceInfo> => {
        let rec: SandboxRecord;
        try {
          rec = await inst.sandbox.getInfo();
        } catch (e) {
          rethrow(e, 'sandbox info');
        }
        return {
          id: inst.sandbox.sandboxId,
          provider: PROVIDER,
          status: rec.state === 'ended' ? 'stopped' : 'running',
          createdAt: createdAtOf(rec),
          // The sandbox's own lifetime, else the config's. When neither names one, your account's
          // default applies and is not known here, so it is NaN: 0 would read as a real lifetime.
          timeout: typeof rec.timeout_ms === 'number' ? rec.timeout_ms : (inst.config.timeout ?? Number.NaN),
          metadata: {
            state: rec.state,
            runId: inst.sandbox.runId,
            snapshot: inst.sandbox.snapshot,
            ...(rec.outcome === undefined ? {} : { outcome: rec.outcome }),
          },
        };
      },

      /**
       * The port's preview URL: an unexpired one already minted for the port is reused, else one is
       * minted with `ports.expose` (its length is the one the sandbox's project or organization
       * chose). Anyone holding the URL reaches the port until it is revoked or the sandbox ends.
       * `protocol` replaces the URL's scheme (`wss` for a WebSocket client).
       */
      getUrl: async (inst: PromigenceInstance, options: { port: number; protocol?: string }): Promise<string> => {
        const { port } = options;
        let url: string;
        try {
          // A URL with under a minute left would die in the caller's hands; mint a fresh one instead.
          const nowNs = (Date.now() + 60_000) * 1_000_000;
          const existing = (await inst.sandbox.ports.list()).find(
            (p) => p.port === port && (p.expires_unix_ns == null || p.expires_unix_ns > nowNs)
          );
          url = (existing ?? (await inst.sandbox.ports.expose(port))).url;
        } catch (e) {
          if (e instanceof PreviewsUnavailableError) {
            throw unsupported(
              `Preview URLs are switched off for this Promigence account, so getUrl() has no URL for port ${port}.`,
              `Ask Promigence to turn previews on for the account, or reach the server from a command in the same sandbox, for example with curl on port ${port}.`
            );
          }
          rethrow(e, `preview URL for port ${port}`);
        }
        return options.protocol ? url.replace(/^[a-z][a-z0-9+.-]*:/i, `${options.protocol.replace(/:$/, '')}:`) : url;
      },

      getInstance: (inst: PromigenceInstance): PromigenceInstance => inst,

      /**
       * Pauses the sandbox: it bills nothing and holds no capacity until `resume()`. Files and
       * memory are kept; background execs (`background: true`) end at the pause.
       */
      pause: async (inst: PromigenceInstance): Promise<void> => {
        try {
          await inst.sandbox.pause();
        } catch (e) {
          rethrow(e, 'sandbox pause');
        }
      },

      resume: async (inst: PromigenceInstance): Promise<void> => {
        try {
          await inst.sandbox.resume();
        } catch (e) {
          rethrow(e, 'sandbox resume');
        }
      },

      pauseCapabilities: promigencePauseCapabilities,

      // 24 h on Dedicated, 1 h on Pay as you go (see metadata.ts).
      lifetime: promigenceLifetimeFor(config),
      commandLimit: promigenceCommandLimit,
      extendLifetime,
      getExpiresAt,

      filesystem: {
        readFile: (inst: PromigenceInstance, path: string): Promise<string> =>
          viaFilesApi(inst, () => inst.sandbox.files.read(path), () => shellFs.readFile(inst, path), `read of ${path}`),
        writeFile: (inst: PromigenceInstance, path: string, content: string): Promise<void> =>
          viaFilesApi(
            inst,
            () => inst.sandbox.files.write(path, content),
            () => shellFs.writeFile(inst, path, content),
            `write of ${path}`
          ),
        mkdir: (inst: PromigenceInstance, path: string): Promise<void> =>
          execOrThrow(inst, `mkdir -p -- "${escapeShellArg(path)}"`, `mkdir of ${path}`),
        readdir: (inst: PromigenceInstance, path: string): Promise<FileEntry[]> =>
          viaFilesApi(
            inst,
            async () => (await inst.sandbox.files.list(path)).map(toFileEntry),
            () => shellFs.readdir(inst, path),
            `listing of ${path}`
          ),
        exists: (inst: PromigenceInstance, path: string): Promise<boolean> =>
          viaFilesApi(inst, () => inst.sandbox.files.exists(path), () => shellFs.exists(inst, path), `check of ${path}`),
        // ComputeSDK's remove takes directories too.
        remove: (inst: PromigenceInstance, path: string): Promise<void> =>
          execOrThrow(inst, `rm -rf -- "${escapeShellArg(path)}"`, `remove of ${path}`),
      },
    },

    snapshot: {
      // The whole sandbox, memory included: a restored sandbox has the files and running processes
      // the source had. Only background execs are ended to take it.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      /**
       * A snapshot of the sandbox as it is now; the sandbox keeps running. Background execs are
       * ended to take it (`metadata.backgroundExecsKilled`). Restore with `create({ snapshotId })`.
       */
      create: async (config: PromigenceConfig, instanceId: string, options?: CreateSnapshotOptions) => {
        const client = clientFor(config);
        let r: SandboxSnapshotResult;
        try {
          r = await client.sandboxes.snapshot(instanceId);
        } catch (e) {
          rethrow(e, 'snapshot create');
        }
        return {
          id: r.snapshot_id,
          provider: PROVIDER,
          createdAt: new Date(),
          metadata: {
            ...(options?.metadata ?? {}),
            ...(options?.name ? { name: options.name } : {}),
            sandboxId: r.sandbox_id,
            tier: r.tier,
            ...(r.alias ? { alias: r.alias } : {}),
            bytes: r.bytes?.allocated,
            backgroundExecsKilled: r.background_execs_killed,
            ...(typeof r.took_ms === 'number' ? { tookMs: r.took_ms } : {}),
          },
        };
      },
      list: async (config: PromigenceConfig, options?: ListSnapshotsOptions) => {
        const limit = snapshotLimit(options?.limit);
        const client = clientFor(config);
        if (limit === 0) return [];
        // Page by page until the limit is reached; with no limit, every page.
        const records: SnapshotRecord[] = [];
        try {
          let cursor: string | null = null;
          do {
            const page = await client.snapshots.listPage({
              ...(limit === undefined ? {} : { limit: limit - records.length }),
              ...(cursor ? { cursor } : {}),
            });
            records.push(...page.items);
            cursor = page.nextCursor;
          } while (cursor && (limit === undefined || records.length < limit));
        } catch (e) {
          rethrow(e, 'snapshot list');
        }
        return (limit === undefined ? records : records.slice(0, limit)).map(toSnapshotInfo);
      },
      delete: async (config: PromigenceConfig, snapshotId: string) => {
        const client = clientFor(config);
        try {
          await client.snapshots.delete(snapshotId);
        } catch (e) {
          if (e instanceof NotFoundError) return;
          rethrow(e, 'snapshot delete');
        }
      },
    },

    template: {
      create: async () => {
        throw unsupported('Promigence has no templates of its own: a template is a snapshot.', TEMPLATE_FIX);
      },
      list: async () => {
        throw unsupported('Promigence has no templates of its own: a template is a snapshot.', TEMPLATE_FIX);
      },
      delete: async () => {
        throw unsupported('Promigence has no templates of its own: a template is a snapshot.', TEMPLATE_FIX);
      },
    },
  },
})(config);

export { PromigenceClient, PromigenceError, Sandbox as PromigenceSandbox } from '@promigence/sdk';
