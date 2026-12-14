/**
 * Run Cloud provider for ComputeSDK.
 *
 * Maps ComputeSDK's sandbox interface to the official `@run-cloud/sdk`
 * Firecracker microVM API.
 */

import { Client, RunCloudError } from '@run-cloud/sdk';
import type {
  Sandbox as NativeSandbox,
  SandboxTunnel as NativeTunnel,
  Snapshot as NativeSnapshot,
} from '@run-cloud/sdk';
import { defineProvider, escapeShellArg } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  ListSnapshotsOptions,
  RunCommandOptions,
  InstanceInfo,
} from '@computesdk/provider';

const DEFAULT_IMAGE = 'runcloud/agent-base';
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
/** Run Cloud's lifetime when `timeoutSeconds` is unset (`CreateSandboxOptions.timeoutSeconds`: "Defaults to 300"). */
const DEFAULT_LIFETIME_MS = 300_000;
/** Ceiling of one `timeoutSeconds` value ("ceiling 24h"); `setTimeout` can restart it again later. */
const MAX_TIMEOUT_SECONDS = 86_400;
const DEFAULT_TUNNEL_TTL_SECONDS = 3_600;
/**
 * create() can return a sandbox still in `building_image`; every other
 * operation rejects it with `4409: sandbox is building_image, not running`
 * until the image is ready, so creates poll for `running` first.
 */
const SANDBOX_READY_TIMEOUT_MS = 600_000;
const SANDBOX_READY_POLL_MS = 1_000;
const SANDBOX_TERMINAL_STATES = new Set([
  'interrupted',
  'failed',
  'destroyed',
]);
/** Refresh a cached tunnel slightly before it expires. */
const TUNNEL_REFRESH_MARGIN_MS = 30_000;
/**
 * The exec stream rejects command frames somewhere between 128 KB and 200 KB,
 * so longer commands are staged as a script through the file API first.
 */
const MAX_INLINE_COMMAND_BYTES = 96 * 1024;

export interface RunCloudConfig {
  /** API key. Falls back to RUN_CLOUD_API_KEY, then RUN_CLOUD_API_TOKEN. */
  apiKey?: string;
  /** API origin. Falls back to RUN_CLOUD_API_URL, then https://api.run.cloud. */
  apiUrl?: string;
  /** Custom fetch implementation, useful in proxies and tests. */
  fetch?: typeof fetch;
  /** Default OCI image registered with Run Cloud. */
  image?: string;
  /** Default vCPU allocation. Fractional values are supported. */
  cpu?: number;
  /** Default memory allocation in MiB. */
  memory?: number;
  /** Default writable disk quota in GiB. */
  disk?: number;
  /** Default automatic idle-pause delay in seconds. Set 0 to disable. */
  idlePauseSeconds?: number;
  /** Default sandbox lifetime in milliseconds. Set 0 to disable. */
  timeout?: number;
  /** Destroy at the lifetime deadline instead of keeping a resumable sandbox. */
  onTimeout?: 'destroy';
  /** Default region. */
  region?: string;
  /** Default organization ID. */
  orgId?: string;
  /** Default command timeout in milliseconds. */
  commandTimeout?: number;
  /** Lifetime of public port URLs in seconds. Defaults to one hour. */
  tunnelTtlSeconds?: number;
}

/**
 * Native Run Cloud handle returned by `sandbox.getInstance()`.
 *
 * The official SDK models sandboxes as records plus methods on `Client`, so
 * the handle keeps both together and refreshes `sandbox` in `getInfo()`.
 */
export interface RunCloudSandbox {
  readonly client: Client;
  sandbox: NativeSandbox;
  readonly commandTimeout: number;
  readonly getTunnelUrl: (port: number) => Promise<string>;
}

export interface RunCloudSnapshot {
  id: string;
  provider: 'run-cloud';
  createdAt: Date;
  metadata: Record<string, unknown>;
}

function env(name: string): string | undefined {
  const value = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return value && value.trim() ? value.trim() : undefined;
}

function resolveApiKey(config: RunCloudConfig): string {
  const apiKey =
    config.apiKey ||
    env('RUN_CLOUD_API_KEY') ||
    env('RUN_CLOUD_API_TOKEN');
  if (!apiKey) {
    throw new Error(
      'Missing Run Cloud API key. Pass runCloud({ apiKey }) or set ' +
        'RUN_CLOUD_API_KEY (RUN_CLOUD_API_TOKEN is also supported).',
    );
  }
  return apiKey;
}

