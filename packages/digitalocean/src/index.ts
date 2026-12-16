/**
 * DigitalOcean Sandboxes provider — thin adapter over @digitalocean/dots/sandbox.
 *
 * Benchmark posture: create waits until RUNNING when the API returns CREATING;
 * exec is one streaming call; FS uses native files APIs under /workspace only
 * (Spaces-staged transfers are an SDK/platform cost, not a shell fallback).
 * Snapshot create is eventual (CREATING → waitUntilReady); restore matches the
 * source size slug. Preview URLs: create-time ingressPorts + getUrl → expose().
 */

import { posix } from 'node:path';
import { Writable } from 'node:stream';
import {
  SandboxClient,
  Snapshot,
  Template,
  NotFoundError,
  SandboxTimeoutError,
  type Sandbox as DoSandbox,
  type SandboxState,
} from '@digitalocean/dots/sandbox';
import { defineProvider, InstanceSizeError, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateTemplateOptions,
  FileEntry,
  InstanceInfo,
  InstanceSizeClass,
  InstanceSizeManager,
  Provider,
  RegionManager,
  RunCommandOptions,
} from '@computesdk/provider';

/** Default template name — mirrors `@digitalocean/dots/sandbox` DEFAULT_TEMPLATE. */
export const DEFAULT_TEMPLATE = 'coding-base';
/** Default size slug — mirrors `@digitalocean/dots/sandbox` DEFAULT_SIZE. */
export const DEFAULT_SIZE = 'mars-2vcpu-4gb';

export interface DigitalOceanConfig {
  /** DigitalOcean API token — falls back to DIGITALOCEAN_ACCESS_TOKEN */
  token?: string;
  /** API origin — falls back to DIGITALOCEAN_API_URL, then the public API */
  apiUrl?: string;
  /** Template name (default: coding-base) */
  template?: string;
  /** Size slug (default: mars-2vcpu-4gb) */
  size?: string;
  /** When false, egress is limited to the platform file-transfer host (default: true) */
  allowInternetAccess?: boolean;
  /**
   * Guest ports published as HTTPS preview URLs for `getUrl` / `sandbox.expose`.
   * At most 5; fixed for the life of the sandbox. Omit for DO defaults
   * (8642, 8080, 9090, 8000, 9000). Overridable per create via `ingressPorts` / `ports`.
   */
  ingressPorts?: number[];
}

/** DO template builds need an OCI image ref; `name` is required by ComputeSDK. */
export interface DigitalOceanCreateTemplateOptions extends CreateTemplateOptions {
  /** OCI image: `registry/repository:tag` or `registry/repository@digest` */
  sourceOciRef: string;
  /** Base template to rebase onto (default: coding-base) */
  baseTemplate?: string;
}

const SNAPSHOT_NAME_RE = /^[a-z0-9-]{1,63}$/;

function sanitizeSnapshotName(name: string | undefined): string | undefined {
  if (!name?.trim()) return undefined;
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  if (!normalized || !SNAPSHOT_NAME_RE.test(normalized)) return undefined;
  return normalized;
}

/** Resolve create({ templateId }) to the template *name* Sandbox.create expects. */
async function resolveTemplateName(
  client: SandboxClient,
  templateIdOrName: string | undefined,
  fallback: string,
): Promise<string> {
  if (!templateIdOrName?.trim()) return fallback;
  const value = templateIdOrName.trim();
  const cached = templateNameCache.get(value);
  if (cached) return cached;
  try {
    const template = await client.Template.get(value);
    const name = template.name || value;
    templateNameCache.set(value, name);
    if (template.templateId) templateNameCache.set(template.templateId, name);
    return name;
  } catch {
    return value;
  }
}

/** Prefer an explicit size, then remembered snapshot source size, then config default. */
async function resolveCreateSize(
  client: SandboxClient,
  native: DoCreateNative,
  fallback: string,
): Promise<string> {
  if (native.size?.trim()) return native.size.trim();
  if (!native.snapshotId) return fallback;
  const remembered = snapshotSourceSizes.get(native.snapshotId);
  if (remembered) return remembered;
  try {
    const snapshot = await client.Snapshot.get(native.snapshotId);
    if (snapshot.sandboxId) {
      const source = await client.Sandbox.get(snapshot.sandboxId);
      const slug = source.info.sizeSlug?.trim();
      if (slug) {
        snapshotSourceSizes.set(native.snapshotId, slug);
        return slug;
      }
    }
  } catch {
    // Source may already be gone; fall through to default (matches coding-base benches).
  }
  return fallback;
}

