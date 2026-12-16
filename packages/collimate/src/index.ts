/**
 * @computesdk/collimate — ComputeSDK provider for Collimate sandboxes.
 *
 * Usage:
 *   import { collimate } from "@computesdk/collimate";
 *   import { compute } from "computesdk";
 *
 *   compute.setConfig({
 *     provider: collimate({ apiKey: "col_live_...", templateId: "python" }),
 *   });
 *
 *   const sandbox = await compute.sandbox.create();
 *   const result = await sandbox.runCommand("echo hello");
 *   await sandbox.destroy();
 */

import { defineProvider, runCommandViaShell, TIMEOUT_EXIT_CODE } from "@computesdk/provider";
import type { RunCommandOptions, CommandResult, InstanceInfo, FileEntry } from "computesdk";
import type { PauseCapabilities } from "@computesdk/provider";
import {
  CollimateClient,
  CollimateError,
  type CreateSessionResponse,
  type ExecRequest,
  type ExecResponse,
  type SessionInfo,
} from "./client.js";

export interface CollimateConfig {
  /** Collimate API server URL. Default: "https://api.collimate.ai" */
  serverUrl?: string;
  /** API key. Falls back to COLLIMATE_API_KEY env var. */
  apiKey?: string;
  /** Default template ID for sandbox creation. */
  templateId?: string;
  /**
   * Unused. Collimate's session cap comes from the API key's tier (see
   * `collimateLifetime`) and commands are only killed when `runCommand` is
   * given a `timeout`.
   */
  timeout?: number;
}

/**
 * Collimate's "Max session duration" is set by the API key's tier: Demo 1 hour,
 * Pro 24 hours, Enterprise unlimited ("limit `0` = no cap in the key record");
 * "a sandbox that outlives your tier's max session is reaped"
 * (https://docs.collimate.ai/reference/limits/, https://collimate.ai/pricing).
 * `maxMs` is Pro, the best self-serve plan; Enterprise (custom contract) is not
 * declared. The create API has no lifetime field and no extend endpoint
 * (https://docs.collimate.ai/openapi.yaml, `CreateSandboxRequest`), so the cap is
 * the key's and `timeout` is not sent; the platform enforces shorter deadlines.
 * No idle reaping is documented (`idle_secs` is reported only). Whether a
 * suspended sandbox's time counts toward the cap is not documented.
 */
export const collimateLifetime = {
  maxMs: 86_400_000,
  maxMsByPlan: { demo: 3_600_000, pro: 86_400_000 },
} as const;

