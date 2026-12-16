/**
 * Helpers behind the inis.run provider. Not part of the package's public API;
 * the unit tests import them from here.
 */

import { randomUUID, webcrypto } from 'node:crypto';
import { posix } from 'node:path';
import { Client, InisError, Session } from '@inis-run/sdk';
import type { SessionInfo } from '@inis-run/sdk';
import type { CreateInstanceOptions, RunCommandOptions, Volume, VolumeMount } from 'computesdk';

/** `@inis-run/sdk` does not export these types by name. */
export type CreateSessionOptions = NonNullable<Parameters<Client['sessions']['create']>[0]>;
export type EgressPolicy = NonNullable<CreateSessionOptions['egress']>;

/** inis.run configuration. */
export interface InisConfig {
  /** inis.run API key. Falls back to the INIS_API_KEY environment variable. */
  apiKey?: string;
  /** API base URL. Falls back to INIS_BASE_URL, then https://api.inis.run. */
  baseUrl?: string;
  /** Template booted when create() names none (default: the account default, `base`). */
  template?: string;
  /**
   * Prefix for generated session names. Only needed for an API key that
   * requires one (falls back to INIS_NAME_PREFIX); without it sessions are
   * created unnamed.
   */
  namePrefix?: string;
  /** HTTP timeout in ms for each API request (default 120000). */
  requestTimeoutMs?: number;
  /**
   * inis.run's own outbound network policy for every session this provider
   * creates: `{ mode: 'deny', allow: ['api.openai.com'] }`. ComputeSDK's
   * `create({ egress })` is its egress router, which is a separate thing.
   */
  egressPolicy?: EgressPolicy;
  /**
   * Timeout in ms for a command run without one (at most 3600000). Unset, such a
   * command runs until it finishes, as a shell job, since one exec stops at 1 hour.
   */
  commandTimeoutMs?: number;
  /**
   * Run commands as root through passwordless sudo (default false: they run
   * as the `sandbox` user). Needs a session that has sudo.
   */
  runAsRoot?: boolean;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/**
 * Longest `max_lifetime_ms` the API accepts, and the longest a session runs
 * continuously: "every session still force-pauses after 24 hours continuously
 * live regardless, as a fleet backstop" (6 hours on a new, unverified trial
 * account) — https://inis.run/docs/session-lifecycle#limits and
 * https://inis.run/docs/api/sessions (create, `max_lifetime_ms`).
 */
export const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** The backstop on a new, unverified trial account (same source). */
export const TRIAL_MAX_LIFETIME_MS = 6 * 60 * 60 * 1000;
/** Longest `timeout_ms` the exec API accepts. */
export const MAX_COMMAND_TIMEOUT_MS = 60 * 60 * 1000;
/** Headroom over a command's own timeout, so the HTTP request outlives it. */
export const REQUEST_TIMEOUT_MARGIN_MS = 30_000;

/** The default command timeout from the config, checked against what the API accepts; undefined when unset. */
export function commandTimeoutOf(config: InisConfig): number | undefined {
  const ms = config.commandTimeoutMs;
  if (ms === undefined) return undefined;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_COMMAND_TIMEOUT_MS) {
    throw new Error(`commandTimeoutMs must be between 1 and ${MAX_COMMAND_TIMEOUT_MS} (got ${ms}).`);
  }
  return ms;
}

/** A command's timeout: its own when positive and finite (capped at 1 hour), otherwise the default, so the client and the platform agree on it. */
export function timeoutOf(timeout: number | undefined, fallback: number): number {
  if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) return fallback;
  return Math.min(timeout, MAX_COMMAND_TIMEOUT_MS);
}

/** One event from the exec API's server-sent event stream. */
export type ExecEvent =
  | { stream: 'stdout' | 'stderr'; data: string }
  | { stream: 'exit'; exitCode?: number; timedOut?: boolean }
  | { stream: 'error'; data: string };

/**
 * POST /v1/sessions/{id}/exec?stream=true, read as server-sent events.
 * `Session.execStream` takes no abort signal, so its request cannot be closed
 * while a read is pending; this one stops when `signal` aborts.
 */
