/**
 * E2B Provider - Factory-based Implementation
 */

import { Sandbox as E2BSandbox, Template as E2BTemplate, Volume as E2BVolume } from 'e2b';
import { defineProvider, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, InstanceSizeError, type RegionClass } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, CreateTemplateOptions, FileEntry, InstanceSizeClass,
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
type E2BSnapshotResult = string | { id?: string; templateId?: string };
type SnapshotCapableE2BSandbox = E2BSandbox & {
  createSnapshot: (options?: { name?: string }) => Promise<E2BSnapshotResult>;
};

/** Drains a paginator from the e2b SDK (`hasNext` / `nextItems`). */
async function drain<T>(paginator: { hasNext: boolean; nextItems: () => Promise<T[]> }): Promise<T[]> {
  const items: T[] = [];
  while (paginator.hasNext) items.push(...await paginator.nextItems());
  return items;
}

export interface E2BConfig {
  /** E2B API key - if not provided, will fallback to E2B_API_KEY environment variable */
  apiKey?: string;
  /** Deployment domain used for both create and subsequent operations. */
  domain?: string;
  /** Explicit control-plane URL; takes precedence over the URL derived from domain. */
  apiUrl?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Team template to boot per standard `sizeClass`; defaults to {@link E2B_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /**
   * Disk (MiB) every sandbox on this team gets, reported for every size. E2B sets
   * disk by plan, not by template CPU/RAM: 10 GiB free on Hobby, 20 GiB on Pro
   * and Enterprise (https://docs.e2b.dev/template/quickstart). Defaults to
   * {@link E2B_DEFAULT_DISK_MIB}, the Hobby amount every team gets at least.
   */
  diskMiB?: number;
}

/** Sandbox lifetime when neither the create options nor the config set `timeout`. */
const E2B_DEFAULT_TIMEOUT_MS = 300_000;
/**
 * Longest an E2B sandbox can be kept alive. The e2b SDK's `Sandbox.setTimeout` doc states 24 hours on
 * the Pro plan (1 hour on Hobby); this is the Pro plan limit.
 */
const E2B_MAX_LIFETIME_MS = 86_400_000;

/** The disk every E2B team gets at least (Hobby's 10 GiB), declared when `diskMiB` isn't set. */
export const E2B_DEFAULT_DISK_MIB = 10240;

/**
 * E2B fixes CPU and memory when a template is built, so each standard size
 * boots its own team template. `scripts/provider-setup.mjs e2b` builds these
 * (node:22, same names as the other template-sized providers).
 */
/** E2B deployments by E2B_DOMAIN. Only the default (us-west-1) is listed; other regions need E2B to enable them. */
const E2B_DOMAIN_REGIONS: Readonly<Record<string, { id: string; area: RegionClass }>> = {
  'e2b.app': { id: 'us-west-1', area: 'us-west' },
};

export const E2B_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  sm: 'csdk-node22-1cpu-2gb',
  md: 'csdk-node22-2cpu-4gb',
  lg: 'csdk-node22-4cpu-8gb',
  xl: 'csdk-node22-8cpu-16gb',
});

export interface E2BCreateTemplateOptions extends CreateTemplateOptions {
  /** Base image; defaults to E2B's base image. */
  image?: string;
  /** CPU and memory every sandbox booted from the template gets. */
  build?: { cpuCount?: number; memoryMB?: number; skipCache?: boolean };
}

/** A team template as returned by `GET /v2/templates`. */
export interface E2BTemplateInfo {
  id: string;
  templateID: string;
  names?: string[];
  buildStatus?: string;
  cpuCount?: number;
  memoryMB?: number;
  /** The template's block device size. Larger than the usable filesystem, so not a disk guarantee. */
  diskSizeMB?: number;
  provider: 'e2b';
  [key: string]: unknown;
}

const apiKeyOf = (config: E2BConfig) => config.apiKey || (typeof process !== 'undefined' && process.env?.E2B_API_KEY) || '';
type NativeConnectionOptions = Pick<E2BConfig, 'apiKey' | 'apiUrl' | 'domain'> & {
  validateApiKey?: boolean;
};

const normalizeApiUrl = (url: string) => new URL(url).href.replace(/\/+$/, '');

