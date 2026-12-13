/**
 * CreateOS Sandbox Provider for ComputeSDK
 *
 * VM sandboxes backed by the NodeOps createos-sandbox control plane.
 * Thin adapter over the official `@nodeops-createos/sandbox` npm package — the same
 * SDK used across the CreateOS tooling.
 *
 * Design notes:
 *  - `TInstance` is the native `@nodeops-createos/sandbox` `Sandbox` handle, so
 *    `getInstance()` hands callers the full stateful API (pause / resume / fork /
 *    disks / networks / bandwidth) that ComputeSDK's core surface does not model.
 *    The resolving config is associated with each handle via a `WeakMap`
 *    side-channel (`sandboxConfig`), so `getInfo` can honour `config` (e.g.
 *    `timeout`) and its error policy without wrapping or mutating the handle.
 *  - createos-sandbox sizes VMs from a fixed *shape* catalog rather than free-form
 *    cpu/mem, so create() maps ComputeSDK's `cpus`/`memoryMb` onto the nearest
 *    shape and honours an explicit provider-specific `shape` override.
 *  - The control plane drops per-exec env server-side (env is sandbox-level,
 *    set at create time), so per-command `env`/`cwd` are synthesised by
 *    wrapping the command in an inline `sh -c` script.
 *  - Full snapshots preserve memory and rootfs. Each snapshot can restore multiple
 *    independent sandboxes, including after the source has been destroyed.
 *
 * Error policy: provider operations fail loudly when the provider boundary is
 * broken. Only a genuine 404 (`CreateosSandboxNotFoundError`) is mapped to the
 * idempotent "absent" outcome (`getById` → null, `destroy`/`delete` → no-op).
 * Auth, network, validation, and server errors propagate.
 */

import { randomUUID } from "node:crypto";

import { CreateosSandboxClient, CreateosSandboxNotFoundError, pollUntil, Sandbox } from "@nodeops-createos/sandbox";
import type {
  CreateSandboxRequest,
  ForkSandboxRequest,
  SandboxStatus,
  Shape,
} from "@nodeops-createos/sandbox";
import { defineProvider, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, InstanceSizeError } from "@computesdk/provider";
import type {
  CommandResult,
  CreateInstanceOptions,
  InstanceSizeClass,
  CreateSnapshotOptions,
  FileEntry,
  ListSnapshotsOptions,
  RunCommandOptions,
  InstanceInfo,
} from "@computesdk/provider";

const PROVIDER_NAME = "createos-sandbox";

/** Per-sandbox config side-channel: associates the resolving config with each
 *  native handle without mutating it or wrapping `TInstance` — so `getInstance()`
 *  still returns the bare native handle (the escape hatch other providers honour),
 *  while `getInfo` can still reach `config` (e.g. `timeout`). Keyed weakly, so an
 *  entry is collected with its sandbox. */
const sandboxConfig = new WeakMap<Sandbox, CreateosConfig>();

/** Reuse clients for the same apiKey+baseUrl pair. */
const clientCache = new Map<string, CreateosSandboxClient>();

/** Quote a value into one complete, self-contained shell token. Unlike the
 *  framework's `escapeShellArg` (which only neutralises metacharacters *inside*
 *  surrounding double quotes), this wraps in single quotes so the token is safe
 *  to splice unquoted — spaces, `;`, `&`, `|`, globs and the rest cannot split
 *  the command or inject syntax. Embedded single quotes are closed/escaped/reopened. */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The framework-supplied command runner handed to filesystem callbacks. */
type CommandRunner = (
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions,
) => Promise<CommandResult>;

const FALLBACK_WORKDIR = "/";

/** Cached `pwd` probes: the `files.*` API demands absolute paths, so relative
 *  filesystem paths resolve against the cwd a `runCommand` exec would use —
 *  `writeFile('a.txt')` and `cat a.txt` then agree. */
const workdirs = new WeakMap<Sandbox, Promise<string>>();

function workdirOf(sandbox: Sandbox, runCommand: CommandRunner): Promise<string> {
  let probe = workdirs.get(sandbox);
  if (!probe) {
    probe = runCommand(sandbox, "pwd").then((r) => {
      const dir = r.stdout.trim();
      if (r.exitCode === 0 && dir.startsWith("/")) return dir;
      // runCommand reports exec failures as results, not rejections, so a
      // transient failure must not pin the workdir to the fallback forever —
      // evict and let the next filesystem op probe again.
      workdirs.delete(sandbox);
      return FALLBACK_WORKDIR;
    });
    workdirs.set(sandbox, probe);
    probe.catch(() => workdirs.delete(sandbox));
  }
  return probe;
}

/** Join `path` onto `workdir`. Absolute paths pass through; relative paths
 *  anchor at the sandbox workdir. Empty and `.` segments are dropped; `..`
 *  segments are preserved for the sandbox filesystem to resolve physically —
 *  collapsing them lexically would mis-resolve when a preceding component is
 *  a symlink. */
