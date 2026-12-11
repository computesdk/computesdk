/** ComputeSDK adapter for Amber Level 0 microVM sandboxes. */

import { defineProvider, escapeShellArg } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ProviderConfig,
  RunCommandOptions,
  SnapshotCapabilities,
} from '@computesdk/provider';
import type { Snapshot } from 'computesdk';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import {
  AmberClient,
  AmberSandbox,
  resolveAmberConfig,
  validateAmberPerson,
  validateAmberTemplate,
  type AmberBoxData,
  type AmberConfig,
  type AmberCreateOptions,
  type AmberForkOptions,
  type AmberPerson,
} from './client.js';

export {
  AmberClient,
  AmberSandbox,
  amberTestHooks,
  connectPinnedDoor,
  resolveAmberConfig,
  validateAmberPerson,
  validateAmberTemplate,
  verifyDoorCertificate,
  verifyPlacementToken,
  type AmberBoxData,
  type AmberClientDependencies,
  type AmberConfig,
  type AmberCopyInOptions,
  type AmberCreateOptions,
  type AmberExecOptions,
  type AmberForkOptions,
  type AmberExecResult,
  type AmberPerson,
  type AmberWaitUntilPausedOptions,
  type PlacementAnswer,
} from './client.js';

const UNSUPPORTED_LARGE_SIZE = 'Amber Level 0 max discrete microVM size is l (8 vCPUs / 16 GiB).';
const SHAPES = {
  mu: { vcpus: 1, memoryMiB: 2_048 },
  s: { vcpus: 2, memoryMiB: 4_096 },
  m: { vcpus: 4, memoryMiB: 8_192 },
  l: { vcpus: 8, memoryMiB: 16_384 },
} as const;

/** Labels that mark a snapshot: a persistent fork that holds the source's memory and disk. */
const SNAPSHOT_LABEL = 'computesdk.snapshot';
const SNAPSHOT_SOURCE_LABEL = 'computesdk.source_id';
const SNAPSHOT_NAME_LABEL = 'computesdk.snapshot_name';
/** The site's label rules: keys and values of these characters, at most 16 labels on one sandbox. */
const LABEL_KEY = /^[A-Za-z0-9._-]{1,64}$/;
const LABEL_VALUE = /^[A-Za-z0-9._-]{0,64}$/;
const MAX_LABELS = 16;
const FORBIDDEN_LABEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** fork() adds one label of its own to find a fork whose reply was lost. */
const FORK_REQUEST_LABELS = 1;
/** A sandbox made with no timeout and no configured ttlSeconds gets a one-hour lease, restores included. */
const DEFAULT_LEASE_SECONDS = 3_600;
/** Directories that every Amber sandbox has, so a write into them needs no mkdir first. */
const BASE_DIRS = ['/', '/tmp', '/var/tmp', '/home/agent'];
/** Default ComputeSDK sandbox user (`V1-12`), which receives passwordless sudo inside the microVM boundary. */
const DEFAULT_PERSON: AmberPerson = Object.freeze({ name: 'amber', home: '/home/amber' });

/**
 * A fork clones the source's disk while the source pauses briefly, and boots the copy: files survive a restore,
 * running processes do not, and neither do the RAM-backed mounts.
 */
const SNAPSHOT_CAPABILITIES: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp', '/run', '/dev/shm'],
  fork: true,
  readiness: 'immediate',
};

/** One client for each provider config, so its sessions and Door sockets carry over between calls. */
const clients = new WeakMap<AmberConfig, AmberClient>();
const serialClients = new Map<string, AmberClient>();
const MAX_SERIAL_CLIENTS = 64;
const SERIAL_CONFIG_KEYS = new Set([
  'apiKey',
  'siteUrl',
  'baseUrl',
  'network',
  'size',
  'ttlSeconds',
  'timeout',
  'prewarmSessions',
  'person',
  'passPubkeys',
]);

