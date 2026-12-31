/**
 * KookaBox provider: Linux boxes for AI agents and untrusted code (https://kookabox.dev), through the `kookabox` SDK.
 */
import { defineProvider, escapeShellArg, extendFromNowMs, lifetimeSeconds } from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';
import type { Snapshot } from 'computesdk';
import { KookaBox, KookaBoxError } from 'kookabox';
import type { Box, CreateBoxOptions, Image, Snapshot as BoxSnapshot } from 'kookabox';
import {
  KOOKABOX_MAX_COMMAND_MS,
  kookaboxCommandLimit,
  kookaboxConcurrentCommands,
  kookaboxLifetime,
  kookaboxPauseCapabilities,
  kookaboxRegions,
  kookaboxSizes,
  kookaboxSnapshotCapabilities,
} from './metadata';
import type { KookaboxConfig } from './metadata';
import { OutputTail, outputOf } from './output';
import { startProcess } from './process';

export { KOOKABOX_SIZES, kookaboxMetadata } from './metadata';
export type { KookaboxConfig } from './metadata';

/** The native instance: a `Box` of the `kookabox` SDK. */
export type KookaboxSandbox = Box;

/** KookaBox's own create options, passed next to ComputeSDK's. */
export type KookaboxCreateOptions = Pick<
  CreateBoxOptions,
  'isolation' | 'cpu' | 'memoryMb' | 'diskMb' | 'packages' | 'repo' | 'sleepAfterSeconds' | 'startCommand' | 'wakeOnVisit' | 'privatePreviews' | 'network' | 'protectedSites' | 'spendLimit'
>;

/** Commands start here, and so do relative paths. */
const HOME = '/workspace';
/** The shortest lifetime KookaBox takes. */
const MIN_LIFETIME_S = 60;

const env = (name: string) => (typeof process === 'undefined' ? undefined : process.env?.[name]);

function client(config: KookaboxConfig): KookaBox {
  const apiKey = config.apiKey || env('KOOKABOX_API_KEY');
  if (!apiKey) {
    throw new Error(
      'Missing KookaBox API key.\n\n' +
        'Create one at https://app.kookabox.dev/keys\n' +
        "Then pass it: kookabox({ apiKey: 'xxx' })\n" +
        'Or set KOOKABOX_API_KEY in your environment.',
    );
  }
  return new KookaBox({ apiKey, ...(config.apiUrl ? { baseUrl: config.apiUrl } : {}) });
}

/** `undefined` when KookaBox answers that it doesn't exist; every other error throws. */
async function ifFound<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof KookaBoxError && error.code === 'not_found') return undefined;
    throw error;
  }
}

const lifetime = (ms: number) => Math.max(MIN_LIFETIME_S, lifetimeSeconds(ms));

export function createOptions(config: KookaboxConfig, options: CreateInstanceOptions & KookaboxCreateOptions = {}): CreateBoxOptions {
  const timeout = options.timeout ?? config.timeout;
  const { isolation, cpu, memoryMb, diskMb, packages, repo, sleepAfterSeconds, startCommand, wakeOnVisit, privatePreviews, network, protectedSites, spendLimit } = options;
  return {
    isolation, cpu, memoryMb, diskMb, packages, repo, sleepAfterSeconds, startCommand, wakeOnVisit, privatePreviews, network, protectedSites, spendLimit,
    name: options.name,
    metadata: options.metadata && Object.fromEntries(Object.entries(options.metadata).map(([key, value]) => [key, String(value)])),
    ...(options.snapshotId ? { snapshot: options.snapshotId } : { image: options.templateId ?? options.image }),
    // Secrets are the environment of everything that runs in the box, so they also reach commands after getById().
    ...(options.envs && Object.keys(options.envs).length > 0 ? { secrets: options.envs } : {}),
    ...(timeout === undefined ? {} : { timeoutSeconds: lifetime(timeout), onTimeout: config.onTimeout ?? 'delete' }),
  };
}

