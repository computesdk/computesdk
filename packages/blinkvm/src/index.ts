/**
 * BlinkVM provider: Linux microVM sandboxes through `@blinkdotnew/blinkvm`.
 */

import { createHash } from 'node:crypto';

import { CommandExitError, Sandbox, Template, TimeoutError } from '@blinkdotnew/blinkvm';
import type { ConnectionOpts, EntryInfo, SandboxOpts, SnapshotInfo } from '@blinkdotnew/blinkvm';
import { defineProvider } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider';

import {
  BLINKVM_DEFAULT_TIMEOUT_MS,
  PROVIDER,
  blinkvmCommandLimit,
  blinkvmLifetime,
  blinkvmPauseCapabilities,
  blinkvmSizes,
  type BlinkVMConfig,
} from './metadata';

export {
  BLINKVM_SIZES,
  blinkvmMetadata,
  type BlinkVMConfig,
  type BlinkVMSize,
} from './metadata';

/** BlinkVM-specific create options, passed through to `Sandbox.create`. */
export interface BlinkVMCreateOptions extends CreateInstanceOptions {
  /** A BlinkVM size name (`small`, `medium`, `large`, ...). Can't be combined with `sizeClass`. */
  size?: string;
  /** vCPUs; with `memoryMB`, picks the smallest size that has both. */
  cpuCount?: number;
  /** Memory in MiB; with `cpuCount`, picks the smallest size that has both. */
  memoryMB?: number;
  /** `false` blocks all outbound traffic. */
  allowInternetAccess?: boolean;
  /** Outbound allow/deny lists (CIDRs or hostnames). */
  network?: SandboxOpts['network'];
  /** `{ onTimeout: 'pause' }` pauses instead of deleting at the end of the lifetime. */
  lifecycle?: SandboxOpts['lifecycle'];
  /** Values injected by BlinkVM's egress proxy; never written into the sandbox. */
  secrets?: SandboxOpts['secrets'];
  /** Makes a retried create return the first sandbox instead of a second one. */
  idempotencyKey?: string;
}

/** A snapshot as returned by `provider.snapshot.*`. */
export interface BlinkVMSnapshot {
  id: string;
  provider: typeof PROVIDER;
  createdAt: Date;
  metadata: { names: string[]; sandboxId?: string; bytes?: number };
}

/** Exit code reported for a command stopped by its `timeout`, as `timeout(1)` does. */
const TIMEOUT_EXIT_CODE = 124;

/** Sandbox lookups `list()` runs at once. */
const LIST_CONCURRENCY = 8;

function connection(config: BlinkVMConfig): ConnectionOpts {
  const env = typeof process !== 'undefined' ? process.env : {};
  const apiKey = config.apiKey || env.BLINK_SANDBOX_API_KEY || env.BLINKVM_API_KEY;
  if (!apiKey) {
    throw new Error(
      'Missing BlinkVM API key.\n\n' +
      'Get a key at https://app.blinkvm.dev\n' +
      'Then pass it: blinkvm({ apiKey: "odr_..." })\n' +
      'Or set BLINK_SANDBOX_API_KEY in your environment.'
    );
  }
  return {
    apiKey,
    ...(config.apiUrl ? { apiUrl: config.apiUrl } : {}),
  };
}

const isNotFound = (error: unknown) =>
  (error as { name?: string })?.name === 'SandboxNotFoundError'
  || (error as { name?: string })?.name === 'NotFoundError'
  || (error as { status?: number })?.status === 404;

function stringMetadata(metadata?: Record<string, unknown>): Record<string, string> | undefined {
  if (!metadata) return undefined;
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
  );
}

const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const HOST = /^(?:localhost|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::\d{1,5})?$/;