export async function* execEvents(
  client: Client,
  sessionId: string,
  script: string,
  timeoutMs: number,
  signal: AbortSignal,
): AsyncGenerator<ExecEvent> {
  const resp = await fetch(`${client.baseUrl}/v1/sessions/${sessionId}/exec?stream=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: ['bash', '-lc', script], timeout_ms: timeoutMs }),
    signal,
  });
  if (!resp.ok || !resp.body) throw await errorOf(resp);
  const reader = resp.body.getReader();
  const lines = new TextDecoder();
  // Output arrives base64-encoded; one decoder per stream keeps a character split across chunks whole.
  const out = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  let buf = '';
  let event = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += lines.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          if ((event === 'stdout' || event === 'stderr') && raw) {
            const data = out[event].decode(Buffer.from(raw, 'base64'), { stream: true });
            if (data) yield { stream: event, data };
          } else if (event === 'exit') {
            for (const stream of ['stdout', 'stderr'] as const) {
              const data = out[stream].decode();
              if (data) yield { stream, data };
            }
            let parsed: { exit_code?: unknown; timed_out?: unknown } = {};
            try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* treated as no exit code */ }
            yield {
              stream: 'exit',
              exitCode: typeof parsed.exit_code === 'number' ? parsed.exit_code : undefined,
              timedOut: parsed.timed_out === true,
            };
            return;
          } else if (event === 'error') {
            yield { stream: 'error', data: raw };
            return;
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** ComputeSDK create options that are not passed through as native session options. */
const PORTABLE_OPTIONS = [
  'timeout', 'envs', 'name', 'metadata', 'templateId', 'image', 'volumes', 'snapshotId', 'runtime',
  'sizeClass', 'regionClass', 'regionMode', 'signal', 'sandboxId', 'instanceId', 'namespace', 'directory', 'ephemeral',
  // ComputeSDK's egress router, set up by the framework after create. inis.run's own policy is `InisConfig.egressPolicy`.
  'egress',
];

export function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] || undefined : undefined;
}

export function clientOf(config: InisConfig, timeoutMs?: number): Client {
  commandTimeoutOf(config); // fail on a bad setting before anything is created
  const token = config.apiKey || env('INIS_API_KEY');
  if (!token) {
    throw new Error(
      'Missing inis.run API key.\n\n' +
      'Create one at https://app.inis.run (API keys)\n' +
      'Then pass it: inis({ apiKey: "..." })\n' +
      'Or set INIS_API_KEY in your environment.'
    );
  }
  return new Client({
    token,
    baseUrl: config.baseUrl || env('INIS_BASE_URL'),
    timeoutMs: timeoutMs ?? config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });
}

export function statusOf(error: unknown): number | undefined {
  return error instanceof InisError ? (error as InisError & { status?: number }).status : undefined;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function fail(what: string, error: unknown): never {
  if (statusOf(error) === 401) throw new Error('inis.run authentication failed. Check your INIS_API_KEY.');
  throw new Error(`${what}: ${message(error)}`);
}

/** Single-quote a value for bash. */
export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The session's working directory, which relative paths resolve against. */
export const WORKSPACE = '/workspace';

/** An absolute, normalized path: a relative one resolves against /workspace. */
export function resolvePath(path: string): string {
  return posix.resolve(WORKSPACE, path);
}

/** The native file API serves /workspace only; other paths go through the shell. Takes a resolved path. */
export function inWorkspace(path: string): boolean {
  return path === WORKSPACE || path.startsWith(`${WORKSPACE}/`);
}

/**
 * A 400 for a path the native file API will not serve but the shell can: a
 * path through a symlink, or one that resolves outside /workspace. Any other
 * error is real and is reported, not retried.
 */
export function notServedByFileApi(error: unknown): boolean {
  return statusOf(error) === 400 && /symlinks? (are )?not allowed|must be under \/workspace/i.test(message(error));
}

/** Larger JSON writes go through the streaming endpoint (PUT .../files takes at most 8 MiB per request). */
export const JSON_WRITE_LIMIT_BYTES = 4 * 1024 * 1024;

/** The InisError for a failed response, as the SDK builds it. */
async function errorOf(resp: Response): Promise<InisError> {
  const text = await resp.text();
  let error: string | undefined;
  let code: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown };
    if (typeof body.error === 'string') error = body.error;
    if (typeof body.code === 'string') code = body.code;
  } catch { /* not JSON */ }
  return new InisError(`${resp.status}: ${error || text || `HTTP ${resp.status}`}`, { status: resp.status, code: code ?? 'error' });
}

/** Transfer time allowed for a file: the request timeout plus a second per MiB. */
function transferTimeoutMs(client: Client, bytes: number): number {
  return client.timeoutMs + Math.ceil(bytes / (1024 * 1024)) * 1000;
}

/** Files at least this large move as parallel parts: one stream runs at a fraction of the link. */
export const PARALLEL_MIN_BYTES = 32 * 1024 * 1024;
/** Parts a large file moves in. Four measured best (more contend on a 1 vCPU guest). */
export const PARALLEL_PARTS = 4;

/** A name for temporary part files next to `path`. */
function partPrefix(path: string): string {
  return `${posix.dirname(path)}/.csdk-${randomUUID().slice(0, 12)}.`;
}

/** sha256 off the main thread, so it overlaps the transfer. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex');
}

/** Timeout for the short scripts the provider runs itself (joins, splits, mounts). */
const SCRIPT_TIMEOUT_MS = 120_000;

/** A handle on a session whose HTTP timeout outlives a command of `timeoutMs`, whatever `requestTimeoutMs` is. */
export function longHandle(client: Client, sessionId: string, timeoutMs: number): Session {
  const httpTimeout = timeoutMs + REQUEST_TIMEOUT_MARGIN_MS;
  const handleClient = httpTimeout <= client.timeoutMs ? client : new Client({ token: client.token, baseUrl: client.baseUrl, timeoutMs: httpTimeout });
  return handleClient.sessions.attach(sessionId);
}

/** Runs a short script in the session as its own user; throws on a non-zero exit. */
async function sessionScript(client: Client, sessionId: string, script: string): Promise<string> {
  const result = await longHandle(client, sessionId, SCRIPT_TIMEOUT_MS).exec(script, { timeoutMs: SCRIPT_TIMEOUT_MS });
  const stdout = decode(result.stdout, result.stdoutEncoding);
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(decode(result.stderr, result.stderrEncoding).trim() || `exit ${result.exitCode}`);
  }
  return stdout;
}

function streamUrl(client: Client, sessionId: string, path: string): string {
  return `${client.baseUrl}/v1/sessions/${sessionId}/files/stream?${new URLSearchParams({ path })}`;
}

/** `bytesHint` is the size when known; unknown (the first read of a file) gets the longest command time instead of a size-based guess. */
async function getStream(client: Client, sessionId: string, path: string, bytesHint?: number): Promise<Response> {
  const resp = await fetch(streamUrl(client, sessionId, path), {
    headers: { Authorization: `Bearer ${client.token}` },
    signal: AbortSignal.timeout(bytesHint === undefined ? client.timeoutMs + MAX_COMMAND_TIMEOUT_MS : transferTimeoutMs(client, bytesHint)),
  });
  if (!resp.ok) throw await errorOf(resp);
  return resp;
}

/** Reads the first `n` bytes of a body, then leaves the rest unread. */
async function readPrefix(reader: ReadableStreamDefaultReader<Uint8Array>, n: number): Promise<{ head: Buffer; spill: Buffer[] }> {
  const chunks: Buffer[] = [];
  let got = 0;
  while (got < n) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    got += value.length;
  }
  const all = Buffer.concat(chunks);
  return { head: all.subarray(0, Math.min(n, all.length)), spill: all.length > n ? [all.subarray(n)] : [] };
}

async function readRest(reader: ReadableStreamDefaultReader<Uint8Array>, chunks: Buffer[]): Promise<Buffer> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    chunks.push(Buffer.from(value));
  }
}

/**
 * GET /v1/sessions/{id}/files/stream: the whole file as raw bytes. Unlike
 * `op=read` it has no 4 MiB cap. A large file is read in parallel: the first
 * part from this stream, and the rest split into part files in the session
 * and fetched at once. If the split fails, the first stream is read to the end.
 */
export async function readFileStream(client: Client, sessionId: string, path: string): Promise<string> {
  const resp = await getStream(client, sessionId, path);
  const length = Number(resp.headers.get('content-length'));
  if (!resp.body || !Number.isSafeInteger(length) || length < PARALLEL_MIN_BYTES) {
    return Buffer.from(await resp.arrayBuffer()).toString('utf8');
  }
  const partBytes = Math.ceil(length / PARALLEL_PARTS);
  const prefix = partPrefix(path);
  const names = Array.from({ length: Math.ceil((length - partBytes) / partBytes) }, (_, i) => `${prefix}${String(i).padStart(3, '0')}`);
  const reader = resp.body.getReader();
  const split = sessionScript(client, sessionId,
    `tail -c +${partBytes + 1} -- ${quote(path)} | split -b ${partBytes} -d -a 3 - ${quote(prefix)}`).then(() => true, () => false);
  /** The whole file again in one stream; it must come back at the length first reported. */
  const whole = async (): Promise<string> => {
    const all = Buffer.from(await (await getStream(client, sessionId, path, length)).arrayBuffer());
    if (all.length !== length) throw new Error(`read of ${path} came back short (${all.length} of ${length} bytes)`);
    return all.toString('utf8');
  };
  /** The rest of the first stream, or, if that fails or comes back short, the whole file again. */
  const fallback = async (first: { head: Buffer; spill: Buffer[] }): Promise<string> => {
    try {
      const all = await readRest(reader, [first.head, ...first.spill]);
      if (all.length === length) return all.toString('utf8');
    } catch { /* read it again below */ }
    return whole();
  };
  try {
    // The first part streams while the session splits the rest.
    const firstPart = readPrefix(reader, partBytes);
    firstPart.catch(() => {});
    if (!(await split)) return await fallback(await firstPart.catch(() => ({ head: Buffer.alloc(0), spill: [] })));
    const parts = await Promise.allSettled(names.map(async (name) => Buffer.from(await (await getStream(client, sessionId, name, partBytes)).arrayBuffer())));
    const first = await firstPart.catch(() => ({ head: Buffer.alloc(0), spill: [] as Buffer[] }));
    const rest = parts.flatMap((p) => (p.status === 'fulfilled' ? [p.value] : []));
    const all = Buffer.concat([first.head, ...rest]);
    if (rest.length === parts.length && all.length === length) return all.toString('utf8');
    // A part failed or came back short.
    return await fallback(first);
  } finally {
    await reader.cancel().catch(() => {});
    await split;
    await sessionScript(client, sessionId, `rm -f -- ${quote(prefix)}*`).catch(() => {});
  }
}

/** PUT one stream; checks the server's byte count and sha256 against what was sent. */
async function putStream(client: Client, sessionId: string, path: string, bytes: Buffer, label = path): Promise<void> {
  const digest = sha256Hex(bytes);
  const resp = await fetch(streamUrl(client, sessionId, path), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/octet-stream' },
    body: bytes as Uint8Array<ArrayBuffer>,
    signal: AbortSignal.timeout(transferTimeoutMs(client, bytes.length)),
  });
  if (!resp.ok) throw await errorOf(resp);
  const data = (await resp.json()) as { bytes?: unknown; sha256?: unknown };
  const sha256 = await digest;
  if (Number(data.bytes) !== bytes.length || (data.sha256 !== undefined && data.sha256 !== sha256)) {
    throw new Error(`upload of ${label} did not arrive intact (sent ${bytes.length} bytes, server has ${String(data.bytes)})`);
  }
}

/**
 * PUT /v1/sessions/{id}/files/stream: raw bytes, with no 8 MiB body cap.
 * A large file goes up as parallel parts, joined in the session.
 */
/** A file API or shell error that root could get past (a root-owned file from a runAsRoot command). */
export function permissionDenied(error: unknown): boolean {
  return /permission denied|EACCES|EPERM|operation not permitted/i.test(message(error));
}

/**
 * Removes part files through the file API, which can delete them where the
 * sandbox user cannot: the API writes parts even into a directory only root
 * can write, where the sandbox user's join then fails.
 */
async function removeParts(client: Client, sessionId: string, names: string[]): Promise<void> {
  const session = client.sessions.attach(sessionId);
  await Promise.allSettled(names.map((name) => session.remove(name)));
}

export async function writeFileStream(client: Client, sessionId: string, path: string, content: string, asRoot = false): Promise<void> {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length < PARALLEL_MIN_BYTES) return putStream(client, sessionId, path, bytes);
  const partBytes = Math.ceil(bytes.length / PARALLEL_PARTS);
  const prefix = partPrefix(path);
  const names = Array.from({ length: Math.ceil(bytes.length / partBytes) }, (_, i) => `${prefix}${String(i).padStart(3, '0')}`);
  const parts = names.map((q) => quote(q)).join(' ');
  // Every upload settles before any cleanup, so no part lands after its rm.
  const uploads = await Promise.allSettled(names.map((name, i) =>
    putStream(client, sessionId, name, bytes.subarray(i * partBytes, (i + 1) * partBytes), `${path} (part ${i + 1} of ${names.length})`)));
  const failed = uploads.find((u): u is PromiseRejectedResult => u.status === 'rejected');
  if (failed) {
    await removeParts(client, sessionId, names);
    throw failed.reason;
  }
  // Join into a temp file beside the target, then rename it over the target:
  // the rename works on a root-owned target in a sandbox-owned directory, and
  // the target never holds a partial file. A symlink is resolved first, so
  // its destination is written, and the temp file takes the target's mode.
  // A failed join keeps the parts.
  const resolve = `t=$(realpath -m -- ${quote(path)}) && j="$(dirname -- "$t")/${posix.basename(prefix)}joined"`;
  const script = `${resolve} && cat -- ${parts} > "$j" && { chmod --reference="$t" "$j" 2>/dev/null; mv -f -- "$j" "$t"; } && rm -f -- ${parts}`;
  try {
    try {
      await sessionScript(client, sessionId, script);
    } catch (error) {
      // A root-owned directory (from a runAsRoot command): join as root.
      if (!asRoot || !permissionDenied(error)) throw error;
      await sessionScript(client, sessionId, `sudo -n sh -c ${quote(script)}`);
    }
  } catch (error) {
    const cleanup = `${resolve}; rm -f -- "$j"`;
    await Promise.all([
      removeParts(client, sessionId, names),
      sessionScript(client, sessionId, asRoot ? `sudo -n sh -c ${quote(cleanup)}` : cleanup).catch(() => {}),
    ]);
    throw error;
  }
}

function suffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function decode(text: string, encoding?: 'base64'): string {
  return encoding === 'base64' ? Buffer.from(text, 'base64').toString('utf8') : text;
}

/** Sets `p` to PATH plus whichever sbin directories it lacks, for commands run as root. */
const ROOT_PATH = 'p=$PATH; for d in /usr/local/sbin /usr/sbin /sbin; do case ":$p:" in *":$d:"*) ;; *) p="$p:$d";; esac; done;';

/** The exec API takes no env and only a cwd under /workspace, so both go into the script. */
export function buildScript(command: string, options?: RunCommandOptions, asRoot = false): string {
  let script = command;
  const vars = Object.entries(options?.env ?? {});
  if (vars.length > 0) {
    for (const [key] of vars) {
      if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    }
    script = `${vars.map(([k, v]) => `export ${k}=${quote(v)}`).join('; ')}; ${script}`;
  }
  if (options?.cwd) script = `cd ${quote(options.cwd)} && { ${script}\n}`;
  // As root: the working directory and the sandbox user's PATH are kept;
  // HOME is root's (/root), as in a root shell. No login shell, so root's
  // profile does not reset PATH.
  // The sbin directories (iptables, sysctl, dockerd) are added when missing.
  if (asRoot) script = `${ROOT_PATH} sudo -n -H env "PATH=$p" bash -c ${quote(script)}`;
  if (options?.background) script = `nohup bash -c ${quote(script)} > /dev/null 2>&1 &`;
  return script;
}

/** Volume ids carry this prefix; inis.run volumes have no names. */
export const VOLUME_PREFIX = 'vol_';

/** A volume's id, refusing anything that is not one. */
export function volumeIdOf(volume: string | Volume): string {
  const id = typeof volume === 'string' ? volume : volume.id ?? volume.name;
  if (!id || !id.startsWith(VOLUME_PREFIX)) {
    throw new Error(`inis.run volumes are addressed by id (${VOLUME_PREFIX}...), not by name; got ${id ?? 'none'}.`);
  }
  return id;
}

/** Where a session's volume shows up: the volume is the session's /workspace disk, bind-mounted at any other path asked for. */
export interface VolumePlan {
  volumeId: string;
  /** A path other than /workspace to bind-mount /workspace at after create. */
  bindPath?: string;
}

/** The one volume a session can take, from ComputeSDK's `volumes`. */
export function volumePlanOf(volumes: CreateInstanceOptions['volumes']): VolumePlan | undefined {
  if (!volumes || volumes.length === 0) return undefined;
  const mounts = volumes as VolumeMount[];
  if (mounts.length > 1) throw new Error('An inis.run session takes one volume; got ' + mounts.length + '.');
  const [mount] = mounts;
  if (mount.readOnly) throw new Error('inis.run mounts a volume read-write only; readOnly is not supported.');
  const path = mount.mountPath ?? WORKSPACE;
  if (!posix.isAbsolute(path)) throw new Error(`Volume mountPath must be absolute; got ${path}.`);
  const normalized = posix.normalize(path).replace(/(.)\/$/, '$1');
  if (normalized !== WORKSPACE && (inWorkspace(normalized) || normalized === '/')) {
    throw new Error(`A volume is the session's ${WORKSPACE}; a second path for it cannot be inside it (${normalized}).`);
  }
  return { volumeId: volumeIdOf(mount.volume), ...(normalized !== WORKSPACE && { bindPath: normalized }) };
}

