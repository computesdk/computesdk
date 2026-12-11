/// <reference types="node" />
/**
 * Tensorlake Provider - SDK-based Implementation
 *
 * Stateful MicroVM sandboxes for agentic applications and LLM-generated code execution.
 * Uses the official tensorlake npm SDK (0.5.7).
 */

import {
  FilesystemClient,
  FilesystemNotFoundError,
  OutputMode,
  Sandbox,
  SandboxClient,
  SandboxStatus,
} from "tensorlake";
import type {
  CreateAndConnectOptions,
  FileSystemMount,
  SandboxClientOptions,
  SandboxInfo,
} from "tensorlake";
import {
  InstanceSizeError,
  defineProvider,
  instanceSizeMemoryFloorMiB,
  isUnifiedVolumeMounts,
  resolveVolumeRef,
  withVolumeSettle,
} from "@computesdk/provider";
import { streamTensorlakeCommand } from "./streaming";
import type {
  CodeResult,
  CommandResult,
  SandboxInfo as ComputeSandboxInfo,
  CreateInstanceOptions,
  CreateVolumeOptions,
  FileEntry,
  ListVolumesOptions,
  RunCommandOptions,
  Volume,
} from "@computesdk/provider";

export interface TensorlakeConfig {
  /** Tensorlake API key — falls back to TENSORLAKE_API_KEY environment variable */
  apiKey?: string;
  /** Override for the management API base URL */
  apiUrl?: string;
  /** Override for the sandbox proxy URL */
  proxyUrl?: string;
  /** Default container image for new sandboxes (default: ubuntu-minimal) */
  image?: string;
  /** Default timeout in milliseconds for sandboxes */
  timeout?: number;
}

export interface TensorlakeSandboxContext {
  config: TensorlakeConfig;
  /** Connected SDK Sandbox instance — used for all proxy operations */
  sandbox: InstanceType<typeof Sandbox>;
}

type CommandRunner = (
  ctx: TensorlakeSandboxContext,
  command: string,
  options?: RunCommandOptions,
) => Promise<CommandResult>;

const FALLBACK_WORKDIR = "/";

/** Cached workdir probes. Relative filesystem paths resolve against the cwd a
 *  `runCommand` exec would use when it's writable — Tensorlake's default cwd
 *  is "/", which isn't — falling back to a writable `$HOME`, then `/tmp`. */
const workdirs = new WeakMap<TensorlakeSandboxContext, Promise<string>>();

const WORKDIR_PROBE =
  'for d in "$(pwd)" "$HOME" /tmp; do [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ] && printf %s "$d" && break; done';

// A probe can race the sandbox's exec endpoint coming up right after
// create() returns — retry a few times before accepting the "/" fallback,
// which would send every relative command to an unwritable cwd.
async function probeWorkdir(
  ctx: TensorlakeSandboxContext,
  runCommand: CommandRunner,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const result = await runCommand(ctx, WORKDIR_PROBE);
    const dir = result.stdout.trim();
    if (result.exitCode === 0 && dir.startsWith("/")) return dir;
    if (attempt >= 3) return "";
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
}

function workdirOf(
  ctx: TensorlakeSandboxContext,
  runCommand: CommandRunner,
): Promise<string> {
  let probe = workdirs.get(ctx);
  if (!probe) {
    probe = probeWorkdir(ctx, runCommand).then((dir) => {
      if (dir) return dir;
      // runCommand reports exec failures as results, not rejections, so a
      // failed probe must not pin the workdir to the fallback forever —
      // evict and let the next filesystem op probe again.
      workdirs.delete(ctx);
      return FALLBACK_WORKDIR;
    });
    workdirs.set(ctx, probe);
    probe.catch(() => workdirs.delete(ctx));
  }
  return probe;
}

/** `ctx.sandbox.run("sh", …)` honoring exactly the options given — no
 *  writable-workdir defaulting. `workdirOf`'s probe must run through this
 *  and not the public `runCommand`: probing through the cwd-defaulting
 *  runner would await the probe it is itself part of. */
async function runBare(
  ctx: TensorlakeSandboxContext,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  return await runSh(ctx, command, options?.cwd, options);
}