/** Docker's reading of an image reference (`ubuntu` is `docker.io/library/ubuntu:latest`), or null for one it refuses. */
function parseImage(ref: string): { registry: string; repository: string; tag: string; digest?: string } | null {
  if (!ref || ref !== ref.trim() || ref.length > 512) return null;
  const at = ref.indexOf('@');
  const digest = at >= 0 ? ref.slice(at + 1) : undefined;
  if (digest !== undefined && !DIGEST.test(digest)) return null;
  let rest = at >= 0 ? ref.slice(0, at) : ref;
  let tag = 'latest';
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG.test(tag)) return null;
  }
  const parts = rest.split('/');
  let registry = 'docker.io';
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0] as string)) {
    registry = (parts.shift() as string).toLowerCase();
    if (!HOST.test(registry)) return null;
  }
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = 'docker.io';
  if (registry === 'docker.io' && parts.length === 1) parts.unshift('library');
  if (!parts.length || !parts.every(p => COMPONENT.test(p))) return null;
  return { registry, repository: parts.join('/'), tag, ...(digest ? { digest } : {}) };
}

/** Rejects past `ms` with `message`; the call it races keeps no caller waiting longer. */
function within<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The digest a registry serves for an image's tag now, through its anonymous token service (Docker Hub, GHCR, public
 * ECR, Quay), or undefined when it can't say: then nothing is built (a template named by a tag could serve an older push).
 */
async function imageDigest(r: { registry: string; repository: string; tag: string }): Promise<string | undefined> {
  const host = r.registry === 'docker.io' ? 'registry-1.docker.io' : r.registry;
  const url = `https://${host}/v2/${r.repository}/manifests/${r.tag}`;
  const accept = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ');
  const signal = AbortSignal.timeout(10_000);
  try {
    let res = await fetch(url, { method: 'HEAD', headers: { accept }, signal, redirect: 'error' });
    if (res.status === 401) {
      const c = res.headers.get('www-authenticate') ?? '';
      const realm = /realm="([^"]+)"/.exec(c)?.[1];
      if (!realm || !realm.startsWith('https://')) return undefined;
      const t = new URL(realm);
      const service = /service="([^"]+)"/.exec(c)?.[1];
      if (service) t.searchParams.set('service', service);
      t.searchParams.set('scope', `repository:${r.repository}:pull`);
      const tokenRes = await fetch(t, { signal, redirect: 'error' });
      if (!tokenRes.ok) return undefined;
      const tok = (await tokenRes.json()) as { token?: string; access_token?: string };
      const token = tok.token ?? tok.access_token;
      if (!token) return undefined;
      res = await fetch(url, { method: 'HEAD', headers: { accept, authorization: `Bearer ${token}` }, signal, redirect: 'error' });
    }
    const d = res.headers.get('docker-content-digest');
    return res.ok && d && DIGEST.test(d) ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Template builds this process is waiting on, by endpoint, key and template: concurrent creates share one. */
const imageTemplates = new Map<string, Promise<string>>();
/** Templates whose build failed, by the same key: not built again from this process for IMAGE_FAILED_MS. */
const imageFailures = new Map<string, { at: number; message: string }>();
const IMAGE_FAILED_MS = 10 * 60_000;
/** The longest a create waits for its image's template to build, and for any one call about it. */
const IMAGE_BUILD_MS = 30 * 60_000;
const IMAGE_CALL_MS = 60_000;

/**
 * The team template that holds an image, built once: BlinkVM boots templates, so an image is materialized as a
 * template pinned to its digest (`img-` and 24 hex of the pinned reference's SHA-256), and later creates start from
 * it. The digest is the registry's answer now (an image named with `@sha256:` needs none); without one nothing is
 * built. A build is followed by the template's own state, so a build another process started (which may supersede
 * this one) serves every caller once ready; a template whose build failed is reported, never built again at once.
 */
