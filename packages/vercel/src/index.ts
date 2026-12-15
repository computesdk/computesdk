/**
 * Vercel Provider - Factory-based Implementation
 */

import { Sandbox as VercelSandbox, Snapshot as VercelSnapshot, Drive as VercelDrive } from '@vercel/sandbox';
import type { SandboxArchitecture } from '@vercel/sandbox';
import { defineProvider, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, InstanceSizeError } from '@computesdk/provider';
import type { InstanceSizeResolver } from '@computesdk/provider';
import { Writable } from 'node:stream';

export type { VercelSandbox, VercelSnapshot, SandboxArchitecture };

import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions } from '@computesdk/provider';

export interface VercelConfig {
  token?: string;
  teamId?: string;
  projectId?: string;
  timeout?: number;
  ports?: number[];
  daemonSsePort?: number | false;
  architecture?: SandboxArchitecture;
}

const DEFAULT_DAEMON_SSE_PORT = 38989;

/** Session timeout when the caller sets none (the adapter sends this). */
const DEFAULT_TIMEOUT_MS = 300_000;
/**
 * Longest a session may run, extensions included. The @vercel/sandbox README
 * states "a maximum duration of 24 hours for Pro/Enterprise and 45 minutes
 * for Hobby"; this is the highest plan cap, the API enforces the lower one.
 */
const MAX_LIFETIME_MS = 24 * 3_600_000;

function mergeExposedPorts(primary?: number[], fallback?: number[], daemonSsePort?: number | false): number[] {
  const daemonPort = daemonSsePort === false ? undefined : (daemonSsePort ?? DEFAULT_DAEMON_SSE_PORT);
  const merged = [...(primary ?? fallback ?? [])];
  if (typeof daemonPort === 'number') merged.push(daemonPort);
  return Array.from(new Set(merged.filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)));
}

interface ResolvedCredentials {
  useOidc: boolean;
  token: string;
  teamId: string;
  projectId: string;
}

function resolveCredentials(config: VercelConfig): ResolvedCredentials {
  const token = config.token || (typeof process !== 'undefined' && process.env?.VERCEL_TOKEN) || '';
  const teamId = config.teamId || (typeof process !== 'undefined' && process.env?.VERCEL_TEAM_ID) || '';
  const projectId = config.projectId || (typeof process !== 'undefined' && process.env?.VERCEL_PROJECT_ID) || '';
  const hasConfigCredentials = !!(config.token || config.teamId || config.projectId);
  const oidcToken = typeof process !== 'undefined' && process.env?.VERCEL_OIDC_TOKEN;
  const useOidc = !hasConfigCredentials && !!oidcToken;
  return { useOidc, token, teamId, projectId };
}

function validateCredentials(creds: ResolvedCredentials): void {
  if (creds.useOidc) return;
  if (!creds.token) {
    throw new Error(
      `Missing Vercel authentication. Either:\n` +
      `1. Use OIDC token: Run 'vercel env pull' to get VERCEL_OIDC_TOKEN, or\n` +
      `2. Use traditional method: Provide 'token' in config or set VERCEL_TOKEN environment variable.`
    );
  }
  if (!creds.teamId) throw new Error(`Missing Vercel team ID. Provide 'teamId' in config or set VERCEL_TEAM_ID.`);
  if (!creds.projectId) throw new Error(`Missing Vercel project ID. Provide 'projectId' in config or set VERCEL_PROJECT_ID.`);
}

function getUtf8Sink(onChunk?: (data: string) => void) {
  const chunks: string[] = [];
  const sink = new Writable({
    decodeStrings: false,
    write(chunk, _enc, cb) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      chunks.push(text);
      if (text && onChunk) onChunk(text);
      cb();
    },
  });
  return { sink, value: () => chunks.join("") };
}

function credentialParams(creds: ResolvedCredentials) {
  return creds.useOidc ? {} : { token: creds.token, teamId: creds.teamId, projectId: creds.projectId };
}

// The credentials each handle was fetched with, so `resume` can fetch the
// fresh session handle the same way.
const handleCredentials = new WeakMap<VercelSandbox, ResolvedCredentials>();

function track(sandbox: VercelSandbox, creds: ResolvedCredentials): VercelSandbox {
  handleCredentials.set(sandbox, creds);
  return sandbox;
}

