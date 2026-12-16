/**
 * Request mapping against a local HTTP server: no API key is used and no VM boots.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inis } from '../index';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildScript, IMPORT_WAIT, retryablePoll } from '../internal';

const ROOT_PATH = 'p=$PATH; for d in /usr/local/sbin /usr/sbin /sbin; do case ":$p:" in *":$d:"*) ;; *) p="$p:$d";; esac; done; ';

interface Call { method: string; path: string; body?: Record<string, unknown> & { command?: string[]; name?: string; timeout_ms?: number }; rawBody: Buffer; auth?: string; idempotencyKey?: string }

let calls: Call[];
/** `raw` is sent as-is (for server-sent events or file bytes); `delayMs` holds the answer back; `hold` never ends the response. */
interface Reply { status: number; body?: unknown; raw?: string | Buffer; contentType?: string; delayMs?: number; hold?: boolean; cutAt?: number; reset?: boolean }
/** Responses sent with `hold`, and whether the client has closed each one. */
let held: { closed: boolean }[] = [];
let responder: (c: Call) => Reply;
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks);
    const json = rawBody.length > 0 && !String(req.headers['content-type'] ?? '').includes('octet-stream');
    const c: Call = { method: req.method ?? 'GET', path: req.url ?? '', body: json ? JSON.parse(rawBody.toString('utf8')) : undefined, rawBody, auth: req.headers.authorization, idempotencyKey: req.headers['idempotency-key'] as string | undefined };
    calls.push(c);
    const r = responder(c);
    if (r.delayMs) await new Promise((resolve) => setTimeout(resolve, r.delayMs));
    // Like the real file stream, a whole-file body carries its Content-Length.
    const length = Buffer.isBuffer(r.raw) && !r.hold ? { 'content-length': String(r.raw.length) } : {};
    res.writeHead(r.status, { 'content-type': r.contentType ?? 'application/json', ...length });
    if (r.reset) {
      req.socket.destroy();
      return;
    }
    if (r.cutAt !== undefined && Buffer.isBuffer(r.raw)) {
      // Promise the whole body, send part of it, then drop the connection.
      res.write(r.raw.subarray(0, r.cutAt), () => res.destroy());
      return;
    }
    if (r.hold) {
      const entry = { closed: false };
      held.push(entry);
      res.on('close', () => { entry.closed = true; });
      res.write(r.raw ?? '');
      return;
    }
    res.end(r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => { calls = []; held = []; });
afterEach(() => { vi.useRealTimers(); });

const live = { session_id: 's_1', state: 'live', created_at: '2026-12-01T00:00:00Z' };
const provider = (extra: Record<string, unknown> = {}) => inis({ apiKey: 'test-key', baseUrl, ...extra });

/** Answers a create and then an exec with the given result. */
function sessionThenExec(exec: Record<string, unknown> = { stdout: 'ok\n', stderr: '', exit_code: 0 }) {
  responder = (c) => {
    if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
    if (c.path === '/v1/sessions/s_1/exec') return { status: 200, body: exec };
    if (c.path.startsWith('/v1/sessions/s_1')) return { status: 200, body: live };
    return { status: 404, body: { error: 'not_found' } };
  };
}