async function templateForImage(config: BlinkVMConfig, image: string): Promise<string> {
  const parsed = parseImage(image);
  if (!parsed) throw new Error(`BlinkVM cannot read the image reference ${JSON.stringify(image)}.`);
  const digest = parsed.digest ?? (await imageDigest(parsed));
  if (!digest) {
    throw new Error(
      `BlinkVM could not read the current digest of ${image} from its registry (only public images are read). ` +
      'Retry, or pass the image pinned to its digest (name@sha256:...).',
    );
  }
  const pinned = `${parsed.registry}/${parsed.repository}@${digest}`;
  const name = `img-${createHash('sha256').update(pinned).digest('hex').slice(0, 24)}`;
  const conn = connection(config);
  const key = `${conn.apiUrl ?? ''}\n${createHash('sha256').update(conn.apiKey ?? '').digest('hex')}\n${name}`;
  const failed = imageFailures.get(key);
  if (failed && Date.now() - failed.at < IMAGE_FAILED_MS) throw new Error(failed.message);
  const had = imageTemplates.get(key);
  if (had) return had;
  const made = (async () => {
    const deadline = Date.now() + IMAGE_BUILD_MS;
    const status = async () =>
      (await within(Template.exists(name, conn), IMAGE_CALL_MS, `BlinkVM did not answer about template ${name}.`))
        ? await within(Template.getInfo(name, conn), IMAGE_CALL_MS, `BlinkVM did not answer about template ${name}.`)
        : null;
    let info = await status();
    if (!info) {
      // About 20 GiB free on its disk, as the default template gives.
      await within(
        Template.buildInBackground(Template().fromImage(pinned), name, { ...conn, diskFreeMiB: 20_480 }),
        IMAGE_CALL_MS,
        `BlinkVM did not start the build of ${image}.`,
      );
      info = await status();
    }
    for (;;) {
      if (info?.status === 'ready') return name;
      if (info?.status === 'failed') {
        const message = `BlinkVM could not build ${image} into a template: ${info.error ?? 'the build failed'}.`;
        imageFailures.set(key, { at: Date.now(), message });
        throw new Error(message);
      }
      if (Date.now() > deadline) throw new Error(`BlinkVM template ${name} for ${image} is still building.`);
      await new Promise(res => setTimeout(res, 2_000));
      info = await status();
    }
  })();
  imageTemplates.set(key, made);
  void made.then(() => imageTemplates.delete(key), () => imageTemplates.delete(key));
  return made;
}

function createOptions(config: BlinkVMConfig, options: BlinkVMCreateOptions = {}): SandboxOpts {
  if (options.image) {
    throw new Error('BlinkVM boots from templates: create resolves an image to its template first.');
  }
  if (options.volumes?.length) {
    throw new Error('BlinkVM volume mounts are not supported through ComputeSDK yet. Create the sandbox without volumes.');
  }
  if (options.templateId && options.snapshotId) {
    throw new Error('Choose either templateId or snapshotId.');
  }
  const template = options.templateId ?? config.template;
  return {
    ...connection(config),
    ...(options.snapshotId ? { snapshot: options.snapshotId } : template ? { template } : {}),
    timeoutMs: options.timeout ?? config.timeout ?? BLINKVM_DEFAULT_TIMEOUT_MS,
    ...(options.envs ? { envs: options.envs } : {}),
    ...(options.metadata ? { metadata: stringMetadata(options.metadata) } : {}),
    ...(options.size !== undefined ? { size: options.size } : {}),
    ...(options.cpuCount !== undefined ? { cpuCount: options.cpuCount } : {}),
    ...(options.memoryMB !== undefined ? { memoryMB: options.memoryMB } : {}),
    ...(options.allowInternetAccess !== undefined ? { allowInternetAccess: options.allowInternetAccess } : {}),
    ...(options.network ? { network: options.network } : {}),
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/** The configured `user` of each sandbox handle this provider returned. */
const users = new WeakMap<Sandbox, string>();

function track(sandbox: Sandbox, config: BlinkVMConfig): Sandbox {
  if (config.user) users.set(sandbox, config.user);
  return sandbox;
}

const asUser = (sandbox: Sandbox) => {
  const user = users.get(sandbox);
  return user ? { user } : {};
};

async function run(sandbox: Sandbox, given: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startTime = Date.now();
  // Commands start in `/`, which the default user can't write; without a cwd, start in $HOME.
  const command = options.cwd ? given : `cd ~ 2>/dev/null; ${given}`;
  const base = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { envs: options.env } : {}),
    ...asUser(sandbox),
    // 0 = no deadline; the SDK's own default would stop a command after 60 s.
    timeoutMs: options.timeout ?? 0,
  };
  if (options.background) {
    const handle = await sandbox.commands.run(command, { ...base, background: true });
    await handle.disconnect();
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startTime };
  }
  try {
    const result = await sandbox.commands.run(command, {
      ...base,
      ...(options.onStdout ? { onStdout: options.onStdout } : {}),
      ...(options.onStderr ? { onStderr: options.onStderr } : {}),
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, durationMs: Date.now() - startTime };
  } catch (error) {
    if (error instanceof CommandExitError) {
      return { stdout: error.stdout, stderr: error.stderr, exitCode: error.exitCode, durationMs: Date.now() - startTime };
    }
    // Only the command's own deadline; a request timeout (408/504) is a transport failure and propagates.
    if (error instanceof TimeoutError && (error as { code?: string }).code === 'command_timeout') {
      return {
        stdout: '',
        stderr: error.message,
        exitCode: TIMEOUT_EXIT_CODE,
        durationMs: Date.now() - startTime,
      };
    }
    throw error;
  }
}

