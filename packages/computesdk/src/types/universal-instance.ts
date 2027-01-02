/**
 * Universal Instance Interface
 *
 * The canonical interface for all ComputeSDK compute instances — sandboxes,
 * VMs, and baremetal alike. Providers using @computesdk/provider implement
 * this shape (re-exported as InstanceInterface).
 */

import type { GatewayTiming } from '../router/timing';

/**
 * Code execution result
 */
export interface CodeResult {
  output: string;
  exitCode: number;
  language: string;
}

/**
 * Command execution result
 */
export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  /**
   * True when the command was killed because it ran past its `timeout`.
   * `exitCode` is then 124, as with coreutils `timeout`, so check this flag
   * to tell a timeout from a command that exited 124 itself. Absent when the
   * command finished on its own or the provider can't tell.
   */
  timedOut?: boolean;
  /**
   * True when `stdout` or `stderr` holds only the end of what the command
   * wrote: the transport returned the last part of a stream too large to
   * carry whole. `stdoutBytes`/`stderrBytes` give the full sizes.
   */
  truncated?: boolean;
  /** Bytes the command wrote to stdout, when the provider reports it (more than `stdout` holds when `truncated`). */
  stdoutBytes?: number;
  /** Bytes the command wrote to stderr, when the provider reports it (more than `stderr` holds when `truncated`). */
  stderrBytes?: number;
  /**
   * Whose time the request spent, on a command run through the ComputeSDK
   * gateway: the gateway's own, the provider's, and a command's run through
   * ComputeSDK's in-sandbox Runtime. Absent from other providers, from a
   * command over 790 s (it runs as a tracked process), and from servers that
   * predate it.
   */
  timing?: GatewayTiming;
}

/**
 * Instance information
 */
export interface InstanceInfo {
  /** Unique identifier for the instance */
  id: string;
  /** Provider hosting the instance */
  provider: string;
  /** Current status of the instance */
  status: 'running' | 'stopped' | 'error';
  /** When the instance was created */
  createdAt: Date;
  /**
   * The instance's configured lifetime in ms (the create's `timeout`, or the
   * provider default). 0 when the provider sets none (unbounded) or can't tell.
   */
  timeout: number;
  /** Additional provider-specific metadata */
  metadata?: Record<string, any>;
}

/**
 * File entry from directory listing
 */
export interface FileEntry {
  name: string;
  type: 'file' | 'directory';
  size?: number;
  modified?: Date;
}

/**
 * Options for running a command
 */
export interface RunCommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  background?: boolean;
  /**
   * Callback for streamed stdout chunks when supported by the provider.
   */
  onStdout?: (data: string) => void;
  /**
   * Callback for streamed stderr chunks when supported by the provider.
   */
  onStderr?: (data: string) => void;
}

/**
 * Options for starting an interactive long-running process.
 */
export interface StartProcessOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Open a writable stdin pipe. Default false. */
  stdin?: boolean;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (result: { exitCode: number | null; signal: string | null }) => void;
  /** Interval for the status-polling fallback of the opt-in daemond runtime. Default 500. */
  pollIntervalMs?: number;
}

/**
 * Which runtime serves `startProcess` and streaming `runCommand` on an instance:
 * - `native`: the provider's own process/streaming API
 * - `shell`: the default POSIX-shell process records, built on plain `runCommand`
 * - `daemond`: the in-box daemon, only when the provider was configured with `processRuntime: 'daemond'`
 */
export type ProcessTier = 'native' | 'shell' | 'daemond';

/**
 * Snapshot of a running or exited process started via `startProcess`.
 */
export interface ProcessStatus {
  status: 'running' | 'exited';
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}

/**
 * Handle to an interactive process started via `startProcess`.
 */