/** The script that makes the volume (the session's /workspace) visible at `path` too. */
export function bindScript(path: string): string {
  return `sudo -n mkdir -p ${quote(path)} && sudo -n mount --bind ${WORKSPACE} ${quote(path)}`;
}

/** Native create options from ComputeSDK's. */
export function createOptionsOf(config: InisConfig, options: CreateInstanceOptions = {}): CreateSessionOptions {
  const { timeout, envs, name, metadata, templateId, image, volumes } = options;
  const native: Record<string, unknown> = { ...options };
  // Handled here, handled by the framework, or not applicable to a session.
  for (const key of PORTABLE_OPTIONS) delete native[key];

  if (image !== undefined) {
    throw new Error('inis.run boots templates, not images: import the image with template.create({ name, image }) and pass its name as templateId.');
  }

  const out: CreateSessionOptions = { ...(native as CreateSessionOptions) };
  if (config.egressPolicy) out.egress = config.egressPolicy;
  const prefix = config.namePrefix ?? env('INIS_NAME_PREFIX');
  const sessionName = name ?? (prefix ? `${prefix}${suffix()}` : undefined);
  if (sessionName) out.name = sessionName;

  if (metadata && typeof metadata === 'object') {
    const labels: Record<string, string> = { ...(out.labels ?? {}) };
    for (const [k, v] of Object.entries(metadata)) labels[k] = typeof v === 'string' ? v : JSON.stringify(v);
    if (Object.keys(labels).length > 0) out.labels = labels;
  }
  if (envs && Object.keys(envs).length > 0) out.env = { ...(out.env ?? {}), ...envs };

  const template = templateId ?? out.template ?? config.template;
  if (template) out.template = template;

  // ComputeSDK's `timeout` is the instance's lifetime, and only the caller sets
  // it (core injects no default, and refuses one past the declared 24-hour
  // maximum). A session never gets a lifetime it was not asked for: with none
  // it runs until destroyed, though the platform still pauses it after 24
  // hours continuously live.
  if (out.maxLifetimeMs === undefined && timeout !== undefined && Number.isFinite(timeout) && timeout > 0 && timeout <= MAX_LIFETIME_MS) {
    out.maxLifetimeMs = timeout;
  }

  const plan = volumePlanOf(volumes);
  if (plan) out.volumeId = plan.volumeId;
  return out;
}