const connectionOptions = (provider: E2BConfig, native: NativeConnectionOptions = {}) => {
  if (provider.domain && native.domain != null && native.domain.toLowerCase() !== provider.domain.toLowerCase()) {
    throw new Error('Create domain conflicts with the configured E2B domain; use a separate provider for another deployment.');
  }
  const boundUrl = provider.apiUrl || (provider.domain && `https://api.${provider.domain}`);
  if (boundUrl && native.apiUrl != null && normalizeApiUrl(native.apiUrl) !== normalizeApiUrl(boundUrl)) {
    throw new Error('Create apiUrl conflicts with the configured E2B endpoint; use a separate provider for another deployment.');
  }
  const config = {
    domain: provider.domain ?? native.domain,
    apiUrl: provider.apiUrl ?? native.apiUrl,
    apiKey: native.apiKey ?? provider.apiKey,
  };
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const domain = config.domain || env?.E2B_DOMAIN || 'e2b.app';
  const customBackend = config.apiUrl || domain !== 'e2b.app' || (!config.domain && env?.E2B_API_URL);
  return {
    apiKey: apiKeyOf(config),
    ...(customBackend ? { validateApiKey: native.validateApiKey ?? false } : {}),
    ...(config.domain ? { domain: config.domain, apiUrl: `https://api.${config.domain}` } : {}),
    ...(config.apiUrl ? { apiUrl: config.apiUrl } : {}),
  };
};
const apiUrl = (config: E2BConfig) => (connectionOptions(config).apiUrl
  || process.env.E2B_API_URL || `https://api.${process.env.E2B_DOMAIN || 'e2b.app'}`).replace(/\/+$/, '');

function sizeTemplateOf(config: E2BConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? E2B_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() ? name : undefined;
}

/** A create that failed because a standard-size template was never built on this team. */
function missingSizeTemplate(config: E2BConfig, templateId: unknown, error: unknown): string | undefined {
  if (typeof templateId !== 'string' || !/\b404\b|not found/i.test(error instanceof Error ? error.message : String(error))) return undefined;
  const sizeClass = (Object.keys(E2B_SIZE_TEMPLATES) as InstanceSizeClass[]).find(c => sizeTemplateOf(config, c) === templateId);
  if (!sizeClass) return undefined;
  return `E2B size template '${templateId}' (sizeClass ${sizeClass}) is not built on this E2B team; run \`node scripts/provider-setup.mjs e2b\` (provider-setup.yml)`;
}

/** The SDK's `RateLimitError` (HTTP 429), or an error that says it was rate limited. */
function isRateLimited(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { statusCode?: unknown; status?: unknown }).statusCode ?? (error as { status?: unknown }).status;
  return error.name === 'RateLimitError' || status === 429 || /rate.?limit|too many requests|\b429\b/i.test(error.message);
}

