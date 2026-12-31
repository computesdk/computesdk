/// <reference lib="es2022.error" />
/**
 * bead Provider - Factory-based Implementation
 *
 * The bead SDK opens sandboxes, runs commands, and streams their output.
 * The key comes from `apiKey` or BEAD_API_KEY.
 * `templateId` and `snapshotId` accept a bead snapshot ID or name.
 */

import type { SandboxOpts } from '@beadrun/sdk/sandbox';
import { defineProvider, extendFromNowMs, InstanceSizeError } from '@computesdk/provider';
import { runE2BCommand, startE2BProcess } from './process';
import { createNestedKvmSandbox } from './nested-kvm';
import { sandboxFor, type E2BSandbox } from './sandbox';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, InstanceSizeClass, RunCommandOptions, StartProcessOptions,
} from '@computesdk/provider';

export interface BeadConfig {
  /** bead organization API key. If not provided, falls back to BEAD_API_KEY. */
  apiKey?: string;
  /** bead deployment domain; the API is `https://api.<domain>`. Defaults to BEAD_DOMAIN or `bead.run`. */
  domain?: string;
  /** Machine lifetime in milliseconds (default 300000) */
  timeout?: number;
  /** Guest user for commands, processes and filesystem operations. Defaults to the sandbox user. */
  user?: 'root' | 'user';
  /** Request bead's opt-in nested-KVM guest capability for every create. */
  nestedKvm?: boolean;
}

/** The domain used when none is configured. */
export const BEAD_DOMAIN = 'bead.run';

const DEFAULT_TIMEOUT_MS = 300_000;
const MIN_CONNECT_TIMEOUT_MS = 1_000;

/**
 * bead's public sizes by standard `sizeClass`. A create picks a size by its
 * vCPU count (`cpuCount`); omitted, it gets `small` (2 vCPU / 4 GiB). `3xl` has no bead size.
 */
export const BEAD_SIZES: Readonly<Partial<Record<InstanceSizeClass, { cpuCount: number; memoryMiB: number; diskMiB: number }>>> = Object.freeze({
  xs: { cpuCount: 1, memoryMiB: 2048, diskMiB: 20480 },
  sm: { cpuCount: 1, memoryMiB: 2048, diskMiB: 20480 },
  md: { cpuCount: 2, memoryMiB: 4096, diskMiB: 40960 },
  lg: { cpuCount: 4, memoryMiB: 8192, diskMiB: 40960 },
  xl: { cpuCount: 8, memoryMiB: 16384, diskMiB: 81920 },
  '2xl': { cpuCount: 16, memoryMiB: 32768, diskMiB: 163840 },
});

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

const deploymentDomain = (domain = BEAD_DOMAIN) => {
  sandboxFor(domain);
  return domain.toLowerCase();
};

const boundKey = Symbol('boundKey');
type BoundConfig = BeadConfig & { [boundKey]?: () => string | undefined };

const keyFor = (config: BeadConfig) => {
  if (config.apiKey) return config.apiKey;
  const key = env('BEAD_API_KEY');
  const pairedDomain = env('BEAD_DOMAIN');
  if (key && pairedDomain && deploymentDomain(pairedDomain) !== deploymentDomain(config.domain)) {
    throw new Error('Provide apiKey when using a domain other than BEAD_DOMAIN.');
  }
  return key;
};

const connectionOptions = (config: BoundConfig) => {
  const apiKey = config[boundKey]?.() || keyFor(config);
  if (!apiKey) {
    throw new Error(`Missing bead API key. Provide 'apiKey' in config or set the BEAD_API_KEY environment variable (create one with \`bead enroll\`).`);
  }
  if (env('E2B_SANDBOX_URL')) throw new Error('E2B_SANDBOX_URL is set, and the e2b SDK would send bead command and file traffic there. Unset it to use bead.');
  const domain = deploymentDomain(config.domain);
  return { apiKey, domain, apiUrl: `https://api.${domain}`, debug: false };
};