export function resolveSandboxPath(path: string, workdir: string): string {
  const combined = path.startsWith("/") ? path : `${workdir}/${path}`;
  const segments: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/** Resolve `path` without forcing a workdir probe for absolute paths. */
async function resolveFsPath(
  sandbox: Sandbox,
  path: string,
  runCommand: CommandRunner,
): Promise<string> {
  return resolveSandboxPath(
    path,
    path.startsWith("/") ? "/" : await workdirOf(sandbox, runCommand),
  );
}

/** Memory floor (MiB) for the default shape when a create() pins no size. The
 *  control plane names no default shape and `CreateSandboxRequest` requires
 *  one, so the default is a client policy — the smallest *live* catalog shape
 *  with at least this much RAM. Override per-create with `shape`/`config.shape`. */
const DEFAULT_SHAPE_MIN_MIB = 1024;

/** POSIX environment variable name. Keys are spliced into a shell `export`, so
 *  anything outside this grammar is rejected rather than emitted (injection). */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface CreateosConfig {
  /** createos-sandbox API key. Falls back to the CREATEOS_SANDBOX_API_KEY env var. */
  apiKey?: string;
  /** Control-plane base URL. Falls back to the CREATEOS_SANDBOX_BASE_URL env
   *  var, then the production control plane. */
  baseUrl?: string;
  /** Default shape when create options pin neither `shape` nor cpus/memoryMb. */
  shape?: string;
  /** Default rootfs catalog name or template id. Empty = host default. */
  rootfs?: string;
  /** Reported `getInfo().timeout` in ms. Informational only. */
  timeout?: number;
}

/** ComputeSDK create options plus the createos-specific fields this provider
 *  reads off the (otherwise open) options bag. Declaring them turns the cast-
 *  heavy decode into a typed contract and makes unsupported fields obvious. */
export interface CreateosCreateOptions extends CreateInstanceOptions {
  /** Explicit shape id. Overrides cpus/memoryMb selection and skips the catalog fetch. */
  shape?: string;
  /** Rootfs catalog name or template id (alias of `runtime`). */
  image?: string;
  /** Rootfs catalog name or template id (alias of `image`). */
  runtime?: string;
  /** Requested RAM; mapped onto the smallest fitting shape. */
  memoryMb?: number;
  /** Requested vCPUs; mapped onto the smallest fitting shape. */
  cpus?: number;
  /** Overlay disk size (MiB). 0 / omitted = the shape's default disk. */
  ephemeralDiskMb?: number;
  /** Enable public ingress at create. Defaults to false; `getUrl` enables it on demand. */
  ingressEnabled?: boolean;
  /** SSH public keys to inject at boot. */
  sshPubkeys?: string[];
  /** Egress allow-list. */
  egress?: string[];
  /** Env vars set at sandbox creation. */
  envs?: Record<string, string>;
  /** Explicit sandbox name (control mints one if omitted). */
  name?: string;
  /** Reusable snapshot id (or a legacy paused-fork id) to restore. */
  snapshotId?: string;
}

/** Production control-plane base URL, used when neither `config.baseUrl` nor
 *  the CREATEOS_SANDBOX_BASE_URL env var is set. */
const DEFAULT_BASE_URL = "https://api.sb.createos.sh";

function env(key: string): string | undefined {
  return typeof process !== "undefined" ? process.env?.[key] : undefined;
}

function resolveClient(config: CreateosConfig): CreateosSandboxClient {
  const apiKey = config.apiKey ?? env("CREATEOS_SANDBOX_API_KEY");
  if (!apiKey) {
    throw new Error(
      "Missing CreateOS API key. Provide 'apiKey' in config or set the " +
        "CREATEOS_SANDBOX_API_KEY environment variable.",
    );
  }
  // Precedence: explicit config > env var > production default. A blank value
  // is treated as unset so the next source applies.
  const baseUrl =
    config.baseUrl?.trim() || env("CREATEOS_SANDBOX_BASE_URL")?.trim() || DEFAULT_BASE_URL;
  const cacheKey = `${apiKey}\0${baseUrl}`;
  let client = clientCache.get(cacheKey);
  if (!client) {
    client = new CreateosSandboxClient({ apiKey, baseUrl });
    clientCache.set(cacheKey, client);
  }
  return client;
}

/** True only for a genuine "resource does not exist" (404). Everything else —
 *  auth, network, validation, server, rate-limit — is a broken boundary. */
function isNotFound(e: unknown): boolean {
  return e instanceof CreateosSandboxNotFoundError;
}

/** Sort a catalog by ascending RAM then vCPU. Selection relies on this order;
 *  the control plane gives no ordering guarantee for `listShapes()`. */
function sortShapes(shapes: Shape[]): Shape[] {
  return shapes.toSorted((a, b) => a.mem_mib - b.mem_mib || a.vcpu - b.vcpu);
}

/** Pick the smallest live catalog shape that satisfies the requested cpu/mem.
 *  Returns undefined when neither is given (caller applies the default). */
export function pickShape(shapes: Shape[], memoryMb?: number, cpus?: number): string | undefined {
  if (memoryMb == null && cpus == null) return undefined;
  const sorted = sortShapes(shapes);
  const fit = sorted.find(
    (s) => (memoryMb == null || s.mem_mib >= memoryMb) && (cpus == null || s.vcpu >= cpus),
  );
  return (fit ?? sorted[sorted.length - 1])?.id;
}

/** Default shape when create() pins neither `shape` nor cpus/memoryMb: the
 *  smallest live shape meeting the RAM floor, else the smallest available. */
export function defaultShape(shapes: Shape[]): string | undefined {
  const sorted = sortShapes(shapes);
  const fit = sorted.find((s) => s.mem_mib >= DEFAULT_SHAPE_MIN_MIB);
  return (fit ?? sorted[0])?.id;
}

/** Cache shapes per client with a 5-minute TTL. */
const shapesCache = new WeakMap<CreateosSandboxClient, { shapes: Shape[]; expires: number }>();
const SHAPES_CACHE_TTL_MS = 5 * 60 * 1_000;
const FALLBACK_SHAPE = "s-1vcpu-1gb";

/** Resolve the shape for a create() call. Fetches the live catalog only when
 *  no explicit `shape` is pinned, so the explicit path never depends on
 *  `/v1/shapes` being reachable. */
async function resolveShape(
  client: CreateosSandboxClient,
  opts: CreateosCreateOptions,
  config: CreateosConfig,
): Promise<string> {
  const explicit = opts.shape ?? config.shape;
  if (explicit) return explicit;
  if (opts.memoryMb == null && opts.cpus == null) return FALLBACK_SHAPE;
  const now = Date.now();
  let entry = shapesCache.get(client);
  if (!entry || entry.expires < now) {
    entry = { shapes: await client.listShapes(), expires: now + SHAPES_CACHE_TTL_MS };
    shapesCache.set(client, entry);
  }
  const picked = pickShape(entry.shapes, opts.memoryMb, opts.cpus) ?? defaultShape(entry.shapes) ?? FALLBACK_SHAPE;
  return picked;
}

/** Public URL for a port. Sandboxes are created with ingress off, so asking
 *  for a URL turns it on (PATCH) first; a handle that has ingress on but no
 *  URL template (e.g. a stale view) is refreshed before building the URL. */
export async function ingressUrl(
  sandbox: Pick<Sandbox, "data" | "setIngress" | "refresh" | "previewUrl">,
  options: { port: number; protocol?: string },
): Promise<string> {
  const scheme = options.protocol === "http" ? "http" : "https";
  if (!sandbox.data.ingress_enabled) await sandbox.setIngress(true);
  else if (!sandbox.data.ingress_url_template) await sandbox.refresh();
  return sandbox.previewUrl(options.port, { scheme });
}

/** Map an createos-sandbox lifecycle state onto ComputeSDK's running|stopped|error. */
export function mapStatus(status: SandboxStatus): InstanceInfo["status"] {
  if (status === "running") return "running";
  if (status === "error" || status === "failed") return "error";
  return "stopped";
}

/** A non-empty env record from `envs` (preferred) or the legacy `env` alias. */
function envsOf(opts: CreateosCreateOptions): Record<string, string> | undefined {
  const envs = opts.envs ?? (opts as { env?: Record<string, string> }).env;
  return envs && Object.keys(envs).length > 0 ? envs : undefined;
}

/** A string[] when the value is an array, else undefined. */
function strArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? (v as string[]) : undefined;
}

