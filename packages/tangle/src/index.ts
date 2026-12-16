/**
 * Tangle Sandbox provider for ComputeSDK, a thin adapter over @tangle-network/sandbox.
 */

import { tangleCommandLimit, tangleLifetime, tanglePauseCapabilities } from './metadata';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { NetworkError, NotFoundError, Sandbox, SandboxError, type CreateSandboxOptions, type SandboxInstance, type SandboxStatus, type SnapshotResult } from '@tangle-network/sandbox';
import { defineProvider, escapeShellArg, resolveVolumeRef, withVolumeSettle } from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';
import type { Volume, VolumeMount } from 'computesdk';

const DEFAULT_BASE_URL = 'https://sandbox.tangle.tools';
const SNAPSHOT_NAME_TAG = 'computesdk-name.';
/** The most the runtime allows per command; the SDK accepts whole ms from 100 to 600000 and defaults to 30 s. */
const EXEC_TIMEOUT_MS = 600_000;
/** Every status `getById` returns; `deleted` records are history. */
const LISTED_STATUSES: SandboxStatus[] = ['pending', 'provisioning', 'running', 'stopped', 'failed', 'expired'];
/** Statuses a sandbox does not leave for `running` on its own. */
const ENDED = new Set<SandboxStatus>(['stopped', 'expired', 'deleted']);
/** 503 codes the SDK gives up on when no host has room; such a refusal allocated nothing. */
const NO_ROOM = new Set<string>(['CAPACITY_EXHAUSTED', 'HOST_PRESSURE']);

export interface TangleConfig {
  /** API key; falls back to TANGLE_API_KEY. */
  apiKey?: string;
  /** Sandbox API endpoint; falls back to TANGLE_SANDBOX_BASE_URL, then https://sandbox.tangle.tools. */
  baseUrl?: string;
  /** Default environment ID or OCI image reference, e.g. `node:22`. */
  image?: string;
  /** Set false for command and file workloads that do not need a managed agent. */
  agent?: boolean;
  /** Tangle isolation runtime. Omit to let the platform place the sandbox. */
  runtimeBackend?: CreateSandboxOptions['runtime'];
  /** Default CPU cores. */
  cpu?: number;
  /** Default memory in MB. */
  memory?: number;
  /** Default disk in GB. */
  disk?: number;
  /** Default maximum sandbox lifetime in milliseconds. */
  timeout?: number;
}

const env = (name: string): string | undefined =>
  typeof process !== 'undefined' ? process.env?.[name] : undefined;

// The native client tracks in-flight creates to distribute a burst across runners.
// A weak key lets the native client go when its provider configuration is collected.
const clients = new WeakMap<TangleConfig, { apiKey: string; baseUrl: string; sdk: Sandbox }>();

/** Credentials are checked when a call needs them; constructing the SDK client does no I/O. */
function client(config: TangleConfig): Sandbox {
  const apiKey = (config.apiKey || env('TANGLE_API_KEY'))?.trim();
  if (!apiKey) {
    throw new Error('Missing Tangle API key: pass tangle({ apiKey }) or set TANGLE_API_KEY. Create one at https://sandbox.tangle.tools.');
  }
  const baseUrl = config.baseUrl || env('TANGLE_SANDBOX_BASE_URL') || DEFAULT_BASE_URL;
  const cached = clients.get(config);
  if (cached && cached.apiKey === apiKey && cached.baseUrl === baseUrl) return cached.sdk;
  const sdk = new Sandbox({ apiKey, baseUrl });
  clients.set(config, { apiKey, baseUrl, sdk });
  return sdk;
}

// Native snapshots are scoped to a source sandbox. Keep both IDs in the public handle so
// a second process can restore or delete it after the source instance has been retired.
function snapshotSource(id: string): { fromSandboxId: string; fromSnapshot: string } {
  const match = /^([A-Za-z0-9_-][A-Za-z0-9._-]*):([A-Za-z0-9_-][A-Za-z0-9._-]*)$/.exec(id);
  if (!match) throw new TypeError('Expected a snapshot ID returned by the Tangle provider.');
  return { fromSandboxId: match[1], fromSnapshot: match[2] };
}