type ResolvedAmberConfig = ReturnType<typeof resolveAmberConfig>;
type AmberProviderFactory = ReturnType<typeof defineProvider<AmberSandbox, AmberConfig>>;
type AmberProviderConfig = Parameters<AmberProviderFactory>[0];

function extractSerializablePerson(rawPerson: unknown): { ok: true; value: unknown } | { ok: false } {
  if (rawPerson === undefined || rawPerson === null) return { ok: true, value: rawPerson };
  const type = typeof rawPerson;
  if (type === 'function' || type === 'symbol' || type === 'bigint') return { ok: false };
  if (type !== 'object') return { ok: true, value: rawPerson };
  if (Array.isArray(rawPerson)) return { ok: false };
  const prototype = Object.getPrototypeOf(rawPerson);
  if (prototype !== Object.prototype && prototype !== null) return { ok: false };
  const copy: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(rawPerson)) {
    if (typeof key !== 'string') return { ok: false };
    const descriptor = Object.getOwnPropertyDescriptor(rawPerson, key);
    if (!descriptor || !('value' in descriptor)) return { ok: false };
    const fieldType = typeof descriptor.value;
    if (
      descriptor.value !== null
      && (fieldType === 'object' || fieldType === 'function' || fieldType === 'symbol' || fieldType === 'bigint')
    ) return { ok: false };
    copy[key] = descriptor.value;
  }
  return { ok: true, value: copy };
}

function extractSerializableConfig(
  rawConfig: unknown,
  options: { allowProcessRuntime?: boolean } = {},
): AmberConfig | undefined {
  if (!rawConfig || typeof rawConfig !== 'object') return undefined;
  const prototype = Object.getPrototypeOf(rawConfig);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const snapshot: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(rawConfig)) {
    const isProcessRuntime = key === 'processRuntime';
    if (
      typeof key !== 'string'
      || (!SERIAL_CONFIG_KEYS.has(key) && !(options.allowProcessRuntime && isProcessRuntime))
    ) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(rawConfig, key);
    if (!descriptor || !('value' in descriptor)) return undefined;
    if (key === 'person') {
      const extracted = extractSerializablePerson(descriptor.value);
      if (!extracted.ok) return undefined;
      snapshot.person = extracted.value;
      continue;
    }
    const type = typeof descriptor.value;
    if (
      descriptor.value !== null
      && (type === 'object' || type === 'function' || type === 'symbol' || type === 'bigint')
    ) return undefined;
    if (!isProcessRuntime) snapshot[key] = descriptor.value;
  }
  return snapshot as AmberConfig;
}

function isSerializableConfig(config: AmberConfig): boolean {
  return extractSerializableConfig(config) !== undefined;
}

function eagerClientConfig(rawConfig: AmberProviderConfig): AmberConfig | undefined {
  return extractSerializableConfig(rawConfig, { allowProcessRuntime: true });
}

function serialClientKey(resolved: ResolvedAmberConfig): string {
  const personKey = resolved.person === undefined
    ? 'unset'
    : resolved.person === null
      ? null
      : [resolved.person.name, resolved.person.home];
  return JSON.stringify([
    resolved.siteUrl,
    createHash('sha256').update(resolved.apiKey).digest('hex'),
    resolved.network,
    resolved.size,
    resolved.ttlSeconds,
    resolved.prewarmSessions,
    resolved.timeoutMs,
    resolved.passPubkeys,
    personKey,
  ]);
}