export interface ProcessHandle {
  readonly pid: number | null;
  readonly jobId: string;
  /** The runtime serving this process, when the framework knows it. */
  readonly runtime?: ProcessTier;
  /** Write to stdin. Rejects if the process was not started with `stdin: true` or has exited. */
  write(data: string | Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  /** Current snapshot: state plus all output seen so far. */
  status(): Promise<ProcessStatus>;
  /** Resolve when the process exits. Rejects if `timeout` elapses first. */
  wait(options?: { timeout?: number }): Promise<CommandResult & { signal: string | null }>;
  kill(signal?: string): Promise<void>;
}

/**
 * A persistent volume handle, as returned by `provider.volume` /
 * `compute.volume` and accepted anywhere a volume reference is taken.
 *
 * Providers populate whichever fields their API exposes; `native` carries the
 * provider SDK's own volume object for mounts that need it (Modal `Volume`,
 * beam `Volume`) — treat it as opaque.
 */
export interface Volume {
  /** Provider-assigned id, when the API returns one. */
  id?: string;
  /** Provider-assigned name (some providers address volumes by name). */
  name?: string;
  /** Provider-native object needed by some mounts; opaque to callers. */
  native?: unknown;
  /** Additional provider-specific fields. */
  [key: string]: any;
}

/**
 * Where to mount a volume on a new instance, for
 * `CreateInstanceOptions.volumes` and `instance.attachVolume`.
 *
 * `volume` accepts a handle from `provider.volume` / `compute.volume`, or a
 * plain string — a volume id or name, whatever the provider addresses
 * volumes by.
 */
export interface VolumeMount {
  volume: string | Volume;
  mountPath: string;
  readOnly?: boolean;
}

/**
 * Options for creating a persistent volume.
 *
 * Every field is optional except `name`; providers only read the keys they
 * understand (e.g. beam needs `mountPath` baked into its Volume object,
 * MIOSA requires `sizeBytes`, namespace uses `tags`).
 */
export interface CreateVolumeOptions {
  /** Volume name (required by most providers). */
  name: string;
  /** Requested size in bytes. Providers with fixed plans may round or reject. */
  sizeBytes?: number;
  /** Intended mount path — required by providers that bake it into the volume
   * object at creation (beam). */
  mountPath?: string;
  /** Extra provider-specific fields, passed through to the volume create call. */
  [key: string]: any;
}

/**
 * Options for listing volumes.
 */
export interface ListVolumesOptions {
  /** Limit the number of results */
  limit?: number;
}

/**
 * Snapshot information
 */
export interface Snapshot {
  /** Unique identifier for the snapshot */
  id: string;
  /** Provider hosting the snapshot */
  provider: string;
  /** When the snapshot was created */
  createdAt: Date;
  /** Additional provider-specific metadata */
  metadata?: Record<string, any>;
}

/**
 * What a provider's snapshots keep, and what the source instance needs.
 * Callers read this before snapshotting, e.g. to create the source with
 * `createOptions` and write state they expect to survive under `path`.
 *
 * Declaring it is a claim of both halves: `snapshot.create` captures a
 * running instance, and `create({ snapshotId })` boots a new instance from
 * that snapshot. A provider whose snapshots can't seed a new instance declares
 * none. The conformance suite (`runProviderTestSuite`) round-trips the claim
 * live, and adapters with a `./metadata` entry declare the same object there
 * (`snapshot.capabilities`), so routers can read it without the vendor SDK.
 */
export interface SnapshotCapabilities {
  /** `rootfs`: the whole root filesystem. `volume`: only the volume at `path`. */
  scope: 'rootfs' | 'volume';
  /** Directory whose contents survive a restore. Required for `volume` scope. */
  path?: string;
  /** Whether running processes and memory survive a restore. */
  memory: boolean;
  /** Whether `snapshot.create` stops or destroys the source instance. */
  destroysSource: boolean;
  /**
   * What `snapshot.create` leaves of the source: `kept` (still running),
   * `stopped` (exists but stopped; still needs destroying) or `destroyed`.
   * Defaults to `destroyed` when `destroysSource` is true, else `kept`.
   */
  source?: 'kept' | 'stopped' | 'destroyed';
  /** Paths inside `scope` that a restore does not keep (e.g. `/tmp`, a mount). */
  excludes?: string[];
  /** Whether one snapshot of a live source can be restored into many instances. */
  fork?: boolean;
  /**
   * `eventual`: `snapshot.create` may return before the snapshot can be
   * restored; call `snapshot.waitUntilReady(id)` first. Defaults to `immediate`.
   */
  readiness?: 'immediate' | 'eventual';
  /** Create options the source instance needs for snapshots to work. */
  createOptions?: Record<string, unknown>;
}

/**
 * The provider's known maximum timeout: the longest `timeout` it honors before
 * ending the instance, so a router knows where a job of a given length can go.
 *
 * Information only. The SDK passes a caller's `timeout` and extensions to the
 * provider unchanged, since an account may have a higher limit than the one
 * published; the provider accepts or rejects it. Idle stops, spend caps and
 * credit pools are not part of the maximum timeout. A maximum that isn't
 * documented is `unknown`; never read a missing `maxMs` alone as "no limit".
 */
export interface LifetimeCapabilities {
  /** Lifetime when the caller sets no timeout, in ms. */
  defaultMs?: number;
  /**
   * Longest timeout the provider honors, in ms, including extensions the
   * adapter completes during create. When it depends on the plan and the plan
   * isn't known from config, this is the lowest plan's limit; every plan's
   * limit goes in `maxMsByPlan`.
   */
  maxMs?: number;
  /** The provider has no maximum timeout. Never with `maxMs`. */
  unbounded?: true;
  /**
   * The provider routes each create to a backend that does its own lifetime
   * routing (the hosted platform): `timeout` and `minLifetimeMs` pass through
   * unchecked, and the backend answers for them.
   */
  routed?: true;
  /** The provider doesn't document its maximum timeout. */
  unknown?: true;
  /**
   * Published maximum timeout by vendor plan, keyed by plan name. A router that
   * knows the account's plan uses that plan's limit; `maxMs` otherwise.
   */
  maxMsByPlan?: Readonly<Record<string, number>>;
  /** Whether `instance.extendLifetime()` is available. */
  extendable: boolean;
}

/**
 * The lifetime an adapter declares. Every adapter states its known maximum
 * timeout (`maxMs`), `unbounded`, or `unknown`. `defaultMs` is what the adapter applies when the caller sets
 * no `timeout`.
 */
export type DeclaredLifetime = (
  | { readonly maxMs: number; readonly defaultMs?: number; readonly unbounded?: never; readonly routed?: never; readonly unknown?: never; readonly maxMsByPlan?: Readonly<Record<string, number>> }
  | { readonly unbounded: true; readonly defaultMs?: number; readonly maxMs?: never; readonly routed?: never; readonly unknown?: never }
  | { readonly routed: true; readonly defaultMs?: never; readonly maxMs?: never; readonly unbounded?: never; readonly unknown?: never }
  | { readonly unknown: true; readonly defaultMs?: number; readonly maxMs?: never; readonly unbounded?: never; readonly routed?: never }
);

/**
 * How long one foreground `runCommand` can run through the adapter. A
 * declaration only: it doesn't change how commands run, and background
 * commands (`background: true`) aren't covered.
 *
 * - `maxMs`: a cap documented by the vendor or evident in code (vendor exec
 *   limit, SDK or HTTP timeout, adapter constant) that holds even when the
 *   caller passes a longer `timeout`.
 * - `unbounded`: the vendor states commands have no time limit, or the
 *   infrastructure is self-hosted and the adapter sets none.
 * - `unknown`: anything else. Silence in the docs is not evidence of no limit.
 * - `routed`: only the hosted platform provider.
 *
 * `defaultMs` is where a command with no `timeout` is stopped, when that is
 * sooner than `maxMs` (or when there is no maximum).
 */
export type DeclaredCommandLimit = (
  | { readonly maxMs: number; readonly defaultMs?: number; readonly unbounded?: never; readonly routed?: never; readonly unknown?: never }
  | { readonly unbounded: true; readonly defaultMs?: number; readonly maxMs?: never; readonly routed?: never; readonly unknown?: never }
  | { readonly routed: true; readonly defaultMs?: never; readonly maxMs?: never; readonly unbounded?: never; readonly unknown?: never }
  | { readonly unknown: true; readonly defaultMs?: number; readonly maxMs?: never; readonly unbounded?: never; readonly routed?: never }
);

/**
 * How to get an instance with a running Docker daemon
 * (`provider.sandbox.docker`). Declared only when the provider itself supplies
 * the daemon (a create flag, a vendor image that starts dockerd, or a mounted
 * daemon socket): `docker run` works for the user `runCommand` runs as, with
 * nothing to install. A VM that merely lets a caller install and start dockerd
 * declares nothing.
 */
export interface DockerCapabilities {
  /** Create options that boot an instance with the daemon running. */
  createOptions?: Record<string, unknown>;
}

/**
 * What `instance.pause()`/`resume()` keep, and what the instance needs.
 */
export interface PauseCapabilities {
  /** Whether running processes and memory survive pause/resume. */
  memory: boolean;
  /** Create options an instance needs before it can be paused. */
  createOptions?: Record<string, unknown>;
}

/**
 * Options for creating a snapshot
 */
export interface CreateSnapshotOptions {
  name?: string;
  metadata?: Record<string, any>;
  /**
   * Capture scope hint. `'full'` asks for a live capture that checkpoints
   * memory and keeps the source running; `'disk'` asks for a disk-only
   * capture (the source may be stopped for it). Omitted means the provider
   * picks — typically live when supported, else disk. Providers without a
   * live-capture mode ignore this; a provider that cannot honor `'full'`
   * may fall back or error, see {@link SnapshotCapabilities}.
   */
  scope?: 'disk' | 'full';
}

/**
 * Filesystem operations interface
 */
export interface InstanceFileSystem {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  readdir(path: string): Promise<FileEntry[]>;
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  remove(path: string): Promise<void>;
}

/**
 * Resource sizing options for instance creation.
 *
 * These are provider-native knobs for CPU, memory, and resource selection. Field names intentionally mirror the provider SDKs that
 * consume them, so callers can build a single typed resource map (e.g. keyed
 * by provider name) instead of resorting to `Record<string, any>`. Every field
 * is optional; providers only read the keys they understand and fall back to
 * their own defaults.
 *
 * Units are intentionally not normalized — `memory` is MB for Blaxel/Beam,
 * `memoryMiB`/`memMiB` are MiB for Modal/Isorun, and `memoryMb` is MB for
 * Tensorlake. See each provider's docs for the exact interpretation.
 *
 * This native-option/default behavior does NOT apply to the additive
 * CreateInstanceOptions.sizeClass field: that uses normalized vCPUs/MiB and
 * strict capability validation before create instead of silent default fallback.
 */
export interface InstanceResourceOptions {
  /** CPU cores (Modal, Beam). Modal: 1 core = 2 vCPUs. */
  cpu?: number;
  /** Hard CPU limit (Modal). */
  cpuLimit?: number;
  /** CPU cores (Tensorlake). */
  cpus?: number;
  /** vCPUs (Isorun). Vercel uses `resources.vcpus` instead. */
  vcpus?: number;
  /** Memory in MB (Blaxel, Beam). */
  memory?: number;
  /** Memory in MiB (Modal). */
  memoryMiB?: number;
  /** Memory in MiB (Isorun). */
  memMiB?: number;
  /** Memory in MB (Tensorlake). */
  memoryMb?: number;
  /** Disk size in MiB (Isorun). */
  diskMiB?: number;
  /** Root disk size in MB (Tensorlake). `ephemeralDiskMb` is also accepted. */
  diskMb?: number;
  /**
   * Vercel resource overrides. Vercel only exposes vCPU control; memory is
   * derived from the vCPU count.
   */
  resources?: VercelSandboxResources;
  /**
   * Runloop-only. Forwarded verbatim into the devbox `launch_parameters`.
   * Use `resource_size_request: 'CUSTOM_SIZE'` with the `custom_*` fields to
   * request an explicit size.
   */
  launch_parameters?: RunloopLaunchParameters;
  /** Northflank billing plan ID (e.g. `'nf-compute-50'`). */
  deploymentPlan?: string;
  /** Upstash box size preset (e.g. `'small'`, `'medium'`, `'large'`). */
  size?: string;
  /** CodeSandbox VM tier. Pass the SDK's `VMTier` value or its string equivalent. */
  vmTier?: string | number;
}

/**
 * Runloop `launch_parameters` shape for instance creation.
 *
 * Only the resource-relevant fields are typed; additional runloop-specific
 * keys pass through via the index signature.
 */
export interface RunloopLaunchParameters {
  keep_alive_time_seconds?: number;
  resource_size_request?:
    | 'X_SMALL'
    | 'SMALL'
    | 'MEDIUM'
    | 'LARGE'
    | 'X_LARGE'
    | '2X_LARGE'
    | 'CUSTOM_SIZE';
  custom_cpu_cores?: number;
  custom_memory_gb?: number;
  custom_disk_size?: number;
  [key: string]: any;
}

/**
 * Vercel `resources` shape for instance creation.
 */
export interface VercelSandboxResources {
  vcpus?: number;
  [key: string]: any;
}

/**
 * Egress routing options for instance creation.
 *
 * When set, the provider writes a self-contained forward-proxy shim into the
 * instance and starts it via `startProcess`. The shim terminates TLS for
 * `credentialedHosts` using a root CA it generates inside the instance, relays
 * those decrypted requests to `injectorUrl` (which attaches real credentials
 * off-box), and CONNECT-tunnels or denies everything else depending on
 * `mode`. The shim never holds a credential value — only host rules, the
 * injector URL, and the injector token.
 *
 * After creation, `instance.egress` carries `{ proxyUrl, caCertPath }` so the
 * caller can export proxy/CA env vars (`HTTPS_PROXY`, `ALL_PROXY`,
 * `GIT_SSL_CAINFO`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`,
 * `SSL_CERT_FILE`) into job containers. See `instanceEgressEnvVars`.
 */
export interface InstanceEgressOptions {
  /** Endpoint the shim relays credentialed requests to. */
  injectorUrl: string;
  /** Token the shim presents to the injector. Not a credential. */
  injectorToken?: string;
  /**
   * Hostnames whose TLS the shim terminates and relays. Exact hostnames or
   * `"*.suffix.com"` wildcards (a wildcard also covers the bare suffix).
   */
  credentialedHosts: string[];
  /**
   * `'passthrough'` (default): non-credentialed hosts are CONNECT-tunneled
   * directly upstream. `'allowlist'`: non-credentialed requests get a 403.
   */
  mode?: 'passthrough' | 'allowlist';
  /**
   * Loopback port the shim binds inside the instance. `0` (default) picks an
   * ephemeral port; the bound port is reported on `instance.egress.port`.
   */
  port?: number;
}

/**
 * Egress router state attached to an instance created with `egress`.
 */
export interface InstanceEgressInfo {
  /** Loopback proxy URL to export as `HTTPS_PROXY`/`ALL_PROXY` (e.g. `http://127.0.0.1:43111`). */
  proxyUrl: string;
  /** Absolute path of the shim's generated root CA certificate (PEM). */
  caCertPath: string;
  /**
   * Absolute path of a bundle containing the shim's CA prepended to the
   * instance's public trust store — point CA env vars that REPLACE the
   * default bundle at this so passthrough traffic still verifies.
   */
  caBundlePath?: string;
  /** Bound port of the shim's loopback listener. */
  port: number;
  /** PID of the router process inside the instance (for liveness checks). */
  pid?: number;
  /** Daemon job ID of the running router process (`ProcessHandle.jobId`). */
  processJobId: string;
}

/**
 * Options for creating an instance.
 *
 * Extends {@link InstanceResourceOptions} with the core lifecycle fields
 * (timeout, template/snapshot IDs, env, metadata, etc.). Providers can also
 * read additional provider-specific keys via the index signature.
 */
export interface CreateInstanceOptions extends InstanceResourceOptions {
  /**
   * Standard CPU/RAM request. Never aliases the provider-native `size` field.
   * Pins the normally selected provider; disables fallbackOnError even for
   * native auth/capacity failures. Unknown/blocked mappings fail before create.
   * Native CPU/RAM/tier selectors cannot be combined with this field.
   * Standard root/resource context requires enumerable own string-key data
   * properties; callable options, accessors and non-enumerable controls reject.
   * Either spelling, in any case: `lg` or `large` (`INSTANCE_SIZE_NAMES`);
   * adapters see the size class.
   */
  sizeClass?: import('../sizes').InstanceSizeInput;
  /**
   * Standard US placement area (`us`, `us-east`, `us-central`, `us-south`, `us-west`),
   * or an ordered list of them. Never aliases a provider-native `region`.
   * A preference by default: the first listed area the provider can serve wins, else the
   * provider's default placement. See `regionMode`.
   */
  regionClass?: import('../regions').RegionClass | readonly import('../regions').RegionClass[];
  /**
   * `prefer` (default) or `only`. With `only`, a provider that cannot place in a listed area,
   * or does not declare where it runs, fails before create, and compute does not fall back.
   */
  regionMode?: import('../regions').RegionMode;
  /**
   * Standard GPU request: a GPU size (least GPU memory per GPU) or exact models, a count,
   * and whether a box the provider can take back is acceptable (`spot`, default false).
   * Never aliases a provider-native `gpu`. Pins the normally selected provider like `sizeClass`;
   * a provider that declares no matching GPU fails before create. Combines with `sizeClass`,
   * which sets the host CPU/RAM where the provider lets them be set apart from the GPU.
   */
  gpuClass?: import('../gpus').GpuRequest;
  /**
   * Standard operating system: `linux`, `macos` or `windows`. Never aliases a provider-native
   * selector (Tuist's `platform`, Namespace's `shape.os`, EC2's `platform`). A requirement, not a
   * preference: a provider that does not declare the OS fails before create, and
   * compute moves on to the next provider when it may select another. Omitted: the
   * provider's own default, which is Linux for every adapter that declares nothing.
   */
  os?: import('../os').InstanceOs;
  /**
   * Select the provider's ephemeral compute surface when it offers both
   * ephemeral and persistent instances.
   *
   * - `true`: lightweight/ephemeral surface — Upstash `EphemeralBox`,
   *   Archil serverless exec, Cloud Run `sandbox do`.
   * - `false`: durable VM/instance — Upstash `Box`, Archil persistent
   *   sandbox, Cloud Run stateful session.
   * - unset: the provider's configured default.
   *
   * Providers that offer only one surface ignore this field.
   */
  ephemeral?: boolean;
  /**
   * How long the instance may run, in ms, counted from creation. The adapter
   * maps it to the vendor's absolute lifetime (never an idle timer). Omitted:
   * the provider's `lifetime.defaultMs`. Must be positive; any length is passed
   * to the provider unchanged, and the provider accepts or rejects it. A
   * non-positive value is refused before create (`InstanceLifetimeError`).
   */
  timeout?: number;
  /**
   * Only create on a provider that can keep the instance running at least
   * this long (ms): its `lifetime.maxMs` is at least this, or it's unbounded.
   * Fills an omitted `timeout`. A provider that declares no lifetime never
   * qualifies.
   */
  minLifetimeMs?: number;
  /** Provider-agnostic template/image ID to boot from */
  templateId?: string;
  /**
   * Snapshot ID to restore from when creating an instance.
   *
   * Each provider maps this to its native concept:
   * - E2B: passed directly as the template/image ID
   * - Daytona: sets `createParams.snapshot`
   * - Modal: loads the image via `client.images.fromId(snapshotId)`
   * - CodeSandbox: calls `sdk.sandboxes.resume(snapshotId)`
   * - Runloop: maps to `snapshot_id` in devbox creation params
   */
  snapshotId?: string;
  metadata?: Record<string, any>;
  envs?: Record<string, string>;
  name?: string;
  namespace?: string;
  directory?: string;
  /** AbortSignal for cancelling instance creation and cleaning up orphaned instances */
  signal?: AbortSignal;
  /**
   * Runtime environment for the instance (e.g. `'node'`, `'python'`).
   *
   * Read by Isorun, Blaxel, Upstash, Northflank and others to pick a default
   * image when `image` is not set.
   */
  runtime?: string;
  /** Container/VM image to boot from, overriding the provider default. */
  image?: string;
  /**
   * Egress routing: run the on-box router shim so credentialed hosts are
   * MITM'd and relayed to an off-box credential injector. See
   * {@link InstanceEgressOptions}. Providers that cannot host the shim throw
   * an `egress:`-prefixed error instead of silently ignoring the option.
   *
   * The `string`/`string[]` forms are reserved for providers that used this
   * option name before the router existed (givemeanode's `'open' | 'none'`,
   * createos-sandbox's network allow-list); they do not activate the router.
   */
  egress?: InstanceEgressOptions | string | string[];
  /**
   * Volumes to mount on the new instance, for providers with a create-time
   * mount (daytona, e2b, modal, beam, blaxel, namespace, vercel, sandbox0,
   * microsandbox, northflank, archil). Each provider maps
   * `{volume, mountPath, readOnly?}` onto its native wire shape; volumes are
   * created separately via `provider.volume` / `compute.volume`.
   *
   * Providers that only attach at runtime (novita, miosa, tenki, createos)
   * implement `instance.attachVolume` instead and may ignore this option —
   * create the instance plain, then attach.
   */
  volumes?: VolumeMount[];
  // Allow provider-specific properties (e.g., domain for E2B)
  [key: string]: any;
}

/**
 * Universal Instance Interface
 *
 * All ComputeSDK compute instances implement this interface, whatever their
 * form — sandbox, VM, or baremetal.
 * Core methods are required, advanced features are optional.
 *
 * Note: Implementations may use slightly different types for return values
 * as long as they are structurally compatible. For example, getInfo() might
 * return additional fields beyond the base InstanceInfo.
 */
export interface Instance {
  // ============================================================================
  // Core Properties & Methods (Required)
  // ============================================================================

