/**
 * Codesandbox Provider - Factory-based Implementation
 */

import { CodeSandbox } from '@codesandbox/sdk';
import type { Sandbox as CodesandboxNativeSandbox, SandboxClient, HostToken } from '@codesandbox/sdk';
import { defineProvider, InstanceSizeError } from '@computesdk/provider';

import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions, InstanceSizeClass } from '@computesdk/provider';

export interface CodesandboxConfig {
  /** CodeSandbox API key - if not provided, will fallback to CSB_API_KEY environment variable */
  apiKey?: string;
  /** Template to use for new sandboxes */
  templateId?: string;
  /** Default runtime environment (e.g. 'node', 'python') */
  runtime?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Template id or `namespace@alias` per standard size, overriding CODESANDBOX_SIZE_TEMPLATES (2xl, 3xl). */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}

type VmTierName = 'Pico' | 'Nano' | 'Micro' | 'Small' | 'Medium' | 'Large' | 'XLarge';

/**
 * Smallest CodeSandbox VM tier (SDK `VMTier`, docs sdk/pricing) in each standard size.
 * vCPU picks the class, so `xs` takes Pico (1 vCPU / 2 GiB, extra RAM) like `sm`, and
 * `3xl` takes Large (32 vCPU / 64 GiB); XLarge (64/128) is never needed.
 */
const SIZE_TIERS: Readonly<Partial<Record<InstanceSizeClass, { tier: VmTierName; vcpus: number; memoryMiB: number }>>> = {
  xs: { tier: 'Pico', vcpus: 1, memoryMiB: 2048 },
  sm: { tier: 'Pico', vcpus: 1, memoryMiB: 2048 },
  md: { tier: 'Nano', vcpus: 2, memoryMiB: 4096 },
  lg: { tier: 'Micro', vcpus: 4, memoryMiB: 8192 },
  xl: { tier: 'Small', vcpus: 8, memoryMiB: 16384 },
  '2xl': { tier: 'Medium', vcpus: 16, memoryMiB: 32768 },
  '3xl': { tier: 'Large', vcpus: 32, memoryMiB: 65536 },
};

/** codesandbox.io/pricing: 20 GB of storage per VM on every plan and tier. */
const CODESANDBOX_DISK_MIB = Math.floor(20e9 / 2 ** 20);

/**
 * CodeSandbox applies `vmTier` above Small only to the core count unless the sandbox
 * forks a template built at that tier (docs sdk/specs), so 2xl and 3xl boot these
 * template aliases, built with `csb build <dir> --vm-tier <Tier> --alias <alias>`.
 */
export const CODESANDBOX_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  '2xl': 'csdk@csdk-node22-16cpu-32gb',
  '3xl': 'csdk@csdk-node22-32cpu-64gb',
});

function sizeTemplateOf(config: CodesandboxConfig, sizeClass: InstanceSizeClass): string | undefined {
  if (!CODESANDBOX_SIZE_TEMPLATES[sizeClass]) return undefined;
  return config.sizeTemplates?.[sizeClass]?.trim() || CODESANDBOX_SIZE_TEMPLATES[sizeClass];
}

function missingSizeTemplateHint(config: CodesandboxConfig, templateId: unknown, message: string): string | undefined {
  if (typeof templateId !== 'string' || !/\b404\b|not found/i.test(message)) return undefined;
  const sizeClass = (Object.keys(CODESANDBOX_SIZE_TEMPLATES) as InstanceSizeClass[]).find(c => sizeTemplateOf(config, c) === templateId);
  if (!sizeClass) return undefined;
  return `CodeSandbox size template '${templateId}' (sizeClass ${sizeClass}) is not built in this workspace; build it with \`csb build <dir> --vm-tier ${SIZE_TIERS[sizeClass]!.tier} --alias ${templateId}\``;
}

/**
 * The CodeSandbox SDK sandbox, plus `pause()` (hibernate: memory and disk are
 * kept) and `resume()` (wake the same sandbox id).
 */
export type CodesandboxSandbox = CodesandboxNativeSandbox & {
  pause(): Promise<void>;
  resume(): Promise<void>;
};

/** Tag carried by sandboxes that serve as snapshots (hibernated forks). */
const SNAPSHOT_TAG = 'computesdk-snapshot';

interface SandboxState {
  sdk: CodeSandbox;
  /** Latest SDK handle for this sandbox id (replaced on resume). */
  current: CodesandboxNativeSandbox;
  client?: Promise<SandboxClient>;
  /** Cached preview token for private sandboxes, minted on first getUrl. */
  hostToken?: HostToken;
}