function createClient(config: RunCloudConfig): Client {
  return new Client({
    apiKey: resolveApiKey(config),
    apiUrl: config.apiUrl || env('RUN_CLOUD_API_URL'),
    fetch: config.fetch,
  });
}

function resolveTunnelTtlSeconds(config: RunCloudConfig): number {
  const ttlSeconds =
    optionalNumber(
      'tunnelTtlSeconds',
      config.tunnelTtlSeconds ?? DEFAULT_TUNNEL_TTL_SECONDS,
    ) ?? DEFAULT_TUNNEL_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86_400) {
    throw new Error(
      'Run Cloud tunnelTtlSeconds must be an integer from 60 to 86400.',
    );
  }
  return ttlSeconds;
}

async function openTunnel(
  client: Client,
  config: RunCloudConfig,
  sandboxId: string,
  port: number,
): Promise<NativeTunnel> {
  const tunnel = await client.sandboxes.openTunnel(sandboxId, port, {
    ttlSeconds: resolveTunnelTtlSeconds(config),
  });
  if (
    typeof tunnel?.id !== 'string' ||
    typeof tunnel.url !== 'string' ||
    !tunnel.url.startsWith('https://') ||
    typeof tunnel.expiresAt !== 'string'
  ) {
    throw new Error('Run Cloud tunnel creation returned an invalid response.');
  }
  return tunnel;
}

function isNotFound(error: unknown): boolean {
  return (
    (error instanceof RunCloudError && error.status === 404) ||
    (
      error !== null &&
      typeof error === 'object' &&
      'status' in error &&
      (error as { status?: unknown }).status === 404
    )
  );
}

/** Run Cloud reports `<code>: sandbox is paused, not running` for idle-paused sandboxes. */
function isPaused(error: unknown): boolean {
  return (
    error instanceof Error &&
    /\bsandbox is paused\b/i.test(error.message)
  );
}

/** Retries an operation once after resuming a sandbox that idle-paused under it. */
async function withResume<T>(
  handle: RunCloudSandbox,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isPaused(error)) throw error;
    handle.sandbox = await handle.client.sandboxes.resume(handle.sandbox.id);
    return await operation();
  }
}

function millisecondsToSeconds(
  name: string,
  value: unknown,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Run Cloud ${name} must be a non-negative number of milliseconds.`);
  }
  return value === 0 ? 0 : Math.max(1, Math.ceil(value / 1_000));
}

function optionalNumber(
  name: string,
  value: unknown,
  options: { allowZero?: boolean } = {},
): number | undefined {
  if (value === undefined || value === null) return undefined;
  const minimum = options.allowZero ? 0 : Number.MIN_VALUE;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    const qualifier = options.allowZero ? 'non-negative' : 'positive';
    throw new Error(`Run Cloud ${name} must be a ${qualifier} number.`);
  }
  return value;
}

function optionalString(name: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Run Cloud ${name} must be a non-empty string.`);
  }
  return value;
}

