/**
 * Buddy provider for ComputeSDK.
 *
 * Buddy serves Ubuntu sandboxes from a pre-warmed pool, so `create` returns a
 * sandbox that is already booting and commands submitted to it are queued until
 * it is up. The provider does not wait for `RUNNING` on create — that keeps
 * time-to-first-command at the warm-pool latency instead of a poll interval.
 *
 * Snapshots are Buddy's only reusable image, so `compute.template.*` is mapped
 * onto them. `pause()`/`resume()` stop a sandbox and start the same one again
 * (also reachable as `stop()`/`start()` on `getInstance()`).
 *
 * @see https://buddy.works/docs/api/sandboxes
 */

import { buddyLifetime } from './metadata';
import { defineProvider, runCommandViaShell } from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  ListSnapshotsOptions,
  ListTemplatesOptions,
  InstanceInfo,
} from '@computesdk/provider';
import type { Snapshot } from 'computesdk';

import type { BuddyApiClient } from '@buddy-works/sandbox-sdk';
import { whenBooted } from './boot.js';
import { buildShellCommand, runCommand, type BuddyRunCommandOptions } from './commands.js';
import * as fs from './filesystem.js';
import {
  BUDDY_DISK_MIB,
  BUDDY_SIZE_PRESETS,
  buddyMetadata,
  buddyRegions,
  buddySizes,
  buddyPauseCapabilities,
} from './metadata.js';
import { createSnapshot, deleteSnapshot, listSnapshots } from './snapshots.js';
import {
  PROVIDER,
  applyProtocol,
  endpointMatchesPort,
  endpointPublicUrl,
  generateSandboxName,
  getClient,
  getSandboxData,
  isNotFound,
  isUnroutableId,
  mapStatus,
  normalizePort,
  resolveConfig,
  resolveResources,
  sleep,
  statusOf,
  toEndpointPayload,
  toEndpointUpdate,
  toHandle,
  toIdentifier,
  type BuddyConfig,
  type BuddyEndpoint,
  type BuddyPortInput,
  type BuddySandboxHandle,
  type ResolvedBuddyConfig,
} from './utils.js';

export { BUDDY_DISK_MIB, BUDDY_SIZE_PRESETS, buddyMetadata };

/** Deleting a just-created sandbox occasionally answers 5xx while succeeding. */
const DESTROY_ATTEMPTS = 3;
const DESTROY_RETRY_DELAY_MS = 500;

/** A tunnel is registered instantly but takes a moment to get its public URL. */
const URL_WAIT_TIMEOUT_MS = 15_000;
const URL_WAIT_POLL_MS = 250;

/**
 * Deletes a sandbox, retrying transient server failures. "Already gone" is the
 * state the caller asked for, so it counts as success.
 */
export async function deleteSandbox(client: BuddyApiClient, sandboxId: string): Promise<void> {
  for (let attempt = 1; attempt <= DESTROY_ATTEMPTS; attempt++) {
    try {
      await client.deleteSandboxById({ path: { id: sandboxId } });
      return;
    } catch (error) {
      if (isNotFound(error)) return;
      const status = statusOf(error);
      const retryable = status !== undefined && status >= 500;
      if (!retryable || attempt === DESTROY_ATTEMPTS) throw error;
      await sleep(DESTROY_RETRY_DELAY_MS);
    }
  }
}

