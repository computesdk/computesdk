import { failIfIntegrationRequired } from '@computesdk/test-utils';
import type { ProviderInstance } from '@computesdk/provider';
import { afterAll, describe, expect, it } from 'vitest';
import { getPethostPortLink } from '../index';
import type { PethostRunCommandOptions, PethostSandbox } from '../index';
import { live, testName, testProvider } from './provider';

const provider = testProvider();
const made: ProviderInstance<PethostSandbox>[] = [];
const templates: string[] = [];

async function sandbox(options?: Record<string, unknown>): Promise<ProviderInstance<PethostSandbox>> {
  const created = await provider.instances.create(options);
  made.push(created);
  return created;
}

afterAll(async () => {
  await Promise.all(made.map(s => s.destroy().catch(() => {})));
  for (const id of templates) await provider.template.delete(id).catch(() => {});
}, 120_000);

describe('pethost lifecycle', () => {
  failIfIntegrationRequired('pethost lifecycle', !live);

  it.skipIf(!live)('creates, finds, lists and deletes a sandbox at a standard size', async () => {
    // envs join the native environment's variables rather than replace them.
    const created = await sandbox({
      sizeClass: 'md',
      envs: { GREETING: 'hello there' },
      settings: { environment: { variables: [{ name: 'NATIVE', value: 'kept' }, { name: 'GREETING', value: 'replaced' }] } },
    });
    expect(created.sizing?.resolved).toEqual({ vcpus: 2, memoryMiB: 4096, diskMiB: 10240 });

    const info = await created.getInfo();
    expect(info.status).toBe('running');
    expect(info.metadata?.size).toBe('SMALL');
    expect(info.timeout).toBe(0);
    expect(info.metadata?.lifecycle).toMatchObject({ deleteAfterIdleSeconds: 600 });
    expect((await created.runCommand('nproc; echo "$GREETING"; echo "$NATIVE"')).stdout).toBe('2\nhello there\nkept\n');

    expect((await provider.instances.getById(created.instanceId))?.instanceId).toBe(created.instanceId);
    expect((await provider.instances.list()).map(s => s.instanceId)).toContain(created.instanceId);

    await provider.instances.destroy(created.instanceId);
    expect(await provider.instances.getById(created.instanceId)).toBeNull();
  }, 60_000);

  it.skipIf(!live)('returns the whole output of a command that outlives the first wait or passes one answer', async () => {
    const created = await sandbox();
    // 48 KiB at once: more than one answer holds, less than the stream replays.
    const quick = await created.runCommand('head -c 49152 /dev/zero | tr "\\0" a; echo; echo done');
    expect(quick.stdout.length).toBe(49152 + 6);
    // 192 KiB written after the first wait, while the stream follows it.
    const slow = await created.runCommand('sleep 12; for i in $(seq 1 3); do head -c 65536 /dev/zero | tr "\\0" b; echo; done; echo end >&2; exit 4');
    expect(slow.stdout).toBe(`${'b'.repeat(65536)}\n`.repeat(3));
    expect(slow.stderr).toBe('end\n');
    expect(slow.exitCode).toBe(4);
  }, 90_000);

  it.skipIf(!live)('reads a file whole at every size', async () => {
    const created = await sandbox();
    const files = {
      small: 'héllo',
      // 100,001 bytes: past the first read of 64 KiB, so read again whole.
      medium: `a${'é'.repeat(50_000)}`,
      // 2 MiB: past what one read answers, so through the download link.
      large: 'z'.repeat(2 * 1024 * 1024),
    };
    for (const [name, text] of Object.entries(files)) {
      await created.filesystem.writeFile(`/home/user/${name}.txt`, text);
      expect(await created.filesystem.readFile(`/home/user/${name}.txt`)).toBe(text);
    }
  }, 90_000);

  it.skipIf(!live)('refuses to delete a snapshot whose name has other versions', async () => {
    const source = await sandbox();
    const name = testName();
    templates.push(name);
    const first = await provider.snapshot.create(source.instanceId, { name });
    await provider.snapshot.waitUntilReady!(first.id, { timeoutMs: 300_000 });
    const second = await provider.snapshot.create(source.instanceId, { name });
    await provider.snapshot.waitUntilReady!(second.id, { timeoutMs: 300_000 });

    await expect(provider.snapshot.delete(first.id)).rejects.toThrow(/more than one/);
    expect((await provider.snapshot.list()).map(s => s.id)).toContain(second.id);
    await provider.template.delete(name);
    expect((await provider.snapshot.list()).map(s => s.metadata.name)).not.toContain(name);
  }, 400_000);

  it.skipIf(!live)('serves a port privately with its token, and publicly on request', async () => {
    const created = await sandbox();
    await created.filesystem.writeFile('/tmp/site/index.html', 'hello from pethost');
    await created.runCommand('python3 -m http.server 3000 --bind 0.0.0.0 --directory /tmp/site', { background: true });
    await created.runCommand('for i in $(seq 1 50); do curl -sf localhost:3000 >/dev/null && exit 0; sleep 0.2; done; exit 1');

    const link = await getPethostPortLink(created.getInstance(), { port: 3000 });
    expect(await created.getUrl({ port: 3000 })).toBe(link.url);
    expect((await fetch(link.url)).status).toBe(401);
    expect(await (await fetch(link.url, { headers: { 'Pethost-Token': link.token } })).text()).toBe('hello from pethost');

    const url = await created.getUrl({ port: 3000, public: true });
    expect(await (await fetch(url)).text()).toBe('hello from pethost');
    expect(await created.getUrl({ port: 3000, protocol: 'wss', public: true })).toBe(url.replace('https:', 'wss:'));
  }, 90_000);

  it.skipIf(!live)('pauses with memory kept and resumes where it was', async () => {
    const created = await sandbox();
    const pid = (await created.runCommand('nohup sleep 600 >/dev/null 2>&1 & echo $!')).stdout.trim();

    await created.pause!();
    expect((await created.getInfo()).metadata?.state).toBe('PAUSED');

    await created.resume!();
    expect(created.getInstance().record.state).toBe('RUNNING');
    expect((await created.runCommand(`kill -0 ${pid}`)).exitCode).toBe(0);
  }, 120_000);

  it.skipIf(!live)("runs commands as the config's user or a command's own, with files working beside them", async () => {
    const asRoot: PethostRunCommandOptions = { user: 'root' };
    const asUser: PethostRunCommandOptions = { user: 'user' };
    const plain = await sandbox();
    expect((await plain.runCommand('id -un')).stdout).toBe('user\n');
    expect((await plain.runCommand('id -un', asRoot)).stdout).toBe('root\n');

    const rooted = await testProvider({ user: 'root' }).instances.create();
    made.push(rooted);
    expect((await rooted.runCommand('id -un')).stdout).toBe('root\n');
    expect((await rooted.runCommand('id -un', asUser)).stdout).toBe('user\n');
    await rooted.runCommand('mkdir -p /srv/made-by-root');
    await rooted.filesystem.writeFile('/srv/made-by-root/note.txt', 'written beside root');
    expect((await rooted.runCommand('cat /srv/made-by-root/note.txt')).stdout).toBe('written beside root');
  }, 90_000);

  it.skipIf(!live)('deletes a sandbox at the end of its deleteAfterSeconds, however busy it is', async () => {
    const created = await sandbox({ deleteAfterSeconds: 20 });
    expect((await created.getInfo()).metadata?.lifecycle).toMatchObject({ deleteAfterSeconds: 20 });
    const deadline = Date.now() + 90_000;
    // A command every few seconds keeps it busy: only its lifetime ends it.
    while (Date.now() < deadline) {
      const current = await provider.instances.getById(created.instanceId).catch(() => created);
      if (!current) break;
      await created.runCommand('true').catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 3_000));
    }
    expect(await provider.instances.getById(created.instanceId)).toBeNull();
  }, 120_000);

  it.skipIf(!live)('saves a snapshot that a new sandbox starts from', async () => {
    const source = await sandbox();
    await source.filesystem.writeFile('/home/user/kept.txt', 'kept');

    const snapshot = await provider.snapshot.create(source.instanceId, { name: testName() });
    templates.push(snapshot.id);
    await provider.snapshot.waitUntilReady!(snapshot.id, { timeoutMs: 300_000 });

    const copy = await sandbox({ snapshotId: snapshot.id });
    expect(await copy.filesystem.readFile('/home/user/kept.txt')).toBe('kept');
  }, 400_000);
});