describe('create', () => {
  it('sends nothing but what was asked for, with bearer auth', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    expect(sb.instanceId).toBe('s_1');
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions', body: {}, auth: 'Bearer test-key' });
    expect(calls).toHaveLength(1);
  });

  it('waits for a creating session with a long-poll, not a fixed sleep (@inis-run/sdk 0.8.1)', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: { ...live, state: 'creating' } };
      return { status: 200, body: live };
    };
    const started = Date.now();
    await provider().sandbox.create();
    expect(calls[1]).toMatchObject({ method: 'GET', path: '/v1/sessions/s_1?wait_ms=2000' });
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('maps template, env, metadata, lifetime and name prefix', async () => {
    sessionThenExec();
    await provider({ namePrefix: 'bench-' }).sandbox.create({
      templateId: 'python-3.13', envs: { A: '1' }, metadata: { team: 'x', n: 2 }, timeout: 600_000,
    });
    const body = calls[0].body!;
    expect(body).toMatchObject({ template: 'python-3.13', env: { A: '1' }, labels: { team: 'x', n: '2' }, max_lifetime_ms: 600_000 });
    expect(String(body.name)).toMatch(/^bench-/);
  });

  it('sets no lifetime unless the caller asks for one, and refuses one past 24 hours', async () => {
    sessionThenExec();
    await provider().sandbox.create();
    await provider().sandbox.create({ timeout: 24 * 3600_000 });
    await expect(provider().sandbox.create({ timeout: 24 * 3600_000 + 1 })).rejects.toMatchObject({ name: 'InstanceLifetimeError', code: 'exceeds' });
    expect(calls.map((c) => c.body!.max_lifetime_ms)).toEqual([undefined, 24 * 3600_000]);
  });

  it('declares the 24-hour continuous-live backstop as its maximum, with no default', () => {
    expect(provider().sandbox.lifetime).toEqual({
      maxMs: 24 * 3600_000, maxMsByPlan: { trial: 6 * 3600_000, verified: 24 * 3600_000 }, extendable: false,
    });
  });

  it('pauses and resumes the session', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    await sb.pause!().catch(() => {});
    await sb.resume!().catch(() => {});
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^POST \/v1\/sessions\/s_1\/pause/),
      expect.stringMatching(/^POST \/v1\/sessions\/s_1\/resume/),
    ]));
  });

  it('maps a standard size class to exact vCPU and memory', async () => {
    sessionThenExec();
    await provider().sandbox.create({ sizeClass: 'xl' });
    expect(calls[0].body).toMatchObject({ vcpus: 8, mem_mb: 16384 });
    expect(calls[0].body!.size).toBeUndefined();
  });

  it('mounts one volume as /workspace with no extra request', async () => {
    sessionThenExec();
    await provider().sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/workspace' }] });
    expect(calls[0].body).toMatchObject({ volume_id: 'vol_1' });
    expect(calls).toHaveLength(1);
  });

  it('bind-mounts the volume at any other mount path', async () => {
    sessionThenExec();
    await provider().sandbox.create({ volumes: [{ volume: { id: 'vol_1' }, mountPath: '/mnt/bench-volume' }] });
    expect(calls[0].body).toMatchObject({ volume_id: 'vol_1' });
    expect(calls[1].path).toBe('/v1/sessions/s_1/exec');
    expect(calls[1].body!.command!.join(' ')).toContain("sudo -n mount --bind /workspace '/mnt/bench-volume'");
  });

  it('destroys the session when the bind mount fails', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/exec') return { status: 200, body: { stdout: '', stderr: 'sudo: a password is required', exit_code: 1 } };
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 200, body: live };
    };
    await expect(provider().sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/data' }] })).rejects.toThrow(/\/data.*password/);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_1')).toBe(true);
  });

  it('refuses read-only, several volumes, a name, a path under /workspace and a checkpoint with a volume', async () => {
    sessionThenExec();
    const p = provider();
    await expect(p.sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/data', readOnly: true }] })).rejects.toThrow(/readOnly/);
    await expect(p.sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/a' }, { volume: 'vol_2', mountPath: '/b' }] })).rejects.toThrow(/one volume/);
    await expect(p.sandbox.create({ volumes: [{ volume: 'my-volume', mountPath: '/data' }] })).rejects.toThrow(/by id/);
    await expect(p.sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/workspace/data' }] })).rejects.toThrow(/cannot be inside it/);
    await expect(p.sandbox.create({ snapshotId: 'ckpt_1', volumes: [{ volume: 'vol_1', mountPath: '/workspace' }] })).rejects.toThrow(/cannot take a volume/);
    expect(calls).toHaveLength(0);
  });

  it('fails at once on a volume a live session holds, without core retrying it', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 409, body: { error: 'volume "vol_1" is currently in use (attached or being attached elsewhere); retry', code: 'volume_in_use' } };
      if (c.path === '/v1/volumes/vol_1') return { status: 200, body: { id: 'vol_1', size_gb: 1, created_at: '2026-12-01T00:00:00Z', attached: true, session_id: 's_9' } };
      return { status: 404, body: {} };
    };
    const started = Date.now();
    const error = await provider().sandbox.create({ volumes: [{ volume: 'vol_1', mountPath: '/workspace' }] }).catch((e) => e);
    expect(error).toMatchObject({ volumeHeld: true, status: 409, code: 'volume_in_use' });
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error);
    expect(String(error.message)).toMatch(/in use/);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('refuses an image', async () => {
    sessionThenExec();
    await expect(provider().sandbox.create({ image: 'node:22' })).rejects.toThrow(/template\.create/);
    expect(calls).toHaveLength(0);
  });

  it('starts a session from a checkpoint, forwarding name, labels and lifetime', async () => {
    responder = (c) => c.path === '/v1/checkpoints/ckpt_1/sessions'
      ? { status: 200, body: { session_id: 's_2', state: 'creating' } }
      : c.path === '/v1/sessions/s_2' ? { status: 200, body: { session_id: 's_2', state: 'live' } } : { status: 404, body: {} };
    const sb = await provider().sandbox.create({ snapshotId: 'ckpt_1', name: 'copy', metadata: { team: 'x' }, timeout: 600_000 });
    expect(sb.instanceId).toBe('s_2');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    expect(calls[0].body).toEqual({ name: 'copy', labels: { team: 'x' }, max_lifetime_ms: 600_000 });
  });

  it('refuses options a checkpoint session cannot take, before any request', async () => {
    const p = provider();
    await expect(p.sandbox.create({ snapshotId: 'ckpt_1', envs: { A: '1' } })).rejects.toThrow(/cannot take envs/);
    await expect(p.sandbox.create({ snapshotId: 'ckpt_1', templateId: 'node-24' })).rejects.toThrow(/cannot take templateId/);
    await expect(p.sandbox.create({ snapshotId: 'ckpt_1', vcpus: 2, memMb: 4096 } as never)).rejects.toThrow(/cannot take a size/);
    await expect(provider({ egressPolicy: { mode: 'deny' } }).sandbox.create({ snapshotId: 'ckpt_1' })).rejects.toThrow(/cannot take egressPolicy/);
    expect(calls).toHaveLength(0);
  });

  it('does not replay a create the API refused with a 4xx', async () => {
    responder = () => ({ status: 400, body: { error: 'bad template', code: 'invalid_request' } });
    await expect(provider().sandbox.create({ templateId: 'nope' })).rejects.toThrow(/bad template/);
    expect(calls).toHaveLength(1);
  });

  it('replays a create that hit a 5xx, to find and destroy what it may have made', async () => {
    let posts = 0;
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') {
        posts += 1;
        return posts === 1 ? { status: 502, body: { error: 'bad gateway' } } : { status: 200, body: { session_id: 's_orphan', state: 'creating' } };
      }
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 404, body: {} };
    };
    await expect(provider().sandbox.create()).rejects.toThrow(/Failed to create/);
    expect(posts).toBe(2);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_orphan')).toBe(true);
  });

  it('sends inis.run egress policy from the config', async () => {
    sessionThenExec();
    await provider({ egressPolicy: { mode: 'deny', allow: ['api.openai.com'] } }).sandbox.create();
    expect(calls[0].body).toMatchObject({ egress: { mode: 'deny', allow: ['api.openai.com'] } });
  });

  it('destroys a session that fails while starting', async () => {
    const keys: (string | undefined)[] = [];
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') {
        keys.push(c.idempotencyKey);
        return { status: 200, body: { session_id: 's_bad', state: 'creating' } };
      }
      if (c.method === 'GET' && c.path.startsWith('/v1/sessions/s_bad')) return { status: 200, body: { session_id: 's_bad', state: 'failed' } };
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 404, body: {} };
    };
    await expect(provider().sandbox.create()).rejects.toThrow(/Failed to create/);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_bad')).toBe(true);
    // The replay that finds the session reuses the first create's key.
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('destroys a session from a checkpoint that fails while starting', async () => {
    responder = (c) => {
      if (c.path === '/v1/checkpoints/ckpt_1/sessions') return { status: 200, body: { session_id: 's_bad', state: 'creating' } };
      if (c.method === 'GET' && c.path === '/v1/sessions/s_bad') return { status: 200, body: { session_id: 's_bad', state: 'failed' } };
      if (c.method === 'DELETE') return { status: 204 };
      return { status: 404, body: {} };
    };
    await expect(provider().sandbox.create({ snapshotId: 'ckpt_1' })).rejects.toThrow(/failed/);
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/v1/sessions/s_bad')).toBe(true);
  });

  it('explains a missing key', async () => {
    const saved = process.env.INIS_API_KEY;
    delete process.env.INIS_API_KEY;
    try {
      await expect(inis({ baseUrl }).sandbox.create()).rejects.toThrow(/INIS_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.INIS_API_KEY = saved;
    }
  });
});