export const buddy = defineProvider<BuddySandboxHandle, BuddyConfig, any, Snapshot>({
  name: PROVIDER,
  regions: buddyRegions,

  // The framework rejects `sizeClass` combined with `resources`, `cpu`, `cpus`,
  // `vcpus`, `memory`, `memoryMb`, `memoryMiB` or `memMiB` before this runs.
  sizes: buddySizes,

  methods: {
    instances: {
      lifetime: buddyLifetime,
      create: async (config: BuddyConfig, options?: CreateInstanceOptions) => {
        const resolved = resolveConfig(config);
        const created = await getClient(resolved).addSandbox({
          body: buildCreateBody(resolved, options),
        });

        const sandbox = toHandle(resolved, created, new Date(), false);
        try {
          await ensureTimeout(sandbox, idleWindow(resolved, options));
        } catch (error) {
          // The framework has no id yet, so nothing else could clean this up.
          await deleteSandbox(sandbox.client, sandbox.sandboxId).catch(() => {});
          throw error;
        }
        return { instance: sandbox, instanceId: sandbox.sandboxId };
      },

      getById: async (config: BuddyConfig, sandboxId: string) => {
        const resolved = resolveConfig(config);
        try {
          const data = await getSandboxData(resolved, sandboxId);
          const sandbox = toHandle(resolved, data);
          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (isNotFound(error) || isUnroutableId(error)) return null;
          throw error;
        }
      },

      list: async (config: BuddyConfig) => {
        const resolved = resolveConfig(config);
        const response = await getClient(resolved).getSandboxes({});

        // The listing carries ids only; details are fetched on demand by
        // getInfo, so listing a hundred sandboxes stays a single request.
        return (response.sandboxes ?? [])
          .filter(entry => Boolean(entry.id))
          .map(entry => {
            const sandbox = toHandle(resolved, entry);
            return { instance: sandbox, instanceId: sandbox.sandboxId };
          });
      },

      destroy: async (config: BuddyConfig, sandboxId: string) =>
        deleteSandbox(getClient(resolveConfig(config)), sandboxId),

      runCommand: async (
        sandbox: BuddySandboxHandle,
        command: string,
        options?: BuddyRunCommandOptions,
      ) => runUnbounded(sandbox, command, options),

      // `runCommand` already forwards `onStdout`/`onStderr` from Buddy's own
      // log stream. Without this the factory would ignore that and bootstrap
      // its Node-based streaming daemon inside the sandbox instead.
      streamCommand: runUnbounded,

      getInfo: async (sandbox: BuddySandboxHandle): Promise<InstanceInfo> => {
        const data = await getSandboxData(sandbox.config, sandbox.sandboxId);
        sandbox.endpoints = data.endpoints ?? sandbox.endpoints;

        return {
          id: sandbox.sandboxId,
          provider: PROVIDER,
          status: mapStatus(data.status),
          createdAt: sandbox.createdAt,
          // No fixed lifetime; Buddy's `timeout` is the inactivity stop, reported in metadata.
          timeout: 0,
          metadata: {
            idleTimeout: data.timeout != null ? data.timeout * 1000 : sandbox.timeout,
            createdAtIsReconnectTime: sandbox.createdAtIsReconnectTime,
            identifier: data.identifier ?? sandbox.identifier,
            name: data.name,
            os: data.os,
            resources: data.resources,
            buddyStatus: data.status,
            setupStatus: data.setup_status,
            workspace: sandbox.config.workspace,
            project: sandbox.config.project,
            region: sandbox.config.region,
            endpoints: (data.endpoints ?? []).map(endpoint => ({
              name: endpoint.name,
              port: Number(endpoint.endpoint),
              type: endpoint.type,
              url: endpointPublicUrl(endpoint),
            })),
          },
        };
      },

      getUrl: async (sandbox: BuddySandboxHandle, options: { port: number; protocol?: string }) =>
        getUrl(sandbox, options),

      getInstance: (sandbox: BuddySandboxHandle) => sandbox,

      // Stop/start under the same id. The disk survives except `/tmp`, which
      // is cleared on boot; running processes do not.
      pause: (sandbox: BuddySandboxHandle) => sandbox.stop(),
      resume: (sandbox: BuddySandboxHandle) => sandbox.start(),
      pauseCapabilities: buddyPauseCapabilities,

      filesystem: {
        readFile: (sandbox: BuddySandboxHandle, path: string) => fs.readFile(sandbox, path),
        writeFile: (sandbox: BuddySandboxHandle, path: string, content: string) =>
          fs.writeFile(sandbox, path, content),
        mkdir: (sandbox: BuddySandboxHandle, path: string) => fs.mkdir(sandbox, path),
        readdir: (sandbox: BuddySandboxHandle, path: string) => fs.readdir(sandbox, path),
        exists: (sandbox: BuddySandboxHandle, path: string) => fs.exists(sandbox, path),
        remove: (sandbox: BuddySandboxHandle, path: string) => fs.remove(sandbox, path),
      },
    },

    snapshot: {
      // A restore boots a new sandbox from the whole root disk; processes and
      // the `/dev/shm` tmpfs are not kept. The source keeps running.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false },
      create: (config: BuddyConfig, sandboxId: string, options?: { name?: string }) =>
        createSnapshot(resolveConfig(config), sandboxId, options),
      list: (config: BuddyConfig, options?: ListSnapshotsOptions) =>
        listSnapshots(resolveConfig(config), options),
      delete: (config: BuddyConfig, snapshotId: string) =>
        deleteSnapshot(resolveConfig(config), snapshotId),
    },

    /**
     * Buddy has no separate template entity — a snapshot is the reusable image,
     * and `create({ templateId })` boots from one. So listing and deleting
     * templates operate on snapshots, and creating one points the caller at
     * `compute.snapshot.create`, which is where an image comes from.
     */
    template: {
      create: async () => {
        throw new Error(
          'Buddy does not have templates as a separate entity. Snapshot a ' +
          'configured sandbox instead: const snapshot = await compute.snapshot.create(sandboxId), ' +
          'then boot from it with compute.sandbox.create({ snapshotId: snapshot.id }).',
        );
      },
      list: (config: BuddyConfig, options?: ListTemplatesOptions) =>
        listSnapshots(resolveConfig(config), options),
      delete: (config: BuddyConfig, templateId: string) =>
        deleteSnapshot(resolveConfig(config), templateId),
    },
  },
});

