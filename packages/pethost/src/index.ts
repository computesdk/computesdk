import { defineProvider, lifetimeSeconds } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  Provider,
  ProviderSnapshotManager,
  ProviderTemplateManager,
} from '@computesdk/provider';
import type { CreateInstanceOptions, InstanceInfo } from 'computesdk';
import type { CreateSandboxRequest, LabelInput, Link, Sandbox, SandboxSettingsInput, Size } from 'pethost/sandboxes';
import { client, isCode, seconds, sleep, wholeSeconds } from './client';
import type { PethostConfig, PethostSandbox } from './client';
import { run, stream } from './commands';
import { exists, mkdir, readdir, readFile, remove, writeFile } from './files';
import { snapshotMethods, templateMethods } from './templates';
import type { PethostCreateTemplateOptions, PethostSnapshot, PethostTemplate } from './templates';
import { pethostCommandLimit, pethostLifetime, pethostRegions, pethostSizes, pethostPauseCapabilities } from './metadata';

export { pethostMetadata } from './metadata';
export type { PethostMetadataConfig } from './metadata';

/** Create options of other providers that would otherwise be ignored without a word. */
const UNSUPPORTED_OPTIONS = ['cpu', 'cpuLimit', 'cpus', 'vcpus', 'memory', 'memoryMiB', 'memMiB', 'memoryMb', 'diskMiB', 'diskMb',
  'resources', 'launch_parameters', 'deploymentPlan', 'vmTier', 'gpu', 'region'];

function wrap(config: PethostConfig, api: PethostSandbox['client'], record: Sandbox) {
  const instance: PethostSandbox = { client: api, sandboxId: record.sandboxId, record, user: config.user };
  return { instance, instanceId: record.sandboxId };
}

function labels(options?: CreateInstanceOptions): LabelInput[] | undefined {
  if (options?.labels !== undefined) return options.labels as LabelInput[];
  if (options?.metadata === undefined) return undefined;
  return Object.entries(options.metadata).map(([key, value]) => ({ key, value: String(value) }));
}

/** The native variables (secrets among them) with the call's envs over them, by name. */
function environment(native: SandboxSettingsInput, env: Record<string, string>): SandboxSettingsInput['environment'] {
  const replaced = (name?: string) => name !== undefined && Object.prototype.hasOwnProperty.call(env, name);
  const variables = (native.environment?.variables ?? []).filter(variable => !replaced(variable.name));
  return { variables: [...variables, ...Object.entries(env).map(([name, value]) => ({ name, value }))] };
}

/** The native lifecycle with the idle timeout and the lifetime over it; undefined when neither is set. */
function lifecycle(native: SandboxSettingsInput, idle?: number, lifetime?: number): SandboxSettingsInput['lifecycle'] {
  if (idle === undefined && lifetime === undefined) return undefined;
  return {
    ...native.lifecycle,
    ...(idle === undefined ? {} : { deleteAfterIdleSeconds: idle }),
    ...(lifetime === undefined ? {} : { deleteAfterSeconds: lifetime }),
  };
}

/** Settings for a create: the config's, then the call's; a group sent replaces the template's. */
function settings(config: PethostConfig, options?: CreateInstanceOptions): SandboxSettingsInput {
  const call = options?.settings as SandboxSettingsInput | undefined;
  const native = { ...config.settings, ...call };
  const size = (options?.size as Size | undefined) ?? call?.size ?? config.size ?? config.settings?.size;
  const idle = seconds(
    (options?.idleTimeout as number | undefined)
      ?? (call?.lifecycle?.deleteAfterIdleSeconds === undefined ? config.idleTimeout : undefined),
    'idleTimeout',
  );
  // The lifetime: `timeout` (ms) over the native deleteAfterSeconds, the create's over the config's.
  const fromConfig = call?.lifecycle?.deleteAfterSeconds === undefined;
  const lifetime = options?.timeout !== undefined
    ? lifetimeSeconds(options.timeout)
    : options?.deleteAfterSeconds !== undefined
      ? wholeSeconds(options.deleteAfterSeconds as number, 'deleteAfterSeconds')
      : !fromConfig
        ? undefined
        : config.timeout !== undefined && config.timeout !== 0
          ? seconds(config.timeout, 'timeout')
          : wholeSeconds(config.deleteAfterSeconds, 'deleteAfterSeconds');
  const timers = lifecycle(native, idle, lifetime);
  const env = (options?.envs ?? options?.env) as Record<string, string> | undefined;
  return {
    ...native,
    ...(size === undefined ? {} : { size }),
    ...(timers === undefined ? {} : { lifecycle: timers }),
    ...(env === undefined ? {} : { environment: environment(native, env) }),
  };
}

