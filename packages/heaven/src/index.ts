/**
 * Heaven provider: persistent Linux VMs ("Computers") with root access,
 * created through Heaven's /v1 HTTPS API (https://heaven.dev/docs/http-api).
 */
import { randomBytes } from 'node:crypto';
import { defineProvider } from '@computesdk/provider';
import { projectProvider, type HeavenProjectProvider } from './project';
import { usesSandboxes, heavenLifetime, heavenRegions, heavenSizes, heavenPauseCapabilities, heavenCommandLimit } from './metadata';
import type { InstanceSizeManager, Provider, ProviderSnapshotManager, ProviderTemplateManager, RegionManager } from '@computesdk/provider';
import type { CreateInstanceOptions, InstanceInfo } from 'computesdk';
import { apiKeyOf, call, change, domainOf, finished, HeavenError, organizationOf, poolOf } from './client';
import { createComputer } from './create';
import { gateOf } from './gate';
import type { HeavenComputer, HeavenConfig, Operation } from './client';
import { run, stream } from './commands';
import { exists, mkdir, readdir, readFile, remove, writeFile } from './files';
import { createSnapshot, deleteSnapshot, listSnapshots, snapshotRef } from './snapshots';
import type { HeavenSnapshot, HeavenSnapshotOptions } from './snapshots';
import { createTemplate, deleteTemplate, listTemplates, ownTemplate, TEMPLATE_TAG } from './templates';
import type { HeavenTemplate, HeavenTemplateOptions } from './templates';
import { listComputers, NAME_PREFIX, running } from './watch';
import type { ListedComputer } from './watch';

/** How long a pause or a resume is waited for. */
const POWER_TIMEOUT_MS = 120_000;

/** Create options of other providers that Heaven would otherwise ignore without a word. */
const UNSUPPORTED_OPTIONS = ['cpus', 'vcpus', 'cpuLimit', 'memory', 'memMiB', 'memoryMb', 'resources', 'launch_parameters',
  'deploymentPlan', 'vmTier', 'size', 'gpu', 'region', 'volumes'];

interface CreateAnswer {
  name: string;
  operation: Operation;
}

/** One Computer's read (`GET /v1/computer/?computer=NAME`). */
interface ComputerRead {
  computer: {
    computer: { id: string; name: string; image?: string; lifecycle?: string; tags?: string[]; created_at?: string };
    state: string;
    state_message?: string;
    pool_name?: string;
    url?: string;
    ssh_dest?: string;
  };
}

interface Removal {
  results: { computer: { name: string }; error?: { kind: string; message: string } }[] | null;
}

function wrap(config: HeavenConfig, name: string) {
  return { instance: { name, config } satisfies HeavenComputer, instanceId: name };
}

