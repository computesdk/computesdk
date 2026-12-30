/**
 * @computesdk/getrollouts - getrollouts.dev provider for ComputeSDK.
 *
 * getrollouts.dev serves the E2B sandbox API (Firecracker microVMs, hosted in Switzerland).
 * This provider talks to it directly over one shared HTTP/2 connection per process:
 * sandboxes are created and commands run through the REST API on `api.<domain>`, so a
 * call needs no extra connection, DNS lookup or TLS handshake per sandbox.
 *
 * @see https://getrollouts.dev
 */

import { defineProvider, escapeShellArg, extendFromNowMs, InstanceSizeError, isUnifiedVolumeMounts, lifetimeForPlan, lifetimeSeconds, resolveVolumeRef, withVolumeSettle } from '@computesdk/provider';

import type {
  CommandResult,
  CreateInstanceOptions,
  DeclaredCommandLimit,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  ProcessRuntimeOptions,
  RunCommandOptions,
} from '@computesdk/provider';

import { apiRequest, DEFAULT_MAX_RESPONSE_BYTES, rawRequest } from './client';

export { DEFAULT_MAX_RESPONSE_BYTES, GetrolloutsApiError, ResponseTooLargeError, closeSessions } from './client';

export interface GetrolloutsConfig {
  /** API key. Falls back to the GETROLLOUTS_API_KEY environment variable. */
  apiKey?: string;
  /** Domain of the platform. Falls back to GETROLLOUTS_DOMAIN, then `getrollouts.dev`. */
  domain?: string;
  /**
   * Sandbox lifetime in milliseconds when a create passes no `timeout` (default 300000).
   * Sent as given; the platform refuses one longer than the account's plan allows.
   */
  timeout?: number;
  /** Template used when `create()` gets no `templateId` (default `base`). */
  templateId?: string;
  /**
   * Linux user that commands run as and that owns written files: `root` (default) or `user`.
   * Root is what installing packages, Docker, iptables or binding ports below 1024 needs.
   */
  user?: 'root' | 'user';
  /**
   * Template to boot per standard `sizeClass`. A template fixes CPU and memory. Defaults to the
   * platform's public size templates for sm/md/lg/xl ({@link DEFAULT_SIZE_TEMPLATES}); an entry
   * here replaces the default for that size.
   */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /**
   * The account's plan, for the declared lifetime limit (`maxMs`). Without it the trial's
   * hour is declared. Timeouts are sent as given either way.
   */
  lifetimePlan?: 'trial' | 'paid';
  /**
   * Largest file `filesystem.readFile` reads into memory, in bytes (default 512 MiB). A larger
   * file aborts the read with ResponseTooLargeError instead of filling the process memory.
   */
  maxFileBytes?: number;
}

/** The native sandbox handle returned by `getInstance()`. */
export interface GetrolloutsSandbox {
  sandboxId: string;
  templateId?: string;
  /** Origin of the API, e.g. `https://api.getrollouts.dev`. */
  apiOrigin: string;
  domain: string;
  apiKey: string;
  timeoutMs: number;
  createdAt: Date;
  envdVersion?: string;
  /** Token for the sandbox's envd endpoint (files), from the create or GET answer. */
  envdAccessToken?: string;
  /** Linux user for commands and files (GetrolloutsConfig.user). */
  user: 'root' | 'user';
  /** Largest file readFile reads (GetrolloutsConfig.maxFileBytes). */
  maxFileBytes: number;
}

/** The domain used when none is configured. */
export const GETROLLOUTS_DOMAIN = 'getrollouts.dev';

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
/**
 * Longest a sandbox can run on a paid account: "that limit is 24 hours on every paid
 * account"; "On the free trial sessions last up to 1 hour; any top-up unlocks 24 hours"
 * (https://getrollouts.dev/guides/long-sessions). A sandbox stops when its timeout expires.
 */
export const GETROLLOUTS_MAX_LIFETIME_MS = 86_400_000;
/** The free-trial session cap, the only limit every account gets (see GETROLLOUTS_MAX_LIFETIME_MS). */
export const GETROLLOUTS_TRIAL_MAX_LIFETIME_MS = 3_600_000;
/** Longest single command the REST endpoint accepts, in seconds. */
const MAX_COMMAND_TIMEOUT_S = 600;

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

const apiKeyOf = (config: GetrolloutsConfig) => config.apiKey || env('GETROLLOUTS_API_KEY') || '';
const domainOf = (config: GetrolloutsConfig) => config.domain || env('GETROLLOUTS_DOMAIN') || GETROLLOUTS_DOMAIN;
const originOf = (config: GetrolloutsConfig) => `https://api.${domainOf(config)}`;

