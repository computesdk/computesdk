import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  Briq,
  BriqApiError,
  type BriqRecord,
  BriqOperationError,
  type SandboxSize,
  fail,
  nativeSandbox,
} from '@briq-cloud/sdk';
import {
  type CommandResult,
  type CreateInstanceOptions,
  type ProviderInstance,
  type RunCommandOptions,
  defineProvider,
} from '@computesdk/provider';
import { protect, sanitized } from './factory-errors';
import { DAEMON_SHA256, IMAGE, daemonPayload, launch } from './launcher';
import { briqLifetime, briqCommandLimit, briqPauseCapabilities, BRIQ_SIZES, briqMetadata, briqSizes } from './metadata';
import type { BriqConfig, BriqInstance } from './types';
export { briqMetadata };
export type { BriqConfig, BriqInstance } from './types';
const META = 'briq/computesdk-metadata';
const DIRECTORY = 'briq/computesdk-directory';
const COMMAND_TIMEOUT = 30000;
/** The SDK's cap on one argument: a longer foreground command is read from stdin instead. */
const ARGUMENT_BYTES = 32768;
const MARKER = 'briq/computesdk-provider';
/** Set on a sandbox made with a volume: its forks (the snapshots) inherit it, so it is what a snapshot's identity rests on. */
const SOURCE = 'briq/computesdk-snapshot-source';
const REQUEST_TIMEOUT_MS = 60000;
const CLEANUP_TIMEOUT_MS = 20000;
const WORKSPACE = '/workspace';
/** Snapshots are stopped forks of a volume-backed sandbox; the name only reserves a recognizable prefix. */
const SNAPSHOT_PREFIX = 'snap-';
const SNAPSHOT_VOLUME_GB = 4;
const BOOT_WAIT_MS = 25000;
const BOOT_TIMEOUT_MS = 75000;
/**
 * A snapshot's name carries the id of the sandbox it was taken from: a fork of a snapshot keeps the
 * name of the snapshot but has another parent, so only the snapshot itself matches its parent.
 */