function createBody(config: HeavenConfig, options: CreateInstanceOptions = {}): Record<string, unknown> {
  for (const key of UNSUPPORTED_OPTIONS) {
    if (options[key] !== undefined) {
      throw new Error(`Heaven does not take ${key}: a Computer's size is cpu (vCPUs), memoryMiB and diskGiB, or sizeClass.`);
    }
  }
  if (options.envs !== undefined || options.env !== undefined) {
    throw new Error('Heaven keeps no environment for a Computer: pass env to runCommand, or write it to a file the commands read.');
  }
  if (options.image !== undefined && options.templateId !== undefined) throw new Error('Pass image or templateId, not both.');
  if (options.snapshotId !== undefined && options.templateId !== undefined) throw new Error('Pass snapshotId or templateId, not both.');
  // A template made with template.create is a snapshot to copy; one of Heaven's own is an image.
  const own = options.templateId !== undefined && ownTemplate(options.templateId);
  const copied = options.snapshotId ?? (own ? options.templateId : undefined);
  if (copied !== undefined) {
    const from = own ? 'a template of your own' : 'a snapshot';
    for (const key of ['image', 'setupScript', 'tags']) {
      if (options[key] !== undefined) {
        throw new Error(`A Computer created from ${from} takes its image, setup and tags: ${key} cannot be passed with it.`);
      }
    }
  }
  const size = (name: 'cpu' | 'memoryMiB' | 'diskGiB', unit: string): string | undefined => {
    const value = options[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of 1 or more.`);
    return `${value}${unit}`;
  };
  return {
    name: options.name ?? `${NAME_PREFIX}${randomBytes(5).toString('hex')}`,
    pool: options.pool ?? poolOf(config),
    organization: organizationOf(config),
    image: options.image,
    template: own ? undefined : options.templateId,
    // A new Computer with a disk of its own that starts as the snapshot's. One snapshot makes any number.
    copy: copied === undefined ? undefined : snapshotRef(copied),
    // A copy takes its source's tags unless told not to: a Computer from a template is not itself a template.
    copy_tags: own ? false : undefined,
    cpu: size('cpu', ''),
    memory: size('memoryMiB', 'MiB'),
    disk: size('diskGiB', 'GiB'),
    tags: options.tags,
    setup_script: options.setupScript,
  };
}

function status(state: string): InstanceInfo['status'] {
  if (state === 'running' || state === 'degraded') return 'running';
  if (state === 'failed' || state === 'image_failed' || state === 'unknown') return 'error';
  return 'stopped';
}

async function read(computer: HeavenComputer): Promise<ComputerRead['computer'] | null> {
  try {
    const answer = await call<ComputerRead>(computer.config, 'GET', '/v1/computer/', { query: { computer: computer.name } });
    return answer.computer.computer.lifecycle === 'deleting' ? null : answer.computer;
  } catch (error) {
    if (error instanceof HeavenError && error.kind === 'not_found') return null;
    throw error;
  }
}

async function power(computer: HeavenComputer, action: 'pause' | 'resume'): Promise<void> {
  const answer = await change<{ operation: Operation }>(computer.config, '/v1/computer/modify', { computer: computer.name, action });
  await finished(computer.config, answer.operation, POWER_TIMEOUT_MS);
}

/**
 * A Computer's HTTPS address for a port. Ports 3000 to 9999 are served at
 * `https://NAME.heaven.dev:PORT` to people with access to the Computer
 * (signed in, or with a site token). `public: true` points the Computer's
 * one public website, `https://NAME.heaven.dev`, at the port instead.
 */
async function getUrl(computer: HeavenComputer, options: { port: number; protocol?: string; public?: boolean }): Promise<string> {
  const { port, protocol = 'https' } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 through 65535.');
  if (protocol !== 'https' && protocol !== 'wss') throw new Error('Heaven serves a Computer\'s ports over HTTPS (and WSS on the same address).');
  const host = `${computer.name}.${domainOf(computer.config)}`;
  if (options.public) {
    await call(computer.config, 'POST', '/v1/computer/modify', {
      body: { computer: computer.name, action: 'website', port: String(port), public: true },
    });
    return `${protocol}://${host}`;
  }
  if (port < 3000 || port > 9999) {
    throw new Error(`Heaven serves ports 3000 to 9999 at https://${host}:PORT. For port ${port}, pass public: true to make it the Computer's public website.`);
  }
  return `${protocol}://${host}:${port}`;
}

/** The Heaven provider, with Heaven's own options for snapshots (`expires`, `note`) and templates (`instanceId`, `image`). */
export interface HeavenProvider extends Provider<HeavenComputer, HeavenTemplate, HeavenSnapshot> {
  snapshot: ProviderSnapshotManager<HeavenSnapshot> & {
    create(instanceId: string, options?: HeavenSnapshotOptions): Promise<HeavenSnapshot>;
  };
  template: ProviderTemplateManager<HeavenTemplate, HeavenTemplateOptions>;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
}

const createHeavenProvider = defineProvider<HeavenComputer, HeavenConfig, HeavenTemplate, HeavenSnapshot>({
  name: 'heaven',
  regions: heavenRegions,
  sizes: heavenSizes,
  methods: {
    instances: {
      // A Computer runs until it is deleted; `options.timeout` has no Heaven field (see heavenLifetime).
      create: async (config, options) => {
        const body = createBody(config, options);
        const timeoutMs = config.createTimeoutMs ?? 300_000;
        const deadline = Date.now() + timeoutMs;
        const gate = gateOf(`${domainOf(config)}\n${apiKeyOf(config)}\n${organizationOf(config) ?? ''}\n${body.pool ?? ''}`);
        await gate.turn();
        let created: CreateAnswer;
        for (;;) {
          try {
            created = await createComputer(config, body, options?.name === undefined);
            break;
          } catch (error) {
            // The pool is creating as many Computers as it creates at once: wait for room, then ask again.
            if (!(error instanceof HeavenError) || error.kind !== 'busy' || Date.now() >= deadline) throw error;
            await gate.refused();
          }
        }
        gate.accepted();
        try {
          await running(config, created.name, timeoutMs, created.operation.id);
        } catch (error) {
          // A Computer that never ran is not left behind for the caller to find.
          await change(config, '/v1/computer/delete', { computers: [created.name] }).catch(() => {});
          throw error;
        } finally {
          gate.finished();
        }
        return wrap(config, created.name);
      },
      getById: async (config, instanceId) => {
        return (await read({ name: instanceId, config })) ? wrap(config, instanceId) : null;
      },
      list: async config => {
        const listed = await listComputers(config, { pool: poolOf(config) });
        // A template's stopped Computer is listed by template.list, not here.
        return listed
          .filter((computer: ListedComputer) => !computer.tags?.includes(TEMPLATE_TAG))
          .map((computer: ListedComputer) => wrap(config, computer.name));
      },
      destroy: async (config, instanceId) => {
        try {
          const removal = await change<Removal>(config, '/v1/computer/delete', { computers: [instanceId] });
          const refused = removal.results?.find(result => result.error && result.error.kind !== 'not_found')?.error;
          if (refused) throw new HeavenError(refused.kind, refused.message, 200);
        } catch (error) {
          if (!(error instanceof HeavenError) || error.kind !== 'not_found') throw error;
        }
      },
      runCommand: run,
      streamCommand: stream,
      getInfo: async computer => {
        const found = await read(computer);
        if (!found) throw new Error(`Heaven Computer ${computer.name} does not exist.`);
        return {
          id: computer.name,
          provider: 'heaven',
          status: status(found.state),
          createdAt: found.computer.created_at ? new Date(found.computer.created_at) : new Date(0),
          // A Computer runs until it is deleted.
          timeout: 0,
          metadata: {
            computerId: found.computer.id,
            state: found.state,
            stateMessage: found.state_message,
            pool: found.pool_name,
            image: found.computer.image,
            tags: found.computer.tags,
            url: found.url,
            sshDest: found.ssh_dest,
          },
        };
      },
      getUrl,
      pause: computer => power(computer, 'pause'),
      resume: computer => power(computer, 'resume'),
      // A paused Computer keeps its memory and processes.
      pauseCapabilities: heavenPauseCapabilities,
      lifetime: heavenLifetime,
      // Streamed exec: one hour per command (metadata.ts).
      commandLimit: heavenCommandLimit,
      filesystem: { readFile, writeFile, mkdir, readdir, exists, remove },
      getInstance: computer => computer,
    },
    snapshot: {
      // The whole disk, taken while the Computer keeps running. A snapshot is kept with its Computer,
      // and any number of Computers can be created from it. `scope: 'full'` on create saves memory too.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true },
      create: createSnapshot,
      list: listSnapshots,
      delete: deleteSnapshot,
    },
    template: {
      create: createTemplate,
      list: listTemplates,
      delete: deleteTemplate,
    },
  },
});

export type { HeavenProjectProvider } from './project';

export function heaven(config: HeavenConfig & { api: 'sandboxes' }): HeavenProjectProvider;
export function heaven(config: HeavenConfig & ({ api: 'computers' } | { pool: string })): HeavenProvider;
export function heaven(config?: HeavenConfig): HeavenProvider | HeavenProjectProvider;
export function heaven(config: HeavenConfig = {}): HeavenProvider | HeavenProjectProvider {
  if (usesSandboxes(config)) return projectProvider(config);
  return createHeavenProvider(config) as HeavenProvider;
}

export { HeavenError } from './client';
export type { HeavenComputer } from './client';
export { heavenMetadata, type HeavenConfig } from './metadata';
export type { HeavenSnapshot, HeavenSnapshotOptions } from './snapshots';
export type { HeavenTemplate, HeavenTemplateOptions } from './templates';
