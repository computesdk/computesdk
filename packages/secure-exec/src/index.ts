/**
 * Secure-Exec Provider
 *
 * Local sandbox provider using secure-exec's V8 isolates.
 * Provides isolated JavaScript execution with an in-memory filesystem.
 */

// secure-exec loads a native V8 binding at import time; it is imported in
// create() so the provider (and its declarations) load on any platform.
import type { NodeRuntime, VirtualFileSystem, CommandExecutor } from 'secure-exec';
import { spawn } from 'node:child_process';
import { nanoid } from 'nanoid';
import { defineProvider, TIMEOUT_EXIT_CODE } from '@computesdk/provider';

import type {
  CommandResult,
  InstanceInfo,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
} from '@computesdk/provider';

export interface SecureExecConfig {
  /** Memory cap for the V8 isolate in MB. Default: 128 */
  memoryLimitMb?: number;
  /**
   * Isolate time budget per exec call in ms. secure-exec enforces it as a
   * wall-clock deadline that ends the whole `runCommand` (including a command
   * still running), so it is unset by default: commands run until they finish
   * or reach their own `timeout`.
   */
  cpuTimeLimitMs?: number;
  /** Allowlist of commands sandboxed code can spawn. Default: all allowed */
  allowedCommands?: string[];
}

export interface SecureExecInstance {
  runtime: NodeRuntime;
  fs: VirtualFileSystem;
  sandboxId: string;
  /** Per-command kill deadline, read by the host command executor. */
  commands: CommandDeadline;
}

/**
 * The running `runCommand`'s timeout. The isolate's `spawnSync` bridge has no
 * `timeout` option, so the host executor arms the kill itself; `runCommand`
 * calls on one instance run one at a time so the deadline belongs to one call.
 */
interface CommandDeadline {
  timeoutMs?: number;
  timedOut: boolean;
  queue: Promise<unknown>;
}

function buildCommandExecutor(commands: CommandDeadline, allowedCommands?: string[]): CommandExecutor {
  return {
    spawn(command, args, options) {
      if (allowedCommands && !allowedCommands.includes(command)) {
        throw new Error(`Command not in allowlist: ${command}`);
      }
      const child = spawn(command, args, {
        cwd: options.cwd === '/root' ? process.cwd() : options.cwd,
        env: { ...process.env, ...(options.env ?? {}) } as Record<string, string>,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Own process group, so a timeout kills the whole command tree (and the
        // pipes close) rather than only the outer shell.
        detached: true,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (commands.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          commands.timedOut = true;
          try {
            if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }, commands.timeoutMs);
        child.once('close', () => clearTimeout(timer));
      }
      child.stdout.on('data', (chunk: Buffer) => options.onStdout?.(new Uint8Array(chunk)));
      child.stderr.on('data', (chunk: Buffer) => options.onStderr?.(new Uint8Array(chunk)));
      return {
        writeStdin: (data) => { child.stdin.write(data); },
        closeStdin: () => { child.stdin.end(); },
        kill: (signal) => { child.kill(signal); },
        wait: () =>
          new Promise<number>((resolve) => {
            child.once('close', (code) => resolve(code ?? 1));
          }),
      };
    },
  };
}

function captureStdio() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const onStdio = (event: { channel: 'stdout' | 'stderr'; message: string }) => {
    if (event.channel === 'stdout') stdout.push(event.message);
    else stderr.push(event.message);
  };
  return { stdout, stderr, onStdio };
}

async function execCommand(
  instance: SecureExecInstance,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startTime = Date.now();
  const { stdout, stderr, onStdio } = captureStdio();
  let fullCommand = command;
  if (options?.env && Object.keys(options.env).length > 0) {
    const envPrefix = Object.entries(options.env)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join(' ');
    fullCommand = `${envPrefix} ${fullCommand}`;
  }
  if (options?.cwd) fullCommand = `cd ${JSON.stringify(options.cwd)} && ${fullCommand}`;
  if (options?.background) fullCommand = `nohup ${fullCommand} > /dev/null 2>&1 &`;
  // Only a caller's timeout arms a kill; none means the command runs to completion.
  instance.commands.timeoutMs = options?.timeout && options.timeout > 0 ? options.timeout : undefined;
  instance.commands.timedOut = false;
  try {
    const result = await instance.runtime.exec(
      `
      const { spawnSync } = require('child_process');
      const r = spawnSync('sh', ['-c', ${JSON.stringify(fullCommand)}], { encoding: 'utf8' });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      process.exit(r.status ?? 1);
      `,
      { onStdio },
    );
    const exitCode = instance.commands.timedOut ? TIMEOUT_EXIT_CODE : result.code;
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode, durationMs: Date.now() - startTime };
  } catch (error) {
    if (instance.commands.timedOut) {
      return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startTime };
    }
    return { stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: 127, durationMs: Date.now() - startTime };
  } finally {
    instance.commands.timeoutMs = undefined;
  }
}

