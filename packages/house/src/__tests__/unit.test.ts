import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { house, HouseError, type HouseConfig } from '../index';

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage['headers'];
  body: any;
}

type Answer = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };
type Route = (call: Call, nth: number) => Answer;

const START = '2026-01-01T00:00:00Z';
const running = (extra: object = {}) => ({
  id: '12-elm-st', uid: 'hse_1', state: 'ready', size: 'default', created_at: START, started_at: START, ...extra,
});
const failure = (status: number, code: string, message = code): Answer => ({ status, json: { error: { code, message } } });

let server: Server;
let calls: Call[];
let routes: Record<string, Route>;
let baseURL: string;

const provider = (config: HouseConfig = {}) => house({ apiKey: 'test-key', baseURL, ...config });
const sent = (route: string) => calls.filter((call) => `${call.method} ${call.path}` === route);

beforeEach(async () => {
  calls = [];
  routes = {
    'POST /v1/houses': () => ({ json: running() }),
    'GET /v1/houses/12-elm-st': () => ({ json: running() }),
    'DELETE /v1/houses/12-elm-st': () => ({ json: { id: '12-elm-st', deleted: true } }),
  };
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const url = new URL(request.url ?? '/', 'http://localhost');
    const raw = Buffer.concat(chunks).toString('utf8');
    const isJson = request.headers['content-type'] === 'application/json';
    const call: Call = {
      method: request.method ?? '',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body: isJson ? JSON.parse(raw) : raw,
    };
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    const answer = routes[key]?.(call, sent(key).length) ?? failure(404, 'not_found');
    response.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
    response.end(answer.text ?? JSON.stringify(answer.json ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));

/** Answers a command: `states` one per look at it, then its output. */
function command(states: object[], output: { stdout?: object; stderr?: object; merged?: string } = {}) {
  let looks = 0;
  routes['POST /v1/houses/12-elm-st/commands'] = () => ({ json: { id: 'cmd_1', house_id: '12-elm-st', pid: 41, state: 'running' } });
  routes['GET /v1/houses/12-elm-st/commands/cmd_1'] = ({ query }) => {
    const last = { id: 'cmd_1', house_id: '12-elm-st', pid: 41, output: '', output_bytes: 10, output_truncated: false, ...states[Math.min(looks, states.length - 1)] };
    if (query.output === 'false') {
      looks += 1;
      return { json: last };
    }
    if (query.stream && !output.stdout && !output.stderr) return failure(409, 'stream_unavailable');
    if (query.stream) return { json: { ...last, ...(query.stream === 'stdout' ? output.stdout : output.stderr) } };
    return { json: { ...last, output: output.merged ?? '' } };
  };
  routes['POST /v1/houses/12-elm-st/commands/cmd_1/kill'] = () => ({ json: { id: 'cmd_1', state: 'killed' } });
}

describe('configuration', () => {
  it('names HOUSE_TOKEN when there is no key', async () => {
    const before = process.env.HOUSE_TOKEN;
    delete process.env.HOUSE_TOKEN;
    try {
      await expect(house({ baseURL }).instances.create()).rejects.toThrow('HOUSE_TOKEN');
      expect(calls).toHaveLength(0);
    } finally {
      if (before !== undefined) process.env.HOUSE_TOKEN = before;
    }
  });

  it('sends the key and the organization', async () => {
    await provider({ organization: 'acme' }).instances.getById('12-elm-st');
    expect(calls[0].headers.authorization).toBe('Bearer test-key');
    expect(calls[0].headers['x-house-org']).toBe('acme');
  });
});

describe('create', () => {
  it('turns ComputeSDK options into House fields', async () => {
    await provider({ createOptions: { size: 'small', private: true } }).instances.create({
      timeout: 90_500, envs: { A: '1' }, snapshotId: 'snap_1', size: 'large',
    });
    expect(sent('POST /v1/houses')[0].body).toEqual({
      size: 'large', private: true, from_snapshot: 'snap_1', env: { A: '1' }, ttl_seconds: 91, request_id: expect.any(String),
    });
  });

  it('leaves the lifetime to House when nobody sets one', async () => {
    await provider().instances.create();
    expect(sent('POST /v1/houses')[0].body).not.toHaveProperty('ttl_seconds');
  });

  it('refuses options that House cannot honor, before it starts anything', async () => {
    for (const key of ['image', 'templateId', 'volumes', 'gpu', 'memory']) {
      await expect(provider().instances.create({ [key]: 'x' })).rejects.toThrow(`House does not support the ${key} option.`);
    }
    expect(calls).toHaveLength(0);
  });

  it('waits for a house that is still being made', async () => {
    routes['POST /v1/houses'] = () => ({ json: running({ state: 'provisioning' }) });
    routes['GET /v1/houses/12-elm-st'] = (_, nth) => ({ json: running({ state: nth < 2 ? 'provisioning' : 'ready' }) });
    const instance = await provider().instances.create();
    expect(instance.sandboxId).toBe('12-elm-st');
    expect(sent('GET /v1/houses/12-elm-st')).toHaveLength(2);
  });

  it('deletes a house that never got ready', async () => {
    routes['POST /v1/houses'] = () => ({ json: running({ state: 'provisioning' }) });
    routes['GET /v1/houses/12-elm-st'] = () => ({ json: running({ state: 'error' }) });
    await expect(provider().instances.create()).rejects.toThrow('House 12-elm-st is error');
    expect(sent('DELETE /v1/houses/12-elm-st')).toHaveLength(1);
  });

  it('repeats a refused start with the same request_id', async () => {
    routes['POST /v1/houses'] = (_, nth) =>
      nth === 1 ? { ...failure(429, 'rate_limited'), headers: { 'retry-after': '0' } } : { json: running() };
    await provider().instances.create();
    const [first, second] = sent('POST /v1/houses');
    expect(second.body.request_id).toBe(first.body.request_id);
  });

  it('passes on what House says is wrong', async () => {
    routes['POST /v1/houses'] = () => failure(402, 'plan_required', 'You have no plan.');
    const error = await provider().instances.create().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HouseError);
    expect(error).toMatchObject({ status: 402, code: 'plan_required', message: 'You have no plan.' });
    expect(sent('POST /v1/houses')).toHaveLength(1);
  });
});

describe('getById, list and destroy', () => {
  it('returns null for a house that is gone', async () => {
    expect(await provider().instances.getById('9-oak-st')).toBeNull();
  });

  it('reads every page', async () => {
    routes['GET /v1/houses'] = ({ query }) => ({
      json: { total: 201, houses: Array.from({ length: query.page === '1' ? 200 : 1 }, (_, i) => running({ id: `${query.page}-${i}` })) },
    });
    const ids = (await provider().instances.list()).map((instance) => instance.sandboxId);
    expect(ids).toHaveLength(201);
    expect(ids.at(-1)).toBe('2-0');
  });

  it('destroys a house that is already gone without an error', async () => {
    await expect(provider().instances.destroy('9-oak-st')).resolves.toBeUndefined();
  });

  it('does not hide other failures', async () => {
    routes['DELETE /v1/houses/12-elm-st'] = () => failure(409, 'house_protected', 'Protected.');
    await expect(provider().instances.destroy('12-elm-st')).rejects.toThrow('Protected.');
  });
});

describe('runCommand', () => {
  it('returns both streams and the exit code', async () => {
    command([{ state: 'running' }, { state: 'exited', exit_code: 3 }], { stdout: { output: 'out' }, stderr: { output: 'err' } });
    const instance = await provider().instances.create();
    expect(await instance.runCommand('make', { env: { A: '1' } })).toMatchObject({ stdout: 'out', stderr: 'err', exitCode: 3 });
    expect(sent('POST /v1/houses/12-elm-st/commands')[0].body).toEqual({ command: 'make', env: { A: '1' }, request_id: expect.any(String) });
  });

  it('quotes the folder and stops when it is missing', async () => {
    command([{ state: 'exited', exit_code: 0, output_bytes: 0 }]);
    const instance = await provider().instances.create();
    await instance.runCommand('ls', { cwd: "/tmp/it's here" });
    expect(sent('POST /v1/houses/12-elm-st/commands')[0].body).toMatchObject({
      command: "cd '/tmp/it'\\''s here' || exit 1\nls", display: 'ls',
    });
  });

  it('reads the whole stream from the house when the API kept only its end', async () => {
    command([{ state: 'exited', exit_code: 0 }], { stdout: { output: 'end', output_truncated: true }, stderr: { output: '' } });
    routes['GET /v1/houses/12-elm-st/files'] = () => ({ text: 'start to end', headers: { 'x-file-size': '12' } });
    const instance = await provider().instances.create();
    expect((await instance.runCommand('seq 1 9')).stdout).toBe('start to end');
    expect(sent('GET /v1/houses/12-elm-st/files')[0].query.path).toBe('~/.house/exec/41.stdout');
  });

  it('falls back to the joined output when the streams were not kept apart', async () => {
    command([{ state: 'exited', exit_code: 0 }], { merged: 'both' });
    const instance = await provider().instances.create();
    expect(await instance.runCommand('x')).toMatchObject({ stdout: 'both', stderr: '' });
  });

  it('kills a command at its timeout and keeps what it printed', async () => {
    command([{ state: 'running' }], { stdout: { output: 'before' }, stderr: { output: '' } });
    const look = routes['GET /v1/houses/12-elm-st/commands/cmd_1'];
    routes['GET /v1/houses/12-elm-st/commands/cmd_1'] = (call, nth) => {
      const answer = look(call, nth);
      if (sent('POST /v1/houses/12-elm-st/commands/cmd_1/kill').length > 0) Object.assign(answer.json as object, { state: 'killed' });
      return answer;
    };
    const instance = await provider().instances.create();
    expect(await instance.runCommand('sleep 60', { timeout: 100 })).toMatchObject({ exitCode: 124, stdout: 'before' });
    expect(sent('POST /v1/houses/12-elm-st/commands/cmd_1/kill')).toHaveLength(1);
  });

  it('reports a command killed from outside as 137', async () => {
    command([{ state: 'killed', output_bytes: 0 }]);
    const instance = await provider().instances.create();
    expect((await instance.runCommand('x')).exitCode).toBe(137);
  });

  it('fails when the house stopped under the command', async () => {
    command([{ state: 'lost' }]);
    const instance = await provider().instances.create();
    await expect(instance.runCommand('x')).rejects.toThrow('House 12-elm-st stopped before the command ended.');
  });

  it('does not wait for a background command', async () => {
    command([{ state: 'running' }]);
    const instance = await provider().instances.create();
    expect((await instance.runCommand('server', { background: true })).exitCode).toBe(0);
    expect(sent('GET /v1/houses/12-elm-st/commands/cmd_1')).toHaveLength(0);
  });
});

describe('getUrl', () => {
  const PORT = 'GET /v1/houses/12-elm-st/ports/3000';
  const SHARE = 'POST /v1/houses/12-elm-st/ports';

  it('shares a port privately the first time', async () => {
    routes[SHARE] = () => ({ json: { url: 'https://12-elm-st-3000.onhouse.dev/?house_token=t' } });
    const instance = await provider().instances.create();
    expect(await instance.getUrl({ port: 3000 })).toBe('https://12-elm-st-3000.onhouse.dev/?house_token=t');
    expect(sent(SHARE)[0].body).toEqual({ port: 3000, audience: 'private' });
  });

  it('leaves the audience of a shared port alone', async () => {
    routes[PORT] = () => ({ json: { url: 'https://12-elm-st-3000.onhouse.dev/' } });
    const instance = await provider().instances.create();
    expect(await instance.getUrl({ port: 3000, protocol: 'wss' })).toBe('wss://12-elm-st-3000.onhouse.dev/');
    expect(sent(SHARE)).toHaveLength(0);
  });

  it('refuses a protocol that would not connect', async () => {
    routes[PORT] = () => ({ json: { url: 'https://12-elm-st-3000.onhouse.dev/' } });
    const instance = await provider().instances.create();
    await expect(instance.getUrl({ port: 3000, protocol: 'http' })).rejects.toThrow('not http');
  });
});

describe('lifetime', () => {
  const HOUR = { auto_stop_at: '2026-01-01T01:00:00Z', idle_stop_seconds: 900 };
  const RESUME = 'POST /v1/houses/12-elm-st/resume';

  beforeEach(() => {
    routes['POST /v1/houses/12-elm-st/stop'] = () => ({ json: running({ state: 'stopped' }) });
    routes[RESUME] = () => ({ json: running() });
  });

  it('reports the lifetime of the house', async () => {
    routes['GET /v1/houses/12-elm-st'] = () => ({ json: running(HOUR) });
    const instance = await provider().instances.create();
    expect(await instance.getInfo()).toMatchObject({ id: '12-elm-st', provider: 'house', status: 'running', timeout: 3_600_000 });
  });

  it('gives a resumed house the timers it had', async () => {
    routes['GET /v1/houses/12-elm-st'] = () => ({ json: running(HOUR) });
    const instance = await provider().instances.create();
    await instance.pause!();
    await instance.resume!();
    expect(sent(RESUME)[0].body).toEqual({ ttl_seconds: 3600, idle_stop_seconds: 900 });
  });

  it('keeps a house without timers running after a resume', async () => {
    const instance = await provider().instances.create({ no_auto_stop: true });
    await instance.pause!();
    await instance.resume!();
    expect(sent(RESUME)[0].body).toEqual({ no_auto_stop: true });
  });

  it('uses the configured timeout for a house that another process paused', async () => {
    routes['GET /v1/houses/12-elm-st'] = () => ({ json: running({ state: 'stopped', idle_stop_seconds: 900 }) });
    const instance = await provider({ timeout: 60_000 }).instances.getById('12-elm-st');
    await instance!.resume!();
    expect(sent(RESUME)[0].body).toEqual({ ttl_seconds: 60, idle_stop_seconds: 900 });
  });

  it('waits for a resumed house as long as readyTimeout says', async () => {
    routes['GET /v1/houses/12-elm-st'] = () => ({ json: running({ state: 'provisioning' }) });
    routes[RESUME] = () => ({ json: running({ state: 'provisioning' }) });
    const instance = await provider({ readyTimeout: 1 }).instances.getById('12-elm-st');
    await expect(instance!.resume!()).rejects.toThrow('was not ready after 1 ms');
  });

  it('extends from the time that is left and keeps the idle stop', async () => {
    const at = new Date(Date.now() + 600_000).toISOString();
    routes['GET /v1/houses/12-elm-st'] = () => ({ json: running({ auto_stop_at: at, idle_stop_seconds: 900 }) });
    routes['POST /v1/houses/12-elm-st/extend'] = () => ({ json: running() });
    const instance = await provider().instances.create();
    await instance.extendLifetime!(300_000);
    const { body } = sent('POST /v1/houses/12-elm-st/extend')[0];
    expect(body.idle_stop_seconds).toBe(900);
    expect(body.ttl_seconds).toBeGreaterThanOrEqual(895);
    expect(body.ttl_seconds).toBeLessThanOrEqual(900);
  });
});

describe('files', () => {
  it('joins the parts of a big file', async () => {
    routes['GET /v1/houses/12-elm-st/files'] = ({ query }) => ({ text: query.offset === '0' ? 'abc' : 'de', headers: { 'x-file-size': '5' } });
    const instance = await provider().instances.create();
    expect(await instance.filesystem.readFile('/tmp/f')).toBe('abcde');
  });

  it('writes text as UTF-8', async () => {
    routes['PUT /v1/houses/12-elm-st/files'] = () => ({ json: {} });
    const instance = await provider().instances.create();
    await instance.filesystem.writeFile('/tmp/ü', 'héllo 🏠');
    expect(sent('PUT /v1/houses/12-elm-st/files')[0]).toMatchObject({ query: { path: '/tmp/ü' }, body: 'héllo 🏠' });
  });

  it('tells a missing file from a failure', async () => {
    routes['GET /v1/houses/12-elm-st/files/stat'] = () => failure(404, 'file_not_found');
    const instance = await provider().instances.create();
    expect(await instance.filesystem.exists('/nope')).toBe(false);
    routes['GET /v1/houses/12-elm-st/files/stat'] = () => failure(409, 'house_not_running', 'It is stopped.');
    await expect(instance.filesystem.exists('/nope')).rejects.toThrow('It is stopped.');
  });

  it('will not return half a folder', async () => {
    routes['GET /v1/houses/12-elm-st/files/list'] = () => ({ json: { entries: [], truncated: true } });
    const instance = await provider().instances.create();
    await expect(instance.filesystem.readdir('/big')).rejects.toThrow('more than 1000 entries');
  });
});

describe('snapshots', () => {
  const SAVE = 'POST /v1/houses/12-elm-st/snapshots';
  const saved = (state: string, extra: object = {}) => ({ id: 'snap_1', name: 'base', house_id: '12-elm-st', created_at: START, size: 'default', state, ...extra });

  it('waits until the snapshot is saved', async () => {
    routes[SAVE] = () => ({ json: saved('saving') });
    routes['GET /v1/snapshots/snap_1'] = () => ({ json: saved('ready', { size_bytes: 9 }) });
    expect(await provider().snapshot.create('12-elm-st', { name: 'base' })).toMatchObject({ id: 'snap_1', state: 'ready', provider: 'house' });
  });

  it('fails when House could not save it', async () => {
    routes[SAVE] = () => ({ json: saved('failed') });
    await expect(provider().snapshot.create('12-elm-st')).rejects.toMatchObject({ code: 'snapshot_failed' });
  });

  it('never sends a save twice', async () => {
    routes[SAVE] = () => ({ status: 502, text: 'bad gateway' });
    await expect(provider().snapshot.create('12-elm-st')).rejects.toThrow('HTTP 502');
    expect(sent(SAVE)).toHaveLength(1);
  });

  it('deletes a snapshot that is already gone without an error', async () => {
    await expect(provider().snapshot.delete('snap_9')).resolves.toBeUndefined();
  });
});