function requireKey(config: GetrolloutsConfig): string {
  const apiKey = apiKeyOf(config);
  if (!apiKey) {
    throw new Error(
      'Missing getrollouts API key.\n\n' +
      'Create one at https://getrollouts.dev\n' +
      'Then pass it: getrollouts({ apiKey: "..." })\n' +
      'Or set GETROLLOUTS_API_KEY in your environment.',
    );
  }
  return apiKey;
}

interface ApiSandbox {
  sandboxID: string;
  templateID?: string;
  startedAt?: string;
  endAt?: string;
  state?: string;
  cpuCount?: number;
  memoryMB?: number;
  envdVersion?: string;
  envdAccessToken?: string;
  metadata?: Record<string, string>;
}

function handleOf(config: GetrolloutsConfig, s: ApiSandbox, timeoutMs?: number): GetrolloutsSandbox {
  const started = s.startedAt ? new Date(s.startedAt) : new Date();
  const ends = s.endAt ? new Date(s.endAt) : undefined;
  return {
    sandboxId: s.sandboxID,
    templateId: s.templateID,
    apiOrigin: originOf(config),
    domain: domainOf(config),
    apiKey: requireKey(config),
    timeoutMs: timeoutMs ?? (ends ? Math.max(0, ends.getTime() - started.getTime()) : lifetimeOf(config)),
    createdAt: started,
    envdVersion: s.envdVersion,
    envdAccessToken: s.envdAccessToken,
    user: config.user ?? 'root',
    maxFileBytes: config.maxFileBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  };
}

const seconds = lifetimeSeconds;

/** Lifetime for a create: the request's `timeout`, else the configured one, else the default. */
const lifetimeOf = (config: GetrolloutsConfig, options?: CreateInstanceOptions): number =>
  options?.timeout ?? (config.timeout !== undefined && config.timeout > 0 ? config.timeout : DEFAULT_TIMEOUT_MS);

type FsRunCommand = (sandbox: GetrolloutsSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

async function runRest(sandbox: GetrolloutsSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const startTime = Date.now();
  const envs: Record<string, string> = {};
  for (const [k, v] of Object.entries(options?.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(k)}`);
    }
    envs[k] = String(v);
  }
  let cmd = command;
  if (options?.background) {
    cmd = `nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 &`;
  }
  const timeoutS = Math.min(MAX_COMMAND_TIMEOUT_S, seconds(options?.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS));

  const res = await apiRequest<{ stdout?: string; stderr?: string; exitCode?: number | null; durationMs?: number; message?: string }>(
    sandbox.apiOrigin,
    'POST',
    `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}/commands`,
    {
      apiKey: sandbox.apiKey,
      body: { cmd, user: sandbox.user, ...(options?.cwd ? { cwd: options.cwd } : {}), ...(Object.keys(envs).length ? { envs } : {}), timeout: timeoutS },
      timeoutMs: timeoutS * 1000 + 30_000,
      allow: [504],
    },
  );
  const data = res.data ?? {};
  const stdout = data.stdout ?? '';
  let stderr = data.stderr ?? '';
  let exitCode = typeof data.exitCode === 'number' ? data.exitCode : 1;
  if (res.status === 504) {
    // The command ran into its timeout: return what it printed, as a shell timeout would.
    stderr = `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}${data.message ?? `Command timed out after ${timeoutS}s`}`;
    exitCode = 124;
  }
  if (stdout) options?.onStdout?.(stdout);
  if (stderr) options?.onStderr?.(stderr);
  return { stdout, stderr, exitCode, durationMs: data.durationMs ?? Date.now() - startTime };
}

/**
 * One foreground command: runRest sends the commands endpoint `timeout` capped at
 * MAX_COMMAND_TIMEOUT_S (600 s, the longest the REST endpoint accepts) and defaulting to
 * DEFAULT_COMMAND_TIMEOUT_MS (60 s); the HTTP/2 stream waits that plus 30 s (client.ts apiRequest).
 */
const GETROLLOUTS_COMMAND_LIMIT: DeclaredCommandLimit = { maxMs: MAX_COMMAND_TIMEOUT_S * 1000, defaultMs: DEFAULT_COMMAND_TIMEOUT_MS };

/** The sandbox's `endAt` (`GET /sandboxes/{id}`), read fresh; null when it reports none. */
async function sandboxEndAt(sandbox: GetrolloutsSandbox): Promise<Date | null> {
  const { data } = await apiRequest<ApiSandbox>(sandbox.apiOrigin, 'GET', `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}`, { apiKey: sandbox.apiKey });
  if (!data?.sandboxID) throw new Error(`getrollouts returned no sandbox ${sandbox.sandboxId}`);
  if (!data.endAt) return null;
  const deadline = Date.parse(data.endAt);
  if (Number.isNaN(deadline)) throw new Error(`getrollouts reported an unreadable endAt (${data.endAt})`);
  return new Date(deadline);
}

/** Port of envd, the agent in every sandbox; its `/files` endpoint moves file bytes directly. */
const ENVD_PORT = 49983;
/** Time allowed per MiB on top of the base timeout when a file moves through envd. */
const ENVD_MS_PER_MIB = 1_000;

const envdOrigin = (sandbox: GetrolloutsSandbox) => `https://${ENVD_PORT}-${sandbox.sandboxId}.${sandbox.domain}`;
const envdHeaders = (sandbox: GetrolloutsSandbox): Record<string, string> =>
  sandbox.envdAccessToken ? { 'x-access-token': sandbox.envdAccessToken } : {};
