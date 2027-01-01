/**
 * Nodus Provider - Factory-based Implementation
 *
 * Nodus (https://nodus-compute.ai) serves E2B's API, so this provider is @computesdk/e2b pointed at Nodus: the `e2b`
 * SDK with Nodus's domain (`nodus-compute.ai` by default) on every call (create, connect, list, kill, pause, snapshot,
 * template), the key from NODUS_API_KEY (Nodus keys are `nd_` + 64 hex from the console; E2B_API_KEY is not read). Commands and processes go
 * over envd, as with E2B (./process.ts).
 */

import type { ProcessRuntimeOptions } from '@computesdk/provider';
import { Sandbox as E2BSandbox, Template as E2BTemplate } from 'e2b';
import { defineProvider, extendFromNowMs } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, CreateTemplateOptions, FileEntry,
  ListTemplatesOptions, RunCommandOptions, StartProcessOptions,
} from '@computesdk/provider';
import {
  NODUS_DEFAULT_TIMEOUT_MS,
  NODUS_DOMAIN,
  nodusCommandLimit,
  nodusConcurrentCommands,
  nodusDocker,
  nodusLifetime,
  nodusPauseCapabilities,
  nodusSnapshotCapabilities,
  nodusSizes,
  type NodusConfig,
} from './metadata';
import { runE2BCommand, startE2BProcess } from './process';

export {
  NODUS_DOMAIN,
  NODUS_SIZE_TEMPLATES,
  nodusCommandLimit,
  nodusMetadata,
  sizeTemplateOf,
  type NodusConfig,
} from './metadata';

type E2BFileEntry = {
  name: string;
  isDir?: boolean;
  isDirectory?: boolean;
  size?: number;
  lastModified?: string | number | Date;
};
type SnapshotCapableE2BSandbox = E2BSandbox & {
  createSnapshot: (options?: { name?: string }) => Promise<{ snapshotId: string }>;
};

/** Drains a paginator from the e2b SDK (`hasNext` / `nextItems`). */
async function drain<T>(paginator: { hasNext: boolean; nextItems: () => Promise<T[]> }): Promise<T[]> {
  const items: T[] = [];
  while (paginator.hasNext) items.push(...await paginator.nextItems());
  return items;
}

/**
 * The sandbox's deadline, `endAt` ("Time when the sandbox will expire", e2b SDK `SandboxInfo`), read fresh, as epoch ms.
 * Every sandbox has one, so a missing or unreadable one is an error.
 */
async function endAtOf(sandbox: E2BSandbox): Promise<number> {
  const endAt = (await sandbox.getInfo()).endAt?.getTime();
  if (endAt === undefined || !Number.isFinite(endAt)) {
    throw new Error(`Nodus did not report when sandbox ${sandbox.sandboxId} expires (endAt).`);
  }
  return endAt;
}

export interface NodusCreateTemplateOptions extends CreateTemplateOptions {
  /** Base image; defaults to the E2B base image. */
  image?: string;
  /** CPU and memory every sandbox booted from the template gets. */
  build?: { cpuCount?: number; memoryMB?: number; skipCache?: boolean };
}

/** A team template as returned by `GET /v2/templates`. */
export interface NodusTemplateInfo {
  id: string;
  templateID: string;
  names?: string[];
  buildStatus?: string;
  cpuCount?: number;
  memoryMB?: number;
  provider: 'nodus';
  [key: string]: unknown;
}

/** Console keys: `nd_` + 64 lowercase hex. Older `nd_live_…` keys are still accepted by the gateway. */
const NODUS_KEY = /^nd_(?:[a-f0-9]{64}|live_[A-Za-z0-9_-]{8,120})$/;

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

// E2B_API_KEY and E2B_DOMAIN are not read: they may be E2B's own, for @computesdk/e2b in the same process, and an E2B key
// must not be sent to Nodus.
const apiKeyOf = (config: NodusConfig) => config.apiKey || env('NODUS_API_KEY') || '';
const domainOf = (config: NodusConfig) => config.domain || env('NODUS_DOMAIN') || NODUS_DOMAIN;
const apiUrl = (config: NodusConfig) => `https://api.${domainOf(config)}`;
/** The connection options of every e2b SDK call: without them the SDK would go to api.e2b.app. */
// Sandbox traffic goes to <port>-<sandboxId>.<domain> (the e2b SDK's default addressing), so signed file URLs work
// as plain links too. NODUS_SANDBOX_URL may opt into single-host header routing (sandbox.<domain>).
const connectionOptions = (config: NodusConfig) => ({
  apiKey: apiKeyOf(config),
  domain: domainOf(config),
  apiUrl: apiUrl(config),
  ...(env('NODUS_SANDBOX_URL') ? { sandboxUrl: env('NODUS_SANDBOX_URL') } : {}),
});