async function runCommand(box: Box, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  const { cwd, env: variables } = options;
  if (options.background) {
    await box.programs.start(command, { cwd, env: variables });
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
  }
  const timeout = Math.min(options.timeout ?? KOOKABOX_MAX_COMMAND_MS, KOOKABOX_MAX_COMMAND_MS);
  const stdout = new OutputTail();
  const stderr = new OutputTail();
  // Always streamed: a quiet command then sends signs of life, so no HTTP timeout on the way ends it.
  const { exitCode, timedOut } = await box.run(command, {
    cwd,
    env: variables,
    timeoutSeconds: Math.max(1, Math.ceil(timeout / 1000)),
    onStdout: (text) => {
      stdout.add(text);
      options.onStdout?.(text);
    },
    onStderr: (text) => {
      stderr.add(text);
      options.onStderr?.(text);
    },
  });
  return { ...outputOf(stdout, stderr), exitCode: timedOut ? 124 : exitCode, durationMs: Date.now() - startedAt, ...(timedOut ? { timedOut } : {}) };
}

const absolute = (path: string) => (path.startsWith('/') ? path : `${HOME}/${path}`);
const quoted = (path: string) => `"${escapeShellArg(absolute(path))}"`;

async function shell(box: Box, command: string, task: string): Promise<string> {
  const { exitCode, stdout, stderr } = await runCommand(box, command);
  if (exitCode !== 0) throw new Error(`Failed to ${task}: ${stderr.trim() || `exit code ${exitCode}`}`);
  return stdout;
}

function toSnapshot(snapshot: BoxSnapshot): Snapshot {
  const { id, name, status, boxId, image, isolation, sizeMb } = snapshot;
  return { id, provider: 'kookabox', createdAt: new Date(snapshot.createdAt * 1000), metadata: { name, status, boxId, image, isolation, sizeMb } };
}