/** How an image import is waited on: a list every `intervalMs`, for at most `timeoutMs`. Tests shorten it. */
export const IMPORT_WAIT = { intervalMs: 2_000, timeoutMs: 15 * 60 * 1000 };

type TemplateInfo = Awaited<ReturnType<Client['templates']['import']>>;

/** Polls `templates.list()` (the API has no single-template get) until an import is ready; throws if it fails or takes too long. */
export async function waitForImport(client: Client, template: TemplateInfo): Promise<TemplateInfo> {
  const deadline = Date.now() + IMPORT_WAIT.timeoutMs;
  let current = template;
  for (;;) {
    if (current.status === 'ready' || current.status === undefined) return current;
    if (current.status === 'failed') {
      throw new Error(`inis.run template ${current.name} failed to import: ${current.buildError ?? 'no reason given'}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`inis.run template ${current.name} is still ${current.status} after ${Math.round(IMPORT_WAIT.timeoutMs / 60_000)} minutes; it keeps building, check template.list()`);
    }
    await new Promise((resolve) => setTimeout(resolve, IMPORT_WAIT.intervalMs));
    let templates: TemplateInfo[];
    try {
      templates = await client.templates.list();
    } catch (error) {
      // A blip in the poll is not a failed import: retry until the deadline.
      if (retryablePoll(error) && Date.now() < deadline) continue;
      throw error;
    }
    const found = templates.find((t) => t.name === template.name);
    if (!found) throw new Error(`inis.run template ${template.name} disappeared while importing`);
    current = found;
  }
}

/**
 * A poll error worth retrying: an API error marked retryable, a 429 or a 5xx,
 * or a network failure (fetch's "fetch failed", or a timeout). Anything else,
 * such as a TypeError from a bug, is not.
 */
export function retryablePoll(error: unknown): boolean {
  if (error instanceof InisError) {
    const status = statusOf(error);
    return (error as { retryable?: unknown }).retryable === true || status === 429 || (status !== undefined && status >= 500);
  }
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code ?? ((error as { cause?: unknown }).cause as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) return true;
  return error.name === 'AbortError' || error.name === 'TimeoutError' || (error instanceof TypeError && /fetch failed/i.test(error.message));
}

/** Network error codes from Node (and undici, on `cause`) and Bun (on the error itself). */
const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'ConnectionRefused', 'ConnectionClosed', 'ConnectionReset', 'FailedToOpenSocket', 'Timeout',
]);

/** A clearer error for the answers an image import can get. */
export function importError(name: string, error: unknown): Error {
  const status = statusOf(error);
  const reason = message(error);
  const text = status === 501 ? `Image import is not enabled on this inis.run deployment (${reason})`
    : status === 409 ? `inis.run template ${name} already exists or is being imported (${reason})`
      : status === 429 ? `The inis.run template build queue is full; try again later (${reason})`
        : `Failed to create inis.run template ${name}: ${reason}`;
  return withCause(text, error);
}

/** An Error that keeps the API error as its cause, with its status, code and retryable flag. */
export function withCause(text: string, error: unknown): Error & { status?: number; code?: string; retryable?: boolean } {
  const out = new Error(text) as Error & { status?: number; code?: string; retryable?: boolean; cause?: unknown };
  out.cause = error;
  if (error instanceof InisError) {
    const e = error as InisError & { status?: number; code?: string; retryable?: boolean };
    if (e.status !== undefined) out.status = e.status;
    if (e.code !== undefined) out.code = e.code;
    if (e.retryable !== undefined) out.retryable = e.retryable;
  }
  return out;
}

/** Longest wait for a session created from a checkpoint to come up. */
const READY_TIMEOUT_MS = 5 * 60 * 1000;
/** Poll delays; the last one repeats. */
const READY_POLL_MS = [25, 50, 100, 250, 500, 1000];

/** Polls a new session until it leaves `creating`; throws unless it is usable. */
export async function waitUntilReady(session: Session, timeoutMs = READY_TIMEOUT_MS): Promise<SessionInfo> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const info = await session.get();
    if (info.state === 'live' || info.state === 'paused') return info;
    if (info.state !== 'creating') throw new Error(`session ${session.sessionId} is ${info.state}`);
    if (Date.now() >= deadline) throw new Error(`session ${session.sessionId} did not become ready in time`);
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS[Math.min(attempt, READY_POLL_MS.length - 1)]));
  }
}
