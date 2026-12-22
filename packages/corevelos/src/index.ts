/**
 * Corevelos Provider — Factory-based implementation using the official `corevelos` SDK.
 *
 * Runs hardware-isolated Linux MicroVM sandboxes on Corevelos Cloud
 * (`https://api.corevelos.com`) or a self-hosted Corevelos Control Plane.
 */

import {
  CorevelosApiError,
  CorevelosClient,
  NEVER_TIMEOUT,
  Sandbox,
  Snapshots,
  Templates,
  Volumes,
} from 'corevelos';
import type {
  SandboxCreateOptions,
  SandboxDetailDto,
  SandboxNetworkPolicyInput,
  SnapshotListItem,
  TemplateSummary,
  Volume as CorevelosSdkVolume,
  VolumeDetail as CorevelosSdkVolumeDetail,
} from 'corevelos';
import {
  defineProvider,
  isUnifiedVolumeMounts,
  resolveVolumeRef,
  withVolumeSettle,
} from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  CreateVolumeOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  ListVolumesOptions,
  ProcessHandle,
  ProcessStatus,
  RunCommandOptions,
  Snapshot,
  StartProcessOptions,
  Volume,
} from 'computesdk';
import {
  corevelosCommandLimit,
  corevelosLifetime,
  corevelosPauseCapabilities,
  corevelosSizes,
  DEFAULT_COMMAND_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
} from './metadata';
import type { CorevelosConfig } from './metadata';

export {
  corevelosCommandLimit,
  corevelosLifetime,
  corevelosMetadata,
  corevelosPauseCapabilities,
  corevelosSizes,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_LIFETIME_MS,
  DEFAULT_TEMPLATE,
  MAX_COMMAND_TIMEOUT_MS,
  MAX_LIFETIME_MS,
  MAX_MEMORY_MIB,
  MAX_VCPUS,
  VERIFIED_MAX_VCPUS,
} from './metadata';
export type { CorevelosConfig } from './metadata';

/** Native sandbox handle exposed via `sandbox.getInstance()`. */
export interface CorevelosInstance {
  readonly sandbox: Sandbox;
  readonly client: CorevelosClient;
  exposure?: 'public' | 'restricted';
}

export interface CorevelosTemplate {
  id: string;
  name?: string;
  status: string;
  state?: string;
  buildId?: string;
  progress?: number;
  image?: string;
  aliases?: string[];
  createdAt?: string;
  raw: TemplateSummary | { templateId: string; buildId: string; status: string; state: string; progress: number };
}

export interface CorevelosSnapshot extends Snapshot {
  name?: string;
  mode?: 'full' | 'fs-only';
  status?: string;
  sandboxId?: string;
}

export interface CorevelosVolume extends Volume {
  id: string;
  name: string;
  createdAt?: string;
  driver?: string;
  mountedBy?: string[];
}

const DEFAULT_API_BASE_URL = 'https://api.corevelos.com';
const SUPPORTED_PROTOCOLS = new Set(['http', 'https', 'ws', 'wss']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface CachedClient {
  apiKey: string;
  apiBaseUrl: string;
  client: CorevelosClient;
}

const clientCache = new WeakMap<CorevelosConfig, CachedClient>();

function resolveCredentials(config: CorevelosConfig): { apiKey: string; apiBaseUrl: string } {
  const apiKey = (config.apiKey ?? process.env.COREVELOS_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new Error(
      'Missing Corevelos API key.\n\n' +
        'Create a key in your Corevelos Console (API Keys page at https://corevelos.com).\n' +
        'Then pass it: corevelos({ apiKey: "cv_..." })\n' +
        'Or set COREVELOS_API_KEY in your environment.',
    );
  }

  const rawBaseUrl = (config.apiBaseUrl ?? process.env.COREVELOS_API_URL ?? DEFAULT_API_BASE_URL).trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error(`Invalid Corevelos API base URL: "${rawBaseUrl}". Expected an http(s) URL.`);
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(`Invalid Corevelos API base URL protocol "${parsedUrl.protocol}". Expected http: or https:.`);
  }

  return {
    apiKey,
    apiBaseUrl: rawBaseUrl.replace(/\/+$/, ''),
  };
}