/**
 * Buddy's `timeout` is an inactivity stop (see `buddyLifetime`). A requested
 * lifetime raises it so an idle sandbox is not stopped before that lifetime ends.
 */
function idleWindow(config: ResolvedBuddyConfig, options?: CreateInstanceOptions): number {
  return Math.max(options?.timeout ?? 0, config.timeout);
}

/** Buddy takes whole seconds; rounding up keeps the sandbox alive at least as long as asked. */
export function toSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

function buildCreateBody(config: ResolvedBuddyConfig, options: CreateInstanceOptions = {}) {
  const name = options.name ?? generateSandboxName();
  const timeoutMs = idleWindow(config, options);
  // `templateId` is accepted alongside `snapshotId` because Buddy's template
  // methods are backed by snapshots — both carry a snapshot id.
  const snapshotId = options.snapshotId ?? options.templateId;

  const body: Record<string, unknown> = {
    name,
    identifier: toIdentifier(name),
    os: options.image ?? config.os,
    timeout: toSeconds(timeoutMs),
  };

  const resources = resolveResources(options, config.resources);
  if (resources) body.resources = resources;

  // Buddy-specific create options, passed through as they are named in the API.
  if (options.firstBootCommands) body.first_boot_commands = options.firstBootCommands;
  if (options.appDir) body.app_dir = options.appDir;
  if (options.tags) body.tags = options.tags;

  const ports = options.ports ?? config.ports;
  if (ports?.length) {
    body.endpoints = ports.map((port: BuddyPortInput) =>
      toEndpointPayload(normalizePort(port, config)));
  }
  if (options.envs && Object.keys(options.envs).length > 0) {
    body.variables = Object.entries(options.envs).map(([key, value]) => ({ key, value }));
  }
  if (snapshotId) body.snapshot_id = snapshotId;

  return body as any;
}

/**
 * Buddy's create-from-snapshot request has no `timeout` field (the SDK schema
 * strips it), so a sandbox booted from a snapshot comes back with whatever the
 * snapshot carried. Patch it afterwards when it differs from what was asked.
 */
export async function ensureTimeout(
  sandbox: BuddySandboxHandle,
  timeoutMs: number,
): Promise<void> {
  const seconds = toSeconds(timeoutMs);
  if (toSeconds(sandbox.timeout) === seconds) return;
  const updated = await whenBooted(sandbox, () => sandbox.client.updateSandbox({
    path: { id: sandbox.sandboxId },
    body: { timeout: seconds } as any,
  }));
  sandbox.timeout = updated.timeout != null ? updated.timeout * 1000 : seconds * 1000;
}

/**
 * Endpoint updates in flight, per remote sandbox. Buddy replaces the whole
 * endpoint list on update, so two concurrent `getUrl` calls built from the same
 * list would each drop the other's port — they run one after another instead.
 * Keyed by installation + sandbox id rather than by handle: `getById` and
 * `list` hand out a fresh handle each time for the same remote sandbox.
 */
const endpointUpdates = new Map<string, Promise<unknown>>();

function endpointUpdateKey(sandbox: BuddySandboxHandle): string {
  return `${sandbox.config.apiUrl}|${sandbox.config.workspace}|${sandbox.sandboxId}`;
}

function getUrl(
  sandbox: BuddySandboxHandle,
  options: { port: number; protocol?: string },
): Promise<string> {
  const key = endpointUpdateKey(sandbox);
  const previous = endpointUpdates.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => openPort(sandbox, options));
  endpointUpdates.set(key, next);
  // Drop the entry once nothing newer is queued behind it, so the map only
  // ever holds sandboxes with an update actually in flight.
  next.catch(() => {}).finally(() => {
    if (endpointUpdates.get(key) === next) endpointUpdates.delete(key);
  });
  return next;
}

