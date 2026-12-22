import { defineProvider, ShellFileSystem } from '@computesdk/provider';
import type { Heaven, Sandbox } from '@heavendotdev/sdk';
import type { CreateInstanceOptions, RunCommandOptions } from 'computesdk';
import { commandText } from './commands';
import { heavenPauseCapabilities, projectRegions, projectSizes, type HeavenConfig } from './metadata';

function createOptions(options: CreateInstanceOptions = {}) {
  const { name, timeout, size, templateId, snapshotId } = options;
  for (const field of ['image', 'setupScript', 'tags', 'pool', 'env', 'envs', 'cpu', 'cpus', 'vcpus', 'memory', 'memoryMiB',
    'diskGiB', 'region', 'volumes', 'gpu', 'resources', 'cpuLimit', 'memMiB', 'memoryMb', 'deploymentPlan', 'vmTier', 'launch_parameters']) {
    if (options[field] !== undefined) throw new Error(`Heaven sandboxes do not take ${field}.`);
  }
  if (size !== undefined && size !== 'small' && size !== 'medium' && size !== 'large') {
    throw new Error('Use small, medium or large for a Heaven sandbox.');
  }
  if (snapshotId !== undefined && (size !== undefined || templateId !== undefined)) {
    throw new Error('A Heaven snapshot already specifies its size and template.');
  }
  return { name, size, seconds: timeout === undefined ? undefined : Math.ceil(timeout / 1000), template: templateId, snapshot: snapshotId };
}

const wrap = (instance: Sandbox) => ({ instance, instanceId: instance.id });
const missing = (err: unknown) => err instanceof Error && 'status' in err && err.status === 404;

// Cancellation only wins while queued. If dispatch won, destroy the ID on
// the receipt, never a caller-supplied name that could have been reused.
async function release(box: Sandbox) {
  if (box.status.phase === 'queued') {
    try {
      await box.cancel();
      return;
    } catch (err) {
      if (!(err instanceof Error && 'status' in err && err.status === 409)) throw err;
    }
  }
  if (box.status.phase !== 'closed' || box.status.persistence) await box.delete();
}

async function run(box: Sandbox, command: string, options: RunCommandOptions = {}) {
  const start = Date.now();
  const timeoutMs = options.timeout && options.timeout > 0 ? Math.ceil(options.timeout) + 5000 : 3_600_000;
  // Heaven returns one combined stream. Send it to a single callback.
  const onOutput = options.onStdout ?? options.onStderr;
  const job = await box.exec(commandText(command, options), { timeoutMs, wait: !onOutput });
  if (onOutput) {
    const decoder = new TextDecoder();
    for await (const bytes of job.stream(0, { signal: AbortSignal.timeout(timeoutMs) })) {
      const text = decoder.decode(bytes, { stream: true });
      if (text) onOutput(text);
    }
    const tail = decoder.decode();
    if (tail) onOutput(tail);
  }
  const done = job.pending ? await job.wait({ timeoutMs }) : job;
  if (done.exitCode === undefined) throw new Error('Heaven returned no command exit code.');
  return { stdout: done.text, stderr: '', exitCode: done.exitCode, durationMs: Date.now() - start };
}

const files = (box: Sandbox) => new ShellFileSystem((command, options) => run(box, command, options));

export function projectProvider(config: HeavenConfig) {
  if (config.pool || config.organization) throw new Error('A Heaven project key already selects its project. Omit pool and organization.');
  const timeoutMs = config.createTimeoutMs ?? 300_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('createTimeoutMs must be a positive integer.');
  // The SDK is ESM-only. A lazy import also keeps Computers independent
  // of the project login and of the project's API client.
  let client: Promise<Heaven> | undefined;
  const api = () => client ??= import('@heavendotdev/sdk').then(({ Heaven }) => new Heaven({
    apiKey: config.apiKey, baseUrl: config.domain ? `https://${config.domain}` : undefined, userAgent: 'computesdk-heaven',
  }));
  return defineProvider<Sandbox, HeavenConfig>({
    name: 'heaven',
    sizes: projectSizes,
    regions: projectRegions,
    methods: {
      instances: {
        create: async (_, options) => {
          const request = createOptions(options);
          const { sandboxes } = await api();
          options?.signal?.throwIfAborted();
          // Keep the acceptance receipt even if the caller aborts in flight.
          const box = await sandboxes.create({ ...request, wait: false });
          try {
            const ready = await box.wait({ timeoutMs, signal: options?.signal });
            return wrap(ready);
          } catch (error) {
            try {
              await release(box);
            } catch (cleanup) {
              if (!missing(cleanup)) throw Object.assign(new Error(`Check cleanup of Heaven sandbox ${box.id}, ticket ${box.ticket}.`), { cause: error, cleanup });
            }
            throw error;
          }
        },
        getById: async (_, id) => {
          try {
            const box = await (await api()).sandboxes.connect(id);
            return box.status.phase === 'closed' && !box.status.persistence ? null : wrap(box);
          } catch (err) {
            if (missing(err)) return null;
            throw err;
          }
        },
        list: async () => (await (await api()).sandboxes.list()).map(wrap),
        destroy: async (_, id) => {
          try {
            await release(await (await api()).sandboxes.connect(id));
          } catch (err) {
            if (!missing(err)) throw err;
          }
        },
        runCommand: run,
        streamCommand: run,
        getInstance: box => box,
        getInfo: async box => {
          const current = await (await api()).sandboxes.connect(box.id);
          const { phase, name, outcome, enqueued } = current.status;
          return {
            id: box.id, provider: 'heaven', status: phase === 'running' ? 'running' : 'stopped',
            createdAt: current.createdAt ? new Date(current.createdAt) : new Date((enqueued ?? 0) / 1e6),
            timeout: 0, metadata: { name, phase, outcome, ticket: current.ticket },
          };
        },
        getUrl: async (box, options) => {
          if (options.protocol && options.protocol !== 'https') throw new Error('Heaven previews use HTTPS.');
          const preview = await box.preview(options.port, { visibility: options.public ? 'public' : 'private' });
          if (!preview.url) throw new Error('Heaven did not return a preview URL.');
          return preview.url;
        },
        pause: async box => { await box.suspend({ timeoutMs }); },
        resume: box => box.resume({ timeoutMs }),
        pauseCapabilities: heavenPauseCapabilities,
        lifetime: { unknown: true },
        commandLimit: { unknown: true },
        filesystem: {
          readFile: async (box, path) => new TextDecoder().decode(await box.readFile(path)),
          writeFile: async (box, path, content) => { await box.writeFile(path, new TextEncoder().encode(content)); },
          mkdir: (box, path) => files(box).mkdir(path),
          readdir: (box, path) => files(box).readdir(path),
          exists: (box, path) => files(box).exists(path),
          remove: (box, path) => files(box).remove(path),
        },
      },
    },
  })(config);
}

export type HeavenProjectProvider = ReturnType<typeof projectProvider>;