type WorkspaceCapture = Pick<SnapshotResult, 'snapshotId' | 'sizeBytes' | 'remoteSync'> & { createdAt: Date | string; tags?: string[] };

function workspaceSnapshot(sandboxId: string, snapshot: WorkspaceCapture) {
  const tags = snapshot.tags ?? [];
  const nameTag = tags.find(tag => tag.startsWith(SNAPSHOT_NAME_TAG));
  return {
    id: `${sandboxId}:${snapshot.snapshotId}`, provider: 'tangle', createdAt: new Date(snapshot.createdAt),
    metadata: {
      sandboxId, snapshotId: snapshot.snapshotId, tags, sizeBytes: snapshot.sizeBytes,
      ...(snapshot.remoteSync && { remoteSync: snapshot.remoteSync }),
      ...(nameTag ? { name: Buffer.from(nameTag.slice(SNAPSHOT_NAME_TAG.length), 'base64url').toString('utf8') } : {}),
    },
  };
}

async function waitForSnapshot(config: TangleConfig, id: string, options?: { timeoutMs?: number }): Promise<void> {
  const { fromSandboxId, fromSnapshot } = snapshotSource(id);
  const timeoutMs = options?.timeoutMs ?? 300_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be a positive, 32-bit integer.');
  }
  const sdk = client(config);
  const signal = AbortSignal.timeout(timeoutMs);
  let pollMs = 200;
  try {
    for (;;) {
      const result = await sdk.listSnapshots({ sandboxId: fromSandboxId, signal }).catch((error: unknown) => {
        if (error instanceof NetworkError) return undefined;
        if (error instanceof SandboxError) {
          if ([408, 429, 500, 502, 503, 504].includes(error.status)) return undefined;
          throw Object.assign(new Error(`Tangle could not list snapshots (HTTP ${error.status}).`), { cause: error });
        }
        throw error;
      });
      const row = result?.snapshots.find(row => row.sandboxId === fromSandboxId && row.snapshotId === fromSnapshot);
      if (row?.remoteSync === 'failed') throw new Error(`Tangle remote sync failed for snapshot ${id}.`);
      // A deleted source is listed from its remote repository. Live captures need an explicit sync acknowledgement.
      if (row?.remoteSync === 'synced' || (row?.sandboxExists === false && row.remoteSync === undefined)) return;
      await delay(pollMs, undefined, { signal });
      pollMs = Math.min(2 * pollMs, 2_000);
    }
  } catch (error) {
    if (signal.aborted) throw new Error(`Timed out after ${timeoutMs} ms waiting for Tangle snapshot ${id} to reach remote storage.`);
    throw error;
  }
}

type LaunchOptions = Pick<CreateSandboxOptions, 'workspace' | 'backend' | 'cwd' | 'ownerContext'>;

/** Select a durable workspace directly or via an inline AgentProfile. */
export type TangleCreateOptions = CreateInstanceOptions & LaunchOptions;

function hasLaunchOptions(options: LaunchOptions): boolean {
  return options.workspace !== undefined || options.backend !== undefined ||
    options.cwd !== undefined || options.ownerContext !== undefined;
}