function getClient(config: CorevelosConfig): CorevelosClient {
  const { apiKey, apiBaseUrl } = resolveCredentials(config);
  const existing = clientCache.get(config);
  if (existing && existing.apiKey === apiKey && existing.apiBaseUrl === apiBaseUrl) {
    return existing.client;
  }

  const client = new CorevelosClient({
    apiKey,
    apiBaseUrl,
    ...(config.requestTimeoutMs !== undefined ? { timeoutMs: config.requestTimeoutMs } : {}),
    ...(config.maxRetries !== undefined ? { maxRetries: config.maxRetries } : {}),
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
  });

  clientCache.set(config, { apiKey, apiBaseUrl, client });
  return client;
}

function isNotFound(error: unknown): boolean {
  return error instanceof CorevelosApiError && error.status === 404;
}

function toTimeoutSeconds(ms: number | undefined): number | undefined {
  if (ms === undefined) return undefined;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error('Corevelos sandbox timeout must be a positive number of milliseconds.');
  }
  return Math.max(1, Math.ceil(ms / 1000));
}

function toCommandTimeoutMs(ms: number | undefined): number {
  if (ms === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error('Corevelos command timeout must be a positive number of milliseconds.');
  }
  return Math.min(Math.max(Math.ceil(ms), 1), MAX_COMMAND_TIMEOUT_MS);
}

