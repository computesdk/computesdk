import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultUsers, fullCatalog, startFake, type Fake } from '@testmuai/embody-sdk/fake';
import { runProviderTestSuite } from '@computesdk/test-utils';

import { embody, type EmbodyConfig } from '../index';

runProviderTestSuite({
  name: 'embody',
  provider: embody({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  supportsGetUrl: false,
  timeout: 120_000,
  skipIntegration: !process.env.LT_USERNAME || !process.env.LT_ACCESS_KEY,
});

// The Embody SDK ships an in-process fake of its API, so these run offline.
describe('embody adapter', () => {
  let fake: Fake;
  let config: EmbodyConfig;

  beforeAll(async () => {
    const catalog = { ...fullCatalog, macos_templates: ['macos-tahoe', 'macos-sequoia'] };
    fake = await startFake({ timings: { queueMs: 1, provisionMs: 5 }, users: defaultUsers.map((user) => ({ ...user, catalog })) });
    config = { ...fake.credentials('alice'), baseUrl: fake.url };
  });
  afterAll(() => fake.close());
  afterEach(() => {
    fake.faults.length = 0;
    vi.unstubAllEnvs();
  });

  const make = (extra: EmbodyConfig = {}) => embody({ ...config, ...extra });
  const execBodies = (id: string) =>
    fake
      .machine(id)
      .calls.filter((call) => call.path === '/exec')
      .map((call) => call.body as { command: string; env?: Record<string, string>; timeout_seconds: number });

  it('names the missing credentials', async () => {
    vi.stubEnv('LT_USERNAME', '');
    vi.stubEnv('LT_ACCESS_KEY', '');
    await expect(embody({}).instances.create()).rejects.toThrow(/LT_USERNAME and LT_ACCESS_KEY/);
  });

  it('leases ubuntu for 30 minutes by default, idle for as long', async () => {
    const sandbox = await make().instances.create();
    const { view } = sandbox.getInstance().lease;
    expect(view).toMatchObject({ template: 'ubuntu', ttl_seconds: 1800, idle_timeout_seconds: 1800 });
    await sandbox.destroy();
  });

  it('maps timeout, name and metadata', async () => {
    const sandbox = await make({ timeout: 120_000 }).instances.create({ timeout: 90_500, name: 'ci', metadata: { job: 'a', n: 1 } });
    const { view } = sandbox.getInstance().lease;
    expect(view).toMatchObject({ ttl_seconds: 91, idle_timeout_seconds: 91, name: 'ci', labels: { job: 'a' } });
    await sandbox.destroy();
  });

  it('caps the idle timeout at 4 hours and raises a short lifetime to the 60 s minimum', async () => {
    const long = await make().instances.create({ timeout: 6 * 3_600_000 });
    expect(long.getInstance().lease.view).toMatchObject({ ttl_seconds: 21600, idle_timeout_seconds: 14400 });
    const short = await make().instances.create({ timeout: 1_000 });
    expect(short.getInstance().lease.view.ttl_seconds).toBe(60);
    await Promise.all([long.destroy(), short.destroy()]);
  });

  it('boots a Mac for os: macos and keeps an explicit macOS template', async () => {
    expect(make().os.list()).toEqual(['linux', 'macos']);
    for (const [options, extra, template] of [
      [{ os: 'macos' }, {}, 'macos-tahoe'],
      [{ os: 'macos' }, { template: 'macos-sequoia' }, 'macos-sequoia'],
      [{ os: 'macos', templateId: 'macos-sequoia' }, {}, 'macos-sequoia'],
      [{ os: 'linux' }, { template: 'macos-sequoia' }, 'ubuntu'],
    ] as const) {
      const sandbox = await make(extra).instances.create(options);
      expect(sandbox.getInstance().lease.template).toBe(template);
      await sandbox.destroy();
    }
  });

  it('refuses what it cannot create before leasing', async () => {
    const before = fake.requests.length;
    await expect(make().instances.create({ os: 'linux', templateId: 'macos-tahoe' })).rejects.toThrow(/does not boot linux/);
    await expect(make().instances.create({ templateId: 'real-ios' })).rejects.toThrow(/not supported/);
    await expect(make().instances.create({ snapshotId: 's' })).rejects.toThrow(/does not support snapshotId/);
    expect(fake.requests.length).toBe(before);
  });

  it('passes env natively, changes directory in the shell and allows at most 10 minutes', async () => {
    const sandbox = await make().instances.create({ envs: { A: '1', B: '1' } });
    await sandbox.runCommand('echo hi', { cwd: '/a "b"', env: { B: '2' } });
    await sandbox.runCommand('echo hi', { timeout: 1_500 });
    await sandbox.runCommand('echo hi', { timeout: 900_000 });
    const [first, second, third] = execBodies(sandbox.sandboxId);
    expect(first).toMatchObject({ command: 'cd -- "/a \\"b\\"" || exit 1\necho hi', env: { A: '1', B: '2' }, timeout_seconds: 600 });
    expect(second.timeout_seconds).toBe(2);
    expect(third.timeout_seconds).toBe(600);
    await sandbox.destroy();
  });

  it('reports a timed out command as exit code 124', async () => {
    const sandbox = await make().instances.create();
    fake.inject({
      path: /\/exec$/,
      status: 200,
      body: { exit_code: -1, stdout: 'partial', stderr: '', duration_ms: 1000, timed_out: true, output_truncated: false },
      times: 1,
    });
    expect(await sandbox.runCommand('sleep 9', { timeout: 1000 })).toMatchObject({ exitCode: 124, stdout: 'partial' });
    await sandbox.destroy();
  });

  it('reads and writes files, relative paths from the home directory', async () => {
    const sandbox = await make().instances.create();
    await sandbox.filesystem.writeFile('/tmp/a b.txt', 'héllo');
    expect(await sandbox.filesystem.readFile('/tmp/a b.txt')).toBe('héllo');
    await sandbox.filesystem.writeFile('rel.txt', 'x');
    expect(await sandbox.filesystem.readFile('rel.txt')).toBe('x');
    await expect(sandbox.filesystem.readFile('/none')).rejects.toThrow(/ENOENT/);
    await sandbox.destroy();
  });

  it('finds live desktops only, and destroys twice without an error', async () => {
    const compute = make();
    const sandbox = await compute.instances.create();
    expect((await compute.instances.getById(sandbox.sandboxId))?.sandboxId).toBe(sandbox.sandboxId);
    expect((await compute.instances.list()).map((s) => s.sandboxId)).toEqual([sandbox.sandboxId]);
    expect(await sandbox.getInfo()).toMatchObject({ status: 'running', provider: 'embody', timeout: 1_800_000 });

    await sandbox.destroy();
    await compute.instances.destroy(sandbox.sandboxId);
    expect(await compute.instances.getById(sandbox.sandboxId)).toBeNull();
    expect(await compute.instances.getById('lse-desktop-linux-none')).toBeNull();
    expect(await compute.instances.list()).toEqual([]);
    expect((await sandbox.getInfo()).status).toBe('stopped');
  });

  it('extends the deadline, and says when the plan maximum cut it short', async () => {
    const sandbox = await make().instances.create({ timeout: 600_000 });
    const before = await sandbox.getExpiresAt!();
    await sandbox.extendLifetime!(300_000);
    const after = await sandbox.getExpiresAt!();
    expect(Math.abs(after!.getTime() - before!.getTime() - 300_000)).toBeLessThan(2_000);
    await expect(sandbox.extendLifetime!(24 * 3_600_000)).rejects.toThrow(/maximum lifetime/);
    await sandbox.destroy();
  });

  it('declares the plan lifetime', () => {
    expect(make().sandbox.lifetime).toMatchObject({ maxMs: 1_800_000, extendable: true });
    expect(make({ lifetimePlan: 'team' }).sandbox.lifetime).toMatchObject({ maxMs: 21_600_000 });
    expect(() => make({ lifetimePlan: 'gold' as never })).toThrow(/lifetimePlan must be one of/);
  });

  it('releases a lease whose readiness could not be read', async () => {
    fake.inject({ method: 'GET', path: /^\/v1\/leases\/[^/]+$/, status: 502, body: { error: 'bad gateway' } });
    await expect(make().instances.create()).rejects.toThrow();
    fake.faults.length = 0;
    expect(await make().instances.list()).toEqual([]);
  });
});
