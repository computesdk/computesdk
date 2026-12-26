/**
 * Sandbox0 provider for ComputeSDK.
 *
 * The provider delegates lifecycle, command, and filesystem operations to the
 * official `sandbox0` JavaScript SDK.
 */

import { randomUUID } from 'node:crypto';

import { APIError, Client } from 'sandbox0';
import type { Sandbox as Sandbox0Sandbox } from 'sandbox0';
import { defineProvider, lifetimeSeconds, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle } from '@computesdk/provider';
import { sandbox0CommandLimit, sandbox0Lifetime, sandbox0PauseCapabilities, sandbox0Sizes } from './metadata';
import type { Sandbox0Config } from './metadata';

export { sandbox0Metadata } from './metadata';
export type { Sandbox0Config } from './metadata';
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
  InstanceInfo,
} from '@computesdk/provider';


interface SandboxObservation {
  client: Client;
  status: string;
  createdAt: Date;
  expiresAt?: Date;
  hardExpiresAt?: Date;
  templateId?: string;
  clusterId?: string | null;
  commandTimeout?: number;
  /** Lifetime (hard TTL) requested at create, in ms; 0 when none (unbounded). */
  lifetimeMs?: number;
}

interface Sandbox0ClaimOptions {
  config?: {
    envVars?: Record<string, string>;
    ttl?: number;
    hardTtl?: number;
    autoResume?: boolean;
  };
  snapshotId?: string;
  memory?: string;
  mounts?: { sandboxvolumeId: string; mountPoint: string }[];
}

const observations = new WeakMap<Sandbox0Sandbox, SandboxObservation>();

function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

function resolveToken(config: Sandbox0Config): string {
  const token = config.token || env('SANDBOX0_TOKEN') || env('SANDBOX0_API_KEY');
  if (!token) {
    throw new Error(
      'Missing Sandbox0 token. Pass sandbox0({ token }) or set SANDBOX0_TOKEN or SANDBOX0_API_KEY.',
    );
  }
  return token;
}

function createClient(config: Sandbox0Config): Client {
  const teamId = config.teamId || env('SANDBOX0_TEAM_ID');
  return new Client({
    token: resolveToken(config),
    baseUrl: config.baseUrl || env('SANDBOX0_BASE_URL'),
    userAgent: '@computesdk/sandbox0',
    ...(teamId ? { headers: { 'X-Team-ID': teamId } } : {}),
  });
}

function resolveTemplate(config: Sandbox0Config, options?: CreateInstanceOptions): string {
  return options?.templateId || config.templateId || env('SANDBOX0_TEMPLATE') || 'coding-agent';
}

