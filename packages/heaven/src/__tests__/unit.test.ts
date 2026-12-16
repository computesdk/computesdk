import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commandText } from '../commands';
import { heaven } from '../index';
import { err, exit, fakeHeaven, out } from './fake-heaven';

const provider = () => heaven({ apiKey: 'test-key', pool: 'web', createTimeoutMs: 5000 });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the command text, run by a real shell', () => {
  const sh = (text: string) => spawnSync('sh', ['-c', text], { encoding: 'utf8' });
  // GNU timeout is in every Heaven image; a development machine may lack it (macOS).
  const hasTimeout = spawnSync('timeout', ['--version']).status === 0;

  it('gives the env to every part of a compound command', () => {
    const value = 'a b $x \'q\' "dq" back\\slash `id` $(id)';
    const result = sh(commandText('echo "1:$V"; echo "2:$V" && echo "3:$V"', { env: { V: value } }));
    expect(result.stdout).toBe(`1:${value}\n2:${value}\n3:${value}\n`);
  });

  it('runs in the cwd asked for, and fails when it is missing', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'csdk heaven ')));
    expect(sh(commandText('pwd', { cwd: dir })).stdout.trim()).toBe(dir);
    const missing = sh(commandText('echo ran', { cwd: join(dir, 'missing') }));
    expect(missing.status).not.toBe(0);
    expect(missing.stdout).toBe('');
  });

  it.skipIf(!hasTimeout)('ends a command at its timeout, with everything it started', () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'csdk-heaven-')), 'late');
    const started = Date.now();
    const result = sh(commandText(`sh -c 'sleep 3; touch ${marker}'`, { timeout: 300 }));
    expect(result.status).toBe(124);
    expect(Date.now() - started).toBeLessThan(2500);
    execFileSync('sleep', ['3.2']);
    expect(spawnSync('test', ['-e', marker]).status).not.toBe(0);
  }, 20_000);

  it('returns at once from a background command, which keeps running', () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'csdk-heaven-')), 'done');
    const started = Date.now();
    expect(sh(commandText(`sleep 1.5; touch ${marker}`, { background: true })).status).toBe(0);
    expect(Date.now() - started).toBeLessThan(1200);
    execFileSync('sleep', ['2']);
    expect(spawnSync('test', ['-e', marker]).status).toBe(0);
  }, 20_000);

  it('refuses an env name a shell could not export', () => {
    expect(() => commandText('true', { env: { 'A; rm -rf /': 'x' } })).toThrow(/Invalid environment variable name/);
  });
});

