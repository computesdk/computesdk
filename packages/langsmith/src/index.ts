/**
 * LangSmith Provider - Factory-based Implementation
 *
 * LangSmith sandboxes (https://docs.langchain.com/langsmith/sandboxes) through the official `langsmith` SDK.
 * A sandbox boots from a snapshot: LangSmith's built-in one, one built from a container image (a template here), or
 * one captured from another sandbox (a snapshot here).
 */

import { randomUUID } from 'node:crypto';

import { defineProvider, ShellFileSystem, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateTemplateOptions,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider';
import type { Snapshot } from 'computesdk';
import { Client } from 'langsmith';
import {
  LangSmithCommandTimeoutError,
  LangSmithQuotaExceededError,
  LangSmithResourceNotFoundError,
  LangSmithSandboxAuthenticationError,
  LangSmithSandboxCreationError,
  LangSmithValidationError,
  Sandboxes,
  ServiceUrl,
} from 'langsmith/sandbox';
import type { CreateSandboxOptions, Sandbox, Snapshot as LangSmithSnapshot } from 'langsmith/sandbox';

import { langsmithCommandLimit, langsmithLifetime, langsmithPauseCapabilities, langsmithSizes } from './metadata';
import type { LangSmithConfig } from './metadata';

export { langsmithMetadata } from './metadata';
export type { LangSmithConfig } from './metadata';

/** LangSmith's own create options, accepted by `create` next to ComputeSDK's. */
export type LangSmithCreateOptions = Pick<
  CreateSandboxOptions,
  | 'architecture'
  | 'deleteAfterStopSeconds'
  | 'idleTtlSeconds'
  | 'mountConfig'
  | 'preserveMemoryOnStop'
  | 'proxyConfig'
  | 'restoreMemory'
>;

/** Options of `template.create`: the container image to build from and the disk its sandboxes get. */
export interface LangSmithTemplateOptions extends CreateTemplateOptions {
  image?: string;
  /** Default 16384 (16 GiB), the size of LangSmith's built-in snapshot. */
  diskMiB?: number;
}

const DEFAULT_READY_TIMEOUT_MS = 120_000;
const SNAPSHOT_TIMEOUT_S = 600;
const DEFAULT_TEMPLATE_DISK_MIB = 16_384;
/** The longest a port URL's token can last: 24 hours. */
const PORT_URL_TTL_S = 86_400;
/** Largest pages the list endpoints return. */
const SANDBOX_PAGE_SIZE = 100;
const SNAPSHOT_PAGE_SIZE = 500;
const LIST_CONCURRENCY = 8;
/** Label on sandboxes created with ComputeSDK's egress router. */
const EGRESS_LABEL = 'computesdk.egress';
const MIB = 1024 * 1024;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One LangSmith client per provider: the framework passes the same config object to every method. */
const clients = new WeakMap<LangSmithConfig, Sandboxes>();
/** The provider config behind each sandbox handle. */
const configs = new WeakMap<Sandbox, LangSmithConfig>();

function getClient(config: LangSmithConfig): Sandboxes {
  let client = clients.get(config);
  if (!client) {
    const apiKey = config.apiKey || process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY;
    if (!apiKey) {
      throw new Error(
        `Missing LangSmith API key. Provide 'apiKey' in config or set the LANGSMITH_API_KEY environment variable. ` +
          `Create a key in LangSmith under Settings > API Keys (https://smith.langchain.com). A key works only on the ` +
          `deployment that issued it: for any other than the default, also set 'endpoint' or LANGSMITH_ENDPOINT.`,
      );
    }
    client = new Sandboxes({ client: new Client({ apiKey, apiUrl: config.endpoint, workspaceId: config.workspaceId }) });
    clients.set(config, client);
  }
  return client;
}

function toResult(config: LangSmithConfig, sandbox: Sandbox): { instance: Sandbox; instanceId: string } {
  configs.set(sandbox, config);
  return { instance: sandbox, instanceId: idOf(sandbox) };
}

function configOf(sandbox: Sandbox): LangSmithConfig {
  const config = configs.get(sandbox);
  if (!config) throw new Error('Not a LangSmith sandbox made by this provider');
  return config;
}

const clientOf = (sandbox: Sandbox): Sandboxes => getClient(configOf(sandbox));

/** The API accepts a sandbox's UUID wherever it takes a name, and a UUID survives a rename. */
const idOf = (sandbox: Sandbox): string => sandbox.id ?? sandbox.name;

const readyTimeoutS = (config: LangSmithConfig): number => Math.ceil((config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS) / 1000);

async function nullIfNotFound<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof LangSmithResourceNotFoundError) return null;
    throw error;
  }
}