/** Foreground `sh -c` run. A timed run goes through the process API with a
 *  client-side deadline instead of `run({ timeout })`: Tensorlake enforces
 *  that server-side timeout by killing everything the command spawned, even
 *  after the shell has exited, so `nohup … &` / `setsid` launchers would see
 *  their detached children die when the deadline passes. */
async function runSh(
  ctx: TensorlakeSandboxContext,
  command: string,
  workingDir: string | undefined,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  if (options?.timeout !== undefined) {
    return await streamTensorlakeCommand(ctx.sandbox, command, {
      ...(options.env && { env: options.env }),
      ...(workingDir && { cwd: workingDir }),
      timeout: options.timeout,
    });
  }
  const startTime = Date.now();
  try {
    const result = await ctx.sandbox.run("sh", {
      args: ["-c", command],
      ...(options?.env &&
        Object.keys(options.env).length > 0 && { env: options.env }),
      ...(workingDir && { workingDir }),
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode ?? 0,
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    return {
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: 127,
      durationMs: Date.now() - startTime,
    };
  }
}

/** Join `path` onto the sandbox workdir. Absolute paths pass through and skip
 *  the probe; empty and `.` segments are dropped; `..` segments are preserved
 *  for the sandbox filesystem to resolve physically — collapsing them
 *  lexically would mis-resolve when a preceding component is a symlink. */
async function resolveSandboxPath(
  ctx: TensorlakeSandboxContext,
  path: string,
): Promise<string> {
  const combined = path.startsWith("/")
    ? path
    : `${await workdirOf(ctx, runBare)}/${path}`;
  const segments: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/** Root disk pinned for standard sizes: Tensorlake's default and minimum. */
const SIZE_DISK_MIB = 10240;
/** Per-sandbox RAM cap, as Tensorlake lists it; xl (16384 MiB) runs just below its profile. */
const MAX_MEMORY_MIB = 16000;
const RAM_CAP_NOTE = "Tensorlake caps sandbox RAM at 16000 MB";

function resolveAuth(config: TensorlakeConfig): {
  apiKey: string;
  apiUrl?: string;
} {
  const apiKey =
    config.apiKey ||
    (typeof process !== "undefined" && process.env?.TENSORLAKE_API_KEY) ||
    "";
  if (!apiKey) {
    throw new Error(
      `Missing Tensorlake API key. Provide 'apiKey' in config or set TENSORLAKE_API_KEY environment variable. ` +
        `Get your API key from https://app.tensorlake.ai`,
    );
  }
  const apiUrl =
    config.apiUrl ||
    (typeof process !== "undefined" && process.env?.TENSORLAKE_API_URL) ||
    undefined;
  return { apiKey, apiUrl };
}

function filesystemClient(config: TensorlakeConfig): FilesystemClient {
  const { apiKey, apiUrl } = resolveAuth(config);
  return new FilesystemClient({ apiKey, apiUrl });
}

function isFilesystemNotFound(error: unknown): boolean {
  return (
    error instanceof FilesystemNotFoundError ||
    (error instanceof Error && error.name === "FilesystemNotFoundError")
  );
}

function isSandboxNotFound(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "SandboxNotFoundError") ||
    (typeof error === "object" &&
      error !== null &&
      (error as { statusCode?: unknown }).statusCode === 404)
  );
}

function resolveFileSystemId(volume: string | Volume): string {
  const ref = resolveVolumeRef(volume);
  const id = ref.name ?? ref.id;
  if (!id) {
    throw new Error("Tensorlake volume reference requires a name or id");
  }
  return id;
}

const MOUNT_SETTLE_POLLS = 150; // 150 * 0.2s = 30s

function normalizeMountPath(path: string): string {
  return `/${path.split("/").filter((s) => s && s !== ".").join("/")}`;
}

/** Tensorlake applies runtime attach/detach asynchronously on the dataplane;
 *  wait until the guest mount table reflects the change before returning. */
async function waitForMountState(
  ctx: TensorlakeSandboxContext,
  mountPath: string,
  expectedMounted: boolean,
): Promise<void> {
  const normalized = normalizeMountPath(mountPath);
  const check = expectedMounted
    ? 'mountpoint -q "$1" 2>/dev/null || grep -qsF " $1 " /proc/mounts'
    : '! mountpoint -q "$1" 2>/dev/null && ! grep -qsF " $1 " /proc/mounts';
  const script = `i=0; while [ "$i" -lt ${MOUNT_SETTLE_POLLS} ]; do ${check} && exit 0; sleep 0.2; i=$((i+1)); done; exit 1`;
  const result = await ctx.sandbox.run("sh", {
    args: ["-c", script, "_", normalized],
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `Tensorlake volume ${expectedMounted ? "mount" : "unmount"} at ${normalized} did not settle`,
    );
  }
}

export const tensorlake = defineProvider<
  TensorlakeSandboxContext,
  TensorlakeConfig
>({
  name: "tensorlake",
  // Tensorlake takes arbitrary whole-vCPU `cpus` and `memoryMb` (1024–8192
  // MiB per vCPU, at most 16000 MB per sandbox) plus `diskMb`, so xs–lg boot
  // their exact profile and xl boots 8 vCPU / 16000 MB, all with a 10240 MiB disk.
  sizes: (_config, profile, options) => {
    for (const field of ["diskMb", "ephemeralDiskMb"] as const) {
      if (options?.[field] !== undefined) {
        throw new InstanceSizeError("conflict", `cannot combine sizeClass with ${field}`);
      }
    }
    if (options?.snapshotId) {
      return {
        status: "unsupported",
        reason: "A Tensorlake memory snapshot restore keeps the snapshot's CPU and memory; standard sizes apply to fresh creates only.",
      };
    }
    // The RAM cap applies to every class; a capped class is still offered while
    // its RAM stays within the standard 10% memory tolerance (xl: 16000 of 16384).
    if (Math.min(profile.memoryMiB, MAX_MEMORY_MIB) < instanceSizeMemoryFloorMiB(profile)) {
      return {
        status: "unsupported",
        reason: `${RAM_CAP_NOTE}; ${profile.sizeClass} needs ${profile.memoryMiB} MiB.`,
      };
    }
    const memoryMiB = Math.min(profile.memoryMiB, MAX_MEMORY_MIB);
    return {
      status: "supported",
      nativeOptions: { cpus: profile.vcpus, memoryMb: memoryMiB, diskMb: SIZE_DISK_MIB },
      resolved: { vcpus: profile.vcpus, memoryMiB, diskMiB: SIZE_DISK_MIB },
      ...(memoryMiB < profile.memoryMiB ? { belowStandard: RAM_CAP_NOTE } : {}),
    };
  },
  methods: {
    instances: {
      create: async (
        config: TensorlakeConfig,
        options?: CreateInstanceOptions,
      ) => {
        const { apiKey, apiUrl } = resolveAuth(config);
        const image = options?.image || config.image;
        const timeoutMs = options?.timeout ?? config.timeout;
        const timeoutSecs = timeoutMs ? Math.ceil(timeoutMs / 1000) : undefined;
        // `diskMb` is the SDK's create-option name; `ephemeralDiskMb` is kept
        // as an alias for existing callers.
        const diskMb = options?.diskMb ?? options?.ephemeralDiskMb;
        // Only named sandboxes can be suspended, and names are fixed at
        // create, so `ephemeral: false` asks for a generated unique name.
        const name =
          options?.name ??
          (options?.ephemeral === false
            ? `computesdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
            : undefined);

        const unifiedVolumes = isUnifiedVolumeMounts(options?.volumes)
          ? options.volumes
          : undefined;
        const nativeFileSystems = (
          options as { fileSystems?: FileSystemMount[] } | undefined
        )?.fileSystems;
        const fileSystems: FileSystemMount[] | undefined = unifiedVolumes
          ? [
              ...(nativeFileSystems ?? []),
              ...unifiedVolumes.map((m) => ({
                fileSystemId: resolveFileSystemId(m.volume),
                mountPath: m.mountPath,
                ...(m.readOnly ? { readOnly: true } : {}),
              })),
            ]
          : nativeFileSystems;

        const params: CreateAndConnectOptions & Partial<SandboxClientOptions> = {
          ...(image && { image }),
          ...(timeoutSecs && { timeoutSecs }),
          ...(options?.cpus && { cpus: options.cpus }),
          ...(options?.memoryMb && { memoryMb: options.memoryMb }),
          ...(diskMb && { diskMb }),
          ...(name && { name }),
          ...(options?.snapshotId && { snapshotId: options.snapshotId }),
          ...(fileSystems && fileSystems.length > 0 && { fileSystems }),
          proxyUrl: config.proxyUrl,
          apiKey,
          apiUrl,
        };

        // terminate() resolves before the project's quota slot is released,
        // so a destroy→create cycle can hit "reached its quota" even though
        // nothing is still running — retry briefly to ride out the async
        // slot release.
        const startTime = Date.now();
        const quotaDeadline = startTime + 30_000;
        let lastError: unknown;
        for (let attempt = 0; ; attempt++) {
          try {
            const instance = await Sandbox.create(params);
            const sandbox: TensorlakeSandboxContext = {
              config,
              sandbox: instance,
            };
            const durationMs = Date.now() - startTime;
            return { instance: sandbox, instanceId: instance.sandboxId,
              durationMs,
            };
          } catch (error) {
            lastError = error;
            const message =
              error instanceof Error ? error.message : String(error);
            if (!message.includes("reached its quota") || Date.now() >= quotaDeadline) {
              break;
            }
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(1000 * (attempt + 1), 3000)),
            );
          }
        }
        const error = lastError;
        if (error instanceof Error && error.message.includes("401")) {
          throw new Error(
            `Tensorlake authentication failed. Please check your TENSORLAKE_API_KEY. ` +
              `Get your API key from https://app.tensorlake.ai`,
          );
        }
        throw new Error(
          `Failed to create Tensorlake sandbox: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      },

      getById: async (config: TensorlakeConfig, sandboxId: string) => {
        try {
          const { apiKey, apiUrl } = resolveAuth(config);
          const sandbox = await Sandbox.connect({
            sandboxId,
            proxyUrl: config.proxyUrl,
            apiKey,
            apiUrl,
          });
          // `Sandbox.connect` is lazy and does not verify the sandbox exists,
          // so read its status before handing the handle back.
          const status = await sandbox.status();
          if (status === SandboxStatus.TERMINATED) return null;
          const ctx: TensorlakeSandboxContext = {
            config,
            sandbox,
          };
          return { instance: ctx, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (isSandboxNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config: TensorlakeConfig) => {
        const { apiKey, apiUrl } = resolveAuth(config);
        const sandboxes = await Sandbox.list({ apiKey, apiUrl });
        return Promise.all(
          sandboxes.map(async (s) => {
            const sandbox = await Sandbox.connect({
              sandboxId: s.sandboxId,
              proxyUrl: config.proxyUrl,
              routingHint: s.routingHint,
              apiKey,
              apiUrl,
            });
            return {
              instance: {
                sandboxId: s.sandboxId,
                config,
                sandbox,
              } as TensorlakeSandboxContext,
              instanceId: s.sandboxId,
            };
          }),
        );
      },

      destroy: async (config: TensorlakeConfig, sandboxId: string) => {
        const { apiKey, apiUrl } = resolveAuth(config);
        try {
          const sandbox = await Sandbox.connect({ sandboxId, apiKey, apiUrl });
          await sandbox.terminate();
        } catch {
          // Sandbox may already be terminated
        }
        // Each suspend leaves a `suspend-<id>-…` memory snapshot that outlives
        // the sandbox; drop those, but keep user checkpoints. List at project
        // level, since the sandbox itself is gone by now. A checkpoint that is
        // still settling can refuse deletion, so retry briefly until none remain.
        for (let attempt = 0; attempt < 5; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
          const leftover = await Sandbox.listSnapshots({ apiKey, apiUrl })
            .then((all) =>
              all.filter(
                (s) => s.snapshotId.startsWith(`suspend-${sandboxId}-`) && s.status !== "deleting",
              ),
            )
            .catch(() => undefined);
          if (leftover && leftover.length === 0) break;
          await Promise.all(
            (leftover ?? []).map((s) =>
              Sandbox.deleteSnapshot(s.snapshotId, { apiKey, apiUrl }).catch(() => {}),
            ),
          );
        }
      },

      runCommand: async (
        ctx: TensorlakeSandboxContext,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        const startTime = Date.now();

        // The sandbox's default cwd is "/", which isn't writable — relative
        // commands run from the same workdir filesystem paths resolve to.
        const workingDir = options?.cwd ?? (await workdirOf(ctx, runBare));

        if (options?.background) {
          try {
            await ctx.sandbox.startProcess("sh", {
              args: ["-c", command],
              stdoutMode: OutputMode.DISCARD,
              stderrMode: OutputMode.DISCARD,
              ...(options.env &&
                Object.keys(options.env).length > 0 && { env: options.env }),
              workingDir,
            });
          } catch (error) {
            return {
              stdout: "",
              stderr: error instanceof Error ? error.message : String(error),
              exitCode: 127,
              durationMs: Date.now() - startTime,
            };
          }
          return {
            stdout: "",
            stderr: "",
            exitCode: 0,
            durationMs: Date.now() - startTime,
          };
        }

        return await runSh(ctx, command, workingDir, options);
      },

      // Native streaming: `run()` returns a command's output only once it has
      // exited, so a long step would look dead until it finished. Following the
      // process instead delivers each line as it is written, and does it over
      // the management API rather than a port exposed on the sandbox.
      streamCommand: async (
        ctx: TensorlakeSandboxContext,
        command: string,
        options: RunCommandOptions,
      ): Promise<CommandResult> =>
        await streamTensorlakeCommand(ctx.sandbox, command, {
          ...options,
          cwd: options.cwd ?? (await workdirOf(ctx, runBare)),
        }),

      getInfo: async (
        ctx: TensorlakeSandboxContext,
      ): Promise<ComputeSandboxInfo> => {
        try {
          const info = await ctx.sandbox.info();
          return {
            id: ctx.sandbox.sandboxId,
            provider: "tensorlake",
            status:
              info.status === SandboxStatus.RUNNING ? "running" : "stopped",
            createdAt: info.createdAt || new Date(),
            timeout:
              info.timeoutSecs != null ? info.timeoutSecs * 1000 : 300_000,
            metadata: {},
          };
        } catch {
          return {
            id: ctx.sandbox.sandboxId,
            provider: "tensorlake",
            status: "running",
            createdAt: new Date(),
            timeout: 300_000,
            metadata: {},
          };
        }
      },

      getUrl: async (
        ctx: TensorlakeSandboxContext,
        options: { port: number; protocol?: string },
      ): Promise<string> => {
        const { port, protocol: optionsProtocol } = options;
        const protocol = optionsProtocol || "https";

        // Tensorlake's preview proxy only forwards ports registered in the
        // sandbox's `exposed_ports`, and serves them publicly only when
        // unauthenticated access is allowed — enable both before returning,
        // so the URL is usable immediately. This makes the port publicly
        // reachable to anyone who knows the URL.
        // `exposePorts` adds to the allowlist server-side, so concurrent
        // `getUrl` calls (across contexts and processes) can't clobber
        // each other's ports the way a read-modify-write `update()` would.
        const { apiKey, apiUrl } = resolveAuth(ctx.config);
        const client = SandboxClient.forCloud({ apiKey, apiUrl });
        try {
          await client.exposePorts(ctx.sandbox.sandboxId, [port], {
            allowUnauthenticatedAccess: true,
          });
        } finally {
          client.close();
        }

        // Preview URLs live on the sandbox proxy domain
        // (`<port>-<sandbox-id>.sandbox.tensorlake.ai`), which is the API
        // hostname with its `api.` prefix swapped for `sandbox.`.
        const apiHost = new URL(apiUrl ?? "https://api.tensorlake.ai").hostname;
        const proxyDomain = apiHost.startsWith("api.")
          ? `sandbox.${apiHost.slice(4)}`
          : apiHost;
        const subdomain =
          port === 443 || port === 80
            ? ctx.sandbox.sandboxId
            : `${port}-${ctx.sandbox.sandboxId}`;

        return `${protocol}://${subdomain}.${proxyDomain}`;
      },

      filesystem: {
        readFile: async (
          ctx: TensorlakeSandboxContext,
          path: string,
          _runCommand: CommandRunner,
        ): Promise<string> => {
          const resolved = await resolveSandboxPath(ctx, path);
          const bytes = await ctx.sandbox.readFile(resolved);
          return Buffer.from(bytes).toString("utf-8");
        },

        writeFile: async (
          ctx: TensorlakeSandboxContext,
          path: string,
          content: string,
          _runCommand: CommandRunner,
        ): Promise<void> => {
          const resolved = await resolveSandboxPath(ctx, path);
          await ctx.sandbox.writeFile(
            resolved,
            Buffer.from(content, "utf-8"),
          );
        },

        mkdir: async (
          ctx: TensorlakeSandboxContext,
          path: string,
          _runCommand: CommandRunner,
        ): Promise<void> => {
          const resolved = await resolveSandboxPath(ctx, path);
          const result = await ctx.sandbox.run("mkdir", {
            args: ["-p", resolved],
          });
          if (result.exitCode !== 0) {
            throw new Error(
              `Failed to create directory ${resolved}: ${result.stderr}`,
            );
          }
        },

        readdir: async (
          ctx: TensorlakeSandboxContext,
          path: string,
          _runCommand: CommandRunner,
        ): Promise<FileEntry[]> => {
          const resolved = await resolveSandboxPath(ctx, path);
          const response = await ctx.sandbox.listDirectory(resolved);
          return response.entries.map((e) => ({
            name: e.name,
            type: e.isDir ? ("directory" as const) : ("file" as const),
            size: e.size || 0,
            modified: e.modifiedAt ?? new Date(),
          }));
        },

        exists: async (
          ctx: TensorlakeSandboxContext,
          path: string,
          _runCommand: CommandRunner,
        ): Promise<boolean> => {
          const resolved = await resolveSandboxPath(ctx, path);
          try {
            await ctx.sandbox.readFile(resolved);
            return true;
          } catch {}
          try {
            await ctx.sandbox.listDirectory(resolved);
            return true;
          } catch {}
          return false;
        },

        remove: async (
          ctx: TensorlakeSandboxContext,
          path: string,
          _runCommand: CommandRunner,
        ): Promise<void> => {
          // An empty or dot-only path would resolve to the workdir itself —
          // refuse it rather than `rm -rf` the sandbox's whole cwd.
          if (path.split("/").every((s) => s === "" || s === ".")) {
            throw new Error(
              `remove: refusing ambiguous path: ${JSON.stringify(path)}`,
            );
          }
          const resolved = await resolveSandboxPath(ctx, path);
          try {
            await ctx.sandbox.deleteFile(resolved);
          } catch {
            // May be a directory — fall back to rm -rf
            const result = await ctx.sandbox.run("rm", {
              args: ["-rf", resolved],
            });
            if (result.exitCode !== 0) {
              throw new Error(
                `Failed to remove ${resolved}: ${result.stderr}`,
              );
            }
          }
        },
      },

      // Suspend keeps memory, running processes and the whole disk; the same
      // handle is usable again once resume() returns.
      pause: async (ctx: TensorlakeSandboxContext): Promise<void> => {
        await ctx.sandbox.suspend();
      },
      resume: async (ctx: TensorlakeSandboxContext): Promise<void> => {
        await ctx.sandbox.resume();
      },
      pauseCapabilities: { memory: true, createOptions: { ephemeral: false } },

      attachVolume: async (
        ctx: TensorlakeSandboxContext,
        volume: string | Volume,
        mountPath: string,
      ): Promise<void> => {
        const fileSystemId = resolveFileSystemId(volume);
        // Validate the filesystem exists before asking the dataplane to mount it;
        // a missing name is accepted by the API and then terminates the sandbox.
        await filesystemClient(ctx.config).get(fileSystemId);
        await ctx.sandbox.attachFileSystem(fileSystemId, mountPath);
        try {
          await waitForMountState(ctx, mountPath, true);
        } catch (error) {
          await ctx.sandbox.detachFileSystem(mountPath).catch(() => {});
          throw error;
        }
      },

      detachVolume: async (
        ctx: TensorlakeSandboxContext,
        volume: string | Volume,
        mountPath?: string,
      ): Promise<void> => {
        let targetPath = mountPath;
        if (!targetPath) {
          const target = resolveFileSystemId(volume);
          const mounted = await ctx.sandbox.listFileSystems();
          const matches = mounted.filter((m) => m.fileSystemId === target);
          if (matches.length > 1) {
            throw new Error(
              "Multiple matching Tensorlake mounts; provide mountPath to detach one.",
            );
          }
          targetPath = matches[0]?.mountPath;
        }
        if (!targetPath) return;
        await ctx.sandbox.detachFileSystem(targetPath);
        await waitForMountState(ctx, targetPath, false);
      },

      getInstance: (ctx: TensorlakeSandboxContext): TensorlakeSandboxContext =>
        ctx,
    },

    volume: {
      create: async (
        config: TensorlakeConfig,
        options: CreateVolumeOptions,
      ): Promise<Volume> => {
        const client = filesystemClient(config);
        const region =
          typeof options.region === "string" ? options.region : undefined;
        const fs = await client.create(
          options.name,
          region ? { region } : undefined,
        );
        return { id: fs.name, name: fs.name, native: fs };
      },

      get: async (
        config: TensorlakeConfig,
        idOrName: string,
      ): Promise<Volume | null> => {
        const client = filesystemClient(config);
        try {
          const fs = await client.get(idOrName);
          return { id: fs.name, name: fs.name, native: fs };
        } catch (error) {
          if (isFilesystemNotFound(error)) return null;
          throw error;
        }
      },

      list: async (
        config: TensorlakeConfig,
        options?: ListVolumesOptions,
      ): Promise<Volume[]> => {
        const client = filesystemClient(config);
        const all = (await client.list()).filter(
          (fs) => (fs.kind || "filesystem") === "filesystem",
        );
        const sliced =
          options?.limit !== undefined ? all.slice(0, options.limit) : all;
        return sliced.map((fs) => ({
          id: fs.name,
          name: fs.name,
          native: fs,
        }));
      },

      delete: async (
        config: TensorlakeConfig,
        idOrName: string,
      ): Promise<void> => {
        const client = filesystemClient(config);
        try {
          // Verify `idOrName` is a TLFS filesystem (not a Git repository) before
          // deleting: Tensorlake's delete endpoint accepts any repository kind.
          await client.get(idOrName);
          await withVolumeSettle(() => client.delete(idOrName));
        } catch (error) {
          if (!isFilesystemNotFound(error)) throw error;
        }
      },
    },

    snapshot: {
      // checkpoint() defaults to a filesystem checkpoint: the whole disk
      // (/tmp and $HOME included) is restored, processes are not, and the
      // source keeps running.
      capabilities: { scope: "rootfs", memory: false, destroysSource: false },
      create: async (
        config: TensorlakeConfig,
        sandboxId: string,
        options?: { name?: string },
      ) => {
        const { apiKey, apiUrl } = resolveAuth(config);
        const sandbox = await Sandbox.connect({ sandboxId, apiKey, apiUrl });
        const result = await sandbox.checkpoint();

        if (!result) {
          throw new Error(
            `Failed to create snapshot for sandbox '${sandboxId}': checkpoint() did not return a snapshot result.`,
          );
        }

        return {
          id: result.snapshotId,
          provider: "tensorlake",
          createdAt: new Date(),
          metadata: { name: options?.name },
        };
      },

      list: async (config: TensorlakeConfig) => {
        try {
          const { apiKey, apiUrl } = resolveAuth(config);
          return await Sandbox.listSnapshots({ apiKey, apiUrl });
        } catch {
          return [];
        }
      },

      delete: async (config: TensorlakeConfig, snapshotId: string) => {
        try {
          const { apiKey, apiUrl } = resolveAuth(config);
          await Sandbox.deleteSnapshot(snapshotId, { apiKey, apiUrl });
        } catch {
          // Ignore
        }
      },
    },
  },
});

export type { TensorlakeSandboxContext as TensorlakeSandbox };
