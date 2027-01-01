/**
 * floo provider for ComputeSDK, on floo's Node client (npm `floo-sandbox`).
 *
 * floo's client takes Modal's names (`apps.fromName`, `images.fromRegistry`, `sandboxes.create`,
 * `sb.exec`, `sb.filesystem.*`, volumes), so this maps the same way `@computesdk/modal` does, with
 * floo's differences:
 *
 * - Sizes are fixed: small 1 vCPU / 512 MiB, medium 2 / 2048, large 4 / 4096, xlarge 8 / 16384.
 *   A request runs on the smallest size that holds it; one larger than xlarge is refused.
 * - `create` refuses options it does not know, so only floo's own are passed on.
 * - Sandboxes are persistent by default (`persistent: false` turns it off): a persistent sandbox
 *   keeps what runs in it between commands, can pause and resume, and lives a day at most.
 * - Pause and resume are floo's `experimentalPause` / `experimentalResume`; the handle
 *   `getInstance()` returns offers them too.
 */
import { defineProvider, isValidInstanceSizeShape, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle } from '@computesdk/provider';
import { FlooClient, NotFoundError, SandboxFilesystemNotFoundError } from 'floo-sandbox';
import { createHash } from 'node:crypto';

export interface FlooConfig {
  /** floo API key; defaults to FLOO_API_KEY. */
  apiKey?: string;
  /** floo API base URL; defaults to FLOO_API_URL, then https://api.getfloo.com. */
  apiUrl?: string;
  /** Org to act in, for a key that can reach more than one; defaults to FLOO_ORG_ID. */
  orgId?: string;
  /** The floo app sandboxes run under; defaults to FLOO_APP_NAME, then a name derived from the org or key. */
  appName?: string;
  /** Sandbox lifetime in ms when the caller gives none (default 15 minutes). */
  timeout?: number;
  /** Create persistent sandboxes (default true). */
  persistent?: boolean;
}

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

export const FLOO_API_URL = 'https://api.getfloo.com';
/**
 * The default image: Node 22 with git, curl and openssl. Every floo host builds it before it
 * takes sandboxes, so a default create builds nothing. For Docker, use `preset: 'docker'`.
 */
export const DEFAULT_IMAGE = 'node:22';
const DEFAULT_TIMEOUT_MS = 15 * 60_000;

/**
 * Longest a floo sandbox can live on Pro, Team and Enterprise: floo refuses a create `timeout` above 86400 s ("timeout must
 * be a positive number of seconds, 86400 at most"). A persistent sandbox (the default here) is
 * given that day by floo-sandbox whatever `timeout` says; one made with `persistent: false`, or
 * from a preset, ends at its `timeout` (15 minutes when none is given). There is no API to move
 * a running sandbox's deadline, so none is declared extendable. No `defaultMs`: with no `timeout`
 * a persistent sandbox gets the day and any other 15 minutes.
 */
export const FLOO_MAX_LIFETIME_MS = 86_400_000;
/** Starter sandboxes live an hour at most (https://getfloo.com/docs/guides/sandboxes). */
export const FLOO_STARTER_MAX_LIFETIME_MS = 3_600_000;
export const flooLifetime = {
  maxMs: FLOO_STARTER_MAX_LIFETIME_MS,
  maxMsByPlan: { starter: FLOO_STARTER_MAX_LIFETIME_MS, pro: FLOO_MAX_LIFETIME_MS, team: FLOO_MAX_LIFETIME_MS, enterprise: FLOO_MAX_LIFETIME_MS },
} as const;

/**
 * One foreground command: floo-sandbox sends an exec `timeout` only when the caller passes one
 * (`Sandbox.exec`: `params.timeoutMs ? ... : null`), and with none the command runs until it
 * ends. floo documents no exec time limit of its own, and a command ends with its sandbox,
 * whose lifetime is declared above. So the command limit is unknown.
 */
export const flooCommandLimit = { unknown: true } as const;

/** floo app names are unique across floo, not per org, so the default name carries a short
 *  digest of the org (or of the key, when no org is given). */