describe('runCommand', () => {
  it('puts env and cwd in the script, since exec only takes a cwd under /workspace', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    const result = await sb.runCommand('pwd', { cwd: '/tmp', env: { GREETING: "it's" }, timeout: 60_000 });
    expect(result).toMatchObject({ stdout: 'ok\n', exitCode: 0 });
    const exec = calls.find((c) => c.path.endsWith('/exec'))!;
    expect(exec.body!.command).toEqual(['bash', '-lc', `cd '/tmp' && { export GREETING='it'\\''s'; pwd\n}`]);
    expect(exec.body!.cwd).toBeUndefined();
  });

  it('runs commands as root through sudo with runAsRoot, streamed or not', async () => {
    sessionThenExec();
    const sb = await provider({ runAsRoot: true }).sandbox.create();
    await sb.runCommand('id -u', { cwd: '/tmp', timeout: 60_000 });
    const exec = calls.find((c) => c.path.endsWith('/exec'))!;
    expect(exec.body!.command).toEqual(['bash', '-lc', `${ROOT_PATH}sudo -n -H env "PATH=$p" bash -c 'cd '\\''/tmp'\\'' && { id -u\n}'`]);
    sessionThenStream(sse([['exit', '{"exit_code":0}']]));
    calls = [];
    const streamed = await provider({ runAsRoot: true }).sandbox.create();
    await streamed.runCommand('id -u', { onStdout: () => {}, timeout: 60_000 });
    expect(calls.find((c) => c.path.includes('/exec'))!.body!.command).toEqual(['bash', '-lc', `${ROOT_PATH}sudo -n -H env "PATH=$p" bash -c 'id -u'`]);
  });

  it('runs commands as the sandbox user by default', async () => {
    sessionThenExec();
    const sb = await provider().sandbox.create();
    await sb.runCommand('id -u', { timeout: 60_000 });
    expect(calls.find((c) => c.path.endsWith('/exec'))!.body!.command).toEqual(['bash', '-lc', 'id -u']);
  });

  it('reports the lifetime set at create', async () => {
    responder = (c) => c.method === 'POST' ? { status: 200, body: live } : { status: 200, body: { ...live, max_lifetime_ms: 600_000 } };
    const sb = await provider().sandbox.create({ timeout: 600_000 });
    expect((await sb.getInfo()).timeout).toBe(600_000);
  });

  it('holds the exec request open past its timeout, whatever the request timeout', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/exec') return { status: 200, body: { stdout: 'slow\n', stderr: '', exit_code: 0 }, delayMs: 400 };
      return { status: 200, body: live };
    };
    // A request timeout shorter than the command: the exec request must still wait for it.
    const sb = await provider({ requestTimeoutMs: 150 }).sandbox.create();
    expect(await sb.runCommand('sleep 0.3; echo slow', { timeout: 3_600_000 })).toMatchObject({ stdout: 'slow\n', exitCode: 0 });
    expect(calls.find((c) => c.path.endsWith('/exec'))!.body!.timeout_ms).toBe(3_600_000);
  });

  it('runs a command with no timeout (or 0) as a shell job, not one exec stopped at 1 hour', async () => {
    // Not a shell-tier reply, so the job start fails; only the route matters here.
    sessionThenExec();
    const sb = await provider().sandbox.create();
    await expect(sb.runCommand('x')).rejects.toThrow();
    await expect(sb.runCommand('x', { timeout: 0 })).rejects.toThrow();
    await expect(sb.runCommand('x', { onStdout: () => {} })).rejects.toThrow();
    const execs = calls.filter((c) => c.path.includes('/exec'));
    expect(execs).toHaveLength(3);
    expect(execs.every((c) => !c.path.includes('stream') && c.body!.command!.join(' ') !== 'bash -lc x' && c.body!.timeout_ms! < 3_600_000)).toBe(true);
  });

  it('runs a command with a timeout past 1 hour as a shell job, not one capped exec', async () => {
    sessionThenExec({ stdout: '', stderr: '', exit_code: 1 });
    const sb = await provider().sandbox.create();
    await sb.runCommand('x', { timeout: 7_200_000 }).catch(() => {});
    const execs = calls.filter((c) => c.path.endsWith('/exec'));
    expect(execs.length).toBeGreaterThan(0);
    expect(execs.map((c) => c.body!.timeout_ms)).not.toContain(7_200_000);
    expect(execs[0].body!.command!.join(' ')).not.toMatch(/^bash -lc x$/);
  });

  it('uses commandTimeoutMs from the config for commands without a timeout', async () => {
    sessionThenExec();
    const sb = await provider({ commandTimeoutMs: 120_000 }).sandbox.create();
    await sb.runCommand('x');
    await sb.runCommand('x', { timeout: 5000 });
    expect(calls.filter((c) => c.path.endsWith('/exec')).map((c) => c.body!.timeout_ms)).toEqual([120_000, 5000]);
  });

  it('refuses a commandTimeoutMs outside 1ms to 1 hour before creating anything', async () => {
    sessionThenExec();
    await expect(provider({ commandTimeoutMs: 0 }).sandbox.create()).rejects.toThrow(/commandTimeoutMs/);
    await expect(provider({ commandTimeoutMs: 3_600_001 }).sandbox.create()).rejects.toThrow(/commandTimeoutMs/);
    expect(calls).toHaveLength(0);
  });

  it('reports a timed-out command as exit code 124', async () => {
    sessionThenExec({ stdout: '', stderr: '', exit_code: -1, timed_out: true });
    const sb = await provider().sandbox.create();
    expect((await sb.runCommand('sleep 5', { timeout: 100 })).exitCode).toBe(124);
    expect(calls.find((c) => c.path.endsWith('/exec'))!.body!.timeout_ms).toBe(100);
  });

  it('decodes base64 output', async () => {
    sessionThenExec({ stdout: Buffer.from('héllo').toString('base64'), stdout_encoding: 'base64', stderr: '', exit_code: 3 });
    const sb = await provider().sandbox.create();
    expect(await sb.runCommand('x', { timeout: 60_000 })).toMatchObject({ stdout: 'héllo', exitCode: 3 });
  });
});

/** A server-sent event stream as the exec API sends it: output base64-encoded, exit as JSON. */
function sse(events: [string, string][]): string {
  return events.map(([event, data]) => `event: ${event}\ndata: ${data}\n\n`).join('');
}
const b64 = (text: string) => Buffer.from(text).toString('base64');

function sessionThenStream(raw: string) {
  responder = (c) => {
    if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
    if (c.path === '/v1/sessions/s_1/exec?stream=true') return { status: 200, raw, contentType: 'text/event-stream' };
    return { status: 200, body: live };
  };
}

describe('streamCommand', () => {
  it('streams stdout and stderr and reports the exit code', async () => {
    sessionThenStream(sse([['stdout', b64('one\n')], ['stderr', b64('warn\n')], ['stdout', b64('two\n')], ['exit', '{"exit_code":3}']]));
    const sb = await provider().sandbox.create();
    const out: string[] = [];
    const err: string[] = [];
    const result = await sb.runCommand('x', { timeout: 60_000, onStdout: (d) => out.push(d), onStderr: (d) => err.push(d) });
    expect(result).toMatchObject({ stdout: 'one\ntwo\n', stderr: 'warn\n', exitCode: 3 });
    expect(out).toEqual(['one\n', 'two\n']);
    expect(err).toEqual(['warn\n']);
    expect(calls.find((c) => c.path.includes('/exec'))!.body!.timeout_ms).toBe(60_000);
  });

  it('reports an exit with no exit code as a failure', async () => {
    sessionThenStream(sse([['stdout', b64('partial')], ['exit', '{}']]));
    const sb = await provider().sandbox.create();
    expect((await sb.runCommand('x', { onStdout: () => {}, timeout: 60_000 })).exitCode).toBe(-1);
  });

  it('gives up on a stream that never exits with exit code 124, and closes its request', async () => {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/exec?stream=true') {
        return { status: 200, raw: sse([['stdout', b64('started\n')]]), contentType: 'text/event-stream', hold: true };
      }
      return { status: 200, body: live };
    };
    const sb = await provider().sandbox.create();
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const out: string[] = [];
    const result = sb.runCommand('sleep infinity', { timeout: 1000, onStdout: (d) => out.push(d) });
    const settled = result.then((r) => r.exitCode, (e: Error) => e.message);
    // Let real I/O through; fake time moves 1ms a step, so undici's own timers still run.
    for (let i = 0; i < 300 && out.length === 0; i++) {
      await new Promise((r) => realSetTimeout(r, 10));
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(out).toEqual(['started\n']);
    await vi.advanceTimersByTimeAsync(1000 + 30_000);
    vi.useRealTimers();
    expect(await settled).toBe(124);
    await vi.waitFor(() => expect(held[0]?.closed).toBe(true), { timeout: 2000 });
  });

  it('streams over one exec with commandTimeoutMs when no timeout is given', async () => {
    sessionThenStream(sse([['exit', '{"exit_code":0}']]));
    const sb = await provider({ commandTimeoutMs: 120_000 }).sandbox.create();
    await sb.runCommand('x', { onStdout: () => {}, timeout: 0 });
    expect(calls.find((c) => c.path.includes('/exec'))!.body!.timeout_ms).toBe(120_000);
  });

  it('reports a timed-out stream as exit code 124', async () => {
    sessionThenStream(sse([['exit', '{"exit_code":-1,"timed_out":true}']]));
    const sb = await provider().sandbox.create();
    expect((await sb.runCommand('x', { onStdout: () => {}, timeout: 100 })).exitCode).toBe(124);
  });
});