function toMetadata(
  metadata: Record<string, unknown> | undefined,
  name: string | undefined,
): Record<string, string> | undefined {
  const entries = Object.entries(metadata ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)] as const);

  if (name !== undefined && !entries.some(([key]) => key === 'name')) {
    entries.push(['name', name]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function resolveCpuMillicores(options: CreateInstanceOptions): number | undefined {
  const rawCpu = options.cpu ?? options.cpus ?? options.vcpus;
  if (rawCpu === undefined) return undefined;
  if (typeof rawCpu !== 'number' || !Number.isFinite(rawCpu) || rawCpu <= 0) {
    throw new Error('Corevelos cpu must be a positive number (vCPUs or millicores in multiples of 1000).');
  }
  // Native Corevelos callers pass millicores (e.g. 2000); ComputeSDK generic callers pass vCPUs (e.g. 2).
  const millicores = rawCpu <= 64 ? Math.round(rawCpu * 1000) : Math.round(rawCpu);
  if (millicores < 1000 || millicores % 1000 !== 0) {
    throw new Error(`Corevelos cpu must be a whole vCPU multiple in millicores (e.g. 1000, 2000); got ${rawCpu}.`);
  }
  return millicores;
}

function resolveMemoryMiB(options: CreateInstanceOptions): number | undefined {
  const rawMemory = options.memory ?? options.memoryMiB ?? options.memMiB ?? options.memoryMb;
  if (rawMemory === undefined) return undefined;
  if (typeof rawMemory !== 'number' || !Number.isFinite(rawMemory) || rawMemory <= 0) {
    throw new Error('Corevelos memory must be a positive number of MiB (128 MiB step).');
  }
  const mib = Math.round(rawMemory);
  if (mib < 128 || mib % 128 !== 0) {
    throw new Error(`Corevelos memory must be a 128 MiB multiple (e.g. 2048, 4096); got ${rawMemory}.`);
  }
  return mib;
}

function resolveVolumeMounts(
  options: CreateInstanceOptions,
): SandboxCreateOptions['volumeMounts'] | undefined {
  if (isUnifiedVolumeMounts(options.volumes)) {
    return options.volumes.map((mount) => {
      const ref = resolveVolumeRef(mount.volume);
      const name = ref.name ?? ref.id;
      if (!name) {
        throw new Error('Corevelos volume mount requires a volume name or id.');
      }
      return {
        name,
        path: mount.mountPath,
        ...(mount.readOnly !== undefined ? { readOnly: mount.readOnly } : {}),
      };
    });
  }
  if (Array.isArray(options.volumeMounts)) {
    return options.volumeMounts as SandboxCreateOptions['volumeMounts'];
  }
  return undefined;
}

function toSandboxCreateOptions(
  config: CorevelosConfig,
  options: CreateInstanceOptions,
): SandboxCreateOptions {
  if (options.snapshotId !== undefined && options.templateId !== undefined) {
    throw new Error('Corevelos cannot combine snapshotId and templateId on create; pass one or the other.');
  }
  if (options.image !== undefined) {
    throw new Error(
      'Corevelos boots sandboxes from templates or snapshots rather than raw container images on create. ' +
        'Build a template from the OCI image with provider.template.create({ image }) first, then pass templateId.',
    );
  }

  const template = options.snapshotId ?? options.templateId ?? (options.template as string | undefined) ?? config.template;
  const rawTimeoutSeconds = options.timeoutSeconds as number | undefined;
  const timeoutSeconds =
    rawTimeoutSeconds === NEVER_TIMEOUT
      ? NEVER_TIMEOUT
      : rawTimeoutSeconds !== undefined
        ? rawTimeoutSeconds
        : toTimeoutSeconds(options.timeout ?? config.timeout);

  const cpu = resolveCpuMillicores(options);
  const memory = resolveMemoryMiB(options);
  const metadata = toMetadata(options.metadata, options.name);
  const volumeMounts = resolveVolumeMounts(options);
  const exposure = (options.exposure as 'public' | 'restricted' | undefined) ?? config.exposure;
  const autoPause = (options.autoPause as boolean | undefined) ?? config.autoPause;
  const autoResume = (options.autoResume as boolean | undefined) ?? config.autoResume;
  const projectId = (options.projectId as string | undefined) ?? config.projectId;

  return {
    ...(template !== undefined ? { template } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(options.envs !== undefined ? { envs: options.envs } : {}),
    ...(cpu !== undefined ? { cpu } : {}),
    ...(memory !== undefined ? { memory } : {}),
    ...(typeof options.rootfsSize === 'string' ? { rootfsSize: options.rootfsSize } : {}),
    ...(volumeMounts !== undefined ? { volumeMounts } : {}),
    ...(exposure !== undefined ? { exposure } : {}),
    ...(autoPause !== undefined ? { autoPause } : {}),
    ...(autoResume !== undefined ? { autoResume } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(options.network !== undefined ? { network: options.network as SandboxNetworkPolicyInput } : {}),
    ...(options.idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: options.idleTimeoutSeconds as number } : {}),
    ...(options.pausedTtlSeconds !== undefined ? { pausedTtlSeconds: options.pausedTtlSeconds as number } : {}),
    ...(options.backend !== undefined ? { backend: options.backend as SandboxCreateOptions['backend'] } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey as string } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
}

function toInstanceStatus(state: SandboxDetailDto['state']): InstanceInfo['status'] {
  if (state === 'running') return 'running';
  if (state === 'paused' || state === 'pausing') return 'stopped';
  return 'error';
}

function toSnapshot(item: SnapshotListItem): CorevelosSnapshot {
  return {
    id: item.snapshotId,
    provider: 'corevelos',
    createdAt: item.createdAt ? new Date(item.createdAt) : new Date(0),
    ...(item.names?.[0] ? { name: item.names[0] } : {}),
    ...(item.mode ? { mode: item.mode } : {}),
    status: item.status,
    ...(item.originSandboxId ? { sandboxId: item.originSandboxId } : {}),
    metadata: {
      names: item.names,
      status: item.status,
      ...(item.mode ? { mode: item.mode } : {}),
      ...(item.originSandboxId ? { sandboxId: item.originSandboxId } : {}),
      ...(item.backend ? { backend: item.backend } : {}),
      ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
    },
  };
}

function toVolume(vol: CorevelosSdkVolume | CorevelosSdkVolumeDetail): CorevelosVolume {
  const mountedBy = 'mountedBy' in vol ? vol.mountedBy : undefined;
  return {
    id: vol.volumeId,
    name: vol.name,
    ...(vol.createdAt ? { createdAt: vol.createdAt } : {}),
    ...(vol.driver ? { driver: vol.driver } : {}),
    ...(mountedBy ? { mountedBy } : {}),
  };
}

async function runCommand(
  instance: CorevelosInstance,
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const startedAt = Date.now();
  const timeoutMs =
    options.background && options.timeout === undefined
      ? MAX_COMMAND_TIMEOUT_MS
      : toCommandTimeoutMs(options.timeout);

  if (options.background) {
    await instance.sandbox.commands.runInBackground(command, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { envs: options.env } : {}),
      timeoutMs,
    });
    return {
      stdout: '',
      stderr: '',
      exitCode: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const result = await instance.sandbox.commands.run(command, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { envs: options.env } : {}),
    timeoutMs,
  });

  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    durationMs: result.durationMs ?? Date.now() - startedAt,
  };
}

async function streamCommand(
  instance: CorevelosInstance,
  command: string,
  options: RunCommandOptions,
): Promise<CommandResult> {
  if (options.background) {
    return runCommand(instance, command, options);
  }

  const startedAt = Date.now();
  const timeoutMs = toCommandTimeoutMs(options.timeout);
  const { pid } = await instance.sandbox.commands.runInBackground(command, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { envs: options.env } : {}),
    timeoutMs,
  });

  const controller = new AbortController();
  let timedOut = false;
  let stdout = '';
  let stderr = '';
  let exitCode: number | undefined;
  let hasError = false;

  const timer =
    options.timeout !== undefined
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;

  try {
    for await (const event of instance.sandbox.commands.streamOutput(pid, { signal: controller.signal })) {
      if (event.type === 'snapshot') {
        if (event.output.stdout) {
          stdout += event.output.stdout;
          options.onStdout?.(event.output.stdout);
        }
        if (event.output.stderr) {
          stderr += event.output.stderr;
          options.onStderr?.(event.output.stderr);
        }
        if (!event.output.running && event.output.exitCode !== undefined) {
          exitCode = event.output.exitCode;
        }
      } else if (event.type === 'append') {
        if (event.stream === 'stdout') {
          stdout += event.chunk;
          options.onStdout?.(event.chunk);
        } else {
          stderr += event.chunk;
          options.onStderr?.(event.chunk);
        }
      } else if (event.type === 'exit') {
        if (event.exitCode !== undefined) exitCode = event.exitCode;
        if (event.error) hasError = true;
        break;
      }
    }
  } catch (error) {
    if (!timedOut) throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      await instance.sandbox.commands.kill(pid).catch(() => {});
    }
  }

  const resolvedExitCode = timedOut
    ? exitCode !== undefined && exitCode !== 0
      ? exitCode
      : 124
    : exitCode ?? (hasError ? 1 : 0);

  return {
    stdout,
    stderr,
    exitCode: resolvedExitCode,
    durationMs: Date.now() - startedAt,
  };
}