/** Suspend snapshots "the exact process memory and filesystem" (https://docs.collimate.ai/core/suspend-resume/). */
export const collimatePauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The longest command one exec request carries. The API caps `timeout_seconds`
 * at 3600 ("Max wall-clock for the exec (<= 3600)", openapi.yaml) and holds the
 * HTTP response until the command ends (https://docs.collimate.ai/core/exec/),
 * but Node's fetch (undici) gives up waiting for response headers after 300 s,
 * so a direct exec stays well under that. Longer commands, and commands with no
 * timeout (the API's default when `timeout_seconds` is omitted is undocumented),
 * run as shell jobs whose own calls stay short.
 */
const MAX_DIRECT_EXEC_MS = 240_000;

export interface CollimateSandbox {
  sessionId: string;
  templateId: string;
  client: CollimateClient;
  serverUrl: string;
  createdAt: Date;
  createTimeMs: number;
}

function resolveConfig(config: CollimateConfig): {
  serverUrl: string;
  apiKey: string;
} {
  const serverUrl = config.serverUrl || "https://api.collimate.ai";
  const apiKey =
    config.apiKey ||
    (typeof process !== "undefined" ? process.env?.COLLIMATE_API_KEY : undefined);

  if (!apiKey) {
    throw new Error(
      "Collimate API key is required. Set `apiKey` in config or the " +
        "COLLIMATE_API_KEY environment variable.\n" +
        "Get your key at https://collimate.ai",
    );
  }

  return { serverUrl, apiKey };
}

function makeClient(config: CollimateConfig): { client: CollimateClient; serverUrl: string } {
  const { serverUrl, apiKey } = resolveConfig(config);
  return { client: new CollimateClient({ serverUrl, apiKey }), serverUrl };
}

function toSandbox(
  client: CollimateClient,
  serverUrl: string,
  session: CreateSessionResponse,
): CollimateSandbox {
  return {
    sessionId: session.session_id,
    templateId: session.template_id,
    client,
    serverUrl,
    createdAt: new Date(),
    createTimeMs: session.create_time_ms,
  };
}

function toSandboxFromInfo(
  client: CollimateClient,
  serverUrl: string,
  info: SessionInfo,
): CollimateSandbox {
  return {
    sessionId: info.session_id,
    templateId: info.template_id,
    client,
    serverUrl,
    createdAt: new Date(Date.now() - info.age_secs * 1000),
    createTimeMs: 0,
  };
}

function escapeShellArg(arg: string): string {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function buildCommand(
  command: string,
  options?: { cwd?: string; env?: Record<string, string> },
): string {
  let cmd = command;

  if (options?.cwd) {
    cmd = `cd ${escapeShellArg(options.cwd)} && ${cmd}`;
  }

  if (options?.env) {
    const prefix = Object.entries(options.env)
      .map(([k, v]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
          throw new Error(`Invalid environment variable name: ${JSON.stringify(k)}`);
        }
        return `${k}=${escapeShellArg(v)}`;
      })
      .join(" ");
    cmd = `${prefix} ${cmd}`;
  }

  return cmd;
}

async function runCollimateCommand(
  sandbox: CollimateSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  if (!options?.background && (options?.timeout === undefined || options.timeout > MAX_DIRECT_EXEC_MS)) {
    return runCommandViaShell(
      (cmd, opts) => runCollimateCommand(sandbox, cmd, { ...opts, timeout: opts?.timeout ?? 60_000 }),
      command,
      options ?? {},
    );
  }
  const fullCmd = buildCommand(command, options as {
    cwd?: string;
    env?: Record<string, string>;
  });

  const timeoutSecs = options?.timeout
    ? Math.ceil(options.timeout / 1000)
    : undefined;

  const body: ExecRequest = {
    commands: [["bash", "-lc", fullCmd]],
    ...(timeoutSecs !== undefined && { timeout_seconds: timeoutSecs }),
  };

  const startTime = Date.now();
  let resp: ExecResponse;
  try {
    resp = await sandbox.client.execSession(sandbox.sessionId, body);
  } catch (error) {
    // A gateway timeout on a command with a deadline is that deadline passing.
    if (
      options?.timeout !== undefined &&
      error instanceof CollimateError &&
      (error.status === 408 || error.status === 504)
    ) {
      return { stdout: "", stderr: error.message, exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startTime };
    }
    throw error;
  }

  // The guest kills the command at `timeout_seconds`; report that as 124.
  const timedOut =
    options?.timeout !== undefined && resp.exit_code !== 0 && resp.exec_time_ms >= options.timeout;
  return {
    stdout: resp.stdout,
    stderr: resp.stderr,
    exitCode: timedOut ? TIMEOUT_EXIT_CODE : resp.exit_code,
    durationMs: resp.exec_time_ms,
  };
}

export const collimate = defineProvider<CollimateSandbox, CollimateConfig>({
  name: "collimate",
  methods: {
    instances: {
      lifetime: collimateLifetime,
      async create(config, options) {
        const { client, serverUrl } = makeClient(config);
        const templateId =
          (options as { templateId?: string } | undefined)?.templateId ||
          config.templateId;

        if (!templateId) {
          throw new Error(
            "templateId is required. Pass it in create options or set it " +
              "in the provider config.",
          );
        }

        // No lifetime field on create: the key's tier caps the session (collimateLifetime).
        const session = await client.createSession(templateId);
        return { instance: toSandbox(client, serverUrl, session), instanceId: session.session_id,
        };
      },

      async getById(config, sandboxId) {
        const { client, serverUrl } = makeClient(config);
        const info = await client.getSession(sandboxId);
        if (!info) return null;
        return { instance: toSandboxFromInfo(client, serverUrl, info), instanceId: info.session_id,
        };
      },

      async list(config) {
        const { client, serverUrl } = makeClient(config);
        const sessions = await client.listSessions();
        return sessions.map((info) => ({ instance: toSandboxFromInfo(client, serverUrl, info), instanceId: info.session_id,
        }));
      },

      async destroy(config, sandboxId) {
        const { client } = makeClient(config);
        await client.deleteSession(sandboxId, true);
      },

      runCommand: runCollimateCommand,

      async getInfo(sandbox): Promise<InstanceInfo> {
        const info = await sandbox.client.getSession(sandbox.sessionId);
        if (!info) {
          throw new CollimateError(
            "Session not found",
            404,
          );
        }
        return {
          id: info.session_id,
          provider: "collimate",
          status: "running" as const,
          createdAt: sandbox.createdAt,
          // No adapter-set lifetime: the API key's tier caps the session.
          timeout: 0,
          metadata: {
            runtime: sandbox.templateId.includes("node") ? "node" : "python",
            templateId: info.template_id,
            ageSecs: info.age_secs,
            idleSecs: info.idle_secs,
            execCount: info.exec_count,
          },
        };
      },

      async getUrl(_sandbox, options: { port: number; protocol?: string }) {
        throw new Error(
          `Collimate sandboxes are accessed through the exec API, not a per-port ` +
            `public URL, so there is no address to expose port ${options.port} on. ` +
            `getUrl is not supported.`,
        );
      },

      getInstance(sandbox) {
        return sandbox;
      },

      // Suspend snapshots memory, processes and disk; resume wakes the same id
      // (https://docs.collimate.ai/core/suspend-resume/).
      async pause(sandbox) {
        await sandbox.client.suspendSession(sandbox.sessionId);
      },

      async resume(sandbox) {
        await sandbox.client.resumeSession(sandbox.sessionId);
      },

      pauseCapabilities: collimatePauseCapabilities,

      filesystem: {
        async writeFile(sandbox, path, content, _runCommand) {
          const resp = await sandbox.client.execSession(sandbox.sessionId, {
            files: [{ path, content }],
          });
          if (resp.exit_code !== 0) {
            throw new Error(`writeFile failed: ${resp.stderr}`);
          }
        },

        async readFile(sandbox, path, _runCommand) {
          const resp = await sandbox.client.execSession(sandbox.sessionId, {
            commands: [["cat", "--", path]],
          });
          if (resp.exit_code !== 0) {
            throw new Error(`readFile failed: ${resp.stderr}`);
          }
          return resp.stdout;
        },

        async mkdir(sandbox, path, _runCommand) {
          const resp = await sandbox.client.execSession(sandbox.sessionId, {
            commands: [["mkdir", "-p", "--", path]],
          });
          if (resp.exit_code !== 0) {
            throw new Error(`mkdir failed: ${resp.stderr}`);
          }
        },

        async readdir(sandbox, path, _runCommand): Promise<FileEntry[]> {
          const resp = await sandbox.client.execSession(sandbox.sessionId, {
            commands: [["ls", "-1aF", "--", path]],
          });
          if (resp.exit_code !== 0) {
            throw new Error(`readdir failed: ${resp.stderr}`);
          }
          return resp.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l && l !== "./" && l !== "../")
            .map((entry): FileEntry => {
              const isDir = entry.endsWith("/");
              const name = isDir ? entry.slice(0, -1) : entry.replace(/[*@|=]$/, "");
              return { name, type: isDir ? "directory" : "file" };
            });
        },

        async exists(sandbox, path, _runCommand) {
          const resp = await sandbox.client.execSession(sandbox.sessionId, {
            commands: [["test", "-e", path]],
          });
          return resp.exit_code === 0;
        },

        async remove(sandbox, path, _runCommand) {
          const resp = await sandbox.client.execSession(sandbox.sessionId, {
            commands: [["rm", "-rf", "--", path]],
          });
          if (resp.exit_code !== 0) {
            throw new Error(`remove failed: ${resp.stderr}`);
          }
        },
      },
    },
  },
});

export { CollimateClient, CollimateError } from "./client.js";
export type {
  CollimateClientConfig,
  CreateSessionResponse,
  ExecRequest,
  ExecResponse,
  SessionInfo,
  FileSpec,
} from "./client.js";