function createOptions(config: TangleConfig, options: TangleCreateOptions): CreateSandboxOptions {
  const source = options.snapshotId === undefined ? undefined : snapshotSource(options.snapshotId);
  if (source && options.templateId !== undefined) {
    throw new TypeError('Choose one Tangle create source: snapshotId or templateId.');
  }
  if (options.runtime !== undefined) {
    throw new Error('Tangle does not map runtime names; select an image such as "node:22" or "python:3.12-slim".');
  }
  const runtimeBackend: unknown = options.runtimeBackend === undefined ? config.runtimeBackend : options.runtimeBackend;
  if (runtimeBackend !== undefined && runtimeBackend !== 'docker' && runtimeBackend !== 'firecracker') {
    throw new TypeError('Tangle runtimeBackend must be docker or firecracker.');
  }
  // A saved template brings its own image, so the configured default image does not override it.
  const environment = options.image ?? (options.templateId === undefined ? config.image : undefined);
  const cpuCores = options.cpu ?? config.cpu;
  const memoryMB = options.memory ?? config.memory;
  const diskGB = options.disk ?? config.disk;
  const timeout = options.timeout ?? config.timeout;
  const agent: unknown = options.agent === undefined ? config.agent : options.agent;
  if (agent !== undefined && typeof agent !== 'boolean') {
    throw new TypeError('Tangle agent must be a boolean.');
  }
  if (options.ownerContext !== undefined && options.ownerContext !== 'inherit' && options.ownerContext !== 'isolated') {
    throw new TypeError('Tangle ownerContext must be inherit or isolated.');
  }
  const named = options.workspace !== undefined || options.backend?.profile?.workspace !== undefined;
  if (named && (options.ephemeral || options.bare)) {
    throw new TypeError('A named Tangle workspace requires a managed sandbox with durable storage.');
  }
  // Always keyed, so a create whose outcome is unknown can be joined. The default name comes from the
  // key, so a create sent again with the same key carries the same body.
  const idempotencyKey = typeof options.idempotencyKey === 'string' ? options.idempotencyKey : randomUUID();
  return {
    name: options.name ?? `computesdk-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 8)}`,
    ...source,
    // The native SDK validates paths and both selectors, then checks the server's confirmation.
    workspace: options.workspace,
    backend: options.backend,
    cwd: options.cwd,
    ownerContext: options.ownerContext,
    ...(agent !== undefined ? { agent } : {}),
    ...(runtimeBackend !== undefined ? { runtime: runtimeBackend } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(options.templateId !== undefined ? { templateId: options.templateId } : {}),
    ...(cpuCores !== undefined || memoryMB !== undefined || diskGB !== undefined
      ? { resources: { cpuCores, memoryMB, diskGB } } : {}),
    // A timeout is how long the box lives, as on E2B, Modal and Vercel. Tangle suspends an idle box
    // (no API calls) after its idle window, which also stops a detached process left running in it,
    // so the idle window is set to the timeout too.
    ...(timeout !== undefined
      ? { maxLifetimeSeconds: Math.ceil(timeout / 1000), idleTimeoutSeconds: Math.ceil(timeout / 1000) }
      : {}),
    ...(options.ephemeral !== undefined ? { ephemeral: options.ephemeral } : {}),
    ...(options.envs ? { env: options.envs } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
    ...(options.volumes?.length ? { volumes: options.volumes.map(volumeMount) } : {}),
    idempotencyKey,
  };
}

/** A ComputeSDK mount names a volume by handle, id or name; the API takes the id or name as volumeId. */
function volumeMount(mount: VolumeMount): { volumeId: string; mountPath: string } {
  const ref = resolveVolumeRef(mount.volume);
  const volumeId = ref.id ?? ref.name;
  if (!volumeId) throw new TypeError('A Tangle volume mount needs a volume id or name.');
  // A Tangle volume has one writer and mounts read-write.
  if (mount.readOnly) throw new TypeError('Tangle volumes mount read-write only.');
  return { volumeId, mountPath: mount.mountPath };
}

interface TangleVolume extends Volume {
  id: string;
  name: string;
  /** The volume's size cap in bytes. */
  sizeBytes: number;
  /** Bytes currently stored. */
  storedBytes: number;
  /** The sandbox that holds the volume's single writer slot, if any. */
  attachedSandboxId: string | null;
  createdAt: string;
}

async function volumeAnswer(response: Response, what: string): Promise<unknown> {
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Tangle could not ${what} (HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}).`);
  }
  return response.json();
}

function toVolume(row: unknown): TangleVolume {
  const v = row as Partial<TangleVolume> | null;
  if (!v || typeof v.id !== 'string' || typeof v.name !== 'string') throw new Error('Tangle returned no usable volume.');
  return { ...v, id: v.id, name: v.name, sizeBytes: Number(v.sizeBytes), storedBytes: Number(v.storedBytes ?? 0), attachedSandboxId: v.attachedSandboxId ?? null, createdAt: String(v.createdAt) };
}

/** A sandbox that is already gone counts as deleted. */
async function remove(sdk: Sandbox, id: string): Promise<void> {
  try {
    await sdk.delete(id);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
  }
}

/** Deletes a sandbox that did not start, keeping the start failure as the error. */
async function discard(sdk: Sandbox, id: string, failure: unknown): Promise<void> {
  await remove(sdk, id).catch((cleanup: unknown) => {
    const message = `Tangle sandbox ${id} did not start (${String(failure)}) and was not deleted (${String(cleanup)}).`;
    throw Object.assign(new Error(message), { cause: failure });
  });
}

function outcomeUnknown(error: unknown, request: CreateSandboxOptions): boolean {
  if (!(error instanceof SandboxError)) return true;
  // An unconfirmed workspace can carry a resource ID without proving this call allocated it.
  if (hasLaunchOptions(request) && (!error.retryable || error.resourceId !== undefined)) return false;
  if (error.allocationId !== undefined || error.createFailureDisposition === 'not-admitted' || NO_ROOM.has(error.code)) return false;
  return !(error.status >= 400 && error.status < 500 && !error.retryable);
}

/** Sends the create once more when its outcome is unknown; the same idempotency key joins the first attempt. */
async function admit(sdk: Sandbox, request: CreateSandboxOptions): Promise<SandboxInstance> {
  try {
    return await sdk.create(request);
  } catch (error) {
    if (!outcomeUnknown(error, request)) throw error;
    return sdk.create(request).catch((joined: unknown) => {
      // Keep the first failure reachable when the second fails too, unless the second carries its own cause.
      if (joined instanceof Error && !('cause' in joined)) Object.assign(joined, { cause: error });
      throw joined;
    });
  }
}

function status(sandbox: SandboxInstance): InstanceInfo['status'] {
  switch (sandbox.status) {
    case 'pending':
    case 'provisioning':
    case 'running':
      return 'running';
    case 'failed':
      return 'error';
    default:
      return 'stopped';
  }
}

async function createInstance(config: TangleConfig, options: TangleCreateOptions) {
  const sdk = client(config);
  const request = createOptions(config, options);
  // A retry with a generated key can replay an earlier allocation after a lost reply.
  const requireReceipt = hasLaunchOptions(request) || typeof options.idempotencyKey === 'string';
  const owned = (receipt: { outcome: string } | null | undefined): boolean =>
    receipt?.outcome === 'created' || (!requireReceipt && !receipt);
  let sandbox: SandboxInstance;
  try {
    sandbox = await admit(sdk, request);
  } catch (error) {
    // Only the SDK's allocation ID is eligible for cleanup, never a resource ID alone.
    if (error instanceof SandboxError && error.allocationId !== undefined && owned(error.createReceipt)) {
      await discard(sdk, error.allocationId, error);
    }
    throw error;
  }
  try {
    if (ENDED.has(sandbox.status)) throw new Error(`Tangle sandbox ${sandbox.id} is ${sandbox.status}.`);
    // create() waits only while pending or provisioning; this also waits for the filesystem.
    await sandbox.waitFor('running');
  } catch (error) {
    if (owned(sandbox.createReceipt())) await discard(sdk, sandbox.id, error);
    throw error;
  }
  // The shared factory can destroy a returned instance after a late abort or egress failure.
  // Do not expose a replay to either cleanup path, even if the signal is still live.
  if ((options.signal || options.egress) && !owned(sandbox.createReceipt())) {
    throw Object.assign(new Error(`Tangle sandbox ${sandbox.id} was not confirmed new. Reattach with getById().`),
      { resourceId: sandbox.id, idempotencyKey: request.idempotencyKey, fallback: false });
  }
  return { instance: sandbox, instanceId: sandbox.id };
}

const provider = defineProvider<SandboxInstance, TangleConfig>({
  name: 'tangle',
  methods: {
    instances: {
      lifetime: tangleLifetime,
      commandLimit: tangleCommandLimit,
      create: (config, options: TangleCreateOptions = {}) => {
        const launch = createInstance(config, options);
        if (!hasLaunchOptions(options)) return launch;
        // ComputeSDK otherwise retries the request on another provider, losing the selection.
        return launch.catch((error: unknown) => {
          throw Object.assign(error instanceof Error ? error : new Error(String(error)), { fallback: false });
        });
      },

      getById: async (config, instanceId) => {
        const sandbox = await client(config).get(instanceId);
        return sandbox && sandbox.status !== 'deleted' ? { instance: sandbox, instanceId: sandbox.id } : null;
      },

      // Without a limit the API returns every match, so one request lists every sandbox not deleted.
      list: async (config) =>
        (await client(config).list({ status: LISTED_STATUSES })).map((sandbox) => ({ instance: sandbox, instanceId: sandbox.id })),

      destroy: async (config, instanceId) => remove(client(config), instanceId),

      pauseCapabilities: tanglePauseCapabilities,
      pause: (sandbox) => sandbox.stop(),
      resume: (sandbox) => sandbox.resume(),

      runCommand: async (sandbox, command, options: RunCommandOptions = {}): Promise<CommandResult> => {
        const start = Date.now();
        // The runtime's cwd field only accepts paths inside the workspace, so change directory in the shell.
        const script = options.cwd ? `cd "${escapeShellArg(options.cwd)}" || exit $?\n${command}` : command;
        if (options.background) {
          // 0 is no limit: a background command runs until it exits or the sandbox stops.
          await sandbox.process.spawn(script, { env: options.env, timeoutMs: options.timeout ?? 0 });
          return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
        }
        const result = await sandbox.exec(script, { env: options.env, timeoutMs: options.timeout ?? EXEC_TIMEOUT_MS });
        return { ...result, durationMs: Date.now() - start };
      },

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        await sandbox.refresh();
        return {
          id: sandbox.id,
          provider: 'tangle',
          status: status(sandbox),
          createdAt: sandbox.createdAt,
          // Each start or resume begins a new lifetime interval.
          timeout: sandbox.expiresAt ? Math.max(0, sandbox.expiresAt.getTime() - (sandbox.startedAt ?? sandbox.createdAt).getTime()) : 0,
          metadata: { ...sandbox.metadata, name: sandbox.name, resources: sandbox.resources },
        };
      },

      getUrl: async (sandbox, { port, protocol }) => {
        const url = new URL(await sandbox.network.exposePort(port));
        if (protocol) url.protocol = `${protocol}:`;
        return url.toString();
      },

      getInstance: (sandbox) => sandbox,

      filesystem: {
        readFile: (sandbox, path) => sandbox.read(path),
        writeFile: async (sandbox, path, content) => { await sandbox.write(path, content); },
        mkdir: (sandbox, path) => sandbox.fs.mkdir(path, { recursive: true }),
        readdir: async (sandbox, path): Promise<FileEntry[]> => (await sandbox.fs.list(path)).map((entry) => ({
          name: entry.name,
          type: entry.isDir ? 'directory' : 'file',
          size: entry.size,
          modified: entry.modTime,
        })),
        exists: (sandbox, path) => sandbox.fs.exists(path),
        remove: (sandbox, path) => sandbox.fs.delete(path, { recursive: true }),
      },
    },
    snapshot: {
      capabilities: { scope: 'volume', path: '/home/agent', memory: false, destroysSource: false, fork: true, readiness: 'eventual' },
      waitUntilReady: waitForSnapshot,
      create: async (config, sandboxId, options) => {
        // ComputeSDK treats scope as a hint. Every capture has the advertised volume scope.
        if (options?.metadata && Object.keys(options.metadata).length) throw new Error('Tangle workspace snapshots accept tags, not custom metadata.');
        const sandbox = await client(config).get(sandboxId);
        if (!sandbox) throw new Error(`Tangle sandbox ${sandboxId} was not found.`);
        const tags = options?.name ? [SNAPSHOT_NAME_TAG + Buffer.from(options.name).toString('base64url')] : [];
        const snapshot = await sandbox.snapshot({ tags, idempotencyKey: randomUUID() });
        return workspaceSnapshot(sandboxId, snapshot);
      },
      list: async (config, options) => {
        const sandboxId = options?.instanceId ?? options?.sandboxId;
        const result = await client(config).listSnapshots({ sandboxId });
        if (!result.customerSnapshotsComplete) {
          throw new Error('Tangle could not list all snapshots. Retry or filter by source instance ID.');
        }
        const customer = result.snapshots.filter(row => row.countsTowardLimit !== false);
        const rows = options?.limit === undefined ? customer : customer.slice(0, options.limit);
        return rows.map(row => workspaceSnapshot(row.sandboxId, row));
      },
      delete: async (config, id) => {
        const { fromSandboxId, fromSnapshot } = snapshotSource(id);
        // This endpoint also accepts retained snapshots whose source can no longer be loaded with get().
        const response = await client(config).fetch(`/v1/sandboxes/${fromSandboxId}/snapshots/${fromSnapshot}`, { method: 'DELETE' });
        if (response.status === 404) { await response.body?.cancel(); return; }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Tangle could not delete snapshot ${id} (HTTP ${response.status}).`);
        }
        const receipt = await response.json() as { outcome?: string };
        if (receipt.outcome !== 'deleted' && receipt.outcome !== 'already_absent') {
          throw new Error(`Tangle did not confirm deletion of snapshot ${id}.`);
        }
      },
    },
    volume: {
      create: async (config, options) => {
        const body = { name: options.name, ...(options.sizeBytes !== undefined ? { sizeBytes: options.sizeBytes } : {}) };
        const response = await client(config).fetch('/v1/volumes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return toVolume((await volumeAnswer(response, `create volume ${options.name}`) as { volume?: unknown }).volume);
      },
      get: async (config, idOrName) => {
        const response = await client(config).fetch(`/v1/volumes/${encodeURIComponent(idOrName)}`);
        if (response.status === 404) { await response.body?.cancel(); return null; }
        return toVolume((await volumeAnswer(response, `read volume ${idOrName}`) as { volume?: unknown }).volume);
      },
      list: async (config) => {
        const response = await client(config).fetch('/v1/volumes');
        const answer = await volumeAnswer(response, 'list volumes') as { volumes?: unknown[] };
        return (answer.volumes ?? []).map(toVolume);
      },
      // A volume is busy (409) until the sandbox that last wrote it has been destroyed and its bytes saved.
      delete: async (config, idOrName) => {
        await withVolumeSettle(async () => {
          const response = await client(config).fetch(`/v1/volumes/${encodeURIComponent(idOrName)}`, { method: 'DELETE' });
          if (response.status === 404) { await response.body?.cancel(); return; }
          if (response.status === 409) {
            await response.body?.cancel();
            throw Object.assign(new Error(`Tangle volume ${idOrName} is still attached.`), { status: 409 });
          }
          await volumeAnswer(response, `delete volume ${idOrName}`);
        }, { deadlineMs: 60_000, intervalMs: 500 });
      },
    },
  },
});

// Keep the generated provider intact and type both aliases for its open-ended create options.
type Provider = ReturnType<typeof provider>;
type Instances = Omit<Provider['instances'], 'create'> & {
  create(options?: TangleCreateOptions): ReturnType<Provider['instances']['create']>;
};
type TangleProvider = Omit<Provider, 'instances' | 'sandbox'> & { readonly instances: Instances; readonly sandbox: Instances };
export const tangle: (config: Parameters<typeof provider>[0]) => TangleProvider = provider;
export { tangleMetadata } from './metadata';
export type { TangleMetadataConfig } from './metadata';