const APP_NAME_PREFIX = 'computesdk';
function defaultAppName(config: FlooConfig): string {
  const named = config.appName ?? env('FLOO_APP_NAME');
  if (named) return named;
  const owner = config.orgId ?? env('FLOO_ORG_ID') ?? config.apiKey ?? env('FLOO_API_KEY');
  if (!owner) return APP_NAME_PREFIX;
  return `${APP_NAME_PREFIX}-${createHash('sha256').update(owner).digest('hex').slice(0, 8)}`;
}

/** floo's sizes, smallest first: vCPUs, memory MiB, disk MiB. */
export const FLOO_SIZES = [
  { name: 'small', vcpus: 1, memoryMiB: 512, diskMiB: 4096 },
  { name: 'medium', vcpus: 2, memoryMiB: 2048, diskMiB: 8192 },
  { name: 'large', vcpus: 4, memoryMiB: 4096, diskMiB: 16384 },
  { name: 'xlarge', vcpus: 8, memoryMiB: 16384, diskMiB: 32768 },
] as const;
const LARGEST = FLOO_SIZES[FLOO_SIZES.length - 1];

/** Sandboxes this process paused and has not resumed: floo's client has no status call, and a
 *  paused sandbox reads as running to `poll`. */
const PAUSED = new WeakSet<object>();

/** The options floo's `sandboxes.create` takes. */
const FLOO_CREATE_KEYS = [
  'cpu', 'cpuLimit', 'memoryMiB', 'memoryLimitMiB', 'command', 'secrets', 'blockNetwork',
  'outboundCidrAllowlist', 'outboundDomainAllowlist', 'experimentalEnableSnapshot',
  'experimentalPersistent', 'encryptedPorts', 'experimentalOptions',
] as const;

interface Shared {
  _getClient: () => FlooClient;
  _getApp: () => Promise<any>;
  _imageCache: Map<string, Promise<any>>;
  /** The latest sandboxes made with these credentials, by id, until destroyed: a later call by id
   *  (destroy, snapshot, getById) uses the handle it already has instead of asking floo again.
   *  Kept per credentials, so one configuration never reaches a sandbox another made. */
  _madeHere: Map<string, any>;
}

const sharedByKey = new Map<string, Shared>();

/** How many handles `_madeHere` keeps: a sandbox that ends by itself is never destroyed here, so
 *  past this the oldest goes, and a call by its id asks floo. */
export const HANDLES_KEPT = 1_000;

function made(config: any, sandbox: any): { instance: any; instanceId: string } {
  config._madeHere.set(sandbox.sandboxId, sandbox);
  if (config._madeHere.size > HANDLES_KEPT) config._madeHere.delete(config._madeHere.keys().next().value);
  return { instance: sandbox, instanceId: sandbox.sandboxId };
}
async function sandboxById(config: any, sandboxId: string): Promise<any> {
  return config._madeHere.get(sandboxId) ?? config._getClient().sandboxes.fromId(sandboxId);
}

function sharedResources(config: FlooConfig, appName: string): Shared {
  const key = JSON.stringify([config.apiKey, config.apiUrl, config.orgId, appName]);
  const existing = sharedByKey.get(key);
  if (existing) return existing;
  // Made on first use: FlooClient refuses to start without a key, and a provider is often built
  // before its key is checked.
  let client: FlooClient | undefined;
  const getClient = (): FlooClient => (client ??= new FlooClient({ apiKey: config.apiKey, apiUrl: config.apiUrl, orgId: config.orgId }));
  let appPromise: Promise<any> | undefined;
  const getApp = (): Promise<any> => {
    appPromise ??= getClient().apps.fromName(appName, { createIfMissing: true }).catch((error: unknown) => {
      appPromise = undefined;
      throw error;
    });
    return appPromise;
  };
  const shared: Shared = {
    _getClient: getClient,
    _getApp: getApp,
    _imageCache: new Map(),
    _madeHere: new Map(),
  };
  sharedByKey.set(key, shared);
  return shared;
}

/** Docker's daemon config for a `preset: 'docker'` sandbox: MTU 1400, below the host network's
 *  1460, so HTTPS from containers does not stall; and the classic snapshotter. */
