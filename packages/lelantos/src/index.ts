/**
 * Lelantos Provider - Factory-based Implementation
 *
 * Forked from @computesdk/e2b. Lelantos is an E2B-API-compatible Firecracker
 * microVM sandbox platform (EU-native, Hetzner bare-metal), so it wraps the same
 * `e2b` npm SDK — but pointed at a lelantos control plane via `domain` / `apiUrl`.
 *
 * Three things make this distinct from stock @computesdk/e2b:
 *   1. Dual-key resolution: LELANTOS_API_KEY → E2B_API_KEY, accepts lel_/e2b_.
 *      Native `lel_<hex>` keys are re-prefixed to their `e2b_<hex>` alias before
 *      reaching the e2b SDK, which validates the key format client-side
 *      (`^e2b_[0-9a-f]+$`) since v2.27; the lelantos control plane canonicalizes
 *      the alias back, so both forms resolve to the same stored key.
 *   2. `domain` / `apiUrl` are threaded into EVERY e2b SDK call (create/connect/
 *      list/kill/snapshot/template) — stock @computesdk/e2b only forwards them to
 *      `create`, leaving lifecycle calls pointed at api.e2b.app.
 *   3. `domain` defaults to `lelantos.ai`, so the provider works out of the box
 *      without any environment configuration beyond the API key.
 */

import { Sandbox as E2BSandbox, CommandExitError } from 'e2b';
import { defineProvider, escapeShellArg, TIMEOUT_EXIT_CODE } from '@computesdk/provider';

import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, InstanceSizeClass, RunCommandOptions } from '@computesdk/provider';

type E2BExecutionResult = { stdout?: string; stderr?: string; exitCode?: number };

/**
 * The e2b SDK's `timeoutMs` only closes the output stream; envd leaves the command running. A
 * command with a timeout therefore runs under `timeout -s KILL`, which kills its whole process
 * group in the box, and the stream gets this much longer so the kill decides the result.
 */
const EXEC_STREAM_MARGIN_MS = 30_000;

function withKillDeadline(command: string, timeoutMs: number): string {
  const inner = `/bin/bash -c "${escapeShellArg(command)}"`;
  return `if command -v timeout >/dev/null 2>&1; then timeout -s KILL ${Math.max(1, Math.ceil(timeoutMs / 1000))} ${inner}; else ${inner}; fi`;
}

/** Drains an E2B-compatible paginator (`hasNext` / `nextItems`) into one list. */
async function drain<T>(paginator: { hasNext: boolean; nextItems: () => Promise<T[]> }): Promise<T[]> {
  const items: T[] = [];
  while (paginator.hasNext) items.push(...await paginator.nextItems());
  return items;
}

/**
 * A genuine non-zero command exit carries a structured result. The e2b SDK
 * throws `CommandExitError` (which IS the CommandResult — exitCode/stdout/stderr
 * getters), but older paths / mocks may instead attach an `.result` object. This
 * matches BOTH shapes without depending on the concrete class identity (robust
 * across e2b minor versions and against the vitest mock).
 */
function asCommandExit(error: unknown): { stdout: string; stderr: string; exitCode: number } | null {
  if (error instanceof CommandExitError) {
    return {
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      exitCode: typeof error.exitCode === 'number' ? error.exitCode : 1,
    };
  }
  // Duck-typed fallback: an error that itself exposes a numeric exitCode and the
  // CommandResult fields (covers any e2b build that names the class differently
  // or the structured-result test mock).
  const e = error as { exitCode?: unknown; stdout?: unknown; stderr?: unknown; result?: E2BExecutionResult };
  if (e && typeof e.exitCode === 'number' && (typeof e.stdout === 'string' || typeof e.stderr === 'string')) {
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
      exitCode: e.exitCode,
    };
  }
  // Legacy shape: error.result = { stdout, stderr, exitCode }.
  const result = e?.result;
  if (result && typeof result.exitCode === 'number') {
    return {
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      exitCode: result.exitCode,
    };
  }
  return null;
}