/** ComputeSDK metadata as LangSmith labels, whose values are strings. */
function toLabels(options: CreateInstanceOptions): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.metadata ?? {})) {
    if (value !== undefined) labels[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  if (options.egress && typeof options.egress === 'object' && !Array.isArray(options.egress)) labels[EGRESS_LABEL] = 'true';
  return Object.keys(labels).length > 0 ? labels : undefined;
}

function toCreateOptions(options: CreateInstanceOptions & LangSmithCreateOptions): CreateSandboxOptions {
  if (options.image !== undefined) {
    throw new Error(
      'LangSmith sandboxes boot from snapshots, not directly from an image. Build one with ' +
        'template.create({ name, image }) and pass its id or name as templateId.',
    );
  }
  if (options.volumes !== undefined) throw new Error('The LangSmith provider does not support volumes.');
  if (options.snapshotId && options.templateId) throw new Error('Pass snapshotId or templateId, not both.');
  return {
    vCpus: options.vcpus,
    memBytes: options.memoryMiB === undefined ? undefined : options.memoryMiB * MIB,
    fsCapacityBytes: options.diskMiB === undefined ? undefined : options.diskMiB * MIB,
    persistent: options.ephemeral === undefined ? undefined : !options.ephemeral,
    runConfig: options.envs && Object.keys(options.envs).length > 0 ? { env_vars: options.envs } : undefined,
    labels: toLabels(options),
    architecture: options.architecture,
    idleTtlSeconds: options.idleTtlSeconds,
    deleteAfterStopSeconds: options.deleteAfterStopSeconds,
    preserveMemoryOnStop: options.preserveMemoryOnStop,
    restoreMemory: options.restoreMemory,
    proxyConfig: options.proxyConfig,
    mountConfig: options.mountConfig,
  };
}

/** Errors that mean LangSmith refused or gave up on a create, so there is no sandbox to look for. */
const CREATE_REFUSED = [
  LangSmithSandboxAuthenticationError,
  LangSmithValidationError,
  LangSmithQuotaExceededError,
  LangSmithResourceNotFoundError,
  LangSmithSandboxCreationError,
];

/**
 * Creates the sandbox in one request, answered once it is ready. When the answer is lost (a dropped connection, a
 * gateway error) the sandbox may exist anyway, so it is looked up by its name: a ready one is returned and any other is
 * deleted. Only a name generated here is looked up, because a caller's name may belong to a sandbox made elsewhere.
 */
async function createSandbox(config: LangSmithConfig, options: CreateInstanceOptions): Promise<Sandbox> {
  const client = getClient(config);
  const source = options.snapshotId ?? options.templateId;
  const byId = source !== undefined && UUID.test(source);
  const name = options.name ?? `computesdk-${randomUUID()}`;
  const createOptions: CreateSandboxOptions = {
    ...toCreateOptions(options),
    name,
    timeout: readyTimeoutS(config),
    ...(source !== undefined && !byId && { snapshotName: source }),
  };
  try {
    return await client.createSandbox(byId ? source : undefined, createOptions);
  } catch (error) {
    if (options.name !== undefined || CREATE_REFUSED.some((type) => error instanceof type)) throw error;
    const made = await client.getSandbox(name).catch(() => null);
    if (made?.status === 'ready') return made;
    if (made) await client.deleteSandbox(idOf(made)).catch(() => undefined);
    throw error;
  }
}

/** Pages through the workspace's sandboxes: the SDK's `listSandboxes()` returns only the first page. */
async function listSandboxes(client: Sandboxes): Promise<Sandbox[]> {
  const ids: string[] = [];
  for await (const box of client.boxes.list({ page_size: SANDBOX_PAGE_SIZE })) {
    const id = box.id ?? box.name;
    if (id && box.status !== 'deleting') ids.push(id);
  }
  const sandboxes: Sandbox[] = [];
  for (let i = 0; i < ids.length; i += LIST_CONCURRENCY) {
    const batch = await Promise.all(ids.slice(i, i + LIST_CONCURRENCY).map((id) => nullIfNotFound(client.getSandbox(id))));
    sandboxes.push(...batch.filter((sandbox): sandbox is Sandbox => sandbox !== null));
  }
  return sandboxes;
}

/** LangSmith statuses: provisioning, ready, stopped, failed, deleting. */
function toStatus(status: string | undefined): InstanceInfo['status'] {
  if (status === 'failed') return 'error';
  return status === 'stopped' || status === 'deleting' ? 'stopped' : 'running';
}

async function run(sandbox: Sandbox, shell: string | undefined, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  // LangSmith counts whole seconds, and 0 is no timeout.
  const timeout = options.timeout === undefined ? 0 : Math.ceil(options.timeout / 1000);
  const hasEnv = options.env !== undefined && Object.keys(options.env).length > 0;
  const runOptions = {
    timeout,
    shell,
    ...((options.cwd || hasEnv) && {
      runConfig: { ...(options.cwd && { work_dir: options.cwd }), ...(hasEnv && { env_vars: options.env }) },
    }),
  };

  if (options.background) {
    // Its output is discarded: LangSmith pauses a command once about 1 MiB of its output is unread. An idleTimeout of
    // -1 keeps it running with no client connected.
    const handle = await sandbox.run(`exec >/dev/null 2>&1\n${command}`, { ...runOptions, wait: false, idleTimeout: -1 });
    await handle.close();
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
  }

  let stdout = '';
  let stderr = '';
  let exitCode: number;
  try {
    const result = await sandbox.run(command, {
      ...runOptions,
      onStdout: (data) => {
        stdout += data;
        options.onStdout?.(data);
      },
      onStderr: (data) => {
        stderr += data;
        options.onStderr?.(data);
      },
    });
    exitCode = result.exit_code;
  } catch (error) {
    if (!(error instanceof LangSmithCommandTimeoutError)) throw error;
    exitCode = TIMEOUT_EXIT_CODE;
  }
  const durationMs = Date.now() - startedAt;
  // A command that reaches its timeout is killed, which LangSmith reports as exit code -1 or 137 (SIGKILL).
  if (timeout > 0 && durationMs >= timeout * 1000 && (exitCode === -1 || exitCode === 137)) exitCode = TIMEOUT_EXIT_CODE;
  return { stdout, stderr, exitCode, durationMs };
}

const runCommand = (sandbox: Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
  run(sandbox, configOf(sandbox).shell, command, options);

/** File operations as shell commands, for those LangSmith has no endpoint for. */
const shellFiles = (sandbox: Sandbox) => new ShellFileSystem((command, options) => run(sandbox, '/bin/sh', command, options));

async function listSnapshots(client: Sandboxes): Promise<LangSmithSnapshot[]> {
  const snapshots: LangSmithSnapshot[] = [];
  for (;;) {
    const page = await client.listSnapshots({ limit: SNAPSHOT_PAGE_SIZE, offset: snapshots.length });
    snapshots.push(...page);
    if (page.length < SNAPSHOT_PAGE_SIZE) return snapshots;
  }
}

function toSnapshot(snapshot: LangSmithSnapshot): Snapshot {
  return {
    id: snapshot.id,
    provider: 'langsmith',
    createdAt: snapshot.created_at ? new Date(snapshot.created_at) : new Date(0),
    metadata: {
      name: snapshot.name,
      status: snapshot.status,
      sourceSandboxId: snapshot.source_sandbox_id,
      diskMiB: snapshot.fs_capacity_bytes / MIB,
      architecture: snapshot.architecture,
    },
  };
}

export const langsmith = defineProvider<Sandbox, LangSmithConfig, LangSmithSnapshot, Snapshot>({
  name: 'langsmith',
  sizes: langsmithSizes,
  methods: {
    instances: {
      // LangSmith has no field for an absolute lifetime, so `timeout` sets nothing: a sandbox exists until it is
      // destroyed, and stops when idle for `idleTtlSeconds`.
      create: async (config: LangSmithConfig, options?: CreateInstanceOptions) =>
        toResult(config, await createSandbox(config, options ?? {})),

      // Reads the sandbox without waking it when it is stopped.
      getById: async (config: LangSmithConfig, instanceId: string) => {
        const sandbox = await nullIfNotFound(getClient(config).getSandbox(instanceId));
        return sandbox && sandbox.status !== 'deleting' ? toResult(config, sandbox) : null;
      },

      // Every sandbox in the workspace the key can see, however it was created.
      list: async (config: LangSmithConfig) =>
        (await listSandboxes(getClient(config))).map((sandbox) => toResult(config, sandbox)),

      destroy: async (config: LangSmithConfig, instanceId: string) => {
        await nullIfNotFound(getClient(config).deleteSandbox(instanceId));
      },

      runCommand,
      streamCommand: runCommand,

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        const current = await clientOf(sandbox).getSandbox(idOf(sandbox));
        return {
          id: idOf(current),
          provider: 'langsmith',
          status: toStatus(current.status),
          createdAt: current.created_at ? new Date(current.created_at) : new Date(0),
          timeout: 0,
          metadata: {
            name: current.name,
            state: current.status,
            stateMessage: current.status_message,
            snapshotId: current.snapshot_id,
            vcpus: current.vCpus,
            memoryMiB: current.mem_bytes === undefined ? undefined : current.mem_bytes / MIB,
            diskMiB: current.fs_capacity_bytes === undefined ? undefined : current.fs_capacity_bytes / MIB,
            architecture: current.architecture,
            idleTtlSeconds: current.idle_ttl_seconds,
            labels: current.labels,
          },
        };
      },

      // A link that signs the browser in with a token and opens the port. The token lasts 24 hours, and anyone with
      // the link can use it.
      getUrl: async (sandbox: Sandbox, options: { port: number; protocol?: string; public?: boolean }): Promise<string> => {
        if (options.public) throw new Error('LangSmith port URLs always carry an access token; they cannot be public.');
        if (options.protocol && options.protocol !== 'https') {
          throw new Error(`LangSmith port URLs are https only (got '${options.protocol}').`);
        }
        const url = await clientOf(sandbox).serviceUrl(idOf(sandbox), { port: options.port, expiresInSeconds: PORT_URL_TTL_S });
        if (!(url instanceof ServiceUrl)) throw new Error(`LangSmith returned no token URL for port ${options.port}`);
        return url.browserUrl();
      },

      // A sandbox that is already stopped, for example by its idle timeout, counts as paused.
      pause: async (sandbox: Sandbox): Promise<void> => {
        const current = await clientOf(sandbox).getSandbox(idOf(sandbox));
        if (current.status !== 'stopped') await sandbox.stop();
      },
      resume: async (sandbox: Sandbox): Promise<void> => {
        await sandbox.start({ timeout: readyTimeoutS(configOf(sandbox)) });
      },
      pauseCapabilities: langsmithPauseCapabilities,

      lifetime: langsmithLifetime,
      commandLimit: langsmithCommandLimit,

      getInstance: (sandbox: Sandbox) => sandbox,

      // Lets getById skip looking for the router inside the sandbox, which would wake a stopped one.
      egressRequested: (sandbox: Sandbox) => sandbox.labels?.[EGRESS_LABEL] === 'true',

      filesystem: {
        readFile: async (sandbox: Sandbox, path: string): Promise<string> => new TextDecoder().decode(await sandbox.read(path)),
        // LangSmith creates missing parent directories.
        writeFile: async (sandbox: Sandbox, path: string, content: string): Promise<void> => sandbox.write(path, content),
        mkdir: async (sandbox: Sandbox, path: string) => shellFiles(sandbox).mkdir(path),
        readdir: async (sandbox: Sandbox, path: string) => shellFiles(sandbox).readdir(path),
        exists: async (sandbox: Sandbox, path: string) => shellFiles(sandbox).exists(path),
        remove: async (sandbox: Sandbox, path: string) => shellFiles(sandbox).remove(path),
      },
    },

    // Snapshots built from a container image.
    template: {
      create: async (config: LangSmithConfig, options: LangSmithTemplateOptions): Promise<LangSmithSnapshot> => {
        if (!options.image) throw new Error('template.create needs the container image to build from: { name, image }');
        return getClient(config).createSnapshot(options.name, options.image, (options.diskMiB ?? DEFAULT_TEMPLATE_DISK_MIB) * MIB, {
          timeout: SNAPSHOT_TIMEOUT_S,
        });
      },
      // Leaves out LangSmith's own system snapshots, which cannot be deleted.
      list: async (config: LangSmithConfig, options?: { limit?: number }): Promise<LangSmithSnapshot[]> =>
        (await listSnapshots(getClient(config)))
          .filter((snapshot) => !snapshot.source_sandbox_id && !snapshot.name.startsWith('system/'))
          .slice(0, options?.limit),
      delete: async (config: LangSmithConfig, templateId: string): Promise<void> => {
        await getClient(config).deleteSnapshot(templateId);
      },
    },

    // Snapshots captured from a sandbox: its filesystem, while it keeps running.
    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: false,
        destroysSource: false,
        source: 'kept',
        excludes: ['/dev/shm'],
        fork: true,
        createOptions: { ephemeral: false },
      },
      create: async (config: LangSmithConfig, instanceId: string, options?: CreateSnapshotOptions): Promise<Snapshot> =>
        toSnapshot(
          await getClient(config).captureSnapshot(instanceId, options?.name ?? `computesdk-${randomUUID()}`, {
            timeout: SNAPSHOT_TIMEOUT_S,
          }),
        ),
      list: async (config: LangSmithConfig, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const sourceId = options?.instanceId ?? options?.sandboxId;
        return (await listSnapshots(getClient(config)))
          .filter((snapshot) => snapshot.source_sandbox_id && (!sourceId || snapshot.source_sandbox_id === sourceId))
          .slice(0, options?.limit)
          .map(toSnapshot);
      },
      // Fails while a sandbox made from the snapshot still exists.
      delete: async (config: LangSmithConfig, snapshotId: string): Promise<void> => {
        await getClient(config).deleteSnapshot(snapshotId);
      },
    },
  },
});

export default langsmith;