interface ResolvedDigitalOceanConfig {
  token: string;
  apiUrl?: string;
  template: string;
  size: string;
  allowInternetAccess: boolean;
  ingressPorts?: number[];
}

type DoCreateNative = CreateInstanceOptions & {
  size?: string;
  /** DO-native name; preferred over `ports`. */
  ingressPorts?: number[];
  /** ComputeSDK / conformance alias — mapped to `ingressPorts`. */
  ports?: Array<number | { port: number }>;
};

/** Normalize create `ports` / `ingressPorts` / config defaults into DO's ingressPorts list. */
function resolveIngressPorts(
  native: DoCreateNative,
  configPorts: number[] | undefined,
): number[] | undefined {
  const fromCreate = native.ingressPorts ?? native.ports;
  const raw = fromCreate ?? configPorts;
  if (!raw?.length) return undefined;
  return raw.map((entry, i) => {
    const port = typeof entry === 'number' ? entry : entry?.port;
    if (!Number.isInteger(port)) {
      throw new Error(`DigitalOcean create: ingressPorts[${i}] must be an integer port`);
    }
    return port;
  });
}

/** Mars size slug + resolved shape for each supported standard sizeClass. */
export const DIGITALOCEAN_SIZE_SLUGS: Readonly<
  Partial<Record<InstanceSizeClass, { size: string; vcpus: number; memoryMiB: number }>>
> = Object.freeze({
  xs: { size: 'mars-1vcpu-1gb', vcpus: 1, memoryMiB: 1024 },
  md: { size: 'mars-2vcpu-4gb', vcpus: 2, memoryMiB: 4096 },
  lg: { size: 'mars-4vcpu-8gb', vcpus: 4, memoryMiB: 8192 },
  '2xl': { size: 'mars-16vcpu-32gb', vcpus: 16, memoryMiB: 32768 },
});

const PROVIDER = 'digitalocean';
const clients = new Map<string, SandboxClient>();
/** templateId/name → template name used by Sandbox.create (avoids a GET on every create). */
const templateNameCache = new Map<string, string>();
/**
 * snapshotId → source sizeSlug. Restore must match the source size; the snapshot
 * API does not return sizeSlug, so we remember it from create / source lookup.
 */
const snapshotSourceSizes = new Map<string, string>();

const READY_POLL_MS = 200;
const PREVIEW_POLL_MS = 200;
const SNAPSHOT_READY_POLL_MS = 500;

const CREATE_WAITING_STATES = new Set(['SANDBOX_STATE_CREATING']);
const RESUME_WAITING_STATES = new Set(['SANDBOX_STATE_CREATING', 'SANDBOX_STATE_PAUSED']);

/**
 * Poll until RUNNING. Fail fast on terminal / unexpected states (matches dots
 * `waitUntilRunning`, plus PAUSED while resume is settling).
 */
async function ensureRunning(
  sandbox: DoSandbox,
  timeoutMs = 120_000,
  waiting: ReadonlySet<string> = CREATE_WAITING_STATES,
): Promise<DoSandbox> {
  const deadline = Date.now() + timeoutMs;
  while (sandbox.state !== 'SANDBOX_STATE_RUNNING') {
    if (!waiting.has(sandbox.state)) {
      throw new Error(
        `DigitalOcean sandbox ${sandbox.sandboxId} will not become running: ${sandbox.state}`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `DigitalOcean sandbox ${sandbox.sandboxId} not running in time (state ${sandbox.state})`,
      );
    }
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
    await sandbox.getInfo();
  }
  return sandbox;
}

