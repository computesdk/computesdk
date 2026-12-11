/**
 * bead Provider - Factory-based Implementation
 *
 * bead (https://bead.run) serves E2B's API, so this provider is the `e2b` SDK pointed at bead: `api.bead.run` for
 * every control call, and each machine's own `domain` (from the create or connect answer) for commands and files.
 * The key comes only from `apiKey` or BEAD_API_KEY, and every connection setting is bead's own.
 * Commands go over envd, as with E2B, and stream their output as it arrives. Snapshots use bead's own
 * `/snapshots` API, and `templateId` / `snapshotId` take a bead snapshot ID or name.
 */

import { Sandbox as E2BSandbox, CommandExitError } from 'e2b';
import { defineProvider, InstanceSizeError } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, InstanceSizeClass, RunCommandOptions,
} from '@computesdk/provider';

export interface BeadConfig {
  /** bead organization API key. If not provided, falls back to BEAD_API_KEY. */
  apiKey?: string;
  /** bead deployment domain; the API is `https://api.<domain>`. Defaults to `bead.run`. */
  domain?: string;
  /** Machine lifetime in milliseconds (default 300000) */
  timeout?: number;
}

/** The domain used when none is configured. */
export const BEAD_DOMAIN = 'bead.run';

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

/** The bead key, from `apiKey` or BEAD_API_KEY only. */
const apiKeyOf = (config: BeadConfig) => {
  const key = config.apiKey || env('BEAD_API_KEY');
  if (!key) {
    throw new Error(`Missing bead API key. Provide 'apiKey' in config or set the BEAD_API_KEY environment variable (create one with \`bead enroll\`).`);
  }
  return key;
};
const apiUrlOf = (config: BeadConfig) => `https://api.${config.domain || BEAD_DOMAIN}`;
/**
 * The connection options of every e2b SDK call, all of them bead's: the key, `api.bead.run` and bead's domain, and
 * debug off (E2B_DEBUG would send envd traffic to localhost). The SDK reads E2B_SANDBOX_URL whatever it is given,
 * so a set E2B_SANDBOX_URL is refused rather than sent bead's traffic.
 */
const connectionOptions = (config: BeadConfig) => {
  if (env('E2B_SANDBOX_URL')) {
    throw new Error('E2B_SANDBOX_URL is set, and the e2b SDK would send bead command and file traffic there. Unset it to use bead.');
  }
  return { apiKey: apiKeyOf(config), domain: config.domain || BEAD_DOMAIN, apiUrl: apiUrlOf(config), debug: false };
};

/** A bead control-plane call the e2b SDK does not make (previews, snapshots). Returns null for a 404. */
async function beadApi<T>(config: BeadConfig, method: string, path: string, body?: unknown): Promise<T | null> {
  const headers: Record<string, string> = { 'X-API-Key': apiKeyOf(config) };
  if (method !== 'GET') headers['Idempotency-Key'] = crypto.randomUUID();
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${apiUrlOf(config)}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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

/** Exit code reported for a command killed by its timeout, as `@computesdk/e2b` reports it. */
const TIMEOUT_EXIT_CODE = 124;

/** Runs a command over envd; a non-zero exit is returned, not thrown. A `timeout` kills the command and reports 124. */
async function runCommand(sandbox: E2BSandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startTime = Date.now();
  const result = (exit: { stdout: string; stderr: string; exitCode: number }): CommandResult =>
    ({ stdout: exit.stdout, stderr: exit.stderr, exitCode: exit.exitCode, durationMs: Date.now() - startTime });
  // timeoutMs 0 turns off the SDK's own 60 s stream limit; the command's timeout is enforced below.
  const handle = await sandbox.commands.run(command, {
    background: true, timeoutMs: 0, cwd: options.cwd, envs: options.env,
    onStdout: options.onStdout, onStderr: options.onStderr,
  });
  if (options.background) {
    await handle.disconnect();
    return result({ stdout: '', stderr: '', exitCode: 0 });
  }
  const exited = handle.wait().catch((error: unknown) => {
    if (error instanceof CommandExitError) return error;
    throw error;
  });
  if (options.timeout === undefined) return result(await exited);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), options.timeout); });
  try {
    const exit = await Promise.race([exited, deadline]);
    if (exit) return result(exit);
    exited.catch(() => {}); // the output stream ends with the kill
    const { stdout, stderr } = handle;
    await handle.disconnect();
    await handle.kill().catch(() => {});
    return result({ stdout, stderr, exitCode: TIMEOUT_EXIT_CODE });
  } finally {
    clearTimeout(timer);
  }
}

