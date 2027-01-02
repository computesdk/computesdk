/**
 * Zipbox Provider - Factory-based Implementation
 *
 * Long-lived Firecracker Linux machines on Zipbox (https://zipbox.ai), driven through Zipbox's own TypeScript SDK,
 * @zipbox/sdk. The SDK waits for create, pause and resume to finish, retries transient errors with backoff, and
 * re-attaches a dropped command stream from its last cursor.
 */

import { Zipbox, ZipboxError } from '@zipbox/sdk';
import type { ExecSignal, Sandbox, SandboxStatus, SandboxTier } from '@zipbox/sdk';
import { defineProvider, InstanceSizeError } from '@computesdk/provider';

import type { CommandResult, CreateInstanceOptions, FileEntry, InstanceInfo, RunCommandOptions } from '@computesdk/provider';

export interface ZipboxConfig {
  /** Zipbox account API key (`zb_...`) - if not provided, will fallback to ZIPBOX_API_KEY environment variable */
  apiKey?: string;
  /** Control-plane URL - if not provided, will fallback to ZIPBOX_API_URL, then the SDK's default */
  apiUrl?: string;
}

export type ZipboxSandbox = Sandbox;

// Zipbox's public tiers (vCPU / MiB). l (6 vCPU / 16 GiB) is below the 8 vCPU the xl class asks for, so it has no class.
export const ZIPBOX_TIERS: Readonly<Record<string, { tier: SandboxTier; vcpus: number; memoryMiB: number }>> = Object.freeze({
  xs: { tier: 'xs', vcpus: 1, memoryMiB: 2048 },
  sm: { tier: 'xs', vcpus: 1, memoryMiB: 2048 },
  md: { tier: 's', vcpus: 2, memoryMiB: 4096 },
  lg: { tier: 'm', vcpus: 4, memoryMiB: 8192 },
});

// A delete deadline is 60 seconds to 365 days ahead.
const MIN_DEADLINE_S = 60;
const MAX_LIFETIME_MS = 365 * 24 * 3600 * 1000;

const SIGNAL_NUMBERS: Record<ExecSignal, number> = { HUP: 1, INT: 2, QUIT: 3, KILL: 9, TERM: 15 };

const clients = new Map<string, Zipbox>();

function client(config: ZipboxConfig): Zipbox {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const apiKey = config.apiKey || env?.ZIPBOX_API_KEY || '';
  if (!apiKey) {
    throw new Error(
      `Missing Zipbox API key. Provide 'apiKey' in config or set ZIPBOX_API_KEY environment variable. ` +
        `Create one at https://zipbox.ai (Settings > API keys)`,
    );
  }
  const baseUrl = config.apiUrl || env?.ZIPBOX_API_URL || undefined;
  const key = `${apiKey}\n${baseUrl ?? ''}`;
  let zb = clients.get(key);
  if (!zb) {
    zb = new Zipbox({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
    clients.set(key, zb);
  }
  return zb;
}

const hasCode = (error: unknown, code: string) => error instanceof ZipboxError && error.code === code;
const isGone = (status: SandboxStatus) => status === 'deleting' || status === 'destroyed';

// Every new machine name is permanent, and an account holds 250 of them. Creating and destroying boxes under fresh
// names would use the account up, so a create without a name reuses one from a pool of names this account owns:
// `csdk-<account>-<n>`, the lowest n with no box left: a box that is still deleting holds its name.
// https://zipbox.ai/docs/machine-limit
const prefixes = new WeakMap<Zipbox, Promise<string>>();
const claiming = new Set<string>();
const heldElsewhere = new Set<string>();

function poolPrefix(zb: Zipbox): Promise<string> {
  let prefix = prefixes.get(zb);
  if (!prefix) {
    prefix = zb.account.whoami().then(async ({ userId }) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(userId)));
      const hex = Array.from(new Uint8Array(digest).slice(0, 3), (b) => b.toString(16).padStart(2, '0')).join('');
      return `csdk-${hex}`;
    });
    prefix.catch(() => prefixes.delete(zb));
    prefixes.set(zb, prefix);
  }
  return prefix;
}

