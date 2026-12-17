/**
 * LumiCage Provider - Factory-based Implementation
 *
 * LumiCage (https://lumicage.com) serves E2B's API, so this provider is @computesdk/e2b pointed at LumiCage: the `e2b`
 * SDK with LumiCage's domain (`lumicage.dev` by default) on every call (create, connect, list, kill, pause, snapshot,
 * template), the key from LUMICAGE_API_KEY (LumiCage keys are `e2b_…`; E2B_API_KEY is not read). Commands and processes go
 * over envd, as with E2B (./process.ts).
 */

import type { ProcessRuntimeOptions } from '@computesdk/provider';
import { Sandbox as E2BSandbox, Template as E2BTemplate } from 'e2b';
import { defineProvider, extendFromNowMs, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, CreateTemplateOptions, DeclaredCommandLimit, FileEntry, InstanceSizeClass,
  ListTemplatesOptions, RunCommandOptions, StartProcessOptions,
} from '@computesdk/provider';
import { runE2BCommand, startE2BProcess } from './process';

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

/** Lifetime when neither the create nor the config sets `timeout` (the e2b SDK default). */
const LUMICAGE_DEFAULT_TIMEOUT_MS = 300_000;
/**
 * "Longest run": 1 hour on Base, 24 hours on Pro - https://lumicage.com/pricing.md (Plans),
 * https://lumicage.com/docs/limits-and-billing.md. Pause/resume starts a new run, as on E2B.
 * Without `lifetimePlan`, maxMs is Base's hour; Pro's 24 h is in maxMsByPlan.
 * `timeoutMs` is sent on every create (fresh, template, snapshot).
 */
const LUMICAGE_MAX_LIFETIME_MS = 24 * 3_600_000;
const LUMICAGE_BASE_MAX_LIFETIME_MS = 3_600_000;
const lumicageLifetime = {
  maxMs: LUMICAGE_BASE_MAX_LIFETIME_MS,
  defaultMs: LUMICAGE_DEFAULT_TIMEOUT_MS,
  maxMsByPlan: { base: LUMICAGE_BASE_MAX_LIFETIME_MS, pro: LUMICAGE_MAX_LIFETIME_MS },
} as const;

/**
 * The sandbox's deadline, `endAt` ("Time when the sandbox will expire", e2b SDK `SandboxInfo`), read fresh, as epoch ms.
 * Every sandbox has one, so a missing or unreadable one is an error.
 */
async function endAtOf(sandbox: E2BSandbox): Promise<number> {
  const endAt = (await sandbox.getInfo()).endAt?.getTime();
  if (endAt === undefined || !Number.isFinite(endAt)) {
    throw new Error(`LumiCage did not report when sandbox ${sandbox.sandboxId} expires (endAt).`);
  }
  return endAt;
}


/**
 * One foreground command: `runE2BCommand` (./process.ts) starts it with `timeoutMs: 0`, which turns
 * off the e2b SDK's 60 s default (e2b 2.64.0), and streams its output from envd, so no HTTP timeout
 * caps it; a `timeout` is enforced by the adapter alone. LumiCage publishes no command limit
 * (https://lumicage.com/docs/limits-and-billing.md lists only the run length, declared as the
 * lifetime). So the command limit is unknown.
 */
export const lumicageCommandLimit: DeclaredCommandLimit = { unknown: true };

export interface LumiCageConfig {
  /** LumiCage API key (`e2b_…`). If not provided, falls back to LUMICAGE_API_KEY. */
  apiKey?: string;
  /** LumiCage domain. If not provided, falls back to LUMICAGE_DOMAIN, then `lumicage.dev`. */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000; at most 1 h on Base, 24 h on Pro). */
  timeout?: number;
  /** Template to boot per standard `sizeClass`. A template fixes CPU and memory, so build one per size. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Your LumiCage plan, so the declared maximum lifetime is that plan's (default: Base's hour). */
  lifetimePlan?: keyof typeof lumicageLifetime.maxMsByPlan;
}

export interface LumiCageCreateTemplateOptions extends CreateTemplateOptions {
  /** Base image; defaults to the E2B base image. */
  image?: string;
  /** CPU and memory every sandbox booted from the template gets. */
  build?: { cpuCount?: number; memoryMB?: number; skipCache?: boolean };
}