function clientFor(config: AmberConfig): AmberClient {
  if (isSerializableConfig(config)) {
    const resolved = resolveAmberConfig(config);
    const key = serialClientKey(resolved);
    let client = serialClients.get(key);
    if (client) {
      serialClients.delete(key);
      serialClients.set(key, client);
      return client;
    }
    const snapshot: AmberConfig = Object.freeze({
      apiKey: resolved.apiKey,
      siteUrl: resolved.siteUrl,
      network: resolved.network,
      ...(resolved.size ? { size: resolved.size } : {}),
      ttlSeconds: resolved.ttlSeconds,
      prewarmSessions: resolved.prewarmSessions,
      timeout: resolved.timeoutMs,
      passPubkeys: resolved.passPubkeys,
      ...(resolved.person !== undefined
        ? { person: resolved.person === null ? null : Object.freeze({ ...resolved.person }) }
        : {}),
    });
    client = new AmberClient(snapshot);
    serialClients.set(key, client);
    if (serialClients.size > MAX_SERIAL_CLIENTS) {
      const oldest = serialClients.keys().next().value;
      if (oldest !== undefined) serialClients.delete(oldest);
    }
    return client;
  }

  let client = clients.get(config);
  if (!client) {
    client = new AmberClient(config);
    clients.set(config, client);
  }
  return client;
}

/** Directories known to exist in each sandbox. A guess: a write that fails makes the directory and tries once more. */
const knownDirs = new WeakMap<AmberSandbox, Set<string>>();