const envdTimeout = (bytes: number) => 60_000 + Math.ceil(bytes / (1 << 20)) * ENVD_MS_PER_MIB;
const filesPath = (sandbox: GetrolloutsSandbox, path: string) =>
  `/files?path=${encodeURIComponent(path)}&username=${encodeURIComponent(sandbox.user)}`;

function envdError(op: string, path: string, status: number, body: Buffer): Error {
  let detail = body.toString('utf8').slice(0, 300);
  try { detail = (JSON.parse(detail) as { message?: string }).message ?? detail; } catch { /* keep text */ }
  if (status === 404) return new Error(`No such file: ${path}`);
  return new Error(`Failed to ${op} file ${path}: HTTP ${status}${detail ? ` ${detail}` : ''}`);
}

interface ApiVolume {
  volumeID: string;
  name: string;
}

/**
 * Unified mounts as the E2B API's volumeMounts [{ name, path }]. The API mounts by name, so a
 * volume given by ID (a UUID string or a handle without name) is looked up with GET /volumes/{id};
 * any other string is taken as the name. The API has no read-only mounts.
 */
const VOLUME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function volumeMountsOf(config: GetrolloutsConfig, volumes: unknown): Promise<Array<{ name: string; path: string }> | undefined> {
  if (!isUnifiedVolumeMounts(volumes)) return undefined;
  return Promise.all(volumes.map(async (m) => {
    if (m.readOnly) throw new Error('getrollouts mounts volumes read-write only; readOnly is not supported');
    const ref = resolveVolumeRef(m.volume);
    let name = typeof m.volume === 'string' ? undefined : ref.name;
    const id = ref.id ?? ref.name;
    if (!name && id) {
      // Volume IDs are UUIDs; anything else is a name (GET /volumes/{name} answers 400 Invalid volume ID).
      if (!VOLUME_ID_RE.test(id)) {
        name = id;
      } else {
        const res = await apiRequest<ApiVolume>(originOf(config), 'GET', `/volumes/${encodeURIComponent(id)}`, { apiKey: requireKey(config), allow: [400, 404] });
        name = res.status !== 200 || !res.data?.name ? id : res.data.name;
      }
    }
    if (!name) throw new Error('getrollouts volume mount needs a volume ID or name');
    return { name, path: m.mountPath };
  }));
}

interface ApiSnapshot {
  snapshotID?: string;
  names?: string[];
  createdAt?: string;
}

/**
 * Public size templates every getrollouts team can boot: sm 1 vCPU / 2 GiB, md 2 / 4,
 * lg 4 / 8, xl 8 / 16. Other size classes have no default template.
 */
export const DEFAULT_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  sm: 'size-1c2g',
  md: 'size-2c4g',
  lg: 'size-4c8g',
  xl: 'size-8c16g',
});