async function startProcess(
  instance: CorevelosInstance,
  command: string,
  options: StartProcessOptions,
): Promise<ProcessHandle> {
  const startedAt = Date.now();
  const stdinEnabled = options.stdin ?? false;

  const { pid } = await instance.sandbox.commands.runInBackground(command, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { envs: options.env } : {}),
    stdin: stdinEnabled,
    timeoutMs: MAX_COMMAND_TIMEOUT_MS,
  });

  let stdout = '';
  let stderr = '';
  let truncated = false;
  let stdinClosed = !stdinEnabled;
  let killedWith: string | null = null;
  let ended: { exitCode: number; signal: string | null } | undefined;

  const streamAbort = new AbortController();

  const done = (async (): Promise<CommandResult & { signal: string | null }> => {
    let finalExitCode: number | undefined;
    let hasError = false;

    try {
      for await (const event of instance.sandbox.commands.streamOutput(pid, { signal: streamAbort.signal })) {
        if (event.type === 'snapshot') {
          if (event.output.stdout) {
            stdout += event.output.stdout;
            options.onStdout?.(event.output.stdout);
          }
          if (event.output.stderr) {
            stderr += event.output.stderr;
            options.onStderr?.(event.output.stderr);
          }
          if (event.output.truncated) truncated = true;
          if (!event.output.running && event.output.exitCode !== undefined) {
            finalExitCode = event.output.exitCode;
          }
        } else if (event.type === 'append') {
          if (event.stream === 'stdout') {
            stdout += event.chunk;
            options.onStdout?.(event.chunk);
          } else {
            stderr += event.chunk;
            options.onStderr?.(event.chunk);
          }
        } else if (event.type === 'dropped') {
          truncated = true;
        } else if (event.type === 'exit') {
          if (event.exitCode !== undefined) finalExitCode = event.exitCode;
          if (event.error) hasError = true;
          break;
        }
      }
    } catch (error) {
      if (!killedWith) throw error;
    }

    const resolvedExitCode =
      killedWith !== null
        ? finalExitCode !== undefined && finalExitCode !== 0
          ? finalExitCode
          : 137
        : finalExitCode ?? (hasError ? 1 : 0);
    const resolvedSignal = killedWith !== null && resolvedExitCode !== 0 ? killedWith : null;

    ended = { exitCode: resolvedExitCode, signal: resolvedSignal };
    options.onExit?.({ exitCode: resolvedExitCode, signal: resolvedSignal });

    return {
      stdout,
      stderr,
      exitCode: resolvedExitCode,
      durationMs: Date.now() - startedAt,
      signal: resolvedSignal,
    };
  })();

  // Prevent unhandled rejections if the caller never calls wait(); wait() re-observes the failure.
  done.catch(() => {});

  const statusSnapshot = (): ProcessStatus => ({
    status: ended ? 'exited' : 'running',
    exitCode: ended?.exitCode ?? null,
    signal: ended?.signal ?? null,
    stdout,
    stderr,
    ...(truncated ? { truncated: true } : {}),
  });

  return {
    pid,
    jobId: String(pid),
    runtime: 'native',
    write: async (data: string | Uint8Array): Promise<void> => {
      if (!stdinEnabled) {
        throw new Error('Process stdin is not open. Pass { stdin: true } to startProcess().');
      }
      if (stdinClosed || ended) {
        throw new Error('Cannot write to stdin after stdin was closed or process exited.');
      }
      const text = typeof data === 'string' ? data : textDecoder.decode(data);
      await instance.sandbox.commands.sendStdin(pid, text, { eof: false });
    },
    closeStdin: async (): Promise<void> => {
      if (!stdinEnabled || stdinClosed || ended) return;
      stdinClosed = true;
      await instance.sandbox.commands.sendStdin(pid, '', { eof: true });
    },
    status: async (): Promise<ProcessStatus> => statusSnapshot(),
    wait: async (waitOptions?: { timeout?: number }): Promise<CommandResult & { signal: string | null }> => {
      const waitMs = waitOptions?.timeout;
      if (waitMs === undefined) return done;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          done,
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error(`Timed out waiting for Corevelos process ${pid} after ${waitMs} ms.`)),
              waitMs,
            );
          }),
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    },
    kill: async (_signal?: string): Promise<void> => {
      // Corevelos' kill API has no signal parameter; the process is always force-killed.
      killedWith = 'SIGKILL';
      try {
        await instance.sandbox.commands.kill(pid);
      } catch (error) {
        if (!ended) killedWith = null;
        throw error;
      }
    },
  };
}