function normalizeDirPath(path: string): string {
  const normalized = posix.normalize(path);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function addDirAncestors(dirs: Set<string>, path: string): void {
  for (let dir = normalizeDirPath(path); dir.startsWith('/') && !dirs.has(dir); dir = posix.dirname(dir)) {
    dirs.add(dir);
  }
}

function dirsOf(sandbox: AmberSandbox): Set<string> {
  let dirs = knownDirs.get(sandbox);
  if (!dirs) {
    dirs = new Set(BASE_DIRS);
    if (sandbox.homeDirKnown) addDirAncestors(dirs, sandbox.homeDir);
    knownDirs.set(sandbox, dirs);
  }
  return dirs;
}

function rememberDir(sandbox: AmberSandbox, path: string): void {
  addDirAncestors(dirsOf(sandbox), path);
}

function forgetDir(sandbox: AmberSandbox, target: string): void {
  const dirs = knownDirs.get(sandbox);
  if (!dirs) return;
  const cleaned = normalizeDirPath(target);
  const prefix = cleaned === '/' ? '/' : `${cleaned}/`;
  for (const entry of [...dirs]) {
    if (entry !== '/' && (entry === cleaned || entry.startsWith(prefix))) {
      dirs.delete(entry);
    }
  }
}

async function resolveSandboxPath(sandbox: AmberSandbox, path: string): Promise<string> {
  if (path.startsWith('/')) return posix.normalize(path);
  const home = await sandbox.resolveHomeDir();
  addDirAncestors(dirsOf(sandbox), home);
  return posix.join(home, path);
}

function isSnapshot(data: AmberBoxData): boolean {
  return data.labels?.[SNAPSHOT_LABEL] === 'true';
}

function snapshotOf(data: AmberBoxData, name?: string): Snapshot {
  return {
    id: data.id,
    provider: 'amber',
    createdAt: data.created_at ? new Date(data.created_at) : new Date(),
    metadata: {
      name: name ?? data.labels?.[SNAPSHOT_NAME_LABEL],
      sourceId: data.labels?.[SNAPSHOT_SOURCE_LABEL] ?? data.fork_of,
      state: data.state,
      size: data.size,
      labels: data.labels,
    },
  };
}

function createLabels(options?: CreateInstanceOptions): Record<string, string> | undefined {
  const direct = options?.labels;
  const source = direct && typeof direct === 'object' && !Array.isArray(direct) ? direct : options?.metadata;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const labels = Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  return Object.keys(labels).length ? labels : undefined;
}

function amberCreateOptions(config: AmberConfig, options?: CreateInstanceOptions): AmberCreateOptions {
  if (options?.snapshotId !== undefined && (options.network !== undefined || options.egress !== undefined)) {
    throw new Error('Amber forked sandboxes inherit their parent network mode, so snapshotId cannot be combined with network or egress overrides.');
  }
  if (options?.snapshotId !== undefined && options.person !== undefined) {
    throw new Error('Amber forked sandboxes inherit their parent user and home directory, so snapshotId cannot be combined with person overrides.');
  }
  let template: string | undefined;
  if (options?.templateId !== undefined) {
    if (typeof options.templateId !== 'string') {
      validateAmberTemplate(options.templateId);
    } else {
      const trimmedTemplate = options.templateId.trim();
      if (trimmedTemplate.length > 0) {
        template = validateAmberTemplate(trimmedTemplate);
      }
    }
  }
  if (options?.snapshotId !== undefined && template !== undefined) {
    throw new Error('Amber forked sandboxes inherit their parent disk image, so snapshotId cannot be combined with templateId overrides.');
  }
  const rawEgress = options?.egress;
  if (Array.isArray(rawEgress)) {
    throw new Error('Amber Level 0 does not support a native hostname allowlist. Use ComputeSDK egress router options instead.');
  }
  if (typeof rawEgress === 'string' && rawEgress !== 'none' && rawEgress !== 'public' && rawEgress !== 'default') {
    throw new Error(`Amber Level 0 does not support egress mode ${JSON.stringify(rawEgress)}.`);
  }
  const rawNetwork = options?.network;
  if (rawNetwork !== undefined && rawNetwork !== 'none' && rawNetwork !== 'public' && rawNetwork !== 'default') {
    throw new Error('Amber network must be "none", "public", or "default".');
  }
  if (typeof rawEgress === 'string' && rawNetwork !== undefined && rawNetwork !== rawEgress) {
    throw new Error(`Amber egress ${JSON.stringify(rawEgress)} conflicts with network ${JSON.stringify(rawNetwork)}.`);
  }
  const rawPerson = options?.snapshotId !== undefined
    ? undefined
    : options?.person !== undefined
      ? options.person
      : config.person !== undefined
        ? config.person
        : DEFAULT_PERSON;
  const person = rawPerson === undefined
    ? undefined
    : rawPerson === null
      ? null
      : validateAmberPerson(rawPerson);
  // A fork with no ttl_seconds inherits its parent's lease, and a snapshot has none: so a restore names the default.
  const timeoutTtl = options?.timeout === undefined
    ? (config.ttlSeconds === undefined ? DEFAULT_LEASE_SECONDS : config.ttlSeconds)
    : Math.max(1, Math.ceil(options.timeout / 1_000));
  return {
    size: options?.snapshotId !== undefined
      ? options.size as AmberCreateOptions['size'] | undefined
      : (options?.size as AmberCreateOptions['size'] | undefined) ?? config.size ?? 'mu',
    name: options?.name,
    labels: createLabels(options),
    // `none` gives the sandbox no network at all, not even the model gateway, so egress "none" is exact.
    network: rawNetwork ?? (rawEgress === 'none' || rawEgress === 'public' ? rawEgress : config.network),
    ttlSeconds: timeoutTtl,
    readyTimeoutMs: options?.readyTimeoutMs,
    ...(template !== undefined ? { template } : {}),
    ...(person !== undefined ? { person } : {}),
  };
}

/** A restore keeps the network of the snapshot it forks, so the provider-level network is not sent. */
function forkOptionsOf(mapped: AmberCreateOptions): AmberForkOptions {
  const { size, name, labels, ttlSeconds, readyTimeoutMs } = mapped;
  return { size, name, labels, ttlSeconds, readyTimeoutMs };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Aborted');
}

async function createAmberInstance(
  config: AmberConfig,
  options?: CreateInstanceOptions,
  suppliedClient?: AmberClient,
): Promise<{ instance: AmberSandbox; instanceId: string }> {
  const signal = options?.signal;
  if (signal?.aborted) throw abortReason(signal);
  const client = suppliedClient ?? clientFor(config);
  const mapped = amberCreateOptions(config, options);
  let sandbox: AmberSandbox;
  try {
    sandbox = options?.snapshotId !== undefined
      ? await client.fork(options.snapshotId, forkOptionsOf(mapped), options.envs)
      : await client.create(mapped, options?.envs);
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  }
  if (signal?.aborted) {
    await sandbox.destroy().catch(() => undefined);
    throw abortReason(signal);
  }
  return { instance: sandbox, instanceId: sandbox.id };
}

function statusOf(state: string | undefined): InstanceInfo['status'] {
  if (
    state === 'suspended'
    || state === 'paused'
    || state === 'deleting'
    || state === 'deleted'
    || state === 'stopped'
    || state === 'sleeping'
    || state === 'cold'
  ) return 'stopped';
  if (state === 'failed' || state === 'error' || state === 'lost') return 'error';
  return 'running';
}

function shellArg(value: string): string {
  const safeLeadingDash = value.startsWith('-') ? `./${value}` : value;
  return `"${escapeShellArg(safeLeadingDash)}"`;
}

async function mustRun(sandbox: AmberSandbox, command: string, operation: string): Promise<CommandResult> {
  const result = await sandbox.exec(command);
  if (result.exitCode !== 0) {
    throw new Error(`Amber failed to ${operation}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
  return result;
}

function parseDirectory(raw: string): FileEntry[] {
  return raw.split('\0').filter(Boolean).map((record) => {
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    const third = record.indexOf('\t', second + 1);
    if (first < 0 || second < 0 || third < 0) throw new Error('Amber returned an invalid directory listing');
    const kind = record.slice(0, first);
    const size = Number(record.slice(first + 1, second));
    const modified = Number(record.slice(second + 1, third));
    return {
      name: record.slice(third + 1),
      type: kind === 'd' ? 'directory' as const : 'file' as const,
      size: Number.isFinite(size) ? size : undefined,
      modified: Number.isFinite(modified) ? new Date(modified * 1_000) : undefined,
    };
  });
}

const makeProviderDefinition = (
  providerClientFor: (config: AmberConfig) => AmberClient,
): ProviderConfig<AmberSandbox, AmberConfig> => ({
  name: 'amber',
  sizes: (_config, profile) => {
    const native = profile.sizeClass === 'xs' || profile.sizeClass === 'sm'
      ? 'mu'
      : profile.sizeClass === 'md'
        ? 's'
        : profile.sizeClass === 'lg'
          ? 'm'
          : profile.sizeClass === 'xl'
            ? 'l'
            : undefined;
    if (!native) return { status: 'unsupported', reason: UNSUPPORTED_LARGE_SIZE };
    return { status: 'supported', nativeOptions: { size: native }, resolved: SHAPES[native] };
  },
  methods: {
    instances: {
      create: async (config, options) => createAmberInstance(config, options, providerClientFor(config)),

      getById: async (config, instanceId) => {
        const client = providerClientFor(config);
        const sandbox = await client.get(instanceId);
        return sandbox ? { instance: sandbox, instanceId: sandbox.id } : null;
      },

      // Snapshots are sandboxes too, kept asleep; they are listed by `snapshot.list`, not here.
      list: async (config) => {
        const client = providerClientFor(config);
        const sandboxes = await client.list();
        return sandboxes
          .filter((sandbox) => !isSnapshot(sandbox.data))
          .map((sandbox) => ({ instance: sandbox, instanceId: sandbox.id }));
      },

      destroy: async (config, instanceId) => {
        await providerClientFor(config).destroy(instanceId);
      },

      runCommand: async (sandbox, command, options?: RunCommandOptions): Promise<CommandResult> => {
        return sandbox.exec(command, {
          cwd: options?.cwd,
          env: options?.env,
          timeoutMs: options?.timeout,
          background: options?.background,
          onStdout: options?.onStdout,
          onStderr: options?.onStderr,
        });
      },

      // Amber's frame stream hands output over while the command writes it, so callbacks need no daemon and no port.
      streamCommand: async (sandbox, command, options: RunCommandOptions): Promise<CommandResult> => {
        return sandbox.exec(command, {
          cwd: options.cwd,
          env: options.env,
          timeoutMs: options.timeout,
          onStdout: options.onStdout,
          onStderr: options.onStderr,
        });
      },

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        const data = await sandbox.refresh();
        return {
          id: sandbox.id,
          provider: 'amber',
          status: statusOf(data.state),
          createdAt: data.created_at ? new Date(data.created_at) : new Date(),
          // A command with no timeout has no wall-clock deadline.
          timeout: 0,
          metadata: {
            state: data.state,
            size: data.size,
            template: data.template,
            vcpus: data.vcpus,
            memoryMiB: data.memory_mib,
            name: data.name,
            labels: data.labels,
            expiresAt: data.expires_at,
            forkOf: data.fork_of,
          },
        };
      },

      getUrl: async (_sandbox, options): Promise<string> => {
        throw new Error(`Amber Level 0 does not expose preview URLs through this provider (port ${options.port} requested).`);
      },

      lifetime: { defaultMs: 3_600_000, maxMs: 604_800_000 },
      extendLifetime: async (sandbox, ms) => {
        await sandbox.extendLease(Math.max(1, Math.ceil(ms / 1_000)));
      },

      getInstance: (sandbox): AmberSandbox => sandbox,

      // Every path is full before it reaches the sandbox: copies take only full paths, and a relative one means the
      // same place for every call, the directory that commands run in.
      filesystem: {
        readFile: async (sandbox, path): Promise<string> => {
          const target = await resolveSandboxPath(sandbox, path);
          return (await sandbox.copyOut(target)).toString('utf8');
        },

        writeFile: async (sandbox, path, content): Promise<void> => {
          const file = await resolveSandboxPath(sandbox, path);
          const parent = posix.dirname(file);
          const data = Buffer.from(content, 'utf8');
          const makeParent = async () => {
            await mustRun(sandbox, `mkdir -p -- ${shellArg(parent)}`, `create parent directory for ${path}`);
            rememberDir(sandbox, parent);
          };
          if (!dirsOf(sandbox).has(parent)) {
            await makeParent();
            await sandbox.copyIn(file, data);
            return;
          }
          // The parent was made or seen before. If a command removed it since, make it again and write once more.
          try {
            await sandbox.copyIn(file, data);
          } catch (error) {
            if ((error as { code?: string }).code !== 'copy_failed') throw error;
            knownDirs.delete(sandbox);
            await makeParent();
            await sandbox.copyIn(file, data);
          }
        },

        mkdir: async (sandbox, path): Promise<void> => {
          const dir = await resolveSandboxPath(sandbox, path);
          await mustRun(sandbox, `mkdir -p -- ${shellArg(dir)}`, `create ${path}`);
          rememberDir(sandbox, dir);
        },

        readdir: async (sandbox, path): Promise<FileEntry[]> => {
          const dir = await resolveSandboxPath(sandbox, path);
          const result = await sandbox.exec(
            `cd ${shellArg(dir)} 2>/dev/null || exit 9; find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'`,
          );
          if (result.exitCode === 9) throw new Error(`Amber cannot list ${path}: not a directory or not found`);
          if (result.exitCode !== 0) throw new Error(`Amber cannot list ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
          return parseDirectory(result.stdout);
        },

        exists: async (sandbox, path): Promise<boolean> => {
          const target = await resolveSandboxPath(sandbox, path);
          const result = await sandbox.exec(`test -e ${shellArg(target)}`);
          if (result.exitCode === 0) return true;
          if (result.exitCode === 1) return false;
          throw new Error(`Amber cannot test ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
        },

        remove: async (sandbox, path): Promise<void> => {
          const target = await resolveSandboxPath(sandbox, path);
          forgetDir(sandbox, target);
          await mustRun(sandbox, `rm -rf -- ${shellArg(target)}`, `remove ${path}`);
        },
      },
    },

    // Amber has no separate snapshot object. A snapshot is a persistent fork of the source's disk, labelled so it
    // can be listed. It sleeps while unused. `create({ snapshotId })` forks it again, so one snapshot restores into
    // many sandboxes, and it outlives its source.
    snapshot: {
      capabilities: SNAPSHOT_CAPABILITIES,

      create: async (config, instanceId, options?: CreateSnapshotOptions): Promise<Snapshot> => {
        const name = options?.name;
        const own: Record<string, string> = { [SNAPSHOT_LABEL]: 'true', [SNAPSHOT_SOURCE_LABEL]: instanceId };
        if (name !== undefined && name !== '' && LABEL_VALUE.test(name)) own[SNAPSHOT_NAME_LABEL] = name;
        // Metadata the site would refuse is left out, so it never makes the snapshot fail with a 400.
        const room = MAX_LABELS - Object.keys(own).length - FORK_REQUEST_LABELS;
        const extra = Object.entries(stringLabels(options?.metadata))
          .filter(([key, value]) => LABEL_KEY.test(key) && LABEL_VALUE.test(value) && !FORBIDDEN_LABEL_KEYS.has(key)
            // The site keeps first-copy=any for its operator.
            && !(key === 'first-copy' && value === 'any')
            && !Object.prototype.hasOwnProperty.call(own, key))
          .slice(0, room);
        const labels: Record<string, string> = { ...Object.fromEntries(extra), ...own };
        // fork() removes a fork that fails after the site placed it, so no half-made snapshot is left.
        // Snapshots sleep untouched until restored, so never prewarm Door sessions on them.
        const client = providerClientFor(config);
        const snapshot = await client.fork(instanceId, { labels, ttlSeconds: null, prewarm: false });
        return snapshotOf(snapshot.data, name);
      },

      list: async (config, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const source = options?.instanceId ?? options?.sandboxId;
        const client = providerClientFor(config);
        const sandboxes = await client.list();
        const found = sandboxes
          .map((sandbox) => sandbox.data)
          .filter((data) => isSnapshot(data) && (source === undefined || data.labels?.[SNAPSHOT_SOURCE_LABEL] === source))
          .map((data) => snapshotOf(data));
        return options?.limit !== undefined ? found.slice(0, options.limit) : found;
      },

      delete: async (config, snapshotId): Promise<void> => {
        // Snapshots and sandboxes share box IDs. The site's list names cold and sleeping boxes too, without waking them.
        const client = providerClientFor(config);
        const target = (await client.list()).find((sandbox) => sandbox.id === snapshotId);
        if (!target) return;
        if (!isSnapshot(target.data)) throw new Error(`Amber snapshot ${snapshotId} is a live sandbox, not a snapshot`);
        await client.destroy(snapshotId);
      },
    },
  },
});

export const amber: AmberProviderFactory = (rawConfig = {}) => {
  let bound: AmberClient | undefined;
  const eagerConfig = eagerClientConfig(rawConfig);
  if (eagerConfig) {
    try {
      bound = clientFor(eagerConfig);
    } catch {
      // Preserve lazy validation: sizes and snapshot capabilities do not require credentials.
    }
  }
  const providerClientFor = (config: AmberConfig): AmberClient => {
    bound ??= eagerConfig === undefined ? new AmberClient(config) : clientFor(eagerConfig);
    return bound;
  };
  return defineProvider<AmberSandbox, AmberConfig>(makeProviderDefinition(providerClientFor))(rawConfig);
};

function stringLabels(metadata?: Record<string, unknown>): Record<string, string> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  return Object.fromEntries(Object.entries(metadata).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export const amberProviderTestHooks = {
  shellArg,
  parseDirectory,
  amberCreateOptions,
  createAmberInstance,
  clientFor,
  DEFAULT_PERSON,
  SNAPSHOT_CAPABILITIES,
};

export default amber;