export const secureExec = defineProvider<SecureExecInstance, SecureExecConfig>({
  name: 'secure-exec',
  methods: {
    instances: {
      create: async (config: SecureExecConfig, options?: CreateInstanceOptions) => {
        // No lifetime: the isolate lives in this process until destroyed, so
        // `options.timeout` has nothing to map to (the platform enforces it).
        let secureExecModule: typeof import('secure-exec');
        try {
          secureExecModule = await import('secure-exec');
        } catch (error) {
          throw new Error(
            `secure-exec could not load its native V8 runtime on ${process.platform}-${process.arch}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const {
          NodeRuntime,
          createNodeDriver,
          createNodeRuntimeDriverFactory,
          createNodeV8Runtime,
          createInMemoryFileSystem,
          allowAllFs,
          allowAllChildProcess,
        } = secureExecModule;
        const fs = createInMemoryFileSystem();
        const commands: CommandDeadline = { timedOut: false, queue: Promise.resolve() };
        let v8Runtime;
        try {
          v8Runtime = await createNodeV8Runtime();
        } catch (error) {
          throw new Error(
            `secure-exec requires the V8 runtime binary (secure-exec-v8) which is currently only available for linux-x64. ` +
            `Your platform: ${process.platform}-${process.arch}. ` +
            `Original error: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const runtime = new NodeRuntime({
          systemDriver: createNodeDriver({
            filesystem: fs,
            commandExecutor: buildCommandExecutor(commands, config.allowedCommands),
            permissions: { ...allowAllFs, ...allowAllChildProcess },
            processConfig: { cwd: '/workspace', env: options?.envs ?? {} },
          }),
          runtimeDriverFactory: createNodeRuntimeDriverFactory({ v8Runtime }),
          memoryLimit: config.memoryLimitMb ?? 128,
          cpuTimeLimitMs: config.cpuTimeLimitMs,
        });
        await fs.mkdir('/workspace');
        const sandboxId = `secureexec_${nanoid(10)}`;
        return { instance: { runtime, fs, sandboxId, commands }, instanceId: sandboxId };
      },

      // A local isolate: nothing ends it but destroy() or this process exiting.
      lifetime: { unbounded: true },

      getById: async (_config: SecureExecConfig, _sandboxId: string) => null,
      list: async (_config: SecureExecConfig) => [],
      destroy: async (_config: SecureExecConfig, _sandboxId: string) => {},

      runCommand: async (
        instance: SecureExecInstance,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        const run = instance.commands.queue.then(() => execCommand(instance, command, options));
        instance.commands.queue = run.catch(() => undefined);
        return run;
      },

      getInfo: async (instance: SecureExecInstance): Promise<InstanceInfo> => ({
        id: instance.sandboxId,
        provider: 'secure-exec',
        status: 'running',
        createdAt: new Date(),
        timeout: 0,
        metadata: { local: true },
      }),

      getUrl: async (
        _instance: SecureExecInstance,
        _options: { port: number; protocol?: string },
      ): Promise<string> => {
        throw new Error('getUrl is not supported by secure-exec provider.');
      },

      filesystem: {
        readFile: async ({ fs }: SecureExecInstance, path: string, _runCommand: unknown): Promise<string> =>
          fs.readTextFile(path),
        writeFile: async ({ fs }: SecureExecInstance, path: string, content: string, _runCommand: unknown): Promise<void> =>
          fs.writeFile(path, content),
        mkdir: async ({ fs }: SecureExecInstance, path: string, _runCommand: unknown): Promise<void> =>
          fs.mkdir(path),
        readdir: async ({ fs }: SecureExecInstance, path: string, _runCommand: unknown): Promise<FileEntry[]> => {
          const entries = await fs.readDirWithTypes(path);
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.isDirectory ? ('directory' as const) : ('file' as const),
            path: `${path}/${entry.name}`.replace(/\/+/g, '/'),
            isDirectory: entry.isDirectory,
            size: 0,
            lastModified: new Date(),
          }));
        },
        exists: async ({ fs }: SecureExecInstance, path: string, _runCommand: unknown): Promise<boolean> =>
          fs.exists(path),
        remove: async ({ fs }: SecureExecInstance, path: string, _runCommand: unknown): Promise<void> => {
          try { await fs.removeFile(path); } catch { await fs.removeDir(path); }
        },
      },

      getInstance: (instance: SecureExecInstance): SecureExecInstance => instance,
    },
  },
});

export type { NodeRuntime as SecureExecRuntime } from 'secure-exec';