export const nodus = (config: NodusConfig & ProcessRuntimeOptions = {}) => defineProvider<E2BSandbox, NodusConfig>({
  name: 'nodus',
  sizes: nodusSizes,
  methods: {
    instances: {
      create: async (config: NodusConfig, options?: CreateInstanceOptions) => {
        const apiKey = apiKeyOf(config);
        if (!apiKey) {
          throw new Error(`Missing Nodus API key. Provide 'apiKey' in config or set the NODUS_API_KEY environment variable (create one at https://console.nodus-compute.ai).`);
        }
        if (!NODUS_KEY.test(apiKey)) {
          throw new Error(`Invalid Nodus API key format. Nodus API keys are 'nd_' followed by 64 hex characters (create one at https://console.nodus-compute.ai).`);
        }

        // Absolute sandbox lifetime (`timeoutMs`), sent unchanged; Nodus clamps one past 24 h to what is left.
        const timeout = options?.timeout ?? config.timeout ?? NODUS_DEFAULT_TIMEOUT_MS;

        try {
          const {
            timeout: _timeout, envs, name: _name, metadata, templateId, snapshotId,
            sandboxId: _sandboxId, namespace: _namespace, directory: _directory, ...providerOptions
          } = options || {};

          // Per-call provider options first, so they cannot replace the connection options or the fields below.
          const createOpts: Record<string, any> = {
            ...providerOptions,
            ...connectionOptions(config),
            timeoutMs: timeout, envs, metadata,
          };

          const templateOrSnapshot = templateId || snapshotId;
          const sandbox = templateOrSnapshot
            ? await E2BSandbox.create(templateOrSnapshot, createOpts)
            : await E2BSandbox.create(createOpts);
          if (!sandbox.sandboxId) throw new Error('Nodus create() returned a sandbox without an ID');

          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('API key')) {
              throw new Error(`Nodus authentication failed. Please check your NODUS_API_KEY environment variable.`);
            }
            if (error.message.includes('quota') || error.message.includes('limit')) {
              throw new Error(`Nodus limit reached: ${error.message}. Limits: https://nodus-compute.ai/docs#limits.`);
            }
          }
          throw new Error(`Failed to create Nodus sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getById: async (config: NodusConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config));
          return { instance: sandbox, instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (config: NodusConfig) => {
        try {
          const items = await drain(E2BSandbox.list(connectionOptions(config)));
          return items.map((sandbox) => {
            const listedSandbox = sandbox as unknown as E2BSandbox & { id?: string; sandboxId?: string };
            const sandboxId = listedSandbox.sandboxId || listedSandbox.id || 'nodus-unknown';
            return { instance: listedSandbox, instanceId: sandboxId };
          });
        } catch { return []; }
      },

      destroy: async (config: NodusConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config));
          await sandbox.kill();
        } catch { /* already destroyed */ }
      },

      runCommand: (sandbox: E2BSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
        runE2BCommand(sandbox, command, options),

      // envd streams output, takes stdin and signals processes itself.
      streamCommand: (sandbox: E2BSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> =>
        runE2BCommand(sandbox, command, options),

      startProcess: (sandbox: E2BSandbox, command: string, options: StartProcessOptions) =>
        startE2BProcess(sandbox, command, options),

      getInfo: async (sandbox: E2BSandbox): Promise<InstanceInfo> => {
        const info = await sandbox.getInfo();
        return {
          id: info.sandboxId,
          provider: 'nodus',
          status: info.state === 'paused' ? 'stopped' : 'running',
          createdAt: info.startedAt,
          timeout: Math.max(0, info.endAt.getTime() - info.startedAt.getTime()),
          metadata: {
            ...info.metadata,
            templateId: info.templateId,
            ...(info.name && { templateName: info.name }),
            cpuCount: info.cpuCount,
            memoryMB: info.memoryMB,
            endAt: info.endAt.toISOString(),
          },
        };
      },

      getUrl: async (sandbox: E2BSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        try {
          // Browser previews: <port>-<sandboxId>-preview.<domain>.
          const host = `${options.port}-${sandbox.sandboxId}-preview.${domainOf(config)}`;
          const protocol = options.protocol || 'https';
          return `${protocol}://${host}`;
        } catch (error) {
          throw new Error(`Failed to get Nodus host for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      filesystem: {
        readFile: async (sandbox: E2BSandbox, path: string): Promise<string> => sandbox.files.read(path),
        writeFile: async (sandbox: E2BSandbox, path: string, content: string): Promise<void> => { await sandbox.files.write(path, content); },
        mkdir: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.makeDir(path); },
        readdir: async (sandbox: E2BSandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(path);
          return entries.map((entry: E2BFileEntry) => ({
            name: entry.name,
            type: (entry.isDir || entry.isDirectory) ? 'directory' as const : 'file' as const,
            size: entry.size || 0,
            modified: new Date(entry.lastModified || Date.now())
          }));
        },
        exists: async (sandbox: E2BSandbox, path: string): Promise<boolean> => sandbox.files.exists(path),
        remove: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.remove(path); }
      },

      // Pause keeps memory and the filesystem; connect() resumes it.
      pause: async (sandbox: E2BSandbox): Promise<void> => { await sandbox.pause(); },
      resume: async (sandbox: E2BSandbox): Promise<E2BSandbox> => sandbox.connect(),
      pauseCapabilities: nodusPauseCapabilities,

      lifetime: nodusLifetime,
      commandLimit: nodusCommandLimit,
      concurrentCommands: nodusConcurrentCommands,
      docker: nodusDocker,
      // setTimeout makes the sandbox expire `n` ms from now, so `n` is the time left on the current `endAt`
      // (endAtOf) plus `ms`. Every sandbox has an `endAt`, so getExpiresAt is never null.
      getExpiresAt: async (sandbox: E2BSandbox): Promise<Date | null> => new Date(await endAtOf(sandbox)),
      extendLifetime: async (sandbox: E2BSandbox, ms: number): Promise<void> => {
        await sandbox.setTimeout(extendFromNowMs(await endAtOf(sandbox), ms));
      },

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },

    snapshot: {
      capabilities: nodusSnapshotCapabilities,
      create: async (config: NodusConfig, sandboxId: string, options?: { name?: string }) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config)) as SnapshotCapableE2BSandbox;
          const { snapshotId } = await sandbox.createSnapshot({ name: options?.name });
          if (!snapshotId) throw new Error('no snapshot ID in the answer');
          return { id: snapshotId, provider: 'nodus', createdAt: new Date(), metadata: { name: options?.name } };
        } catch (error) {
          throw new Error(`Failed to create Nodus snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      list: async (config: NodusConfig) => drain(E2BSandbox.listSnapshots(connectionOptions(config))),
      delete: async (config: NodusConfig, snapshotId: string) => {
        // false = already gone, which is what delete asked for.
        await E2BSandbox.deleteSnapshot(snapshotId, connectionOptions(config));
      }
    },

    template: {
      // Nodus has no template builder yet (POST /v2/templates answers 403 not_allowed). Build an environment by
      // setting up a sandbox and snapshotting it: create({ snapshotId }) boots copies (see snapshot.capabilities).
      create: async (): Promise<NodusTemplateInfo> => {
        throw new Error('Nodus does not support template builds yet: set up a sandbox, then snapshot.create() it and boot copies with create({ snapshotId }).');
      },
      // The SDK has no template listing; this is E2B's GET /v2/templates.
      list: async (config: NodusConfig, options?: ListTemplatesOptions): Promise<NodusTemplateInfo[]> => {
        const limit = options?.limit;
        if (limit === 0) return [];
        const items: NodusTemplateInfo[] = [];
        let nextToken: string | null = null;
        do {
          const url = new URL(`${apiUrl(config)}/v2/templates`);
          url.searchParams.set('limit', '100');
          if (nextToken) url.searchParams.set('nextToken', nextToken);
          const res = await fetch(url, { headers: { 'X-API-Key': apiKeyOf(config) } });
          if (!res.ok) throw new Error(`Failed to list Nodus templates: ${res.status} ${await res.text()}`);
          const page = await res.json() as Array<Record<string, unknown> & { templateID: string }>;
          items.push(...page.map(t => ({ ...t, id: t.templateID, provider: 'nodus' as const })));
          nextToken = res.headers.get('X-Next-Token');
        } while (nextToken && (limit === undefined || items.length < limit));
        return limit === undefined ? items : items.slice(0, limit);
      },
      // Only the public `base` template exists, and it cannot be deleted.
      delete: async (): Promise<void> => {
        throw new Error('Nodus does not support deleting templates: only the public base template exists. Delete snapshots with snapshot.delete().');
      }
    },
  }
})(config);

export type { Sandbox as E2BSandbox } from 'e2b';