const DOCKER_DAEMON_JSON = JSON.stringify({
  features: { 'containerd-snapshotter': false },
  mtu: 1400,
  'default-network-opts': { bridge: { 'com.docker.network.driver.mtu': '1400' } },
});

/** Create options floo's REST create has no field for. */
const PRESET_CANNOT_TAKE = ['ports', 'encryptedPorts', 'volumes', 'secrets', 'command'] as const;

/** How long a preset create is made again while floo says its host restarts, and how often. */
export const RESTARTS_WITHIN_MS = 300_000;
export const RESTARTS_RETRY_MS = 5_000;

/** Whether floo did not make a call because the sandbox's host restarts (its 503). */
function restarting(status: number, body: any): boolean {
  return status === 503 && body?.detail?.code === 'SANDBOX_HOST_RESTARTING';
}

/** Create from an image preset (e.g. `docker`) through floo's REST API, which floo-sandbox does
 *  not expose yet. The size is the smallest that holds the request, medium at least (presets need
 *  it); the machine stays attached for the sandbox's life, so a daemon a command starts keeps
 *  running. */
async function createFromPreset(config: any, options: any, preset: string): Promise<any> {
  const refused = PRESET_CANNOT_TAKE.filter((key) => (Array.isArray(options[key]) ? options[key].length > 0 : options[key]));
  if (refused.length > 0) throw new Error(`floo: a sandbox made from a preset takes no ${refused.join(', ')}`);
  const cpu = Number(options.cpu ?? 0);
  const mem = Number(options.memoryMiB ?? 0);
  const fit = FLOO_SIZES.find((s) => s.vcpus >= Math.max(cpu, 2) && s.memoryMiB >= Math.max(mem, 2048)) ?? LARGEST;
  const timeoutS = Math.min(86400, Math.ceil((options.timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS) / 1000));
  const orgId = config.orgId ?? env('FLOO_ORG_ID');
  const url = `${(config.apiUrl ?? env('FLOO_API_URL') ?? FLOO_API_URL).replace(/\/+$/, '')}/v1/orgs/sandboxes`;
  const send = () => fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.apiKey ?? env('FLOO_API_KEY')}`,
      'content-type': 'application/json',
      ...(orgId ? { 'X-Floo-Org-Id': orgId } : {}),
    },
    body: JSON.stringify({
      app: config.appName, preset, size: fit.name, timeout: timeoutS, keep_warm: timeoutS,
      ...(options.envs && Object.keys(options.envs).length > 0 ? { env: options.envs } : {}),
      // JSON leaves out those not given.
      name: options.name,
      block_network: options.blockNetwork,
      outbound_cidr_allowlist: options.outboundCidrAllowlist,
      outbound_domain_allowlist: options.outboundDomainAllowlist,
    }),
  });
  // floo answers 503 SANDBOX_HOST_RESTARTING for a create it did not make while its host restarts
  // for a release or builds the preset's image. floo-sandbox makes such a call again for up to
  // 5 minutes; so does this.
  const began = Date.now();
  let response = await send();
  let body: any = await response.json().catch(() => ({}));
  while (restarting(response.status, body) && Date.now() - began < RESTARTS_WITHIN_MS) {
    await new Promise((resolve) => setTimeout(resolve, RESTARTS_RETRY_MS));
    response = await send();
    body = await response.json().catch(() => ({}));
  }
  if (!response.ok) throw new Error(`floo preset create ${response.status}: ${JSON.stringify(body).slice(0, 300)}`);
  const sandbox = await config._getClient().sandboxes.fromId(body?.data?.id ?? body?.id);
  if (preset === 'docker') {
    try {
      const proc = await sandbox.exec(['sh', '-c', `mkdir -p /etc/docker && printf '%s' '${DOCKER_DAEMON_JSON}' > /etc/docker/daemon.json`]);
      const code = await proc.wait();
      if (code !== 0) throw new Error(`writing /etc/docker/daemon.json exited ${code}`);
    } catch (error) {
      // The caller never gets this sandbox, so end it. The write's error is the one to report.
      await sandbox.terminate().catch(() => {});
      throw error;
    }
  }
  return sandbox;
}

/** floo's memory snapshot ids are `sn-…`; its image ids, `im-…`. */
function isMemorySnapshotId(id: string): boolean {
  return id.startsWith('sn-');
}

/** A floo image id (`im-…`, a filesystem snapshot's too) has neither; a registry tag has one. */
function looksLikeImageId(source: string): boolean {
  return !source.includes(':') && !source.includes('/');
}

/** `sandboxes.create` builds and caches a registry image server-side on first use. */
async function loadImage(client: FlooClient, source: string | undefined): Promise<any> {
  return source && looksLikeImageId(source)
    ? client.images.fromId(source)
    : client.images.fromRegistry(source ?? DEFAULT_IMAGE);
}

/** The directory a command starts in, probed once per sandbox, so `writeFile('a.txt')` and
 *  `cat a.txt` agree. */
const workdirs = new WeakMap<object, Promise<string>>();
function workdirOf(sandbox: any, runCommand: (s: any, c: string) => Promise<any>): Promise<string> {
  let probe = workdirs.get(sandbox);
  if (!probe) {
    probe = runCommand(sandbox, 'pwd').then((result: any) => {
      const dir = String(result.stdout ?? '').trim();
      if (result.exitCode === 0 && dir.startsWith('/')) return dir;
      workdirs.delete(sandbox); // probe again next time rather than pin the fallback
      return '/';
    });
    workdirs.set(sandbox, probe);
    probe.catch(() => workdirs.delete(sandbox));
  }
  return probe;
}

async function resolvePath(sandbox: any, path: string, runCommand: (s: any, c: string) => Promise<any>): Promise<string> {
  const combined = path.startsWith('/') ? path : `${await workdirOf(sandbox, runCommand)}/${path}`;
  return '/' + combined.split('/').filter((s) => s !== '' && s !== '.').join('/');
}

async function pause(sandbox: any): Promise<void> {
  await sandbox.experimentalPause();
  PAUSED.add(sandbox);
}
async function resume(sandbox: any): Promise<void> {
  await sandbox.experimentalResume();
  PAUSED.delete(sandbox);
}

/** The handle `getInstance()` gives: floo's sandbox, with pause/resume under the usual names. */
function handleOf(sandbox: any) {
  return {
    sandbox,
    sandboxId: sandbox.sandboxId,
    pause: () => pause(sandbox),
    resume: () => resume(sandbox),
  };
}

const _floo = defineProvider<any, any>({
  name: 'floo',
  // A standard class runs on the smallest floo size that is a valid shape for it: vCPU in the
  // class and RAM at or above its floor. floo's sizes are CPU-heavy, so only xl fits today.
  sizes: (_config: any, profile: any) => {
    const fit = FLOO_SIZES.find((s) => s.memoryMiB >= profile.memoryMiB && isValidInstanceSizeShape(profile, { vcpus: s.vcpus, memoryMiB: s.memoryMiB }));
    if (!fit) {
      return {
        status: 'unsupported',
        reason: `floo has no size with ${profile.vcpus} vCPU and ${profile.memoryMiB} MiB; its sizes are 1/512, 2/2048, 4/4096 and 8/16384 (vCPU/MiB)`,
      };
    }
    return {
      status: 'supported',
      nativeOptions: { cpu: fit.vcpus, memoryMiB: fit.memoryMiB },
      resolved: { vcpus: fit.vcpus, memoryMiB: fit.memoryMiB, diskMiB: fit.diskMiB },
    };
  },
  methods: {
    instances: {
      lifetime: flooLifetime,
      commandLimit: flooCommandLimit,
      pause,
      resume,
      // What runs in the sandbox is kept too. floo pauses only a persistent sandbox.
      pauseCapabilities: { memory: true, createOptions: { persistent: true } },
      create: async (config: any, options: any = {}) => {
        const client: FlooClient = config._getClient();
        const { timeout, envs, name, templateId, snapshotId, image: imageTag, volumes, preset } = options;
        if (snapshotId && isMemorySnapshotId(snapshotId)) {
          // A restore keeps the snapshot's image, env, network and timeout; floo takes nothing else.
          const snapshot = await client.sandboxSnapshots.fromId(snapshotId);
          return made(config, await client.sandboxes.experimentalFromSnapshot(snapshot));
        }
        const app = await config._getApp();
        if (preset && !snapshotId) {
          return made(config, await createFromPreset(config, options, preset));
        }
        const source: string | undefined = snapshotId || templateId || imageTag;
        const cacheKey = source ?? DEFAULT_IMAGE;
        let image = config._imageCache.get(cacheKey);
        if (!image) {
          image = loadImage(client, source);
          config._imageCache.set(cacheKey, image);
          image.catch(() => config._imageCache.delete(cacheKey));
        }
        const params: Record<string, any> = {};
        for (const key of FLOO_CREATE_KEYS) if (options[key] !== undefined) params[key] = options[key];
        // ComputeSDK's `ports` are the ports `getUrl` serves: floo tunnels them as encryptedPorts.
        // floo refuses tunnels on a sandbox made for memory snapshots, so those get none.
        if (Array.isArray(options.ports) && options.ports.length > 0 && params.encryptedPorts === undefined && !params.experimentalEnableSnapshot) {
          params.encryptedPorts = options.ports;
        }
        const persistent = config.persistent ?? true;
        // Neither one with a `command` nor one made for memory snapshots can be persistent.
        if (persistent && params.experimentalPersistent === undefined && !params.command && !params.experimentalEnableSnapshot) params.experimentalPersistent = true;
        // `persistent: true` on create asks for a sandbox that can pause. A persistent sandbox
        // takes no memory snapshot, so the snapshot flag goes.
        if (options.persistent === true) {
          params.experimentalPersistent = true;
          delete params.experimentalEnableSnapshot;
        }
        params.timeoutMs = timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS;
        if (envs && Object.keys(envs).length > 0) params.env = envs;
        if (name) params.name = name;
        if (isUnifiedVolumeMounts(volumes)) {
          const map: Record<string, any> = {};
          for (const m of volumes) {
            const ref = resolveVolumeRef(m.volume);
            map[m.mountPath] = ref.native ?? await client.volumes.fromName((ref.name ?? ref.id)!, { createIfMissing: true });
          }
          params.volumes = map;
        }
        return made(config, await client.sandboxes.create(app, await image, params));
      },
      getById: async (config: any, sandboxId: string) => {
        try {
          return { instance: await sandboxById(config, sandboxId), instanceId: sandboxId };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },
      // The provider's own sandboxes: those of its floo app that have not finished, newest first.
      list: async (config: any) => {
        const app = await config._getApp();
        const found = [];
        for await (const sandbox of config._getClient().sandboxes.list({ appId: app.appId })) {
          found.push({ instance: sandbox, instanceId: sandbox.sandboxId });
        }
        return found;
      },
      destroy: async (config: any, sandboxId: string) => {
        try {
          await (await sandboxById(config, sandboxId)).terminate();
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
        }
        config._madeHere.delete(sandboxId);
      },
      // A command that runs and exits nonzero returns its exit code; a failed API call throws.
      runCommand: async (sandbox: any, command: string, options: any = {}) => {
        const start = Date.now();
        let full = command;
        if (options.background) full = `nohup sh -c '${full.replace(/'/g, `'\\''`)}' > /dev/null 2>&1 &`;
        const proc = await sandbox.exec(['sh', '-c', full], {
          ...(options.cwd ? { workdir: options.cwd } : {}),
          ...(options.env && Object.keys(options.env).length > 0 ? { env: Object.fromEntries(Object.entries(options.env).map(([k, v]) => [k, String(v)])) } : {}),
          ...(options.timeout ? { timeoutMs: options.timeout } : {}),
        });
        const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.readText(), proc.stderr.readText(), proc.wait()]);
        // floo reports a command its timeout stopped as -1; ComputeSDK's convention is 124.
        return { stdout, stderr, exitCode: exitCode === -1 ? 124 : exitCode, durationMs: Date.now() - start };
      },
      getInfo: async (sandbox: any) => {
        let status = PAUSED.has(sandbox) ? 'paused' : 'running';
        if (status === 'running') {
          try {
            const code = await sandbox.poll();
            if (code !== null) status = code === 0 ? 'stopped' : 'error';
          } catch { /* poll failing leaves it reported as running */ }
        }
        return { id: sandbox.sandboxId, provider: 'floo', status, createdAt: new Date(), timeout: DEFAULT_TIMEOUT_MS, metadata: {} };
      },
      getUrl: async (sandbox: any, options: { port: number; protocol?: string }) => {
        const tunnels = await sandbox.tunnels();
        const tunnel = tunnels[options.port];
        if (!tunnel) throw new Error(`No tunnel for port ${options.port}: create the sandbox with it in ports`);
        return tunnel.url;
      },
      filesystem: {
        readFile: async (sandbox: any, path: string, run: any) => sandbox.filesystem.readText(await resolvePath(sandbox, path, run)),
        writeFile: async (sandbox: any, path: string, content: string, run: any) =>
          sandbox.filesystem.writeText(content, await resolvePath(sandbox, path, run)),
        mkdir: async (sandbox: any, path: string, run: any) =>
          sandbox.filesystem.makeDirectory(await resolvePath(sandbox, path, run), { createParents: true }),
        readdir: async (sandbox: any, path: string, run: any) => {
          const entries = await sandbox.filesystem.listFiles(await resolvePath(sandbox, path, run));
          return entries.map((e: any) => ({
            name: e.name,
            type: e.type === 'directory' ? 'directory' : 'file',
            size: e.size,
            modified: new Date((e.modifiedTime ?? 0) * 1000),
          }));
        },
        exists: async (sandbox: any, path: string, run: any) => {
          try {
            await sandbox.filesystem.stat(await resolvePath(sandbox, path, run));
            return true;
          } catch (error) {
            if (error instanceof SandboxFilesystemNotFoundError) return false;
            throw error;
          }
        },
        remove: async (sandbox: any, path: string, run: any) => {
          if (path.split('/').every((s) => s === '' || s === '.')) throw new Error(`remove: refusing ambiguous path ${JSON.stringify(path)}`);
          try {
            await sandbox.filesystem.remove(await resolvePath(sandbox, path, run), { recursive: true });
          } catch (error) {
            if (!(error instanceof SandboxFilesystemNotFoundError)) throw error;
          }
        },
      },
      getInstance: (sandbox: any) => handleOf(sandbox),
    },
    // ComputeSDK's snapshot suites snapshot a live source and need what runs in it to go on, so
    // they map to floo's memory snapshot (`experimentalSnapshot`). floo's filesystem snapshot
    // stops the source's machine instead.
    snapshot: {
      create: async (config: any, sandboxId: string) => {
        const snapshot = await (await sandboxById(config, sandboxId)).experimentalSnapshot();
        return { id: snapshot.snapshotId, snapshot, provider: 'floo', createdAt: new Date() };
      },
      list: async () => [],
      // floo's client has no delete for a memory snapshot; it expires by itself.
      delete: async () => {},
      capabilities: {
        scope: 'rootfs',
        memory: true,
        source: 'kept',
        destroysSource: false,
        fork: true,
        createOptions: { experimentalEnableSnapshot: true },
      },
    },
    volume: {
      create: async (config: any, options: { name: string }) => {
        const volume = await config._getClient().volumes.fromName(options.name, { createIfMissing: true });
        return { name: options.name, native: volume };
      },
      get: async (config: any, name: string) => {
        try {
          return { name, native: await config._getClient().volumes.fromName(name) };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },
      delete: async (config: any, name: string) => {
        await withVolumeSettle(() => config._getClient().volumes.delete(name, { allowMissing: true }));
      },
    },
  },
} as any);

export function floo(config: FlooConfig = {}) {
  const resolved: FlooConfig = {
    ...config,
    apiKey: config.apiKey ?? env('FLOO_API_KEY'),
    apiUrl: config.apiUrl ?? env('FLOO_API_URL'),
    orgId: config.orgId ?? env('FLOO_ORG_ID'),
  };
  const appName = defaultAppName(resolved);
  return (_floo as any)({ ...resolved, appName, ...sharedResources(resolved, appName) });
}