const snapshotTag = (sourceId: string) => sourceId.replace(/^bq_/, '').toLowerCase().slice(0, 12);
const snapshotName = (sourceId: string) =>
  `${SNAPSHOT_PREFIX}${snapshotTag(sourceId)}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
const isSnapshotName = (name: string, parent: string) => {
  const head = `${SNAPSHOT_PREFIX}${snapshotTag(parent)}-`;
  return name.startsWith(head) && /^[0-9a-f]{8}$/.test(name.slice(head.length));
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** An OCI reference as the Briq API takes it: no whitespace or control characters. */
const isImageRef = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\x00-\x1f]/.test(value);
const isSize = (value: unknown): value is SandboxSize =>
  typeof value === 'string' && Object.values(BRIQ_SIZES).includes(value as SandboxSize);
/** The API key from the config, else `BRIQ_API_KEY`; fails with the setup steps when neither is set. */
function resolveApiKey(config: BriqConfig): string {
  const apiKey = config.apiKey || process.env.BRIQ_API_KEY;
  if (!apiKey) {
    throw fail(
      'auth',
      'Missing API key for briq.\n\n' +
        'Create a key on the Agents page of the dashboard: https://app.briq.cloud\n' +
        'Then pass it: briq({ apiKey: "xxx" })\n' +
        'Or set BRIQ_API_KEY in your environment.',
    );
  }
  return apiKey;
}

/** ComputeSDK provider for Briq: the official factory and daemon, with foreground commands run through Briq's own command API. */
export function briq(config: BriqConfig = {}) {
  // Built on first use, so a provider can be constructed before the key is known and the missing
  // key is reported by the first call that needs it, with the setup steps. One per image: a
  // sandbox made from an `image` option is only visible to the backend of that image.
  const natives = new Map<string, ReturnType<typeof nativeSandbox>>();
  const backendFor = (image: string) => {
    let native = natives.get(image);
    if (!native) {
      native = nativeSandbox({
        ...config,
        apiKey: resolveApiKey(config),
        baseUrl: config.baseUrl || process.env.BRIQ_API_URL || undefined,
        image,
        marker: MARKER,
        // create is the POST alone: the first exec is the caller's own command.
        eagerChecks: false,
      });
      natives.set(image, native);
    }
    return native;
  };
  const backend = () => backendFor(IMAGE);
  // The image of each sandbox or snapshot that is on another one than the default.
  const images = new Map<string, string>();
  const backendOf = (id: string) => backendFor(images.get(id) ?? IMAGE);
  /** A briq read from the API is reached through the backend of the image recorded on it. */
  const recordImage = (row: BriqRecord) => {
    if (row.image === IMAGE) images.delete(row.id);
    else images.set(row.id, row.image);
  };
  // The sandboxes this provider made in this process, by the image whose backend registered them: that
  // backend sends the DELETE whatever image the row has since. Any other id is read before destroy.
  const created = new Map<string, string>();
  // The REST client, for the stop/start calls the native factory doesn't make.
  let rest: Briq | undefined;
  const client = () => {
    // The native backend refuses a missing key and an API address that is not an origin: REST too.
    backend();
    return (rest ??= new Briq(resolveApiKey(config), {
      baseUrl: config.baseUrl || process.env.BRIQ_API_URL || undefined,
      fetch: (input, init) => {
        const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        return (config.fetch ?? fetch)(input, {
          ...init,
          redirect: 'error',
          signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
        });
      },
    }));
  };
  const directories = new Map<string, string>();
  const directory = (id: string) => directories.get(id) ?? WORKSPACE;
  /** A relative path is the instance's working directory's, where its commands run too. */
  const resolve = (instance: BriqInstance, path: string) =>
    typeof path !== 'string' || path === ''
      ? path
      : posix.isAbsolute(path)
        ? posix.normalize(path)
        : posix.join(directory(instance.id), path);
  const execute = async (
    instance: BriqInstance,
    command: string,
    options: RunCommandOptions = {},
  ): Promise<CommandResult> => {
    if (options.background) {
      // Detached like the other providers: the launcher exits 0 once the command is started.
      // The command is an argument of the script, never part of it. Its output goes nowhere and
      // its stdin is closed, so nothing keeps the exec stream open.
      const started = performance.now();
      const launched = await backendOf(instance.id).run(instance.id, {
        cmd: ['/bin/sh', '-c', 'nohup sh -c "$1" </dev/null >/dev/null 2>&1 &', 'sh', command],
        cwd: options.cwd ?? directory(instance.id),
        env: options.env ?? {},
        stdin: '',
        timeoutMs: options.timeout ?? COMMAND_TIMEOUT,
        live: false,
        onChunk() {},
      });
      if (launched.timedOut) throw fail('timeout', 'Background launch timed out');
      if (launched.exitCode === null)
        throw fail('outcome_unknown', 'Background launch did not report a confirmed exit');
      return { stdout: '', stderr: '', exitCode: launched.exitCode, durationMs: performance.now() - started };
    }
    let payload = daemonPayload(command);
    if (payload !== undefined) {
      const job = JSON.parse(payload) as { command?: unknown; env?: Record<string, string> };
      if (typeof job.command === 'string') {
        // Read the persisted guest environment anew for every job, including after reconnect.
        // Values stay in RAM and the job payload; never install them on the control launcher.
        let text = '';
        const inherited = await backendOf(instance.id).run(instance.id, {
          cmd: [
            '/usr/local/bin/python3',
            '-I',
            '-S',
            '-c',
            'import os,json;print(json.dumps(dict(os.environ),ensure_ascii=True))',
          ],
          cwd: '/',
          env: {},
          timeoutMs: COMMAND_TIMEOUT,
          live: false,
          onChunk(chunk) {
            if (chunk.stream === 'stdout') text += chunk.text;
            if (Buffer.byteLength(text) > 524288)
              throw fail('quota', 'Guest environment exceeds the adapter limit');
          },
        });
        if (inherited.timedOut) throw fail('timeout', 'Guest environment read timed out');
        if (inherited.exitCode !== 0) throw fail('provider', 'Guest environment could not be read');
        let values: unknown;
        try {
          values = JSON.parse(text);
        } catch {
          throw fail('provider', 'Invalid guest environment');
        }
        if (
          !values ||
          typeof values !== 'object' ||
          Array.isArray(values) ||
          Object.values(values).some((v) => typeof v !== 'string')
        )
          throw fail('provider', 'Invalid guest environment');
        payload = JSON.stringify({ ...job, env: { ...values, ...job.env } });
      }
    }
    const control = payload === undefined ? undefined : launch(instance.id, payload, DAEMON_SHA256);
    const long = Buffer.byteLength(command) > ARGUMENT_BYTES;
    const started = performance.now();
    let stdout = '';
    let stderr = '';
    const result = await backendOf(instance.id).run(instance.id, {
      ...(control ?? {
        // `command -p`: found whatever `PATH` the caller passes, and a failed read is not a success.
        cmd: ['/bin/sh', '-c', long ? 'eval "$(command -p cat || echo exit 126)"' : command],
        cwd: options.cwd ?? directory(instance.id),
        env: options.env ?? {},
        stdin: long ? command : '',
      }),
      timeoutMs: options.timeout ?? COMMAND_TIMEOUT,
      // The plain HTTP route when nobody reads the output as it comes. A daemon launch stays on
      // the stream: what it starts in the background may hold the output open.
      live: control !== undefined || !!(options.onStdout || options.onStderr),
      onChunk(chunk) {
        if (chunk.stream === 'stdout') {
          stdout += chunk.text;
          options.onStdout?.(chunk.text);
        } else {
          stderr += chunk.text;
          options.onStderr?.(chunk.text);
        }
        if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 8 * 1024 * 1024)
          throw fail('quota', 'Command output exceeds the adapter limit');
      },
    });
    if (result.timedOut)
      throw fail(
        'timeout',
        control
          ? 'Daemon control timed out; detached process state must be inspected separately'
          : 'Foreground command timed out and Briq confirmed it was stopped',
      );
    // The launcher guard failed (`|| exit 126` in `launch`): the daemon was never started.
    if (control && result.exitCode === 126)
      throw fail('unsupported', 'The Node binary and launcher files in the sandbox image could not be verified');
    if (result.exitCode === null)
      throw fail('outcome_unknown', 'Command did not report a confirmed exit');
    return { stdout, stderr, exitCode: result.exitCode, durationMs: performance.now() - started };
  };
  /** A read of the API, failing with the codes the native backend gives. */
  const read = async <T>(request: () => Promise<T>) => {
    try {
      return await request();
    } catch (error) {
      if (error instanceof BriqOperationError) throw error;
      const status = error instanceof BriqApiError ? error.status : undefined;
      if (status === 404) throw fail('not_found', 'Briq is not managed by this provider');
      const code =
        status === undefined || status >= 500 && status !== 507
          ? 'unavailable'
          : status === 401 || status === 403
            ? 'auth'
            : status === 402 || status === 429 || status === 507
              ? 'quota'
              : status === 400 || status === 422
                ? 'invalid_argument'
                : 'provider';
      throw fail(code, `Briq request failed (${code})`);
    }
  };
  /** A briq of this provider that is not gone, whatever its image. */
  const isOurs = (row: BriqRecord) => row.labels?.[MARKER] === '1' && row.state !== 'destroyed';
  const remember = (row: { id: string; labels: Record<string, string> }) => {
    directories.set(row.id, row.labels[DIRECTORY] ?? '/workspace');
    return { instance: { id: row.id }, instanceId: row.id };
  };
  /** `snapshotVolume: true` or `{ gb }`: the size of the /workspace volume, undefined for none. */
  const snapshotVolumeGb = (value: unknown): number | undefined => {
    if (value === undefined || value === false) return undefined;
    if (value === true) return SNAPSHOT_VOLUME_GB;
    const gb = (value as { gb?: unknown } | null)?.gb;
    if (typeof value === 'object' && value !== null && gb === undefined) return SNAPSHOT_VOLUME_GB;
    if (typeof gb === 'number' && Number.isInteger(gb) && gb >= 1 && gb <= 100) return gb;
    throw fail('invalid_argument', 'snapshotVolume must be true or { gb } of 1 to 100');
  };
  const sandboxName = (name: string | undefined) => {
    const value = name ?? `oc-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 32)
      throw fail('invalid_argument', 'Invalid sandbox name');
    if (value.startsWith(SNAPSHOT_PREFIX))
      throw fail('invalid_argument', `Names starting with ${SNAPSHOT_PREFIX} are reserved for snapshots`);
    return value;
  };
  /** A briq that is `creating` or `starting` read until it runs, within the boot budget. */
  const untilRunning = async (first: BriqRecord, signal?: AbortSignal) => {
    const until = Date.now() + BOOT_TIMEOUT_MS;
    let current = first;
    while (current.state !== 'running') {
      if (current.state !== 'creating' && current.state !== 'starting')
        throw fail('unavailable', 'Briq failed to start');
      if (signal?.aborted) throw fail('aborted', 'Creation cancelled');
      if (Date.now() >= until) throw fail('timeout', 'Briq boot deadline exceeded');
      await sleep(500);
      current = (await client().status(first.id)).briq;
    }
    return current;
  };
  /**
   * Destroys a briq created here and waits until it is gone. The error to throw: the original one
   * when the briq is gone, else an `outcome_unknown` that names the briq so the caller can destroy it.
   */
  const discard = async (id: string, original: unknown) => {
    try {
      await client().destroy(id);
      const until = Date.now() + CLEANUP_TIMEOUT_MS;
      for (;;) {
        let state: string;
        try {
          state = (await client().status(id)).briq.state;
        } catch (error) {
          if (error instanceof BriqApiError && error.status === 404) return original;
          throw error;
        }
        if (state === 'destroyed') return original;
        if (Date.now() >= until) throw new Error('deadline');
        await sleep(500);
      }
    } catch {
      return fail(
        'outcome_unknown',
        `Cleanup of briq ${id} was not confirmed and it may still be running and billed: destroy it by id`,
      );
    }
  };
  /**
   * A snapshot is a stopped fork of a volume-backed sandbox of this provider, named for that sandbox.
   * Its image is not part of that: it outlives the release that pinned it.
   */
  const isSnapshot = (row: BriqRecord) =>
    isOurs(row) &&
    row.labels[SOURCE] === '1' &&
    row.forkedFrom !== null &&
    isSnapshotName(row.name, row.forkedFrom) &&
    row.volume?.mount === WORKSPACE;
  /** The sandbox of the default image with a volume at /workspace: what a snapshot can capture. */
  const createWithVolume = async (
    options: CreateInstanceOptions,
    labels: Record<string, string>,
    gb: number,
  ) => {
    if (options.envs && Object.keys(options.envs).length > 0)
      throw fail('unsupported', 'envs cannot be combined with snapshotVolume');
    if (options.signal?.aborted) throw fail('aborted', 'Creation cancelled before request');
    const result = await client().run({
      wait: true,
      waitTimeoutMs: BOOT_WAIT_MS,
      spec: {
        name: sandboxName(options.name),
        image: IMAGE,
        size: (options.size ?? 'small') as SandboxSize,
        cmd: ['sh', '-c', `mkdir -p ${WORKSPACE} && exec sleep infinity`],
        labels: { ...labels, [MARKER]: '1', [SOURCE]: '1' },
        volume: { mount: WORKSPACE, gb },
      },
    });
    const made = result.briqs?.length === 1 ? result.briqs[0]! : undefined;
    if (!made || !/^bq_[a-zA-Z0-9]+$/.test(made.id))
      throw fail('outcome_unknown', 'Briq returned an invalid creation receipt');
    try {
      await untilRunning(made, options.signal);
      // Registers the briq with the backend, which refuses anything but this provider's own.
      return await backend().connect(made.id);
    } catch (error) {
      throw await discard(made.id, error);
    }
  };
  /** Only a briq this provider made, that is not gone: a snapshot or a volume-backed sandbox. */
  const owned = async (id: string) => {
    const row = (await read(() => client().status(id))).briq;
    if (row.state === 'destroyed') throw fail('not_found', 'Briq is not managed by this provider');
    if (!isOurs(row)) throw fail('invalid_argument', 'Briq is not managed by this provider');
    return row;
  };
  /** A new sandbox from a snapshot: a fork of its stopped briq, which keeps the snapshot as it was. */
  const restore = async (options: CreateInstanceOptions) => {
    for (const key of ['image', 'snapshotVolume', 'directory', 'metadata'] as const)
      if (options[key] !== undefined)
        throw fail('unsupported', `${key} cannot be combined with snapshotId`);
    if (options.envs && Object.keys(options.envs).length > 0)
      throw fail('unsupported', 'envs cannot be combined with snapshotId');
    const snapshot = await owned(options.snapshotId!);
    if (!isSnapshot(snapshot))
      throw fail('invalid_argument', 'snapshotId is not a snapshot of this provider');
    if (snapshot.state !== 'stopped')
      throw fail('unavailable', 'The snapshot is not ready: it is not stopped');
    if (options.size !== undefined && options.size !== snapshot.size)
      throw fail('unsupported', 'A restored sandbox keeps the size of its snapshot');
    const name = sandboxName(options.name);
    if (options.signal?.aborted) throw fail('aborted', 'Creation cancelled before request');
    const forked = await client().fork(snapshot.id, {
      name,
      wait: true,
      waitTimeoutMs: BOOT_WAIT_MS,
    });
    const made = forked.briqs?.length === 1 ? forked.briqs[0]! : undefined;
    if (!made || !/^bq_[a-zA-Z0-9]+$/.test(made.id))
      throw fail('outcome_unknown', 'Briq returned an invalid fork receipt');
    try {
      if (forked.copied?.[made.id] !== 'disk')
        throw fail('unsupported', 'The restored sandbox did not get the snapshot disk');
      await untilRunning(made, options.signal);
      // The fork keeps the image of its snapshot, which an earlier release may have pinned.
      recordImage(made);
      const restored = await backendOf(made.id).connect(made.id);
      created.set(restored.id, made.image);
      return remember(restored);
    } catch (error) {
      throw await discard(made.id, error);
    }
  };
  /** Where a path leads once its symbolic links are followed, when that is not the path itself. */
  const linkTarget = async (instance: BriqInstance, path: string) => {
    let stdout = '';
    const result = await backendOf(instance.id).run(instance.id, {
      cmd: ['readlink', '-f', '--', path],
      cwd: '/',
      env: {},
      stdin: '',
      timeoutMs: COMMAND_TIMEOUT,
      live: false,
      onChunk(chunk) {
        if (chunk.stream === 'stdout' && stdout.length < 8192) stdout += chunk.text;
      },
    });
    // Only the terminator is not part of the path: a name may end in a space.
    // An answer without it may be cut short; U+FFFD means the transport could not carry the name's bytes.
    const real = stdout.endsWith('\n') ? stdout.slice(0, -1) : '';
    if (
      result.exitCode !== 0 ||
      stdout.length >= 8192 ||
      /[\n\uFFFD]/.test(real) ||
      !posix.isAbsolute(real) ||
      real === posix.normalize(path)
    )
      return undefined;
    return real;
  };
  const factory = defineProvider<BriqInstance, BriqConfig>({
    name: 'briq',
    sizes: briqSizes,
    methods: {
      instances: {
        lifetime: briqLifetime,
        commandLimit: briqCommandLimit,
        async create(_config, options: CreateInstanceOptions = {}) {
          const supported = new Set([
            'provider',
            'name',
            'envs',
            'metadata',
            'signal',
            'directory',
            'ephemeral',
            'size',
            // Accepted and not sent: Briq has no lifetime cap (see briqLifetime).
            'timeout',
            // The OCI image to boot instead of the pinned sandbox image.
            'image',
            // Restore a snapshot of this provider.
            'snapshotId',
            // Mount a volume at /workspace so the sandbox can be snapshotted.
            'snapshotVolume',
          ]);
          for (const [key, value] of Object.entries(options)) {
            if (value !== undefined && !supported.has(key))
              throw fail(
                'unsupported',
                key === 'egress'
                  ? 'egress: unsupported before allocation'
                  : `Unsupported create option: ${key}`,
              );
          }
          if (options.size !== undefined && !isSize(options.size))
            throw fail('unsupported', 'size must be small, medium, large or xlarge');
          if (options.provider !== undefined && options.provider !== 'briq')
            throw fail('invalid_argument', 'Provider name does not match');
          if (options.snapshotId !== undefined) return restore(options);
          if (options.name?.startsWith(SNAPSHOT_PREFIX))
            throw fail('invalid_argument', `Names starting with ${SNAPSHOT_PREFIX} are reserved for snapshots`);
          if (options.image !== undefined && !isImageRef(options.image))
            throw fail('invalid_argument', 'image must be an OCI image reference');
          const image = options.image ?? IMAGE;
          const gb = snapshotVolumeGb(options.snapshotVolume);
          if (gb !== undefined && image !== IMAGE)
            throw fail('unsupported', 'snapshotVolume needs the default sandbox image');
          const cwd = options.directory ?? WORKSPACE;
          if (!posix.isAbsolute(cwd) || cwd.includes('\0'))
            throw fail('invalid_argument', 'Directory must be an absolute POSIX path');
          let metadata: string;
          try {
            metadata = JSON.stringify(options.metadata ?? {});
            if (!metadata || typeof options.metadata === 'function' || !metadata.startsWith('{'))
              throw new Error();
          } catch {
            throw fail('invalid_argument', 'Metadata must be a JSON object');
          }
          if (metadata.length > 1024 || cwd.length > 1024)
            throw fail('invalid_argument', 'Metadata or directory exceeds label limits');
          const labels = {
            ...(metadata === '{}' ? {} : { [META]: metadata }),
            ...(cwd === WORKSPACE ? {} : { [DIRECTORY]: cwd }),
          };
          const row =
            gb === undefined
              ? await backendFor(image).create({
                  labels,
                  env: options.envs ?? {},
                  ...(options.size === undefined ? {} : { size: options.size }),
                  ...(options.name === undefined ? {} : { name: options.name }),
                  ...(options.signal ? { signal: options.signal } : {}),
                })
              : await createWithVolume(options, labels, gb);
          if (image !== IMAGE) images.set(row.id, image);
          try {
            // The sandbox command (`mkdir -p /workspace`) creates /workspace before the row is running.
            if (cwd !== WORKSPACE) await backendOf(row.id).files.mkdir(row.id, cwd);
            // Nothing else runs here. The pinned image is Node's guarantee for a plain command; the
            // launcher guard (Node hash, private directories, daemon hash) opens the stdin of every
            // daemon job (`launch`), so it runs before the first daemon use and again on each one,
            // after a reconnect included.
            created.set(row.id, image);
            return remember(row);
          } catch (error) {
            try {
              await backendOf(row.id).destroy(row.id);
              images.delete(row.id);
            } catch {
              throw fail(
                'outcome_unknown',
                'Initialization failed and owned instance cleanup was not confirmed',
              );
            }
            throw error;
          }
        },
        async getById(_config, id) {
          let row: BriqRecord;
          try {
            row = (await read(() => client().status(id))).briq;
            // A snapshot is not an instance: it is reached through `snapshot` and `snapshotId`.
            if (!isOurs(row) || isSnapshot(row)) return null;
            recordImage(row);
            return remember(await backendOf(id).connect(id));
          } catch (error) {
            if (error instanceof BriqOperationError && error.code === 'not_found') return null;
            throw error;
          }
        },
        async list() {
          // The native backend of an image lists that image only: read the account's briqs here.
          const rows = (await read(() => client().list())).briqs;
          return rows
            .filter((row) => isOurs(row) && !isSnapshot(row))
            .map((row) => {
              recordImage(row);
              return remember(row);
            });
        },
        async destroy(_config, id) {
          const registered = created.get(id);
          if (registered === undefined) {
            // After a reconnect the image of the briq is not known: the default backend would report
            // another image's briq as absent and send no DELETE.
            try {
              const row = (await client().status(id)).briq;
              if (isSnapshot(row)) throw fail('invalid_argument', 'A snapshot is deleted with snapshot.delete');
              recordImage(row);
            } catch (error) {
              if (!(error instanceof BriqApiError && error.status === 404)) throw error;
            }
          }
          await (registered === undefined ? backendOf(id) : backendFor(registered)).destroy(id);
          directories.delete(id);
          images.delete(id);
          created.delete(id);
        },
        runCommand: execute,
        streamCommand: execute,
        // Briq's stop/start: the disk stays, the process starts again on resume.
        async pause(instance) {
          await client().stop(instance.id);
        },
        async resume(instance) {
          await client().start(instance.id);
        },
        pauseCapabilities: briqPauseCapabilities,
        async getInfo(instance) {
          const row = await backendOf(instance.id).native(instance.id).status();
          return {
            id: row.id,
            provider: 'briq',
            status:
              row.state === 'running' ? 'running' : row.state === 'error' ? 'error' : 'stopped',
            createdAt: new Date(row.createdAt),
            // No fixed lifetime (see briqLifetime).
            timeout: 0,
            metadata: JSON.parse(row.labels[META] ?? '{}'),
          };
        },
        // Internal SSE URLs are never exposed. The official factory falls back to its status polling.
        getUrl: async () => {
          throw fail('unsupported', 'Internal daemon SSE is not externally exposed');
        },
        filesystem: {
          async readFile(instance, path) {
            const target = resolve(instance, path);
            let bytes: Uint8Array;
            try {
              bytes = await backendOf(instance.id).files.read(instance.id, target);
            } catch (error) {
              // The file transfer never follows a symbolic link; a read through one follows it here.
              if (!(error instanceof BriqOperationError && error.code === 'file_not_found'))
                throw error;
              const real = await linkTarget(instance, target);
              if (real === undefined) throw error;
              bytes = await backendOf(instance.id).files.read(instance.id, real);
            }
            try {
              return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            } catch {
              throw fail('unsupported', 'File is not UTF-8 text');
            }
          },
          async writeFile(instance, path, text) {
            await backendOf(instance.id).files.write(instance.id, resolve(instance, path), new TextEncoder().encode(text));
          },
          async mkdir(instance, path) {
            await backendOf(instance.id).files.mkdir(instance.id, resolve(instance, path));
          },
          async exists(instance, path) {
            try {
              await backendOf(instance.id).files.stat(instance.id, resolve(instance, path));
              return true;
            } catch (error) {
              if (error instanceof BriqOperationError && error.code === 'file_not_found')
                return false;
              throw error;
            }
          },
          async remove(instance, path) {
            await backendOf(instance.id).files.remove(instance.id, resolve(instance, path), { recursive: true });
          },
          async readdir(instance, path) {
            const entries = await backendOf(instance.id).files.list(instance.id, resolve(instance, path));
            return entries.map((entry) => {
              if (entry.type === 'symlink')
                throw fail(
                  'unsupported',
                  'Native symlink metadata cannot be represented by ComputeSDK FileEntry',
                );
              return {
                name: posix.basename(entry.path),
                type: entry.type,
                size: entry.size,
                modified: new Date(entry.modifiedAt),
              };
            });
          },
        },
      },
      // A snapshot is a stopped fork of a sandbox made with `snapshotVolume`: a copy of its disk
      // (the /workspace volume and the rest of the root disk, not /tmp, memory or processes) as it
      // is when the fork is taken. The source is left running.
      snapshot: {
        capabilities: {
          scope: 'rootfs',
          memory: false,
          destroysSource: false,
          source: 'kept',
          excludes: ['/tmp', '/run', '/dev', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf'],
          fork: true,
          readiness: 'immediate',
          createOptions: { snapshotVolume: true },
        },
        async create(_config, sandboxId, options) {
          const source = await owned(sandboxId);
          if (isSnapshot(source) || source.name.startsWith(SNAPSHOT_PREFIX))
            throw fail('invalid_argument', 'A snapshot cannot be snapshotted');
          if (source.labels[SOURCE] !== '1' || source.volume?.mount !== WORKSPACE)
            throw fail(
              'unsupported',
              'Snapshots need a sandbox created with snapshotVolume: true',
            );
          const forked = await client().fork(source.id, {
            name: snapshotName(source.id),
            wait: true,
            waitTimeoutMs: BOOT_WAIT_MS,
          });
          const made = forked.briqs?.length === 1 ? forked.briqs[0]! : undefined;
          if (!made || !/^bq_[a-zA-Z0-9]+$/.test(made.id))
            throw fail('outcome_unknown', 'Briq returned an invalid fork receipt');
          try {
            if (forked.copied?.[made.id] !== 'disk')
              throw fail('unsupported', 'Briq did not copy the disk of the sandbox');
            // Stopping is only accepted once the fork runs: a fork that is still starting waits.
            const running = await untilRunning(made);
            let current = (await client().stop(running.id)).briq;
            const until = Date.now() + BOOT_TIMEOUT_MS;
            while (current.state !== 'stopped') {
              if (current.state !== 'stopping' && current.state !== 'running')
                throw fail('unavailable', 'The snapshot could not be stopped');
              if (Date.now() >= until) throw fail('timeout', 'Briq stop deadline exceeded');
              await sleep(300);
              current = (await client().status(made.id)).briq;
            }
            return {
              id: made.id,
              provider: 'briq',
              createdAt: new Date(made.createdAt),
              metadata: { sourceInstanceId: source.id, ...(options?.name ? { name: options.name } : {}) },
            };
          } catch (error) {
            throw await discard(made.id, error);
          }
        },
        async list(_config, options) {
          const instanceId = options?.instanceId ?? options?.sandboxId;
          const limit = options?.limit;
          const found = (await client().list()).briqs
            .filter(
              (row) =>
                isSnapshot(row) &&
                row.state === 'stopped' &&
                (instanceId === undefined || row.forkedFrom === instanceId),
            )
            .map((row) => ({
              id: row.id,
              provider: 'briq',
              createdAt: new Date(row.createdAt),
              metadata: { sourceInstanceId: row.forkedFrom },
            }));
          return limit === undefined ? found : found.slice(0, Math.max(0, limit));
        },
        async delete(_config, snapshotId) {
          let row: BriqRecord;
          try {
            row = await owned(snapshotId);
          } catch (error) {
            // Only an answer that the briq does not exist is a deletion already done.
            if (error instanceof BriqOperationError && error.code === 'not_found') return;
            throw error;
          }
          if (!isSnapshot(row))
            throw fail('invalid_argument', 'snapshotId is not a snapshot of this provider');
          recordImage(row);
          try {
            await backendOf(snapshotId).destroy(snapshotId);
            images.delete(snapshotId);
          } catch {
            throw fail(
              'outcome_unknown',
              `Deleting snapshot ${snapshotId} was not confirmed: check it and delete it again`,
            );
          }
        },
      },
    },
  })(config);
  const original = factory.instances;
  const facade = (instance: ProviderInstance<BriqInstance>) => {
    const start = instance.startProcess.bind(instance);
    instance.runCommand = protect(instance.runCommand.bind(instance));
    instance.getInfo = protect(instance.getInfo.bind(instance));
    instance.destroy = protect(instance.destroy.bind(instance));
    if (instance.pause) instance.pause = protect(instance.pause.bind(instance));
    if (instance.resume) instance.resume = protect(instance.resume.bind(instance));
    const fs = instance.filesystem;
    fs.readFile = protect(fs.readFile.bind(fs));
    fs.writeFile = protect(fs.writeFile.bind(fs));
    fs.mkdir = protect(fs.mkdir.bind(fs));
    fs.readdir = protect(fs.readdir.bind(fs));
    fs.exists = protect(fs.exists.bind(fs));
    fs.remove = protect(fs.remove.bind(fs));
    instance.startProcess = protect(async (command, options) => {
      const handle = await start(command, { cwd: directory(instance.instanceId), ...options });
      return {
        pid: handle.pid,
        jobId: handle.jobId,
        write: protect(handle.write.bind(handle)),
        closeStdin: protect(handle.closeStdin.bind(handle)),
        status: protect(handle.status.bind(handle)),
        kill: protect(handle.kill.bind(handle)),
        wait: async (waitOptions) => {
          const started = performance.now();
          try {
            return await handle.wait(waitOptions);
          } catch (error) {
            if (
              !(error instanceof BriqOperationError) &&
              waitOptions?.timeout !== undefined &&
              performance.now() - started >= waitOptions.timeout
            )
              throw fail(
                'timeout',
                'Process wait deadline elapsed; inspect process status separately',
              );
            throw sanitized(error);
          }
        },
      };
    });
    // A preview keeps its private credentials; the factory's internal event stream is refused.
    instance.getUrl = protect(async ({ port, protocol, newToken }) => {
      if (newToken) throw fail('unsupported', "Briq can't replace a preview URL's token");
      if (protocol !== undefined && protocol !== 'http' && protocol !== 'https')
        throw fail('unsupported', 'Only HTTP previews are supported');
      return (await backendOf(instance.instanceId).previewUrl(instance.instanceId, port)).url;
    });
    return instance;
  };
  const manager = {
    lifetime: original.lifetime,
    commandLimit: original.commandLimit,
    pause: original.pause,
    create: protect(async (options?: CreateInstanceOptions) =>
      facade(await original.create(options)),
    ),
    getById: protect(async (id: string) => {
      const instance = await original.getById(id);
      return instance ? facade(instance) : null;
    }),
    list: protect(async () => (await original.list()).map(facade)),
    destroy: protect((id: string) => original.destroy(id)),
  };
  return Object.assign(factory, { instances: manager, sandbox: manager });
}