describe('getUrl', () => {
  function exposing(previewUrl: string, ingressToken?: string) {
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/expose') {
        return { status: 200, body: { session_id: 's_1', port: c.body!.port, preview_url: previewUrl, ingress_token: ingressToken } };
      }
      return { status: 200, body: live };
    };
  }

  it('exposes a public port by default', async () => {
    exposing('https://3000-s_1.ams1.sb.inis.run/');
    const sb = await provider().sandbox.create();
    expect(await sb.getUrl({ port: 3000 })).toBe('https://3000-s_1.ams1.sb.inis.run');
    expect(calls.find((c) => c.path.endsWith('/expose'))!.body).toEqual({ port: 3000, visibility: 'public' });
  });

  it('puts the ingress token in a private URL', async () => {
    exposing('https://3000-s_1.ams1.sb.inis.run/', 'tok_abc');
    const sb = await provider().sandbox.create();
    expect(await sb.getUrl({ port: 3000, public: false })).toBe('https://3000-s_1.ams1.sb.inis.run/?t=tok_abc');
    expect(calls.find((c) => c.path.endsWith('/expose'))!.body).toEqual({ port: 3000, visibility: 'token' });
  });

  it('keeps a private URL that already carries the token', async () => {
    exposing('https://3000-s_1.ams1.sb.inis.run/?t=tok_abc', 'tok_abc');
    const sb = await provider().sandbox.create();
    expect(await sb.getUrl({ port: 3000, public: false })).toBe('https://3000-s_1.ams1.sb.inis.run/?t=tok_abc');
  });
});