// `setsid` gives the command its own process group, so the watchdog can kill
// the whole tree, not just the outer shell.
const DEADLINE_WRAPPER = 'if command -v setsid >/dev/null 2>&1; then setsid sh -c "$1" & else sh -c "$1" & fi; pid=$!; (sleep "$0"; kill -KILL -"$pid" || kill -KILL "$pid") >/dev/null 2>&1 & w=$!; wait "$pid"; rc=$?; kill "$w" 2>/dev/null; exit $rc';

// Runs through the SDK's native env/cwd fields; stdout/stderr arrive on the
// sinks while the command runs, so the same path serves streamCommand.
async function execCommand(sandbox: VercelSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const startTime = Date.now();
  try {
    const env = options?.env && Object.keys(options.env).length > 0 ? options.env : undefined;
    const stdout = options?.background ? undefined : getUtf8Sink(options?.onStdout);
    const stderr = options?.background ? undefined : getUtf8Sink(options?.onStderr);
    const deadline = options?.timeout && !options.background ? options.timeout : undefined;
    // A watchdog in the box kills the command's whole process group at the
    // deadline; the abort is a backstop so the caller still returns on time.
    const args = deadline ? ['-c', DEADLINE_WRAPPER, String(deadline / 1000), command] : ['-c', command];
    const controller = deadline ? new AbortController() : undefined;
    const timer = deadline ? setTimeout(() => controller!.abort(), deadline + 3000) : undefined;
    try {
      const result = await sandbox.runCommand({
        cmd: 'sh', args,
        cwd: options?.cwd, env, detached: options?.background,
        stdout: stdout?.sink, stderr: stderr?.sink,
        signal: controller?.signal,
      });
      return { stdout: stdout?.value() ?? '', stderr: stderr?.value() ?? '', exitCode: result.exitCode ?? 0, durationMs: Date.now() - startTime };
    } catch (error) {
      if (controller?.signal.aborted) {
        return { stdout: stdout?.value() ?? '', stderr: `${stderr?.value() ?? ''}Command timed out after ${deadline}ms`, exitCode: 124, durationMs: Date.now() - startTime };
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (error) {
    throw Object.assign(new Error(`Vercel runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
}

// Vercel Sandbox sizing (vercel.com/docs/sandbox/pricing#resource-limits):
// `resources.vcpus` is 1 or an even number from 2 to 32 (Enterprise max),
// with 2048 MB RAM per vCPU, so every shape is N vCPU / N*2048 MiB. Disk is a
// fixed 64 GB (`@vercel/sandbox` v5 removed legacy 32 GB `runtime` sandboxes).
const VERCEL_MAX_VCPUS = 32;
const VERCEL_MEMORY_MIB_PER_VCPU = 2048;
const VERCEL_DISK_MIB = 64 * 1024;

// `@vercel/sandbox` v5 removed the `runtime` option in favor of managed images.
// Translate ComputeSDK's generic `runtime` option to the corresponding Ubuntu
// managed image (which supports both amd64 and arm64).
const RUNTIME_IMAGES: Record<string, string> = {
  node: 'vercel/sandbox/node:24',
  node22: 'vercel/sandbox/node:22',
  node24: 'vercel/sandbox/node:24',
  node26: 'vercel/sandbox/node:26',
  python: 'vercel/sandbox/python:3.14',
  'python3.13': 'vercel/sandbox/python:3.14',
  'python3.14': 'vercel/sandbox/python:3.14',
};

const VERCEL_REGIONS = {
  'us-east': ['iad1', 'cle1'],
  'us-west': ['sfo1', 'pdx1'],
  'ca-central': ['yul1'],
  'eu-west': ['dub1', 'lhr1', 'cdg1'],
  'eu-central': ['fra1'],
  'eu-north': ['arn1'],
  'ap-south': ['bom1'],
  'ap-east': ['hkg1'],
  'ap-northeast': ['hnd1', 'icn1', 'kix1'],
  'ap-southeast': ['sin1', 'syd1'],
  'sa-east': ['gru1'],
  'af-south': ['cpt1'],
} as const;

const VERCEL_ARM64_REGIONS = {
  'us-east': ['iad1'],
} as const;

const resolveVercelSize: InstanceSizeResolver<VercelConfig> = (_config, profile, options) => {
  const native = options as Record<string, unknown> | undefined;
  if (native?.resources !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Vercel resources');
  }
  // vCPU picks the class; RAM follows at 2048 MiB per vCPU, so xs boots 1 vCPU / 2048 MiB (extra RAM).
  const vcpus = profile.vcpus;
  const allowed = vcpus === 1 || (vcpus % 2 === 0 && vcpus <= VERCEL_MAX_VCPUS);
  const memoryMiB = vcpus * VERCEL_MEMORY_MIB_PER_VCPU;
  if (!allowed || memoryMiB < profile.memoryMiB) {
    const max = VERCEL_MAX_VCPUS * VERCEL_MEMORY_MIB_PER_VCPU;
    return { status: 'unsupported', reason: `Vercel Sandbox takes 1 or an even 2-${VERCEL_MAX_VCPUS} vCPU at 2048 MiB per vCPU (max ${VERCEL_MAX_VCPUS} vCPU / ${max} MiB); it has no ${profile.sizeClass} shape (${profile.vcpus} vCPU / ${profile.memoryMiB} MiB).` };
  }
  return { status: 'supported', nativeOptions: { resources: { vcpus } }, resolved: { vcpus, memoryMiB, diskMiB: VERCEL_DISK_MIB } };
};

const hasFailover = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined;

export const vercel = defineProvider<VercelSandbox, VercelConfig>({
  name: 'vercel',
  sizes: resolveVercelSize,
  // https://vercel.com/docs/regions; iad1 is the SDK's DEFAULT_SANDBOX_REGION
  // and the only region currently serving arm64 sandboxes.
  regions: {
    support: (config, options) => {
      if (hasFailover((options as { failoverRegions?: unknown } | undefined)?.failoverRegions)) {
        return { placement: 'unknown', regions: {}, reason: 'Vercel failoverRegions can move the sandbox outside the requested area; drop failoverRegions to place by regionClass.' };
      }
      const architecture = (options as { architecture?: SandboxArchitecture } | undefined)?.architecture ?? config.architecture;
      if (architecture === 'arm64') {
        return { placement: 'selectable', regions: VERCEL_ARM64_REGIONS };
      }
      return { placement: 'selectable', regions: VERCEL_REGIONS };
    },
    catalog: () => ({ placement: 'selectable', regions: VERCEL_REGIONS }),
    nativeOptions: region => ({ region }),
  },
  methods: {
    instances: {
      create: async (config: VercelConfig, options?: CreateInstanceOptions) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        const timeout = options?.timeout ?? config.timeout ?? DEFAULT_TIMEOUT_MS;
        try {
          const {
            timeout: _timeout, envs, name, metadata: _metadata,
            templateId, snapshotId: optSnapshotId, sandboxId: _sandboxId,
            namespace: _namespace, directory: _directory,
            volumes, runtime: optRuntime,
            ...providerOptions
          } = options || {};
          // `volumes` only counts as unified VolumeMount[] when every entry
          // carries `volume`; a provider-native volumes spec stays in
          // providerOptions and reaches the wire untouched.
          const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
          if (volumes !== undefined && !unifiedVolumes) (providerOptions as any).volumes = volumes;
          const optPorts = (options as any)?.ports;
          const optSource = (options as any)?.source;

          const params: any = { timeout, ...providerOptions };
          if (envs && Object.keys(envs).length > 0) params.env = { ...envs, ...(providerOptions as any).env };
          if (name) params.name = name;
          // Vercel sandboxes are persistent by default, which auto-snapshots the
          // filesystem on every stop() and accrues Snapshot Storage. ComputeSDK
          // sandboxes default to non-persistent unless the caller opts in via
          // `persistent: true` or asks for the durable surface (`ephemeral: false`).
          params.persistent = providerOptions.persistent ?? (providerOptions.ephemeral === false);
          const optDaemonSsePort = (options as any)?.daemonSsePort as number | false | undefined;
          const ports = mergeExposedPorts(optPorts, config.ports, optDaemonSsePort ?? config.daemonSsePort);
          if (ports && ports.length > 0) params.ports = ports;

          const snapshotId = optSnapshotId || templateId ||
            (optSource?.type === 'snapshot' && optSource?.snapshotId);
          if (snapshotId) {
            params.source = { type: 'snapshot', snapshotId };
            // A snapshot defines its own base image and CPU architecture;
            // @vercel/sandbox v5 forbids passing `image` or `architecture`
            // alongside a snapshot source.
            delete params.image;
            delete params.architecture;
          } else {
            if (optSource) {
              params.source = optSource;
            }
            if (optRuntime && !params.image) {
              const mappedImage = RUNTIME_IMAGES[optRuntime];
              if (mappedImage) params.image = mappedImage;
            }
            const architecture = (providerOptions as { architecture?: SandboxArchitecture }).architecture ?? config.architecture;
            if (architecture) params.architecture = architecture;
          }

          // Unified mounts → vercel's {path: {drive, mode}} wire shape.
          if (unifiedVolumes) {
            params.mounts = Object.fromEntries((unifiedVolumes as any[]).map((m) => {
              const ref = resolveVolumeRef(m.volume);
              // The `drive` field serializes verbatim and the API resolves it
              // by NAME (a Drive object mounts as mount.name) — sending
              // driveId yields "Drive not found".
              return [m.mountPath, { drive: ref.name ?? ref.id, mode: m.readOnly ? 'snapshot' : 'read-write' }];
            }));
          }

          if (!creds.useOidc) {
            params.token = creds.token;
            params.teamId = creds.teamId;
            params.projectId = creds.projectId;
          }

          const sandbox = track(await VercelSandbox.create(params), creds);
          return { instance: sandbox, instanceId: sandbox.name };
        } catch (error) {
          // The SDK's APIError for a 429 has an empty message: its HTTP status (and
          // Retry-After) live only on `response`, so name the status in the message
          // and keep the SDK error as `cause`.
          const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
          const statusText = typeof status === 'number' ? `status ${status}` : '';
          if (status === 429) {
            throw Object.assign(new Error(`Vercel rate limited the create (${statusText})${error instanceof Error && error.message ? `: ${error.message}` : ''}`), { cause: error });
          }
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('token')) {
              throw Object.assign(new Error(`Vercel authentication failed. Please check your VERCEL_TOKEN environment variable.`), { cause: error });
            }
            if (error.message.includes('team') || error.message.includes('project')) {
              throw Object.assign(new Error(`Vercel team/project configuration failed. Check VERCEL_TEAM_ID and VERCEL_PROJECT_ID.`), { cause: error });
            }
          }
          const message = error instanceof Error ? error.message : String(error);
          throw Object.assign(new Error(`Failed to create Vercel sandbox: ${[statusText, message].filter(Boolean).join(': ')}`), { cause: error });
        }
      },

      getById: async (config: VercelConfig, sandboxId: string) => {
        const creds = resolveCredentials(config);
        try {
          const sandbox = creds.useOidc
            ? await VercelSandbox.get({ name: sandboxId })
            : await VercelSandbox.get({ name: sandboxId, token: creds.token, teamId: creds.teamId, projectId: creds.projectId });
          return { instance: track(sandbox, creds), instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (config: VercelConfig) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        const page = await VercelSandbox.list({ ...credentialParams(creds), sortBy: 'createdAt', sortOrder: 'desc' } as any);
        // Paused (stopped) persistent sandboxes stay listed so callers can resume them.
        const live = (page.sandboxes ?? []).filter((s: any) => s.status === 'running' || s.status === 'pending'
          || (s.persistent && (s.status === 'stopping' || s.status === 'stopped' || s.status === 'snapshotting')));
        const sandboxes = await Promise.all(live.map((s: any) =>
          VercelSandbox.get({ name: s.name, ...credentialParams(creds) } as any).catch(() => null)));
        return sandboxes
          .filter((s): s is VercelSandbox => s !== null)
          .map((sandbox) => ({ instance: track(sandbox, creds), instanceId: sandbox.name }));
      },

      // Deletes the named sandbox. Persistent sandboxes snapshot themselves on
      // every stop; those automatic snapshots go too, snapshots taken with
      // snapshot.create stay.
      destroy: async (config: VercelConfig, sandboxId: string) => {
        const creds = resolveCredentials(config);
        let sandbox: VercelSandbox;
        try {
          sandbox = await VercelSandbox.get({ name: sandboxId, ...credentialParams(creds) } as any);
        } catch { return; /* already destroyed or doesn't exist */ }
        await sandbox.stop().catch(() => { /* already stopped */ });
        const automatic: string[] = [];
        if (sandbox.persistent) {
          try {
            for await (const snap of await sandbox.listSnapshots()) {
              if (snap.creationMethod === 'automatic' && snap.status === 'created') automatic.push(snap.id);
            }
          } catch { /* nothing to clean up */ }
        }
        await sandbox.delete().catch(() => { /* already deleted */ });
        await Promise.all(automatic.map(async (snapshotId) => {
          try {
            await (await VercelSnapshot.get({ snapshotId, ...credentialParams(creds) } as any)).delete();
          } catch { /* expired or already deleted */ }
        }));
      },

      // Vercel's pause is a stop: a persistent sandbox snapshots its whole
      // filesystem on stop and restores it in the next session. Processes do
      // not survive, and a non-persistent sandbox would lose its files.
      pause: async (sandbox: VercelSandbox) => {
        if (!sandbox.persistent) {
          throw new Error(`Vercel can only pause persistent sandboxes; create the sandbox with { persistent: true }.`);
        }
        await sandbox.stop();
      },

      resume: async (sandbox: VercelSandbox) => {
        const creds = handleCredentials.get(sandbox) ?? resolveCredentials({});
        const resumed = await VercelSandbox.get({ name: sandbox.name, resume: true, ...credentialParams(creds) } as any);
        return track(resumed, creds);
      },

      pauseCapabilities: { memory: false, createOptions: { persistent: true } },

      lifetime: { defaultMs: DEFAULT_TIMEOUT_MS, maxMs: MAX_LIFETIME_MS },
      // extendTimeout ADDS to the running session's timeout (which counts from
      // the session start), so add only what reaches now + ms, capped at the
      // session start + 24h. Without a running session there is nothing to
      // keep alive, and extendTimeout would resume a stopped sandbox.
      extendLifetime: async (sandbox: VercelSandbox, ms: number) => {
        let session: ReturnType<VercelSandbox['currentSession']>;
        try {
          if (sandbox.status !== 'running') return;
          session = sandbox.currentSession();
        } catch { return; /* no session */ }
        const start = (session.startedAt ?? session.createdAt).getTime();
        const deadline = start + session.timeout;
        const target = Math.min(Date.now() + ms, start + MAX_LIFETIME_MS);
        const add = Math.ceil(target - deadline);
        if (add > 0) await sandbox.extendTimeout(add);
      },

      runCommand: (sandbox: VercelSandbox, command: string, options?: RunCommandOptions) => execCommand(sandbox, command, options),

      streamCommand: (sandbox: VercelSandbox, command: string, options: RunCommandOptions) => execCommand(sandbox, command, options),

      getInfo: async (sandbox: VercelSandbox): Promise<InstanceInfo> => {
        const status = sandbox.status;
        return {
          id: sandbox.name,
          provider: 'vercel',
          status: status === 'failed' || status === 'aborted' ? 'error'
            : status === 'stopping' || status === 'stopped' ? 'stopped'
            : 'running',
          createdAt: sandbox.createdAt,
          timeout: sandbox.timeout ?? DEFAULT_TIMEOUT_MS,
          metadata: {
            vercelSandboxName: sandbox.name,
            vercelStatus: status,
            ...(sandbox.architecture ? { architecture: sandbox.architecture } : {}),
          },
        };
      },

      getUrl: async (sandbox: VercelSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        try {
          let url = sandbox.domain(options.port);
          if (options.protocol) {
            const urlObj = new URL(url);
            urlObj.protocol = options.protocol + ':';
            url = urlObj.toString();
          }
          return url;
        } catch (error) {
          throw new Error(`Failed to get Vercel domain for port ${options.port}: ${error instanceof Error ? error.message : String(error)}.`);
        }
      },

      filesystem: {
        readFile: async (sandbox: VercelSandbox, path: string): Promise<string> => {
          const stream = await sandbox.readFile({ path });
          if (!stream) throw new Error(`File not found: ${path}`);
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return Buffer.concat(chunks).toString('utf-8');
        },
        writeFile: async (sandbox: VercelSandbox, path: string, content: string): Promise<void> => {
          await sandbox.writeFiles([{ path, content: Buffer.from(content) }]);
        },
        mkdir: async (sandbox: VercelSandbox, path: string): Promise<void> => {
          await sandbox.fs.mkdir(path, { recursive: true });
        },
        readdir: async (sandbox: VercelSandbox, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.fs.readdir(path, { withFileTypes: true });
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.isDirectory() ? 'directory' : 'file',
          }));
        },
        exists: async (sandbox: VercelSandbox, path: string): Promise<boolean> => {
          return sandbox.fs.exists(path);
        },
        remove: async (sandbox: VercelSandbox, path: string): Promise<void> => {
          await sandbox.fs.rm(path, { recursive: true, force: true });
        }
      },

      getInstance: (sandbox: VercelSandbox): VercelSandbox => sandbox,
    },

    snapshot: {
      create: async (config: VercelConfig, sandboxId: string, options?: { name?: string }) => {
        const creds = resolveCredentials(config);
        const sandbox = creds.useOidc
          ? await VercelSandbox.get({ name: sandboxId })
          : await VercelSandbox.get({ name: sandboxId, token: creds.token, teamId: creds.teamId, projectId: creds.projectId });
        const snapshot = await sandbox.snapshot();
        // @vercel/sandbox's Snapshot class exposes `snapshotId`, not `id` —
        // map it to the ComputeSDK Snapshot shape ({ id }) consumers rely on.
        return {
          id: snapshot.snapshotId,
          provider: 'vercel',
          createdAt: snapshot.createdAt,
          metadata: { name: options?.name, sourceSessionId: snapshot.sourceSessionId },
        };
      },
      list: async (config: VercelConfig) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        const page = await VercelSnapshot.list(credentialParams(creds) as any);
        return (page.snapshots ?? [])
          .filter((snap: any) => snap.status === 'created')
          .map((snap: any) => ({
            id: snap.id,
            provider: 'vercel',
            createdAt: new Date(snap.createdAt),
            metadata: { sourceSessionId: snap.sourceSessionId, sizeBytes: snap.sizeBytes, region: snap.region },
          }));
      },
      delete: async (config: VercelConfig, snapshotId: string) => {
        const creds = resolveCredentials(config);
        const snapshot = creds.useOidc
          ? await VercelSnapshot.get({ snapshotId })
          : await VercelSnapshot.get({ snapshotId, token: creds.token, teamId: creds.teamId, projectId: creds.projectId });
        await snapshot.delete();
      },
      // The whole rootfs (/tmp, $HOME, /etc, ...) is restored; processes are
      // not. Snapshotting stops the source (it still exists and needs
      // destroying); its next call starts a new session from the snapshot.
      capabilities: { scope: 'rootfs', memory: false, destroysSource: true, source: 'stopped' },
    },

    template: {
      create: async (_config: VercelConfig, _options: { name: string }) => {
        throw new Error(`Vercel does not support creating templates directly. Use snapshot.create() instead.`);
      },
      list: async (_config: VercelConfig) => { throw new Error(`Vercel provider does not support listing templates.`); },
      delete: async (config: VercelConfig, templateId: string) => {
        const creds = resolveCredentials(config);
        const snapshot = creds.useOidc
          ? await VercelSnapshot.get({ snapshotId: templateId })
          : await VercelSnapshot.get({ snapshotId: templateId, token: creds.token, teamId: creds.teamId, projectId: creds.projectId });
        await snapshot.delete();
      }
    },

    volume: {
      create: async (config: VercelConfig, options) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        const params = creds.useOidc
          ? { name: options.name }
          : { name: options.name, token: creds.token, teamId: creds.teamId, projectId: creds.projectId };
        const drive = await VercelDrive.getOrCreate(params as any);
        return { id: drive.driveId, name: drive.name, native: drive };
      },
      get: async (config: VercelConfig, name: string) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        try {
          const params = creds.useOidc
            ? { name }
            : { name, token: creds.token, teamId: creds.teamId, projectId: creds.projectId };
          const drive = await VercelDrive.get(params as any);
          return { id: drive.driveId, name: drive.name, native: drive };
        } catch { return null; }
      },
      list: async (config: VercelConfig) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        const params = creds.useOidc
          ? {}
          : { token: creds.token, teamId: creds.teamId, projectId: creds.projectId };
        const page = await VercelDrive.list(params as any);
        const out: any[] = [];
        for await (const drive of page as any) {
          out.push({ id: drive.driveId, name: drive.name, native: drive });
        }
        return out;
      },
      delete: async (config: VercelConfig, name: string) => {
        const creds = resolveCredentials(config);
        validateCredentials(creds);
        const params = creds.useOidc
          ? { name }
          : { name, token: creds.token, teamId: creds.teamId, projectId: creds.projectId };
        const drive = await VercelDrive.get(params as any);
        await withVolumeSettle(() => drive.delete());
      },
    }
  }
});
