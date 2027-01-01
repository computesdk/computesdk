import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { InstanceLifetimeError, InstanceSizeError } from '@computesdk/provider';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EndReason, ExitReason, SandboxState } from '../gen/anyscale/sandbox/v1/sbxapi_pb';
import type { CreateRequest, ExecIn, ExecStart, FileChunk, FileRef, FileTarget, SandboxRef } from '../gen/anyscale/sandbox/v1/sbxapi_pb';
import { anyscale, AnyscaleError } from '../index';
/** A fake cell: what each RPC answers, and every call it took, by endpoint and credential. */
const cell = vi.hoisted(() => ({
  calls: [] as Array<{ rpc: string; endpoint: string; auth: string | null; timeoutMs?: number; request: any }>,
  create: async (_request: CreateRequest): Promise<object> => ({}),
  get: async (_request: SandboxRef): Promise<object> => ({}),
  terminate: async (_request: { sandboxId: string }): Promise<object> => ({}),
  exec: async function* (_start: ExecStart): AsyncGenerator<object> {},
  readFile: async function* (_request: FileRef): AsyncGenerator<object> {},
  writeFile: async (_chunks: FileChunk[]): Promise<object> => ({}),
}));
// The production client over an in-memory gRPC server: only the HTTP/2 connection is replaced.
vi.mock('@connectrpc/connect-node', async (importActual) => {
  const { createConnectRouter } = await import('@connectrpc/connect');
  const { createUniversalHandlerClient } = await import('@connectrpc/connect/protocol');
  const { createTransport } = await import('@connectrpc/connect/protocol-grpc');
  const pb = await import('../gen/anyscale/sandbox/v1/sbxapi_pb');
  return {
    ...(await importActual<typeof import('@connectrpc/connect-node')>()),
    createGrpcTransport: ({ baseUrl }: { baseUrl: string }) => {
      const { service, handlers } = createConnectRouter();
      const log = (rpc: string, ctx: HandlerContext, request: unknown) =>
        cell.calls.push({ rpc, endpoint: baseUrl, auth: ctx.requestHeader.get('authorization'), timeoutMs: ctx.timeoutMs(), request });
      service(pb.SandboxGateway, {
        create: (request, ctx) => { log('create', ctx, request); return cell.create(request); },
        get: (request, ctx) => { log('get', ctx, request); return cell.get(request); },
        terminate: (request, ctx) => { log('terminate', ctx, request); return cell.terminate(request); },
      });
      service(pb.SandboxSession, {
        async *exec(requests: AsyncIterable<ExecIn>, ctx) {
          const messages: ExecIn[] = [];
          for await (const message of requests) messages.push(message);
          log('exec', ctx, messages);
          yield* cell.exec(messages[0].input.value as ExecStart);
        },
        readFile: (request, ctx) => { log('readFile', ctx, request); return cell.readFile(request); },
        async writeFile(requests: AsyncIterable<FileChunk>, ctx) {
          const chunks: FileChunk[] = [];
          for await (const chunk of requests) chunks.push(chunk);
          log('writeFile', ctx, chunks);
          return cell.writeFile(chunks);
        },
      });
      return createTransport({
        baseUrl, httpClient: createUniversalHandlerClient(handlers), useBinaryFormat: true, interceptors: [], acceptCompression: [],
        sendCompression: null, compressMinBytes: 0, readMaxBytes: 0xffffffff, writeMaxBytes: 0xffffffff,
      });
    },
  };
});
const CALLER = { token: 'caller-token', endpoint: 'gateway.example:443' };
const GATEWAY = 'https://gateway.example';
const SESSION = 'https://session.example:8443';
const handle = (fields: object = {}) => ({
  sandboxId: 'sb-c1-0a000001-abcdefghijklmnop',
  region: 'us-west-2',
  sessionEndpoint: 'session.example:8443',
  token: 'session-token',
  ...fields,
});
const bytes = (text: string) => new TextEncoder().encode(text);
const stdout = (value: Uint8Array) => ({ output: { case: 'stdout' as const, value } });
const exit = (reason: ExitReason, fields: object = {}) => ({ output: { case: 'exit' as const, value: { reason, ...fields } } });
const calls = (rpc: string) => cell.calls.filter((call) => call.rpc === rpc);
const execStart = (): ExecStart => calls('exec').slice(-1)[0].request[0].input.value;
beforeEach(() => {
  cell.calls.length = 0;
  cell.create = async () => handle();
  cell.get = async ({ sandboxId }) => ({ sandboxId, state: SandboxState.READY, profile: 'default', handle: handle({ sandboxId, token: 'fresh-session-token' }) });
  cell.terminate = async () => ({});
  cell.exec = async function* () { yield exit(ExitReason.EXITED); };
  cell.readFile = async function* () {};
  cell.writeFile = async () => ({ size: 0n });
  for (const name of ['ANYSCALE_SANDBOX_TOKEN', 'ANYSCALE_SANDBOX_ENDPOINT', 'ANYSCALE_SANDBOX_PROFILE']) vi.stubEnv(name, '');
});
describe('create', () => {
  it('sends the profile and the caller token to the gateway, with the profile lifetime by default', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    expect(sandbox.sandboxId).toBe('sb-c1-0a000001-abcdefghijklmnop');
    expect(calls('create')).toMatchObject([{ endpoint: GATEWAY, auth: 'Bearer caller-token', request: { profile: 'default', image: '', timeouts: { lifetimeS: 0 } } }]);
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });
  it('maps timeout to whole seconds of lifetime, rounding up, options over config', async () => {
    await anyscale(CALLER).instances.create({ timeout: 1500 });
    await anyscale({ ...CALLER, timeout: 600_000 }).instances.create();
    await anyscale({ ...CALLER, timeout: 600_000 }).instances.create({ timeout: 7_200_000 });
    expect(calls('create').map((call) => call.request.timeouts.lifetimeS)).toEqual([2, 600, 7200]);
  });
  it('takes the profile and image from options, config or the environment', async () => {
    vi.stubEnv('ANYSCALE_SANDBOX_TOKEN', 'env-token');
    vi.stubEnv('ANYSCALE_SANDBOX_ENDPOINT', 'gateway.example:443');
    vi.stubEnv('ANYSCALE_SANDBOX_PROFILE', 'env-profile');
    await anyscale({}).instances.create();
    await anyscale({ profile: 'code-grader' }).instances.create({ image: 'python:3.12' });
    await anyscale({ profile: 'code-grader' }).instances.create({ profile: 'big' } as object);
    expect(calls('create').map((call) => [call.auth, call.request.profile, call.request.image])).toEqual([
      ['Bearer env-token', 'env-profile', ''],
      ['Bearer env-token', 'code-grader', 'python:3.12'],
      ['Bearer env-token', 'big', ''],
    ]);
  });
  it('refuses a lifetime the profile lowered, and terminates that sandbox', async () => {
    cell.create = async () => handle({ clampedFields: ['timeouts.lifetime_s'] });
    const error = await anyscale(CALLER).instances.create({ timeout: 7_200_000 }).catch((e) => e);
    expect(error).toBeInstanceOf(InstanceLifetimeError);
    expect(error.code).toBe('insufficient');
    expect(calls('terminate')).toMatchObject([{ endpoint: GATEWAY, auth: 'Bearer caller-token', request: { sandboxId: handle().sandboxId } }]);
  });
  it('keeps a sandbox when only other fields were lowered', async () => {
    cell.create = async () => handle({ clampedFields: ['timeouts.exec_max_s'] });
    const sandbox = await anyscale(CALLER).instances.create({ timeout: 60_000 });
    expect((await sandbox.getInfo()).metadata).toMatchObject({ clampedFields: ['timeouts.exec_max_s'] });
    expect(calls('terminate')).toEqual([]);
  });
  it('retries quota, capacity and transport refusals', async () => {
    const refusals = [
      new ConnectError('QuotaExceeded(kind=concurrency): project p is at its limit of 10', Code.ResourceExhausted),
      new ConnectError('CapacityUnavailable: no host in the cell has room', Code.Unavailable),
      new ConnectError('host h1: connection refused', Code.Unavailable),
    ];
    cell.create = async () => {
      const refusal = refusals.shift();
      if (refusal) throw refusal;
      return handle();
    };
    await anyscale(CALLER).instances.create();
    expect(calls('create')).toHaveLength(4);
  });
  it('stops retrying after createMaxWaitMs', async () => {
    cell.create = async () => { throw new ConnectError('CapacityUnavailable: no host in the cell has room', Code.Unavailable); };
    const error = await anyscale({ ...CALLER, createMaxWaitMs: 0 }).instances.create().catch((e) => e);
    expect(error).toMatchObject({ name: 'AnyscaleError', reason: 'CAPACITY_UNAVAILABLE' });
    expect(calls('create')).toHaveLength(1);
  });
  it('maps each status to the contract reason and retries none of the others', async () => {
    const cases: Array<[Code, string, string]> = [
      [Code.Unauthenticated, 'caller: token expired', 'UNAUTHENTICATED'],
      [Code.PermissionDenied, 'the credential doesn\'t allow profile "x"', 'PERMISSION_DENIED'],
      [Code.InvalidArgument, 'PolicyViolation: project p\'s sandbox policy has no profile "x"', 'POLICY_VIOLATION'],
      [Code.InvalidArgument, 'image "x": could not parse reference', 'INVALID_ARGUMENT'],
      [Code.ResourceExhausted, 'disk full', 'RESOURCE_EXHAUSTED'],
      [Code.FailedPrecondition, 'project p\'s sandbox policy: profile "x": network.mode allowlist', 'FAILED_PRECONDITION'],
      [Code.Internal, 'admission: boom', 'INTERNAL'],
    ];
    for (const [code, message, reason] of cases) {
      cell.calls.length = 0;
      cell.create = async () => { throw new ConnectError(message, code); };
      const error = await anyscale(CALLER).instances.create().catch((e) => e);
      expect(error).toBeInstanceOf(AnyscaleError);
      expect([error.reason, error.code, error.message.includes(message)]).toEqual([reason, code, true]);
      expect(calls('create')).toHaveLength(1);
    }
  });
  it('refuses templates, snapshots, missing credentials and plaintext endpoints before calling', async () => {
    await expect(anyscale(CALLER).instances.create({ templateId: 't' })).rejects.toThrow(/no templates or snapshots/);
    await expect(anyscale({}).instances.create()).rejects.toThrow(/ANYSCALE_SANDBOX_TOKEN/);
    await expect(anyscale({ ...CALLER, endpoint: 'http://gateway.example:80' }).instances.create()).rejects.toThrow(/TLS only/);
    expect(cell.calls).toEqual([]);
  });
});
describe('sizeClass and profileTokens', () => {
  const PROJECTS = { ...CALLER, profileTokens: { lg: 'large-token', xl: 'large-token' } };
  /** The gateway as it answers two projects: to the other one's token, a sandbox does not exist. */
  const ownedBy = (owner: string, answer: object) => async ({ sandboxId }: { sandboxId: string }) => {
    if (cell.calls.slice(-1)[0].auth !== `Bearer ${owner}`) throw new ConnectError(`no sandbox ${sandboxId}`, Code.NotFound);
    return answer;
  };
  const gatewayCalls = () => cell.calls.filter((call) => call.endpoint === GATEWAY).map((call) => [call.rpc, call.auth]);
  it('creates each size from the profile of its name, with that profile\'s token', async () => {
    const provider = anyscale({ ...PROJECTS, profile: 'code-grader' });
    for (const sizeClass of ['xs', 'sm', 'md', 'lg', 'xl'] as const) {
      const { vcpus, memoryMiB } = (await provider.instances.create({ sizeClass })).sizing!.resolved;
      expect([sizeClass, vcpus, memoryMiB]).toEqual({ xs: ['xs', 1, 1024], sm: ['sm', 1, 2048], md: ['md', 2, 4096], lg: ['lg', 4, 8192], xl: ['xl', 8, 16384] }[sizeClass]);
    }
    await provider.instances.create();
    await provider.instances.create({ profile: 'xl' } as object);
    expect(calls('create').map((call) => [call.request.profile, call.auth])).toEqual([
      ['xs', 'Bearer caller-token'],
      ['sm', 'Bearer caller-token'],
      ['md', 'Bearer caller-token'],
      ['lg', 'Bearer large-token'],
      ['xl', 'Bearer large-token'],
      ['code-grader', 'Bearer caller-token'],
      ['xl', 'Bearer large-token'],
    ]);
  });
  it('refuses 2xl, 3xl and a size with a profile before calling', async () => {
    for (const [options, code] of [[{ sizeClass: '2xl' }, 'unsupported'], [{ sizeClass: '3xl' }, 'unsupported'], [{ sizeClass: 'md', profile: 'big' }, 'conflict']] as const) {
      const error = await anyscale(PROJECTS).instances.create(options as object).catch((e) => e);
      expect(error).toBeInstanceOf(InstanceSizeError);
      expect(error.code).toBe(code);
    }
    expect(cell.calls).toEqual([]);
  });
  it('uses the caller token for a profile whose own is empty, as an unset variable in CI is', async () => {
    await anyscale({ ...CALLER, profileTokens: { lg: '' } }).instances.create({ sizeClass: 'lg' });
    expect(calls('create').map((call) => call.auth)).toEqual(['Bearer caller-token']);
  });
  it('reaches and ends a sandbox this process created with the token that created it, in one call each', async () => {
    cell.create = async () => handle({ sandboxId: 'sb-c1-0a000001-large' });
    const provider = anyscale(PROJECTS);
    const sandbox = await provider.instances.create({ sizeClass: 'xl' });
    await provider.instances.getById(sandbox.sandboxId);
    await sandbox.destroy();
    expect(gatewayCalls()).toEqual([
      ['create', 'Bearer large-token'],
      ['get', 'Bearer large-token'],
      ['terminate', 'Bearer large-token'],
    ]);
  });
  it('ends a sandbox whose lifetime the profile lowered with the token that created it', async () => {
    cell.create = async () => handle({ sandboxId: 'sb-c1-0a000001-clamped', clampedFields: ['timeouts.lifetime_s'] });
    await expect(anyscale(PROJECTS).instances.create({ sizeClass: 'xl', timeout: 7_200_000 })).rejects.toBeInstanceOf(InstanceLifetimeError);
    expect(calls('terminate').map((call) => call.auth)).toEqual(['Bearer large-token']);
  });
  it('tries each project\'s token once on a sandbox another process created, and ends it', async () => {
    cell.get = ownedBy('large-token', { state: SandboxState.READY, profile: 'xl', handle: handle({ sandboxId: 'sb-c1-0a000001-other-get' }) });
    const sandbox = (await anyscale(PROJECTS).instances.getById('sb-c1-0a000001-other-get'))!;
    expect((await sandbox.getInfo()).metadata).toMatchObject({ profile: 'xl' });
    cell.terminate = ownedBy('large-token', {});
    await anyscale(PROJECTS).instances.destroy('sb-c1-0a000001-other-end');
    expect(gatewayCalls()).toEqual([
      ['get', 'Bearer caller-token'],
      ['get', 'Bearer large-token'],
      ['terminate', 'Bearer caller-token'],
      ['terminate', 'Bearer large-token'],
    ]);
    cell.calls.length = 0;
    cell.get = ownedBy('nobody', {});
    expect(await anyscale(PROJECTS).instances.getById('sb-c1-0a000001-nowhere')).toBeNull();
    expect(gatewayCalls()).toEqual([['get', 'Bearer caller-token'], ['get', 'Bearer large-token']]);
  });
  it('goes on past a token the gateway refuses, and throws that only when no other finds the sandbox', async () => {
    const refusals = [new ConnectError('caller: token expired', Code.Unauthenticated), new ConnectError('the credential doesn\'t allow profile "xl"', Code.PermissionDenied)];
    for (const [at, refusal] of refusals.entries()) {
      const refusing = (owner: string, answer: object) => async (request: { sandboxId: string }) => {
        if (cell.calls.slice(-1)[0].auth === 'Bearer caller-token') throw refusal;
        return ownedBy(owner, answer)(request);
      };
      const sandboxId = `sb-c1-0a000001-refused-${at}`;
      cell.terminate = refusing('large-token', {});
      await anyscale(PROJECTS).instances.destroy(sandboxId);
      cell.terminate = refusing('nobody', {});
      await expect(anyscale(PROJECTS).instances.destroy(sandboxId)).rejects.toMatchObject({ code: refusal.code });
      cell.get = refusing('nobody', {});
      await expect(anyscale(PROJECTS).instances.getById(sandboxId)).rejects.toMatchObject({ code: refusal.code });
      cell.get = refusing('large-token', { state: SandboxState.READY, profile: 'xl', handle: handle({ sandboxId }) });
      expect((await anyscale(PROJECTS).instances.getById(sandboxId))!.sandboxId).toBe(sandboxId);
    }
  });
});
describe('runCommand', () => {
  it('sends only the session token to the session endpoint, and only the caller token to the gateway', async () => {
    const provider = anyscale(CALLER);
    const sandbox = await provider.instances.create();
    await sandbox.runCommand('echo hi');
    await sandbox.filesystem.readFile('/etc/hostname');
    await sandbox.filesystem.writeFile('/work/a.txt', 'a');
    await provider.instances.destroy(sandbox.sandboxId);
    const sessionCalls = cell.calls.filter((call) => call.endpoint === SESSION);
    expect(sessionCalls.map((call) => call.rpc)).toEqual(['exec', 'readFile', 'writeFile']);
    expect(sessionCalls.every((call) => call.auth === 'Bearer session-token')).toBe(true);
    expect(cell.calls.filter((call) => call.endpoint === GATEWAY).map((call) => [call.rpc, call.auth])).toEqual([
      ['create', 'Bearer caller-token'],
      ['terminate', 'Bearer caller-token'],
    ]);
    expect(JSON.stringify(sandbox.getInstance())).not.toContain('session-token');
  });
  it('runs the command under sh -c with the create envs, then env and cwd', async () => {
    const sandbox = await anyscale(CALLER).instances.create({ envs: { A: '1' } });
    await sandbox.runCommand('echo hi', { cwd: '/tmp', env: { B: "it's" } });
    expect(execStart()).toMatchObject({ sandboxId: handle().sandboxId, argv: ['sh', '-c', "export A='1'\nexport B='it'\\''s'\ncd '/tmp' || exit 1\necho hi\n"] });
  });
  it('starts a background command detached from the exec output', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    expect((await sandbox.runCommand('sleep 1', { background: true })).exitCode).toBe(0);
    expect(execStart().argv).toEqual(['sh', '-c', "sh -c 'sleep 1\n' </dev/null >/dev/null 2>&1 &"]);
  });
  it('sends the timeout in whole ms, with a call deadline past it so the sandbox timer fires first', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    await sandbox.runCommand('true', { timeout: 1500.2 });
    expect(execStart().timeoutMs).toBe(1501n);
    expect(calls('exec')[0].timeoutMs).toBeGreaterThan(11_000);
    expect(calls('exec')[0].timeoutMs).toBeLessThanOrEqual(11_501);
    await sandbox.runCommand('true');
    expect(execStart().timeoutMs).toBe(0n);
    expect(calls('exec')[1].timeoutMs).toBeUndefined();
  });
  it('reports each exit reason as a shell would', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    const cases: Array<[object, number, boolean | undefined]> = [
      [exit(ExitReason.EXITED, { exitCode: 3 }), 3, undefined],
      [exit(ExitReason.SIGNALED, { signal: 15 }), 143, undefined],
      [exit(ExitReason.TIMEOUT, { exitCode: -1 }), 124, true],
      [exit(ExitReason.OOM, { signal: 9 }), 137, undefined],
    ];
    for (const [status, exitCode, timedOut] of cases) {
      cell.exec = async function* () { yield status; };
      const result = await sandbox.runCommand('x');
      expect([result.exitCode, result.timedOut]).toEqual([exitCode, timedOut]);
    }
  });
  it('streams output as it arrives, keeping characters split across messages whole', async () => {
    const euro = bytes('€');
    cell.exec = async function* () {
      yield stdout(euro.subarray(0, 1));
      yield stdout(euro.subarray(1));
      yield { output: { case: 'stderr' as const, value: bytes('warn') } };
      yield stdout(bytes('x'));
      yield exit(ExitReason.EXITED);
    };
    const sandbox = await anyscale(CALLER).instances.create();
    const chunks: string[] = [];
    const result = await sandbox.runCommand('x', { onStdout: (chunk) => chunks.push(chunk) });
    expect(result).toMatchObject({ stdout: '€x', stderr: 'warn', exitCode: 0 });
    expect(chunks).toEqual(['€', 'x']);
  });
  it('fails when the stream ends without an exit status', async () => {
    cell.exec = async function* () { yield stdout(bytes('partial')); };
    const sandbox = await anyscale(CALLER).instances.create();
    await expect(sandbox.runCommand('x')).rejects.toMatchObject({ reason: 'EXEC_INTERRUPTED' });
  });
  it('names a sandbox the session proxy no longer knows', async () => {
    cell.exec = () => { throw new ConnectError('no sandbox sb-x on this host', Code.NotFound); };
    const sandbox = await anyscale(CALLER).instances.create();
    await expect(sandbox.runCommand('x')).rejects.toMatchObject({ reason: 'SANDBOX_NOT_FOUND' });
  });
});
describe('maxResponseBytes', () => {
  it('fails a command or a file read that sends more, on a sandbox created or reached', async () => {
    const provider = anyscale({ ...CALLER, maxResponseBytes: 10 });
    for (const sandbox of [await provider.instances.create(), (await provider.instances.getById('sb-c1-0a000001-capped'))!]) {
      cell.exec = async function* () { yield stdout(bytes('123456')); yield { output: { case: 'stderr' as const, value: bytes('7890') } }; yield exit(ExitReason.EXITED); };
      cell.readFile = async function* () { yield { data: bytes('123456') }; yield { data: bytes('7890') }; };
      expect(await sandbox.runCommand('x')).toMatchObject({ stdout: '123456', stderr: '7890' });
      expect(await sandbox.filesystem.readFile('/a.txt')).toBe('1234567890');
      cell.exec = async function* () { yield stdout(bytes('123456')); yield { output: { case: 'stderr' as const, value: bytes('78901') } }; yield exit(ExitReason.EXITED); };
      cell.readFile = async function* () { yield { data: bytes('123456') }; yield { data: bytes('78901') }; };
      const refusal = { reason: 'RESOURCE_EXHAUSTED', message: expect.stringContaining('more than 10 bytes (maxResponseBytes)') };
      await expect(sandbox.runCommand('x')).rejects.toMatchObject(refusal);
      await expect(sandbox.filesystem.readFile('/a.txt')).rejects.toMatchObject(refusal);
    }
  });
  it('is 256 MiB by default', async () => {
    const provider = anyscale(CALLER);
    for (const sandbox of [await provider.instances.create(), (await provider.instances.getById('sb-c1-0a000001-default'))!]) {
      expect(sandbox.getInstance().maxResponseBytes).toBe(268_435_456);
    }
  });
});
describe('filesystem', () => {
  it('writes an absolute path in 256 KiB chunks after a start message', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    await sandbox.filesystem.writeFile('/work/big.txt', 'x'.repeat(600 * 1024));
    const [start, ...data] = calls('writeFile')[0].request as FileChunk[];
    expect(start.input).toMatchObject({ case: 'start', value: { sandboxId: handle().sandboxId, path: '/work/big.txt' } });
    expect(data.map((chunk) => (chunk.input.value as Uint8Array).length)).toEqual([262_144, 262_144, 90_112]);
  });
  it('reads an absolute path, joining chunks', async () => {
    const text = bytes('héllo');
    cell.readFile = async function* () { yield { data: text.subarray(0, 2) }; yield { data: text.subarray(2) }; };
    const sandbox = await anyscale(CALLER).instances.create();
    expect(await sandbox.filesystem.readFile('/work/a.txt')).toBe('héllo');
    expect(calls('readFile')[0].request).toMatchObject({ sandboxId: handle().sandboxId, path: '/work/a.txt' });
  });
  it('fails a read of a missing file', async () => {
    cell.readFile = () => { throw new ConnectError('open /nope: no such file or directory', Code.NotFound); };
    const sandbox = await anyscale(CALLER).instances.create();
    await expect(sandbox.filesystem.readFile('/nope')).rejects.toMatchObject({ reason: 'FILE_NOT_FOUND' });
  });
  it('drops the empty and `.` segments the host refuses, and leaves it a trailing one', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    const sent = {
      '//bench-1/a.txt': '/bench-1/a.txt',
      '/bench-1///a.txt': '/bench-1/a.txt',
      '/./bench-1/.//./a.txt': '/bench-1/a.txt',
      '/bench-1/.a/..b/c.': '/bench-1/.a/..b/c.',
      '//bench-1//': '/bench-1/',
      '//bench-1/.': '/bench-1/.',
    };
    for (const path of Object.keys(sent)) {
      await sandbox.filesystem.writeFile(path, 'hi');
      await sandbox.filesystem.readFile(path);
    }
    expect(calls('writeFile').map((call) => call.request[0].input.value.path)).toEqual(Object.values(sent));
    expect(calls('readFile').map((call) => call.request.path)).toEqual(Object.values(sent));
    expect(calls('exec')).toEqual([]);
  });
  it('sends a relative path from where commands start, which it asks each sandbox once', async () => {
    for (const [workdir, notes, nested] of [['/srv/my app', '/srv/my app/notes.txt', '/srv/my app/a/b.txt'], ['/', '/notes.txt', '/a/b.txt']]) {
      cell.calls.length = 0;
      cell.exec = async function* () { yield stdout(bytes(`${workdir}\n`)); yield exit(ExitReason.EXITED); };
      const { filesystem } = await anyscale(CALLER).instances.create();
      await Promise.all([filesystem.writeFile('notes.txt', 'hi'), filesystem.writeFile('./a//b.txt', 'hi')]);
      await filesystem.readFile('notes.txt');
      expect(calls('writeFile').map((call) => call.request[0].input.value.path)).toEqual([notes, nested]);
      expect(calls('readFile').map((call) => call.request.path)).toEqual([notes]);
      expect(calls('exec').map((call) => call.request[0].input.value.argv)).toEqual([['sh', '-c', 'pwd\n']]);
    }
  });
  it('means the same file by a relative path as commands, mkdir, exists and remove do', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'workdir-'));
    try {
      cell.exec = async function* ({ argv }) {
        const ran = spawnSync(argv[0], argv.slice(1), { cwd: workdir });
        yield stdout(ran.stdout);
        yield exit(ExitReason.EXITED, { exitCode: ran.status });
      };
      cell.readFile = async function* ({ path }) { yield { data: readFileSync(path) }; };
      cell.writeFile = async ([start, data]) => {
        writeFileSync((start.input.value as FileTarget).path, data.input.value as Uint8Array);
        return {};
      };
      const sandbox = await anyscale(CALLER).instances.create();
      await sandbox.filesystem.mkdir('made');
      await sandbox.filesystem.writeFile('made/a.txt', 'from the file call');
      expect((await sandbox.runCommand('cat made/a.txt')).stdout).toBe('from the file call');
      await sandbox.runCommand('printf "from a command" > made/b.txt');
      expect(await sandbox.filesystem.readFile('made/b.txt')).toBe('from a command');
      await sandbox.filesystem.remove('made/a.txt');
      expect(await sandbox.filesystem.exists('made/a.txt')).toBe(false);
      expect(await sandbox.filesystem.exists('made/b.txt')).toBe(true);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
  it('asks again after a failure to learn where commands start', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    cell.exec = () => { throw new ConnectError('host h1: connection refused', Code.Unavailable); };
    await expect(sandbox.filesystem.readFile('notes.txt')).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
    cell.exec = async function* () { yield exit(ExitReason.EXITED, { exitCode: 2 }); };
    await expect(sandbox.filesystem.readFile('notes.txt')).rejects.toThrow(/pwd failed \(exit 2\)/);
    cell.exec = async function* () { yield stdout(bytes('/app\n')); yield exit(ExitReason.EXITED); };
    await sandbox.filesystem.readFile('notes.txt');
    expect(calls('readFile').map((call) => call.request.path)).toEqual(['/app/notes.txt']);
  });
  it('resolves a path with `..` through the shell, as commands do', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    for (const path of ['../notes.txt', '/var/run/../notes.txt']) {
      await sandbox.filesystem.writeFile(path, 'hi');
      expect(execStart().argv[2]).toContain(`'${path}'`);
      await sandbox.filesystem.readFile(path);
      expect(execStart().argv[2]).toContain(`base64 < '${path}'`);
    }
    expect([...calls('writeFile'), ...calls('readFile')]).toEqual([]);
  });
});
describe('getById, list, getUrl and destroy', () => {
  it('reaches a sandbox another process created through Get, then runs commands with its new session token', async () => {
    const createdAt = new Date('2026-12-29T23:00:00Z');
    cell.get = async ({ sandboxId }) => ({ sandboxId, state: SandboxState.READY, profile: 'computesdk-bench', createdAt: timestampFromDate(createdAt), handle: handle({ sandboxId, token: 'new-session-token' }) });
    const sandbox = (await anyscale(CALLER).instances.getById('sb-c1-0a000001-elsewhere'))!;
    expect(calls('get')).toMatchObject([{ endpoint: GATEWAY, auth: 'Bearer caller-token', request: { sandboxId: 'sb-c1-0a000001-elsewhere' } }]);
    await sandbox.runCommand('true');
    expect(calls('exec')).toMatchObject([{ endpoint: SESSION, auth: 'Bearer new-session-token' }]);
    expect(execStart()).toMatchObject({ sandboxId: 'sb-c1-0a000001-elsewhere', argv: ['sh', '-c', 'true\n'] });
    expect(await sandbox.getInfo()).toMatchObject({ createdAt, timeout: 0, metadata: { profile: 'computesdk-bench' } });
    expect(JSON.stringify(sandbox.getInstance())).not.toContain('new-session-token');
  });
  it('keeps the create envs for a sandbox this process created, only for the caller that created it', async () => {
    const created = await anyscale(CALLER).instances.create({ envs: { A: '1' } });
    await (await anyscale(CALLER).instances.getById(created.sandboxId))!.runCommand('true');
    await (await anyscale({ ...CALLER, token: 'other-token' }).instances.getById(created.sandboxId))!.runCommand('true');
    expect(calls('get').map((call) => call.auth)).toEqual(['Bearer caller-token', 'Bearer other-token']);
    expect(calls('exec').map((call) => [call.auth, call.request[0].input.value.argv[2]])).toEqual([
      ['Bearer session-token', "export A='1'\ntrue\n"],
      ['Bearer fresh-session-token', 'true\n'],
    ]);
  });
  it('returns null for a sandbox that ended or that the gateway does not know', async () => {
    cell.get = async ({ sandboxId }) => ({ sandboxId, state: SandboxState.ENDED, endReason: EndReason.LIFETIME });
    expect(await anyscale(CALLER).instances.getById('sb-c1-0a000001-ended')).toBeNull();
    cell.get = async ({ sandboxId }) => { throw new ConnectError(`no sandbox ${sandboxId}`, Code.NotFound); };
    expect(await anyscale(CALLER).instances.getById('sb-c1-0a000001-unknown')).toBeNull();
  });
  it('refuses a sandbox still starting, and passes on other refusals', async () => {
    cell.get = async ({ sandboxId }) => ({ sandboxId, state: SandboxState.STARTING });
    await expect(anyscale(CALLER).instances.getById('sb-c1-0a000001-starting')).rejects.toMatchObject({ reason: 'SANDBOX_NOT_READY' });
    cell.get = async () => { throw new ConnectError('the credential doesn\'t allow profile "gpu"', Code.PermissionDenied); };
    await expect(anyscale(CALLER).instances.getById('sb-c1-0a000001-gpu')).rejects.toMatchObject({ reason: 'PERMISSION_DENIED' });
  });
  it('treats a sandbox already gone as destroyed, and passes on other terminate failures', async () => {
    const created = await anyscale(CALLER).instances.create();
    cell.terminate = async () => { throw new ConnectError(`no sandbox ${created.sandboxId}`, Code.NotFound); };
    await anyscale(CALLER).instances.destroy(created.sandboxId);
    cell.terminate = async () => { throw new ConnectError('host h1: unreachable', Code.Unavailable); };
    await expect(anyscale(CALLER).instances.destroy(created.sandboxId)).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
    expect(calls('terminate')).toMatchObject([
      { endpoint: GATEWAY, auth: 'Bearer caller-token', request: { sandboxId: created.sandboxId } },
      { endpoint: GATEWAY, auth: 'Bearer caller-token', request: { sandboxId: created.sandboxId } },
    ]);
  });
  it('says list and getUrl have no API', async () => {
    const sandbox = await anyscale(CALLER).instances.create();
    await expect(anyscale(CALLER).instances.list()).rejects.toThrow(/no API to list/);
    await expect(sandbox.getUrl({ port: 3000 })).rejects.toThrow(/no API to expose/);
  });
});