/** A bead control-plane call the e2b SDK does not make (previews, snapshots). Returns null for a 404. */
async function beadApi<T>(config: BeadConfig, method: string, path: string, body?: unknown): Promise<T | null> {
  const { apiKey, apiUrl } = connectionOptions(config);
  const headers: Record<string, string> = { 'X-API-Key': apiKey };
  if (method !== 'GET') headers['Idempotency-Key'] = crypto.randomUUID();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${apiUrl}${path}`, { method, headers, redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`bead ${method} ${path.split('?')[0]} failed: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

interface BeadSnapshot {
  snapshotId: string;
  status: string;
  localUsable?: boolean;
  name?: string | null;
  sourceSandboxId?: string;
  [key: string]: unknown;
}

/** The config each machine was opened with, for the preview call in getUrl. */
const configOf = new WeakMap<E2BSandbox, BeadConfig>();
const fsOptions = (sandbox: E2BSandbox) => ({ user: configOf.get(sandbox)?.user });
const opened = (sandbox: E2BSandbox, config: BeadConfig) => {
  configOf.set(sandbox, config);
  return { instance: sandbox, instanceId: sandbox.sandboxId };
};

/** The sandbox's end (`getInfo().endAt`), read fresh. Every sandbox has one. */
async function sandboxEndAt(sandbox: E2BSandbox): Promise<Date> {
  const endAt = (await sandbox.getInfo()).endAt;
  if (!(endAt instanceof Date) || Number.isNaN(endAt.getTime())) {
    throw new Error(`bead reported no readable end for sandbox ${sandbox.sandboxId}`);
  }
  return endAt;
}

const beadProvider = defineProvider<E2BSandbox, BeadConfig>({
  name: 'bead',
  sizes: (_config, profile, options) => {
    if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpuCount/memoryMB');
    }
    if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
      return { status: 'unsupported', reason: 'A bead snapshot keeps the size it was taken at; drop templateId/snapshotId to pick a size.' };
    }
    const size = BEAD_SIZES[profile.sizeClass];
    if (!size) return { status: 'unsupported', reason: `bead has no ${profile.sizeClass} size; the largest is 16 vCPU / 32 GiB.` };
    return {
      status: 'supported',
      resolved: { vcpus: size.cpuCount, memoryMiB: size.memoryMiB, diskMiB: size.diskMiB },
      nativeOptions: { cpuCount: size.cpuCount },
    };
  },
  methods: {
    instances: {
      create: async (config: BeadConfig, options?: CreateInstanceOptions) => {
        const {
          timeout, envs, metadata, templateId, snapshotId, template, cpuCount,
          allowInternetAccess, network, iam, mcp, volumeMounts, lifecycle,
          idempotencyKey, requestTimeoutMs, retries, signal,
        } = options || {};
        const templateOrSnapshot = templateId || snapshotId;
        // Forward only sandbox settings and request controls. Connection identity
        // and transport come from the provider, never from the create options.
        const createOpts: SandboxOpts = {
          template, cpuCount, allowInternetAccess, network, iam, mcp, volumeMounts, lifecycle,
          idempotencyKey, requestTimeoutMs, retries, signal,
          timeoutMs: timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS, envs, metadata,
          ...connectionOptions(config),
        };
        try {
          if (config.nestedKvm !== undefined) {
            return opened(await createNestedKvmSandbox(config, options || {}, connectionOptions(config), templateOrSnapshot), config);
          }
          const Sandbox = sandboxFor(createOpts.domain);
          const sandbox = templateOrSnapshot
            ? await Sandbox.create(templateOrSnapshot, createOpts)
            : await Sandbox.create(createOpts);
          if (!sandbox.sandboxId) throw new Error('bead create() returned a sandbox without an ID');
          return opened(sandbox, config);
        } catch (error) {
          throw new Error(`Failed to create bead sandbox: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      },

      getById: async (config: BeadConfig, sandboxId: string) => {
        // Resolved first, so a missing key or a set E2B_SANDBOX_URL is thrown, not reported as not found.
        const connection = connectionOptions(config);
        try {
          const Sandbox = sandboxFor(connection.domain);
          const info = await Sandbox.getInfo(sandboxId, connection);
          // Connect can extend a running lease. Use its minimum so lookups
          // preserve an active deadline, and give a paused sandbox a new lease.
          const timeoutMs = info.state === 'paused'
            ? config.timeout ?? DEFAULT_TIMEOUT_MS
            : MIN_CONNECT_TIMEOUT_MS;
          return opened(await Sandbox.connect(sandboxId, { ...connection, timeoutMs }), config);
        } catch { return null; }
      },

      list: async (config: BeadConfig) => {
        const connection = connectionOptions(config);
        const paginator = sandboxFor(connection.domain).list(connection);
        const items = [];
        while (paginator.hasNext) items.push(...await paginator.nextItems());
        return items.map((item) => ({ instance: item as unknown as E2BSandbox, instanceId: item.sandboxId }));
      },

      destroy: async (config: BeadConfig, sandboxId: string) => {
        // false = already gone, which is what destroy asked for.
        const connection = connectionOptions(config);
        await sandboxFor(connection.domain).kill(sandboxId, connection);
      },

      runCommand: (sandbox: E2BSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
        runE2BCommand(sandbox, command, options, configOf.get(sandbox)?.user),

      // envd streams output, takes stdin and signals processes itself.
      streamCommand: (sandbox: E2BSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> =>
        runE2BCommand(sandbox, command, options, configOf.get(sandbox)?.user),

      startProcess: (sandbox: E2BSandbox, command: string, options: StartProcessOptions) =>
        startE2BProcess(sandbox, command, options, configOf.get(sandbox)?.user),

      getInfo: async (sandbox: E2BSandbox): Promise<InstanceInfo> => {
        const info = await sandbox.getInfo();
        return {
          id: info.sandboxId,
          provider: 'bead',
          status: info.state === 'paused' ? 'stopped' : 'running',
          createdAt: info.startedAt,
          timeout: Math.max(0, info.endAt.getTime() - info.startedAt.getTime()),
          metadata: {
            ...info.metadata,
            templateId: info.templateId,
            cpuCount: info.cpuCount,
            memoryMB: info.memoryMB,
            endAt: info.endAt.toISOString(),
          },
        };
      },

      // A bead port has no unauthenticated URL. The preview URL carries the port's capability, so it works without
      // the traffic-token header.
      getUrl: async (sandbox: E2BSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        const config = configOf.get(sandbox);
        if (!config) throw new Error('This bead sandbox was not opened through the bead provider.');
        const preview = await beadApi<{ url: string }>(config, 'GET', `/sandboxes/${encodeURIComponent(sandbox.sandboxId)}/preview/${options.port}`);
        if (!preview?.url) throw new Error(`bead returned no preview URL for port ${options.port}`);
        // The capability is in the query string, so a `protocol` (e.g. wss) changes only the scheme.
        return options.protocol ? preview.url.replace(/^https?:/, `${options.protocol.replace(/:$/, '')}:`) : preview.url;
      },

      filesystem: {
        readFile: async (sandbox: E2BSandbox, path: string): Promise<string> => {
          // Bound idle time on the wire instead of timing out a progressing download.
          const stream = await sandbox.files.read(path, { ...fsOptions(sandbox), format: 'stream' });
          return new Response(stream).text();
        },
        writeFile: async (sandbox: E2BSandbox, path: string, content: string): Promise<void> => { await sandbox.files.write(path, content, fsOptions(sandbox)); },
        mkdir: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.makeDir(path, fsOptions(sandbox)); },
        readdir: async (sandbox: E2BSandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(path, fsOptions(sandbox));
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.type === 'dir' ? 'directory' as const : 'file' as const,
            size: entry.size || 0,
            modified: entry.modifiedTime ?? new Date(),
          }));
        },
        exists: async (sandbox: E2BSandbox, path: string): Promise<boolean> => sandbox.files.exists(path, fsOptions(sandbox)),
        remove: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.remove(path, fsOptions(sandbox)); },
      },

      // Pause keeps memory and the filesystem; connect() resumes it.
      pause: async (sandbox: E2BSandbox): Promise<void> => { await sandbox.pause(); },
      resume: async (sandbox: E2BSandbox): Promise<E2BSandbox> => {
        const config = configOf.get(sandbox) ?? {};
        const resumed = await sandbox.connect(connectionOptions(config));
        configOf.set(resumed, config);
        return resumed;
      },
      pauseCapabilities: { memory: true },

      // Unknown: bead publishes no maximum lifetime for create. `NewSandboxV2.timeout` is whole
      // seconds, `format: int32, minimum: 1` (https://docs.bead.run/openapi.json): a field width,
      // not a documented cap; the billing limits table names none either (https://docs.bead.run/billing.md).
      // At the deadline the machine is deleted (https://docs.bead.run/sandbox.md).
      lifetime: { unknown: true, defaultMs: DEFAULT_TIMEOUT_MS },
      // Commands run through the e2b SDK's envd stream with its 60 s default disabled
      // (`timeoutMs: 0`, launch() in process.ts); untimed commands run until they exit.
      // bead documents no per-command maximum.
      commandLimit: { unknown: true },
      // setTimeout sets the sandbox to expire `timeoutMs` from now (e2b SDK index.d.ts `Sandbox.setTimeout`; bead serves the same API), so it gets
      // what's left until `getInfo().endAt` (read fresh) plus `ms`. Every sandbox has an `endAt`.
      extendLifetime: async (sandbox: E2BSandbox, ms: number): Promise<void> => {
        const deadline = await sandboxEndAt(sandbox);
        await sandbox.setTimeout(extendFromNowMs(deadline.getTime(), ms));
      },
      getExpiresAt: (sandbox: E2BSandbox) => sandboxEndAt(sandbox),

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },

    snapshot: {
      // Disk, memory and device state; the source keeps running. Restore with `create({ snapshotId })`.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false, fork: true },
      create: async (config: BeadConfig, sandboxId: string, options?: { name?: string }) => {
        // waitUntil localUsable: bead answers once the snapshot can be restored on its host, or at its request
        // deadline (about 13 s) with the snapshot as it then stands; only then is it polled.
        let snapshot = await beadApi<BeadSnapshot>(config, 'POST', '/snapshots', {
          sourceSandboxId: sandboxId, waitUntil: 'localUsable', ...(options?.name && { name: options.name }),
        });
        if (!snapshot?.snapshotId) throw new Error(`Failed to create bead snapshot of ${sandboxId}: no snapshot ID in the answer`);
        const deadline = Date.now() + 600_000;
        while (!snapshot.localUsable && snapshot.status !== 'ready') {
          if (!['capturing', 'publishing'].includes(snapshot.status)) throw new Error(`bead snapshot ${snapshot.snapshotId} is ${snapshot.status}`);
          if (Date.now() > deadline) throw new Error(`bead snapshot ${snapshot.snapshotId} was not usable within 600 s`);
          await new Promise((resolve) => setTimeout(resolve, 500));
          snapshot = await beadApi<BeadSnapshot>(config, 'GET', `/snapshots/${encodeURIComponent(snapshot.snapshotId)}`)
            ?? { ...snapshot, status: 'deleted' };
        }
        // createdAt is when the capture was confirmed usable.
        return { id: snapshot.snapshotId, provider: 'bead', createdAt: new Date(), metadata: { name: options?.name, status: snapshot.status } };
      },
      // GET /snapshots pages at 100 with limit + afterID.
      list: async (config: BeadConfig) => {
        const all: BeadSnapshot[] = [];
        for (;;) {
          const after = all.length ? `&afterID=${encodeURIComponent(all[all.length - 1].snapshotId)}` : '';
          const page = await beadApi<BeadSnapshot[]>(config, 'GET', `/snapshots?limit=100${after}`) ?? [];
          all.push(...page);
          if (page.length < 100) return all.map((s) => ({ ...s, id: s.snapshotId, provider: 'bead' as const }));
        }
      },
      // A 404 means already gone, which is what delete asked for.
      delete: async (config: BeadConfig, snapshotId: string) => {
        await beadApi(config, 'DELETE', `/snapshots/${encodeURIComponent(snapshotId)}`);
      },
    },
  },
});

function preconnect(config: BeadConfig): void {
  if (env('BEAD_PRECONNECT') === '0') return;
  try {
    const options = connectionOptions(config);
    sandboxFor(options.domain).preconnect(options);
  } catch {
    // Best-effort warm-up. The same checks run again and throw on the first operation.
  }
}

const importDomain = env('BEAD_DOMAIN');
const importKey = env('BEAD_API_KEY');
if (importDomain && importKey) preconnect({ domain: importDomain, apiKey: importKey });

export const bead: typeof beadProvider = ((config?: Parameters<typeof beadProvider>[0]) => {
  const bound = { ...config, domain: config?.domain || env('BEAD_DOMAIN') || BEAD_DOMAIN };
  const apiKey = keyFor(bound);
  const options = { ...bound, [boundKey]: () => apiKey };
  preconnect(options);
  return beadProvider(options);
}) as typeof beadProvider;

export type { E2BSandbox } from './sandbox';