function toFileEntry(entry: EntryInfo): FileEntry {
  return {
    name: entry.name,
    type: entry.type === 'dir' ? 'directory' : 'file',
    size: entry.size,
    ...(entry.modifiedTime ? { modified: entry.modifiedTime } : {}),
  };
}

function toSnapshot(info: SnapshotInfo): BlinkVMSnapshot {
  return {
    id: info.snapshotId,
    provider: PROVIDER,
    createdAt: info.createdAt ?? new Date(),
    metadata: {
      names: info.names,
      ...(info.sandboxId ? { sandboxId: info.sandboxId } : {}),
      ...(info.bytes !== undefined ? { bytes: info.bytes } : {}),
    },
  };
}

async function drain<T>(paginator: { hasNext: boolean; nextItems: () => Promise<T[]> }): Promise<T[]> {
  const items: T[] = [];
  while (paginator.hasNext) items.push(...await paginator.nextItems());
  return items;
}

export const blinkvm = defineProvider<Sandbox, BlinkVMConfig, never, BlinkVMSnapshot>({
  name: PROVIDER,
  sizes: blinkvmSizes,
  methods: {
    instances: {
      lifetime: blinkvmLifetime,
      commandLimit: blinkvmCommandLimit,
      pauseCapabilities: blinkvmPauseCapabilities,

      create: async (config: BlinkVMConfig, options?: BlinkVMCreateOptions) => {
        let opts = options;
        if (options?.image) {
          if (options.templateId || options.snapshotId) {
            throw new Error('Choose one of image, templateId or snapshotId.');
          }
          const { image, ...rest } = options;
          // Every other option is checked before any build (a refused volume costs no template).
          createOptions(config, { ...rest, templateId: 'img-check' });
          // An image is materialized as a template once (templateForImage), then created from like any template.
          opts = { ...rest, templateId: await templateForImage(config, image) };
        }
        const sandbox = track(await Sandbox.create(createOptions(config, opts)), config);
        return { instance: sandbox, instanceId: sandbox.sandboxId };
      },

      getById: async (config: BlinkVMConfig, sandboxId: string) => {
        try {
          // Attaching resumes a paused sandbox, so the handle can run commands.
          const sandbox = track(await Sandbox.connect(sandboxId, connection(config)), config);
          return { instance: sandbox, instanceId: sandbox.sandboxId };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw error;
        }
      },

      list: async (config: BlinkVMConfig) => {
        const conn = connection(config);
        const infos = await drain(Sandbox.list(conn));
        const sandboxes: Sandbox[] = [];
        let firstError: unknown;
        // One lookup per sandbox, LIST_CONCURRENCY at a time. A handle without resuming: listing
        // must not wake paused sandboxes. Gone or failing entries are skipped, not fatal.
        for (let i = 0; i < infos.length; i += LIST_CONCURRENCY) {
          const batch = await Promise.allSettled(
            infos.slice(i, i + LIST_CONCURRENCY).map(info => Sandbox.connectQuiet(info.sandboxId, conn))
          );
          for (const result of batch) {
            if (result.status === 'fulfilled') sandboxes.push(track(result.value, config));
            else if (!isNotFound(result.reason)) firstError ??= result.reason;
          }
        }
        // Every lookup failing is an outage, not an empty account.
        if (sandboxes.length === 0 && firstError !== undefined) throw firstError;
        return sandboxes.map(sandbox => ({ instance: sandbox, instanceId: sandbox.sandboxId }));
      },

      destroy: async (config: BlinkVMConfig, sandboxId: string) => {
        // false (not an error) when the sandbox is already gone.
        await Sandbox.kill(sandboxId, connection(config));
      },

      runCommand: (sandbox, command, options) => run(sandbox, command, options),
      // The API streams a command's output while it runs.
      streamCommand: (sandbox, command, options) => run(sandbox, command, options),

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        const info = await sandbox.getInfo();
        return {
          id: info.sandboxId,
          provider: PROVIDER,
          status: info.state === 'running' ? 'running' : 'stopped',
          createdAt: info.startedAt,
          timeout: Math.max(0, info.endAt.getTime() - info.startedAt.getTime()),
          metadata: {
            ...info.metadata,
            templateId: info.templateId,
            state: info.state,
            cpuCount: info.cpuCount,
            memoryMB: info.memoryMB,
            endAt: info.endAt.toISOString(),
          },
        };
      },

      getUrl: async (sandbox: Sandbox, { port, protocol = 'https', public: isPublic }) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 to 65535.');
        if (!['http', 'https', 'ws', 'wss'].includes(protocol)) throw new Error('BlinkVM serves HTTP and WebSocket previews only.');
        if (isPublic) throw new Error('BlinkVM preview URLs are private: each one carries a token.');
        const url = await sandbox.ports.previewUrl(port);
        return protocol.startsWith('ws') ? url.replace(/^https:/, 'wss:') : url;
      },

      pause: async (sandbox: Sandbox) => {
        await sandbox.pause();
      },
      resume: async (sandbox: Sandbox) => {
        await sandbox.resume();
      },

      // Sets the remaining lifetime counted from now (POST /v1/sandboxes/{id}/timeout).
      extendLifetime: async (sandbox: Sandbox, ms: number) => {
        await sandbox.setTimeout(ms);
      },

      filesystem: {
        readFile: (sandbox, path) => sandbox.files.read(path, asUser(sandbox)),
        writeFile: async (sandbox, path, content) => {
          await sandbox.files.write(path, content, asUser(sandbox));
        },
        mkdir: async (sandbox, path) => {
          await sandbox.files.makeDir(path, asUser(sandbox));
        },
        readdir: async (sandbox, path) => (await sandbox.files.list(path, asUser(sandbox))).map(toFileEntry),
        exists: (sandbox, path) => sandbox.files.exists(path, asUser(sandbox)),
        remove: (sandbox, path) => sandbox.files.remove(path, asUser(sandbox)),
      },

      getInstance: (sandbox: Sandbox): Sandbox => sandbox,
    },

    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: true,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'immediate',
      },
      create: async (config: BlinkVMConfig, instanceId: string, options?: CreateSnapshotOptions) =>
        toSnapshot(await Sandbox.createSnapshot(instanceId, {
          ...connection(config),
          ...(options?.name ? { name: options.name } : {}),
        })),
      list: async (config: BlinkVMConfig, options?: ListSnapshotsOptions) => {
        const source = options?.instanceId ?? options?.sandboxId;
        const snapshots = await drain(Sandbox.listSnapshots({
          ...connection(config),
          ...(source ? { sandboxId: source } : {}),
        }));
        return snapshots.slice(0, options?.limit).map(toSnapshot);
      },
      delete: async (config: BlinkVMConfig, snapshotId: string) => {
        await Sandbox.deleteSnapshot(snapshotId, connection(config));
      },
    },
  },
});
