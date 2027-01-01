/**
 * Anyscale Sandboxes provider: gRPC to `anyscale.sandbox.v1`. Creates, gets and terminates go to the gateway
 * with the caller's sandbox token; exec and files go to the handle's session endpoint with its own token.
 */
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { CallOptions, Client, Transport } from '@connectrpc/connect';
import { createGrpcTransport, Http2SessionManager } from '@connectrpc/connect-node';
import {
  calculateBackoff,
  defineProvider,
  InstanceLifetimeError,
  isLifetimeMs,
  lifetimeSeconds,
  ShellFileSystem,
  TIMEOUT_EXIT_CODE,
} from '@computesdk/provider';
import type { CommandResult, CreateInstanceOptions, InstanceInfo, RunCommandOptions } from '@computesdk/provider';
import { runFile, shQuote } from 'computesdk';
import { createHash } from 'node:crypto';
import { ExitReason, SandboxGateway, SandboxSession, SandboxState } from './gen/anyscale/sandbox/v1/sbxapi_pb';
import type { CreateRequestSchema, ExitStatus, SandboxHandle } from './gen/anyscale/sandbox/v1/sbxapi_pb';
import { anyscaleCommandLimit, anyscaleConcurrentCommands, anyscaleLifetime, anyscaleMetadata, anyscaleSizes } from './metadata';
import type { AnyscaleConfig } from './metadata';
export { anyscaleMetadata };
export type { AnyscaleConfig };
/** A sandbox this process created or reached with getById. Its session token is kept apart, so logging this never shows it. */
export interface AnyscaleSandbox {
  readonly sandboxId: string;
  readonly region: string;
  /** Where exec and file calls go, as host:port. */
  readonly sessionEndpoint: string;
  readonly profile: string;
  /** Request fields the gateway lowered to the profile's limits. */
  readonly clampedFields: readonly string[];
  /** The lifetime asked for, in ms; 0 means the profile's own, or unknown for one another process created. */
  readonly lifetimeMs: number;
  readonly createdAt: Date;
  /** The create's `envs`, exported for every command; empty for one another process created. */
  readonly envs: Readonly<Record<string, string>>;
  /** The config's, when this process created the sandbox or first reached it. */
  readonly maxResponseBytes: number;
}
/** A failed call, with the contract's error reason (sdk-gateway §10), read today from the status and its message. */
export class AnyscaleError extends Error {
  constructor(message: string, readonly code: Code, readonly reason: string, readonly cause?: unknown) {
    super(message);
    this.name = 'AnyscaleError';
  }
}
const DEFAULT_PROFILE = 'default';
// The reference Python client's limits: a create can include flattening the image on a host.
const CREATE_TIMEOUT_MS = 900_000;
const CREATE_MAX_WAIT_MS = 30_000;
const CALL_TIMEOUT_MS = 60_000;
// Added to an exec's timeout for the call's deadline, so the sandbox's own timer fires first.
const EXEC_GRACE_MS = 10_000;
const WRITE_CHUNK_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;
// How much a server may send before it hears back, per call and per connection: Node's 64 KB holds a read to 64 KB a round trip.
const WINDOW_BYTES = 16 * 1024 * 1024;
const MAX_REMEMBERED = 10_000;
const OOM_EXIT_CODE = 137;
/** (status, message prefix, reason) as the gateway and session proxy report them today; the first match wins. */
const PREFIXED_REASONS: ReadonlyArray<readonly [Code, string, string]> = [
  [Code.ResourceExhausted, 'QuotaExceeded', 'QUOTA_EXCEEDED'],
  [Code.Unavailable, 'CapacityUnavailable', 'CAPACITY_UNAVAILABLE'],
  [Code.InvalidArgument, 'PolicyViolation', 'POLICY_VIOLATION'],
  [Code.NotFound, 'no sandbox', 'SANDBOX_NOT_FOUND'],
  [Code.NotFound, '', 'FILE_NOT_FOUND'],
];
/** What a create retries, as the reference client does; refusals before admission create nothing. */
const RETRIED_REASONS = new Set(['QUOTA_EXCEEDED', 'CAPACITY_UNAVAILABLE', 'UNAVAILABLE']);
function anyscaleError(what: string, error: unknown): AnyscaleError {
  const status = ConnectError.from(error);
  const reason = PREFIXED_REASONS.find(([code, prefix]) => status.code === code && status.rawMessage.startsWith(prefix))?.[2]
    ?? Code[status.code].replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
  const hint = status.code === Code.Unauthenticated ? ' (check ANYSCALE_SANDBOX_TOKEN, or the token in profileTokens, from `anyscale sandbox token create`)' : '';
  return new AnyscaleError(`Anyscale ${what} failed: ${reason}: ${status.rawMessage}${hint}`, status.code, reason, error);
}
async function rpc<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw anyscaleError(what, error);
  }
}
/** The gateway, and the token to call it with: the profile's own when `profileTokens` has one. */
function caller(config: AnyscaleConfig, profile = ''): { endpoint: string; token: string } {
  const token = config.token ?? process.env.ANYSCALE_SANDBOX_TOKEN;
  const endpoint = config.endpoint ?? process.env.ANYSCALE_SANDBOX_ENDPOINT;
  if (!token || !endpoint) {
    throw new Error(
      'Missing Anyscale sandbox token or endpoint. Create a token with `anyscale sandbox token create`, then pass ' +
      'anyscale({ token, endpoint }) or set ANYSCALE_SANDBOX_TOKEN and ANYSCALE_SANDBOX_ENDPOINT (the gateway\'s host:port).',
    );
  }
  return { endpoint, token: config.profileTokens?.[profile] || token };
}
/** Raises both HTTP/2 windows. No option sets the connection's, so each request does, on a session that may be new. */
class WideSessionManager extends Http2SessionManager {
  constructor(origin: string) {
    super(origin, undefined, { settings: { initialWindowSize: WINDOW_BYTES } });
  }
  override async request(...args: Parameters<Http2SessionManager['request']>) {
    const stream = await super.request(...args);
    stream.session?.setLocalWindowSize(WINDOW_BYTES);
    return stream;
  }
}
const channels = new Map<string, { connection: Http2SessionManager; transport: Transport }>();
/** One HTTP/2 connection per endpoint, shared by every sandbox in the process. Endpoints are TLS only. */
function channel(endpoint: string) {
  let shared = channels.get(endpoint);
  if (!shared) {
    const url = new URL(endpoint.includes('://') ? endpoint : `https://${endpoint}`);
    if (url.protocol !== 'https:') throw new Error(`Anyscale endpoints take TLS only, not ${endpoint}`);
    const connection = new WideSessionManager(url.origin);
    shared = { connection, transport: createGrpcTransport({ baseUrl: url.origin, sessionManager: connection }) };
    channels.set(endpoint, shared);
  }
  return shared;
}
const transport = (endpoint: string): Transport => channel(endpoint).transport;
const bearer = (token: string): CallOptions['headers'] => ({ authorization: `Bearer ${token}` });
const sessionTokens = new WeakMap<AnyscaleSandbox, string>();
/** Calls on one sandbox: to its session endpoint, with its own token, never the caller's. */
function session(sandbox: AnyscaleSandbox, timeoutMs?: number) {
  const call: CallOptions = { headers: bearer(sessionTokens.get(sandbox)!), timeoutMs };
  return { client: createClient(SandboxSession, transport(sandbox.sessionEndpoint)), call };
}
/** Counts what the sandbox sends in one call, throwing past its `maxResponseBytes`; leaving the call's stream cancels it. */
function responseCap({ maxResponseBytes }: AnyscaleSandbox) {
  let received = 0;
  return (data: Uint8Array): Uint8Array => {
    received += data.length;
    if (received > maxResponseBytes) {
      throw new ConnectError(`the sandbox sent more than ${maxResponseBytes} bytes (maxResponseBytes)`, Code.ResourceExhausted);
    }
    return data;
  };
}
/** Sandboxes this process created or reached, by caller and ID: one it created keeps its create's envs and lifetime. */
const sandboxes = new Map<string, AnyscaleSandbox>();
function sandboxKey(endpoint: string, token: string, sandboxId: string): string {
  return `${createHash('sha256').update(`${endpoint}\n${token}`).digest('hex')}/${sandboxId}`;
}
function remember(key: string, sandbox: AnyscaleSandbox, sessionToken: string): AnyscaleSandbox {
  sessionTokens.set(sandbox, sessionToken);
  sandboxes.set(key, sandbox);
  if (sandboxes.size > MAX_REMEMBERED) sandboxes.delete(sandboxes.keys().next().value!);
  return sandbox;
}
/** A gateway call's result, or undefined when the sandbox is gone. */
async function unlessGone<T>(what: string, call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await rpc(what, call);
  } catch (error) {
    if (error instanceof AnyscaleError && error.reason === 'SANDBOX_NOT_FOUND') return undefined;
    throw error;
  }
}
/**
 * A gateway call on one sandbox, with its project's token: the one this process knows it by, else each of the config's in
 * turn, since to another project's token the gateway says there is no such sandbox. Undefined when it is gone. A failure
 * with one token, as when it has expired, is thrown only if no other finds the sandbox.
 */