/**
 * Create a Corevelos provider instance using the ComputeSDK provider factory.
 */
export const corevelos = defineProvider<
  CorevelosInstance,
  CorevelosConfig,
  CorevelosTemplate,
  CorevelosSnapshot,
  CorevelosVolume
>({
  name: 'corevelos',
  sizes: corevelosSizes,
  methods: {
    instances: {
      create: async (config, options = {}) => {
        const client = getClient(config);
        const createOpts = toSandboxCreateOptions(config, options);
        const sandbox = await Sandbox.create({ ...createOpts, client });
        return {
          instance: {
            sandbox,
            client,
            ...(createOpts.exposure !== undefined ? { exposure: createOpts.exposure } : {}),
          },
          instanceId: sandbox.sandboxId,
        };
      },

      getById: async (config, instanceId) => {
        const client = getClient(config);
        const sandbox = Sandbox.connect(instanceId, client);
        try {
          const info = await sandbox.getInfo();
          if (info.domain) sandbox.domain = info.domain;
          if (info.autoPause !== undefined) sandbox.autoPause = info.autoPause;
          return {
            instance: {
              sandbox,
              client,
              ...(info.exposure !== undefined ? { exposure: info.exposure } : {}),
            },
            instanceId: sandbox.sandboxId,
          };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config) => {
        const client = getClient(config);
        const results: Array<{ instance: CorevelosInstance; instanceId: string }> = [];
        let nextToken: string | undefined;

        for (;;) {
          const page = await Sandbox.list({
            client,
            limit: 200,
            ...(config.projectId !== undefined ? { projectId: config.projectId } : {}),
            ...(nextToken !== undefined ? { nextToken } : {}),
          });
          for (const item of page.sandboxes) {
            const sandbox = Sandbox.connect(item.sandboxId, client);
            if (item.domain) sandbox.domain = item.domain;
            if (item.autoPause !== undefined) sandbox.autoPause = item.autoPause;
            results.push({
              instance: {
                sandbox,
                client,
                ...(item.exposure !== undefined ? { exposure: item.exposure } : {}),
              },
              instanceId: item.sandboxId,
            });
          }
          if (!page.nextToken) break;
          nextToken = page.nextToken;
        }

        return results;
      },

      destroy: async (config, instanceId) => {
        const client = getClient(config);
        await Sandbox.connect(instanceId, client).kill();
      },

      runCommand,
      streamCommand,
      startProcess,

      getInfo: async (instance) => {
        const detail = await instance.sandbox.getInfo();
        if (detail.exposure !== undefined) instance.exposure = detail.exposure;
        return {
          id: detail.sandboxId,
          provider: 'corevelos',
          status: toInstanceStatus(detail.state),
          createdAt: new Date(detail.startedAt),
          timeout:
            detail.timeoutSeconds !== undefined && detail.timeoutSeconds > 0
              ? detail.timeoutSeconds * 1000
              : corevelosLifetime.defaultMs,
          metadata: {
            ...detail.metadata,
            corevelos: {
              state: detail.state,
              template: detail.template,
              ...(detail.cpuCount !== undefined ? { cpuCount: detail.cpuCount } : {}),
              ...(detail.cpuMilli !== undefined ? { cpuMilli: detail.cpuMilli } : {}),
              ...(detail.memoryMB !== undefined ? { memoryMB: detail.memoryMB } : {}),
              ...(detail.diskSizeMB !== undefined ? { diskSizeMB: detail.diskSizeMB } : {}),
              ...(detail.exposure !== undefined ? { exposure: detail.exposure } : {}),
              ...(detail.autoPause !== undefined ? { autoPause: detail.autoPause } : {}),
              ...(detail.autoResume !== undefined ? { autoResume: detail.autoResume } : {}),
              ...(detail.endAt !== undefined ? { endAt: detail.endAt } : {}),
            },
          },
        };
      },

      getUrl: async (instance, options) => {
        const { port, protocol = 'https', public: wantPublic } = options;
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new RangeError(`Corevelos port must be an integer between 1 and 65535; got ${port}.`);
        }
        if (!SUPPORTED_PROTOCOLS.has(protocol)) {
          throw new Error(
            `Corevelos previews support http, https, ws, and wss protocols; "${protocol}" is not supported.`,
          );
        }

        let exposure = instance.exposure;
        if (exposure === undefined) {
          const previewInfo = await instance.sandbox.getPreviewInfo();
          exposure = previewInfo.exposure;
          instance.exposure = exposure;
        }

        if (wantPublic === true && exposure !== 'public') {
          throw new Error(
            'Corevelos port exposure is configured at sandbox creation. ' +
              'Create the sandbox with { exposure: "public" } or set exposure: "public" in corevelos() config for public URLs.',
          );
        }

        if (exposure === 'public' && wantPublic !== false) {
          const host = await instance.sandbox.getHost(port);
          return `${protocol}://${host}`;
        }

        const signedUrl = await instance.sandbox.getPreviewUrl(port, { signed: true });
        if (protocol === 'ws' || protocol === 'wss') {
          return signedUrl.replace(/^https?:/, `${protocol}:`);
        }
        if (protocol === 'http') {
          return signedUrl.replace(/^https:/, 'http:');
        }
        return signedUrl;
      },

      pause: async (instance) => {
        await instance.sandbox.pause();
      },

      resume: async (instance) => {
        await instance.sandbox.resume();
      },

      pauseCapabilities: corevelosPauseCapabilities,

      lifetime: corevelosLifetime,
      commandLimit: corevelosCommandLimit,

      getExpiresAt: async (instance) => {
        const detail = await instance.sandbox.getInfo();
        if (detail.timeoutSeconds === NEVER_TIMEOUT || !detail.endAt) return null;
        const parsed = new Date(detail.endAt);
        return Number.isNaN(parsed.getTime()) ? null : parsed;
      },

      extendLifetime: async (instance, ms) => {
        const seconds = toTimeoutSeconds(ms);
        if (seconds === undefined) {
          throw new Error('Corevelos extendLifetime requires a positive number of milliseconds.');
        }
        const detail = await instance.sandbox.getInfo();
        if (detail.timeoutSeconds === NEVER_TIMEOUT || !detail.endAt) return;
        await instance.sandbox.refresh(seconds);
      },

      attachVolume: async (instance, volume, mountPath) => {
        const ref = resolveVolumeRef(volume);
        const volumeId = ref.id ?? ref.name;
        if (!volumeId) {
          throw new Error('Corevelos attachVolume requires a volume id or name.');
        }
        await instance.sandbox.attachVolume({ volumeId, path: mountPath });
      },

      getInstance: (instance) => instance,

      filesystem: {
        readFile: async (instance, path) => {
          const bytes = await instance.sandbox.files.readBytes(path);
          return textDecoder.decode(bytes);
        },

        writeFile: async (instance, path, content) => {
          await instance.sandbox.files.writeBytes(path, textEncoder.encode(content));
        },

        mkdir: async (instance, path) => {
          await instance.sandbox.files.makeDir(path);
        },

        readdir: async (instance, path): Promise<FileEntry[]> => {
          const entries = await instance.sandbox.files.list(path);
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.type === 'dir' ? ('directory' as const) : ('file' as const),
            size: entry.size,
            ...(entry.modifiedTime ? { modified: new Date(entry.modifiedTime) } : {}),
          }));
        },

        exists: async (instance, path) => {
          return instance.sandbox.files.exists(path);
        },

        remove: async (instance, path) => {
          await instance.sandbox.files.remove(path);
        },
      },
    },

    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: true,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'immediate',
      },

      create: async (config, instanceId, options?: CreateSnapshotOptions) => {
        const client = getClient(config);
        const mode = options?.scope === 'disk' ? 'fs-only' : 'full';
        const created = await Sandbox.connect(instanceId, client).createSnapshot({
          ...(options?.name ? { name: options.name } : {}),
          mode,
        });
        return {
          id: created.snapshotId,
          provider: 'corevelos',
          createdAt: new Date(),
          ...(created.names?.[0] ? { name: created.names[0] } : options?.name ? { name: options.name } : {}),
          mode: created.mode ?? mode,
          sandboxId: instanceId,
          metadata: {
            sandboxId: instanceId,
            mode: created.mode ?? mode,
            names: created.names ?? [],
            ...(created.backend ? { backend: created.backend } : {}),
            ...(created.expiresAt !== undefined ? { expiresAt: created.expiresAt } : {}),
          },
        };
      },

      list: async (config, options?: ListSnapshotsOptions) => {
        const client = getClient(config);
        const snapshotsApi = new Snapshots(client);
        const sandboxId = options?.instanceId ?? options?.sandboxId;
        const limit = options?.limit;
        const collected: CorevelosSnapshot[] = [];
        let nextToken: string | undefined;

        for (;;) {
          const remaining = limit !== undefined ? limit - collected.length : undefined;
          if (remaining !== undefined && remaining <= 0) break;
          const page = await snapshotsApi.list({
            ...(sandboxId ? { sandboxId } : {}),
            ...(remaining !== undefined ? { limit: Math.min(remaining, 200) } : {}),
            ...(nextToken ? { nextToken } : {}),
          });
          for (const item of page.snapshots) {
            collected.push(toSnapshot(item));
            if (limit !== undefined && collected.length >= limit) break;
          }
          if (!page.nextToken || (limit !== undefined && collected.length >= limit)) break;
          nextToken = page.nextToken;
        }

        return collected;
      },

      delete: async (config, snapshotId) => {
        const client = getClient(config);
        try {
          await new Snapshots(client).delete(snapshotId);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },
    },

    template: {
      create: async (config, options: CreateTemplateOptions) => {
        const client = getClient(config);
        const opts = options as CreateTemplateOptions & Record<string, unknown>;
        const image = typeof opts.image === 'string' ? opts.image.trim() : '';
        if (!image) {
          throw new Error('Corevelos template.create requires an OCI `image` reference (e.g. "ubuntu:24.04").');
        }
        const job = await new Templates(client).create({
          image,
          ...(typeof opts.name === 'string' ? { name: opts.name } : {}),
          ...(typeof opts.cpu === 'number' ? { cpu: opts.cpu } : {}),
          ...(typeof opts.memory === 'number' ? { memory: opts.memory } : {}),
          ...(typeof opts.maxCpu === 'number' ? { maxCpu: opts.maxCpu } : {}),
          ...(typeof opts.maxMemory === 'number' ? { maxMemory: opts.maxMemory } : {}),
          ...(typeof opts.writableLayerSize === 'string' ? { writableLayerSize: opts.writableLayerSize } : {}),
          ...(typeof opts.injectGuestAgent === 'boolean' ? { injectGuestAgent: opts.injectGuestAgent } : {}),
          ...(opts.env && typeof opts.env === 'object' ? { env: opts.env as Record<string, string> } : {}),
          ...(Array.isArray(opts.command) ? { command: opts.command as string[] } : {}),
          ...(Array.isArray(opts.args) ? { args: opts.args as string[] } : {}),
          ...(Array.isArray(opts.exposedPorts) ? { exposedPorts: opts.exposedPorts as number[] } : {}),
          ...(typeof opts.user === 'string' ? { user: opts.user } : {}),
          ...(typeof opts.allowInternetAccess === 'boolean' ? { allowInternetAccess: opts.allowInternetAccess } : {}),
          ...(Array.isArray(opts.allowOut) ? { allowOut: opts.allowOut as string[] } : {}),
          ...(Array.isArray(opts.denyOut) ? { denyOut: opts.denyOut as string[] } : {}),
          ...(Array.isArray(opts.dns) ? { dns: opts.dns as string[] } : {}),
          ...(config.projectId !== undefined ? { projectId: config.projectId } : {}),
        });
        return {
          id: job.templateId,
          ...(typeof opts.name === 'string' ? { name: opts.name } : {}),
          status: job.status,
          state: job.state,
          buildId: job.buildId,
          progress: job.progress,
          image,
          raw: job,
        };
      },

      list: async (config, options?: ListTemplatesOptions) => {
        const client = getClient(config);
        const response = await new Templates(client).list({
          kind: 'template',
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        });
        return response.templates.map((tpl) => ({
          id: tpl.templateId,
          ...(tpl.name ? { name: tpl.name } : {}),
          status: tpl.status,
          ...(tpl.image ? { image: tpl.image } : {}),
          aliases: tpl.aliases,
          ...(tpl.createdAt ? { createdAt: tpl.createdAt } : {}),
          raw: tpl,
        }));
      },

      delete: async (config, templateId) => {
        const client = getClient(config);
        try {
          await new Templates(client).delete(templateId);
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      },
    },

    volume: {
      create: async (config, options: CreateVolumeOptions) => {
        const client = getClient(config);
        const created = await new Volumes(client).create({
          ...(options.name ? { name: options.name } : {}),
          ...(typeof options.driver === 'string' ? { driver: options.driver } : {}),
          ...(config.projectId !== undefined ? { projectId: config.projectId } : {}),
        });
        return toVolume(created);
      },

      get: async (config, volumeIdOrName) => {
        const client = getClient(config);
        try {
          return toVolume(await new Volumes(client).get(volumeIdOrName));
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config, options?: ListVolumesOptions) => {
        const client = getClient(config);
        const response = await new Volumes(client).list();
        const volumes = response.volumes.map(toVolume);
        return options?.limit !== undefined ? volumes.slice(0, options.limit) : volumes;
      },

      delete: async (config, volumeIdOrName) => {
        const client = getClient(config);
        const volumesApi = new Volumes(client);
        await withVolumeSettle(async () => {
          try {
            await volumesApi.delete(volumeIdOrName);
          } catch (error) {
            if (isNotFound(error)) return;
            throw error;
          }
        });
      },
    },
  },
});