/**
 * Undici reports network failures as a bare `fetch failed` with the real
 * reason (ECONNREFUSED, ENOTFOUND, TLS errors, …) on `error.cause`, so append it.
 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (!cause) return error.message;
  const code = (cause as { code?: unknown }).code;
  // Happy-eyeballs failures arrive as an AggregateError with an empty message.
  const inner = (cause as { errors?: unknown }).errors;
  const causeMessage = Array.isArray(inner) && inner.length > 0
    ? inner.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
    : cause instanceof Error ? cause.message : String(cause);
  const detail = typeof code === 'string' && !causeMessage.includes(code) ? `${code}: ${causeMessage}` : causeMessage;
  return detail && !error.message.includes(detail) ? `${error.message} (${detail})` : error.message;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type E2BFileEntry = {
  name: string;
  isDir?: boolean;
  isDirectory?: boolean;
  size?: number;
  lastModified?: string | number | Date;
};
type E2BSnapshotResult = string | { snapshotId?: string; id?: string; templateId?: string };
type SnapshotCapableE2BSandbox = E2BSandbox & {
  createSnapshot: (options?: { name?: string }) => Promise<E2BSnapshotResult>;
};
type E2BSandboxStatics = typeof E2BSandbox & {
  listTemplates?: (options: { apiKey?: string; domain?: string; apiUrl?: string }) => Promise<unknown[]>;
  deleteTemplate?: (snapshotId: string, options: { apiKey?: string; domain?: string; apiUrl?: string }) => Promise<unknown>;
};

export interface LelantosConfig {
  /** Template to boot per standard `sizeClass`. The template fixes CPU and memory, so build one per size. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /**
   * Lelantos API key. Accepts the `lel_…` form OR the `e2b_…` form of a
   * lelantos key (a native `lel_<hex>` key is transparently presented to the
   * e2b SDK as its `e2b_<hex>` alias). If not provided, falls back to the
   * `LELANTOS_API_KEY` environment variable, then `E2B_API_KEY`.
   */
  apiKey?: string;
  /**
   * Lelantos control-plane + sandbox domain, e.g. `'lelantos.ai'`. The e2b SDK
   * derives the control-plane URL as `https://api.${domain}` and the sandbox
   * preview host as `{port}-{sandboxId}.${domain}`. If not provided, falls back
   * to the `LELANTOS_DOMAIN` then `E2B_DOMAIN` environment variable, then
   * defaults to `'lelantos.ai'`.
   */
  domain?: string;
  /**
   * Explicit control-plane URL override (e.g. a non-`api.` host or a port).
   * Takes precedence over `domain`-derived URLs for control-plane calls. Falls
   * back to `LELANTOS_API_URL` then `E2B_API_URL`.
   */
  apiUrl?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
}

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

/**
 * Lelantos API keys are `lel_` + lowercase hex. The e2b SDK validates the key
 * format CLIENT-SIDE (`^e2b_[0-9a-f]+$`) since v2.27 — before any request is
 * made — so the native `lel_` form must be re-prefixed to its `e2b_` alias
 * here. The lelantos control plane canonicalizes `e2b_<body>` back to
 * `lel_<body>` (body unchanged) when verifying, so both forms resolve to the
 * same stored key. Keys that don't match the strict `lel_<hex>` shape are
 * passed through unchanged.
 */
const LEL_KEY_PATTERN = /^lel_([0-9a-f]+)$/;
function normalizeApiKey(key: string): string {
  const match = LEL_KEY_PATTERN.exec(key);
  return match ? `e2b_${match[1]}` : key;
}

/** Resolve the API key, falling back LELANTOS_API_KEY → E2B_API_KEY. */
function resolveApiKey(config: LelantosConfig): string {
  return normalizeApiKey(config.apiKey || env('LELANTOS_API_KEY') || env('E2B_API_KEY') || '');
}

/** The control-plane + sandbox domain used when none is configured. */
const DEFAULT_DOMAIN = 'lelantos.ai';

/**
 * Resolve the domain, falling back LELANTOS_DOMAIN → E2B_DOMAIN →
 * `'lelantos.ai'`. Without the default, the e2b SDK would silently fall back
 * to its own api.e2b.app and every call would fail authentication.
 */
function resolveDomain(config: LelantosConfig): string {
  return config.domain || env('LELANTOS_DOMAIN') || env('E2B_DOMAIN') || DEFAULT_DOMAIN;
}

/** Resolve the explicit control-plane URL, falling back LELANTOS_API_URL → E2B_API_URL. */
function resolveApiUrl(config: LelantosConfig): string | undefined {
  return config.apiUrl || env('LELANTOS_API_URL') || env('E2B_API_URL');
}