const states = new WeakMap<CodesandboxNativeSandbox, SandboxState>();
/** Tracked states by sandbox id, so a snapshot can refresh its source's session. */
const statesById = new Map<string, SandboxState>();
/** Open clients by sandbox id, so destroy can close the session before deleting. */
const openClients = new Map<string, Promise<SandboxClient>>();

function resolveApiKey(config: CodesandboxConfig): string {
  const apiKey = config.apiKey || (typeof process !== 'undefined' && process.env?.CSB_API_KEY) || '';
  if (!apiKey) {
    throw new Error(`Missing CodeSandbox API key. Provide 'apiKey' in config or set CSB_API_KEY environment variable.`);
  }
  return apiKey;
}

function sdkFor(config: CodesandboxConfig): CodeSandbox {
  return new CodeSandbox(resolveApiKey(config));
}

async function closeClient(sandboxId: string): Promise<void> {
  const client = openClients.get(sandboxId);
  if (!client) return;
  openClients.delete(sandboxId);
  try {
    const open = await client;
    await open.disconnect().catch(() => undefined);
    open.dispose();
  } catch { /* already gone */ }
}

function track(sdk: CodeSandbox, native: CodesandboxNativeSandbox): CodesandboxSandbox {
  const state: SandboxState = { sdk, current: native };
  states.set(native, state);
  statesById.set(native.id, state);
  const sandbox = native as CodesandboxSandbox;
  Object.defineProperty(sandbox, 'pause', {
    configurable: true,
    value: async () => {
      await closeClient(sandbox.id);
      state.client = undefined;
      await sdk.sandboxes.hibernate(sandbox.id);
    },
  });
  Object.defineProperty(sandbox, 'resume', {
    configurable: true,
    value: async () => {
      await closeClient(sandbox.id);
      state.client = undefined;
      state.current = await sdk.sandboxes.resume(sandbox.id);
    },
  });
  return sandbox;
}

/** Reopens a running sandbox's session with fresh connection details. */
async function refreshSession(sandboxId: string): Promise<void> {
  await closeClient(sandboxId);
  const state = statesById.get(sandboxId);
  if (!state) return;
  state.client = undefined;
  state.current = await state.sdk.sandboxes.resume(sandboxId);
}

