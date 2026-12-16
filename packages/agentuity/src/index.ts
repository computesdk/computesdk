/**
 * Agentuity Provider - Factory-based Implementation
 *
 * Full-featured provider with native filesystem support using the factory pattern.
 * Agentuity provides isolated cloud sandboxes with full Linux environments,
 * snapshot/checkpoint support, and flexible runtimes (bun, python, node, etc.).
 *
 * Features:
 * - Native filesystem API (read, write, list, mkdir, rm)
 * - Code execution in Python, JavaScript/Bun, Bash
 * - Shell command execution
 * - Snapshot and checkpoint lifecycle management
 * - Pause/resume sandbox support
 * - Stream URLs for stdout/stderr
 */

import { defineProvider, escapeShellArg, lifetimeSeconds, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
    CommandResult,
    InstanceInfo,
    CreateInstanceOptions,
    FileEntry,
    RunCommandOptions,
} from 'computesdk';

type RunCommandFn = (sandbox: AgentuityHandle, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Agentuity-specific configuration options
 */
export interface AgentuityConfig {
    /** Agentuity SDK key — falls back to AGENTUITY_SDK_KEY env var */
    apiKey?: string;
    /**
     * Region for API endpoints.
     * - "local"  → https://catalyst.agentuity.io
     * - "usc"    → https://catalyst-usc.agentuity.cloud  (default)
     * - or a full custom base URL
     */
    region?: string;
    /** Override the sandbox base URL entirely */
    baseURL?: string;
    /** Default runtime, e.g. "bun:1", "python:3.14", "node:22" */
    runtime?: string;
    /**
     * Idle timeout passed to the sandbox (e.g. "5m", "1h"): Agentuity deletes a
     * sandbox idle this long. A create `timeout` replaces it for that sandbox.
     */
    idleTimeout?: string;
    /** Agentuity's per-command time limit for the sandbox (e.g. "30m", "2h"). */
    executionTimeout?: string;
}

/**
 * Minimal representation of an Agentuity sandbox handle.
 * We carry only what we need to make subsequent API calls.
 */
export interface AgentuityHandle {
    sandboxId: string;
    apiKey: string;
    baseURL: string;
    stdoutStreamUrl?: string;
    stderrStreamUrl?: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function resolveBaseURL(config: AgentuityConfig): string {
    if (config.baseURL) return config.baseURL.replace(/\/$/, '');
    // Check env override (matches @agentuity/core behavior)
    const envUrl = typeof process !== 'undefined'
        ? (process.env?.AGENTUITY_SANDBOX_URL || process.env?.AGENTUITY_TRANSPORT_URL || process.env?.AGENTUITY_CATALYST_URL)
        : undefined;
    if (envUrl) return envUrl.replace(/\/$/, '');

    const region = config.region ?? (
        typeof process !== 'undefined' ? process.env?.AGENTUITY_REGION : undefined
    ) ?? 'usc';

    // Local dev uses .agentuity.io domain
    if (region === 'local' || region === 'l') return 'https://catalyst.agentuity.io';
    // Allow passing a full URL as the region string
    if (region.startsWith('http')) return region.replace(/\/$/, '');
    // Production: https://catalyst-{region}.agentuity.cloud
    return `https://catalyst-${region}.agentuity.cloud`;
}

function resolveApiKey(config: AgentuityConfig): string {
    return config.apiKey
        ?? (typeof process !== 'undefined' ? process.env?.AGENTUITY_SDK_KEY : undefined)
        ?? '';
}

async function agentuityFetch(
    handle: { apiKey: string; baseURL: string },
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
): Promise<Response> {
    const url = `${handle.baseURL}${path}`;
    const headers: Record<string, string> = {
        Authorization: `Bearer ${handle.apiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        ...extraHeaders,
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    return fetch(url, init);
}

/**
 * Unwrap Agentuity API envelope: { success: true, data: T } → T
 * Falls back to the raw body if no envelope is present.
 */
function unwrapResponse<T>(body: any): T {
    if (body && typeof body === 'object' && 'success' in body && 'data' in body) {
        return body.data as T;
    }
    return body as T;
}

/**
 * Encode a string as base64 — works in both Node/Bun and browser environments.
 */
function toBase64(content: string): string {
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(content).toString('base64');
    }
    return btoa(unescape(encodeURIComponent(content)));
}

/**
 * Map a provider runtime string to an Agentuity runtime string.
 */
function toAgentuityRuntime(runtime?: string): string {
    if (!runtime) return 'bun:1';
    switch (runtime) {
        // Agentuity's JS runtime is bun — map node requests to bun
        case 'node': return 'bun:1';
        case 'python': return 'python:3.14';
        case 'bun': return 'bun:1';
        default:
            // Pass-through for explicit strings like "python:3.11", "bun:1", etc.
            return runtime;
    }
}

/** Execution states after which Agentuity runs nothing more. */
const TERMINAL_STATES = ['completed', 'failed', 'timeout', 'cancelled', 'terminated', 'error'];

/** Margin past a command's own timeout before the client stops waiting for Agentuity's answer. */
const CLIENT_GRACE_MS = 30_000;

/** Agentuity durations are strings; whole seconds, rounded up. */
const toDuration = (ms: number): string => `${lifetimeSeconds(ms)}s`;

interface ExecutionState {
    status: string;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    stdoutStreamUrl?: string;
    stderrStreamUrl?: string;
}

/** An execution that ended by its time limit reports `timeout(1)`'s exit code. */
async function finishedExecution(data: ExecutionState): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    let stdout = data.stdout ?? '';
    let stderr = data.stderr ?? '';
    if (!stdout && data.stdoutStreamUrl) {
        try { stdout = await (await fetch(data.stdoutStreamUrl)).text(); } catch { /* best-effort */ }
    }
    if (!stderr && data.stderrStreamUrl) {
        try { stderr = await (await fetch(data.stderrStreamUrl)).text(); } catch { /* best-effort */ }
    }
    const exitCode = data.status === 'timeout' ? TIMEOUT_EXIT_CODE : data.exitCode ?? 0;
    return { exitCode, stdout, stderr };
}

/**
 * Poll GET /sandbox/execution/{executionId} until status is terminal.
 * Uses the `wait` long-poll parameter (server-side blocking per call).
 * With no `totalTimeoutMs` it waits as long as the command runs; with one it
 * returns `null` once that passes.
 */
async function waitForExecution(
    handle: { apiKey: string; baseURL: string },
    executionId: string,
    totalTimeoutMs?: number,
): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
    const deadline = totalTimeoutMs === undefined ? Infinity : Date.now() + totalTimeoutMs;

    while (Date.now() < deadline) {
        const res = await agentuityFetch(
            handle,
            'GET',
            `/sandbox/execution/${executionId}?wait=30s`,
        );

        if (!res.ok) {
            throw new Error(`Agentuity: failed to poll execution ${executionId}: ${res.status}`);
        }

        const data = unwrapResponse<ExecutionState>(await res.json());
        if (TERMINAL_STATES.includes(data.status)) return finishedExecution(data);

        // Status is still pending/running — the server long-polled already;
        // loop immediately for another round.
    }

    return null;
}

// ─── Provider Definition ──────────────────────────────────────────────────────

export const agentuity = defineProvider<AgentuityHandle, AgentuityConfig>({
    name: 'agentuity',
    methods: {
        instances: {
          // No fixed runtime cap: Agentuity's create API has only an idle timeout
          // (`timeout.idle`, "Idle timeout before cleanup"), a per-command limit
          // (`timeout.execution`, "Max command duration") and a paused timeout.
          // https://github.com/agentuity/sdk/blob/main/docs/src/web/content/services/sandbox/sdk-usage.mdx
          // (option table) and packages/sandbox/src/create.ts. An idle sandbox
          // is deleted after its idle timeout; `create({ timeout })` sets that
          // idle timeout to the requested lifetime, so the sandbox is not reaped
          // before it. The platform enforces its own deadline.
          lifetime: { unbounded: true },
            // ── Lifecycle ─────────────────────────────────────────────────────

            /**
             * Create a new Agentuity sandbox.
             *
             * POST /sandbox
             */
            create: async (
                config: AgentuityConfig,
                options?: CreateInstanceOptions,
            ): Promise<{ instance: AgentuityHandle; instanceId: string }> => {
                const apiKey = resolveApiKey(config);
                if (!apiKey) {
                    throw new Error(
                        'Missing Agentuity API key. Provide `apiKey` in config or set the ' +
                        'AGENTUITY_SDK_KEY environment variable. ' +
                        'You can find your key in the Agentuity Console under project settings.',
                    );
                }

                const baseURL = resolveBaseURL(config);
                const handle = { apiKey, baseURL };

                const runtime = toAgentuityRuntime(
                    (options as any)?.runtime ?? config.runtime,
                );

                const body: Record<string, unknown> = { runtime };
                if (options?.envs) body.env = options.envs;
                if ((options as any)?.name) body.name = (options as any).name;
                // A requested lifetime keeps the sandbox from being reaped as idle before it ends.
                const idleTimeout = options?.timeout !== undefined
                    ? toDuration(options.timeout)
                    : (options as any)?.idleTimeout ?? config.idleTimeout;
                const executionTimeout = (options as any)?.executionTimeout ?? config.executionTimeout;
                if (idleTimeout || executionTimeout) {
                    body.timeout = {
                        ...(idleTimeout ? { idle: idleTimeout } : {}),
                        ...(executionTimeout ? { execution: executionTimeout } : {}),
                    };
                }

                const res = await agentuityFetch(handle, 'POST', '/sandbox', body);

                if (!res.ok) {
                    const text = await res.text().catch(() => '');
                    if (res.status === 401) {
                        throw new Error(
                            'Agentuity authentication failed. Please check your AGENTUITY_SDK_KEY.',
                        );
                    }
                    throw new Error(`Agentuity: failed to create sandbox (${res.status}): ${text}`);
                }

                const data = unwrapResponse<{
                    sandboxId: string;
                    status: string;
                    stdoutStreamUrl?: string;
                    stderrStreamUrl?: string;
                }>(await res.json());

                const sandbox: AgentuityHandle = {
                    sandboxId: data.sandboxId,
                    apiKey,
                    baseURL,
                    stdoutStreamUrl: data.stdoutStreamUrl,
                    stderrStreamUrl: data.stderrStreamUrl,
                };

                return { instance: sandbox, instanceId: data.sandboxId };
            },

            /**
             * Reconnect to an existing sandbox by ID.
             *
             * GET /sandbox/status/{sandboxId}
             */
            getById: async (
                config: AgentuityConfig,
                sandboxId: string,
            ): Promise<{ instance: AgentuityHandle; instanceId: string } | null> => {
                const apiKey = resolveApiKey(config);
                if (!apiKey) return null;

                const baseURL = resolveBaseURL(config);
                const handle = { apiKey, baseURL };

                const res = await agentuityFetch(handle, 'GET', `/sandbox/status/${sandboxId}`);
                if (!res.ok) return null;

                const sandbox: AgentuityHandle = { sandboxId, apiKey, baseURL };
                return { instance: sandbox, instanceId: sandboxId };
            },

            /**
             * List active sandboxes.
             *
             * GET /sandbox?live=true
             */
            list: async (
                config: AgentuityConfig,
            ): Promise<Array<{ instance: AgentuityHandle; instanceId: string }>> => {
                const apiKey = resolveApiKey(config);
                if (!apiKey) return [];

                const baseURL = resolveBaseURL(config);
                const handle = { apiKey, baseURL };

                const res = await agentuityFetch(handle, 'GET', '/sandbox?live=true');
                if (!res.ok) return [];

                const data = unwrapResponse<{ sandboxes: Array<{ sandboxId: string }> }>(await res.json());
                return (data.sandboxes ?? []).map((s) => ({
                    instanceId: s.sandboxId,
                    instance: { sandboxId: s.sandboxId, apiKey, baseURL },
                }));
            },

            /**
             * Destroy a sandbox and release all resources.
             *
             * DELETE /sandbox/{sandboxId}
             */
            destroy: async (config: AgentuityConfig, sandboxId: string): Promise<void> => {
                const apiKey = resolveApiKey(config);
                if (!apiKey) return;

                const baseURL = resolveBaseURL(config);
                const handle = { apiKey, baseURL };

                // Best-effort — ignore errors (sandbox may already be gone)
                await agentuityFetch(handle, 'DELETE', `/sandbox/${sandboxId}`).catch(() => undefined);
            },

            // ── Execution ─────────────────────────────────────────────────────

            /**
             * Run a shell command in the sandbox.
             *
             * POST /sandbox/{sandboxId}/execute  (using ["sh", "-c", command])
             */
            runCommand: async (
                sandbox: AgentuityHandle,
                command: string,
                options?: RunCommandOptions,
            ): Promise<CommandResult> => {
                const startTime = Date.now();

                // Build full shell command respecting options
                let fullCommand = command;

                if (options?.env && Object.keys(options.env).length > 0) {
                    const envPrefix = Object.entries(options.env)
                        .map(([k, v]) => `${k}="${escapeShellArg(v)}"`)
                        .join(' ');
                    fullCommand = `${envPrefix} ${fullCommand}`;
                }

                if (options?.cwd) {
                    fullCommand = `cd "${escapeShellArg(options.cwd)}" && ${fullCommand}`;
                }

                if (options?.background) {
                    fullCommand = `nohup ${fullCommand} > /dev/null 2>&1 &`;
                }

                // Agentuity kills the command at `timeout` (status `timeout`). With no
                // timeout none is sent and the command runs until it ends.
                const body: Record<string, unknown> = { command: ['sh', '-c', fullCommand] };
                if (options?.timeout) body.timeout = toDuration(options.timeout);

                const res = await agentuityFetch(
                    sandbox,
                    'POST',
                    `/sandbox/${sandbox.sandboxId}/execute`,
                    body,
                );

                if (!res.ok) {
                    const text = await res.text().catch(() => '');
                    return {
                        stdout: '',
                        stderr: `Agentuity: execute request failed (${res.status}): ${text}`,
                        exitCode: 1,
                        durationMs: Date.now() - startTime,
                    };
                }

                const execData = unwrapResponse<ExecutionState & { executionId: string }>(await res.json());

                if (TERMINAL_STATES.includes(execData.status)) {
                    return { ...(await finishedExecution(execData)), durationMs: Date.now() - startTime };
                }

                const result = await waitForExecution(
                    sandbox,
                    execData.executionId,
                    options?.timeout ? options.timeout + CLIENT_GRACE_MS : undefined,
                );
                if (!result) {
                    return {
                        stdout: '',
                        stderr: `Command timed out after ${options!.timeout}ms`,
                        exitCode: TIMEOUT_EXIT_CODE,
                        durationMs: Date.now() - startTime,
                    };
                }
                return { ...result, durationMs: Date.now() - startTime };
            },

            // ── Pause / resume ────────────────────────────────────────────────

            // POST /sandbox/{id}/pause checkpoints the filesystem and suspends the
            // sandbox; resume restarts it from that checkpoint. Processes and
            // memory do not survive (a checkpoint is "a filesystem state").
            pause: (sandbox: AgentuityHandle) => pauseSandbox(sandbox),
            resume: (sandbox: AgentuityHandle) => resumeSandbox(sandbox),
            pauseCapabilities: { memory: false },

            // ── Metadata ──────────────────────────────────────────────────────

            /**
             * Retrieve sandbox metadata.
             *
             * GET /sandbox/{sandboxId}
             */
            getInfo: async (sandbox: AgentuityHandle): Promise<InstanceInfo> => {
                const res = await agentuityFetch(
                    sandbox,
                    'GET',
                    `/sandbox/${sandbox.sandboxId}`,
                );

                if (!res.ok) {
                    // Fallback to minimal info
                    return {
                        id: sandbox.sandboxId,
                        provider: 'agentuity',
                        status: 'running',
                        createdAt: new Date(),
                        timeout: 0,
                        metadata: {},
                    };
                }

                const data = unwrapResponse<{
                    sandboxId: string;
                    status: string;
                    createdAt?: string;
                    runtime?: { name: string };
                    timeout?: { idle?: string; execution?: string };
                    region?: string;
                    name?: string;
                    url?: string;
                    networkPort?: number;
                }>(await res.json());

                // Convert status → ComputeSDK standard
                const statusMap: Record<string, 'running' | 'stopped' | 'error'> = {
                    idle: 'running',
                    running: 'running',
                    creating: 'running',
                    paused: 'stopped',
                    terminated: 'stopped',
                    failed: 'error',
                };

                return {
                    id: data.sandboxId,
                    provider: 'agentuity',
                    status: statusMap[data.status] ?? 'running',
                    createdAt: data.createdAt ? new Date(data.createdAt) : new Date(),
                    timeout: 0,
                    metadata: {
                        region: data.region,
                        name: data.name,
                        url: data.url,
                        networkPort: data.networkPort,
                        idleTimeout: data.timeout?.idle,
                        runtime: data.runtime?.name,
                    },
                };
            },

            /**
             * Get the public URL for a service running on a given port.
             */
            getUrl: async (
                sandbox: AgentuityHandle,
                options: { port: number; protocol?: string },
            ): Promise<string> => {
                const res = await agentuityFetch(
                    sandbox,
                    'GET',
                    `/sandbox/${sandbox.sandboxId}`,
                );

                if (res.ok) {
                    const data = unwrapResponse<{ url?: string; networkPort?: number }>(await res.json());
                    if (data.url) return data.url;
                }

                // Fallback: construct a best-guess URL using the sandbox identifier
                const protocol = options.protocol ?? 'https';
                return `${protocol}://${sandbox.sandboxId}.sandbox.agentuity.com:${options.port}`;
            },

            // ── File System ───────────────────────────────────────────────────

            filesystem: {
                readFile: async (sandbox: AgentuityHandle, path: string, _runCommand: RunCommandFn): Promise<string> => {
                    const encodedPath = encodeURIComponent(path);
                    const res = await agentuityFetch(
                        sandbox,
                        'GET',
                        `/fs/${sandbox.sandboxId}?path=${encodedPath}`,
                    );

                    if (!res.ok) {
                        throw new Error(
                            `Agentuity: failed to read file "${path}" (${res.status})`,
                        );
                    }

                    return res.text();
                },

                writeFile: async (
                    sandbox: AgentuityHandle,
                    path: string,
                    content: string,
                    _runCommand: RunCommandFn,
                ): Promise<void> => {
                    const res = await agentuityFetch(
                        sandbox,
                        'POST',
                        `/fs/${sandbox.sandboxId}`,
                        { files: [{ path, content: toBase64(content) }] },
                    );

                    if (!res.ok) {
                        const text = await res.text().catch(() => '');
                        throw new Error(
                            `Agentuity: failed to write file "${path}" (${res.status}): ${text}`,
                        );
                    }
                },

                mkdir: async (sandbox: AgentuityHandle, path: string, _runCommand: RunCommandFn): Promise<void> => {
                    const res = await agentuityFetch(
                        sandbox,
                        'POST',
                        `/fs/mkdir/${sandbox.sandboxId}`,
                        { path, recursive: true },
                    );

                    if (!res.ok) {
                        const text = await res.text().catch(() => '');
                        throw new Error(
                            `Agentuity: failed to create directory "${path}" (${res.status}): ${text}`,
                        );
                    }
                },

                readdir: async (
                    sandbox: AgentuityHandle,
                    path: string,
                    _runCommand: RunCommandFn,
                ): Promise<FileEntry[]> => {
                    const encodedPath = encodeURIComponent(path);
                    const res = await agentuityFetch(
                        sandbox,
                        'GET',
                        `/fs/list/${sandbox.sandboxId}?path=${encodedPath}`,
                    );

                    if (!res.ok) {
                        throw new Error(
                            `Agentuity: failed to list directory "${path}" (${res.status})`,
                        );
                    }

                    const data = unwrapResponse<{
                        files: Array<{
                            path: string;
                            size: number;
                            isDir: boolean;
                            mode: string;
                            modTime: string;
                        }>;
                    }>(await res.json());

                    return (data.files ?? []).map((entry) => {
                        const name = entry.path.split('/').filter(Boolean).pop() ?? entry.path;
                        return {
                            name,
                            type: entry.isDir ? ('directory' as const) : ('file' as const),
                            path: `${path.replace(/\/$/, '')}/${name}`,
                            isDirectory: entry.isDir,
                            size: entry.size,
                            modified: new Date(entry.modTime),
                        };
                    });
                },

                exists: async (
                    sandbox: AgentuityHandle,
                    path: string,
                    _runCommand: RunCommandFn,
                ): Promise<boolean> => {
                    const result = await (async () => {
                        const body = { command: ['sh', '-c', `test -e "${escapeShellArg(path)}" && echo yes || echo no`], timeout: '10s' };
                        const res = await agentuityFetch(
                            sandbox,
                            'POST',
                            `/sandbox/${sandbox.sandboxId}/execute`,
                            body,
                        );
                        if (!res.ok) return false;
                        const data = unwrapResponse<{ executionId: string; status: string; stdout?: string }>(await res.json());
                        const terminal = TERMINAL_STATES.includes(data.status);
                        let stdout = data.stdout ?? '';
                        if (!terminal) {
                            const r = await waitForExecution(sandbox, data.executionId, 15_000);
                            stdout = r?.stdout ?? '';
                        }
                        return stdout.trim() === 'yes';
                    })();
                    return result;
                },

                remove: async (sandbox: AgentuityHandle, path: string, _runCommand: RunCommandFn): Promise<void> => {
                    const res = await agentuityFetch(
                        sandbox,
                        'POST',
                        `/fs/rm/${sandbox.sandboxId}`,
                        { path },
                    );

                    if (!res.ok) {
                        const text = await res.text().catch(() => '');
                        throw new Error(
                            `Agentuity: failed to remove "${path}" (${res.status}): ${text}`,
                        );
                    }
                },
            },

            getInstance: (sandbox: AgentuityHandle): AgentuityHandle => sandbox,
        },
    },
});

// ─── Bonus: lightweight snapshot / checkpoint helpers ─────────────────────────

export async function createSnapshot(
    sandbox: AgentuityHandle,
    options?: { name?: string; tag?: string; description?: string; public?: boolean },
): Promise<{ snapshotId: string }> {
    const res = await agentuityFetch(
        sandbox,
        'POST',
        `/sandbox/${sandbox.sandboxId}/snapshot`,
        options ?? {},
    );
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Agentuity: failed to create snapshot (${res.status}): ${text}`);
    }
    return unwrapResponse<{ snapshotId: string }>(await res.json());
}

export async function pauseSandbox(sandbox: AgentuityHandle): Promise<void> {
    const res = await agentuityFetch(sandbox, 'POST', `/sandbox/${sandbox.sandboxId}/pause`);
    if (!res.ok) throw new Error(`Agentuity: failed to pause sandbox (${res.status})`);
}

export async function resumeSandbox(sandbox: AgentuityHandle): Promise<void> {
    const res = await agentuityFetch(sandbox, 'POST', `/sandbox/${sandbox.sandboxId}/resume`);
    if (!res.ok) throw new Error(`Agentuity: failed to resume sandbox (${res.status})`);
}