/**
 * The connection options threaded into EVERY e2b SDK call (create/connect/list/
 * kill/snapshot/template). This is the must-fix vs. stock @computesdk/e2b, which
 * only forwards `domain` to `create` — leaving lifecycle calls pointed at
 * api.e2b.app. Undefined values are omitted so the SDK's own env-var fallbacks
 * still apply.
 */
function connectOpts(config: LelantosConfig): Record<string, any> {
  const opts: Record<string, any> = { apiKey: resolveApiKey(config) };
  const domain = resolveDomain(config);
  const apiUrl = resolveApiUrl(config);
  if (domain) opts.domain = domain;
  if (apiUrl) opts.apiUrl = apiUrl;
  return opts;
}

export const lelantos = defineProvider<E2BSandbox, LelantosConfig>({
  name: 'lelantos',
  sizes: (config, profile, options) => {
    if (options?.templateId !== undefined || options?.snapshotId !== undefined) {
      return { status: 'unsupported', reason: 'A Lelantos template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.' };
    }
    const templateId = config.sizeTemplates?.[profile.sizeClass];
    if (typeof templateId !== 'string' || !templateId.trim()) {
      return { status: 'unconfigured', reason: `Lelantos fixes CPU and memory per template; build one at ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB and set sizeTemplates.${profile.sizeClass}.` };
    }
    return { status: 'supported', nativeOptions: { templateId } };
  },
  methods: {
    instances: {
      create: async (config: LelantosConfig, options?: CreateInstanceOptions) => {
        const apiKey = resolveApiKey(config);

        if (!apiKey) {
          throw new Error(`Missing Lelantos API key. Provide 'apiKey' in config or set LELANTOS_API_KEY (or E2B_API_KEY) environment variable.`);
        }

        // NOTE: stock @computesdk/e2b throws here unless the key starts with
        // 'e2b_'. Lelantos issues 'lel_…' keys (and accepts the 'e2b_…' form of
        // a lelantos key) — resolveApiKey already re-prefixed the native lel_
        // form to its e2b_ alias, so no prefix check is needed here.

        const timeout = options?.timeout ?? config.timeout ?? 300000;

        try {
          let sandbox: E2BSandbox;
          let sandboxId: string;

          const {
            timeout: _timeout, envs, name: _name, metadata, templateId, snapshotId,
            sandboxId: _sandboxId, namespace: _namespace, directory: _directory, ...providerOptions
          } = options || {};

          // Per-call provider options are spread FIRST so the resolved
          // connection parameters (apiKey/domain/apiUrl) and the explicit
          // create fields below cannot be overridden by a caller passing e.g.
          // `apiKey`/`domain`/`apiUrl` through options.
          const createOpts: Record<string, any> = {
            ...providerOptions,
            ...connectOpts(config),
            timeoutMs: timeout,
            envs,
            metadata,
          };

          const templateOrSnapshot = templateId || snapshotId;
          if (templateOrSnapshot) {
            sandbox = await E2BSandbox.create(templateOrSnapshot, createOpts);
          } else {
            sandbox = await E2BSandbox.create(createOpts);
          }
          if (!sandbox.sandboxId) throw new Error('Lelantos create() returned sandbox without an ID');
          sandboxId = sandbox.sandboxId;

          return { instance: sandbox, instanceId: sandboxId };
        } catch (error) {
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('API key')) {
              throw new Error(`Lelantos authentication failed. Please check your LELANTOS_API_KEY (or E2B_API_KEY) environment variable.`);
            }
            if (error.message.includes('quota') || error.message.includes('limit')) {
              throw new Error(`Lelantos quota exceeded. Please check your usage at https://lelantos.ai/`);
            }
          }
          throw new Error(`Failed to create Lelantos sandbox: ${describeError(error)}`);
        }
      },

      getById: async (config: LelantosConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectOpts(config));
          return { instance: sandbox, instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (config: LelantosConfig) => {
        try {
          // E2B-compatible listing paginates; read every page, not just the first.
          const items = await drain(E2BSandbox.list(connectOpts(config)));
          return items.map((sandbox) => {
            const listedSandbox = sandbox as unknown as E2BSandbox & { id?: string; sandboxId?: string };
            const sandboxId = listedSandbox.id || listedSandbox.sandboxId || 'lelantos-unknown';
            return { instance: listedSandbox, instanceId: sandboxId };
          });
        } catch { return []; }
      },

      destroy: async (config: LelantosConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectOpts(config));
          await sandbox.kill();
        } catch { /* already destroyed */ }
      },

      runCommand: async (sandbox: E2BSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();

        let fullCommand = command;
        if (options?.env && Object.keys(options.env).length > 0) {
          const envPrefix = Object.entries(options.env).map(([k, v]) => {
            // Env var NAMES are interpolated raw into the shell command, so an
            // attacker-controlled key (e.g. `FOO; rm -rf /`) would inject and
            // run inside the sandbox. Names that aren't POSIX shell identifiers
            // can't be exported by the shell anyway, so reject them outright.
            // Values are still shell-escaped below.
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) {
              throw new Error(`Invalid environment variable name: ${JSON.stringify(k)}. Names must match /^[a-zA-Z_][a-zA-Z0-9_]*$/.`);
            }
            return `${k}="${escapeShellArg(String(v))}"`;
          }).join(' ');
          fullCommand = `${envPrefix} ${fullCommand}`;
        }
        if (options?.cwd) fullCommand = `cd "${escapeShellArg(options.cwd)}" && ${fullCommand}`;
        if (options?.background) fullCommand = `nohup ${fullCommand} > /dev/null 2>&1 &`;
        const timeoutMs = options?.timeout && !options.background ? options.timeout : undefined;
        if (timeoutMs) fullCommand = withKillDeadline(fullCommand, timeoutMs);
        // `timeout -s KILL` exits 137 at the deadline (124 without -s KILL): report both as 124.
        const exitCodeOf = (exitCode: number) =>
          timeoutMs && (exitCode === 137 || exitCode === TIMEOUT_EXIT_CODE) && Date.now() - startTime >= timeoutMs ? TIMEOUT_EXIT_CODE : exitCode;

        // Bounded retry ONLY for transient infrastructure errors (e.g. envd
        // cold-start on a freshly created sandbox, where the first exec races the
        // in-guest daemon coming up). A genuine non-zero command exit is a valid
        // result and is returned immediately — never retried, never masked as 127.
        const MAX_ATTEMPTS = 3;
        const BACKOFF_MS = 1000;
        let lastError: unknown;

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          try {
            // 0 (none) without a timeout: the e2b SDK otherwise closes every command's stream at 60 s.
            const execution = await sandbox.commands.run(fullCommand, { timeoutMs: timeoutMs ? timeoutMs + EXEC_STREAM_MARGIN_MS : 0 });
            return { stdout: execution.stdout, stderr: execution.stderr, exitCode: exitCodeOf(execution.exitCode), durationMs: Date.now() - startTime };
          } catch (error) {
            // (1) Real command exit (ran, exited non-zero): surface the REAL
            // exitCode + stderr immediately. NOT an infra error, do not retry.
            const exit = asCommandExit(error);
            if (exit) {
              return { stdout: exit.stdout, stderr: exit.stderr, exitCode: exitCodeOf(exit.exitCode), durationMs: Date.now() - startTime };
            }

            // The stream outlived the command's deadline (the in-box kill has fired): report it
            // as a shell timeout does (124), never retry it.
            if (timeoutMs && (error as { name?: unknown })?.name === 'TimeoutError') {
              return { stdout: '', stderr: describeError(error), exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startTime };
            }

            // (2) Infrastructure / connection / not-ready error. Retry with
            // bounded backoff before giving up.
            lastError = error;
            if (attempt < MAX_ATTEMPTS) {
              await sleep(BACKOFF_MS);
              continue;
            }
          }
        }

        // (3) Still failing after retries: SURFACE the real error message in
        // stderr with a non-zero exit code, instead of a silent fake 127.
        const message = describeError(lastError);
        return { stdout: '', stderr: message, exitCode: 1, durationMs: Date.now() - startTime };
      },

      getInfo: async (sandbox: E2BSandbox): Promise<InstanceInfo> => {
        // The sandbox's own start and end times give its lifetime; 0 when they can't be read.
        const info = await sandbox.getInfo?.().catch(() => undefined);
        return {
          id: sandbox.sandboxId || 'lelantos-unknown',
          provider: 'lelantos',
          status: info?.state === 'paused' ? 'stopped' : 'running',
          createdAt: info?.startedAt ?? new Date(),
          timeout: info?.endAt && info.startedAt ? Math.max(0, info.endAt.getTime() - info.startedAt.getTime()) : 0,
          metadata: { lelantosSandboxId: sandbox.sandboxId }
        };
      },

      getUrl: async (sandbox: E2BSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        try {
          const host = sandbox.getHost(options.port);
          const protocol = options.protocol || 'https';
          return `${protocol}://${host}`;
        } catch (error) {
          throw new Error(`Failed to get Lelantos host for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      filesystem: {
        readFile: async (sandbox: E2BSandbox, path: string): Promise<string> => sandbox.files.read(path),
        writeFile: async (sandbox: E2BSandbox, path: string, content: string): Promise<void> => { await sandbox.files.write(path, content); },
        mkdir: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.makeDir(path); },
        readdir: async (sandbox: E2BSandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(path);
          return entries.map((entry: E2BFileEntry) => ({
            name: entry.name,
            type: (entry.isDir || entry.isDirectory) ? 'directory' as const : 'file' as const,
            size: entry.size || 0,
            modified: new Date(entry.lastModified || Date.now())
          }));
        },
        exists: async (sandbox: E2BSandbox, path: string): Promise<boolean> => sandbox.files.exists(path),
        remove: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.remove(path); }
      },

      // UNKNOWN: no maximum is declared. The 24-hour limit in the e2b SDK docs is E2B's plan limit, not
      // Lelantos's, and Lelantos publishes no limit (lelantos.ai answered 404 on every page, 2026-12-16).
      // Settled by a published sandbox time limit from Lelantos (docs or support@), including whether
      // `timeoutMs` has a cap and whether `setTimeout` renews a window or extends one total cap.
      lifetime: { unknown: true, defaultMs: 300_000 },
      // setTimeout makes the sandbox expire `ms` from now (the SDK rounds up to whole seconds).
      extendLifetime: async (sandbox: E2BSandbox, ms: number): Promise<void> => {
        await sandbox.setTimeout(ms);
      },

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },

    snapshot: {
      create: async (config: LelantosConfig, sandboxId: string, options?: { name?: string }) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectOpts(config));
          const snapshotSandbox = sandbox as SnapshotCapableE2BSandbox;
          const snapshotResult = await snapshotSandbox.createSnapshot({ name: options?.name });
          const snapshotId = typeof snapshotResult === 'string'
            ? snapshotResult
            : (() => {
                const r = snapshotResult as { snapshotId?: string; id?: string; templateId?: string };
                return r.snapshotId || r.id || r.templateId;
              })();
          // The provider contract requires a non-empty `id`. If the e2b SDK
          // returned an unexpected snapshot shape, fail loudly rather than
          // handing downstream consumers `{ id: undefined }`.
          if (!snapshotId) {
            throw new Error(`Lelantos createSnapshot() returned no snapshot ID (got ${JSON.stringify(snapshotResult)}).`);
          }
          return { id: snapshotId, provider: 'lelantos', createdAt: new Date(), metadata: { name: options?.name } };
        } catch (error) {
          throw new Error(`Failed to create Lelantos snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      list: async (config: LelantosConfig) => {
        try {
          const e2bStatic = E2BSandbox as E2BSandboxStatics;
          if (typeof e2bStatic.listTemplates === 'function') {
            return await e2bStatic.listTemplates(connectOpts(config));
          }
          return [];
        } catch { return []; }
      },
      delete: async (config: LelantosConfig, snapshotId: string) => {
        try {
          const e2bStatic = E2BSandbox as E2BSandboxStatics;
          if (typeof e2bStatic.deleteTemplate === 'function') {
            await e2bStatic.deleteTemplate(snapshotId, connectOpts(config));
          }
        } catch { /* ignore */ }
      }
    },

    template: {
      create: async (_config: LelantosConfig, _options: { name: string }) => {
        throw new Error('To create a template in Lelantos, create a snapshot from a running sandbox using snapshot.create(), or use the E2B-compatible template build protocol / CLI to build from a Dockerfile.');
      },
      list: async (config: LelantosConfig) => {
        try {
          const e2bStatic = E2BSandbox as E2BSandboxStatics;
          if (typeof e2bStatic.listTemplates === 'function') return await e2bStatic.listTemplates(connectOpts(config));
          return [];
        } catch { return []; }
      },
      delete: async (config: LelantosConfig, templateId: string) => {
        try {
          const e2bStatic = E2BSandbox as E2BSandboxStatics;
          if (typeof e2bStatic.deleteTemplate === 'function') await e2bStatic.deleteTemplate(templateId, connectOpts(config));
        } catch { /* ignore */ }
      }
    }
  }
});

export type { Sandbox as E2BSandbox } from 'e2b';