  /** Unique identifier for the instance */
  readonly instanceId: string;

  /**
   * @deprecated Use `instanceId`. Kept for backwards compatibility; always
   * identical to `instanceId`.
   */
  readonly sandboxId: string;

  /** Provider name (e2b, railway, modal, etc.) */
  readonly provider: string;

  /**
   * Execute shell command
   *
   * Send raw command string to the instance - no preprocessing.
   * The provider/server handles shell invocation and execution details.
   */
  runCommand(command: string, options?: RunCommandOptions): Promise<CommandResult>;

  /**
   * Start an interactive long-running process.
   *
   * Served by the provider's native process API when it has one, otherwise by
   * the POSIX-shell process tier over plain `runCommand` (or daemond when the
   * provider was configured with `processRuntime: 'daemond'`). Returns a handle
   * for stdin writes, status snapshots, output callbacks, and wait/kill control.
   */
  startProcess(command: string, options?: StartProcessOptions): Promise<ProcessHandle>;

  /** Get information about the instance */
  getInfo(): Promise<InstanceInfo>;

  /**
   * Get URL for accessing the instance on a specific port. `newToken: true`
   * gives an already token-protected port a new token, so URLs handed out
   * before stop working; providers that can't do that throw.
   */
  getUrl(options: { port: number; protocol?: string; public?: boolean; label?: string; newToken?: boolean }): Promise<string>;