async function openPort(
  sandbox: BuddySandboxHandle,
  options: { port: number; protocol?: string },
): Promise<string> {
  const { port, protocol } = options;
  const existing = await findEndpointUrl(sandbox, port);
  if (existing) return applyProtocol(existing, protocol);

  const desired = normalizePort({ port }, sandbox.config);
  // Buddy replaces the whole endpoint list on update, so previously opened
  // tunnels have to be sent back or they would be torn down here.
  const kept = sandbox.endpoints
    .filter(endpoint => !endpointMatchesPort(endpoint, port))
    .map(toEndpointUpdate);

  // Buddy refuses configuration changes while the sandbox is still starting.
  const updated = await whenBooted(sandbox, () => sandbox.client.updateSandbox({
    path: { id: sandbox.sandboxId },
    body: { endpoints: [...kept, toEndpointPayload(desired)] } as any,
  }));
  sandbox.endpoints = (updated.endpoints ?? sandbox.endpoints) as BuddyEndpoint[];

  const deadline = Date.now() + URL_WAIT_TIMEOUT_MS;
  for (;;) {
    const url = await findEndpointUrl(sandbox, port);
    if (url) return applyProtocol(url, protocol);
    if (Date.now() >= deadline) {
      throw new Error(
        `Buddy opened a tunnel to port ${port} on sandbox ${sandbox.sandboxId} ` +
        `but published no public URL within ${URL_WAIT_TIMEOUT_MS / 1000}s.`,
      );
    }
    await sleep(URL_WAIT_POLL_MS);
  }
}

async function findEndpointUrl(
  sandbox: BuddySandboxHandle,
  port: number,
): Promise<string | undefined> {
  const data = await getSandboxData(sandbox.config, sandbox.sandboxId);
  sandbox.endpoints = data.endpoints ?? [];
  const match = sandbox.endpoints.find(endpoint => endpointMatchesPort(endpoint, port));
  return match ? endpointPublicUrl(match) : undefined;
}

export type { BuddyConfig, BuddySandboxHandle as BuddySandbox } from './utils.js';
export type { BuddyRunCommandOptions } from './commands.js';

/**
 * The longest command Buddy runs in one go: `exec` answers after 60 s and
 * `execs` stops a command after 90 minutes (see commands.ts). A foreground
 * shell command with no timeout, or a longer one, runs as a shell job polled
 * by short `exec` calls, killed in the sandbox only at the caller's timeout.
 */
const MAX_EXECS_TIMEOUT_MS = 90 * 60_000;

function runUnbounded(
  sandbox: BuddySandboxHandle,
  command: string,
  options: BuddyRunCommandOptions = {},
) {
  if ((options.runtime ?? 'BASH') === 'BASH' && !options.background
    && (!options.timeout || options.timeout > MAX_EXECS_TIMEOUT_MS)) {
    // The job's own reads wait at most 25 s, inside exec's 60 s, so they take
    // the one-request `exec` route (no timeout of their own).
    return runCommandViaShell(
      (cmd, opts) => runAnyLength(sandbox, cmd, { ...opts, timeout: undefined }),
      command,
      { ...options, timeout: options.timeout || undefined },
    );
  }
  return runAnyLength(sandbox, command, options);
}

/** Buddy's exec API rejects a command longer than this many bytes. */
const BUDDY_COMMAND_CAP_BYTES = 16_384;

/**
 * Runs a shell command of any length. Buddy refuses a command over 16 KB, and
 * the `cwd`/`env` wrapping counts toward that, so a longer BASH command is
 * written to a script file and run as `bash <file>`, with `cwd` and `env`
 * still applied to the short outer line.
 */
async function runAnyLength(
  sandbox: BuddySandboxHandle,
  command: string,
  options: BuddyRunCommandOptions = {},
) {
  const bash = (options.runtime ?? 'BASH') === 'BASH';
  if (!bash || Buffer.byteLength(buildShellCommand(command, options)) <= BUDDY_COMMAND_CAP_BYTES) {
    return runCommand(sandbox, command, options);
  }
  const path = `/tmp/computesdk-cmd-${crypto.randomUUID()}.sh`;
  await fs.writeFile(sandbox, path, command);
  return runCommand(sandbox, `bash ${path}; rc=$?; rm -f ${path}; exit $rc`, options);
}