function generatedIdempotencyKey(): string {
  return `computesdk_${globalThis.crypto.randomUUID()}`;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('Run Cloud sandbox creation was aborted.');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

function makeHandle(
  client: Client,
  sandbox: NativeSandbox,
  config: RunCloudConfig,
): RunCloudSandbox {
  const tunnels = new Map<number, Promise<NativeTunnel>>();
  return {
    client,
    sandbox,
    commandTimeout: config.commandTimeout ?? DEFAULT_COMMAND_TIMEOUT_MS,
    getTunnelUrl: async (port) => {
      let pending = tunnels.get(port);
      if (pending) {
        const existing = await pending;
        if (
          new Date(existing.expiresAt).getTime() >
          Date.now() + TUNNEL_REFRESH_MARGIN_MS
        ) {
          return existing.url;
        }

        const current = tunnels.get(port);
        if (current === pending) {
          // Active tunnels are capped per sandbox and per organization. Share
          // one refresh and wait for the old slot to be released before opening
          // its replacement.
          const refresh = (async () => {
            await client.sandboxes
              .closeTunnel(sandbox.id, existing.id)
              .catch(() => undefined);
            return openTunnel(client, config, sandbox.id, port);
          })();
          tunnels.set(port, refresh);
          pending = refresh;
        } else if (current) {
          pending = current;
        }
      } else {
        pending = openTunnel(client, config, sandbox.id, port);
        tunnels.set(port, pending);
      }

      try {
        return (await pending).url;
      } catch (error) {
        if (tunnels.get(port) === pending) tunnels.delete(port);
        throw error;
      }
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Polls a just-created sandbox until the control plane reports `running`.
 * Destroys the sandbox before throwing on terminal states, timeout, or abort,
 * matching the post-create abort cleanup in createSandbox.
 */
async function waitForRunning(
  client: Client,
  sandbox: NativeSandbox,
  signal?: AbortSignal,
): Promise<NativeSandbox> {
  const deadline = Date.now() + SANDBOX_READY_TIMEOUT_MS;
  let current = sandbox;
  try {
    while (current.state !== 'running') {
      if (SANDBOX_TERMINAL_STATES.has(current.state)) {
        throw new Error(
          `Run Cloud sandbox ${current.id} reached ${current.state} while waiting for running.`,
        );
      }
      throwIfAborted(signal);
      if (Date.now() >= deadline) {
        throw new Error(
          `Run Cloud sandbox ${current.id} was still ${current.state} after ` +
            `${SANDBOX_READY_TIMEOUT_MS}ms.`,
        );
      }
      if (current.state === 'paused') {
        // Idle-pause can fire before the first running observation; resume and
        // keep polling instead of letting the deadline destroy the sandbox.
        current = await client.sandboxes
          .resume(current.id)
          .catch(() => current);
      }
      await sleep(SANDBOX_READY_POLL_MS, signal);
      current = await client.sandboxes.get(current.id);
    }
    return current;
  } catch (error) {
    // The caller never sees the sandbox id, so clean up whatever the poll left
    // behind on any failure — terminal state, timeout, abort, or a get()
    // rejection.
    await client.sandboxes.destroy(current.id).catch(() => undefined);
    throw error;
  }
}

function rejectSandboxEnvs(options?: CreateInstanceOptions): void {
  if (!options?.envs || Object.keys(options.envs).length === 0) return;
  throw new Error(
    'Run Cloud does not support sandbox-level envs yet. ' +
      'Pass environment variables to sandbox.runCommand(..., { env }).',
  );
}

function resolveTimeoutSeconds(
  config: RunCloudConfig,
  options?: CreateInstanceOptions,
): number | undefined {
  const providerOptions = options as Record<string, unknown> | undefined;
  return providerOptions?.timeoutSeconds === undefined
    ? millisecondsToSeconds('timeout', options?.timeout ?? config.timeout)
    : optionalNumber('timeoutSeconds', providerOptions.timeoutSeconds, {
        allowZero: true,
      });
}

function createOptions(
  config: RunCloudConfig,
  options?: CreateInstanceOptions,
) {
  rejectSandboxEnvs(options);

  const providerOptions = options as Record<string, unknown> | undefined;

  return {
    image: options?.image || options?.templateId || config.image || DEFAULT_IMAGE,
    cpu: optionalNumber('cpu', options?.cpu ?? config.cpu),
    memory: optionalNumber('memory', options?.memory ?? config.memory),
    disk: optionalNumber('disk', providerOptions?.disk ?? config.disk),
    idlePauseSeconds: optionalNumber(
      'idlePauseSeconds',
      providerOptions?.idlePauseSeconds ?? config.idlePauseSeconds,
      { allowZero: true },
    ),
    timeoutSeconds: resolveTimeoutSeconds(config, options),
    onTimeout: resolveTimeoutPolicy(config, options),
    region: options?.region ?? config.region,
    name: options?.name,
    orgId: optionalString('orgId', providerOptions?.orgId ?? config.orgId),
    idempotencyKey: optionalString(
      'idempotencyKey',
      providerOptions?.idempotencyKey,
    ) ?? generatedIdempotencyKey(),
  };
}

function resolveTimeoutPolicy(
  config: RunCloudConfig,
  options?: CreateInstanceOptions,
): 'destroy' | undefined {
  const policy =
    (options as Record<string, unknown> | undefined)?.onTimeout ?? config.onTimeout;
  if (policy === undefined) return undefined;
  if (policy !== 'destroy') {
    throw new Error('Run Cloud onTimeout must be "destroy" when provided.');
  }
  if (resolveTimeoutSeconds(config, options) === 0) {
    throw new Error('Run Cloud onTimeout: "destroy" requires a positive timeout.');
  }
  return policy;
}

function snapshotRestoreOptions(
  config: RunCloudConfig,
  options: CreateInstanceOptions,
) {
  rejectSandboxEnvs(options);
  const providerOptions = options as Record<string, unknown>;
  const unsupported: string[] = [];

  if (options.image !== undefined || options.templateId !== undefined) {
    unsupported.push('image/templateId');
  }
  if (
    providerOptions.idlePauseSeconds !== undefined ||
    config.idlePauseSeconds !== undefined
  ) {
    optionalNumber(
      'idlePauseSeconds',
      providerOptions.idlePauseSeconds ?? config.idlePauseSeconds,
      { allowZero: true },
    );
    unsupported.push('idlePauseSeconds');
  }
  if (providerOptions.orgId !== undefined || config.orgId !== undefined) {
    optionalString('orgId', providerOptions.orgId ?? config.orgId);
    unsupported.push('orgId');
  }
  if (providerOptions.idempotencyKey !== undefined) {
    optionalString('idempotencyKey', providerOptions.idempotencyKey);
    unsupported.push('idempotencyKey');
  }
  if (unsupported.length > 0) {
    throw new Error(
      `Run Cloud snapshot restores do not support ${unsupported.join(', ')}.`,
    );
  }

  const onTimeout = resolveTimeoutPolicy(config, options);
  const timeoutSeconds = resolveTimeoutSeconds(config, options);
  return {
    restore: {
      name: options.name,
      region: options.region ?? config.region,
      cpu: optionalNumber('cpu', options.cpu ?? config.cpu),
      memory: optionalNumber('memory', options.memory ?? config.memory),
      disk: optionalNumber('disk', providerOptions.disk ?? config.disk),
      ...(onTimeout === undefined ? {} : { onTimeout, timeoutSeconds }),
    },
    timeoutSeconds,
  };
}

function mapStatus(state: string): InstanceInfo['status'] {
  if (state === 'running') return 'running';
  if (state === 'interrupted' || state === 'failed') return 'error';
  return 'stopped';
}

/** Safely wrap a complete command for detached execution through `/bin/sh -c`. */
function singleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function snapshotDate(snapshot: NativeSnapshot): Date {
  const record = snapshot as Record<string, unknown>;
  const value = record.createdAt ?? record.created_at;
  return typeof value === 'string' || typeof value === 'number'
    ? new Date(value)
    : new Date();
}

function mapSnapshot(snapshot: NativeSnapshot): RunCloudSnapshot {
  return {
    id: snapshot.id,
    provider: 'run-cloud',
    createdAt: snapshotDate(snapshot),
    metadata: { ...(snapshot as Record<string, unknown>) },
  };
}

async function createSandbox(
  config: RunCloudConfig,
  options?: CreateInstanceOptions,
) {
  throwIfAborted(options?.signal);
  const client = createClient(config);
  let sandbox: NativeSandbox;

  if (options?.snapshotId) {
    const restoreOptions = snapshotRestoreOptions(config, options);
    sandbox = await client.snapshots.restore(
      options.snapshotId,
      restoreOptions.restore,
    );
    if (restoreOptions.timeoutSeconds !== undefined) {
      try {
        sandbox = await client.sandboxes.setTimeout(
          sandbox.id,
          restoreOptions.timeoutSeconds,
        );
      } catch (error) {
        await client.sandboxes.destroy(sandbox.id).catch(() => undefined);
        throw error;
      }
    }
  } else {
    sandbox = await client.sandboxes.create(createOptions(config, options));
  }

  if (options?.signal?.aborted) {
    await client.sandboxes.destroy(sandbox.id).catch(() => undefined);
    throw abortError(options.signal);
  }

  // create()/restore() can return while the sandbox is still building_image;
  // every subsequent call would fail with 4409 until it reaches running.
  sandbox = await waitForRunning(client, sandbox, options?.signal);

  return { instance: makeHandle(client, sandbox, config), instanceId: sandbox.id,
  };
}

/** Decodes streamed byte chunks to text without splitting multi-byte characters. */
function textSink(callback: (text: string) => void) {
  const decoder = new TextDecoder();
  return {
    write: (chunk: Uint8Array) => {
      const text = decoder.decode(chunk, { stream: true });
      if (text) callback(text);
    },
    flush: () => {
      const text = decoder.decode();
      if (text) callback(text);
    },
  };
}

/** Runs a command over the SDK's exec stream, forwarding output as it arrives. */
async function execCommand(
  handle: RunCloudSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = Date.now();
  const timeout = options?.timeout ?? handle.commandTimeout;
  let script: string | undefined;
  let body = command;
  if (Buffer.byteLength(command, 'utf8') > MAX_INLINE_COMMAND_BYTES) {
    script = `/tmp/.computesdk-cmd-${globalThis.crypto.randomUUID()}.sh`;
    const path = script;
    await withResume(handle, () =>
      handle.client.sandboxes.writeFile(
        handle.sandbox.id,
        path,
        new TextEncoder().encode(command),
      ),
    );
    body = `/bin/sh ${path}; status=$?; rm -f ${path}; exit $status`;
  }
  const fullCommand = options?.background
    ? `nohup sh -c ${singleQuote(body)} >/dev/null 2>&1 &`
    : body;
  const stdout = options?.onStdout ? textSink(options.onStdout) : undefined;
  const stderr = options?.onStderr ? textSink(options.onStderr) : undefined;
  const result = await withResume(handle, () =>
    handle.client.sandboxes.exec(handle.sandbox.id, fullCommand, {
      cwd: options?.cwd,
      env: options?.env,
      timeoutSeconds: millisecondsToSeconds('command timeout', timeout),
      ...(stdout && { onStdout: stdout.write }),
      ...(stderr && { onStderr: stderr.write }),
    }),
  );
  stdout?.flush();
  stderr?.flush();
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    durationMs: Date.now() - startedAt,
  };
}

const _provider = defineProvider<
  RunCloudSandbox,
  RunCloudConfig,
  never,
  RunCloudSnapshot
>({
  name: 'run-cloud',
  methods: {
    instances: {
      create: createSandbox,

      getById: async (config, sandboxId) => {
        const client = createClient(config);
        try {
          const sandbox = await client.sandboxes.get(sandboxId);
          // The record outlives the microVM: a destroyed, interrupted or
          // failed sandbox keeps answering `get`.
          if (SANDBOX_TERMINAL_STATES.has(sandbox.state)) return null;
          return {
            sandbox: makeHandle(client, sandbox, config),
            sandboxId,
          };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config) => {
        const client = createClient(config);
        const sandboxes = await client.sandboxes.list({ state: 'running' });
        return sandboxes.map((sandbox) => ({ instance: makeHandle(client, sandbox, config), instanceId: sandbox.id,
        }));
      },

      destroy: async (config, sandboxId) => {
        try {
          await createClient(config).sandboxes.destroy(sandboxId);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },

      runCommand: execCommand,

      streamCommand: execCommand,

      getInfo: async (handle): Promise<InstanceInfo> => {
        handle.sandbox = await handle.client.sandboxes.get(handle.sandbox.id);
        const sandbox = handle.sandbox;
        return {
          id: sandbox.id,
          provider: 'run-cloud',
          status: mapStatus(sandbox.state),
          createdAt: sandbox.createdAt
            ? new Date(sandbox.createdAt)
            : new Date(),
          timeout: handle.commandTimeout,
          metadata: {
            state: sandbox.state,
            image: sandbox.image,
            region: sandbox.region,
            sizeClass: sandbox.sizeClass,
            milliCpu: sandbox.milliCpu,
            memMb: sandbox.memMb,
            hostId: sandbox.hostId,
            idlePauseSeconds: sandbox.idlePauseSeconds,
            timeoutSeconds: sandbox.timeoutSeconds,
            lastActiveAt: sandbox.lastActiveAt,
            stateChangedAt: sandbox.stateChangedAt,
          },
        };
      },

      getUrl: async (handle, options): Promise<string> =>
        handle.getTunnelUrl(options.port),

      getInstance: (handle): RunCloudSandbox => handle,

      pause: async (handle): Promise<void> => {
        handle.sandbox = await handle.client.sandboxes.pause(handle.sandbox.id);
      },

      resume: async (handle): Promise<RunCloudSandbox> => {
        handle.sandbox = await handle.client.sandboxes.resume(handle.sandbox.id);
        return handle;
      },

      // Pause halts the microVM with memory intact: /tmp and processes survive.
      pauseCapabilities: { memory: true },

      // No maxMs: each window is at most 24h, but setTimeout restarts it from
      // now and 0 removes the timer, so nothing caps the total.
      lifetime: { defaultMs: DEFAULT_LIFETIME_MS },
      extendLifetime: async (handle, ms): Promise<void> => {
        handle.sandbox = await handle.client.sandboxes.get(handle.sandbox.id);
        // timeoutSeconds 0: no timer, so there is nothing to extend.
        if (handle.sandbox.timeoutSeconds === 0) return;
        handle.sandbox = await handle.client.sandboxes.setTimeout(
          handle.sandbox.id,
          Math.min(Math.max(1, Math.ceil(ms / 1_000)), MAX_TIMEOUT_SECONDS),
        );
      },

      filesystem: {
        readFile: async (handle, path): Promise<string> => {
          const bytes = await withResume(handle, () =>
            handle.client.sandboxes.readFile(handle.sandbox.id, path),
          );
          return new TextDecoder().decode(bytes);
        },

        writeFile: async (handle, path, content): Promise<void> => {
          await withResume(handle, () =>
            handle.client.sandboxes.writeFile(
              handle.sandbox.id,
              path,
              new TextEncoder().encode(content),
            ),
          );
        },

        mkdir: async (handle, path, runCommand): Promise<void> => {
          const result = await runCommand(
            handle,
            `mkdir -p "${escapeShellArg(path)}"`,
          );
          if (result.exitCode !== 0) {
            throw new Error(
              `Run Cloud mkdir failed for ${path}: ` +
                (result.stderr || `exit ${result.exitCode}`),
            );
          }
        },

        readdir: async (handle, path, runCommand): Promise<FileEntry[]> => {
          const result = await runCommand(
            handle,
            `find "${escapeShellArg(path)}" -mindepth 1 -maxdepth 1 ` +
              `-printf '%f\\t%y\\t%s\\t%T@\\n'`,
          );
          if (result.exitCode !== 0) {
            throw new Error(
              `Run Cloud readdir failed for ${path}: ` +
                (result.stderr || `exit ${result.exitCode}`),
            );
          }
          return result.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [name = '', kind = 'f', size = '0', modified = '0'] =
                line.split('\t');
              return {
                name,
                type: kind === 'd' ? 'directory' as const : 'file' as const,
                size: Number(size) || 0,
                modified: new Date((Number(modified) || 0) * 1_000),
              };
            });
        },

        exists: async (handle, path, runCommand): Promise<boolean> => {
          const result = await runCommand(
            handle,
            `test -e "${escapeShellArg(path)}"`,
          );
          return result.exitCode === 0;
        },

        remove: async (handle, path, runCommand): Promise<void> => {
          const result = await runCommand(
            handle,
            `rm -rf "${escapeShellArg(path)}"`,
          );
          if (result.exitCode !== 0) {
            throw new Error(
              `Run Cloud remove failed for ${path}: ` +
                (result.stderr || `exit ${result.exitCode}`),
            );
          }
        },
      },
    },

    snapshot: {
      // Filesystem snapshots of the ext4 rootfs: the tmpfs /tmp and processes
      // are not kept, and the source keeps running.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false },

      create: async (
        config,
        sandboxId,
        options?: CreateSnapshotOptions,
      ): Promise<RunCloudSnapshot> => {
        const snapshot = await createClient(config).sandboxes.snapshot(
          sandboxId,
          { label: options?.name },
        );
        return mapSnapshot(snapshot);
      },

      list: async (
        config,
        options?: ListSnapshotsOptions,
      ): Promise<RunCloudSnapshot[]> => {
        const snapshots = await createClient(config).snapshots.list({
          sandboxId: options?.sandboxId,
        });
        const mapped = snapshots.map(mapSnapshot);
        return options?.limit === undefined
          ? mapped
          : mapped.slice(0, options.limit);
      },

      delete: async (config, snapshotId): Promise<void> => {
        try {
          await createClient(config).snapshots.delete(snapshotId);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },
    },
  },
});

export const runCloud = (config: RunCloudConfig = {}) => _provider(config);
