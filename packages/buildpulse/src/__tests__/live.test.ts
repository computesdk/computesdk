import { describe, expect, it } from 'vitest';
import { buildpulse } from '../index';

type Instance = Awaited<ReturnType<ReturnType<typeof buildpulse>['instances']['create']>>;

const live = !!process.env.BUILDPULSE_API_KEY;
const provider = () => buildpulse({});

async function destroy(...instances: Array<Instance | undefined>) {
  for (const instance of instances) await instance?.destroy().catch(() => {});
}

/** Fetches a URL a few times while the server in the sandbox (or a revocation) takes effect. */
async function fetchUntil(url: string, init: RequestInit, ok: (status: number) => boolean): Promise<Response> {
  let res = await fetch(url, init);
  for (let i = 0; i < 20 && !ok(res.status); i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    res = await fetch(url, init);
  }
  return res;
}

describe.skipIf(!live)('buildpulse live: preview URLs and snapshots', () => {
  it('serves a port through a signed URL, a public URL, and a replaced token', async () => {
    const sandbox = await provider().instances.create({ name: 'csdk-live-preview' });
    try {
      const start = await sandbox.runCommand(
        'mkdir -p /root/www && echo preview-ok > /root/www/index.html; cd /root/www; nohup python3 -m http.server 3000 </dev/null >/tmp/http.log 2>&1 &',
      );
      expect(start.exitCode).toBe(0);

      const signed = await sandbox.getUrl({ port: 3000 });
      expect(signed).toMatch(/^https:\/\/.+[?&]bp_preview=/);
      expect(await sandbox.getUrl({ port: 3000 })).toBe(signed);
      const res = await fetchUntil(signed, {}, (s) => s === 200);
      expect(res.status).toBe(200);
      expect((await res.text()).trim()).toBe('preview-ok');

      const bare = new URL(signed);
      bare.search = '';
      expect((await fetch(bare.toString(), { redirect: 'manual' })).status).toBe(401);

      const replaced = await sandbox.getUrl({ port: 3000, newToken: true });
      expect(replaced).not.toBe(signed);
      expect((await fetchUntil(replaced, {}, (s) => s === 200)).status).toBe(200);
      expect((await fetchUntil(signed, { redirect: 'manual' }, (s) => s === 401)).status).toBe(401);

      // Last: once the port is public, any request reaches it, token or not.
      const pub = await sandbox.getUrl({ port: 3000, public: true });
      expect(pub).not.toContain('bp_preview');
      expect((await fetchUntil(pub, {}, (s) => s === 200)).status).toBe(200);
    } finally {
      await destroy(sandbox);
    }
  }, 180_000);

  it('keeps running processes in a full snapshot and boots fresh from a disk snapshot', async () => {
    const p = provider();
    const ids: string[] = [];
    let source: Instance | undefined;
    let full: Instance | undefined;
    let disk: Instance | undefined;
    try {
      source = await p.instances.create({ name: 'csdk-live-snapshot' });
      const setup = await source.runCommand('echo kept > /root/state.txt; nohup sleep 3600 </dev/null >/dev/null 2>&1 & echo $! > /root/sleep.pid');
      expect(setup.exitCode).toBe(0);
      const alive = 'kill -0 "$(cat /root/sleep.pid)" 2>/dev/null && echo alive || echo gone';

      const fullSnap = await p.snapshot!.create(source.instanceId, { name: 'csdk-live-full', metadata: { suite: 'live' } });
      ids.push(fullSnap.id);
      await p.snapshot!.waitUntilReady!(fullSnap.id);
      const diskSnap = await p.snapshot!.create(source.instanceId, { name: 'csdk-live-disk', scope: 'disk' });
      ids.push(diskSnap.id);
      await p.snapshot!.waitUntilReady!(diskSnap.id);
      expect(fullSnap.metadata).toMatchObject({ memory: true, sourceSandboxId: source.instanceId, labels: { suite: 'live' } });
      expect(diskSnap.metadata).toMatchObject({ memory: false });

      const listed = await p.snapshot!.list({ instanceId: source.instanceId });
      expect(listed.map((s: { id: string }) => s.id).sort()).toEqual([...ids].sort());

      full = await p.instances.create({ snapshotId: fullSnap.id });
      expect((await full.runCommand('cat /root/state.txt')).stdout.trim()).toBe('kept');
      expect((await full.runCommand(alive)).stdout.trim()).toBe('alive');

      disk = await p.instances.create({ snapshotId: diskSnap.id });
      expect((await disk.runCommand('cat /root/state.txt')).stdout.trim()).toBe('kept');
      expect((await disk.runCommand(alive)).stdout.trim()).toBe('gone');

      for (const id of ids.splice(0)) await p.snapshot!.delete(id);
      expect(await p.snapshot!.list({ instanceId: source.instanceId })).toEqual([]);
    } finally {
      await destroy(disk, full);
      for (const id of ids) await p.snapshot!.delete(id).catch(() => {});
      await destroy(source);
    }
  }, 300_000);
});