/** A team template as returned by `GET /v2/templates`. */
export interface LumiCageTemplateInfo {
  id: string;
  templateID: string;
  names?: string[];
  buildStatus?: string;
  cpuCount?: number;
  memoryMB?: number;
  provider: 'lumicage';
  [key: string]: unknown;
}

/** The domain used when none is configured. */
export const LUMICAGE_DOMAIN = 'lumicage.dev';

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

// E2B_API_KEY and E2B_DOMAIN are not read: they may be E2B's own, for @computesdk/e2b in the same process, and an E2B key
// must not be sent to LumiCage.
const apiKeyOf = (config: LumiCageConfig) => config.apiKey || env('LUMICAGE_API_KEY') || '';
const domainOf = (config: LumiCageConfig) => config.domain || env('LUMICAGE_DOMAIN') || LUMICAGE_DOMAIN;
const apiUrl = (config: LumiCageConfig) => `https://api.${domainOf(config)}`;
/** The connection options of every e2b SDK call: without them the SDK would go to api.e2b.app. */
const connectionOptions = (config: LumiCageConfig) => ({
  apiKey: apiKeyOf(config),
  domain: domainOf(config),
  apiUrl: apiUrl(config),
});

export const lumicage = (config: LumiCageConfig & ProcessRuntimeOptions = {}) => defineProvider<E2BSandbox, LumiCageConfig>({
  name: 'lumicage',
  sizes: (config, profile, options) => {
    if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native cpuCount/memoryMB');
    }
    if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
      return { status: 'unsupported', reason: 'A LumiCage template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.' };
    }
    const templateId = config.sizeTemplates?.[profile.sizeClass];
    if (typeof templateId !== 'string' || !templateId.trim()) {
      return { status: 'unconfigured', reason: `LumiCage fixes CPU and memory per template; build one at ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB and set sizeTemplates.${profile.sizeClass}.` };
    }
    return { status: 'supported', nativeOptions: { templateId } };
  },
  methods: {
    instances: {
      create: async (config: LumiCageConfig, options?: CreateInstanceOptions) => {
        const apiKey = apiKeyOf(config);
        if (!apiKey) {
          throw new Error(`Missing LumiCage API key. Provide 'apiKey' in config or set the LUMICAGE_API_KEY environment variable (create one at https://console.lumicage.com).`);
        }
        if (!apiKey.startsWith('e2b_')) {
          throw new Error(`Invalid LumiCage API key format. LumiCage API keys start with 'e2b_'.`);
        }

        // Absolute sandbox lifetime (`timeoutMs`), sent unchanged; LumiCage rejects one past the plan's limit.
        const timeout = options?.timeout ?? config.timeout ?? LUMICAGE_DEFAULT_TIMEOUT_MS;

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
          if (!sandbox.sandboxId) throw new Error('LumiCage create() returned a sandbox without an ID');

          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('API key')) {
              throw new Error(`LumiCage authentication failed. Please check your LUMICAGE_API_KEY environment variable.`);
            }
            if (error.message.includes('quota') || error.message.includes('limit')) {
              throw new Error(`LumiCage limit reached: ${error.message}. See your plan at https://console.lumicage.com.`);
            }
          }
          throw new Error(`Failed to create LumiCage sandbox: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      getById: async (config: LumiCageConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config));
          return { instance: sandbox, instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (config: LumiCageConfig) => {
        try {
          const items = await drain(E2BSandbox.list(connectionOptions(config)));
          return items.map((sandbox) => {
            const listedSandbox = sandbox as unknown as E2BSandbox & { id?: string; sandboxId?: string };
            const sandboxId = listedSandbox.sandboxId || listedSandbox.id || 'lumicage-unknown';
            return { instance: listedSandbox, instanceId: sandboxId };
          });
        } catch { return []; }
      },

      destroy: async (config: LumiCageConfig, sandboxId: string) => {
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
          provider: 'lumicage',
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
          const host = sandbox.getHost(options.port);
          const protocol = options.protocol || 'https';
          return `${protocol}://${host}`;
        } catch (error) {
          throw new Error(`Failed to get LumiCage host for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`);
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
      pauseCapabilities: { memory: true },

      lifetime: lifetimeForPlan('lumicage', lumicageLifetime, config.lifetimePlan),
      commandLimit: lumicageCommandLimit,
      // setTimeout makes the sandbox expire `n` ms from now, so `n` is the time left on the current `endAt`
      // (endAtOf) plus `ms`. Every sandbox has an `endAt`, so getExpiresAt is never null.
      getExpiresAt: async (sandbox: E2BSandbox): Promise<Date | null> => new Date(await endAtOf(sandbox)),
      extendLifetime: async (sandbox: E2BSandbox, ms: number): Promise<void> => {
        await sandbox.setTimeout(extendFromNowMs(await endAtOf(sandbox), ms));
      },

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },

    snapshot: {
      // A memory + rootfs snapshot; the source is paused while it is taken, then keeps running.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: async (config: LumiCageConfig, sandboxId: string, options?: { name?: string }) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config)) as SnapshotCapableE2BSandbox;
          const { snapshotId } = await sandbox.createSnapshot({ name: options?.name });
          if (!snapshotId) throw new Error('no snapshot ID in the answer');
          return { id: snapshotId, provider: 'lumicage', createdAt: new Date(), metadata: { name: options?.name } };
        } catch (error) {
          throw new Error(`Failed to create LumiCage snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      list: async (config: LumiCageConfig) => drain(E2BSandbox.listSnapshots(connectionOptions(config))),
      delete: async (config: LumiCageConfig, snapshotId: string) => {
        // false = already gone, which is what delete asked for.
        await E2BSandbox.deleteSnapshot(snapshotId, connectionOptions(config));
      }
    },

    template: {
      // Builds through LumiCage's builder (E2B's template API); sandboxes from it get build.cpuCount/memoryMB.
      create: async (config: LumiCageConfig, options: LumiCageCreateTemplateOptions): Promise<LumiCageTemplateInfo> => {
        if (!options.name?.trim()) throw new Error('A LumiCage template name is required.');
        if (options.description !== undefined || options.metadata !== undefined) {
          throw new Error('LumiCage template builds do not support description or metadata.');
        }
        const definition = options.image !== undefined
          ? E2BTemplate().fromImage(options.image)
          : E2BTemplate().fromBaseImage();
        const build = await E2BTemplate.build(definition, options.name, {
          ...connectionOptions(config),
          cpuCount: options.build?.cpuCount,
          memoryMB: options.build?.memoryMB,
          skipCache: options.build?.skipCache,
        });
        return {
          id: build.templateId, templateID: build.templateId, names: [build.name], buildID: build.buildId,
          buildStatus: 'ready', cpuCount: options.build?.cpuCount, memoryMB: options.build?.memoryMB, provider: 'lumicage',
        };
      },
      // The SDK has no template listing; this is E2B's GET /v2/templates.
      list: async (config: LumiCageConfig, options?: ListTemplatesOptions): Promise<LumiCageTemplateInfo[]> => {
        const limit = options?.limit;
        if (limit === 0) return [];
        const items: LumiCageTemplateInfo[] = [];
        let nextToken: string | null = null;
        do {
          const url = new URL(`${apiUrl(config)}/v2/templates`);
          url.searchParams.set('limit', '100');
          if (nextToken) url.searchParams.set('nextToken', nextToken);
          const res = await fetch(url, { headers: { 'X-API-Key': apiKeyOf(config) } });
          if (!res.ok) throw new Error(`Failed to list LumiCage templates: ${res.status} ${await res.text()}`);
          const page = await res.json() as Array<Record<string, unknown> & { templateID: string }>;
          items.push(...page.map(t => ({ ...t, id: t.templateID, provider: 'lumicage' as const })));
          nextToken = res.headers.get('X-Next-Token');
        } while (nextToken && (limit === undefined || items.length < limit));
        return limit === undefined ? items : items.slice(0, limit);
      },
      delete: async (config: LumiCageConfig, templateId: string) => {
        const res = await fetch(`${apiUrl(config)}/templates/${encodeURIComponent(templateId)}`, {
          method: 'DELETE', headers: { 'X-API-Key': apiKeyOf(config) },
        });
        // 404 = already gone, which is what delete asked for.
        if (!res.ok && res.status !== 404) throw new Error(`Failed to delete LumiCage template: ${res.status} ${await res.text()}`);
      }
    },
  }
})(config);

export type { Sandbox as E2BSandbox } from 'e2b';
