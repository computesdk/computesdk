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
  it('keeps stdout and stderr apart and reports the exit status', async () => {
    fakeHeaven({ exec: () => [out('one\n'), err('oops\n'), out('two\n'), exit(3)] });
    const computer = await provider().instances.create();
    const result = await computer.runCommand('anything');
    expect(result).toMatchObject({ stdout: 'one\ntwo\n', stderr: 'oops\n', exitCode: 3 });
  });

  it('reads output whose lines and characters arrive split', async () => {
    const text = out('héllo wörld\n') + exit(0);
    const e = Buffer.from('é');
    const bytes = (values: number[]) => `${JSON.stringify({ stdout: Buffer.from(values).toString('base64') })}\n`;
    fakeHeaven({
      exec: command => (command === 'lines'
        // One line of the answer in three pieces of the response.
        ? [text.slice(0, 11), text.slice(11, 30), text.slice(30)]
        // One character in two pieces of output.
        : [bytes([0x68, e[0]]), bytes([e[1]]), exit(0)]),
    });
    const computer = await provider().instances.create();
    expect((await computer.runCommand('lines')).stdout).toBe('héllo wörld\n');
    expect((await computer.runCommand('character')).stdout).toBe('hé');
  });

  it('hands output to the callbacks as it arrives', async () => {
    fakeHeaven({ exec: () => [out('a'), err('b'), out('c'), exit(0)] });
    const computer = await provider().instances.create();
    const seen: string[] = [];
    const result = await computer.runCommand('anything', { onStdout: text => seen.push(`out:${text}`), onStderr: text => seen.push(`err:${text}`) });
    expect(seen).toEqual(['out:a', 'err:b', 'out:c']);
    expect(result.stdout).toBe('ac');
  });

  it('runs 16 at once for an account and starts the next as one ends, so Heaven refuses none', async () => {
    const fake = fakeHeaven({ execMs: 30, commandsAtOnce: 16 });
    const computer = await provider().instances.create();
    const results = await Promise.all(Array.from({ length: 60 }, () => computer.runCommand('anything')));
    expect(results.every(result => result.exitCode === 0)).toBe(true);
    expect(fake.counts.mostCommandsAtOnce).toBe(16);
    expect(fake.counts.execRefused).toBe(0);
  });

  it('fails when the answer ends without an exit status', async () => {
    fakeHeaven({ exec: () => [out('partial')] });
    const computer = await provider().instances.create();
    await expect(computer.runCommand('anything')).rejects.toThrow(/without its exit status/);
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
