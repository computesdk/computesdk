/**
 * Leap0 Provider - Factory-based Implementation
 */

import { Leap0Client } from 'leap0';
import type { Sandbox as Leap0Sandbox } from 'leap0';
import { defineProvider, escapeShellArg, lifetimeSeconds, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions } from 'computesdk';
import {
  LEAP0_DEFAULT_LIFETIME_MS, LEAP0_MAX_LIFETIME_MS, LEAP0_MIN_LIFETIME_S, leap0Lifetime, LEAP0_LIMITS, leap0Metadata, leap0PauseCapabilities, leap0Sizes,
} from './metadata';
import type { Leap0Config } from './metadata';

export { LEAP0_LIMITS, leap0Metadata };
export { LEAP0_MAX_LIFETIME_MS, LEAP0_DEFAULT_LIFETIME_MS } from './metadata';
export type { Leap0Config };

const sandboxToClient = new Map<string, Leap0Client>();

/**
 * The leap0 SDK aborts every request after its client timeout (DEFAULT_CLIENT_TIMEOUT 300 s,
 * leap0 dist/config/constants.js), which would cut off a longer exec. An exec with no timeout gets
 * the sandbox's longest life (8 h) as its request timeout; one with a timeout gets that plus a margin.
 */
const EXEC_NO_TIMEOUT_REQUEST_S = Math.ceil(LEAP0_MAX_LIFETIME_MS / 1000);
const EXEC_REQUEST_MARGIN_S = 30;
/** The vendor's own exec timeout trails the in-box kill so the in-box kill decides the result. */
const EXEC_VENDOR_MARGIN_S = 5;

/** Runs `command` under `timeout -s KILL` when the image has it, so the command really dies at its deadline. */
function withKillDeadline(command: string, seconds: number): string {
  const inner = `sh -c "${escapeShellArg(command)}"`;
  return `if command -v timeout >/dev/null 2>&1; then timeout -s KILL ${seconds} ${inner}; else ${inner}; fi`;
}

function createLeap0Client(config: Leap0Config): Leap0Client {
  const apiKey = config.apiKey ?? (typeof process !== 'undefined' && process.env?.LEAP0_API_KEY) ?? '';
  if (!apiKey) {
    throw new Error(
      `Missing Leap0 API key. Provide 'apiKey' in config or set LEAP0_API_KEY environment variable.`,
    );
  }
  return new Leap0Client({
    apiKey,
    baseUrl: config.baseUrl,
    sandboxDomain: config.sandboxDomain,
    timeout: config.timeout,
  });
}