async function callOwner<T>(
  config: AnyscaleConfig, sandboxId: string, what: string, call: (gateway: Client<typeof SandboxGateway>, options: CallOptions) => Promise<T>,
): Promise<{ answer: T; key: string } | undefined> {
  const { endpoint, token } = caller(config);
  const gateway = createClient(SandboxGateway, transport(endpoint));
  const tokens = [...new Set([token, ...Object.values(config.profileTokens ?? {}).filter(Boolean)])];
  const known = tokens.find((each) => sandboxes.has(sandboxKey(endpoint, each, sandboxId)));
  let failure: unknown;
  for (const each of known ? [known] : tokens) {
    try {
      const answer = await unlessGone(what, () => call(gateway, { headers: bearer(each), timeoutMs: CALL_TIMEOUT_MS }));
      if (answer) return { answer, key: sandboxKey(endpoint, each, sandboxId) };
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return undefined;
}
/**
 * One create. The gateway's headers come before the sandbox starts and name the session endpoint (an older gateway's don't),
 * so its connection opens meanwhile. The call is made as a stream of one answer: a unary one shows its headers only with it.
 */
async function createSandbox(endpoint: string, request: MessageInitShape<typeof CreateRequestSchema>, call: CallOptions): Promise<SandboxHandle> {
  const method = { ...SandboxGateway.method.create, methodKind: 'server_streaming' as const };
  const requests = (async function* () { yield request; })();
  const answer = await transport(endpoint).stream(method, call.signal, call.timeoutMs, call.headers, requests);
  const sessionEndpoint = answer.header.get('sbx-session-endpoint');
  // Never rejects: after a failed attempt, the first command connects again and reports what it finds.
  if (sessionEndpoint) void channel(sessionEndpoint).connection.connect();
  let handle: SandboxHandle | undefined;
  for await (const message of answer.message) handle = message;
  if (!handle) throw new ConnectError('the create was answered without a sandbox', Code.Unimplemented);
  return handle;
}
async function createRetrying<T>(maxWaitMs: number, call: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + maxWaitMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await rpc('create', call);
    } catch (error) {
      const delay = Math.min(calculateBackoff(attempt, 50, 50), 2000);
      if (!(error instanceof AnyscaleError && RETRIED_REASONS.has(error.reason)) || Date.now() + delay > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
/** How the process ended, as a shell reports it. */
function exitCode(exit: ExitStatus): number {
  switch (exit.reason) {
    case ExitReason.SIGNALED: return 128 + exit.signal;
    case ExitReason.TIMEOUT: return TIMEOUT_EXIT_CODE;
    case ExitReason.OOM: return OOM_EXIT_CODE;
    default: return exit.exitCode;
  }
}
/** Runs `command` under `sh -c`: the host takes no env or cwd, so the script sets them itself. */
async function exec(sandbox: AnyscaleSandbox, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  const script = runFile({ command, cwd: options.cwd, env: { ...sandbox.envs, ...options.env } });
  // The guest agent leaves an exec's children running once it exits; with no output pipes held, it returns at once.
  const argv = ['sh', '-c', options.background ? `sh -c ${shQuote(script)} </dev/null >/dev/null 2>&1 &` : script];
  const timeoutMs = isLifetimeMs(options.timeout) ? Math.ceil(options.timeout) : 0;
  const output = { stdout: '', stderr: '' };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const listeners = { stdout: options.onStdout, stderr: options.onStderr };
  const emit = (kind: 'stdout' | 'stderr', text: string) => {
    output[kind] += text;
    if (text) listeners[kind]?.(text);
  };
  const { client, call } = session(sandbox, timeoutMs ? timeoutMs + EXEC_GRACE_MS : undefined);
  const capped = responseCap(sandbox);
  const exit = await rpc('exec', async () => {
    const start = { sandboxId: sandbox.sandboxId, argv, timeoutMs: BigInt(timeoutMs) };
    const requests = (async function* () { yield { input: { case: 'start' as const, value: start } }; })();
    let status: ExitStatus | undefined;
    for await (const message of client.exec(requests, call)) {
      const out = message.output;
      if (out.case === 'exit') status = out.value;
      else if (out.case) emit(out.case, decoders[out.case].decode(capped(out.value), { stream: true }));
    }
    return status;
  });
  if (!exit) {
    throw new AnyscaleError('Anyscale exec ended without an exit status; whether the command ran is unknown', Code.Unavailable, 'EXEC_INTERRUPTED');
  }
  emit('stdout', decoders.stdout.decode());
  emit('stderr', decoders.stderr.decode());
  return {
    stdout: output.stdout, stderr: output.stderr, exitCode: exitCode(exit), durationMs: Date.now() - startedAt,
    ...(exit.reason === ExitReason.TIMEOUT && { timedOut: true }),
  };
}
type CommandRunner = (sandbox: AnyscaleSandbox, command: string, options?: RunCommandOptions) => Promise<CommandResult>;
const workdirs = new WeakMap<AnyscaleSandbox, Promise<string>>();
/** The directory the sandbox's commands start in. The API doesn't say, so its shell is asked, once. */
function workdir(sandbox: AnyscaleSandbox, run: CommandRunner): Promise<string> {
  let found = workdirs.get(sandbox);
  if (!found) {
    found = run(sandbox, 'pwd').then(({ exitCode, stdout, stderr }) => {
      if (exitCode !== 0) throw new Error(`Anyscale sandbox ${sandbox.sandboxId}: pwd failed (exit ${exitCode}): ${stderr.trim()}`);
      return stdout.replace(/\n$/, '');
    });
    workdirs.set(sandbox, found);
    found.catch(() => workdirs.delete(sandbox));
  }
  return found;
}
/**
 * The path a file RPC takes for `path`: the host refuses relative ones, and empty, `.` and `..` segments. Undefined for
 * one with `..`, which may follow a symlink, so the shell must resolve it, as commands do. A trailing slash or `.` names
 * a directory, so it stays for the host to refuse.
 */
async function rpcPath(sandbox: AnyscaleSandbox, path: string, run: CommandRunner): Promise<string | undefined> {
  if (path.split('/').includes('..')) return undefined;
  const absolute = path.startsWith('/') ? path : `${await workdir(sandbox, run)}/${path}`;
  return absolute.replace(/\/(\.?\/)+/g, '/');
}
const shell = (sandbox: AnyscaleSandbox, run: CommandRunner) =>
  new ShellFileSystem((command, options) => run(sandbox, command, options));
export const anyscale = defineProvider<AnyscaleSandbox, AnyscaleConfig>({
  name: 'anyscale',
  sizes: anyscaleSizes,
  methods: {
    instances: {
      lifetime: anyscaleLifetime,
      commandLimit: anyscaleCommandLimit,
      concurrentCommands: anyscaleConcurrentCommands,
      create: async (config: AnyscaleConfig, options?: CreateInstanceOptions) => {
        const native = (options ?? {}) as CreateInstanceOptions & { profile?: string };
        if (native.templateId || native.snapshotId) {
          throw new Error('Anyscale sandboxes start from a profile of the sandbox policy; there are no templates or snapshots');
        }
        const profile = native.profile ?? config.profile ?? (process.env.ANYSCALE_SANDBOX_PROFILE || DEFAULT_PROFILE);
        const { endpoint, token } = caller(config, profile);
        const lifetimeMs = native.timeout ?? (isLifetimeMs(config.timeout) ? config.timeout : undefined);
        const request = {
          profile,
          image: native.image ?? '',
          timeouts: { lifetimeS: lifetimeMs === undefined ? 0 : lifetimeSeconds(lifetimeMs) },
        };
        const handle = await createRetrying(config.createMaxWaitMs ?? CREATE_MAX_WAIT_MS, () =>
          createSandbox(endpoint, request, { headers: bearer(token), timeoutMs: CREATE_TIMEOUT_MS, signal: native.signal }));
        // The gateway lowers a lifetime past the profile's instead of refusing it; refuse it here, as a router expects.
        if (lifetimeMs !== undefined && handle.clampedFields.includes('timeouts.lifetime_s')) {
          await createClient(SandboxGateway, transport(endpoint))
            .terminate({ sandboxId: handle.sandboxId }, { headers: bearer(token), timeoutMs: CALL_TIMEOUT_MS }).catch(() => {});
          throw new InstanceLifetimeError('insufficient', `Anyscale profile '${profile}' keeps a sandbox for less than the ${lifetimeMs} ms asked for`);
        }
        const sandbox = remember(sandboxKey(endpoint, token, handle.sandboxId), {
          sandboxId: handle.sandboxId,
          region: handle.region,
          sessionEndpoint: handle.sessionEndpoint,
          profile,
          clampedFields: [...handle.clampedFields],
          lifetimeMs: lifetimeMs ?? 0,
          createdAt: new Date(),
          envs: { ...native.envs },
          maxResponseBytes: config.maxResponseBytes ?? MAX_RESPONSE_BYTES,
        }, handle.token);
        return { instance: sandbox, instanceId: sandbox.sandboxId };
      },
      // Get answers for any credential of the sandbox's project that allows its profile, with a new session token.
      getById: async (config: AnyscaleConfig, sandboxId: string) => {
        const found = await callOwner(config, sandboxId, 'get', (gateway, call) => gateway.get({ sandboxId }, call));
        if (!found || found.answer.state === SandboxState.ENDED) return null;
        const { answer: status, key } = found;
        const handle = status.handle;
        if (status.state !== SandboxState.READY || !handle) {
          throw new AnyscaleError(`Anyscale sandbox ${sandboxId} is not ready: ${SandboxState[status.state] ?? status.state}`, Code.FailedPrecondition, 'SANDBOX_NOT_READY');
        }
        const sandbox = sandboxes.get(key) ?? remember(key, {
          sandboxId,
          region: handle.region,
          sessionEndpoint: handle.sessionEndpoint,
          profile: status.profile,
          clampedFields: [...handle.clampedFields],
          lifetimeMs: 0,
          createdAt: status.createdAt ? timestampDate(status.createdAt) : new Date(),
          envs: {},
          maxResponseBytes: config.maxResponseBytes ?? MAX_RESPONSE_BYTES,
        }, handle.token);
        return { instance: sandbox, instanceId: sandboxId };
      },
      list: async () => {
        throw new Error('Anyscale has no API to list sandboxes');
      },
      destroy: async (config: AnyscaleConfig, sandboxId: string) => {
        await callOwner(config, sandboxId, 'terminate', (gateway, call) => gateway.terminate({ sandboxId }, call));
      },
      runCommand: exec,
      // Exec streams output as the process writes it.
      streamCommand: exec,
      getInfo: async (sandbox: AnyscaleSandbox): Promise<InstanceInfo> => ({
        id: sandbox.sandboxId,
        provider: 'anyscale',
        // From what this process knows, with no call; a sandbox past its lifetime fails its next call.
        status: 'running',
        createdAt: sandbox.createdAt,
        timeout: sandbox.lifetimeMs,
        metadata: { region: sandbox.region, profile: sandbox.profile, clampedFields: sandbox.clampedFields },
      }),
      getUrl: async () => {
        throw new Error('Anyscale has no API to expose a sandbox port');
      },
      filesystem: {
        readFile: async (sandbox: AnyscaleSandbox, path: string, run: CommandRunner) => {
          const clean = await rpcPath(sandbox, path, run);
          if (clean === undefined) return shell(sandbox, run).readFile(path);
          const { client, call } = session(sandbox, CALL_TIMEOUT_MS);
          const capped = responseCap(sandbox);
          const chunks: Uint8Array[] = [];
          await rpc(`read of ${path}`, async () => {
            for await (const chunk of client.readFile({ sandboxId: sandbox.sandboxId, path: clean }, call)) chunks.push(capped(chunk.data));
          });
          return Buffer.concat(chunks).toString('utf8');
        },
        writeFile: async (sandbox: AnyscaleSandbox, path: string, content: string, run: CommandRunner) => {
          const clean = await rpcPath(sandbox, path, run);
          if (clean === undefined) return shell(sandbox, run).writeFile(path, content);
          const { client, call } = session(sandbox, CALL_TIMEOUT_MS);
          const data = Buffer.from(content, 'utf8');
          // The file appears only once the stream completes, so a failed write leaves nothing.
          const requests = (async function* () {
            yield { input: { case: 'start' as const, value: { sandboxId: sandbox.sandboxId, path: clean } } };
            for (let at = 0; at < data.length; at += WRITE_CHUNK_BYTES) {
              yield { input: { case: 'data' as const, value: data.subarray(at, at + WRITE_CHUNK_BYTES) } };
            }
          })();
          await rpc(`write of ${path}`, () => client.writeFile(requests, call));
        },
        mkdir: (sandbox: AnyscaleSandbox, path: string, run: CommandRunner) => shell(sandbox, run).mkdir(path),
        readdir: (sandbox: AnyscaleSandbox, path: string, run: CommandRunner) => shell(sandbox, run).readdir(path),
        exists: (sandbox: AnyscaleSandbox, path: string, run: CommandRunner) => shell(sandbox, run).exists(path),
        remove: (sandbox: AnyscaleSandbox, path: string, run: CommandRunner) => shell(sandbox, run).remove(path),
      },
      getInstance: (sandbox: AnyscaleSandbox) => sandbox,
    },
  },
});