async function createRequest(config: PethostConfig, options?: CreateInstanceOptions): Promise<CreateSandboxRequest> {
  for (const key of UNSUPPORTED_OPTIONS) {
    if (options?.[key] !== undefined) throw new Error(`Pethost does not take ${key}: sandboxes come in four sizes, chosen with size (SMALL, DEFAULT, LARGE, XLARGE) or sizeClass.`);
  }
  if (options?.image !== undefined) throw new Error('Pethost starts sandboxes from templates, not images: pass templateId.');
  if (options?.templateId && options?.snapshotId) throw new Error('Pass templateId or snapshotId, not both.');
  const template = options?.snapshotId ?? options?.templateId ?? config.template;
  return { template, name: options?.name, labels: labels(options), settings: settings(config, options) };
}

function status(record: Sandbox): InstanceInfo['status'] {
  if (record.state === 'RUNNING') return 'running';
  if (record.state === 'STOPPED' && record.stateReason === 'CRASH') return 'error';
  return 'stopped';
}

/** A port's address and a token for it alone, sent as `Pethost-Token: <token>`. */
export async function getPethostPortLink(sandbox: PethostSandbox, options: { port: number; ttlSeconds?: number }): Promise<Link> {
  return sandbox.client.createLink({ sandboxId: sandbox.sandboxId, port: options.port, ttlSeconds: options.ttlSeconds });
}

/** Makes a port public (settings.ingress.publicPorts) and answers its address. */
async function publicUrl(sandbox: PethostSandbox, port: number): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const record = await sandbox.client.getSandbox({ sandboxId: sandbox.sandboxId });
    const open = record.settings?.ingress?.publicPorts ?? [];
    const known = open.find(p => p.port === port);
    if (known) return known.url;
    try {
      const updated = await sandbox.client.updateSandbox({
        sandboxId: sandbox.sandboxId,
        ifRevision: record.revision,
        settings: { ingress: { publicPorts: [...open.map(p => ({ port: p.port })), { port }] } },
      });
      const url = updated.settings?.ingress?.publicPorts.find(p => p.port === port)?.url;
      if (!url) throw new Error(`Pethost did not answer an address for port ${port}.`);
      return url;
    } catch (error) {
      // Another call changed the sandbox's settings in between: read them again.
      if (!isCode(error, 'ABORTED') || attempt >= 2) throw error;
    }
  }
}

async function getUrl(sandbox: PethostSandbox, options: { port: number; protocol?: string; public?: boolean }): Promise<string> {
  const { port, protocol = 'https' } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 through 65535.');
  if (protocol !== 'https' && protocol !== 'wss') throw new Error('Pethost port addresses are HTTPS (and WSS on the same address).');
  const url = options.public ? await publicUrl(sandbox, port) : (await getPethostPortLink(sandbox, { port })).url;
  return protocol === 'wss' ? url.replace(/^https:/, 'wss:') : url;
}

/** Resumes a sandbox; a stopped one whose disk is fetched from object storage is waited on. */
async function resume(sandbox: PethostSandbox): Promise<PethostSandbox> {
  const deadline = Date.now() + 600_000;
  let record = await sandbox.client.resumeSandbox({ sandboxId: sandbox.sandboxId });
  while (record.state !== 'RUNNING' && record.restore && Date.now() < deadline) {
    await sleep(1000);
    record = await sandbox.client.resumeSandbox({ sandboxId: sandbox.sandboxId });
  }
  if (record.state !== 'RUNNING') throw new Error(`Pethost sandbox ${sandbox.sandboxId} did not resume: ${record.stateMessage || record.state}`);
  return { ...sandbox, record };
}

/**
 * A sandbox record's deadline as epoch ms: `createTime` plus `deleteAfterSeconds`, which counts "since its
 * createTime" (pethost SDK dist/sandboxes/index.d.ts, `LIFETIME`). Null when it has none (absent or 0).
 */
function deadlineOf(record: Sandbox): number | null {
  const seconds = record.settings?.lifecycle?.deleteAfterSeconds;
  if (!seconds) return null;
  if (!record.createTime) throw new Error(`Pethost did not answer when sandbox ${record.sandboxId} was created, so its deadline is unknown.`);
  return record.createTime.getTime() + seconds * 1000;
}

async function getExpiresAt(sandbox: PethostSandbox): Promise<Date | null> {
  const deadline = deadlineOf(await sandbox.client.getSandbox({ sandboxId: sandbox.sandboxId }));
  return deadline === null ? null : new Date(deadline);
}

/**
 * Moves a sandbox's deadline (deadlineOf, read fresh) `ms` later: deleteAfterSeconds grows by `ms`, in whole
 * seconds rounded up. A sandbox without one has no deadline, so nothing changes. The whole lifecycle group is
 * sent back, since a group sent replaces the sandbox's.
 */
