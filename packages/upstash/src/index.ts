/**
 * Upstash Box Provider - Factory-based Implementation
 *
 * Wraps @upstash/box SDK with ComputeSDK's provider interface.
 * Supports code execution, shell commands, filesystem, pause/resume, snapshots, and preview URLs.
 */

import { Box, EphemeralBox } from '@upstash/box';
import { defineProvider, escapeShellArg, runCommandViaShell } from '@computesdk/provider';

import type {
  CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions,
} from '@computesdk/provider';
import { upstashLifetime, upstashSizes, upstashPauseCapabilities } from './metadata';
import type { UpstashConfig } from './metadata';

export { UPSTASH_BOX_SIZES, upstashMetadata } from './metadata';
export type { UpstashBoxSize, UpstashConfig } from './metadata';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type UpstashSandboxInstance = Box | EphemeralBox;

export function isEphemeralSandboxInstance(sandbox: UpstashSandboxInstance): sandbox is EphemeralBox {
  return (
    'expiresAt' in sandbox &&
    typeof sandbox.expiresAt === 'number'
  );
}

export function isUpstashBoxInstance(sandbox: UpstashSandboxInstance): sandbox is Box {
  return !isEphemeralSandboxInstance(sandbox);
}



/** Longest ephemeral box `ttl` Upstash takes, in seconds (EphemeralBoxConfig). */
const MAX_EPHEMERAL_TTL_SECONDS = 259_200;

/** A create `timeout` (ms) as an ephemeral box `ttl`: whole seconds, rounded up; longer than 3 days is refused. */
function ephemeralTtlSeconds(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined || !(timeoutMs > 0)) return undefined;
  const ttl = Math.ceil(timeoutMs / 1000);
  if (ttl > MAX_EPHEMERAL_TTL_SECONDS) {
    throw new Error(
      `An ephemeral Upstash box lives at most ${MAX_EPHEMERAL_TTL_SECONDS} s (3 days); create a full box (ephemeral: false) for a ${ttl} s timeout.`
    );
  }
  return ttl;
}

/**
 * A full box with no active commands auto-pauses after 6 h on paid plans (1 h
 * on free), losing its processes. A longer requested lifetime turns on
 * `keepAlive` (paid plans), which keeps the box on until it is deleted.
 */
const PAID_IDLE_PAUSE_MS = 6 * 3_600_000;

function keepAliveFor(timeoutMs: number | undefined, explicit: unknown): { keepAlive: boolean } | {} {
  if (typeof explicit === 'boolean') return { keepAlive: explicit };
  return timeoutMs !== undefined && timeoutMs > PAID_IDLE_PAUSE_MS ? { keepAlive: true } : {};
}

/**
 * Resolve a path for the Upstash files API. Absolute paths (including ones
 * outside /workspace/home, e.g. /tmp) are passed through unchanged; relative
 * paths are resolved by the SDK against the box's current directory.
 */
function resolvePath(_sandbox: UpstashSandboxInstance, path: string): string {
  return path;
}

/** The files API rejects request bodies of ~16 MB; larger payloads are moved in chunks. */
const FILE_CHUNK_BYTES = 4 * 1024 * 1024;
const FILE_CHUNK_CONCURRENCY = 4;

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function execOrThrow(sandbox: UpstashSandboxInstance, command: string): Promise<string> {
  const run = await sandbox.exec.command(command);
  if ((run.exitCode ?? 0) !== 0) {
    throw new Error(run.stderr || run.result || `command failed with exit code ${run.exitCode}`);
  }
  return run.stdout ?? run.result ?? '';
}

