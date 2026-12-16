/**
 * just-bash Provider - Factory-based Implementation
 *
 * Local sandboxed bash execution using the just-bash package.
 */

import { Bash } from 'just-bash';
import type { BashOptions } from 'just-bash';
import { nanoid } from 'nanoid';
import { defineProvider, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  InstanceInfo,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
} from 'computesdk';

export interface JustBashConfig {
  python?: boolean;
  files?: BashOptions['files'];
  env?: Record<string, string>;
  cwd?: string;
  fs?: BashOptions['fs'];
  customCommands?: BashOptions['customCommands'];
  network?: BashOptions['network'];
}

interface JustBashSandbox {
  bash: Bash;
  id: string;
  createdAt: Date;
  config: JustBashConfig;
}

const activeSandboxes = new Map<string, JustBashSandbox>();

/**
 * A just-bash sandbox is an in-process interpreter (an object in this Node
 * process), so nothing ends it but `destroy` or the process exiting. A create's
 * `timeout` has no vendor field to map to and is ignored; the platform enforces it.
 */
const JUST_BASH_LIFETIME = { unbounded: true } as const;

const _provider = defineProvider<JustBashSandbox, JustBashConfig>({
  name: 'just-bash',
  methods: {
    instances: {
      create: async (config: JustBashConfig, options?: CreateInstanceOptions) => {
        const sandboxId = `just-bash-${nanoid(10)}`;
        const usePython = config.python ?? ((options as any)?.runtime === 'python');
        const bash = new Bash({
          files: config.files,
          env: { ...config.env, ...options?.envs },
          cwd: config.cwd || '/home/user',
          python: usePython,
          fs: config.fs,
          customCommands: config.customCommands,
          network: config.network,
        });
        const sandbox: JustBashSandbox = { bash, id: sandboxId, createdAt: new Date(), config: { ...config, python: usePython } };
        activeSandboxes.set(sandboxId, sandbox);
        return { instance: sandbox, instanceId: sandboxId };
      },

      getById: async (_config: JustBashConfig, sandboxId: string) => {
        const sandbox = activeSandboxes.get(sandboxId);
        if (!sandbox) return null;
        return { instance: sandbox, instanceId: sandboxId };
      },

      list: async (_config: JustBashConfig) =>
        Array.from(activeSandboxes.entries()).map(([sandboxId, sandbox]) => ({ instance: sandbox, instanceId: sandboxId })),

      destroy: async (_config: JustBashConfig, sandboxId: string) => {
        activeSandboxes.delete(sandboxId);
      },

      runCommand: async (sandbox: JustBashSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          const execOptions: { env?: Record<string, string>; cwd?: string } = {};
          if (options?.env && Object.keys(options.env).length > 0) execOptions.env = options.env;
          if (options?.cwd) execOptions.cwd = options.cwd;
          const run = sandbox.bash.exec(command, Object.keys(execOptions).length > 0 ? execOptions : undefined);
          // just-bash's exec takes no abort signal (Bash.d.ts ExecOptions), so a timeout can only
          // stop waiting: return 124 at the deadline and let the interpreter finish in the
          // background (its own `timeout` builtin does the same race). No timeout: no deadline.
          const timeoutMs = options?.timeout && options.timeout > 0 ? options.timeout : undefined;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const result = timeoutMs === undefined
            ? await run
            : await Promise.race([
                run,
                new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
              ]).finally(() => clearTimeout(timer));
          if (result === null) {
            run.catch(() => undefined);
            return { stdout: '', stderr: `Command timed out after ${timeoutMs}ms`, exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startTime };
          }
          return { stdout: result.stdout || '', stderr: result.stderr || '', exitCode: result.exitCode, durationMs: Date.now() - startTime };
        } catch (error) {
          return { stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: 127, durationMs: Date.now() - startTime };
        }
      },

      getInfo: async (sandbox: JustBashSandbox): Promise<InstanceInfo> => ({
        id: sandbox.id,
        provider: 'just-bash',
        status: 'running',
        createdAt: sandbox.createdAt,
        timeout: 0,
        metadata: { type: 'local', cwd: sandbox.bash.getCwd(), python: sandbox.config.python },
      }),

      getUrl: async (_sandbox: JustBashSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        throw new Error(`just-bash is a local sandbox without network capabilities. Cannot expose port ${options.port}.`);
      },

      filesystem: {
        readFile: async (sandbox: JustBashSandbox, path: string, _runCommand): Promise<string> =>
          sandbox.bash.readFile(path),
        writeFile: async (sandbox: JustBashSandbox, path: string, content: string, _runCommand): Promise<void> => {
          const parentDir = path.substring(0, path.lastIndexOf('/')) || '/';
          if (parentDir !== '/') await sandbox.bash.exec(`mkdir -p ${parentDir}`);
          await sandbox.bash.writeFile(path, content);
        },
        mkdir: async (sandbox: JustBashSandbox, path: string, _runCommand): Promise<void> => {
          const result = await sandbox.bash.exec(`mkdir -p ${path}`);
          if (result.exitCode !== 0) throw new Error(`Failed to create directory ${path}: ${result.stderr}`);
        },
        readdir: async (sandbox: JustBashSandbox, path: string, _runCommand): Promise<FileEntry[]> => {
          const result = await sandbox.bash.exec(`ls -la ${path}`);
          if (result.exitCode !== 0) throw new Error(`Failed to list directory ${path}: ${result.stderr}`);
          const entries: FileEntry[] = [];
          for (const line of result.stdout.trim().split('\n')) {
            if (!line || line.startsWith('total')) continue;
            const parts = line.split(/\s+/);
            if (parts.length < 9) continue;
            const name = parts.slice(8).join(' ');
            if (name === '.' || name === '..') continue;
            entries.push({ name, type: parts[0].startsWith('d') ? 'directory' as const : 'file' as const, size: parseInt(parts[4], 10) || 0, modified: new Date() });
          }
          return entries;
        },
        exists: async (sandbox: JustBashSandbox, path: string, _runCommand): Promise<boolean> => {
          const result = await sandbox.bash.exec(`test -f ${path} || test -d ${path}`);
          return result.exitCode === 0;
        },
        remove: async (sandbox: JustBashSandbox, path: string, _runCommand): Promise<void> => {
          const result = await sandbox.bash.exec(`rm -rf ${path}`);
          if (result.exitCode !== 0) throw new Error(`Failed to remove ${path}: ${result.stderr}`);
        },
      },

      getInstance: (sandbox: JustBashSandbox): JustBashSandbox => sandbox,

      lifetime: JUST_BASH_LIFETIME,
    },
  },
});

export const justBash = (config: JustBashConfig = {}) => _provider(config);
export type { JustBashSandbox };