async function extendLifetime(sandbox: PethostSandbox, ms: number): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const record = await sandbox.client.getSandbox({ sandboxId: sandbox.sandboxId });
    const deadline = deadlineOf(record);
    if (deadline === null) return;
    const current = record.settings!.lifecycle!;
    const deleteAfterSeconds = lifetimeSeconds(deadline + ms - record.createTime!.getTime());
    try {
      await sandbox.client.updateSandbox({
        sandboxId: sandbox.sandboxId,
        ifRevision: record.revision,
        settings: { lifecycle: { ...current, deleteAfterSeconds } },
      });
      return;
    } catch (error) {
      // Another call changed the sandbox's settings in between: read them again.
      if (!isCode(error, 'ABORTED') || attempt >= 2) throw error;
    }
  }
}

export interface PethostProvider extends Provider<PethostSandbox, PethostTemplate, PethostSnapshot> {
  snapshot: ProviderSnapshotManager<PethostSnapshot>;
  template: ProviderTemplateManager<PethostTemplate, PethostCreateTemplateOptions>;
  readonly sizes: InstanceSizeManager;
}

const createPethostProvider = defineProvider<PethostSandbox, PethostConfig, PethostTemplate, PethostSnapshot>({
  name: 'pethost',
  regions: pethostRegions,
  sizes: pethostSizes,
  methods: {
    instances: {
      create: async (config, options) => {
        const request = await createRequest(config, options);
        const api = client(config);
        // The factory destroys a sandbox whose create answers after an abort.
        return wrap(config, api, await api.createSandbox(request));
      },
      getById: async (config, sandboxId) => {
        const api = client(config);
        try {
          const record = await api.getSandbox({ sandboxId });
          return record.state === 'DELETED' ? null : wrap(config, api, record);
        } catch (error) {
          if (isCode(error, 'NOT_FOUND', 'INVALID_ARGUMENT')) return null;
          throw error;
        }
      },
      list: async config => {
        const api = client(config);
        const found: ReturnType<typeof wrap>[] = [];
        let pageToken: string | undefined;
        do {
          const page = await api.listSandboxes({ pageSize: 500, pageToken });
          found.push(...page.sandboxes.map(record => wrap(config, api, record)));
          pageToken = page.nextPageToken || undefined;
        } while (pageToken);
        return found;
      },
      destroy: async (config, sandboxId) => {
        try {
          await client(config).deleteSandbox({ sandboxId });
        } catch (error) {
          if (!isCode(error, 'NOT_FOUND')) throw error;
        }
      },
      runCommand: run,
      streamCommand: stream,
      getInfo: async sandbox => {
        const record = await sandbox.client.getSandbox({ sandboxId: sandbox.sandboxId });
        return {
          id: record.sandboxId,
          provider: 'pethost',
          status: status(record),
          createdAt: record.createTime ?? new Date(0),
          // The lifetime (deleteAfterSeconds); 0 when the sandbox has none.
          timeout: (record.settings?.lifecycle?.deleteAfterSeconds ?? 0) * 1000,
          metadata: {
            name: record.name,
            state: record.state,
            stateReason: record.stateReason,
            stateMessage: record.stateMessage,
            template: record.template,
            size: record.settings?.size,
            lifecycle: record.settings?.lifecycle,
            labels: record.labels,
            nextState: record.nextState,
            nextStateTime: record.nextStateTime,
            sshCommand: record.sshCommand,
            panelUrl: record.panelUrl,
          },
        };
      },
      getUrl,
      pause: async sandbox => {
        await sandbox.client.pauseSandbox({ sandboxId: sandbox.sandboxId });
      },
      resume,
      pauseCapabilities: pethostPauseCapabilities,
      // Unbounded (see metadata.ts): `timeout` sets deleteAfterSeconds; without one a sandbox runs until deleted.
      lifetime: pethostLifetime,
      commandLimit: pethostCommandLimit,
      extendLifetime,
      getExpiresAt,
      filesystem: { readFile, writeFile, mkdir, readdir, exists, remove },
      getInstance: sandbox => sandbox,
    },
    snapshot: snapshotMethods,
    template: templateMethods,
  },
});

export function pethost(config: PethostConfig = {}): PethostProvider {
  const provider = createPethostProvider(config);
  return { ...provider, snapshot: provider.snapshot!, template: provider.template! } as PethostProvider;
}

export type { PethostConfig, PethostSandbox, PethostUser } from './client';
export type { PethostRunCommandOptions } from './commands';
export type { PethostCreateTemplateOptions, PethostSnapshot, PethostTemplate } from './templates';
export type { Size as PethostSize, SandboxSettingsInput as PethostSettings } from 'pethost/sandboxes';