describe('create', () => {
  it('returns once the Computer is running, in the configured pool', async () => {
    const fake = fakeHeaven();
    const computer = await provider().instances.create();
    expect(fake.computers.get(computer.instanceId)?.state).toBe('running');
    expect(computer.provider).toBe('heaven');
  });

  it('sends simultaneous creates together and returns each Computer to its own caller', async () => {
    const fake = fakeHeaven();
    const requests = Array.from({ length: 24 }, () => provider().instances.create());
    const created = await Promise.all(requests);
    expect(new Set(created.map(c => c.instanceId)).size).toBe(requests.length);
    expect(created.every(c => fake.computers.get(c.instanceId)?.state === 'running')).toBe(true);
    expect(fake.counts.create).toBeLessThan(requests.length);
  });

  it('can use a confirmed name before the next list, even while another Computer is still starting', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeHeaven({ bootMs: 2000 });
      const api = globalThis.fetch;
      let writer!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({ start: c => { writer = c; } });
      const emit = (event: string, data: unknown) => {
        const bytes = Buffer.from(JSON.stringify({ version: 1, event, data }) + '\n');
        writer.enqueue(bytes.subarray(0, 9));
        writer.enqueue(bytes.subarray(9));
      };
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        const response = await api(input, init);
        if (!input.endsWith('/create') || new Headers(init.headers).get('Accept') !== 'application/x-ndjson') return response;
        emit('accepted', (await response.json()).data);
        return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
      });
      const ready: string[] = [];
      const requests = [provider(), provider()].map(p => p.instances.create().then(c => ready.push(c.instanceId)));
      await vi.advanceTimersByTimeAsync(1);
      const [first, second] = [...fake.computers.values()];
      expect(fake.counts.create).toBe(1);
      const reads = fake.counts.list;
      // Neither an unrelated confirmation nor completion alone shows readiness.
      emit('operation', { operation: { id: 'other', kind: 'create', state: 'complete' }, running: first.name });
      emit('operation', { operation: { id: 'op-' + first.name, kind: 'create', state: 'complete' } });
      await vi.advanceTimersByTimeAsync(1);
      expect(ready).toEqual([]);
      second.state = 'running';
      emit('operation', { operation: { id: 'op-' + second.name, kind: 'create', state: 'complete' }, running: second.name });
      await vi.advanceTimersByTimeAsync(1);
      const early = [...ready];
      const additionalReads = fake.counts.list - reads;
      // A lost stream after acceptance must leave the normal watcher in charge.
      writer.error(new Error('Connection lost'));
      await vi.advanceTimersByTimeAsync(2500);
      await Promise.all(requests);
      expect(early).toEqual([second.name]);
      expect(additionalReads).toBe(0);
      expect(ready).toEqual([second.name, first.name]);
      expect(fake.counts.create).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps polling when the name, operation or state does not match, or the stream ends pending', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeHeaven({ bootMs: 500 });
      const api = globalThis.fetch;
      let finish!: () => void;
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        const response = await api(input, init);
        if (!input.endsWith('/create')) return response;
        const receipt = (await response.json()).data;
        return new Response(new ReadableStream<Uint8Array>({
          start(writer) {
            const send = (event: string, data: unknown) => writer.enqueue(Buffer.from(JSON.stringify({ version: 1, event, data }) + '\n'));
            send('accepted', receipt);
            finish = () => {
              const [a, b, c] = receipt.computers;
              send('operation', { operation: { ...a.operation, state: 'complete' }, running: b.name });
              send('operation', { operation: { ...b.operation, kind: 'stop', state: 'complete' }, running: b.name });
              send('operation', { operation: { ...c.operation, state: 'failed' }, running: c.name });
              send('pending', {});
              writer.close();
            };
          },
        }), { headers: { 'Content-Type': 'application/x-ndjson' } });
      });
      const ready: string[] = [];
      const attempts = Array.from({ length: 4 }, () => provider().instances.create().then(c => ready.push(c.instanceId)));
      await vi.advanceTimersByTimeAsync(1);
      finish();
      await vi.advanceTimersByTimeAsync(250);
      expect(ready).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all(attempts);
      expect(new Set(ready)).toEqual(new Set(fake.computers.keys()));
      expect(fake.counts.create).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the list check on its normal schedule when a burst has no running confirmations', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeHeaven({ bootMs: 500 });
      const api = globalThis.fetch;
      const completions: (() => void)[] = [];
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
        const response = await api(input, init);
        if (!input.endsWith('/create')) return response;
        const data = (await response.json()).data;
        return new Response(new ReadableStream<Uint8Array>({
          start(writer) {
            const send = (event: string, item: unknown) => writer.enqueue(Buffer.from(JSON.stringify({ version: 1, event, data: item }) + '\n'));
            send('accepted', data);
            for (const item of data.computers) completions.push(() => send('operation', { operation: item.operation }));
          },
        }), { headers: { 'Content-Type': 'application/x-ndjson' } });
      });
      const requests = Array.from({ length: 30 }, () => provider().instances.create());
      const results = Promise.allSettled(requests);
      await vi.advanceTimersByTimeAsync(1);
      const [late] = fake.computers.values();
      fake.computers.delete(late.name);
      for (const complete of completions) {
        complete();
        await vi.advanceTimersByTimeAsync(1);
      }
      fake.computers.set(late.name, late);
      await vi.advanceTimersByTimeAsync(800);
      expect((await results).every(r => r.status === 'fulfilled')).toBe(true);
      expect(fake.counts.delete).toBe(0);
      expect(fake.counts.list).toBeLessThan(15);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['', '{"event":"accepted"', '{"event":"complete"}\n'])('does not replay a create when no receipt arrives (%j)', async partial => {
    const fake = fakeHeaven();
    const api = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await api(input, init);
      if (!input.endsWith('/create')) return response;
      return new Response(partial, { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    const results = await Promise.allSettled([provider().instances.create(), provider().instances.create()]);
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(fake.counts.create).toBe(1);
    expect(fake.counts.delete).toBe(0);
  });

  it('keeps waiting for accepted names if a stream tears partway through the next frame', async () => {
    const fake = fakeHeaven({ refuseIndex: 1 });
    const api = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await api(input, init);
      if (!input.endsWith('/create')) return response;
      const line = JSON.stringify({ version: 1, event: 'accepted', data: (await response.json()).data });
      return new Response(line + '\n{"event":"oper', { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    const results = await Promise.allSettled([provider().instances.create(), provider().instances.create(), provider().instances.create()]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(fake.counts.create).toBe(1);
    expect(fake.counts.delete).toBe(0);
  });

  it('closes an oversized, unfinished receipt instead of waiting for another chunk', async () => {
    const fake = fakeHeaven();
    const api = globalThis.fetch;
    let closed = false;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await api(input, init);
      if (!input.endsWith('/create')) return response;
      const stream = new ReadableStream<Uint8Array>({
        start: writer => { writer.enqueue(Buffer.from('x'.repeat(2 ** 21))); },
        cancel: () => { closed = true; },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    const results = await Promise.allSettled([provider().instances.create(), provider().instances.create()]);
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(closed).toBe(true);
    expect(fake.counts.create).toBe(1);
  });

  it('keeps different credentials, pools and settings apart', async () => {
    const fake = fakeHeaven();
    const other = heaven({ apiKey: 'other', pool: 'web' });
    const created = await Promise.all([
      provider().instances.create(), other.instances.create(), provider().instances.create({ pool: 'tasks' }),
      provider().instances.create({ image: 'ubuntu' }), provider().instances.create({ name: 'named' }),
    ]);
    expect(fake.counts.create).toBe(created.length);
    expect(fake.computers.get(created[3].instanceId)?.image).toBe('ubuntu');
    expect(created[4].instanceId).toBe('named');
  });

  it('returns an error only for the refused Computer in a create', async () => {
    const fake = fakeHeaven({ refuseIndex: 1 });
    const result = await Promise.allSettled(Array.from({ length: 3 }, () => provider().instances.create()));
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(result[1]).toMatchObject({ reason: { kind: 'conflict', status: 409 } });
    expect(fake.computers.size).toBe(2);
    expect(fake.deleted).toEqual([]);
  });

  it('reuses one request ID after a lost reply and never retries the names independently', async () => {
    const ids: string[] = [];
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      ids.push(new Headers(init.headers).get('Idempotency-Key')!);
      throw new TypeError('Connection closed.');
    });
    const result = await Promise.allSettled(Array.from({ length: 3 }, () => provider().instances.create()));
    expect(result.every(r => r.status === 'rejected')).toBe(true);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
  });

  it('leaves caller names and the choice of a first pool to separate creates', async () => {
    const fake = fakeHeaven();
    const automatic = heaven({ apiKey: 'auto' });
    await Promise.all([provider().instances.create({ name: 'first' }), provider().instances.create({ name: 'second' }),
      automatic.instances.create(), automatic.instances.create()]);
    expect(fake.counts.create).toBe(4);
  });

  it('reads the starting Computers together, so a burst asks no more often than one create', async () => {
    const lists: number[] = [];
    for (const count of [2, 40]) {
      const fake = fakeHeaven({ bootMs: 300 });
      const compute = provider();
      await Promise.all(Array.from({ length: count }, () => compute.instances.create()));
      lists.push(fake.counts.list);
      vi.unstubAllGlobals();
    }
    // 20 times the Computers; were each watched alone, 20 times the reads.
    expect(lists[1]).toBeLessThanOrEqual(lists[0] * 2);
  });

  it('creates more than the pool takes at once by waiting for room, asking again once for each it frees', async () => {
    const fake = fakeHeaven({ bootMs: 40, createsAtOnce: 3 });
    const compute = provider();
    const created = await Promise.all(Array.from({ length: 12 }, () => compute.instances.create()));
    expect(new Set(created.map(computer => computer.instanceId)).size).toBe(12);
    expect([...fake.computers.values()].every(computer => computer.state === 'running')).toBe(true);
    // 9 are refused when all 12 arrive; after that a create is sent only when one finished.
    expect(fake.counts.createRefused).toBeLessThanOrEqual(9);
  });

  it('deletes a Computer that failed to start and says why', async () => {
    const fake = fakeHeaven({ failing: () => true });
    await expect(provider().instances.create({ name: 'broken' })).rejects.toThrow(/broken did not start \(failed\): Its image could not be prepared/);
    expect(fake.deleted).toEqual(['broken']);
  });

  it('waits out a rate limit instead of failing', async () => {
    const fake = fakeHeaven();
    fake.rateLimitNext(2);
    const computer = await provider().instances.create();
    expect(fake.counts.rateLimited).toBe(2);
    expect(fake.computers.has(computer.instanceId)).toBe(true);
  });

  it('refuses options Heaven would ignore', async () => {
    fakeHeaven();
    await expect(provider().instances.create({ envs: { A: 'b' } })).rejects.toThrow(/pass env to runCommand/);
    await expect(provider().instances.create({ vcpus: 2 } as never)).rejects.toThrow(/does not take vcpus/);
  });
});

describe('commands', () => {
  // Within one exec's hour, so these run as one streamed exec.
  const T = { timeout: 60_000 };

  it('runs an untimed or over-an-hour command as a shell job, never one exec', async () => {
    const commands: string[] = [];
    // Not a shell-tier reply, so the job start fails; only the route matters here.
    fakeHeaven({ exec: command => { commands.push(command); return [exit(0)]; } });
    const computer = await provider().instances.create();
    await expect(computer.runCommand('long-job')).rejects.toThrow();
    await expect(computer.runCommand('long-job', { timeout: 2 * 3_600_000 })).rejects.toThrow();
    expect(commands.length).toBe(2);
    expect(commands.every(command => !command.includes('long-job') && command.includes('base64'))).toBe(true);
  });

  it('runs a timed command under timeout(1) and reports its KILL at the deadline as 124', async () => {
    const commands: string[] = [];
    fakeHeaven({ exec: command => { commands.push(command); return [exit(137)]; }, execMs: 30 });
    const computer = await provider().instances.create();
    expect((await computer.runCommand('sleep 9', { timeout: 10 })).exitCode).toBe(124);
    expect(commands[0]).toMatch(/^timeout -k 2 0\.010 /);
  });

  it('keeps stdout and stderr apart and reports the exit status', async () => {
    fakeHeaven({ exec: () => [out('one\n'), err('oops\n'), out('two\n'), exit(3)] });
    const computer = await provider().instances.create();
    const result = await computer.runCommand('anything', T);
    expect(result).toMatchObject({ stdout: 'one\ntwo\n', stderr: 'oops\n', exitCode: 3 });
  });

  it('reads output whose lines and characters arrive split', async () => {
    const text = out('héllo wörld\n') + exit(0);
    const e = Buffer.from('é');
    const bytes = (values: number[]) => `${JSON.stringify({ stdout: Buffer.from(values).toString('base64') })}\n`;
    fakeHeaven({
      exec: command => (command.includes('lines')
        // One line of the answer in three pieces of the response.
        ? [text.slice(0, 11), text.slice(11, 30), text.slice(30)]
        // One character in two pieces of output.
        : [bytes([0x68, e[0]]), bytes([e[1]]), exit(0)]),
    });
    const computer = await provider().instances.create();
    expect((await computer.runCommand('lines', T)).stdout).toBe('héllo wörld\n');
    expect((await computer.runCommand('character', T)).stdout).toBe('hé');
  });

  it('hands output to the callbacks as it arrives', async () => {
    fakeHeaven({ exec: () => [out('a'), err('b'), out('c'), exit(0)] });
    const computer = await provider().instances.create();
    const seen: string[] = [];
    const result = await computer.runCommand('anything', { ...T, onStdout: text => seen.push(`out:${text}`), onStderr: text => seen.push(`err:${text}`) });
    expect(seen).toEqual(['out:a', 'err:b', 'out:c']);
    expect(result.stdout).toBe('ac');
  });

  it('runs 512 at once for an account and starts the next as one ends, so Heaven refuses none', async () => {
    const fake = fakeHeaven({ execMs: 30, commandsAtOnce: 512 });
    const computer = await provider().instances.create();
    const results = await Promise.all(Array.from({ length: 600 }, () => computer.runCommand('anything', T)));
    expect(results.every(result => result.exitCode === 0)).toBe(true);
    expect(fake.counts.mostCommandsAtOnce).toBe(512);
    expect(fake.counts.execRefused).toBe(0);
  });

  it('fails when the answer ends without an exit status', async () => {
    fakeHeaven({ exec: () => [out('partial')] });
    const computer = await provider().instances.create();
    await expect(computer.runCommand('anything', T)).rejects.toThrow(/without its exit status/);
  });
});

describe('finding, addresses and deleting', () => {
  it('answers null for a Computer that does not exist, and deletes one twice without failing', async () => {
    fakeHeaven();
    const compute = provider();
    const computer = await compute.instances.create();
    expect((await compute.instances.getById(computer.instanceId))?.instanceId).toBe(computer.instanceId);
    await computer.destroy();
    expect(await compute.instances.getById(computer.instanceId)).toBeNull();
    await expect(compute.instances.destroy(computer.instanceId)).resolves.toBeUndefined();
  });

  it('gives a development port its own address and makes any port the public website when asked', async () => {
    const fake = fakeHeaven();
    const computer = await provider().instances.create({ name: 'site' });
    expect(await computer.getUrl({ port: 5173 })).toBe('https://site.heaven.dev:5173');
    expect(await computer.getUrl({ port: 5173, protocol: 'wss' })).toBe('wss://site.heaven.dev:5173');
    await expect(computer.getUrl({ port: 80 })).rejects.toThrow(/public: true/);
    expect(await computer.getUrl({ port: 80, public: true })).toBe('https://site.heaven.dev');
    expect(fake.computers.get('site')?.website).toEqual({ port: '80', public: true });
  });
});

describe('snapshots and templates', () => {
  it('answers once the snapshot is ready, and creates any number of Computers from it', async () => {
    const fake = fakeHeaven({ snapshotMs: 80 });
    const compute = provider();
    const source = await compute.instances.create();
    const snapshot = await compute.snapshot.create(source.instanceId, { name: 'before-upgrade' });
    expect(snapshot.id).toBe(`${source.instanceId}/before-upgrade`);
    expect(snapshot.metadata).toMatchObject({ state: 'ready', saved: 'flushed' });

    const copies = await Promise.all([1, 2].map(() => compute.instances.create({ snapshotId: snapshot.id })));
    expect(new Set([source.instanceId, ...copies.map(copy => copy.instanceId)]).size).toBe(3);
    for (const copy of copies) {
      expect(fake.computers.get(copy.instanceId)).toMatchObject({ state: 'running', copiedFrom: { computer: source.instanceId, snapshot: 'before-upgrade' } });
    }
  });

  it("saves memory with the disk only for scope: 'full'", async () => {
    fakeHeaven();
    const compute = provider();
    const source = await compute.instances.create();
    expect((await compute.snapshot.create(source.instanceId)).metadata.saved).toBe('flushed');
    expect((await compute.snapshot.create(source.instanceId, { scope: 'full' })).metadata.saved).toBe('memory');
  });

  it("lists one Computer's snapshots or all of them, and deletes one twice without failing", async () => {
    fakeHeaven();
    const compute = provider();
    const [one, two] = await Promise.all([compute.instances.create(), compute.instances.create()]);
    const first = await compute.snapshot.create(one.instanceId, { name: 'a' });
    await compute.snapshot.create(one.instanceId, { name: 'b' });
    await compute.snapshot.create(two.instanceId, { name: 'c' });
    const ids = async (options?: { instanceId?: string; limit?: number }) => (await compute.snapshot.list(options)).map(snapshot => snapshot.id);
    expect(await ids({ instanceId: one.instanceId })).toEqual([`${one.instanceId}/b`, `${one.instanceId}/a`]);
    expect(await ids()).toHaveLength(3);
    expect(await ids({ limit: 1 })).toEqual([`${two.instanceId}/c`]);

    await compute.snapshot.delete(first.id);
    await compute.snapshot.delete(first.id);
    expect(await ids({ instanceId: one.instanceId })).toEqual([`${one.instanceId}/b`]);
    await expect(compute.instances.create({ snapshotId: first.id })).rejects.toThrow(/No snapshot "a"/);
  });

  it('refuses a snapshot ID of another shape, and an image together with a snapshot', async () => {
    const fake = fakeHeaven();
    const compute = provider();
    await expect(compute.instances.create({ snapshotId: 'snap_123' })).rejects.toThrow(/COMPUTER\/NAME/);
    await expect(compute.snapshot.delete('snap_123')).rejects.toThrow(/COMPUTER\/NAME/);
    await expect(compute.instances.create({ snapshotId: 'web/a', image: 'debian:12' })).rejects.toThrow(/image cannot be passed/);
    expect(fake.counts.create).toBe(0);
  });

  it('makes a template from a Computer that was set up, and creates Computers from it once that Computer is gone', async () => {
    const fake = fakeHeaven();
    const compute = provider();
    const source = await compute.instances.create();
    const template = await compute.template.create({ name: 'web', instanceId: source.instanceId });
    expect(template.id).toMatch(/^web-[0-9a-f]{6}\/template$/);
    // The template's own Computer holds the disk without running, and its snapshot is kept until deleted.
    expect(fake.computers.get(template.name)).toMatchObject({ state: 'stopped', copiedFrom: { computer: source.instanceId } });
    expect(fake.snapshots.get(template.id)).toMatchObject({ state: 'ready', expires_at: null });

    await source.destroy();
    const made = await compute.instances.create({ templateId: template.id });
    expect(fake.computers.get(made.instanceId)).toMatchObject({ state: 'running', copiedFrom: { computer: template.name, snapshot: 'template' } });
    // What it makes is a Computer like any other; the template is listed with the templates.
    expect((await compute.instances.list()).map(computer => computer.instanceId)).toEqual([made.instanceId]);
    expect((await compute.template.list()).map(listed => listed.id)).toEqual([template.id, 'go']);
  });

  it('makes a template from a container image, and takes Heaven\'s own templates by name', async () => {
    const fake = fakeHeaven();
    const compute = provider();
    const template = await compute.template.create({ name: 'base', image: 'debian:12' });
    const fromOwn = await compute.instances.create({ templateId: template.id });
    expect(fake.computers.get(fromOwn.instanceId)).toMatchObject({ image: 'debian:12', copiedFrom: { computer: template.name } });
    const fromHeaven = await compute.instances.create({ templateId: 'go' });
    expect(fake.computers.get(fromHeaven.instanceId)?.copiedFrom).toBeUndefined();
    await expect(compute.template.create({ name: 'both', image: 'debian:12', instanceId: fromOwn.instanceId })).rejects.toThrow(/instanceId or image, one of them/);
    await expect(compute.template.create({ name: 'neither' })).rejects.toThrow(/instanceId or image, one of them/);
  });

  it('deletes a template and nothing else: a working Computer\'s ID deletes nothing', async () => {
    const fake = fakeHeaven();
    const compute = provider();
    const source = await compute.instances.create();
    const template = await compute.template.create({ name: 'web', instanceId: source.instanceId });
    const made = await compute.instances.create({ templateId: template.id });

    await expect(compute.template.delete(`${made.instanceId}/template`)).rejects.toThrow(/is not a template/);
    await expect(compute.template.delete('go')).rejects.toThrow(/Heaven's own templates/);
    expect(fake.deleted).toEqual([]);

    await compute.template.delete(template.id);
    await compute.template.delete(template.id);
    expect(fake.deleted).toEqual([template.name]);
    expect((await compute.template.list()).map(listed => listed.id)).toEqual(['go']);
    expect(fake.computers.has(made.instanceId)).toBe(true);
  });
});

describe('lifetime and pause', () => {
  it('declares no runtime cap and no extend', () => {
    expect(provider().sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
  });

  it('creates a Computer for a long request with no lifetime field (it runs until deleted)', async () => {
    const fake = fakeHeaven();
    const inner = globalThis.fetch;
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (input: any, init?: any) => {
      if (String(input).includes('/v1/computer/create') && typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
      return inner(input, init);
    });
    const computer = await provider().instances.create({ timeout: 72 * 3_600_000, name: 'long-one' });
    expect(fake.computers.get(computer.instanceId)?.state).toBe('running');
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(Object.keys(body).filter(k => /time|ttl|expir|life/i.test(k))).toEqual([]);
    expect((await computer.getInfo()).timeout).toBe(0);
  });

  it('pauses and resumes a Computer', async () => {
    const fake = fakeHeaven();
    const computer = await provider().instances.create();
    await computer.pause!();
    expect(fake.computers.get(computer.instanceId)?.state).toBe('paused');
    await computer.resume!();
    expect(fake.computers.get(computer.instanceId)?.state).toBe('running');
  });
});