export const kookabox = defineProvider<KookaboxSandbox, KookaboxConfig, Image, Snapshot>({
  name: 'kookabox',
  sizes: kookaboxSizes,
  regions: kookaboxRegions,
  methods: {
    instances: {
      lifetime: kookaboxLifetime,
      commandLimit: kookaboxCommandLimit,
      concurrentCommands: kookaboxConcurrentCommands,
      pauseCapabilities: kookaboxPauseCapabilities,

      create: async (config, options) => {
        const box = await client(config).boxes.create(createOptions(config, options));
        return { instance: box, instanceId: box.id };
      },
      getById: async (config, instanceId) => {
        const box = await ifFound(() => client(config).boxes.get(instanceId));
        return box ? { instance: box, instanceId: box.id } : null;
      },
      list: async (config) => (await client(config).boxes.list()).map((box) => ({ instance: box, instanceId: box.id })),
      destroy: async (config, instanceId) => {
        await ifFound(async () => (await client(config).boxes.get(instanceId)).delete());
      },

      runCommand,
      streamCommand: runCommand,
      startProcess,

      getInfo: async (box): Promise<InstanceInfo> => {
        await box.refresh();
        return {
          id: box.id,
          provider: 'kookabox',
          // Paused, sleeping, stopped and blocked boxes exist, but nothing runs in them.
          status: box.status === 'running' ? 'running' : box.status === 'unreachable' ? 'error' : 'stopped',
          createdAt: new Date(box.createdAt * 1000),
          timeout: (box.timeoutSeconds ?? 0) * 1000,
          metadata: { ...box.metadata, name: box.name, state: box.status, image: box.image, isolation: box.isolation, resources: box.resources },
        };
      },

      // Every port has a URL already. Access belongs to the whole box, so without `public` it stays as it is.
      getUrl: async (box, { port, protocol, public: open, newToken }) => {
        if (open && newToken) throw new Error('A public KookaBox URL has no token to replace.');
        await box.refresh();
        const wasPrivate = box.privatePreviews;
        // Making the box private would break the URLs of its other ports, so that has to be asked for.
        if (newToken && !wasPrivate && open === undefined) {
          throw new Error('This KookaBox box has public URLs, so there is no token to replace. Pass public: false to make them all private.');
        }
        const wanted = newToken ? true : open === undefined ? wasPrivate : !open;
        if (wanted !== wasPrivate) await box.setPrivatePreviews(wanted);
        else if (newToken) await box.newPreviewKey();
        const url = box.previewUrl(port);
        return protocol === 'ws' || protocol === 'wss' ? url.replace(/^https:/, 'wss:') : url;
      },
      replacesUrlTokens: true,

      pause: async (box) => {
        await box.pause();
      },
      resume: async (box) => {
        await box.resume();
      },

      getExpiresAt: async (box) => {
        await box.refresh();
        return box.expiresAt === null ? null : new Date(box.expiresAt * 1000);
      },
      extendLifetime: async (box, ms) => {
        await box.refresh();
        if (box.expiresAt === null) return;
        // KookaBox counts a new limit from now.
        await box.setTimeout(lifetime(extendFromNowMs(box.expiresAt * 1000, ms)), { onTimeout: box.onTimeout ?? undefined });
      },

      getInstance: (box) => box,

      filesystem: {
        readFile: (box, path) => box.files.read(absolute(path)),
        writeFile: async (box, path, content) => {
          await box.files.write(absolute(path), content);
        },
        mkdir: async (box, path) => {
          await shell(box, `mkdir -p -- ${quoted(path)}`, `create ${path}`);
        },
        readdir: async (box, path): Promise<FileEntry[]> => {
          // `/.` follows a link to a folder. Names end with a zero byte, because they can hold a line break.
          const out = await runCommand(box, `find ${quoted(`${path}/.`)} -mindepth 1 -maxdepth 1 -printf '%Y %s %T@ %f\\0'`);
          if (out.exitCode !== 0) throw new Error(`Failed to list ${path}: ${out.stderr.trim()}`);
          if (out.truncated) throw new Error(`Failed to list ${path}: it has too many entries`);
          return out.stdout.split('\0').filter(Boolean).map((entry) => {
            const [kind, size, modified] = entry.split(' ', 3) as [string, string, string];
            return {
              name: entry.slice(kind.length + size.length + modified.length + 3),
              type: kind === 'd' ? 'directory' : 'file',
              size: Number(size),
              modified: new Date(Number(modified) * 1000),
            };
          });
        },
        exists: async (box, path) => (await runCommand(box, `test -e ${quoted(path)}`)).exitCode === 0,
        remove: async (box, path) => {
          await shell(box, `rm -rf -- ${quoted(path)}`, `remove ${path}`);
        },
      },
    },

    snapshot: {
      capabilities: kookaboxSnapshotCapabilities,
      create: async (config, instanceId, options) => toSnapshot(await (await client(config).boxes.get(instanceId)).saveSnapshot({ name: options?.name })),
      list: async (config, options) => {
        const source = options?.instanceId ?? options?.sandboxId;
        const snapshots = (await client(config).snapshots.list()).filter((snapshot) => source === undefined || snapshot.boxId === source);
        return snapshots.slice(0, options?.limit).map(toSnapshot);
      },
      delete: async (config, snapshotId) => {
        await ifFound(async () => (await client(config).snapshots.get(snapshotId)).delete());
      },
      waitUntilReady: async (config, snapshotId, options) => {
        const snapshot = await client(config).snapshots.get(snapshotId);
        await snapshot.wait(options?.timeoutMs === undefined ? {} : { timeoutSeconds: options.timeoutMs / 1000 });
      },
    },

    // Templates are KookaBox's images. A box of your own to start from is a snapshot.
    template: {
      create: async () => {
        throw new Error('KookaBox has no template builds. Set up a box and save it with snapshot.create() instead.');
      },
      list: async (config, options) => (await client(config).images.list()).slice(0, options?.limit),
      delete: async () => {
        throw new Error("KookaBox's images can't be deleted. Delete a snapshot with snapshot.delete().");
      },
    },
  },
});

export default kookabox;