async function cleanupUnreadySnapshot(id: string, failure: unknown, remove: () => Promise<unknown>): Promise<never> {
  try {
    await remove();
  } catch (cleanupError) {
    if (!isNotFound(cleanupError)) {
      throw new AggregateError(
        [failure, cleanupError],
        `Snapshot ${id} did not become ready and cleanup failed. Retry deletion of ${id} when its state permits.`,
      );
    }
  }
  throw new Error(`Snapshot ${id} did not become ready`, { cause: failure });
}

/** Pure map: ComputeSDK create options → createos-sandbox fork request body. */
export function toForkRequest(opts: CreateosCreateOptions): ForkSandboxRequest {
  const req: ForkSandboxRequest = {
    ingress_enabled: opts.ingressEnabled !== undefined ? Boolean(opts.ingressEnabled) : false,
  };
  const ssh = strArray(opts.sshPubkeys);
  if (ssh) req.ssh_pubkeys = ssh;
  const egress = strArray(opts.egress);
  if (egress) req.egress = egress;
  const envs = envsOf(opts);
  if (envs) req.envs = envs;
  return req;
}

/** Pure map: ComputeSDK create options (+ resolved shape/rootfs) → create request. */
export function toCreateRequest(
  opts: CreateosCreateOptions,
  shape: string,
  rootfs?: string,
): CreateSandboxRequest {
  const req: CreateSandboxRequest = {
    shape,
    ingress_enabled: opts.ingressEnabled !== undefined ? Boolean(opts.ingressEnabled) : false,
  };
  if (rootfs) req.rootfs = rootfs;
  if (opts.name) req.name = String(opts.name);
  // Pass the requested overlay-disk size straight through; the control plane
  // validates it (0 / omitted = shape default). No client-side menu.
  if (typeof opts.ephemeralDiskMb === "number" && opts.ephemeralDiskMb > 0) {
    req.disk_mib = opts.ephemeralDiskMb;
  }
  const envs = envsOf(opts);
  if (envs) req.envs = envs;
  const ssh = strArray(opts.sshPubkeys);
  if (ssh) req.ssh_pubkeys = ssh;
  const egress = strArray(opts.egress);
  if (egress) req.egress = egress;

  // Unified mounts → createos disk attachments {disk_id, mount_path, sub_path}.
  if (isUnifiedVolumeMounts(opts.volumes)) {
    req.disks = opts.volumes.map((m) => {
      const ref = resolveVolumeRef(m.volume);
      const subPath = (m as { subPath?: string }).subPath;
      return { disk_id: ref.id ?? ref.name!, mount_path: m.mountPath, ...(subPath ? { sub_path: subPath } : {}) };
    });
  }
  return req;
}