/** The config each machine was opened with, for the preview call in getUrl. */
const configOf = new WeakMap<E2BSandbox, BeadConfig>();
const opened = (sandbox: E2BSandbox, config: BeadConfig) => {
  configOf.set(sandbox, config);
  return { instance: sandbox, instanceId: sandbox.sandboxId };
};

export const bead = defineProvider<E2BSandbox, BeadConfig>({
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
          timeout, envs, name: _name, metadata, templateId, snapshotId,
          sandboxId: _sandboxId, namespace: _namespace, directory: _directory, ...providerOptions
        } = options || {};
        // Per-call provider options (e.g. cpuCount) first, so they cannot replace the connection options or the fields below.
        const createOpts: Record<string, any> = {
          ...providerOptions,
          ...connectionOptions(config),
          timeoutMs: timeout ?? config.timeout ?? 300000, envs, metadata,
        };
        try {
          const templateOrSnapshot = templateId || snapshotId;
          const sandbox = templateOrSnapshot
            ? await E2BSandbox.create(templateOrSnapshot, createOpts)
            : await E2BSandbox.create(createOpts);
          if (!sandbox.sandboxId) throw new Error('bead create() returned a sandbox without an ID');
          return opened(sandbox, config);
        } catch (error) {
          throw new Error(`Failed to create bead sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getById: async (config: BeadConfig, sandboxId: string) => {
        // Resolved first, so a missing key or a set E2B_SANDBOX_URL is thrown, not reported as not found.
        const connection = connectionOptions(config);
        try {
          return opened(await E2BSandbox.connect(sandboxId, connection), config);
        } catch { return null; }
      },

      list: async (config: BeadConfig) => {
        const paginator = E2BSandbox.list(connectionOptions(config));
        const items = [];
        while (paginator.hasNext) items.push(...await paginator.nextItems());
        return items.map((item) => ({ instance: item as unknown as E2BSandbox, instanceId: item.sandboxId }));
      },

      destroy: async (config: BeadConfig, sandboxId: string) => {
        // false = already gone, which is what destroy asked for.
        await E2BSandbox.kill(sandboxId, connectionOptions(config));
      },

      runCommand: (sandbox: E2BSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
        runCommand(sandbox, command, options),

      // envd streams stdout and stderr as the command writes them.
      streamCommand: (sandbox: E2BSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> =>
        runCommand(sandbox, command, options),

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
        readFile: async (sandbox: E2BSandbox, path: string): Promise<string> => sandbox.files.read(path),
        writeFile: async (sandbox: E2BSandbox, path: string, content: string): Promise<void> => { await sandbox.files.write(path, content); },
        mkdir: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.makeDir(path); },
        readdir: async (sandbox: E2BSandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(path);
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.type === 'dir' ? 'directory' as const : 'file' as const,
            size: entry.size || 0,
            modified: entry.modifiedTime ?? new Date(),
          }));
        },
        exists: async (sandbox: E2BSandbox, path: string): Promise<boolean> => sandbox.files.exists(path),
        remove: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.remove(path); },
      },

      // Pause keeps memory and the filesystem; connect() resumes it.
      pause: async (sandbox: E2BSandbox): Promise<void> => { await sandbox.pause(); },
      resume: async (sandbox: E2BSandbox): Promise<E2BSandbox> => {
        const resumed = await sandbox.connect();
        configOf.set(resumed, configOf.get(sandbox) ?? {});
        return resumed;
      },
      pauseCapabilities: { memory: true },

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },

    snapshot: {
      // Disk, memory and device state; the source keeps running. Restore with `create({ snapshotId })`.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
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

export type { Sandbox as E2BSandbox } from 'e2b';