const _provider = defineProvider<Leap0Sandbox, Leap0Config>({
  name: 'leap0',
  sizes: leap0Sizes,
  methods: {
    instances: {
      lifetime: leap0Lifetime,
      create: async (config: Leap0Config, options?: CreateInstanceOptions) => {
        const client = createLeap0Client(config);

        const {
          timeout: _timeout, envs, templateId, snapshotId,
          name: _name, metadata: _metadata, namespace: _namespace, directory: _directory,
          ...providerOptions
        } = options || {};

        // Map universal templateId/snapshotId to Leap0's templateName, with config.template as fallback
        const templateName = templateId || snapshotId || config.template;

        const sandbox = await client.sandboxes.create({
          templateName,
          // Leap0's `timeout` is in seconds (see leap0Lifetime), at least 60; none keeps its 300 s default.
          timeout: _timeout ? Math.max(LEAP0_MIN_LIFETIME_S, lifetimeSeconds(_timeout)) : undefined,
          envVars: envs,
          ...providerOptions,
        });
        sandboxToClient.set(sandbox.id, client);
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config: Leap0Config, sandboxId: string) => {
        try {
          const client = createLeap0Client(config);
          const sandbox = await client.sandboxes.get(sandboxId);
          sandboxToClient.set(sandboxId, client);
          return { instance: sandbox, instanceId: sandbox.id };
        } catch {
          return null;
        }
      },

      list: async (config: Leap0Config) => {
        const client = createLeap0Client(config);
        const response = await client.sandboxes.list();
        const results = await Promise.allSettled(
          response.items.map((item) => client.sandboxes.get(item.id)),
        );
        const sandboxes: Leap0Sandbox[] = [];
        for (const result of results) {
          if (result.status === 'fulfilled') {
            sandboxToClient.set(result.value.id, client);
            sandboxes.push(result.value);
          }
        }
        return sandboxes.map((s) => ({ instance: s, instanceId: s.id }));
      },

      destroy: async (_config: Leap0Config, sandboxId: string) => {
        try {
          const client = sandboxToClient.get(sandboxId) ?? createLeap0Client(_config);
          await client.sandboxes.delete(sandboxId);
        } catch {
          // already destroyed
        }
        sandboxToClient.delete(sandboxId);
      },

      runCommand: async (sandbox: Leap0Sandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          let fullCommand = command;
          if (options?.env && Object.keys(options.env).length > 0) {
            const envPrefix = Object.entries(options.env).map(([k, v]) => {
              if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) {
                throw new Error(`Invalid environment variable name: ${k}`);
              }
              return `${k}="${escapeShellArg(String(v))}"`;
            }).join(' ');
            fullCommand = `${envPrefix} ${fullCommand}`;
          }
          if (options?.cwd) fullCommand = `cd "${escapeShellArg(options.cwd)}" && ${fullCommand}`;
          if (options?.background) fullCommand = `nohup ${fullCommand} > /dev/null 2>&1 &`;

          const timeoutMs = options?.timeout && !options.background ? options.timeout : undefined;
          const execParams: { command: string; timeout?: number } = { command: fullCommand };
          let requestTimeoutS = EXEC_NO_TIMEOUT_REQUEST_S;
          if (timeoutMs) {
            const seconds = Math.ceil(timeoutMs / 1000);
            execParams.command = withKillDeadline(fullCommand, seconds);
            execParams.timeout = seconds + EXEC_VENDOR_MARGIN_S;
            requestTimeoutS = seconds + EXEC_REQUEST_MARGIN_S;
          }
          let result: { stdout?: string; stderr?: string; exitCode: number };
          try {
            result = await sandbox.process.execute(execParams, { timeout: requestTimeoutS });
          } catch (error) {
            // The request outlived the command's deadline: report the timeout, never throw for it.
            if (timeoutMs && Date.now() - startTime >= timeoutMs) {
              return { stdout: '', stderr: '', exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startTime };
            }
            throw error;
          }
          const durationMs = Date.now() - startTime;
          // `timeout -s KILL` exits 137 (124 without -s KILL); the vendor's own timeout reports some
          // other failure. Past the deadline, any failure is the timeout.
          const timedOut = timeoutMs !== undefined && result.exitCode !== 0 && durationMs >= timeoutMs;
          return { stdout: result.stdout || '', stderr: result.stderr || '', exitCode: timedOut ? TIMEOUT_EXIT_CODE : result.exitCode, durationMs };
        } catch (error) {
          throw Object.assign(new Error(`Leap0 runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
        }
      },

      getInfo: async (sandbox: Leap0Sandbox): Promise<InstanceInfo> => ({
        id: sandbox.id,
        provider: 'leap0',
        status: 'running',
        createdAt: sandbox.createdAt ? new Date(sandbox.createdAt) : new Date(),
        // `timeout` is echoed in seconds, as create sends it.
        timeout: sandbox.timeout ? sandbox.timeout * 1000 : LEAP0_DEFAULT_LIFETIME_MS,
        metadata: { templateId: sandbox.templateId },
      }),

      getUrl: async (sandbox: Leap0Sandbox, urlOptions: { port: number; protocol?: string }): Promise<string> => {
        const client = sandboxToClient.get(sandbox.id);
        if (!client) {
          throw new Error(`Cannot get URL for sandbox ${sandbox.id}: no active Leap0 client`);
        }
        const protocol = urlOptions.protocol || 'https';
        if (protocol === 'wss' || protocol === 'ws') {
          return client.sandboxes.websocketUrl(sandbox.id, '/', urlOptions.port);
        }
        const url = client.sandboxes.invokeUrl(sandbox.id, '/', urlOptions.port);
        // Replace the protocol if it differs from the default https
        if (protocol !== 'https') {
          return url.replace(/^https?:\/\//, `${protocol}://`);
        }
        return url;
      },

      filesystem: {
        readFile: async (sandbox: Leap0Sandbox, path: string): Promise<string> =>
          sandbox.filesystem.readFile(path),

        writeFile: async (sandbox: Leap0Sandbox, path: string, content: string): Promise<void> => {
          await sandbox.filesystem.writeFile(path, content);
        },

        mkdir: async (sandbox: Leap0Sandbox, path: string): Promise<void> => {
          await sandbox.filesystem.mkdir(path);
        },

        readdir: async (sandbox: Leap0Sandbox, path: string): Promise<FileEntry[]> => {
          const result = await sandbox.filesystem.ls(path);
          return (result.items || []).map((item: any) => ({
            name: item.name,
            type: item.type === 'directory' ? 'directory' as const : 'file' as const,
            size: item.size || 0,
            modified: item.modified ? new Date(item.modified) : new Date(),
          }));
        },

        exists: async (sandbox: Leap0Sandbox, path: string): Promise<boolean> =>
          sandbox.filesystem.exists(path),

        remove: async (sandbox: Leap0Sandbox, path: string): Promise<void> => {
          await sandbox.filesystem.delete({ path, recursive: true });
        },
      },

      getInstance: (sandbox: Leap0Sandbox): Leap0Sandbox => sandbox,

      // Pause saves memory and disk (POST /v1/sandbox/{id}/pause). There is no resume endpoint: a paused
      // sandbox "resumes automatically when it receives a request", so resume sends one no-op command.
      pause: async (sandbox: Leap0Sandbox): Promise<void> => {
        await sandbox.pause();
      },
      resume: async (sandbox: Leap0Sandbox): Promise<void> => {
        await sandbox.process.execute({ command: 'true' });
      },
      pauseCapabilities: leap0PauseCapabilities,
    },
  },
});

export const leap0 = (config: Leap0Config = {}) => _provider(config);
export type { Leap0Sandbox };