function chunkDir(path: string): string {
  return `${path}.computesdk-chunks-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

async function writeFileChunked(sandbox: UpstashSandboxInstance, path: string, data: Buffer): Promise<void> {
  const dir = chunkDir(path);
  const count = Math.ceil(data.length / FILE_CHUNK_BYTES);
  const parts = Array.from({ length: count }, (_, i) => `${dir}/${String(i).padStart(6, '0')}`);
  try {
    await mapLimit(parts, FILE_CHUNK_CONCURRENCY, async (part, i) => {
      const slice = data.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES);
      await sandbox.files.write({ path: part, content: slice.toString('base64'), encoding: 'base64' });
    });
    await execOrThrow(sandbox, `cat ${shellQuote(dir)}/* > ${shellQuote(path)}`);
  } finally {
    await sandbox.exec.command(`rm -rf ${shellQuote(dir)}`).catch(() => undefined);
  }
}

async function readFileChunked(sandbox: UpstashSandboxInstance, path: string): Promise<string> {
  const dir = chunkDir(path);
  try {
    const listing = await execOrThrow(
      sandbox,
      `mkdir -p ${shellQuote(dir)} && split -b ${FILE_CHUNK_BYTES} -a 6 -d ${shellQuote(path)} ${shellQuote(`${dir}/`)} && ls ${shellQuote(dir)}`
    );
    const parts = listing.split('\n').map((l) => l.trim()).filter(Boolean).sort();
    const buffers: Buffer[] = new Array(parts.length);
    await mapLimit(parts, FILE_CHUNK_CONCURRENCY, async (part, i) => {
      buffers[i] = Buffer.from(await sandbox.files.read(`${dir}/${part}`, { encoding: 'base64' }), 'base64');
    });
    return Buffer.concat(buffers).toString('utf8');
  } finally {
    await sandbox.exec.command(`rm -rf ${shellQuote(dir)}`).catch(() => undefined);
  }
}

async function readFileNative(sandbox: UpstashSandboxInstance, path: string): Promise<string> {
  try {
    const content = await sandbox.files.read(path);
    if (content !== '') return content;
  } catch (error) {
    if (/file not found/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
  // Empty or failed reads: the files API returns an empty body for symlinks and
  // rejects files above its payload limit, so follow the link and chunk if needed.
  const out = await execOrThrow(
    sandbox,
    `p=${shellQuote(path)}; [ -e "$p" ] || { echo "file not found: $p" >&2; exit 1; }; [ -L "$p" ] && p=$(readlink -f "$p"); printf '%s\\n%s' "$(stat -L -c %s "$p")" "$p"`
  );
  const [sizeLine, target] = out.split('\n');
  if (Number(sizeLine) === 0) return '';
  if (Number(sizeLine) > FILE_CHUNK_BYTES) return readFileChunked(sandbox, target);
  return sandbox.files.read(target);
}

/** One `exec.command` call with env, cwd and background applied. */
async function runPlain(sandbox: UpstashSandboxInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const startTime = Date.now();

  try {
    let fullCommand = command;
    const envEntries = Object.entries(options?.env ?? {});

    if (envEntries.length > 0) {
      const assignments = envEntries.map(([k, v]) => `${k}=${shellQuote(String(v))}`).join(' ');
      fullCommand = `env ${assignments} sh -c ${shellQuote(fullCommand)}`;
    }

    if (options?.cwd) {
      fullCommand = `cd ${shellQuote(options.cwd)} && ${envEntries.length > 0 ? fullCommand : `{ ${fullCommand}\n}`}`;
    }

    if (options?.background) {
      fullCommand = `nohup sh -c ${shellQuote(fullCommand)} > /dev/null 2>&1 &`;
    }

    const run = await sandbox.exec.command(fullCommand);

    return {
      stdout: run.stdout ?? run.result ?? '',
      stderr: run.stderr || '',
      exitCode: run.exitCode ?? 0,
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    const result = (error as any)?.result;
    if (result) {
      return {
        stdout: typeof result === 'string' ? result : result.output || '',
        stderr: typeof result === 'string' ? '' : result.error || '',
        exitCode: (error as any)?.exitCode ?? 1,
        durationMs: Date.now() - startTime,
      };
    }

    // No command result: the API call itself failed.
    throw Object.assign(new Error(`Upstash runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
}

/**
 * Create an Upstash Box provider instance using the factory pattern
 */
export const upstash = defineProvider<UpstashSandboxInstance, UpstashConfig>({
  name: 'upstash',
  sizes: upstashSizes,
  methods: {
    instances: {
      lifetime: upstashLifetime,
      // Collection operations (map to compute.sandbox.*)
      create: async (config: UpstashConfig, options?: CreateInstanceOptions) => {
        const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.UPSTASH_BOX_API_KEY) || '';

        if (!apiKey) {
          throw new Error(
            `Missing Upstash Box API key. Provide 'apiKey' in config or set UPSTASH_BOX_API_KEY environment variable.`
          );
        }

        // The SDK's `timeout` is its HTTP request deadline, not a lifetime, so
        // only the configured one goes there; the SDK defaults it to 600000.
        const timeout = config.timeout;
        const optRuntime = (options as any)?.runtime as string | undefined;
        const ephemeral = options?.ephemeral;
        // Only an ephemeral box has a lifetime: `ttl` seconds, at most 3 days.
        // A full box has none, so a create `timeout` doesn't reach it.
        const nativeTtl = (options as any)?.ttl as number | undefined;
        const ttl = ephemeral === true ? nativeTtl ?? ephemeralTtlSeconds(options?.timeout) : undefined;
        const keepAlive = keepAliveFor(options?.timeout, (options as any)?.keepAlive);

        try {
          let box: UpstashSandboxInstance;

          if (options?.snapshotId) {
            const runtime = (optRuntime ?? config.runtime ?? 'node') as any;

            if (ephemeral === true) {
              // Restore lightweight ephemeral box from snapshot
              box = await EphemeralBox.fromSnapshot(options.snapshotId, {
                apiKey,
                runtime,
                timeout,
                ttl,
                size: (options as any)?.size,
                env: options?.envs,
              });
            } else {
              // Restore full box from snapshot
              box = await Box.fromSnapshot(options.snapshotId, {
                apiKey,
                runtime,
                timeout,
                size: (options as any)?.size,
                env: options?.envs,
                ...keepAlive,
              } as Parameters<typeof Box.fromSnapshot>[1]);
            }
          } else if (ephemeral !== true) {
            // Destructure known ComputeSDK fields, collect the rest for passthrough
            const {
              timeout: _timeout,
              envs,
              name: _name,
              metadata: _metadata,
              templateId: _templateId,
              snapshotId: _snapshotId,
              sandboxId: _sandboxId,
              namespace: _namespace,
              directory: _directory,
              ...providerOptions
            } = options || {};

            // Create new full box
            box = await Box.create({
              apiKey,
              runtime: (optRuntime ?? config.runtime ?? 'node') as any,
              timeout,
              env: envs,
              ...providerOptions,
              ...keepAlive,
            } as Parameters<typeof Box.create>[0]);
          } else {
            // create lightweight ephemeral box (exec + files only, instant ready)
            const ephemeralBox = await EphemeralBox.create({
              apiKey,
              runtime: (optRuntime ?? config.runtime ?? 'node') as any,
              timeout,
              ttl,
              size: (options as any)?.size,
              env: options?.envs,
            });
            box = ephemeralBox;
          }

          return { instance: box, instanceId: box.id,
          };
        } catch (error) {
          if (error instanceof Error) {
            if (error.message.includes('unauthorized') || error.message.includes('API key') || error.message.includes('401')) {
              throw new Error(
                `Upstash authentication failed. Please check your UPSTASH_BOX_API_KEY environment variable.`
              );
            }
            if (error.message.includes('quota') || error.message.includes('limit')) {
              throw new Error(
                `Upstash quota exceeded. Please check your usage at https://console.upstash.com/`
              );
            }
          }
          throw new Error(
            `Failed to create Upstash box: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      },

      getById: async (config: UpstashConfig, sandboxId: string) => {
        const apiKey = config.apiKey || process.env.UPSTASH_BOX_API_KEY!;

        try {
          const box = await Box.get(sandboxId, { apiKey });

          return { instance: box, instanceId: box.id,
          };
        } catch (error) {
          return null;
        }
      },

      list: async (config: UpstashConfig) => {
        const apiKey = config.apiKey || process.env.UPSTASH_BOX_API_KEY!;

        try {
          const boxes = await Box.list({ apiKey });
          return boxes.map((boxData: any) => ({ instance: boxData, instanceId: boxData.id,
          }));
        } catch (error) {
          return [];
        }
      },

      destroy: async (config: UpstashConfig, sandboxId: string) => {
        const apiKey = config.apiKey || process.env.UPSTASH_BOX_API_KEY!;

        try {
          const box = await Box.get(sandboxId, { apiKey });
          await box.delete();
        } catch (error) {
          // Box might already be destroyed or doesn't exist
        }
      },

      // Instance operations

      runCommand: async (sandbox: UpstashSandboxInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        // Upstash exec takes no timeout, and one `exec.command` request is cut
        // off by the SDK's request timeout (600 s default) and Node fetch's 300 s
        // headers timeout. So every foreground command runs as a shell job read
        // in short requests: only the caller's timeout kills it (exit 124);
        // untimed, nothing does.
        if (!options?.background) {
          return runCommandViaShell((cmd, opts) => runPlain(sandbox, cmd, opts), command, options ?? {});
        }
        return runPlain(sandbox, command, options);
      },

      getInfo: async (sandbox: UpstashSandboxInstance): Promise<InstanceInfo> => {
        const { status } = await sandbox.getStatus();

        const universalStatus: InstanceInfo['status'] =
          (status === 'creating' || status === 'idle' || status === 'running') ? 'running' :
            status === 'error' ? 'error' :
              'stopped';

        return {
          id: sandbox.id,
          provider: 'upstash',
          status: universalStatus,
          createdAt: new Date(),
          // An ephemeral box's remaining TTL; a full box has no lifetime (0).
          timeout: isEphemeralSandboxInstance(sandbox) ? Math.max(0, sandbox.expiresAt * 1000 - Date.now()) : 0,
          metadata: {
            upstashBoxId: sandbox.id,
            upstashStatus: status,
          },
        };
      },

      getUrl: async (sandbox: UpstashSandboxInstance, options: { port: number; protocol?: string }): Promise<string> => {
        if (isEphemeralSandboxInstance(sandbox)) {
          throw new Error(
            'Preview URLs are not supported on ephemeral boxes. Use ephemeral: false to create a full box with preview support.'
          );
        }

        try {
          const preview = await sandbox.getPreviewUrl(options.port);
          return preview.url;
        } catch (error) {
          throw new Error(
            `Failed to get Upstash preview URL for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      },

      // Filesystem methods - Upstash Box has full filesystem support
      filesystem: {
        readFile: async (sandbox: UpstashSandboxInstance, path: string): Promise<string> => {
          return await readFileNative(sandbox, resolvePath(sandbox, path));
        },

        writeFile: async (sandbox: UpstashSandboxInstance, path: string, content: string): Promise<void> => {
          const data = Buffer.from(content, 'utf8');
          if (data.length > FILE_CHUNK_BYTES) {
            await writeFileChunked(sandbox, resolvePath(sandbox, path), data);
            return;
          }
          await sandbox.files.write({ path: resolvePath(sandbox, path), content });
        },

        mkdir: async (sandbox: UpstashSandboxInstance, path: string): Promise<void> => {
          await sandbox.exec.command(`mkdir -p "${escapeShellArg(resolvePath(sandbox, path))}"`);
        },

        readdir: async (sandbox: UpstashSandboxInstance, path: string): Promise<FileEntry[]> => {
          const entries = await sandbox.files.list(resolvePath(sandbox, path));

          return entries.map((entry: any) => ({
            name: entry.name,
            type: entry.is_dir ? 'directory' as const : 'file' as const,
            size: entry.size || 0,
            modified: new Date(entry.mod_time || Date.now()),
          }));
        },

        exists: async (sandbox: UpstashSandboxInstance, path: string): Promise<boolean> => {
          try {
            const run = await sandbox.exec.command(`test -e "${escapeShellArg(resolvePath(sandbox, path))}" && echo "exists" || echo "not_found"`);
            return (run.stdout ?? run.result ?? '').trim() === 'exists';
          } catch {
            return false;
          }
        },

        remove: async (sandbox: UpstashSandboxInstance, path: string): Promise<void> => {
          await sandbox.exec.command(`rm -rf "${escapeShellArg(resolvePath(sandbox, path))}"`);
        },
      },

      // Native pause releases compute; a paused box also resumes on its next exec or file call.
      pause: async (sandbox: UpstashSandboxInstance): Promise<void> => {
        if (isEphemeralSandboxInstance(sandbox)) {
          throw new Error('Ephemeral Upstash boxes cannot be paused. Create the box with ephemeral: false.');
        }
        await sandbox.pause();
      },

      resume: async (sandbox: UpstashSandboxInstance): Promise<void> => {
        if (isEphemeralSandboxInstance(sandbox)) {
          throw new Error('Ephemeral Upstash boxes cannot be paused or resumed. Create the box with ephemeral: false.');
        }
        await sandbox.resume();
      },

      // Files survive except on tmpfs mounts (/var/tmp, /var/cache, /var/log, /root, /run, /dev/shm); running processes do not.
      pauseCapabilities: upstashPauseCapabilities,

      // Provider-specific typed getInstance method
      getInstance: (sandbox: UpstashSandboxInstance): UpstashSandboxInstance => {
        return sandbox;
      },
    },

    snapshot: {
      // Restores keep the root filesystem, except tmpfs mounts (/var/tmp, /var/cache, /var/log, /root, /run, /dev/shm).
      capabilities: { scope: 'rootfs', memory: false, destroysSource: false },

      create: async (config: UpstashConfig, sandboxId: string, options?: { name?: string }) => {
        const apiKey = config.apiKey || process.env.UPSTASH_BOX_API_KEY!;

        try {
          const box = await Box.get(sandboxId, { apiKey });
          const snapshot = await box.snapshot({
            name: options?.name || `snapshot-${Date.now()}`,
          });

          return {
            id: snapshot.id,
            provider: 'upstash',
            createdAt: new Date(snapshot.created_at * 1000),
            metadata: {
              name: snapshot.name,
              boxId: snapshot.box_id,
              sizeBytes: snapshot.size_bytes,
              status: snapshot.status,
            },
          };
        } catch (error) {
          throw new Error(`Failed to create Upstash snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      list: async (_config: UpstashConfig) => {
        return [];
      },

      delete: async (config: UpstashConfig, snapshotId: string) => {
        const apiKey = config.apiKey || process.env.UPSTASH_BOX_API_KEY!;
        const result = await Box.deleteSnapshots({ apiKey, snapshotIds: [snapshotId] });
        if (result && typeof result === 'object' && 'failed' in result && Number((result as any).failed) > 0) {
          throw new Error(`Failed to delete Upstash snapshot ${snapshotId}`);
        }
      },
    },

    template: {
      create: async (_config: UpstashConfig, _options: { name: string }) => {
        throw new Error(
          'Upstash Box does not support template creation directly. Use snapshot.create() to save a box state, then Box.fromSnapshot() to restore from it.'
        );
      },

      list: async (_config: UpstashConfig) => {
        return [];
      },

      delete: async (_config: UpstashConfig, _templateId: string) => {
        // No-op - Upstash uses snapshots instead of templates
      },
    },
  },
});

// Export Upstash Box type for explicit typing
export type { Box as UpstashBox } from '@upstash/box';
