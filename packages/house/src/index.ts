import {
  defineProvider,
  type CommandResult,
  type CreateInstanceOptions,
  type InstanceInfo,
  type InstanceSizeManager,
  type Provider,
  type ProviderSnapshotManager,
  type RunCommandOptions,
} from '@computesdk/provider';
import { HouseDev, HouseError, type CommandResult as HouseResult, type House, type HouseData, type HouseRef, type ResumeHouse, type SnapshotData, type StartHouse } from '@housedev/sdk';
import { houseCommandLimit, houseLifetime, housePauseCapabilities, houseSizes } from './metadata.js';

export { HouseError } from '@housedev/sdk';
export { houseMetadata, type HouseMetadataConfig, type HouseSize } from './metadata.js';

/** Fields of House's own API that ComputeSDK has no name for. See https://docs.house.dev/api/houses/start */
export type HouseCreateOptions = Pick<StartHouse, (typeof NATIVE_FIELDS)[number]>;

export interface HouseConfig {
  /** An API key from `house keys create`. Falls back to HOUSE_TOKEN. */
  apiKey?: string;
  /** Falls back to HOUSE_API_URL, then https://api.house.dev. */
  baseURL?: string;
  /** Work in this organization, by ID or name. */
  organization?: string;
  /** How long a house runs, in milliseconds, when a create does not say. House's own default is an hour. */
  timeout?: number;
  /** How long to wait for a house to be ready, in milliseconds. Five minutes by default. */
  readyTimeout?: number;
  /** How long to wait for a snapshot to be saved, in milliseconds. Ten minutes by default. */
  snapshotTimeout?: number;
  /** Used for every house, unless the create sets the same field. */
  createOptions?: HouseCreateOptions;
}

export interface HouseInstance {
  house: HouseRef;
  /** The timers the house had when this process paused it. A stopped house no longer has them. */
  timers?: ResumeHouse;
  /** Lifetime for a resume when `timers` is not known, in milliseconds. */
  timeout?: number;
  /** How long a resume waits for the house, in milliseconds. */
  readyTimeout?: number;
}

export interface HouseSnapshot extends SnapshotData {
  provider: 'house';
}

export interface HouseProvider extends Provider<HouseInstance, never, HouseSnapshot> {
  snapshot: ProviderSnapshotManager<HouseSnapshot>;
  readonly sizes: InstanceSizeManager;
}

const READY_TIMEOUT_MS = 300_000;
const SNAPSHOT_TIMEOUT_MS = 600_000;
const TIMEOUT_EXIT_CODE = 124;
const KILLED_EXIT_CODE = 137;

const NATIVE_FIELDS = [
  'size', 'address', 'environment', 'from_snapshot', 'idle_stop_seconds', 'no_auto_stop', 'temporary', 'private', 'network', 'inbound',
] as const satisfies readonly (keyof StartHouse)[];

/** Options that would change what the caller gets, and that House cannot honor. */
const UNSUPPORTED = [
  'image', 'templateId', 'volumes', 'egress', 'gpu', 'cpu', 'cpus', 'vcpus', 'memory', 'memoryMiB', 'memoryMb', 'memMiB', 'diskMiB', 'diskMb',
];

function connect(config: HouseConfig): HouseDev {
  return new HouseDev({ token: config.apiKey, baseUrl: config.baseURL, org: config.organization });
}

function startOptions(config: HouseConfig, options: CreateInstanceOptions): StartHouse {
  for (const key of UNSUPPORTED) {
    if (options[key] !== undefined) throw new Error(`House does not support the ${key} option.`);
  }
  const body: Record<string, unknown> = {};
  for (const key of NATIVE_FIELDS) {
    const value = options[key] ?? config.createOptions?.[key];
    if (value !== undefined) body[key] = value;
  }
  if (options.snapshotId) body.from_snapshot = options.snapshotId;
  if (options.envs && Object.keys(options.envs).length > 0) body.env = options.envs;

  const timeout = options.timeout ?? (body.no_auto_stop ? undefined : config.timeout);
  if (timeout !== undefined) {
    body.ttl_seconds = toSeconds(timeout);
    delete body.no_auto_stop;
  }
  return body as StartHouse;
}