function getClient(sandbox: CodesandboxNativeSandbox): Promise<SandboxClient> {
  const state = states.get(sandbox);
  if (!state) return sandbox.connect();
  if (state.client && openClients.get(sandbox.id) !== state.client) state.client = undefined;
  if (!state.client) {
    const client = state.current.connect();
    state.client = client;
    openClients.set(sandbox.id, client);
    client.catch(() => {
      if (state.client === client) state.client = undefined;
      if (openClients.get(sandbox.id) === client) openClients.delete(sandbox.id);
    });
  }
  return state.client;
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function randomToken(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Exit code `timeout(1)` reports when it stops a command. */
const TIMEOUT_EXIT_CODE = 124;

/**
 * `commands.run` executes in a terminal: stdout and stdin are a TTY, stdout and
 * stderr are merged with CRLF line endings, a non-zero exit throws with the
 * output dropped, and a command that finishes before the SDK subscribes to it
 * can lose its output or never report its exit. So the
 * command runs with stdin from /dev/null and stdout and stderr captured to
 * files; the exit code and base64 of both streams are written between two
 * markers to a result file, which is printed and, if the printed copy is
 * missing, read back; the file appearing also counts as completion. The marker is printed in two pieces so it never appears
 * verbatim in the command text.
 */
function wrapCommand(command: string, token: string, timeoutMs?: number): string {
  const out = `/tmp/.computesdk-${token}.out`;
  const err = `/tmp/.computesdk-${token}.err`;
  const marker = `'__CSDK_' '${token}__'`;
  const body = timeoutMs && timeoutMs > 0
    ? `if command -v timeout >/dev/null 2>&1; then timeout -k 2 ${Math.max(1, Math.ceil(timeoutMs / 1000))} bash -c ${shQuote(command)}; else bash -c ${shQuote(command)}; fi`
    : command;
  return [
    `(\n${body}\n) </dev/null >${out} 2>${err}; __csdk_ec=$?`,
    `{ printf '%s%s%s:' ${marker} "$__csdk_ec"; base64 ${out} | tr -d '\\n'; printf ':'; base64 ${err} | tr -d '\\n'; printf '%s%s' ${marker}; } >${resultPath(token)}.tmp`,
    `mv -f ${resultPath(token)}.tmp ${resultPath(token)}; rm -f ${out} ${err}; cat ${resultPath(token)}`,
  ].join('; ');
}

function resultPath(token: string): string {
  return `/tmp/.computesdk-${token}.res`;
}

function parseWrapped(output: string, marker: string): { stdout: string; stderr: string; exitCode: number } | undefined {
  const flat = output.replace(/[\r\n]/g, '');
  const start = flat.indexOf(marker);
  if (start === -1) return undefined;
  const end = flat.indexOf(marker, start + marker.length);
  if (end === -1) return undefined;
  const [code, out = '', err = ''] = flat.slice(start + marker.length, end).split(':');
  const exitCode = Number.parseInt(code, 10);
  if (!Number.isFinite(exitCode)) return undefined;
  return {
    stdout: Buffer.from(out, 'base64').toString('utf8'),
    stderr: Buffer.from(err, 'base64').toString('utf8'),
    exitCode,
  };
}

/** The session failed before the command started, so it is safe to retry. */
class SessionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * Runs a wrapped command and resolves with its printed output once the SDK
 * reports it finished or its result file exists (`''` if only the file did),
 * or `undefined` past `timeoutMs`.
 */
async function runToCompletion(
  client: SandboxClient,
  wrapped: string,
  runOpts: { env?: Record<string, string>; cwd?: string },
  resultFile: string,
  timeoutMs?: number,
): Promise<string | undefined> {
  const cmd = await client.commands.runBackground(wrapped, runOpts).catch((error) => { throw new SessionError(error); });
  let settled = false;
  const finished = cmd.waitUntilComplete().then(
    (output) => output,
    (error) => (typeof (error as any)?.output === 'string' ? (error as any).output : ''),
  );
  const polled = (async () => {
    for (let delay = 100; !settled; delay = Math.min(delay * 2, 1000)) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (settled) break;
      const exists = await client.fs.stat(resultFile).then(() => true, () => false);
      if (exists) {
        // The SDK missed the exit; drop its shell so its listeners go too.
        cmd.kill().catch(() => undefined);
        return '';
      }
    }
    return '';
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = timeoutMs === undefined
    ? undefined
    : new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
  try {
    return await Promise.race([finished, polled, ...(deadline ? [deadline] : [])]);
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}

export const codesandbox = defineProvider<CodesandboxSandbox, CodesandboxConfig, any, any>({
  name: 'codesandbox',
  sizes: (config, profile, options) => {
    if ((options as { vmTier?: unknown } | undefined)?.vmTier !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native CodeSandbox vmTier');
    }
    const size = SIZE_TIERS[profile.sizeClass];
    if (!size) {
      return { status: 'unsupported', reason: `CodeSandbox has no VM tier for ${profile.sizeClass}.` };
    }
    const resolved = { vcpus: size.vcpus, memoryMiB: size.memoryMiB, diskMiB: CODESANDBOX_DISK_MIB };
    const templateId = sizeTemplateOf(config, profile.sizeClass);
    if (templateId && (options?.templateId !== undefined || options?.snapshotId !== undefined)) {
      return {
        status: 'unsupported',
        reason: `CodeSandbox gives ${size.tier} its memory only on a template built at that tier; drop templateId/snapshotId to boot the ${profile.sizeClass} size template.`,
      };
    }
    return {
      status: 'supported',
      nativeOptions: { ...(templateId ? { templateId } : {}), vmTier: { name: size.tier } },
      resolved,
    };
  },
  methods: {
    instances: {
      create: async (config: CodesandboxConfig, options?: CreateInstanceOptions) => {
        const sdk = sdkFor(config);
        try {
          const {
            timeout: _timeout, envs, name: _name, metadata: _metadata,
            templateId: optTemplateId, snapshotId, sandboxId: _sandboxId,
            namespace: _namespace, directory: _directory, ...providerOptions
          } = options || {};
          const createOptions: any = { ...providerOptions };
          // A snapshot is a hibernated fork: restoring forks it again, so the
          // snapshot stays reusable and every restore is a new sandbox.
          const templateId = snapshotId || optTemplateId || config.templateId;
          if (templateId) createOptions.id = templateId;
          if (envs && Object.keys(envs).length > 0) createOptions.envVars = envs;
          const sandbox = await sdk.sandboxes.create(createOptions);
          return { instance: track(sdk, sandbox), instanceId: sandbox.id };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/unauthori[sz]ed|API key/i.test(message)) {
            throw new Error(`CodeSandbox authentication failed. Please check your CSB_API_KEY environment variable. (${message})`);
          }
          const hint = options?.snapshotId ? undefined : missingSizeTemplateHint(config, options?.templateId, message);
          throw new Error(`Failed to create CodeSandbox sandbox: ${message}${hint ? `. ${hint}` : ''}`);
        }
      },

      getById: async (config: CodesandboxConfig, sandboxId: string) => {
        const sdk = sdkFor(config);
        try {
          const sandbox = await sdk.sandboxes.resume(sandboxId);
          return { instance: track(sdk, sandbox), instanceId: sandboxId };
        } catch { return null; }
      },

      list: async (_config: CodesandboxConfig) => {
        throw new Error(`CodeSandbox provider does not support listing sandboxes.`);
      },

      destroy: async (config: CodesandboxConfig, sandboxId: string) => {
        const sdk = sdkFor(config);
        // Deleting a running VM intermittently fails with "An unexpected error
        // occurred", so close our session and shut the VM down first, then retry.
        await closeClient(sandboxId);
        statesById.delete(sandboxId);
        try { await sdk.sandboxes.shutdown(sandboxId); } catch { /* delete reports the real error */ }
        let lastError: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await sdk.sandboxes.delete(sandboxId);
            return;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/not found|404/i.test(message)) return;
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
          }
        }
        const message = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(`Failed to delete CodeSandbox sandbox "${sandboxId}": ${message}`);
      },

      runCommand: async (sandbox: CodesandboxSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        const runOpts: { env?: Record<string, string>; cwd?: string } = {};
        if (options?.env && Object.keys(options.env).length > 0) runOpts.env = options.env;
        if (options?.cwd) runOpts.cwd = options.cwd;
        const run = async (): Promise<CommandResult> => {
          const client = await getClient(sandbox).catch((error) => { throw new SessionError(error); });
          if (options?.background) {
            await client.commands.runBackground(`setsid bash -c ${shQuote(command)} </dev/null >/dev/null 2>&1 &`, runOpts)
              .catch((error) => { throw new SessionError(error); });
            return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startTime };
          }
          const token = randomToken();
          const marker = `__CSDK_${token}__`;
          const clientTimeoutMs = options?.timeout && options.timeout > 0 ? options.timeout + 10_000 : undefined;
          const output = await runToCompletion(client, wrapCommand(command, token, options?.timeout), runOpts, resultPath(token), clientTimeoutMs);
          if (output === undefined) {
            return { stdout: '', stderr: `Command timed out after ${options!.timeout}ms`, exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startTime };
          }
          let parsed = parseWrapped(output, marker);
          if (!parsed) {
            const saved = await client.fs.readTextFile(resultPath(token)).catch(() => undefined);
            parsed = saved === undefined ? undefined : parseWrapped(saved, marker);
          }
          client.fs.remove(resultPath(token)).catch(() => undefined);
          if (!parsed) {
            return { stdout: output.replace(/\r\n/g, '\n'), stderr: '', exitCode: 0, durationMs: Date.now() - startTime };
          }
          return { ...parsed, durationMs: Date.now() - startTime };
        };
        try {
          try {
            return await run();
          } catch (error) {
            if (!(error instanceof SessionError)) throw error;
            // A stale session, e.g. after the VM was suspended: reconnect once.
            await refreshSession(sandbox.id);
            return await run();
          }
        } catch (error) {
          const exitCode = typeof (error as any)?.exitCode === 'number' ? (error as any).exitCode : 127;
          return { stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode, durationMs: Date.now() - startTime };
        }
      },

      getInfo: async (sandbox: CodesandboxSandbox): Promise<InstanceInfo> => ({
        id: sandbox.id,
        provider: 'codesandbox',
        status: 'running',
        createdAt: new Date(),
        timeout: 300000,
        metadata: { cluster: sandbox.cluster, bootupType: sandbox.bootupType, isUpToDate: sandbox.isUpToDate }
      }),

      getUrl: async (sandbox: CodesandboxSandbox, options: { port: number; protocol?: string }): Promise<string> => {
        const protocol = options.protocol || 'https';
        const state = states.get(sandbox);
        // An already-open session knows the correct host shape and carries a
        // preview token when the session was created with one.
        if (state?.client) {
          try {
            const client = await state.client;
            const url = client.hosts.getUrl(options.port, protocol);
            if (url.includes('preview_token=')) return url;
          } catch { /* fall through to the token-minting path below */ }
        }
        // CodeSandbox hosts are addressed as <sandboxId>-<port>.csb.app (the
        // port is part of the subdomain, not a URL port suffix). Private
        // sandboxes additionally require a preview token.
        const publicUrl = `${protocol}://${sandbox.id}-${options.port}.csb.app`;
        if (!state?.sdk) return publicUrl;
        try {
          const info = await state.sdk.sandboxes.get(sandbox.id);
          if (info.privacy !== 'private') return publicUrl;
          let token = state.hostToken;
          if (!token || (token.expiresAt && token.expiresAt.getTime() <= Date.now() + 60_000)) {
            token = await state.sdk.hosts.createToken(sandbox.id, {
              expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            });
            state.hostToken = token;
          }
          return state.sdk.hosts.getUrl(token, options.port, protocol);
        } catch {
          return publicUrl;
        }
      },

      filesystem: {
        readFile: async (sandbox: CodesandboxSandbox, path: string): Promise<string> => {
          const client = await getClient(sandbox);
          return client.fs.readTextFile(path);
        },
        writeFile: async (sandbox: CodesandboxSandbox, path: string, content: string): Promise<void> => {
          const client = await getClient(sandbox);
          await client.fs.writeTextFile(path, content);
        },
        mkdir: async (sandbox: CodesandboxSandbox, path: string): Promise<void> => {
          const client = await getClient(sandbox);
          await client.fs.mkdir(path, true);
        },
        readdir: async (sandbox: CodesandboxSandbox, path: string): Promise<FileEntry[]> => {
          const client = await getClient(sandbox);
          const entries = await client.fs.readdir(path);
          return entries.map((entry) => ({
            name: entry.name,
            type: entry.type === 'directory' ? 'directory' as const : 'file' as const,
            size: 0,
            modified: new Date()
          }));
        },
        exists: async (sandbox: CodesandboxSandbox, path: string): Promise<boolean> => {
          const client = await getClient(sandbox);
          try { await client.fs.stat(path); return true; } catch { return false; }
        },
        remove: async (sandbox: CodesandboxSandbox, path: string): Promise<void> => {
          const client = await getClient(sandbox);
          await client.fs.remove(path, true);
        }
      },

      // Hibernate keeps the VM's memory and disk; resume wakes the same sandbox id.
      pause: (sandbox: CodesandboxSandbox) => sandbox.pause(),
      resume: (sandbox: CodesandboxSandbox) => sandbox.resume(),
      pauseCapabilities: { memory: true },

      getInstance: (sandbox: CodesandboxSandbox): CodesandboxSandbox => sandbox,
    },

    snapshot: {
      // A fork of the running sandbox (memory, processes and disk), hibernated
      // so it persists as a restore point independent of the source.
      create: async (config: CodesandboxConfig, sandboxId: string, options?: { name?: string }) => {
        const sdk = sdkFor(config);
        try {
          const fork = await sdk.sandboxes.create({
            id: sandboxId,
            tags: [SNAPSHOT_TAG],
            ...(options?.name ? { title: options.name } : {}),
          });
          await sdk.sandboxes.hibernate(fork.id);
          // Forking suspends and resumes the source VM, which can drop its session.
          await refreshSession(sandboxId);
          return { id: fork.id, provider: 'codesandbox', createdAt: new Date(), metadata: { name: options?.name, sourceSandboxId: sandboxId } };
        } catch (error) {
          throw new Error(`Failed to create CodeSandbox snapshot: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      list: async (config: CodesandboxConfig) => {
        const sdk = sdkFor(config);
        const { sandboxes } = await sdk.sandboxes.list({ tags: [SNAPSHOT_TAG] });
        return sandboxes
          .filter((s) => s.tags?.includes(SNAPSHOT_TAG))
          .map((s) => ({ id: s.id, provider: 'codesandbox', createdAt: s.createdAt, metadata: { name: s.title } }));
      },
      delete: async (config: CodesandboxConfig, snapshotId: string) => {
        const sdk = sdkFor(config);
        try {
          await sdk.sandboxes.delete(snapshotId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/not found|404/i.test(message)) {
            throw new Error(`Failed to delete CodeSandbox snapshot "${snapshotId}": ${message}`);
          }
        }
      },
      // Forks keep the whole VM, memory and /tmp included; the source keeps
      // running, and each restore is an independent fork of the snapshot.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false, source: 'kept', fork: true, readiness: 'immediate' },
    },

    template: {
      create: async (_config: CodesandboxConfig, _options: { name: string }) => {
        throw new Error(`CodeSandbox templates must be created via the dashboard.`);
      },
      list: async (_config: CodesandboxConfig) => { throw new Error(`CodeSandbox provider does not support listing templates via API.`); },
      delete: async (_config: CodesandboxConfig, _templateId: string) => { throw new Error(`CodeSandbox templates must be deleted via the dashboard.`); }
    }
  }
});