describe('filesystem', () => {
  /** A fake file API: files by path, plus errors forced per path. */
  let store: Map<string, Buffer>;
  let refuse: Map<string, Reply>;
  let streamSha: string | undefined;
  let splitFails: boolean;
  /** Paths (files and directories) owned by root, as a runAsRoot command would leave them. */
  let rootOwned: Set<string>;
  /** Symlinks (path to destination) and file modes in the fake session. */
  let symlinks: Map<string, string>;
  let modes: Map<string, string>;

  beforeEach(() => {
    splitFails = false;
    rootOwned = new Set();
    symlinks = new Map();
    modes = new Map();
    store = new Map();
    refuse = new Map();
    streamSha = undefined;
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/sessions') return { status: 200, body: live };
      if (c.path === '/v1/sessions/s_1/exec') {
        const script = String(c.body!.command![2]);
        const args = (text: string) => [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]);
        // Large transfers: joining uploaded parts, splitting a file to read, removing parts.
        // `sudo -n sh -c '<script>'` runs the inner script as root.
        const sudo = /^sudo -n sh -c '(.*)'$/s.exec(script);
        const asRoot = Boolean(sudo);
        const inner = sudo ? sudo[1].replace(/'\\''/g, "'") : script;
        const ok = { status: 200, body: { stdout: '', stderr: '', exit_code: 0 } };
        const denied = (what: string) => ({ status: 200, body: { stdout: '', stderr: `bash: ${what}: Permission denied`, exit_code: 1 } });
        // The sandbox user cannot create or truncate files in a root-owned directory, nor write a root-owned file; it can rename over one.
        const canCreate = (file: string) => asRoot || !rootOwned.has(file.slice(0, file.lastIndexOf('/')));
        const canWrite = (file: string) => canCreate(file) && (asRoot || !rootOwned.has(file));
        // realpath -m: follow symlinks to the file they name.
        const realpath = (file: string) => { let f = file; while (symlinks.has(f)) f = symlinks.get(f)!; return f; };
        const resolved = /^t=\$\(realpath -m -- ('[^']*')\) && j="\$\(dirname -- "\$t"\)\/([^"]*)"(.*)$/s.exec(inner);
        const join = resolved && /^ && cat -- (.*) > "\$j" && \{ chmod --reference="\$t" "\$j" 2>\/dev\/null; mv -f -- "\$j" "\$t"; \} && rm -f -- (.*)$/.exec(resolved[3]);
        if (resolved && join) {
          const target = realpath(args(resolved[1])[0]);
          const tmp = `${target.slice(0, target.lastIndexOf('/'))}/${resolved[2]}`;
          if (!canWrite(tmp)) return denied(tmp);
          if (!canCreate(target)) return denied(target);
          store.set(target, Buffer.concat(args(join[1]).map((q) => store.get(q)!)));
          // The temp file was created 644, then took the target's mode.
          modes.set(target, modes.get(target) ?? '644');
          rootOwned.delete(target);
          for (const q of args(join[2])) store.delete(q);
          return ok;
        }
        const cleanupScript = resolved && /^; rm -f -- (.*) "\$j"$/.exec(resolved[3]);
        if (resolved && cleanupScript) {
          for (const q of args(cleanupScript[1])) if (canCreate(q)) store.delete(q);
          return ok;
        }
        const directJoin = /^cat -- (.*) > ('[^']*') && rm -f -- (.*)$/.exec(inner);
        if (directJoin) {
          const [target] = args(directJoin[2]);
          if (!canWrite(target)) return denied(target);
          store.set(target, Buffer.concat(args(directJoin[1]).map((q) => store.get(q)!)));
          for (const q of args(directJoin[3])) store.delete(q);
          return ok;
        }
        const rmScript = /^rm -f -- (.*)$/.exec(inner);
        if (rmScript) {
          // The sandbox user cannot remove files from a root-owned directory.
          for (const q of args(rmScript[1])) for (const k of [...store.keys()]) if ((k === q || (rmScript[1].endsWith('*') && k.startsWith(q))) && canCreate(k)) store.delete(k);
          return ok;
        }
        const split = /^tail -c \+(\d+) -- ('[^']*') \| split -b (\d+) -d -a 3 - ('[^']*')$/.exec(script);
        if (split) {
          if (splitFails) return { status: 200, body: { stdout: '', stderr: 'split: read-only file system', exit_code: 1 } };
          const rest = store.get(args(split[2])[0])!.subarray(Number(split[1]) - 1);
          const size = Number(split[3]);
          for (let i = 0; i * size < rest.length; i++) store.set(`${args(split[4])[0]}${String(i).padStart(3, '0')}`, rest.subarray(i * size, (i + 1) * size));
          return { status: 200, body: { stdout: '', stderr: '', exit_code: 0 } };
        }
        // The shell file layer reads files as base64.
        return { status: 200, body: { stdout: b64('from shell'), stderr: '', exit_code: 0 } };
      }
      const url = new URL(c.path, 'http://x');
      if (!url.pathname.startsWith('/v1/sessions/s_1/files')) return { status: 200, body: live };
      const path = url.searchParams.get('path') ?? (c.body?.path as string | undefined) ?? '';
      if (!path.startsWith('/workspace')) return { status: 400, body: { error: 'path must be under /workspace', code: 'bad_request' } };
      const refused = refuse.get(path);
      if (refused) return refused;
      if (url.pathname.endsWith('/files/stream') && c.method === 'PUT') {
        store.set(path, c.rawBody);
        return { status: 200, body: { path, bytes: c.rawBody.length, sha256: streamSha ?? createHash('sha256').update(c.rawBody).digest('hex') } };
      }
      if (url.pathname.endsWith('/files/stream') && c.method === 'GET') {
        const file = store.get(path);
        return file ? { status: 200, raw: file, contentType: 'application/octet-stream' } : { status: 404, body: { error: 'no such file', code: 'not_found' } };
      }
      if (c.method === 'DELETE') {
        // The file API runs as root: it removes anything.
        store.delete(path);
        return { status: 200, body: { ok: true } };
      }
      if (c.method === 'PUT') {
        if (c.rawBody.length > 8392704) return { status: 400, body: { error: 'request body exceeds 8392704 bytes', code: 'payload_too_large' } };
        store.set(path, Buffer.from(String(c.body!.content)));
        return { status: 200, body: { ok: true } };
      }
      if (c.method === 'GET') {
        const file = store.get(path);
        if (file && file.length > 4 * 1024 * 1024) return { status: 400, body: { error: 'file exceeds 4194304 bytes', code: 'payload_too_large' } };
        return file ? { status: 200, body: { content: file.toString('utf8') } } : { status: 404, body: { error: 'no such file', code: 'not_found' } };
      }
      return { status: 200, body: { ok: true } };
    };
  });

  const execs = () => calls.filter((c) => c.path.endsWith('/exec'));

  it('uses the file API under /workspace and the shell elsewhere', async () => {
    const sb = await provider().sandbox.create();
    await sb.filesystem.writeFile('/workspace/a.txt', 'hi');
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', path: '/v1/sessions/s_1/files', body: { path: '/workspace/a.txt', content: 'hi' } });
    expect(await sb.filesystem.readFile('/workspace/a.txt')).toBe('hi');
    expect(calls.at(-1)).toMatchObject({ method: 'GET', path: '/v1/sessions/s_1/files/stream?path=%2Fworkspace%2Fa.txt' });
    calls = [];
    expect(await sb.filesystem.readFile('/etc/hostname')).toBe('from shell');
    expect(calls.some((c) => c.path.includes('/files'))).toBe(false);
    expect(execs()[0].body!.command![2]).toContain('/etc/hostname');
  });

  it('resolves relative paths against /workspace', async () => {
    const sb = await provider().sandbox.create();
    await sb.filesystem.mkdir('data');
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/v1/sessions/s_1/files/mkdir', body: { path: '/workspace/data' } });
    await sb.filesystem.writeFile('data/notes.txt', 'x');
    expect(calls.at(-1)!.body).toMatchObject({ path: '/workspace/data/notes.txt' });
    expect(await sb.filesystem.readFile('./data/../data/notes.txt')).toBe('x');
    await sb.filesystem.remove('data/notes.txt');
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/sessions/s_1/files?path=%2Fworkspace%2Fdata%2Fnotes.txt&recursive=true' });
    await sb.filesystem.exists('data');
    expect(execs().at(-1)!.body!.command![2]).toContain('/workspace/data');
  });

  it('falls back to the shell for a path the file API will not serve', async () => {
    refuse.set('/workspace/link', { status: 400, body: { error: 'symlinks not allowed', code: 'bad_request' } });
    const sb = await provider().sandbox.create();
    expect(await sb.filesystem.readFile('/workspace/link')).toBe('from shell');
    expect(execs()[0].body!.command![2]).toContain('/workspace/link');
  });

  it('does not fall back to the shell on other 400s', async () => {
    refuse.set('/workspace/bad', { status: 400, body: { error: 'invalid path', code: 'bad_request' } });
    const sb = await provider().sandbox.create();
    await expect(sb.filesystem.readFile('/workspace/bad')).rejects.toThrow(/Failed to read \/workspace\/bad: 400: invalid path/);
    expect(execs()).toHaveLength(0);
  });

  it('round-trips a 16 MiB file byte for byte through the streaming endpoint', async () => {
    const sb = await provider().sandbox.create();
    const unit = 'héllo wörld ✓ "quoted"\n\\ \u0000\t';
    const content = unit.repeat(Math.ceil((16 * 1024 * 1024) / Buffer.byteLength(unit)));
    await sb.filesystem.writeFile('big.txt', content);
    const put = calls.at(-1)!;
    expect(put).toMatchObject({ method: 'PUT', path: '/v1/sessions/s_1/files/stream?path=%2Fworkspace%2Fbig.txt' });
    expect(put.rawBody.equals(Buffer.from(content, 'utf8'))).toBe(true);
    const back = await sb.filesystem.readFile('big.txt');
    expect(back.length).toBe(content.length);
    expect(back === content).toBe(true);
  });

  const large = () => {
    const unit = 'abc✓\n"';
    return unit.repeat(Math.ceil((40 * 1024 * 1024) / Buffer.byteLength(unit)));
  };
  const streamPuts = () => calls.filter((c) => c.method === 'PUT' && c.path.includes('/files/stream'));
  const streamGets = () => calls.filter((c) => c.method === 'GET' && c.path.includes('/files/stream'));

  it('writes a large file as four parallel parts joined in the session, leaving no parts behind', async () => {
    const sb = await provider().sandbox.create();
    const content = large();
    calls = [];
    await sb.filesystem.writeFile('big.txt', content);
    expect(streamPuts()).toHaveLength(4);
    expect(streamPuts().every((c) => decodeURIComponent(c.path).includes('/workspace/.csdk-'))).toBe(true);
    expect(execs()).toHaveLength(1);
    expect(store.get('/workspace/big.txt')!.equals(Buffer.from(content))).toBe(true);
    expect([...store.keys()]).toEqual(['/workspace/big.txt']);
  });

  it('does not stringify a large file to decide how to send it', async () => {
    const sb = await provider().sandbox.create();
    const content = 'x'.repeat(2 * 1024 * 1024);
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      await sb.filesystem.writeFile('two.txt', content);
      const stringified = spy.mock.calls.some(([value]) => String((value as { content?: unknown } | null)?.content ?? '').length >= content.length);
      expect(stringified).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(streamPuts()).toHaveLength(1);
  });

  it('cleans up the parts when one does not arrive intact', async () => {
    streamSha = 'not-the-hash';
    const sb = await provider().sandbox.create();
    await expect(sb.filesystem.writeFile('big.txt', large())).rejects.toThrow(/part \d of 4.*did not arrive intact/);
    expect(calls.filter((c) => c.method === 'DELETE' && decodeURIComponent(c.path).includes('/workspace/.csdk-'))).toHaveLength(4);
    expect(store.size).toBe(0);
  });

  it('removes the parts only after every upload has settled, when one fails first', async () => {
    const sb = await provider().sandbox.create();
    let puts = 0;
    const inner = responder;
    responder = (c) => {
      if (c.method === 'PUT' && c.path.includes('/files/stream')) {
        // The first part fails at once; the others land late.
        if (puts++ === 0) return { status: 500, body: { error: 'disk on fire' } };
        setTimeout(() => inner(c), 250);
        return { status: 200, body: { bytes: c.rawBody.length, sha256: createHash('sha256').update(c.rawBody).digest('hex') }, delayMs: 300 };
      }
      return inner(c);
    };
    await expect(sb.filesystem.writeFile('big.txt', large())).rejects.toThrow(/disk on fire/);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(calls.filter((c) => c.method === 'DELETE' && decodeURIComponent(c.path).includes('/workspace/.csdk-'))).toHaveLength(4);
    expect(store.size).toBe(0);
  });

  it('writes a large file over a root-owned one by renaming, without root', async () => {
    rootOwned.add('/workspace/big.txt');
    store.set('/workspace/big.txt', Buffer.from('old'));
    const content = large();
    const sb = await provider().sandbox.create();
    await sb.filesystem.writeFile('big.txt', content);
    expect(execs().at(-1)!.body!.command![2]).toMatch(/^t=\$\(realpath -m -- '\/workspace\/big\.txt'\) && j="\$\(dirname -- "\$t"\)\/\.csdk-[^"]*joined" && cat -- .* > "\$j" && .*mv -f -- "\$j" "\$t"/);
    expect(store.get('/workspace/big.txt')!.equals(Buffer.from(content))).toBe(true);
    expect([...store.keys()]).toEqual(['/workspace/big.txt']);
  });

  it('keeps the mode of the file a large write replaces', async () => {
    store.set('/workspace/run.sh', Buffer.from('old'));
    modes.set('/workspace/run.sh', '755');
    const sb = await provider().sandbox.create();
    await sb.filesystem.writeFile('run.sh', large());
    expect(execs().at(-1)!.body!.command![2]).toContain('chmod --reference="$t" "$j"');
    expect(modes.get('/workspace/run.sh')).toBe('755');
  });

  it('writes a large file through a symlink to its destination', async () => {
    symlinks.set('/workspace/link.txt', '/workspace/data/real.txt');
    const content = large();
    const sb = await provider().sandbox.create();
    await sb.filesystem.writeFile('link.txt', content);
    expect(symlinks.get('/workspace/link.txt')).toBe('/workspace/data/real.txt');
    expect(store.has('/workspace/link.txt')).toBe(false);
    expect(store.get('/workspace/data/real.txt')!.equals(Buffer.from(content))).toBe(true);
  });

  it('joins as root in a root-owned directory only with runAsRoot, and cleans up otherwise', async () => {
    rootOwned.add('/workspace/rootdir');
    const content = large();
    await expect((await provider().sandbox.create()).filesystem.writeFile('rootdir/big.txt', content)).rejects.toThrow(/Permission denied/);
    // The parts landed (the file API writes as root) and are removed through it.
    expect(calls.filter((c) => c.method === 'DELETE' && decodeURIComponent(c.path).includes('/workspace/rootdir/.csdk-'))).toHaveLength(4);
    expect([...store.keys()]).toEqual([]);
    const sb = await provider({ runAsRoot: true }).sandbox.create();
    await sb.filesystem.writeFile('rootdir/big.txt', content);
    expect(execs().at(-1)!.body!.command![2]).toMatch(/^sudo -n sh -c /);
    expect(store.get('/workspace/rootdir/big.txt')!.equals(Buffer.from(content))).toBe(true);
    expect([...store.keys()]).toEqual(['/workspace/rootdir/big.txt']);
  });

  it('with runAsRoot, takes a permission error from the file API to the root shell', async () => {
    refuse.set('/workspace/root.txt', { status: 400, body: { error: 'open /workspace/root.txt: permission denied', code: 'bad_request' } });
    await expect((await provider().sandbox.create()).filesystem.readFile('/workspace/root.txt')).rejects.toThrow(/permission denied/);
    const sb = await provider({ runAsRoot: true }).sandbox.create();
    expect(await sb.filesystem.readFile('/workspace/root.txt')).toBe('from shell');
    expect(execs().at(-1)!.body!.command![2]).toMatch(/sudo -n -H env "PATH=\$p" bash -c /);
  });

  it('reads a large file in parallel parts, leaving no parts behind', async () => {
    const content = large();
    store.set('/workspace/big.txt', Buffer.from(content));
    const sb = await provider().sandbox.create();
    calls = [];
    const back = await sb.filesystem.readFile('big.txt');
    expect(back === content).toBe(true);
    expect(streamGets()).toHaveLength(4);
    expect([...store.keys()]).toEqual(['/workspace/big.txt']);
  });

  it('falls back to one stream when a part fails to read', async () => {
    const content = large();
    store.set('/workspace/big.txt', Buffer.from(content));
    const sb = await provider().sandbox.create();
    const inner = responder;
    responder = (c) => (c.method === 'GET' && decodeURIComponent(c.path).includes('.csdk-') && c.path.endsWith('001')
      ? { status: 502, body: { error: 'bad gateway' } }
      : inner(c));
    expect((await sb.filesystem.readFile('big.txt')) === content).toBe(true);
    expect([...store.keys()]).toEqual(['/workspace/big.txt']);
  });

  /** GETs of big.txt: the first is cut off after 1 MiB, later ones answer with `later`. */
  function cutFirstRead(later: (inner: Reply) => Reply) {
    const inner = responder;
    let reads = 0;
    responder = (c) => {
      const r = inner(c);
      if (c.method === 'GET' && c.path === '/v1/sessions/s_1/files/stream?path=%2Fworkspace%2Fbig.txt') {
        return reads++ === 0 ? { ...r, cutAt: 1024 * 1024 } : later(r);
      }
      return r;
    };
  }

  it('reads the whole file again when the split fails and the first stream is cut short', async () => {
    splitFails = true;
    const content = large();
    store.set('/workspace/big.txt', Buffer.from(content));
    const sb = await provider().sandbox.create();
    cutFirstRead((r) => r);
    expect((await sb.filesystem.readFile('big.txt')) === content).toBe(true);
  });

  it('fails a fallback read that still comes back short', async () => {
    const content = large();
    store.set('/workspace/big.txt', Buffer.from(content));
    const sb = await provider().sandbox.create();
    cutFirstRead((r) => ({ ...r, raw: (r.raw as Buffer).subarray(0, 10) }));
    const inner = responder;
    responder = (c) => (c.method === 'GET' && decodeURIComponent(c.path).includes('.csdk-') ? { status: 502, body: { error: 'bad gateway' } } : inner(c));
    await expect(sb.filesystem.readFile('big.txt')).rejects.toThrow(/came back short \(10 of \d+ bytes\)/);
  });

  it('reads a large file through one stream when the session cannot split it', async () => {
    splitFails = true;
    const content = large();
    store.set('/workspace/big.txt', Buffer.from(content));
    const sb = await provider().sandbox.create();
    calls = [];
    expect((await sb.filesystem.readFile('big.txt')) === content).toBe(true);
    expect(streamGets()).toHaveLength(1);
  });

  it('fails a streamed write that did not arrive intact', async () => {
    streamSha = 'not-the-hash';
    const sb = await provider().sandbox.create();
    await expect(sb.filesystem.writeFile('big.txt', 'x'.repeat(5 * 1024 * 1024))).rejects.toThrow(/did not arrive intact/);
  });

  it('reports a 404 as file not found', async () => {
    const sb = await provider().sandbox.create();
    await expect(sb.filesystem.readFile('/workspace/missing')).rejects.toThrow(/^File not found: \/workspace\/missing/);
  });

  it('does not call other read errors file not found', async () => {
    refuse.set('/workspace/a.txt', { status: 500, body: { error: 'disk on fire' } });
    const sb = await provider().sandbox.create();
    const error = await sb.filesystem.readFile('/workspace/a.txt').catch((e: Error) => e);
    expect(String(error)).toMatch(/Failed to read \/workspace\/a\.txt: 500: disk on fire/);
    expect(String(error)).not.toMatch(/not found/i);
  });
});