/**
 * Disks mount asynchronously — an in-VM agent transitions each attachment
 * pending → mounted|error. Returning before "mounted" hands callers a dir
 * that isn't the disk yet, so every attach path polls `listDisks()` until
 * the attachment settles (bounded, ~90s). `mount_error` surfaces on failure.
 */
async function waitForDiskMounted(sandbox: Sandbox, mountPath: string, deadlineMs = 90_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const disks = await sandbox.listDisks();
    const att = disks.find((d) => d.mount_path === mountPath);
    if (att?.mount_status === "mounted") return;
    if (att?.mount_status === "error") {
      throw new Error(`createos disk mount failed at ${mountPath}: ${att.mount_error ?? "unknown"}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `createos disk mount at ${mountPath} still ${att?.mount_status ?? "absent"} after ${deadlineMs}ms`,
      );
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Wrap a command so per-call cwd/env/background work despite the server dropping
 *  exec env. Env *keys* are validated before being spliced into `export` —
 *  values are shell-quoted, but a malformed key would otherwise be raw shell. */
export function buildScript(command: string, options?: RunCommandOptions): string {
  let script = command;
  if (options?.cwd) script = `cd ${shellQuote(options.cwd)} && ${script}`;
  if (options?.env && Object.keys(options.env).length > 0) {
    const exports = Object.entries(options.env)
      .map(([k, v]) => {
        if (!ENV_KEY_RE.test(k)) {
          throw new Error(
            `Invalid environment variable name ${JSON.stringify(k)}: ` +
              `must match ${ENV_KEY_RE.source}.`,
          );
        }
        return `export ${k}=${shellQuote(String(v))}`;
      })
      .join("; ");
    script = `${exports}; ${script}`;
  }
  if (options?.background) {
    script = `nohup sh -c ${shellQuote(script)} > /dev/null 2>&1 &`;
  }
  return script;
}

/** Parse `ls -lA --time-style=+%s` output into ComputeSDK FileEntry rows. */
export function parseLsOutput(stdout: string): FileEntry[] {
  const entries: FileEntry[] = [];
  for (const line of stdout.split("\n")) {
    if (!line || line.startsWith("total ")) continue;
    const m = line.match(/^(\S+)\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const name = m[4]!.replace(/ -> .*$/, ""); // strip symlink target
    entries.push({
      name,
      type: m[1]!.startsWith("d") ? "directory" : "file",
      size: Number(m[2]),
      modified: new Date(Number(m[3]) * 1000),
    });
  }
  return entries;
}

/** Overlay disk (MiB) every listed shape gets when `disk_mib` is omitted. */
const SHAPE_DEFAULT_DISK_MIB = 10240;

/**
 * Standard size → the smallest listed CreateOS shape that meets the profile
 * (createos.sh/docs/Sandbox/Limits). `diskMiB` is the overlay disk the
 * benchmarks platform sizes each class with; undefined keeps the shape's
 * 10 GiB default. No listed shape reaches 16 vCPU / 32 GiB, so 2xl/3xl are
 * absent; the 25%/50%-quota shapes fall below xs's full vCPU.
 */
export const CREATEOS_SIZE_SHAPES: Readonly<Partial<Record<InstanceSizeClass, {
  readonly id: string;
  readonly vcpus: number;
  readonly memoryMiB: number;
  readonly diskMiB?: number;
}>>> = Object.freeze({
  xs: { id: "s-1vcpu-1gb", vcpus: 1, memoryMiB: 1024 },
  sm: { id: "s-1vcpu-2gb", vcpus: 1, memoryMiB: 2048, diskMiB: 10240 },
  md: { id: "s-2vcpu-4gb", vcpus: 2, memoryMiB: 4096, diskMiB: 20480 },
  lg: { id: "s-4vcpu-8gb", vcpus: 4, memoryMiB: 8192, diskMiB: 40960 },
  xl: { id: "s-8vcpu-16gb", vcpus: 8, memoryMiB: 16384, diskMiB: 61440 },
});

export const createosSandbox = defineProvider<Sandbox, CreateosConfig>({
  name: PROVIDER_NAME,
  sizes: (_config, profile, options) => {
    const opts = (options ?? {}) as CreateosCreateOptions;
    if (opts.shape !== undefined) {
      throw new InstanceSizeError("conflict", "cannot combine sizeClass with the CreateOS shape option");
    }
    if (opts.snapshotId !== undefined) {
      return {
        status: "unsupported",
        reason: "A CreateOS snapshot restore keeps the original shape; drop snapshotId to boot a standard size.",
      };
    }
    const shape = CREATEOS_SIZE_SHAPES[profile.sizeClass];
    if (!shape) {
      return {
        status: "unsupported",
        reason: `CreateOS lists no shape with ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB; its largest is s-8vcpu-16gb (8 vCPU / 16 GiB).`,
      };
    }
    // An explicit caller disk wins; 0 or a non-positive value means the shape default.
    const callerDisk = opts.ephemeralDiskMb;
    const diskMiB = callerDisk !== undefined
      ? (typeof callerDisk === "number" && callerDisk > 0 ? callerDisk : SHAPE_DEFAULT_DISK_MIB)
      : shape.diskMiB ?? SHAPE_DEFAULT_DISK_MIB;
    return {
      status: "supported",
      nativeOptions: {
        shape: shape.id,
        ...(callerDisk === undefined && shape.diskMiB !== undefined ? { ephemeralDiskMb: shape.diskMiB } : {}),
      },
      resolved: { vcpus: shape.vcpus, memoryMiB: shape.memoryMiB, diskMiB },
    };
  },
  methods: {
    instances: {
      create: async (config: CreateosConfig, options?: CreateInstanceOptions) => {
        const client = resolveClient(config);
        const opts = (options ?? {}) as CreateosCreateOptions;

        if (opts.snapshotId) {
          const overrides = toForkRequest(opts);
          // Older releases returned sandbox ids for their paused-fork snapshots.
          const restored = opts.snapshotId.startsWith("sb-")
            ? await (await client.getSandbox(opts.snapshotId)).fork(overrides)
            : await client.createSandbox({ ...overrides, snapshot_id: opts.snapshotId });
          try {
            await restored.waitUntilRunning();
            if (isUnifiedVolumeMounts(opts.volumes)) {
              for (const m of opts.volumes) {
                const ref = resolveVolumeRef(m.volume);
                const subPath = (m as { subPath?: string }).subPath;
                await restored.attachDisk({ diskId: ref.id ?? ref.name!, mountPath: m.mountPath, ...(subPath ? { subPath } : {}) });
                await waitForDiskMounted(restored, m.mountPath);
              }
            }
          } catch (err) {
            await restored.destroy().catch(() => {});
            throw err;
          }
          sandboxConfig.set(restored, config);
          return { instance: restored, instanceId: restored.id };
        }

        const shape = await resolveShape(client, opts, config);
        const rootfs = opts.image ?? opts.runtime ?? config.rootfs ?? "devbox:1";
        const sandbox = await client.createSandbox(toCreateRequest(opts, shape, rootfs));
        sandboxConfig.set(sandbox, config);
        // Disks attach at create but mount asynchronously in the guest —
        // wait for every requested mount before handing back the instance.
        // Destroy the sandbox on failure — the caller gets no handle to
        // clean it up with (same contract as the fork path above).
        if (Array.isArray(opts.volumes)) {
          try {
            for (const m of opts.volumes) await waitForDiskMounted(sandbox, m.mountPath);
          } catch (err) {
            await sandbox.destroy().catch(() => {});
            throw err;
          }
        }
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config: CreateosConfig, sandboxId: string) => {
        const client = resolveClient(config);
        try {
          const sandbox = await client.getSandbox(sandboxId);
          sandboxConfig.set(sandbox, config);
          return { instance: sandbox, instanceId: sandbox.id };
        } catch (e) {
          if (isNotFound(e)) return null;
          throw e;
        }
      },

      list: async (config: CreateosConfig) => {
        const client = resolveClient(config);
        // No catch: a failed list is a broken boundary, not an empty account.
        // Omit `limit`: the SDK walks every page by default, while a limit
        // would silently cap the listing.
        const sandboxes = await client.listSandboxes();
        return sandboxes.map((sandbox) => {
          sandboxConfig.set(sandbox, config);
          return { instance: sandbox, instanceId: sandbox.id };
        });
      },

      destroy: async (config: CreateosConfig, sandboxId: string) => {
        const client = resolveClient(config);
        try {
          await client.http.request(
            "DELETE",
            `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
          );
        } catch (e) {
          if (isNotFound(e)) return; // already gone; destroy is idempotent
          throw e;
        }
      },

      runCommand: async (
        sandbox: Sandbox,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        // `sh -c` (not `bash -lc`): POSIX-portable so bare rootfses without
        // bash still run. buildScript only emits POSIX constructs. Transport /
        // auth errors propagate; a command that ran reports its own exit code.
        //
        // The control plane streams stdout as events — a transport hiccup
        // during a quiet stretch drops a contiguous chunk while the exec
        // still reports success. Redirect to guest files so the long-lived
        // exec carries nothing worth losing, then read them back with short
        // execs and verify byte counts (same pattern as microsandbox).
        const base = `/tmp/.createos-exec-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        // The closing paren sits on its own line: a command ending in a
        // comment or heredoc would otherwise swallow `) > ...` into itself.
        const wrapped =
          `( ${buildScript(command, options)}\n) > ${base}.out 2> ${base}.err;` +
          ` C=$?;` +
          ` wc -c < ${base}.out > ${base}.outlen 2>/dev/null;` +
          ` wc -c < ${base}.err > ${base}.errlen 2>/dev/null;` +
          ` printf '%s' "$C" > ${base}.code`;
        const execOpts = options?.timeout ? { timeoutMs: options.timeout } : undefined;
        const { result, exec_ms } = await sandbox.runCommand("sh", ["-c", wrapped], execOpts);

        try {
          const readFile = async (path: string): Promise<string> => {
            const r = await sandbox.runCommand("cat", [path]);
            return r.result.stdout;
          };
          const readVerified = async (path: string, lenPath: string): Promise<string> => {
            const expected = Number.parseInt((await readFile(lenPath)).trim(), 10);
            const first = await readFile(path);
            if (Number.isNaN(expected) || Buffer.byteLength(first) === expected) return first;
            const second = await readFile(path);
            return Buffer.byteLength(second) >= Buffer.byteLength(first) ? second : first;
          };

          const stdout = await readVerified(`${base}.out`, `${base}.outlen`);
          const capturedStderr = await readVerified(`${base}.err`, `${base}.errlen`);
          const codeText = await readFile(`${base}.code`).catch(() => "");

          const fileExit = Number.parseInt(codeText.trim(), 10);
          const stderr = result.error ? `${capturedStderr}${result.error}` : capturedStderr;
          return {
            stdout,
            stderr,
            exitCode: Number.isInteger(fileExit) ? fileExit : result.exit_code,
            durationMs: exec_ms,
          };
        } finally {
          void sandbox.runCommand("rm", [
            "-f",
            `${base}.out`,
            `${base}.err`,
            `${base}.outlen`,
            `${base}.errlen`,
            `${base}.code`,
          ]).catch(() => undefined);
        }
      },

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        // Refresh failures propagate (no swallow): a getInfo that cannot reach
        // the control plane must surface that rather than return stale data.
        await sandbox.refresh();
        const v = sandbox.data;
        return {
          id: v.id,
          provider: PROVIDER_NAME,
          status: mapStatus(v.status),
          createdAt: new Date(v.created_at),
          timeout: sandboxConfig.get(sandbox)?.timeout ?? 0,
          metadata: {
            createosStatus: v.status,
            shape: v.shape,
            rootfs: v.rootfs,
            region: v.region,
            ip: v.ip,
            ingressEnabled: v.ingress_enabled,
          },
        };
      },

      getUrl: async (sandbox: Sandbox, options: { port: number; protocol?: string }) =>
        ingressUrl(sandbox, options),

      // Escape hatch: the bare native @nodeops-createos/sandbox handle
      // (pause/resume/fork/disks/...).
      getInstance: (sandbox: Sandbox): Sandbox => sandbox,

      // Native pause returns while still `pausing`, and resume 409s until the
      // pause settles, so both wait for the terminal state.
      pause: async (sandbox: Sandbox): Promise<void> => {
        await sandbox.refresh();
        if (sandbox.status !== "paused") {
          if (sandbox.status !== "pausing") await sandbox.pause();
          await sandbox.waitUntilPaused();
        }
      },
      resume: async (sandbox: Sandbox): Promise<void> => {
        await sandbox.refresh();
        if (sandbox.status === "pausing") await sandbox.waitUntilPaused();
        if (sandbox.status !== "running") {
          if (sandbox.status !== "resuming") await sandbox.resume();
          await sandbox.waitUntilRunning();
        }
      },
      pauseCapabilities: { memory: true },

      attachVolume: async (sandbox: Sandbox, volume, mountPath) => {
        const ref = resolveVolumeRef(volume);
        const subPath = (volume as { subPath?: string }).subPath;
        await sandbox.attachDisk({ diskId: ref.id ?? ref.name!, mountPath, ...(subPath ? { subPath } : {}) });
        await waitForDiskMounted(sandbox, mountPath);
      },
      detachVolume: async (sandbox: Sandbox, volume, mountPath) => {
        const ref = resolveVolumeRef(volume);
        await sandbox.detachDisk({ diskId: ref.id ?? ref.name!, mountPath: mountPath! });
      },

      filesystem: {
        readFile: async (sandbox: Sandbox, path: string, runCommand: CommandRunner): Promise<string> => {
          const buf = await sandbox.files.download(
            await resolveFsPath(sandbox, path, runCommand),
          );
          return new TextDecoder().decode(buf);
        },
        writeFile: async (sandbox: Sandbox, path: string, content: string, runCommand: CommandRunner): Promise<void> => {
          await sandbox.files.upload(
            await resolveFsPath(sandbox, path, runCommand),
            content,
          );
        },
        mkdir: async (sandbox: Sandbox, path: string, runCommand: CommandRunner): Promise<void> => {
          const resolved = await resolveFsPath(sandbox, path, runCommand);
          const r = await runCommand(sandbox, `mkdir -p ${shellQuote(resolved)}`);
          if (r.exitCode !== 0) throw new Error(`mkdir ${path} failed: ${r.stderr}`);
        },
        readdir: async (sandbox: Sandbox, path: string, runCommand: CommandRunner): Promise<FileEntry[]> => {
          const resolved = await resolveFsPath(sandbox, path, runCommand);
          const r = await runCommand(sandbox, `ls -lA --time-style=+%s ${shellQuote(resolved)}`);
          if (r.exitCode !== 0) throw new Error(`readdir ${path} failed: ${r.stderr}`);
          return parseLsOutput(r.stdout);
        },
        exists: async (sandbox: Sandbox, path: string, runCommand: CommandRunner): Promise<boolean> => {
          const resolved = await resolveFsPath(sandbox, path, runCommand);
          const r = await runCommand(sandbox, `test -e ${shellQuote(resolved)}`);
          return r.exitCode === 0;
        },
        remove: async (sandbox: Sandbox, path: string, runCommand: CommandRunner): Promise<void> => {
          // An empty or dot-only path would resolve to the workdir itself —
          // refuse it rather than `rm -rf` the sandbox's whole cwd.
          if (path.split("/").every((s) => s === "" || s === ".")) {
            throw new Error(`remove: refusing ambiguous path: ${JSON.stringify(path)}`);
          }
          const resolved = await resolveFsPath(sandbox, path, runCommand);
          const r = await runCommand(sandbox, `rm -rf ${shellQuote(resolved)}`);
          if (r.exitCode !== 0) throw new Error(`remove ${path} failed: ${r.stderr}`);
        },
      },
    },

    snapshot: {
      capabilities: { scope: "rootfs", memory: true, destroysSource: false },
      create: async (
        config: CreateosConfig,
        sandboxId: string,
        options?: CreateSnapshotOptions,
      ) => {
        const client = resolveClient(config);
        const source = await client.getSandbox(sandboxId);
        const metadata = { name: options?.name, sourceSandboxId: sandboxId, ...options?.metadata };
        // Native capture requires a running source. Fork a paused source in place
        // so guest code cannot advance between the caller's pause and capture.
        if (source.status === "paused") {
          const copy = await source.fork({ start_paused: true });
          try {
            await copy.waitUntilPaused();
          } catch (error) {
            return cleanupUnreadySnapshot(copy.id, error, () => copy.destroy());
          }
          return { id: copy.id, provider: PROVIDER_NAME, createdAt: new Date(copy.data.created_at), metadata };
        }
        const snapshot = await source.createSnapshot({ type: "full", name: options?.name });
        try {
          if (snapshot.status !== "ready") {
            let current = snapshot;
            await pollUntil({
              poll: async () => {
                if (current.status === "creating") current = await client.snapshots.get(snapshot.id);
                return current;
              },
              done: (view) => view.status === "ready",
              failed: (view) => view.status === "failed" || view.status === "deleting"
                ? `Snapshot ${view.id} entered state ${view.status}` : undefined,
              timeoutMs: 120_000,
            });
          }
        } catch (error) {
          return cleanupUnreadySnapshot(snapshot.id, error, () => client.snapshots.delete(snapshot.id));
        }
        return {
          id: snapshot.id,
          provider: PROVIDER_NAME,
          createdAt: new Date(snapshot.created_at),
          metadata,
        };
      },
      list: async (config: CreateosConfig, options?: ListSnapshotsOptions) => {
        const client = resolveClient(config);
        const [snapshots, sandboxes] = await Promise.all([
          client.snapshots.list(), client.listSandboxes(),
        ]);
        const sourceId = options?.instanceId ?? options?.sandboxId;
        const entries = [
          ...snapshots.filter((s) => s.status === "ready" && (!sourceId || s.sandbox_id === sourceId)).map((s) => ({
            id: s.id, provider: PROVIDER_NAME, createdAt: new Date(s.created_at),
            metadata: { name: s.name, sourceSandboxId: s.sandbox_id },
          })),
          ...sandboxes.filter((s) => s.status === "paused" && s.data.forked_from &&
            (!sourceId || s.data.forked_from === sourceId)).map((s) => ({
            id: s.id, provider: PROVIDER_NAME, createdAt: new Date(s.data.paused_at ?? s.data.created_at),
          })),
        ];
        return entries.slice(0, options?.limit);
      },
      delete: async (config: CreateosConfig, snapshotId: string) => {
        const client = resolveClient(config);
        try {
          if (snapshotId.startsWith("sb-")) {
            const legacy = await client.getSandbox(snapshotId);
            if (legacy.status !== "paused" || !legacy.data.forked_from) {
              throw new Error(`Sandbox ${snapshotId} is not a paused fork snapshot`);
            }
            await legacy.destroy();
          } else {
            await client.snapshots.delete(snapshotId);
          }
        } catch (e) {
          if (isNotFound(e)) return; // already gone
          throw e;
        }
      },
    },

    volume: {
      // Createos disks are registered S3 buckets: "creating" a volume means
      // registering bucket config + credentials server-side. The S3 details
      // don't fit the universal CreateVolumeOptions shape, so they come from
      // options.s3 ({bucket, endpoint, region?, accessKey, secretKey,
      // pathStyle?}) or the CREATEOS_S3_* env vars.
      create: async (config: CreateosConfig, options) => {
        const client = resolveClient(config);
        const s3 = (options as { s3?: Record<string, unknown> }).s3 ?? {};
        const pick = (k: string, ...envs: string[]) =>
          (s3 as Record<string, unknown>)[k] ?? envs.map((e) => env(e)).find((v) => v);
        const bucket = pick("bucket", "CREATEOS_S3_BUCKET");
        const endpoint = pick("endpoint", "CREATEOS_S3_ENDPOINT");
        const accessKey = pick("accessKey", "CREATEOS_S3_ACCESS_KEY", "CREATEOS_S3_ACCESS_KEY_ID");
        const secretKey = pick("secretKey", "CREATEOS_S3_SECRET_KEY", "CREATEOS_S3_SECRET_ACCESS_KEY");
        if (!bucket || !endpoint || !accessKey || !secretKey) {
          throw new Error(
            "Createos volumes are registered S3 buckets: pass options.s3 = " +
            "{bucket, endpoint, accessKey, secretKey} or set CREATEOS_S3_BUCKET/" +
            "ENDPOINT/ACCESS_KEY/SECRET_KEY.",
          );
        }
        const disk = await client.disks.create({
          name: options.name,
          kind: "s3",
          config: {
            bucket: String(bucket),
            endpoint: String(endpoint),
            ...(pick("region", "CREATEOS_S3_REGION") ? { region: String(pick("region", "CREATEOS_S3_REGION")) } : {}),
            ...(pick("pathStyle", "CREATEOS_S3_PATH_STYLE") ? { use_path_style: true } : {}),
          },
          credentials: { access_key: String(accessKey), secret_key: String(secretKey) },
        });
        return { id: disk.id, name: disk.name, native: disk };
      },
      get: async (config: CreateosConfig, volumeIdOrName: string) => {
        const client = resolveClient(config);
        try {
          const disk = await client.disks.get(volumeIdOrName);
          return disk ? { id: disk.id, name: disk.name, native: disk } : null;
        } catch (e) {
          if (isNotFound(e)) return null;
          throw e;
        }
      },
      list: async (config: CreateosConfig) => {
        const client = resolveClient(config);
        const disks: Array<{ id: string; name: string; native: unknown }> = [];
        for await (const d of client.disks.iterate()) disks.push({ id: d.id, name: d.name, native: d });
        return disks;
      },
      delete: async (config: CreateosConfig, volumeIdOrName: string) => {
        const client = resolveClient(config);
        try {
          await withVolumeSettle(() => client.disks.delete(volumeIdOrName));
        } catch (e) {
          if (isNotFound(e)) return;
          throw e;
        }
      },
    }
  },
});

export type { Sandbox as CreateosSandbox } from "@nodeops-createos/sandbox";