async function waitUntilReady(house: House, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (house.data.state !== 'ready') {
    if (house.data.state !== 'provisioning') throw new Error(`House ${house.id} is ${house.data.state}, so it cannot be used.`);
    if (Date.now() >= deadline) throw new Error(`House ${house.id} was not ready after ${timeoutMs} ms.`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await house.refresh();
  }
}

function toInstance(house: House, { timeout, readyTimeout }: HouseConfig): { instance: HouseInstance; instanceId: string } {
  return { instance: { house, timeout, readyTimeout }, instanceId: house.id };
}

const isMissing = (error: unknown) => error instanceof HouseError && error.status === 404;

async function ignoreMissing(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function runCommand({ house }: HouseInstance, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  const { cwd, env, timeout } = options;
  if (options.background) {
    await house.commands.start(command, { cwd, env });
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startedAt };
  }
  const done = await house.run(command, { cwd, env, timeout: timeout || undefined });
  if (done.state === 'lost') throw new Error(`House ${house.id} stopped before the command ended.`);
  const { stdout, stderr } = done.output_truncated ? await wholeOutput(house, done) : done;
  const exitCode = done.timed_out ? TIMEOUT_EXIT_CODE : done.exit_code ?? KILLED_EXIT_CODE;
  return { stdout, stderr, exitCode, durationMs: Date.now() - startedAt };
}

/** The API keeps the last 256 KiB of each stream. The house's disk has all of it. */
async function wholeOutput(house: HouseRef, done: HouseResult): Promise<{ stdout: string; stderr: string }> {
  const { data } = await house.commands.get(done.id);
  const read = (stream: string) => house.files.readText(`~/.house/exec/${data.pid}.${stream}`);
  try {
    const [stdout, stderr] = await Promise.all([read('stdout'), read('stderr')]);
    return { stdout, stderr };
  } catch (error) {
    if (isMissing(error)) return done;
    throw error;
  }
}

const toSeconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

function info(house: HouseData): InstanceInfo {
  const running = house.state === 'ready' || house.state === 'provisioning';
  const stopped = house.state === 'stopped' || house.state === 'stopping';
  return {
    id: house.id,
    provider: 'house',
    status: running ? 'running' : stopped ? 'stopped' : 'error',
    createdAt: new Date(house.created_at),
    timeout: lifetimeOf(house),
    metadata: { size: house.size, uid: house.uid, state: house.state },
  };
}

/** How long this run of a house lasts in all, in milliseconds. 0 when nothing but idleness or a person stops it. */
function lifetimeOf(house: HouseData): number {
  return house.auto_stop_at ? Math.max(0, Date.parse(house.auto_stop_at) - Date.parse(house.started_at)) : 0;
}

function timersOf(house: HouseData): ResumeHouse {
  const timers: ResumeHouse = {};
  const lifetime = lifetimeOf(house);
  if (lifetime > 0) timers.ttl_seconds = toSeconds(lifetime);
  if (house.idle_stop_seconds) timers.idle_stop_seconds = house.idle_stop_seconds;
  return Object.keys(timers).length > 0 ? timers : { no_auto_stop: true };
}

async function timersForResume({ house, timers, timeout }: HouseInstance): Promise<ResumeHouse> {
  if (timers) return timers;
  // With no timers in the request, House keeps the idle stop, or else runs the house for an hour.
  if (timeout === undefined) return {};
  const { idle_stop_seconds } = (await house.refresh()).data;
  return { ttl_seconds: toSeconds(timeout), idle_stop_seconds };
}

async function getUrl({ house }: HouseInstance, options: { port: number; protocol?: string; public?: boolean }): Promise<string> {
  let shared: { url: string } | undefined;
  if (options.public === undefined) {
    // Sharing a port again would turn a public link private, so keep one that is there.
    shared = await house.ports.get(options.port).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
  }
  shared ??= await house.ports.share(options.port, { audience: options.public ? 'public' : 'private' });
  if (!options.protocol) return shared.url;
  const protocol = options.protocol.replace(/:?\/*$/, '');
  if (protocol !== 'https' && protocol !== 'wss') throw new Error(`House shares ports over https and wss, not ${protocol}.`);
  return shared.url.replace(/^https/, protocol);
}

const provide = defineProvider<HouseInstance, HouseConfig, never, HouseSnapshot>({
  name: 'house',
  sizes: houseSizes,
  methods: {
    instances: {
      lifetime: houseLifetime,
      commandLimit: houseCommandLimit,
      pauseCapabilities: housePauseCapabilities,

      async create(config, options = {}) {
        const client = connect(config);
        const body = startOptions(config, options);
        options.signal?.throwIfAborted();
        const house = await client.houses.start(body);
        try {
          await waitUntilReady(house, config.readyTimeout ?? READY_TIMEOUT_MS);
          options.signal?.throwIfAborted();
        } catch (error) {
          await house.delete().catch(() => undefined);
          throw error;
        }
        return toInstance(house, config);
      },

      async getById(config, instanceId) {
        try {
          const house = await connect(config).houses.get(instanceId);
          return toInstance(house, config);
        } catch (error) {
          if (isMissing(error)) return null;
          throw error;
        }
      },

      async list(config) {
        const found: { instance: HouseInstance; instanceId: string }[] = [];
        for await (const house of connect(config).houses.each({ all: true })) {
          found.push(toInstance(house, config));
        }
        return found;
      },

      destroy: (config, instanceId) => ignoreMissing(connect(config).house(instanceId).delete()),

      runCommand,
      getInfo: async ({ house }) => info((await house.refresh()).data),
      getUrl,

      async pause(instance) {
        const { data } = await instance.house.refresh();
        if (data.state === 'stopped') return;
        const timers = timersOf(data);
        await instance.house.stop();
        instance.timers = timers;
      },

      async resume(instance) {
        const house = await instance.house.resume(await timersForResume(instance));
        instance.timers = undefined;
        await waitUntilReady(house, instance.readyTimeout ?? READY_TIMEOUT_MS);
      },

      async getExpiresAt({ house }) {
        const { auto_stop_at: at } = (await house.refresh()).data;
        return at ? new Date(at) : null;
      },

      async extendLifetime({ house }, ms) {
        const { auto_stop_at: at, idle_stop_seconds } = (await house.refresh()).data;
        if (!at) return;
        const left = Math.max(0, Date.parse(at) - Date.now());
        await house.setTimers({ ttl_seconds: toSeconds(left + ms), idle_stop_seconds });
      },

      filesystem: {
        readFile: ({ house }, path) => house.files.readText(path),
        async writeFile({ house }, path, content) {
          await house.files.write(path, content);
        },
        async mkdir({ house }, path) {
          await house.files.mkdir(path);
        },
        async readdir({ house }, path) {
          const { entries, truncated } = await house.files.list(path, { limit: 1000 });
          if (truncated) throw new Error(`${path} has more than 1000 entries. List it with a command instead.`);
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.type === 'directory' ? ('directory' as const) : ('file' as const),
            size: entry.size,
            modified: new Date(entry.modified_at),
          }));
        },
        exists: ({ house }, path) => house.files.exists(path),
        remove: ({ house }, path) => ignoreMissing(house.files.delete(path, { recursive: true })),
      },
    },

    snapshot: {
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'immediate' },

      async create(config, instanceId, options) {
        const saved = await connect(config).house(instanceId).saveSnapshot({ name: options?.name });
        await saved.waitUntilReady({ timeout: config.snapshotTimeout ?? SNAPSHOT_TIMEOUT_MS });
        return { ...saved.data, provider: 'house' };
      },

      async list(config, options) {
        const from = options?.instanceId ?? options?.sandboxId;
        const saved = (await connect(config).snapshots.list()).map(({ data }) => data);
        return saved
          .filter((snapshot) => !from || snapshot.house_id === from)
          .slice(0, options?.limit)
          .map((snapshot) => ({ ...snapshot, provider: 'house' as const }));
      },

      delete: (config, snapshotId) => ignoreMissing(connect(config).snapshots.delete(snapshotId)),
    },
  },
});

export function house(config: HouseConfig = {}): HouseProvider {
  return provide(config) as unknown as HouseProvider;
}