  /** Destroy the instance and clean up resources */
  destroy(): Promise<void>;

  /** File system operations */
  readonly filesystem: InstanceFileSystem;

  /**
   * Egress router details, set when the instance was created with
   * `CreateInstanceOptions.egress`. Undefined otherwise.
   */
  readonly egress?: InstanceEgressInfo;

  /** Create-time request mapping only; absent on legacy creates and reattached instances. */
  readonly sizing?: import('../sizes').InstanceSizeMetadata;
  /** Set at create when `regionClass` was resolved locally; `matched: null` means no preference could be met. */
  readonly regionPlacement?: import('../regions').RegionPlacement;
  /** Set at create when `gpuClass` was resolved: the GPU the adapter declares it booted. */
  readonly gpuPlacement?: import('../gpus').InstanceGpuMetadata;

  /**
   * Attach a volume to this running instance — present only on providers
   * that support runtime attach (novita, miosa, tenki, createos). Check
   * `typeof instance.attachVolume === 'function'` to detect support.
   */
  attachVolume?(volume: string | Volume, mountPath: string): Promise<void>;

  /**
   * Detach a previously attached volume — present only on providers that
   * support runtime detach. `mountPath` identifies the mount for providers
   * that need it; others resolve the attachment from `volume` alone.
   */
  detachVolume?(volume: string | Volume, mountPath?: string): Promise<void>;

  /**
   * Pause this instance — present only on providers with native pause.
   * Check `typeof instance.pause === 'function'` to detect support.
   */
  pause?(): Promise<void>;

  /** Resume a paused instance — present whenever `pause` is. */
  resume?(): Promise<void>;

  /**
   * Move this instance's deadline `ms` later: a sandbox due to stop at 3pm,
   * extended by 1h, stops at 4pm. An instance with no deadline is left as it
   * is. `ms` is passed to the provider, which accepts or rejects it. Each call
   * adds again, so don't retry one that may have succeeded. Present only on
   * providers that can extend a lifetime.
   */
  extendLifetime?(ms: number): Promise<void>;

  /**
   * When this instance is due to stop, read fresh from the provider: `null`
   * when it has no deadline. Present whenever `extendLifetime` is: to bring a
   * deadline to a target, extend by `target - getExpiresAt()` when positive.
   */
  getExpiresAt?(): Promise<Date | null>;
}