function resolveConfig(config: DigitalOceanConfig): ResolvedDigitalOceanConfig {
  const token =
    (config.token ?? (typeof process !== 'undefined' ? process.env?.DIGITALOCEAN_ACCESS_TOKEN : undefined) ?? '').trim();
  if (!token) {
    throw new Error(
      'Missing DigitalOcean API token for digitalocean.\n\n' +
        'Create a token with sandbox scopes at https://cloud.digitalocean.com/account/api/tokens\n' +
        'Then pass it: digitalocean({ token: "dop_v1_..." })\n' +
        'Or set DIGITALOCEAN_ACCESS_TOKEN in your environment.',
    );
  }
  const apiUrl =
    config.apiUrl ??
    (typeof process !== 'undefined' ? process.env?.DIGITALOCEAN_API_URL : undefined) ??
    undefined;
  return {
    token,
    apiUrl: apiUrl?.replace(/\/+$/, '') || undefined,
    template: config.template?.trim() || DEFAULT_TEMPLATE,
    size: config.size?.trim() || DEFAULT_SIZE,
    allowInternetAccess: config.allowInternetAccess !== false,
    ingressPorts: config.ingressPorts?.length ? [...config.ingressPorts] : undefined,
  };
}

function getClient(resolved: ResolvedDigitalOceanConfig): SandboxClient {
  const key = `${resolved.token}\0${resolved.apiUrl ?? ''}`;
  let client = clients.get(key);
  if (!client) {
    client = new SandboxClient({ token: resolved.token, apiUrl: resolved.apiUrl });
    clients.set(key, client);
  }
  return client;
}

function mapStatus(state: SandboxState | string | undefined): InstanceInfo['status'] {
  switch (state) {
    case 'SANDBOX_STATE_RUNNING':
    case 'SANDBOX_STATE_CREATING':
      return 'running';
    case 'SANDBOX_STATE_PAUSED':
      return 'stopped';
    default:
      return 'error';
  }
}

function requireWorkspacePath(path: string, op: string): string {
  if (typeof path !== 'string' || !path.trim()) {
    throw new Error(`DigitalOcean filesystem.${op}: path is required`);
  }
  const p = path.trim();
  // Relative → /workspace/<rel>. Normalize so `..` cannot escape /workspace.
  const absolute = p.startsWith('/') ? posix.normalize(p) : posix.join('/workspace', p);
  if (absolute !== '/workspace' && !absolute.startsWith('/workspace/')) {
    throw new Error(
      `DigitalOcean filesystem.${op}: path must be under /workspace (got ${JSON.stringify(path)}). ` +
        'This provider uses the native files API only — no shell FS fallback.',
    );
  }
  return absolute;
}

async function downloadText(sandbox: DoSandbox, path: string): Promise<string> {
  const chunks: Buffer[] = [];
  await sandbox.files.download(
    path,
    new Writable({
      write(chunk, _enc, done) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        done();
      },
    }),
  );
  return Buffer.concat(chunks).toString('utf8');
}

function toCommandResult(
  result: { stdout?: string; stderr?: string; exitCode: number },
  startedAt: number,
): CommandResult {
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: result.exitCode,
    durationMs: Date.now() - startedAt,
  };
}

function isTimedOut(result: { exitCode: number; status?: string }, startedAt: number, timeoutMs: number): boolean {
  if (result.status && /time/i.test(result.status)) return true;
  return (result.exitCode === 137 || result.exitCode === TIMEOUT_EXIT_CODE || result.exitCode === -1)
    && Date.now() - startedAt >= timeoutMs;
}