export const e2b = defineProvider<E2BSandbox, E2BConfig>({
  name: 'e2b',
  // Each E2B region is its own deployment with its own key, picked by the domain (E2B_DOMAIN or a native `domain`).
  regions: {
    support: (config, options) => {
      const native = options as { domain?: unknown; apiUrl?: unknown } | undefined;
      if (native?.apiUrl || config.apiUrl || (!config.domain && !native?.domain && process.env.E2B_API_URL)) {
        return { placement: 'unknown', regions: {}, reason: 'An E2B apiUrl override does not say which region it serves.' };
      }
      const domain = (typeof native?.domain === 'string' && native.domain) || config.domain || process.env.E2B_DOMAIN || 'e2b.app';
      const region = E2B_DOMAIN_REGIONS[domain];
      return region
        ? { placement: 'per-account', regions: { [region.area]: [region.id] } }
        : { placement: 'unknown', regions: {}, reason: `E2B domain ${domain} is not a known region.` };
    },
    catalog: () => {
      const regions: Partial<Record<RegionClass, string[]>> = {};
      for (const { id, area } of Object.values(E2B_DOMAIN_REGIONS)) {
        regions[area] = [...(regions[area] ?? []), id];
      }
      return { placement: 'per-account', regions };
    },
  },
  sizes: (config, profile, options) => {
    if (options?.cpuCount !== undefined || options?.memoryMB !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native E2B cpuCount/memoryMB');
    }
    if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
      return { status: 'unsupported', reason: 'An E2B template or snapshot fixes CPU and memory; drop templateId/snapshotId to boot the standard size template.' };
    }
    const templateId = sizeTemplateOf(config, profile.sizeClass);
    if (!templateId) {
      return { status: 'unknown', reason: 'No E2B size template is set up for this standard shape.' };
    }
    const diskMiB = config.diskMiB ?? E2B_DEFAULT_DISK_MIB;
    if (!Number.isSafeInteger(diskMiB) || diskMiB <= 0) {
      throw new InstanceSizeError('invalid', `E2B diskMiB must be a positive whole number of MiB (got ${String(config.diskMiB)})`);
    }
    return {
      status: 'supported',
      resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB },
      nativeOptions: { templateId },
    };
  },
  methods: {
    instances: {
      create: async (config: E2BConfig, options?: CreateInstanceOptions) => {
        const apiKey = apiKeyOf(config);

        if (!apiKey) {
          throw new Error(`Missing E2B API key. Provide 'apiKey' in config or set E2B_API_KEY environment variable.`);
        }

        const timeout = options?.timeout ?? config.timeout ?? E2B_DEFAULT_TIMEOUT_MS;

        try {
          let sandbox: E2BSandbox;
          let sandboxId: string;

          const {
            timeout: _timeout, envs, name: _name, metadata, templateId, snapshotId,
            sandboxId: _sandboxId, namespace: _namespace, directory: _directory,
            volumes, ...providerOptions
          } = options || {};

          // `volumes` only counts as unified VolumeMount[] when every entry
          // carries `volume`; a provider-native volumes spec stays in
          // providerOptions and reaches the wire untouched.
          const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
          if (volumes !== undefined && !unifiedVolumes) (providerOptions as any).volumes = volumes;

          const createOpts: Record<string, any> = {
            timeoutMs: timeout, envs, metadata, ...providerOptions,
            ...connectionOptions(config, providerOptions as NativeConnectionOptions),
            // Unified mounts → e2b's [{name, path}] wire shape.
            ...(unifiedVolumes && {
              volumeMounts: unifiedVolumes.map((m: any) => ({
                name: resolveVolumeRef(m.volume).name ?? resolveVolumeRef(m.volume).id,
                path: m.mountPath,
              })),
            }),
          };

          const templateOrSnapshot = templateId || snapshotId;
          if (templateOrSnapshot) {
            sandbox = await E2BSandbox.create(templateOrSnapshot, createOpts);
          } else {
            sandbox = await E2BSandbox.create(createOpts);
          }
          if (!sandbox.sandboxId) throw new Error('E2B create() returned sandbox without an ID');
          sandboxId = sandbox.sandboxId;

          return { instance: sandbox, instanceId: sandboxId };
        } catch (error) {
          const notBuilt = missingSizeTemplate(config, options?.templateId, error);
          if (notBuilt) throw new Error(notBuilt);
          // A rate limit is a retry-later answer, not a quota: keep it recognisable
          // (message and the SDK error as `cause`) rather than reporting "quota exceeded".
          if (isRateLimited(error)) {
            throw Object.assign(new Error(`E2B rate limited the create: ${(error as Error).message}`), { cause: error });
          }
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('API key')) {
              throw Object.assign(new Error(`E2B authentication failed. Please check your E2B_API_KEY environment variable.`), { cause: error });
            }
            if (error.message.includes('quota') || error.message.includes('limit')) {
              throw Object.assign(new Error(`E2B quota exceeded. Please check your usage at https://e2b.dev/`), { cause: error });
            }
          }
          throw Object.assign(new Error(`Failed to create E2B sandbox: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      getById: async (config: E2BConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config));
          return { instance: sandbox, instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (config: E2BConfig) => {
        try {
          const items = await drain(E2BSandbox.list(connectionOptions(config)));
          return items.map((sandbox) => {
            const listedSandbox = sandbox as unknown as E2BSandbox & { id?: string; sandboxId?: string };
            const sandboxId = listedSandbox.id || listedSandbox.sandboxId || 'e2b-unknown';
            return { instance: listedSandbox, instanceId: sandboxId };
          });
        } catch { return []; }
      },

      destroy: async (config: E2BConfig, sandboxId: string) => {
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
          provider: 'e2b',
          status: info.state === 'paused' ? 'stopped' : 'running',
          createdAt: info.startedAt,
          timeout: Math.max(0, info.endAt.getTime() - info.startedAt.getTime()),
          metadata: {
            ...info.metadata,
            e2bSessionId: info.sandboxId,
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
          throw Object.assign(new Error(`Failed to get E2B host for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      filesystem: {
        readFile: async (sandbox: E2BSandbox, path: string): Promise<string> => sandbox.files.read(path),
        // A raw octet-stream body instead of multipart; the SDK falls back to
        // multipart on envd versions that lack it.
        writeFile: async (sandbox: E2BSandbox, path: string, content: string): Promise<void> => { await sandbox.files.write(path, content, { useOctetStream: true }); },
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

      // Pause snapshots memory and the filesystem; connect() resumes it.
      pause: async (sandbox: E2BSandbox): Promise<void> => { await sandbox.pause(); },
      resume: async (sandbox: E2BSandbox): Promise<E2BSandbox> => sandbox.connect(),
      pauseCapabilities: { memory: true },

      lifetime: { defaultMs: E2B_DEFAULT_TIMEOUT_MS, maxMs: E2B_MAX_LIFETIME_MS },
      // setTimeout makes the sandbox expire `ms` from now (the SDK rounds up to whole seconds).
      extendLifetime: async (sandbox: E2BSandbox, ms: number): Promise<void> => {
        await sandbox.setTimeout(Math.min(ms, E2B_MAX_LIFETIME_MS));
      },

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },

    snapshot: {
      // A full memory + rootfs snapshot; the source is paused while it is taken, then keeps running.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: async (config: E2BConfig, sandboxId: string, options?: { name?: string }) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, connectionOptions(config));
          const snapshotSandbox = sandbox as SnapshotCapableE2BSandbox;
          const snapshotResult = await snapshotSandbox.createSnapshot({ name: options?.name });
          const snapshotId = snapshotResult.snapshotId;
          return { id: snapshotId, provider: 'e2b', createdAt: new Date(), metadata: { name: options?.name } };
        } catch (error) {
          throw new Error(`Failed to create E2B snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      list: async (config: E2BConfig) => {
        return drain(E2BSandbox.listSnapshots(connectionOptions(config)));
      },
      delete: async (config: E2BConfig, snapshotId: string) => {
        // false = already gone, which is what delete asked for.
        await E2BSandbox.deleteSnapshot(snapshotId, connectionOptions(config));
      }
    },

    template: {
      // Builds through E2B's builder; sandboxes from it get build.cpuCount/memoryMB.
      create: async (config: E2BConfig, options: E2BCreateTemplateOptions): Promise<E2BTemplateInfo> => {
        if (!options.name?.trim()) throw new Error('An E2B template name is required.');
        if (options.description !== undefined || options.metadata !== undefined) {
          throw new Error('E2B template builds do not support description or metadata.');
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
          buildStatus: 'ready', cpuCount: options.build?.cpuCount, memoryMB: options.build?.memoryMB, provider: 'e2b',
        };
      },
      // The SDK has no template listing; this is the documented GET /v2/templates.
      list: async (config: E2BConfig, options?: ListTemplatesOptions): Promise<E2BTemplateInfo[]> => {
        const limit = options?.limit;
        if (limit === 0) return [];
        const items: E2BTemplateInfo[] = [];
        let nextToken: string | null = null;
        do {
          const url = new URL(`${apiUrl(config)}/v2/templates`);
          url.searchParams.set('limit', '100');
          if (nextToken) url.searchParams.set('nextToken', nextToken);
          const res = await fetch(url, { headers: { 'X-API-Key': apiKeyOf(config) } });
          if (!res.ok) throw new Error(`Failed to list E2B templates: ${res.status} ${await res.text()}`);
          const page = await res.json() as Array<Record<string, unknown> & { templateID: string }>;
          items.push(...page.map(t => ({ ...t, id: t.templateID, provider: 'e2b' as const })));
          nextToken = res.headers.get('X-Next-Token');
        } while (nextToken && (limit === undefined || items.length < limit));
        return limit === undefined ? items : items.slice(0, limit);
      },
      delete: async (config: E2BConfig, templateId: string) => {
        const res = await fetch(`${apiUrl(config)}/templates/${encodeURIComponent(templateId)}`, {
          method: 'DELETE', headers: { 'X-API-Key': apiKeyOf(config) },
        });
        // 404 = already gone, which is what delete asked for.
        if (!res.ok && res.status !== 404) throw new Error(`Failed to delete E2B template: ${res.status} ${await res.text()}`);
      }
    },

    volume: {
      create: async (config: E2BConfig, options) => {
        const v = await E2BVolume.create(options.name, connectionOptions(config));
        return { id: v.volumeId, name: v.name, native: v };
      },
      get: async (config: E2BConfig, id: string) => {
        try {
          const info = await E2BVolume.getInfo(id, connectionOptions(config));
          return info ? { id, name: (info as any).name, native: info } : null;
        } catch { return null; }
      },
      list: async (config: E2BConfig) => {
        const volumes = await E2BVolume.list(connectionOptions(config));
        return (volumes ?? []).map((v: any) => ({ id: v.volumeId ?? v.id, name: v.name, native: v }));
      },
      delete: async (config: E2BConfig, id: string) => {
        await withVolumeSettle(() => E2BVolume.destroy(id, connectionOptions(config)));
      },
    }
  }
});

export type { Sandbox as E2BSandbox } from 'e2b';