function optionalPositiveSeconds(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Sandbox0 ${name} must be a positive number of seconds.`);
  }
  return Math.ceil(value);
}

function normalizeMemory(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error('Sandbox0 memory must be a positive number of MiB.');
    }
    return `${Math.ceil(value)}Mi`;
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  throw new Error('Sandbox0 memory must be a positive number of MiB or a resource quantity.');
}

function buildClaimOptions(
  config: Sandbox0Config,
  options?: CreateInstanceOptions,
): Sandbox0ClaimOptions | undefined {
  const providerOptions = options as Record<string, unknown> | undefined;
  // The unified `timeout` is the sandbox lifetime → both `ttl` and `hardTtl`
  // (seconds). Without it (and without config.ttl/hardTtl) neither is sent:
  // Sandbox0 defaults both to 0 = disabled, so the sandbox runs until deleted.
  // Native ttl/hardTtl provider options still win.
  const timeoutSeconds =
    typeof options?.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout > 0
      ? lifetimeSeconds(options.timeout)
      : undefined;
  const ttl = optionalPositiveSeconds('ttl', providerOptions?.ttl ?? timeoutSeconds ?? config.ttl);
  const hardTtl = optionalPositiveSeconds(
    'hardTtl',
    providerOptions?.hardTtl ?? timeoutSeconds ?? config.hardTtl,
  );
  const autoResume = providerOptions?.autoResume;
  if (autoResume !== undefined && typeof autoResume !== 'boolean') {
    throw new Error('Sandbox0 autoResume must be a boolean.');
  }

  const envVars = { ...config.envs, ...options?.envs };
  const sandboxConfig = {
    ...(Object.keys(envVars).length > 0 ? { envVars } : {}),
    ...(ttl !== undefined ? { ttl } : {}),
    ...(hardTtl !== undefined ? { hardTtl } : {}),
    ...(autoResume !== undefined ? { autoResume } : {}),
  };

  const claimOptions: Sandbox0ClaimOptions = {
    ...(Object.keys(sandboxConfig).length > 0 ? { config: sandboxConfig } : {}),
    ...(options?.snapshotId ? { snapshotId: options.snapshotId } : {}),
    // Unified mounts → claim's [{sandboxvolumeId, mountPoint}] wire shape.
    ...(isUnifiedVolumeMounts(options?.volumes)
      ? {
          mounts: options!.volumes!.map((m) => {
            const ref = resolveVolumeRef(m.volume);
            const sandboxvolumeId = ref.id ?? ref.name;
            if (!sandboxvolumeId) {
              throw new Error('sandbox0 volume mount requires a volume id');
            }
            return { sandboxvolumeId, mountPoint: m.mountPath };
          }),
        }
      : {}),
    ...(
      providerOptions?.memory !== undefined || config.memory !== undefined
        ? { memory: normalizeMemory(providerOptions?.memory ?? config.memory) }
        : {}
    ),
  };

  return Object.keys(claimOptions).length > 0 ? claimOptions : undefined;
}

function observe(
  sandbox: Sandbox0Sandbox,
  observation: Partial<SandboxObservation> & Pick<SandboxObservation, 'client' | 'status' | 'createdAt'>,
): Sandbox0Sandbox {
  observations.set(sandbox, {
    ...observations.get(sandbox),
    ...observation,
  });
  return sandbox;
}

function statusCode(error: unknown): number | undefined {
  if (error instanceof APIError) return error.statusCode;
  if (error && typeof error === 'object' && 'statusCode' in error) {
    const value = (error as { statusCode?: unknown }).statusCode;
    return typeof value === 'number' ? value : undefined;
  }
  return undefined;
}

function isNotFound(error: unknown): boolean {
  return statusCode(error) === 404;
}

function isRetryable(error: unknown): boolean {
  const status = statusCode(error);
  return status === 429 || (status !== undefined && status >= 500 && status <= 599);
}

function isRateLimited(error: unknown): boolean {
  return statusCode(error) === 429;
}

// The contexts API reports "runtime access is not ready for this generation"
// for a short window after a sandbox is claimed — creating the command
// context right away can race the runtime coming up.
function isRuntimeNotReady(error: unknown): boolean {
  return error instanceof Error && /not ready for this generation/i.test(error.message);
}

function retryDelay(error: unknown, attempt: number): number {
  const retryAfter = error instanceof APIError ? error.retryAfter : undefined;
  if (retryAfter !== undefined) {
    return Math.min(retryAfter * 1_000, 2_000);
  }
  return 250 * 2 ** attempt;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function deleteWithRetry(client: Client, sandboxId: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await client.sandboxes.delete(sandboxId);
      return;
    } catch (error) {
      if (isNotFound(error)) return;
      if (!isRetryable(error) || attempt === 2) throw error;
      await sleep(retryDelay(error, attempt));
    }
  }
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('Sandbox0 sandbox creation was aborted.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

function mapStatus(status: string): InstanceInfo['status'] {
  switch (status) {
    case 'starting':
    case 'running':
      return 'running';
    case 'paused':
    case 'terminating':
      return 'stopped';
    default:
      return 'error';
  }
}

function commandTimeoutSeconds(value: number | undefined): number | undefined {
  if (value === undefined || value === 0) return undefined;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('Sandbox0 command timeout must be a non-negative number of milliseconds.');
  }
  return Math.max(1, Math.ceil(value / 1_000));
}

type Sandbox0Context = Awaited<ReturnType<Sandbox0Sandbox['getContext']>>;
type Sandbox0ContextStream = Awaited<ReturnType<Sandbox0Sandbox['connectWsContext']>>;
type Sandbox0StreamDone = Awaited<ReturnType<Sandbox0ContextStream['wait']>>;

interface CapturedCommandOutput {
  stdout: string;
  stderr: string;
}

const commandPollIntervalMs = 100;

class Sandbox0CommandTimeoutError extends Error {
  constructor(timeout: number) {
    super(`Sandbox0 command timed out after ${timeout}ms.`);
    this.name = 'TimeoutError';
  }
}

async function withinCommandDeadline<T>(
  operation: Promise<T>,
  deadline: number | undefined,
  timeout: number | undefined,
): Promise<T> {
  if (deadline === undefined || timeout === undefined) return operation;

  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Sandbox0CommandTimeoutError(timeout);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Sandbox0CommandTimeoutError(timeout)),
          remaining,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function captureContextOutput(
  stream: Sandbox0ContextStream,
  output: CapturedCommandOutput,
): Promise<void> {
  for await (const chunk of stream.outputs()) {
    if (chunk.source === 'stderr') {
      output.stderr += chunk.data;
    } else {
      output.stdout += chunk.data;
    }
  }
}

async function observeCommandCompletion(
  sandbox: Sandbox0Sandbox,
  contextId: string,
  deadline: number | undefined,
  timeout: number | undefined,
): Promise<{
  context?: Sandbox0Context;
  terminal?: Sandbox0StreamDone;
  output: CapturedCommandOutput;
}> {
  const output: CapturedCommandOutput = { stdout: '', stderr: '' };
  let terminal: Sandbox0StreamDone | undefined;
  let stream: Sandbox0ContextStream | undefined;

  try {
    stream = await withinCommandDeadline(
      sandbox.connectWsContext(contextId),
      deadline,
      timeout,
    );
    const outputTask = captureContextOutput(stream, output).catch(() => undefined);
    terminal = await withinCommandDeadline(stream.wait(), deadline, timeout);
    await outputTask;
  } catch (error) {
    if (error instanceof Sandbox0CommandTimeoutError) throw error;
    // A dropped WebSocket must not lose the command. Fall back to the Context API.
  } finally {
    stream?.close();
  }

  let context: Sandbox0Context | undefined;
  try {
    context = await withinCommandDeadline(
      sandbox.getContext(contextId),
      deadline,
      timeout,
    );
    while (context.running && terminal?.exitCode === undefined) {
      const delay = deadline === undefined
        ? commandPollIntervalMs
        : Math.min(commandPollIntervalMs, Math.max(1, deadline - Date.now()));
      await sleep(delay);
      context = await withinCommandDeadline(
        sandbox.getContext(contextId),
        deadline,
        timeout,
      );
    }
  } catch (error) {
    // Preserve a completed WebSocket result if the final Context snapshot is unavailable.
    if (
      error instanceof Sandbox0CommandTimeoutError
      || terminal?.exitCode === undefined
    ) {
      throw error;
    }
  }

  return { context, terminal, output };
}

function deleteContextBestEffort(sandbox: Sandbox0Sandbox, contextId: string): void {
  void sandbox.deleteContext(contextId).catch(() => undefined);
}

async function createSandbox(config: Sandbox0Config, options?: CreateInstanceOptions) {
  throwIfAborted(options?.signal);
  const client = createClient(config);
  const template = resolveTemplate(config, options);
  const claimOptions = buildClaimOptions(config, options);
  const sandbox = claimOptions
    ? await client.sandboxes.claim(template, claimOptions)
    : await client.sandboxes.claim(template);

  if (options?.signal?.aborted) {
    await deleteWithRetry(client, sandbox.id).catch(() => undefined);
    throw abortError(options.signal);
  }

  observe(sandbox, {
    client,
    status: sandbox.status || 'running',
    createdAt: new Date(),
    templateId: sandbox.template || template,
    clusterId: sandbox.clusterId,
    commandTimeout: config.commandTimeout,
    lifetimeMs: (claimOptions?.config?.hardTtl ?? 0) * 1000,
  });
  return { instance: sandbox, instanceId: sandbox.id };
}

const _provider = defineProvider<Sandbox0Sandbox, Sandbox0Config>({
  name: 'sandbox0',
  sizes: sandbox0Sizes,
  methods: {
    instances: {
      lifetime: sandbox0Lifetime,
      commandLimit: sandbox0CommandLimit,
      create: createSandbox,

      getById: async (config, sandboxId) => {
        const client = createClient(config);
        try {
          const details = await client.sandboxes.get(sandboxId);
          const sandbox = client.sandbox(sandboxId);
          observe(sandbox, {
            client,
            status: details.status,
            createdAt: details.createdAt,
            expiresAt: details.expiresAt,
            hardExpiresAt: details.hardExpiresAt,
            templateId: details.templateId,
            commandTimeout: config.commandTimeout,
          });
          return { instance: sandbox, instanceId: sandboxId };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config) => {
        const client = createClient(config);
        const sandboxes: Array<{ instance: Sandbox0Sandbox; instanceId: string }> = [];
        let offset = 0;

        for (;;) {
          const page = await client.sandboxes.list({ limit: 100, offset });
          for (const summary of page.sandboxes) {
            const sandbox = client.sandbox(summary.id);
            observe(sandbox, {
              client,
              status: summary.status,
              createdAt: summary.createdAt,
              expiresAt: summary.expiresAt,
              hardExpiresAt: summary.hardExpiresAt,
              templateId: summary.templateId,
              clusterId: summary.clusterId,
              commandTimeout: config.commandTimeout,
            });
            sandboxes.push({ instance: sandbox, instanceId: summary.id });
          }

          if (!page.hasMore || page.sandboxes.length === 0) break;
          offset += page.sandboxes.length;
        }
        return sandboxes;
      },

      destroy: async (config, sandboxId) => {
        await deleteWithRetry(createClient(config), sandboxId);
      },

      pauseCapabilities: sandbox0PauseCapabilities,
      pause: async (sandbox) => {
        const current = observations.get(sandbox)!;
        const detail = await current.client.sandboxes.pauseAndWait(sandbox.id);
        current.status = detail.status;
      },
      resume: async (sandbox) => {
        const current = observations.get(sandbox)!;
        const detail = await current.client.sandboxes.resumeAndWait(sandbox.id);
        current.status = detail.status;
        current.expiresAt = detail.expiresAt;
        current.hardExpiresAt = detail.hardExpiresAt;
      },
      // No extendLifetime: refresh "resets both `ttl` and `hard_ttl` (if configured) from the current time"
      // (sandbox0 apispec `SandboxRefreshRequest`, https://sandbox0.ai/docs/sandbox), and neither the docs nor
      // the spec say where a custom `duration` puts the hard deadline. Every sandbox created with `timeout` has
      // one, so its deletion can't be moved `ms` later; `ttl` alone is an auto-pause timer, not a lifetime.

      runCommand: async (
        sandbox,
        command,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        const startedAt = Date.now();
        const timeout = options?.timeout ?? observations.get(sandbox)?.commandTimeout;
        const ttlSec = commandTimeoutSeconds(timeout);
        const deadline = timeout !== undefined && timeout > 0
          ? startedAt + timeout
          : undefined;
        // The WebSocket output stream can drop a contiguous chunk mid-run
        // while still delivering the exit event — and when the Context
        // snapshot is unavailable that partial capture is returned as real
        // output. Redirect to guest files so the command's output never
        // depends on stream fidelity, then read the files back with
        // byte-count verification. Background commands skip the
        // redirect — their output would accumulate in the files forever
        // (and nothing reads them back anyway).
        const base = `/tmp/.sandbox0-exec-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        // The closing paren sits on its own line: a command ending in a
        // comment or heredoc would otherwise swallow `) > ...` into itself.
        const wrapped = options?.background
          ? command
          : `( ${command}\n) > ${base}.out 2> ${base}.err;` +
            ` C=$?;` +
            ` wc -c < ${base}.out > ${base}.outlen 2>/dev/null;` +
            ` wc -c < ${base}.err > ${base}.errlen 2>/dev/null;` +
            ` printf '%s' "$C" > ${base}.code`;

        let started: Awaited<ReturnType<Sandbox0Sandbox['cmd']>>;
        for (let attempt = 0; ; attempt += 1) {
          try {
            started = await sandbox.cmd(wrapped, {
              command: ['sh', '-lc', wrapped],
              wait: false,
              cwd: options?.cwd,
              envVars: options?.env,
              ttlSec,
              // Sandbox0 reaps a context once it goes idle_timeout_sec without
              // process output — a quiet command that only prints its result at
              // the end is killed mid-run and surfaces as exit 0 with empty
              // stdout. runCommand's contract is wait-until-done, so disable
              // the idle reaper (0 disables it); ttlSec bounds the duration.
              idleTimeoutSec: 0,
            });
            break;
          } catch (error) {
            const remaining =
              deadline === undefined ? Number.POSITIVE_INFINITY : deadline - Date.now();
            // Retry only failures that provably happened before the command
            // context was created — runtime-not-ready and 429. A generic 5xx
            // can arrive after cmd() already created the context server-side,
            // so retrying it would run a non-idempotent command twice.
            if (
              (!isRuntimeNotReady(error) && !isRateLimited(error)) ||
              remaining <= 0 ||
              attempt >= 5
            ) {
              throw error;
            }
            await sleep(Math.min(retryDelay(error, attempt), Math.max(1, remaining)));
          }
        }
        if (options?.background) {
          return {
            stdout: started.stdout || '',
            stderr: started.stderr || '',
            exitCode: 0,
            durationMs: Date.now() - startedAt,
          };
        }

        try {
          const completed = await observeCommandCompletion(
            sandbox,
            started.contextId,
            deadline,
            timeout,
          );

          const readViaCommand = async (script: string): Promise<string> => {
            const s = await sandbox.cmd(script, {
              command: ['sh', '-lc', script],
              wait: false,
              ttlSec: 60,
              // Same idle-reaper guard as the main command above.
              idleTimeoutSec: 0,
            });
            try {
              const done = await observeCommandCompletion(
                sandbox,
                s.contextId,
                Date.now() + 60_000,
                60_000,
              );
              return done.context?.stdout ?? done.output.stdout;
            } finally {
              deleteContextBestEffort(sandbox, s.contextId);
            }
          };
          const readVerified = async (path: string, lenPath: string): Promise<string> => {
            const expected = Number.parseInt(
              (await readViaCommand(`cat ${lenPath} 2>/dev/null`)).trim(),
              10,
            );
            const first = await readViaCommand(`cat ${path}`);
            if (Number.isNaN(expected) || Buffer.byteLength(first) === expected) return first;
            const second = await readViaCommand(`cat ${path}`);
            return Buffer.byteLength(second) >= Buffer.byteLength(first) ? second : first;
          };

          const readDirect = async (): Promise<[string, string, string] | undefined> => {
            const decoder = new TextDecoder();
            const read = (suffix: string) => sandbox.readFile(`${base}.${suffix}`);
            try {
              const [out, err, outLen, errLen, code] = await withinCommandDeadline(
                Promise.all([read('out'), read('err'), read('outlen'), read('errlen'), read('code')]),
                deadline,
                timeout,
              );
              const expected = (bytes: Uint8Array) =>
                Number.parseInt(decoder.decode(bytes).trim(), 10);
              if (out.byteLength !== expected(outLen) || err.byteLength !== expected(errLen)) {
                return undefined;
              }
              return [decoder.decode(out), decoder.decode(err), decoder.decode(code)];
            } catch (error) {
              if (error instanceof Sandbox0CommandTimeoutError) throw error;
              return undefined;
            }
          };

          let stdout: string;
          let stderr: string;
          let codeText: string;
          // Read the capture files over the file API in one parallel round
          // trip; fall back to byte-verified reads through commands if the
          // file API fails or returns a short read.
          const direct = await readDirect();
          if (direct) {
            [stdout, stderr, codeText] = direct;
            void readViaCommand(
              `rm -f ${base}.out ${base}.err ${base}.outlen ${base}.errlen ${base}.code`,
            ).catch(() => undefined);
          } else {
            try {
              stdout = await readVerified(`${base}.out`, `${base}.outlen`);
              stderr = await readVerified(`${base}.err`, `${base}.errlen`);
              codeText = await readViaCommand(`cat ${base}.code 2>/dev/null`).catch(() => '');
            } finally {
              await readViaCommand(
                `rm -f ${base}.out ${base}.err ${base}.outlen ${base}.errlen ${base}.code`,
              ).catch(() => undefined);
            }
          }

          const fileExit = Number.parseInt(codeText.trim(), 10);
          return {
            stdout,
            stderr,
            exitCode: Number.isInteger(fileExit)
              ? fileExit
              : (completed.context?.exitCode ?? completed.terminal?.exitCode ?? 1),
            durationMs: Date.now() - startedAt,
          };
        } catch (error) {
          deleteContextBestEffort(sandbox, started.contextId);
          throw error;
        }
      },

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        const observation = observations.get(sandbox);
        const status = observation?.status || sandbox.status;
        return {
          id: sandbox.id,
          provider: 'sandbox0',
          status: mapStatus(status),
          createdAt: observation?.createdAt || new Date(),
          timeout: observation?.lifetimeMs ?? 0,
          metadata: {
            sandbox0Status: status,
            templateId: observation?.templateId || sandbox.template || undefined,
            clusterId: observation?.clusterId ?? sandbox.clusterId,
            expiresAt: observation?.expiresAt,
            hardExpiresAt: observation?.hardExpiresAt,
          },
        };
      },

      getUrl: async (sandbox, options): Promise<string> => {
        const response = await sandbox.getServices();
        const service = response.services.find(
          (candidate) => candidate.port === options.port && candidate.publicUrl,
        );
        if (!service?.publicUrl) {
          throw new Error(
            `Sandbox0 has no public service configured for port ${options.port}. ` +
              'Configure a public Sandbox0 service before calling getUrl().',
          );
        }
        if (!options.protocol) return service.publicUrl;
        const url = new URL(service.publicUrl);
        url.protocol = `${options.protocol.replace(/:$/, '')}:`;
        return url.toString();
      },

      filesystem: {
        readFile: async (sandbox, path): Promise<string> => {
          const data = await sandbox.readFile(path);
          return new TextDecoder().decode(data);
        },
        writeFile: async (sandbox, path, content): Promise<void> => {
          await sandbox.writeFile(path, content);
        },
        mkdir: async (sandbox, path): Promise<void> => {
          await sandbox.mkdir(path, true);
        },
        readdir: async (sandbox, path): Promise<FileEntry[]> => {
          const entries = await sandbox.listFiles(path);
          return entries.map((entry) => ({
            name: entry.name || entry.path?.split('/').filter(Boolean).pop() || '',
            type: entry.type === 'dir' ? 'directory' as const : 'file' as const,
            size: entry.size,
            modified: entry.modTime,
          }));
        },
        exists: async (sandbox, path): Promise<boolean> => {
          try {
            await sandbox.statFile(path);
            return true;
          } catch (error) {
            if (isNotFound(error)) return false;
            throw error;
          }
        },
        remove: async (sandbox, path): Promise<void> => {
          try {
            await sandbox.deleteFile(path);
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        },
      },

      getInstance: (sandbox): Sandbox0Sandbox => sandbox,
    },

    volume: {
      create: async (config: Sandbox0Config, _options) => {
        const client = createClient(config);
        const volume = await client.volumes.create({ backend: 's0fs' as any, accessMode: 'RWO' as any });
        return { id: volume.id, native: volume };
      },
      get: async (config: Sandbox0Config, id: string) => {
        const client = createClient(config);
        try {
          const volume = await client.volumes.get(id);
          return { id: volume.id, native: volume };
        } catch { return null; }
      },
      list: async (config: Sandbox0Config) => {
        const client = createClient(config);
        const volumes = await client.volumes.list();
        return (volumes ?? []).map((v) => ({ id: v.id, native: v }));
      },
      delete: async (config: Sandbox0Config, id: string) => {
        const client = createClient(config);
        await withVolumeSettle(() => client.volumes.delete(id, { force: true }));
      },
    }
  },
});

export const sandbox0 = (config: Sandbox0Config = {}) => _provider(config);
export type { Sandbox0Sandbox };