async function runExec(
  sandbox: DoSandbox,
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const startedAt = Date.now();
  try {
    if (options.background) {
      const cmd = await sandbox.commands.start('bash', {
        args: ['-lc', command],
        cwd: options.cwd,
        envVars: options.env,
        timeoutSeconds: options.timeout ? Math.max(1, Math.ceil(options.timeout / 1000)) : undefined,
      });
      return {
        stdout: String(cmd.pid),
        stderr: '',
        exitCode: 0,
        durationMs: Date.now() - startedAt,
      };
    }

    // exec's `timeout` is a server-side kill ("Omit or 0 for no timeout", dots sandbox/exec.ts),
    // so no timeout runs to completion. A killed command reports SIGKILL (137) or a
    // timeout status; both become 124.
    const result = await sandbox.exec(command, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout !== undefined ? Math.max(1, Math.ceil(options.timeout / 1000)) : undefined,
      onStdout: options.onStdout,
      onStderr: options.onStderr,
    });
    if (options.timeout !== undefined && isTimedOut(result, startedAt, options.timeout)) {
      return { ...toCommandResult(result, startedAt), exitCode: TIMEOUT_EXIT_CODE };
    }
    return toCommandResult(result, startedAt);
  } catch (error) {
    // The SDK gives up 15 s after the timeout when the sandbox sends nothing more.
    if (options.timeout !== undefined && !options.background && error instanceof SandboxTimeoutError) {
      return { stdout: '', stderr: `Command timed out after ${options.timeout}ms`, exitCode: TIMEOUT_EXIT_CODE, durationMs: Date.now() - startedAt };
    }
    throw Object.assign(new Error(`DigitalOcean runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  }
}

const _provider = defineProvider<DoSandbox, DigitalOceanConfig>({
  name: PROVIDER,

  sizes: (_config, profile, options) => {
    if ((options as { size?: unknown } | undefined)?.size !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native DigitalOcean size');
    }
    if ((options as { snapshotId?: unknown } | undefined)?.snapshotId !== undefined) {
      throw new InstanceSizeError(
        'conflict',
        'cannot combine sizeClass with snapshotId — restore keeps the snapshot source size',
      );
    }
    const mapped = DIGITALOCEAN_SIZE_SLUGS[profile.sizeClass];
    if (!mapped) {
      return {
        status: 'unsupported',
        reason:
          `DigitalOcean Sandboxes have no enabled mars slug for sizeClass ${profile.sizeClass} ` +
          `(${profile.vcpus} vCPU / ${profile.memoryMiB} MiB). Supported: xs, md, lg, 2xl.`,
      };
    }
    return {
      status: 'supported',
      nativeOptions: { size: mapped.size },
      resolved: { vcpus: mapped.vcpus, memoryMiB: mapped.memoryMiB },
    };
  },

  methods: {
    instances: {
      // Sandbox.create takes no lifetime: a sandbox runs (and bills) until it is killed.
      lifetime: { unbounded: true },
      create: async (config, options?: CreateInstanceOptions) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        const native = (options ?? {}) as DoCreateNative;

        // API still requires a template name when restoring; content comes from the snapshot.
        // envVars must be empty on restore (snapshot keeps its environment).
        const template = native.snapshotId
          ? resolved.template
          : await resolveTemplateName(client, native.templateId, resolved.template);

        const ingressPorts = resolveIngressPorts(native, resolved.ingressPorts);
        const size = await resolveCreateSize(client, native, resolved.size);

        let created: DoSandbox | undefined;
        try {
          created = await client.Sandbox.create({
            template,
            size,
            allowInternetAccess: resolved.allowInternetAccess,
            envVars: native.snapshotId ? undefined : native.envs,
            restoreFromSnapshotId: native.snapshotId,
            // Fixed at create; required for getUrl/expose on non-default ports.
            ...(ingressPorts ? { ingressPorts } : {}),
          });
          // API docs say create resolves when running; still poll if CREATING so
          // first exec (TTI) does not race a not-ready box under burst load.
          const sandbox = await ensureRunning(created);
          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          // DO bills until destroy — do not leave a failed/timed-out create behind.
          if (created?.sandboxId) {
            await client.Sandbox.kill(created.sandboxId).catch(() => {});
          }
          throw error;
        }
      },

      getById: async (config, instanceId) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        try {
          // Use get (not connect) so paused boxes stay paused for pause/resume benches.
          const sandbox = await client.Sandbox.get(instanceId);
          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (error instanceof NotFoundError) return null;
          throw error;
        }
      },

      list: async (config) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        const sandboxes: DoSandbox[] = [];
        for await (const sandbox of client.Sandbox.list()) {
          sandboxes.push(sandbox);
        }
        return sandboxes.map((s) => ({ instance: s, instanceId: s.sandboxId }));
      },

      destroy: async (config, instanceId) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        await client.Sandbox.kill(instanceId);
      },

      runCommand: async (sandbox, command, options?) => runExec(sandbox, command, options),

      streamCommand: async (sandbox, command, options) => runExec(sandbox, command, options),

      getInfo: async (sandbox): Promise<InstanceInfo> => {
        // Prefer the cached record after create; avoid an extra round-trip on the hot path.
        const info = sandbox.info;
        return {
          id: sandbox.sandboxId,
          provider: PROVIDER,
          status: mapStatus(info.state),
          createdAt: info.createdAt ? new Date(info.createdAt) : new Date(),
          timeout: 300_000,
          metadata: {
            template: info.template,
            sizeSlug: info.sizeSlug,
            state: info.state,
            workspaceId: info.workspaceId,
            restoredFromSnapshotId: info.restoredFromSnapshotId,
          },
        };
      },

      getUrl: async (sandbox, options: { port: number; protocol?: string }) => {
        const protocol = options.protocol ?? 'https';
        if (protocol !== 'https' && protocol !== 'wss') {
          throw new Error(
            `DigitalOcean preview URLs are HTTPS (got ${JSON.stringify(options.protocol)}). ` +
              'Requests must also send Authorization: Bearer <DIGITALOCEAN_ACCESS_TOKEN>.',
          );
        }
        try {
          // Faster poll than SDK default (1s) — readiness is eventual but often <1s.
          const preview = await sandbox.expose(options.port, { pollIntervalMs: PREVIEW_POLL_MS });
          return protocol === 'wss' ? preview.url.replace(/^https:/, 'wss:') : preview.url;
        } catch (error) {
          throw Object.assign(
            new Error(
              `Failed to get DigitalOcean preview URL for port ${options.port}: ` +
                (error instanceof Error ? error.message : String(error)),
            ),
            { cause: error },
          );
        }
      },

      // Pause keeps the microVM; resume restores it. Memory/process survival matches DO pause.
      pause: async (sandbox) => {
        await sandbox.pause();
      },
      resume: async (sandbox) => {
        await sandbox.resume();
        // Resume POST can return before RUNNING; first-command benches need ready.
        return ensureRunning(sandbox, 120_000, RESUME_WAITING_STATES);
      },
      pauseCapabilities: { memory: true },

      filesystem: {
        readFile: async (sandbox, path) => {
          const p = requireWorkspacePath(path, 'readFile');
          return downloadText(sandbox, p);
        },

        writeFile: async (sandbox, path, content) => {
          const p = requireWorkspacePath(path, 'writeFile');
          await sandbox.files.upload(p, new TextEncoder().encode(content));
        },

        mkdir: async (sandbox, path) => {
          const p = requireWorkspacePath(path, 'mkdir');
          await sandbox.files.makeDir(p);
        },

        readdir: async (sandbox, path): Promise<FileEntry[]> => {
          const p = requireWorkspacePath(path, 'readdir');
          const entries = await sandbox.files.list(p);
          return entries.map((entry: { name: string; type?: string; size?: number; modifiedTime?: Date }) => ({
            name: entry.name,
            type: entry.type === 'directory' ? ('directory' as const) : ('file' as const),
            size: entry.size ?? 0,
            modified: entry.modifiedTime ? new Date(entry.modifiedTime) : new Date(),
          }));
        },

        exists: async (sandbox, path) => {
          const p = requireWorkspacePath(path, 'exists');
          return sandbox.files.exists(p);
        },

        remove: async (sandbox, path) => {
          const p = requireWorkspacePath(path, 'remove');
          await sandbox.files.remove(p);
        },
      },

      getInstance: (sandbox) => sandbox,
    },

    snapshot: {
      // Disk/rootfs capture of a running or paused sandbox. Create returns while
      // CREATING — callers must waitUntilReady before restore. Source stays up.
      capabilities: {
        scope: 'rootfs',
        memory: false,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'eventual',
      },
      create: async (config, instanceId, options?) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        try {
          // Source size lookup is independent of snapshot create — overlap the RTTs.
          const [sourceSizeSlug, snapshot] = await Promise.all([
            client.Sandbox.get(instanceId)
              .then((source) => source.info.sizeSlug?.trim() || undefined)
              // Best-effort: restore can still re-fetch the source later.
              .catch(() => undefined),
            client.Snapshot.create(instanceId, {
              name: sanitizeSnapshotName(options?.name),
            }),
          ]);
          if (sourceSizeSlug) snapshotSourceSizes.set(snapshot.snapshotId, sourceSizeSlug);
          return {
            id: snapshot.snapshotId,
            provider: PROVIDER,
            createdAt: snapshot.info.createdAt ? new Date(snapshot.info.createdAt) : new Date(),
            metadata: {
              name: snapshot.name,
              state: snapshot.state,
              sandboxId: snapshot.sandboxId,
              sizeBytes: snapshot.info.sizeBytes,
              sizeSlug: sourceSizeSlug,
            },
          };
        } catch (error) {
          throw Object.assign(
            new Error(
              `Failed to create DigitalOcean snapshot: ${error instanceof Error ? error.message : String(error)}`,
            ),
            { cause: error },
          );
        }
      },
      list: async (config, options?) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        const items = [];
        for await (const snapshot of client.Snapshot.list({
          sandboxId: options?.instanceId,
        })) {
          items.push({
            id: snapshot.snapshotId,
            provider: PROVIDER,
            createdAt: snapshot.info.createdAt ? new Date(snapshot.info.createdAt) : new Date(),
            metadata: {
              name: snapshot.name,
              state: snapshot.state,
              sandboxId: snapshot.sandboxId,
              sizeBytes: snapshot.info.sizeBytes,
            },
          });
        }
        return items;
      },
      delete: async (config, snapshotId) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        await client.Snapshot.delete(snapshotId);
      },
      waitUntilReady: async (config, snapshotId, options?) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        const snapshot = await client.Snapshot.get(snapshotId);
        await snapshot.waitUntilReady({
          timeoutMs: options?.timeoutMs,
          pollIntervalMs: SNAPSHOT_READY_POLL_MS,
        });
      },
    },

    template: {
      create: async (config, options: CreateTemplateOptions) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        const opts = options as DigitalOceanCreateTemplateOptions;
        const sourceOciRef = opts.sourceOciRef?.trim();
        if (!opts.name?.trim()) {
          throw new Error('DigitalOcean template.create: `name` is required');
        }
        if (!sourceOciRef) {
          throw new Error(
            'DigitalOcean template.create: `sourceOciRef` is required ' +
              '(OCI image like registry.digitalocean.com/team/image:tag)',
          );
        }
        if (opts.description !== undefined || opts.metadata !== undefined) {
          throw new Error('DigitalOcean template builds do not support description or metadata');
        }
        const template = await client.Template.create({
          name: opts.name.trim(),
          sourceOciRef,
          baseTemplate: opts.baseTemplate?.trim() || DEFAULT_TEMPLATE,
        });
        // Builds are async; wait so create({ templateId }) can use a ready template.
        await template.waitUntilReady();
        return {
          id: template.templateId,
          provider: PROVIDER,
          name: template.name,
          createdAt: template.info.createdAt ? new Date(template.info.createdAt) : new Date(),
          metadata: {
            name: template.name,
            status: template.status,
            baseTemplate: template.info.baseTemplate,
            image: template.info.image,
          },
        };
      },
      list: async (config, options?) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        const items = [];
        for await (const template of client.Template.list()) {
          items.push({
            id: template.templateId,
            provider: PROVIDER,
            name: template.name,
            createdAt: template.info.createdAt ? new Date(template.info.createdAt) : new Date(),
            metadata: {
              name: template.name,
              status: template.status,
              baseTemplate: template.info.baseTemplate,
              image: template.info.image,
            },
          });
          if (options?.limit !== undefined && items.length >= options.limit) break;
        }
        return items;
      },
      delete: async (config, templateId) => {
        const resolved = resolveConfig(config);
        const client = getClient(resolved);
        await client.Template.delete(templateId);
      },
    },
  },
});

/**
 * Factory return type uses `Provider` (not the dots `Sandbox` class) so the
 * published `.d.ts` does not import `@digitalocean/dots` — dots is bundled into
 * JS and is only a build-time / monorepo dependency.
 */
export type DigitalOceanProvider = Provider & {
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
};

export const digitalocean = (config: DigitalOceanConfig = {}): DigitalOceanProvider =>
  _provider(config);