async function createFromPool(zb: Zipbox, options: { tier?: SandboxTier; ttlSeconds?: number }): Promise<Sandbox> {
  const prefix = await poolPrefix(zb);
  let taken: string | undefined;
  for (;;) {
    const live = new Set((await zb.sandboxes.list()).filter((b) => b.status !== 'destroyed').map((b) => b.name));
    // A name that was taken but has no box in this account is held by another account: skip it from now on.
    if (taken && !live.has(taken)) heldElsewhere.add(taken);
    let n = 0;
    while ([live, claiming, heldElsewhere].some((names) => names.has(`${prefix}-${n}`))) n += 1;
    const name = `${prefix}-${n}`;
    claiming.add(name);
    try {
      return await zb.sandboxes.create({ ...options, name });
    } catch (error) {
      if (!hasCode(error, 'name_taken')) throw error;
      taken = name;
    } finally {
      claiming.delete(name);
    }
  }
}

// Commands run through `bash -lc`, which reads /etc/profile.d, so create-time envs reach every command.
function profileScript(envs: Record<string, string>): string {
  return Object.entries(envs)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
      return `export ${key}='${value.replace(/'/g, `'\\''`)}'\n`;
    })
    .join('');
}

async function create(config: ZipboxConfig, options: CreateInstanceOptions = {}) {
  if (options.snapshotId || options.templateId) {
    throw new Error('Zipbox has no snapshots or templates; reuse a box by name instead (options.name).');
  }
  const zb = client(config);
  const tier = (options as { tier?: SandboxTier }).tier;
  const ttlSeconds = options.timeout ? Math.max(MIN_DEADLINE_S, Math.ceil(options.timeout / 1000)) : undefined;
  const settings = { ...(tier && { tier }), ...(ttlSeconds && { ttlSeconds }) };
  // Built before the box exists, so an invalid name refuses the create instead of leaving a box behind.
  const profile = options.envs && Object.keys(options.envs).length > 0 ? profileScript(options.envs) : undefined;
  const box = options.name ? await zb.sandboxes.create({ ...settings, name: options.name }) : await createFromPool(zb, settings);
  if (profile) {
    try {
      await box.files.write('/etc/profile.d/computesdk-env.sh', profile);
    } catch (error) {
      // The caller never gets this box's id, so it can't delete it: delete it here.
      await zb.sandboxes.delete(box.id).catch(() => undefined);
      throw error;
    }
  }
  return { instance: box, instanceId: box.id };
}

function exitCode(exit: { exitCode: number | null; signal: ExecSignal | null }): number {
  if (exit.exitCode !== null) return exit.exitCode;
  return exit.signal ? 128 + SIGNAL_NUMBERS[exit.signal] : 1;
}

// One path for plain and streamed commands: the exec stream delivers output while the command runs.
async function runCommand(box: Sandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const start = Date.now();
  const exec = { cwd: options.cwd, env: options.env, timeoutMs: options.timeout };
  if (options.background) {
    // A background command outlives this connection; its output stays on the box.
    await box.execBackground(command, exec);
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
  }
  let stdout = '';
  let stderr = '';
  for await (const event of box.execStream(command, exec)) {
    if (event.type === 'stdout') {
      stdout += event.data;
      options.onStdout?.(event.data);
    } else if (event.type === 'stderr') {
      stderr += event.data;
      options.onStderr?.(event.data);
    } else if (event.type === 'exit') {
      return { stdout, stderr, exitCode: exitCode(event), durationMs: Date.now() - start };
    }
  }
  throw new Error(`Zipbox command on ${box.id} ended without an exit status`);
}

export function infoStatus(status: SandboxStatus, phase?: string | null): InstanceInfo['status'] {
  if (phase === 'start_failed' || phase === 'delete_failed') return 'error';
  return status === 'running' ? 'running' : 'stopped';
}

export const zipbox = defineProvider<ZipboxSandbox, ZipboxConfig>({
  name: 'zipbox',
  sizes: (_config, profile, options) => {
    if ((options as { tier?: unknown } | undefined)?.tier !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with the native Zipbox tier field');
    }
    const shape = ZIPBOX_TIERS[profile.sizeClass];
    if (!shape) {
      return { status: 'unsupported', reason: `Zipbox has no ${profile.sizeClass} tier; it offers 1/2, 2/4, 4/8 and 6/16 (vCPU / GiB).` };
    }
    return { status: 'supported', nativeOptions: { tier: shape.tier }, resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB } };
  },
  methods: {
    instances: {
      create,

      getById: async (config: ZipboxConfig, instanceId: string) => {
        try {
          const box = await client(config).sandboxes.get(instanceId);
          return box.status && isGone(box.status) ? null : { instance: box, instanceId: box.id };
        } catch (error) {
          if (hasCode(error, 'not_found')) return null;
          throw error;
        }
      },

      list: async (config: ZipboxConfig) => {
        const zb = client(config);
        const rows = await zb.sandboxes.list();
        return rows.filter((row) => !isGone(row.status)).map((row) => ({ instance: zb.sandbox(row.id), instanceId: row.id }));
      },

      // Deleting is permanent: the box's disk is wiped. Returns once the delete is accepted.
      destroy: async (config: ZipboxConfig, instanceId: string) => {
        try {
          await client(config).sandboxes.delete(instanceId);
        } catch (error) {
          if (!hasCode(error, 'not_found')) throw error;
        }
      },

      runCommand,
      streamCommand: runCommand,

      getInfo: async (box: Sandbox): Promise<InstanceInfo> => {
        const info = await box.refresh();
        const deleteAt = info.deleteAt ? Date.parse(info.deleteAt) : undefined;
        return {
          id: info.id,
          provider: 'zipbox',
          status: infoStatus(info.status, info.phase),
          createdAt: new Date(info.createdAt),
          timeout: deleteAt ? Math.max(0, deleteAt - Date.now()) : 0,
          metadata: {
            name: info.name,
            status: info.status,
            phase: info.phase,
            tier: info.tier,
            ...(info.machineSize && { vcpus: info.machineSize.vcpus, memMiB: info.machineSize.memMib, diskGb: info.machineSize.diskGb }),
            ...(info.deleteAt && { deleteAt: info.deleteAt }),
          },
        };
      },

      // Publishes the port at `https://<label>--<name>.zbox.sh` (label defaults to `p<port>`); a private box serves it at
      // `https://<label>.<name>.zbox.sh`, on its tailnet only. Ports 3000 and 3001 serve the box's IDE and desktop.
      getUrl: async (box: Sandbox, options: { port: number; protocol?: string; public?: boolean; label?: string }): Promise<string> => {
        if (options.public === false) throw new Error('Zipbox previews have no per-URL token: anyone who can reach the box can open them');
        const { url } = await box.preview.create(options.port, options.label ? { label: options.label } : undefined);
        const ws = options.protocol === 'ws' || options.protocol === 'wss';
        return ws ? url.replace(/^https/, 'wss') : url;
      },

      // Pause keeps the disk, not the memory: running processes do not survive it. A paused box bills nothing.
      pause: async (box: Sandbox): Promise<void> => {
        await box.pause();
      },
      resume: async (box: Sandbox): Promise<void> => {
        await box.resume();
      },
      pauseCapabilities: { memory: false },

      // No deadline unless one is set; at its deadline the server deletes the box.
      lifetime: { maxMs: MAX_LIFETIME_MS },
      extendLifetime: async (box: Sandbox, ms: number): Promise<void> => {
        await box.setDeadline({ ttlSeconds: Math.max(MIN_DEADLINE_S, Math.ceil(ms / 1000)) });
      },

      getInstance: (box: Sandbox): Sandbox => box,

      // Relative paths start at /root/workspace.
      filesystem: {
        readFile: async (box: Sandbox, path: string): Promise<string> => box.files.readText(path),
        writeFile: async (box: Sandbox, path: string, content: string): Promise<void> => {
          await box.files.write(path, content);
        },
        mkdir: async (box: Sandbox, path: string): Promise<void> => {
          await box.files.mkdir(path);
        },
        readdir: async (box: Sandbox, path: string): Promise<FileEntry[]> => {
          const entries = await box.files.list(path);
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.kind === 'directory' ? ('directory' as const) : ('file' as const),
            size: entry.sizeBytes,
            modified: new Date(entry.modifiedAtMs),
          }));
        },
        exists: async (box: Sandbox, path: string): Promise<boolean> => {
          try {
            await box.files.stat(path);
            return true;
          } catch (error) {
            if (hasCode(error, 'not_found')) return false;
            throw error;
          }
        },
        remove: async (box: Sandbox, path: string): Promise<void> => {
          await box.files.delete(path);
        },
      },
    },
  },
});

export default zipbox;
