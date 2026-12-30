/**
 * Phron Provider - Factory-based Implementation
 *
 * Phron (https://phron.net) serves E2B's API (https://phron.net/docs/sandboxes/e2b/), so this provider uses the `e2b`
 * SDK with Phron's domain on every call. The key comes from PHRON_API_KEY. Commands and processes go over envd, as with
 * E2B (./process.ts). Phron does not serve E2B's snapshot, volume or template-build calls, so those are left out.
 */

import { NotFoundError, Sandbox as E2BSandbox } from 'e2b';
import { defineProvider, extendFromNowMs } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry,
  ProcessRuntimeOptions, RunCommandOptions, StartProcessOptions,
} from '@computesdk/provider';
import {
  PHRON_DEFAULT_TIMEOUT_MS,
  PHRON_DOMAIN,
  phronCommandLimit,
  phronLifetime,
  phronPauseCapabilities,
  phronSizes,
  type PhronConfig,
} from './metadata';
import { runE2BCommand, startE2BProcess } from './process';

export { PHRON_DOMAIN, phronCommandLimit, phronMetadata, type PhronConfig } from './metadata';

const env = (key: string): string | undefined =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) || undefined;

// E2B_API_KEY and E2B_DOMAIN are not read: they may be E2B's own, for @computesdk/e2b in the same process, and an E2B key
// must not be sent to Phron.
const apiKeyOf = (config: PhronConfig) => config.apiKey || env('PHRON_API_KEY') || '';
const domainOf = (config: PhronConfig) => config.domain || env('PHRON_DOMAIN') || PHRON_DOMAIN;

/** The connection options of every e2b SDK call: without them the SDK would go to api.e2b.app. */
function connectionOptions(config: PhronConfig) {
  const apiKey = apiKeyOf(config);
  if (!apiKey) {
    throw new Error(`Missing Phron API key. Provide 'apiKey' in config or set the PHRON_API_KEY environment variable.`);
  }
  const domain = domainOf(config);
  return { apiKey, domain, apiUrl: `https://api.${domain}`, validateApiKey: false };
}

/** A resume gives the Sandbox a new lifetime: the configured `timeout`, else the SDK's 5 minutes. */
const resumeOptions = (config: PhronConfig) =>
  (config.timeout === undefined ? {} : { timeoutMs: config.timeout });

/** The sandbox's end (`getInfo().endAt`), read fresh. */
async function sandboxEndAt(sandbox: E2BSandbox): Promise<Date> {
  const endAt = (await sandbox.getInfo()).endAt;
  if (!(endAt instanceof Date) || Number.isNaN(endAt.getTime())) {
    throw new Error(`Phron reported no readable end for sandbox ${sandbox.sandboxId}`);
  }
  return endAt;
}

export const phron = (config: PhronConfig & ProcessRuntimeOptions = {}) => defineProvider<E2BSandbox, PhronConfig>({
  name: 'phron',
  sizes: phronSizes,
  methods: {
    instances: {
      create: async (config: PhronConfig, options?: CreateInstanceOptions) => {
        const connection = connectionOptions(config);
        const {
          timeout: requestedTimeout, envs, metadata, templateId, snapshotId, volumes, ...rest
        } = options || {};
        // The SDK-level options that are not e2b create options.
        const providerOptions: Record<string, unknown> = { ...rest };
        for (const key of ['name', 'sandboxId', 'namespace', 'directory']) delete providerOptions[key];
        if (snapshotId) throw new Error('Phron has no snapshots through the E2B API; create from a templateId.');
        if (volumes !== undefined) throw new Error('Phron Sandboxes have no volumes through the E2B API.');

        // Absolute sandbox lifetime (`timeoutMs`), sent as given.
        const timeout = requestedTimeout ?? config.timeout ?? PHRON_DEFAULT_TIMEOUT_MS;

        // Per-call provider options first, so they cannot replace the connection options or the fields below.
        const createOpts: Record<string, any> = {
          ...providerOptions,
          ...connection,
          timeoutMs: timeout, envs, metadata,
        };

        try {
          // The template name also chooses the type: `base`, `computer`, `computer@cpu=performance`.
          const sandbox = templateId
            ? await E2BSandbox.create(templateId, createOpts)
            : await E2BSandbox.create(createOpts);
          if (!sandbox.sandboxId) throw new Error('Phron create() returned a sandbox without an ID');

          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          throw Object.assign(
            new Error(`Failed to create Phron sandbox: ${error instanceof Error ? error.message : String(error)}`),
            { cause: error },
          );
        }
      },

      // connect() resumes a paused Sandbox.
      getById: async (config: PhronConfig, sandboxId: string) => {
        try {
          const sandbox = await E2BSandbox.connect(sandboxId, { ...connectionOptions(config), ...resumeOptions(config) });
          return { instance: sandbox, instanceId: sandboxId };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },

      // The entries are the records E2B's list returns; use getById to run commands on one.
      list: async (config: PhronConfig) => {
        const paginator = E2BSandbox.list(connectionOptions(config));
        const items: Awaited<ReturnType<typeof paginator.nextItems>> = [];
        while (paginator.hasNext) items.push(...await paginator.nextItems());
        return items.map((sandbox) => ({
          instance: sandbox as unknown as E2BSandbox,
          instanceId: sandbox.sandboxId,
        }));
      },

      // Deletes without connecting first, so a paused Sandbox is not resumed just to be deleted.
      // A Sandbox that is already gone answers false, which is what destroy asked for.
      destroy: async (config: PhronConfig, sandboxId: string) => {
        await E2BSandbox.kill(sandboxId, connectionOptions(config));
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
          provider: 'phron',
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

      // Ports are private: a request needs the header `e2b-traffic-access-token` (see the README).
      getUrl: async (sandbox: E2BSandbox, options: { port: number; protocol?: string }): Promise<string> =>
        `${options.protocol || 'https'}://${sandbox.getHost(options.port)}`,

      filesystem: {
        readFile: async (sandbox: E2BSandbox, path: string): Promise<string> => sandbox.files.read(path),
        writeFile: async (sandbox: E2BSandbox, path: string, content: string): Promise<void> => { await sandbox.files.write(path, content, { useOctetStream: true }); },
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
        remove: async (sandbox: E2BSandbox, path: string): Promise<void> => { await sandbox.files.remove(path); }
      },

      // Pause keeps memory and the filesystem; connect() resumes it.
      pause: async (sandbox: E2BSandbox): Promise<void> => { await sandbox.pause(); },
      resume: async (sandbox: E2BSandbox): Promise<E2BSandbox> => sandbox.connect(resumeOptions(config)),
      pauseCapabilities: phronPauseCapabilities,

      lifetime: phronLifetime,
      commandLimit: phronCommandLimit,
      // setTimeout makes the Sandbox expire `n` ms from now, so `n` is the time left until `endAt` plus `ms`.
      getExpiresAt: (sandbox: E2BSandbox): Promise<Date> => sandboxEndAt(sandbox),
      extendLifetime: async (sandbox: E2BSandbox, ms: number): Promise<void> => {
        const deadline = await sandboxEndAt(sandbox);
        await sandbox.setTimeout(extendFromNowMs(deadline.getTime(), ms));
      },

      getInstance: (sandbox: E2BSandbox): E2BSandbox => sandbox,
    },
  }
})(config);

export type { Sandbox as E2BSandbox } from 'e2b';
