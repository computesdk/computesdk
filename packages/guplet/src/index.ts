import {
  defineProvider, extendFromNowMs, InstanceSizeError, lifetimeForPlan, lifetimeSeconds,
  type CommandResult, type ProcessRuntimeOptions, type RunCommandOptions,
} from '@computesdk/provider';
import { Client, ExecTimeout, Gone, NotFound, type Gup } from 'guplet-sdk';

// https://console.guplet.com/docs — Gup lifetime. The idle lease only pauses the VM.
const day = 86_400_000;
const gupletLifetime = {
  defaultMs: day,
  maxMs: day,
  maxMsByPlan: { dev: day, developer: day, pro: 30 * day, growth: 60 * day, scale: 90 * day },
};

export interface GupletConfig {
  apiKey?: string;
  timeout?: number;
  lifetimePlan?: keyof typeof gupletLifetime.maxMsByPlan;
  /** Outbound domains. Omit to keep the default deny policy. */
  egressAllow?: string[];
}

function client(config: GupletConfig) {
  return new Client({ apiKey: config.apiKey ?? process.env.GUPLET_API_KEY });
}

function opened(instance: Gup) {
  return { instance, instanceId: instance.id };
}

function createdAt(gup: Gup) {
  if (!gup.createdAt) throw new Error('guplet returned no creation time for ' + gup.id);
  return gup.createdAt;
}

async function run(gup: Gup, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const start = performance.now();
  if (options.background) {
    const proc = await gup.run(command, { background: true, cwd: options.cwd, env: options.env });
    return { stdout: proc.id, stderr: '', exitCode: 0, durationMs: performance.now() - start };
  }
  const stream = await gup.runStream(command, {
    cwd: options.cwd, env: options.env,
    timeout: options.timeout === undefined ? undefined : options.timeout / 1000,
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    for await (const [channel, chunk] of stream) {
      if (channel === 'stdout') {
        stdout.push(chunk);
        options.onStdout?.(chunk);
      } else {
        stderr.push(chunk);
        options.onStderr?.(chunk);
      }
    }
  } catch (error) {
    // Preserve partial output when the guest terminates a timed-out process.
    if (!(error instanceof ExecTimeout)) throw error;
    return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode: 124, durationMs: performance.now() - start };
  } finally {
    await stream.close();
  }
  if (stream.exitCode == null) throw new Error('guplet command ended without an exit code');
  return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode: stream.exitCode, durationMs: performance.now() - start };
}

export const guplet = (config: GupletConfig & ProcessRuntimeOptions = {}) => defineProvider<Gup, GupletConfig>({
  name: 'guplet',
  sizes: (_, profile, options) => {
    if (options?.size !== undefined) throw new InstanceSizeError('conflict', 'Choose size or sizeClass');
    // Native s is 2 vCPU / 2 GiB, not ComputeSDK sm (1 vCPU) or md (4 GiB).
    const sizes: Record<string, string> = { xs: 'xs', md: 'm', lg: 'l' };
    const size = sizes[profile.sizeClass];
    if (!size) return { status: 'unsupported', reason: 'guplet maps xs, md and lg to catalogue sizes' };
    return { status: 'supported', nativeOptions: { size }, resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB } };
  },
  methods: {
    instances: {
      lifetime: lifetimeForPlan('guplet', { ...gupletLifetime, defaultMs: config.timeout ?? gupletLifetime.defaultMs }, config.lifetimePlan),
      // https://console.guplet.com/docs#run-commands — streamed execution.
      commandLimit: { defaultMs: 300_000, maxMs: 3_600_000 },
      create: async (cfg, options = {}) => {
        options.signal?.throwIfAborted();
        if (options.snapshotId && !options.templateId) {
          throw new Error('Restoring a guplet snapshot requires its source image as templateId');
        }
        const gup = await client(cfg).create({
          os: options.templateId ?? 'toolbox',
          size: options.size ?? (options.snapshotId ? undefined : 's'),
          restoreFrom: options.snapshotId,
          lifetime: lifetimeSeconds(options.timeout ?? cfg.timeout ?? gupletLifetime.defaultMs),
          env: options.envs,
          metadata: options.metadata && Object.fromEntries(Object.entries(options.metadata).map(([k, v]) => [k, String(v)])),
          egressAllow: cfg.egressAllow,
          idempotencyKey: options.idempotencyKey,
          wait: true,
        });
        // The SDK can return a failed VM from a blocking create. ComputeSDK
        // cleans up aborted creates, but cannot see IDs from rejected ones.
        if (gup.phase !== 'Running') {
          await gup.kill();
          throw new Error('guplet failed to start: ' + gup.message);
        }
        return opened(gup);
      },
      getById: async (cfg, id) => {
        try { return opened(await client(cfg).get(id)); }
        catch (error) {
          if (error instanceof NotFound || error instanceof Gone) return null;
          throw error;
        }
      },
      list: async cfg => (await client(cfg).list()).map(opened),
      destroy: async (cfg, id) => {
        try { await client(cfg).delete(id); }
        catch (error) {
          if (!(error instanceof NotFound || error instanceof Gone)) throw error;
        }
      },
      runCommand: run,
      streamCommand: run,
      getInfo: async gup => {
        await gup.refresh();
        const start = createdAt(gup);
        return {
          id: gup.id, provider: 'guplet', createdAt: start,
          status: gup.phase === 'Running' ? 'running' : gup.phase === 'Failed' ? 'error' : 'stopped',
          timeout: gup.destroyAt ? gup.destroyAt.getTime() - start.getTime() : 0,
          metadata: { ...gup.metadata, phase: gup.phase, size: gup.size, image: gup.os },
        };
      },
      getUrl: async (gup, { port, protocol, public: isPublic }) => {
        if (isPublic) throw new Error('guplet ports require authentication');
        if (protocol && !['https', 'wss'].includes(protocol)) throw new Error('guplet ports use HTTPS or WSS');
        // Never expose a create-time bearer token in a URL.
        const url = gup.portUrl(port, false);
        return protocol === 'wss' ? url.replace(/^https:/, 'wss:') : url;
      },
      filesystem: {
        readFile: (gup, path) => gup.files.readText(path),
        writeFile: async (gup, path, data) => { await gup.files.write(path, data); },
        mkdir: (gup, path) => gup.files.mkdir(path, { parents: true }),
        readdir: async (gup, path) => (await gup.files.list(path)).map(entry => ({
          name: entry.name, type: entry.isDir ? 'directory' as const : 'file' as const,
          size: entry.size, modified: entry.mtime ?? undefined,
        })),
        exists: async (gup, path) => {
          try { await gup.files.stat(path); return true; }
          catch (error) {
            if (error instanceof NotFound) return false;
            throw error;
          }
        },
        remove: (gup, path) => gup.files.remove(path, { recursive: true }),
      },
      pauseCapabilities: { memory: true },
      pause: async gup => { await gup.pause({ wait: true }); },
      resume: gup => gup.resume({ wait: true }),
      getExpiresAt: async gup => (await gup.refresh()).destroyAt,
      extendLifetime: async (gup, ms) => {
        await gup.refresh();
        if (!gup.destroyAt) return;
        // setLifetime replaces the deadline with a duration measured from now.
        await gup.setLifetime(lifetimeSeconds(extendFromNowMs(gup.destroyAt.getTime(), ms)));
      },
      getInstance: gup => gup,
    },
  },
})(config);