describe('buildScript', () => {
  it('quotes values and refuses bad names', () => {
    expect(buildScript('echo $A', { env: { A: "a'b" } })).toBe(`export A='a'\\''b'; echo $A`);
    expect(buildScript('ls', { cwd: '/my dir' })).toBe(`cd '/my dir' && { ls\n}`);
    expect(buildScript('sleep 1', { background: true })).toBe(`nohup bash -c 'sleep 1' > /dev/null 2>&1 &`);
    expect(() => buildScript('x', { env: { 'A;rm': '1' } })).toThrow(/Invalid environment variable name/);
    expect(buildScript('sleep 1', { background: true }, true)).toMatch(/^nohup bash -c 'p=\$PATH; .*sudo -n -H env "PATH=\$p" bash -c '\\''sleep 1'\\''' > \/dev\/null 2>&1 &$/);
  });

  it('adds the sbin directories to PATH for root commands, once', () => {
    // A stand-in sudo that drops its flags and runs the command.
    const dir = mkdtempSync(join(tmpdir(), 'csdk-sudo-'));
    try {
      writeFileSync(join(dir, 'sudo'), '#!/bin/sh\nshift 2\nexec "$@"\n', { mode: 0o755 });
      const run = (path: string) => execFileSync('/bin/bash', ['-c', buildScript('echo "$PATH"', {}, true)], { env: { PATH: path } }).toString().trim();
      expect(run(`${dir}:/usr/bin:/bin`)).toBe(`${dir}:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin`);
      expect(run(`${dir}:/usr/sbin:/usr/bin`)).toBe(`${dir}:/usr/sbin:/usr/bin:/usr/local/sbin:/sbin`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getById and destroy', () => {
  it('treats a missing or ended session as gone', async () => {
    responder = (c) => c.path === '/v1/sessions/s_gone' ? { status: 404, body: { error: 'not_found' } } : { status: 200, body: { session_id: 's_end', state: 'destroyed' } };
    expect(await provider().sandbox.getById('s_gone')).toBeNull();
    expect(await provider().sandbox.getById('s_end')).toBeNull();
  });

  it('ignores a 404 on destroy', async () => {
    responder = () => ({ status: 404, body: { error: 'not_found' } });
    await expect(provider().sandbox.destroy('s_gone')).resolves.toBeUndefined();
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/v1/sessions/s_gone' });
  });
});

describe('snapshots and templates', () => {
  it('checkpoints a session', async () => {
    responder = () => ({ status: 200, body: { checkpoint_id: 'ckpt_9', parent_session_id: 's_1', size_bytes: 10, created_at: '2026-12-01T00:00:00Z' } });
    const snap = await provider().snapshot.create('s_1', { name: 'clean', metadata: { team: 'x' } });
    expect(snap).toMatchObject({ id: 'ckpt_9', provider: 'inis', metadata: { sourceInstanceId: 's_1' } });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions/s_1/checkpoints' });
    expect(calls[0].body).toEqual({ name: 'clean', labels: { team: 'x' } });
  });

  it('lists checkpoints per session only', async () => {
    await expect(provider().snapshot.list()).rejects.toThrow(/instanceId/);
  });

  it('saves a session as a template, or imports an image', async () => {
    responder = () => ({ status: 200, body: { name: 'mine', kind: 'user', status: 'ready' } });
    expect(await provider().template.create({ name: 'mine', instanceId: 's_1' })).toMatchObject({ id: 'mine', kind: 'user' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/sessions/s_1/templates', body: { name: 'mine' } });
    await provider().template.create({ name: 'img', image: 'node:22' });
    expect(calls[1].method).toBe('POST');
    expect(JSON.stringify(calls[1].body)).toContain('node:22');
    await expect(provider().template.create({ name: 'x' })).rejects.toThrow(/instanceId/);
  });
});

describe('template import', () => {
  const saved = { ...IMPORT_WAIT };
  beforeEach(() => { IMPORT_WAIT.intervalMs = 5; IMPORT_WAIT.timeoutMs = 2_000; });
  afterEach(() => { Object.assign(IMPORT_WAIT, saved); });

  /** An import answered `queued`, then each list shows the next of `states`. */
  function importing(states: Record<string, unknown>[]) {
    let polls = 0;
    responder = (c) => {
      if (c.method === 'POST' && c.path === '/v1/templates') return { status: 200, body: { name: 'img', kind: 'user', status: 'queued', queue_position: 1 } };
      if (c.method === 'GET' && c.path === '/v1/templates') {
        const state = states[Math.min(polls++, states.length - 1)];
        return { status: 200, body: { templates: [{ name: 'other', status: 'ready' }, { name: 'img', kind: 'user', ...state }] } };
      }
      return { status: 404, body: {} };
    };
  }
  const lists = () => calls.filter((c) => c.method === 'GET' && c.path === '/v1/templates').length;

  it('waits until the import is ready', async () => {
    importing([{ status: 'queued' }, { status: 'building' }, { status: 'ready', source_image: 'node:22' }]);
    const t = await provider().template.create({ name: 'img', image: 'node:22', description: 'node' });
    expect(t).toMatchObject({ id: 'img', status: 'ready', sourceImage: 'node:22' });
    expect(calls[0].body).toEqual({ from_image: 'node:22', name: 'img', description: 'node' });
    expect(lists()).toBe(3);
  });

  it('keeps waiting through a failed poll', async () => {
    importing([{ status: 'building' }, { status: 'ready' }]);
    const inner = responder;
    let failures = 0;
    responder = (c) => (c.method === 'GET' && c.path === '/v1/templates' && failures++ < 2 ? { status: 503, body: { error: 'unavailable' } } : inner(c));
    expect(await provider().template.create({ name: 'img', image: 'node:22' })).toMatchObject({ status: 'ready' });
  });

  it('retries a dropped connection while polling', async () => {
    importing([{ status: 'building' }, { status: 'ready' }]);
    const inner = responder;
    let drops = 0;
    responder = (c) => (c.method === 'GET' && c.path === '/v1/templates' && drops++ < 1 ? { status: 200, reset: true } : inner(c));
    expect(await provider().template.create({ name: 'img', image: 'node:22' })).toMatchObject({ status: 'ready' });
  });

  it('does not retry an error that is not the API or the network', async () => {
    importing([{ status: 'building' }]);
    const inner = responder;
    responder = (c) => (c.method === 'GET' && c.path === '/v1/templates' ? { status: 200, raw: '{not json', contentType: 'application/json' } : inner(c));
    await expect(provider().template.create({ name: 'img', image: 'node:22' })).rejects.toThrow(SyntaxError);
    expect(lists()).toBe(1);
  });

  it('treats Node and Bun network errors as retryable, and nothing else', () => {
    const coded = (code: string, ctor: ErrorConstructor = Error) => Object.assign(new ctor('x'), { code });
    for (const code of ['ConnectionRefused', 'ECONNRESET', 'ETIMEDOUT', 'FailedToOpenSocket']) expect(retryablePoll(coded(code))).toBe(true);
    expect(retryablePoll(Object.assign(new TypeError('fetch failed'), { cause: coded('UND_ERR_SOCKET') }))).toBe(true);
    expect(retryablePoll(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
    expect(retryablePoll(coded('ERR_INVALID_ARG_TYPE', TypeError))).toBe(false);
  });

  it('throws the build error of a failed import', async () => {
    importing([{ status: 'building' }, { status: 'failed', build_error: 'manifest unknown' }]);
    await expect(provider().template.create({ name: 'img', image: 'nope:1' })).rejects.toThrow(/img failed to import: manifest unknown/);
  });

  it('gives up on an import that never finishes', async () => {
    IMPORT_WAIT.timeoutMs = 50;
    importing([{ status: 'building' }]);
    await expect(provider().template.create({ name: 'img', image: 'node:22' })).rejects.toThrow(/still building after/);
  });

  it('returns the queued import with wait: false', async () => {
    importing([{ status: 'ready' }]);
    expect(await provider().template.create({ name: 'img', image: 'node:22', wait: false })).toMatchObject({ status: 'queued' });
    expect(lists()).toBe(0);
  });

  it.each([
    [501, 'image import is disabled', /not enabled on this inis\.run deployment/],
    [409, 'template exists', /img already exists or is being imported/],
    [429, 'build queue full', /build queue is full; try again later/],
  ])('explains a %i', async (status, answer, expected) => {
    responder = () => ({ status, body: { error: answer } });
    const error = await provider().template.create({ name: 'img', image: 'node:22' }).catch((e: Error) => e) as Error;
    expect(error.message).toMatch(expected);
    expect(error).toMatchObject({ status });
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error);
  });
});

describe('sizes', () => {
  it('maps xs through xl exactly and refuses 2xl and 3xl', () => {
    const sizes = provider().sizes!;
    expect(sizes.resolve('xs')).toMatchObject({ status: 'supported', nativeOptions: { vcpus: 1, memMb: 1024 } });
    expect(sizes.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { vcpus: 2, memMb: 4096 } });
    expect(sizes.resolve('xl')).toMatchObject({ status: 'supported', nativeOptions: { vcpus: 8, memMb: 16384 } });
    expect(sizes.resolve('2xl').status).toBe('unsupported');
    expect(sizes.resolve('md', { snapshotId: 'ckpt_1' }).status).toBe('unsupported');
    expect(() => sizes.resolve('md', { vcpus: 2 })).toThrow(/cannot combine/);
  });
});

describe('volume', () => {
  const vol = { id: 'vol_1', size_gb: 2, created_at: '2026-12-01T00:00:00Z', attached: false };

  it('creates a volume, rounding sizeBytes up to whole GiB', async () => {
    responder = () => ({ status: 200, body: vol });
    const v = await provider().volume.create({ name: 'ignored', sizeBytes: 1.5 * 1024 ** 3 });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/volumes', body: { size_gb: 2 } });
    expect(v).toMatchObject({ id: 'vol_1', sizeGb: 2, attached: false });
    await provider().volume.create({ name: 'default' });
    expect(calls[1].body).toEqual({});
  });

  it.each([[1, 1], [1024 ** 3, 1], [1024 ** 3 + 1, 2], [10 * 1024 ** 3, 10]])('sends %i bytes as %i GiB', async (sizeBytes, sizeGb) => {
    responder = () => ({ status: 200, body: vol });
    await provider().volume.create({ name: 'n', sizeBytes });
    expect(calls[0].body).toEqual({ size_gb: sizeGb });
  });

  it('returns null for a 404 on get and resolves a 404 on delete', async () => {
    responder = () => ({ status: 404, body: { error: 'not found', code: 'not_found' } });
    await expect(provider().volume.get('vol_gone')).resolves.toBeNull();
    await expect(provider().volume.delete('vol_gone')).resolves.toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/volumes/vol_gone', 'DELETE /v1/volumes/vol_gone']);
  });

  it('caps list at limit', async () => {
    responder = () => ({ status: 200, body: { volumes: [vol, { ...vol, id: 'vol_2' }, { ...vol, id: 'vol_3' }] } });
    expect((await provider().volume.list({ limit: 2 })).map((v) => v.id)).toEqual(['vol_1', 'vol_2']);
    expect(await provider().volume.list()).toHaveLength(3);
  });

  it('gets, lists and treats an unknown id as missing', async () => {
    responder = (c) => c.path === '/v1/volumes' ? { status: 200, body: { volumes: [vol, { ...vol, id: 'vol_2' }] } }
      : c.path === '/v1/volumes/vol_1' ? { status: 200, body: vol } : { status: 404, body: { error: 'not found' } };
    expect(await provider().volume.get('vol_1')).toMatchObject({ id: 'vol_1' });
    expect(await provider().volume.get('vol_404')).toBeNull();
    expect((await provider().volume.list()).map((v) => v.id)).toEqual(['vol_1', 'vol_2']);
    expect(await provider().volume.list({ limit: 1 })).toHaveLength(1);
    await expect(provider().volume.get('by-name')).rejects.toThrow(/by id/);
  });

  it('deletes once the volume has detached, and ignores one already gone', async () => {
    let attempts = 0;
    responder = (c) => {
      if (c.method === 'DELETE' && c.path === '/v1/volumes/vol_1') {
        return ++attempts < 2 ? { status: 409, body: { error: 'volume is attached to a live or paused session; destroy the session first' } } : { status: 204 };
      }
      return { status: 404, body: { error: 'not found' } };
    };
    await provider().volume.delete('vol_1');
    expect(attempts).toBe(2);
    await provider().volume.delete('vol_2');
  });
});