export const getrollouts = (getrolloutsConfig: GetrolloutsConfig & ProcessRuntimeOptions) => defineProvider<GetrolloutsSandbox, GetrolloutsConfig>({
  name: 'getrollouts',
  sizes: (config, profile, options) => {
    if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpuCount/memoryMB');
    }
    if (options?.templateId !== undefined || options?.snapshotId !== undefined) {
      return { status: 'unsupported', reason: 'A getrollouts template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.' };
    }
    const templateId = config.sizeTemplates?.[profile.sizeClass] ?? DEFAULT_SIZE_TEMPLATES[profile.sizeClass];
    if (typeof templateId !== 'string' || !templateId.trim()) {
      return {
        status: 'unconfigured',
        reason: `getrollouts fixes CPU and memory per template; build one at ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB and set sizeTemplates.${profile.sizeClass}.`,
      };
    }
    return { status: 'supported', nativeOptions: { templateId } };
  },
  methods: {
    instances: {
      // 24 h on paid accounts, 1 h on the free trial (https://getrollouts.dev/guides/long-sessions).
      // Without `lifetimePlan` the guarantee is the trial's hour.
      lifetime: lifetimeForPlan('getrollouts', {
        maxMs: GETROLLOUTS_TRIAL_MAX_LIFETIME_MS,
        defaultMs: DEFAULT_TIMEOUT_MS,
        maxMsByPlan: { trial: GETROLLOUTS_TRIAL_MAX_LIFETIME_MS, paid: GETROLLOUTS_MAX_LIFETIME_MS },
      }, getrolloutsConfig.lifetimePlan),
      commandLimit: GETROLLOUTS_COMMAND_LIMIT,
      create: async (config: GetrolloutsConfig, options?: CreateInstanceOptions) => {
        const apiKey = requireKey(config);
        const timeoutMs = lifetimeOf(config, options);
        // Unified volume mounts become the E2B API's volumeMounts [{ name, path }].
        const volumeMounts = await volumeMountsOf(config, (options as { volumes?: unknown } | undefined)?.volumes);
        // A snapshot is a template on the platform: a sandbox created with its ID boots with the
        // snapshot's memory and filesystem.
        const res = await apiRequest<ApiSandbox>(originOf(config), 'POST', '/sandboxes', {
          apiKey,
          body: {
            templateID: options?.snapshotId || options?.templateId || config.templateId || 'base',
            timeout: seconds(timeoutMs),
            ...(options?.metadata ? { metadata: options.metadata } : {}),
            ...(options?.envs ? { envVars: options.envs } : {}),
            ...(volumeMounts ? { volumeMounts } : {}),
          },
        });
        if (!res.data?.sandboxID) throw new Error('getrollouts create returned no sandbox ID');
        const sandbox = handleOf(config, res.data, timeoutMs);
        return { instance: sandbox, instanceId: sandbox.sandboxId };
      },

      getById: async (config: GetrolloutsConfig, sandboxId: string) => {
        const res = await apiRequest<ApiSandbox>(originOf(config), 'GET', `/sandboxes/${encodeURIComponent(sandboxId)}`, {
          apiKey: requireKey(config),
          allow: [404],
        });
        if (res.status === 404 || !res.data?.sandboxID) return null;
        return { instance: handleOf(config, res.data), instanceId: sandboxId };
      },

      list: async (config: GetrolloutsConfig) => {
        const res = await apiRequest<ApiSandbox[]>(originOf(config), 'GET', '/sandboxes', { apiKey: requireKey(config) });
        return (res.data ?? []).map((s) => ({ instance: handleOf(config, s), instanceId: s.sandboxID }));
      },

      destroy: async (config: GetrolloutsConfig, sandboxId: string) => {
        await apiRequest(originOf(config), 'DELETE', `/sandboxes/${encodeURIComponent(sandboxId)}`, {
          apiKey: requireKey(config),
          allow: [404],
        });
      },

      runCommand: (sandbox: GetrolloutsSandbox, command: string, options?: RunCommandOptions) => runRest(sandbox, command, options),

      getInfo: async (sandbox: GetrolloutsSandbox): Promise<InstanceInfo> => {
        const res = await apiRequest<ApiSandbox>(sandbox.apiOrigin, 'GET', `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}`, {
          apiKey: sandbox.apiKey,
          allow: [404],
        });
        const s = res.status === 404 ? undefined : res.data;
        return {
          id: sandbox.sandboxId,
          provider: 'getrollouts',
          status: !s ? 'stopped' : s.state === 'paused' ? 'stopped' : 'running',
          createdAt: s?.startedAt ? new Date(s.startedAt) : sandbox.createdAt,
          timeout: sandbox.timeoutMs,
          metadata: {
            templateId: s?.templateID ?? sandbox.templateId,
            ...(s?.cpuCount !== undefined ? { cpuCount: s.cpuCount } : {}),
            ...(s?.memoryMB !== undefined ? { memoryMB: s.memoryMB } : {}),
            ...(s?.state ? { state: s.state } : {}),
            ...(s?.metadata ? { labels: s.metadata } : {}),
          },
        };
      },

      getUrl: async (sandbox: GetrolloutsSandbox, options: { port: number; protocol?: string }) =>
        `${options.protocol ?? 'https'}://${options.port}-${sandbox.sandboxId}.${sandbox.domain}`,

      getInstance: (sandbox: GetrolloutsSandbox) => sandbox,

      // E2B API `POST /sandboxes/{id}/timeout`: the sandbox now ends `timeout` seconds from now
      // (the `sbx.set_timeout()` the long-sessions guide uses). So it gets what's left until the
      // current `endAt` (`GET /sandboxes/{id}`, read fresh) plus `ms`; a sandbox reporting no
      // `endAt` is left as it is.
      extendLifetime: async (sandbox: GetrolloutsSandbox, ms: number): Promise<void> => {
        const deadline = await sandboxEndAt(sandbox);
        if (!deadline) return;
        const fromNowMs = extendFromNowMs(deadline.getTime(), ms);
        await apiRequest(sandbox.apiOrigin, 'POST', `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}/timeout`, {
          apiKey: sandbox.apiKey,
          body: { timeout: seconds(fromNowMs) },
        });
        sandbox.timeoutMs = Date.now() + fromNowMs - sandbox.createdAt.getTime();
      },
      getExpiresAt: (sandbox: GetrolloutsSandbox) => sandboxEndAt(sandbox),

      // Pause keeps memory, files and running processes; resume continues the same sandbox ID.
      pause: async (sandbox: GetrolloutsSandbox) => {
        await apiRequest(sandbox.apiOrigin, 'POST', `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}/pause`, {
          apiKey: sandbox.apiKey,
          timeoutMs: 300_000,
        });
      },
      resume: async (sandbox: GetrolloutsSandbox) => {
        await apiRequest(sandbox.apiOrigin, 'POST', `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}/resume`, {
          apiKey: sandbox.apiKey,
          body: { timeout: seconds(sandbox.timeoutMs) },
          timeoutMs: 300_000,
        });
      },
      pauseCapabilities: { memory: true },

      filesystem: {
        // File bytes go straight through envd's `/files` endpoint (one request per file, raw
        // body), not through shell commands.
        readFile: async (sandbox: GetrolloutsSandbox, path: string): Promise<string> => {
          const res = await rawRequest(envdOrigin(sandbox), 'GET', filesPath(sandbox, path), {
            headers: { ...envdHeaders(sandbox), accept: 'application/octet-stream' },
            timeoutMs: 300_000,
            maxResponseBytes: sandbox.maxFileBytes,
          });
          if (res.status !== 200) throw envdError('read', path, res.status, res.body);
          return res.body.toString('utf8');
        },

        writeFile: async (sandbox: GetrolloutsSandbox, path: string, content: string): Promise<void> => {
          const body = Buffer.from(content, 'utf8');
          const res = await rawRequest(envdOrigin(sandbox), 'POST', filesPath(sandbox, path), {
            headers: { ...envdHeaders(sandbox), 'content-type': 'application/octet-stream' },
            body,
            timeoutMs: envdTimeout(body.length),
          });
          if (res.status !== 200) throw envdError('write', path, res.status, res.body);
        },

        mkdir: async (sandbox: GetrolloutsSandbox, path: string, runCommand: FsRunCommand): Promise<void> => {
          const r = await runCommand(sandbox, `mkdir -p "${escapeShellArg(path)}"`);
          if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to create directory: ${path}`);
        },

        readdir: async (sandbox: GetrolloutsSandbox, path: string, runCommand: FsRunCommand): Promise<FileEntry[]> => {
          const q = `"${escapeShellArg(path)}"`;
          const r = await runCommand(sandbox, `test -d ${q} || { echo "Not a directory" >&2; exit 1; }; ls -la -- ${q}/`);
          if (r.exitCode !== 0) throw new Error(`Cannot read directory ${path}: ${r.stderr.trim() || `exit code ${r.exitCode}`}`);
          const entries: FileEntry[] = [];
          for (const line of r.stdout.split('\n')) {
            if (!line.trim() || line.startsWith('total ')) continue;
            const parts = line.split(/\s+/);
            if (parts.length < 9) continue;
            const name = parts.slice(8).join(' ');
            if (name === '.' || name === '..') continue;
            entries.push({
              name,
              type: parts[0].startsWith('d') ? 'directory' : 'file',
              size: Number.parseInt(parts[4], 10) || 0,
            });
          }
          return entries;
        },

        exists: async (sandbox: GetrolloutsSandbox, path: string, runCommand: FsRunCommand): Promise<boolean> => {
          const r = await runCommand(sandbox, `test -e "${escapeShellArg(path)}"`);
          return r.exitCode === 0;
        },

        remove: async (sandbox: GetrolloutsSandbox, path: string, runCommand: FsRunCommand): Promise<void> => {
          const r = await runCommand(sandbox, `rm -rf "${escapeShellArg(path)}"`);
          if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to remove: ${path}`);
        },
      },
    },

    // E2B API `POST /sandboxes/{id}/snapshots`: memory and filesystem of a running sandbox. The
    // source keeps running; every sandbox created with the snapshot ID starts from that state.
    snapshot: {
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: async (config: GetrolloutsConfig, sandboxId: string, options?: { name?: string }) => {
        const res = await apiRequest<ApiSnapshot>(originOf(config), 'POST', `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`, {
          apiKey: requireKey(config),
          body: options?.name ? { name: options.name } : {},
          timeoutMs: 300_000,
        });
        if (!res.data?.snapshotID) throw new Error('getrollouts snapshot returned no snapshot ID');
        return { id: res.data.snapshotID, provider: 'getrollouts', createdAt: new Date(), metadata: { name: options?.name, names: res.data.names } };
      },
      list: async (config: GetrolloutsConfig) => {
        // Paginated like the E2B API: at most 100 per page, the next cursor in `x-next-token`.
        const apiKey = requireKey(config);
        const all: ApiSnapshot[] = [];
        let nextToken: string | undefined;
        do {
          const query = `limit=100${nextToken ? `&nextToken=${encodeURIComponent(nextToken)}` : ''}`;
          const res = await apiRequest<ApiSnapshot[]>(originOf(config), 'GET', `/snapshots?${query}`, { apiKey });
          all.push(...(res.data ?? []));
          const header = res.headers?.['x-next-token'];
          const token = Array.isArray(header) ? header[0] : header;
          nextToken = token && token !== nextToken ? token : undefined;
        } while (nextToken);
        return all.filter((x) => x.snapshotID).map((x) => ({
          id: x.snapshotID as string,
          provider: 'getrollouts',
          createdAt: x.createdAt ? new Date(x.createdAt) : new Date(0),
          metadata: { names: x.names },
        }));
      },
      delete: async (config: GetrolloutsConfig, snapshotId: string) => {
        // A snapshot is a template; its ID carries the tag (`<id>:default`), the template path takes the bare ID.
        const templateId = snapshotId.split(':')[0];
        await apiRequest(originOf(config), 'DELETE', `/templates/${encodeURIComponent(templateId)}`, {
          apiKey: requireKey(config),
          allow: [404],
        });
      },
    },

    // E2B API `/volumes`: persistent volumes of the team, mounted into a sandbox at create time
    // through `create({ volumes: [{ volume, mountPath }] })`.
    volume: {
      create: async (config: GetrolloutsConfig, options: { name: string }) => {
        const res = await apiRequest<ApiVolume>(originOf(config), 'POST', '/volumes', {
          apiKey: requireKey(config),
          body: { name: options.name },
        });
        if (!res.data?.volumeID) throw new Error('getrollouts volume create returned no volume ID');
        return { id: res.data.volumeID, name: res.data.name, native: res.data };
      },
      get: async (config: GetrolloutsConfig, id: string) => {
        const res = await apiRequest<ApiVolume>(originOf(config), 'GET', `/volumes/${encodeURIComponent(id)}`, {
          apiKey: requireKey(config),
          allow: [404],
        });
        return res.status === 404 || !res.data?.volumeID ? null : { id: res.data.volumeID, name: res.data.name, native: res.data };
      },
      list: async (config: GetrolloutsConfig) => {
        const res = await apiRequest<ApiVolume[]>(originOf(config), 'GET', '/volumes', { apiKey: requireKey(config) });
        return (res.data ?? []).filter((v) => v.volumeID).map((v) => ({ id: v.volumeID, name: v.name, native: v }));
      },
      delete: async (config: GetrolloutsConfig, id: string) => {
        await withVolumeSettle(() => apiRequest(originOf(config), 'DELETE', `/volumes/${encodeURIComponent(id)}`, {
          apiKey: requireKey(config),
          allow: [404],
        }));
      },
    },
  },
})(getrolloutsConfig);
