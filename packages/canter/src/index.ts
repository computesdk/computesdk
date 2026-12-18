import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { defineProvider, type CreateInstanceOptions, type InstanceInfo } from '@computesdk/provider';
import { CanterClient, CanterError, isRemoved, sandboxPath, type CanterSandbox, type SandboxRecord } from './client';
import { runCommand } from './commands';
import { canterSizes, configuredSize, type CanterConfig } from './metadata';

export { CanterError };
export type { CanterSandbox, CanterConfig };
export type { CanterSize } from './metadata';

function wrap(client: CanterClient, record: SandboxRecord) {
  return { instanceId: record.id, instance: { id: record.id, client } };
}

async function destroy(client: CanterClient, id: string): Promise<void> {
  try {
    // Canter persists the request before replying. Its dispatcher owns
    // teardown and retries, including after the caller's process exits.
    const receipt = await client.request<{ deleting: boolean }>('DELETE', sandboxPath(id));
    if (receipt?.deleting !== true) throw new Error(`Canter did not acknowledge deletion of ${id}.`);
  } catch (error) {
    if (error instanceof CanterError && error.status === 404) return;
    throw error;
  }
}

async function create(config: CanterConfig, options: CreateInstanceOptions = {}) {
  const { signal, name, envs, metadata } = options;
  signal?.throwIfAborted();
  const size = configuredSize(config);
  const timeout = config.readyTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('Invalid Canter readyTimeoutMs.');
  }
  const supported = new Set(['signal', 'name', 'envs', 'metadata', 'ephemeral']);
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && !supported.has(key)) {
      throw new Error(`Canter does not support create option ${key}.`);
    }
  }
  if (metadata && Object.values(metadata).some(value => typeof value !== 'string')) {
    throw new Error('Canter labels must be strings.');
  }
  const client = new CanterClient(config);
  const deadline = AbortSignal.timeout(timeout);
  const wait = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const key = randomUUID();
  const input = {
    name: name ?? `computesdk-${key.slice(0, 8)}`, size, idempotencyKey: key,
    enableIfNeeded: size === 'free-1x1', labels: metadata,
    environment: envs ? { env: envs } : undefined,
  };
  // A caller aborting during admission still needs us to collect the ID and
  // clean up. Replay a lost response once with the SAME Canter idempotency key.
  const admit = () => client.request<SandboxRecord>('POST', '', input);
  const initial = client.check(await admit().catch(error => {
    if (error instanceof CanterError && error.status < 500) throw error;
    return admit();
  }));
  const id = initial.id;
  try {
    let record: SandboxRecord | null = initial;
    for (;;) {
      wait.throwIfAborted();
      if (!record || isRemoved(record)) throw new Error(`Canter sandbox ${id} was removed during startup.`);
      if (record.phase === 'ready') return wrap(client, record);
      if (!['queued', 'provisioning', 'waking'].includes(record.phase)) {
        throw new Error(record.failure || `Canter sandbox ${id} entered ${record.phase} during startup.`);
      }
      await delay(1000, undefined, { signal: wait });
      record = await client.get(id, wait);
    }
  } catch (error) {
    const reason = deadline.aborted ? new Error(`Canter sandbox ${id} was not ready within ${timeout} ms.`) : error;
    try {
      await destroy(client, id);
    } catch (cleanup) {
      throw new AggregateError([reason, cleanup], `Canter startup failed and the deletion request for ${id} was not acknowledged.`);
    }
    throw reason;
  }
}

async function getInfo({ id, client }: CanterSandbox): Promise<InstanceInfo> {
  const record = await client.get(id);
  if (!record) throw new Error(`Canter sandbox ${id} no longer exists.`);
  const { name, phase, size, tier, vcpus, memoryMiB, diskGiB, createdAt } = record;
  return {
    id, provider: 'canter', createdAt: new Date(createdAt),
    status: phase === 'ready' ? 'running' : phase === 'failed' ? 'error' : 'stopped',
    timeout: 0, // Canter uses idle sleep, not a fixed lifetime.
    metadata: { ...record.labels, name, phase, size, tier, vcpus, memoryMiB, diskGiB },
  };
}

const build = defineProvider<CanterSandbox, CanterConfig>({
  name: 'canter',
  sizes: canterSizes,
  methods: {
    instances: {
      create,
      async getById(config, id) {
        const client = new CanterClient(config);
        const record = await client.get(id);
        return record && wrap(client, record);
      },
      async list(config) {
        const client = new CanterClient(config);
        const { sandboxes } = await client.request<{ sandboxes: SandboxRecord[] | null }>('GET', '');
        return (sandboxes ?? []).filter(item => !isRemoved(item)).map(item => wrap(client, client.check(item)));
      },
      destroy: (config, id) => destroy(new CanterClient(config), id),
      runCommand,
      streamCommand: runCommand,
      getInfo,
      getInstance: instance => instance,
      async getUrl() {
        throw new Error('Canter does not support public port URLs.');
      },
    },
  },
});

export function canter(config: CanterConfig = {}) {
  // The framework retains its config on the instance manager. Keep the key
  // out of enumerable fields, and bind all operations to the same workspace.
  const { apiKey = process.env.CANTER_API_KEY, workspaceId = process.env.CANTER_WORKSPACE_ID, ...rest } = config;
  const bound = { ...rest, workspaceId: workspaceId ?? '' };
  Object.defineProperty(bound, 'apiKey', { value: apiKey ?? '', enumerable: false });
  return build(bound);
}
