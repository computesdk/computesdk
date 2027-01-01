import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AmberClient,
  AmberSandbox,
  amber,
  amberProviderTestHooks,
  type AmberConfig,
  type AmberCreateOptions,
  type AmberPerson,
} from '../index.js';

import { amberTestHooks } from '../client.js';

// No test dials the live site ahead of its calls.
amberTestHooks.sitePool.settings.prewarm = false;

const BOX_A = 'box_aaaaaaaaaaaaaaaa';
const SNAP_A = 'box_bbbbbbbbbbbbbbbb';
const RESTORED_A = 'box_cccccccccccccccc';
const LEGACY_SNAP = 'box_dddddddddddddddd';

runProviderTestSuite({
  name: 'amber',
  provider: amber({}),
  supportsFilesystem: true,
  supportsGetUrl: false,
  supportsStreaming: false,
  supportsProcesses: false,
  skipIntegration: !process.env.AMBER_API_KEY && !existsSync(join(homedir(), '.amber', 'key')),
  timeout: 120_000,
});

describe('amber provider person defaults and per-sandbox home resolution', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults ComputeSDK sandbox creation to person { name: "amber", home: "/home/amber" } and allows null or custom overrides', () => {
    expect(amberProviderTestHooks.DEFAULT_PERSON).toEqual({ name: 'amber', home: '/home/amber' });
    expect(amberProviderTestHooks.amberCreateOptions({ apiKey: 'test' }, {}).person).toEqual({
      name: 'amber',
      home: '/home/amber',
    });
    expect(amberProviderTestHooks.amberCreateOptions({ apiKey: 'test', person: null }, {}).person).toBeNull();
    expect(amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', person: { name: 'rc', home: '/Users/rc' } },
      { person: null },
    ).person).toBeNull();
    expect(amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', person: null },
      { person: { name: 'rc', home: '/Users/rc' } },
    ).person).toEqual({ name: 'rc', home: '/Users/rc' });

    // Forking from snapshotId omits person, and rejects explicit person overrides on the restore call.
    expect(amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test', person: { name: 'rc', home: '/Users/rc' } },
      { snapshotId: SNAP_A },
    )).not.toHaveProperty('person');
    expect(() => amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test' },
      { snapshotId: SNAP_A, person: { name: 'rc', home: '/Users/rc' } },
    )).toThrow(/inherit their parent user and home directory/);
    expect(() => amberProviderTestHooks.amberCreateOptions(
      { apiKey: 'test' },
      { snapshotId: SNAP_A, person: null },
    )).toThrow(/inherit their parent user and home directory/);
  });

  it('runs commands as root with the default person, from the provider config or one create, and on a restore', () => {
    for (const [config, options] of [
      [{ apiKey: 'test', user: 'root' }, {}],
      [{ apiKey: 'test' }, { user: 'root' }],
      [{ apiKey: 'test', user: 'builder' }, { user: 'root' }],
    ] as const) {
      expect(amberProviderTestHooks.amberCreateOptions(config, options)).toMatchObject({
        user: 'root',
        person: { name: 'amber', home: '/home/amber' },
      });
    }
    // A named user in one create wins over root in the provider config.
    const named = amberProviderTestHooks.amberCreateOptions({ apiKey: 'test', user: 'root' }, { user: 'builder' });
    expect(named.user).toBe('builder');
    expect(named).not.toHaveProperty('person');
    // A restore keeps its parent's user, and can still ask for root.
    expect(amberProviderTestHooks.amberCreateOptions({ apiKey: 'test' }, { snapshotId: SNAP_A, user: 'root' }).user).toBe('root');
    expect(() => amberProviderTestHooks.amberCreateOptions({ apiKey: 'test' }, { snapshotId: SNAP_A, user: 'builder' }))
      .toThrow(/inherit their parent user and home directory/);
  });

  it('resolves relative filesystem paths to /home/amber by default, /home/agent for person: null, and custom homes', async () => {
    const createdPersons: Array<AmberPerson | null | undefined> = [];
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (
      this: AmberClient,
      options: AmberCreateOptions = {},
    ) {
      createdPersons.push(options.person);
      const home = options.person ? options.person.home : '/home/agent';
      return new AmberSandbox(this, { id: BOX_A, name: options.name }, undefined, home);
    });
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    });
    const copyIn = vi.spyOn(AmberSandbox.prototype, 'copyIn').mockResolvedValue(undefined);
    const copyOut = vi.spyOn(AmberSandbox.prototype, 'copyOut').mockResolvedValue(Buffer.from('ok'));

    // 1. Default ComputeSDK sandbox -> /home/amber (no mkdir needed for home dir!)
    const defaultProvider = amber({ apiKey: 'test-default' });
    const defaultSb = await defaultProvider.sandbox.create({ name: 'default-box' });
    expect(defaultSb.getInstance().name).toBe('default-box');
    await defaultSb.filesystem.writeFile('hello.txt', 'amber');
    await defaultSb.filesystem.readFile('hello.txt');
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenLastCalledWith('/home/amber/hello.txt', Buffer.from('amber'), { createParents: true });
    expect(copyOut).toHaveBeenLastCalledWith('/home/amber/hello.txt');

    // 2. Opt-out person: null -> /home/agent
    const agentSb = await defaultProvider.sandbox.create({ person: null });
    await agentSb.filesystem.writeFile('agent.txt', 'agent');
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenLastCalledWith('/home/agent/agent.txt', Buffer.from('agent'), { createParents: true });

    // 3. Custom person -> /Users/rc (seeds /Users/rc and /Users so neither needs mkdir!)
    const customSb = await defaultProvider.sandbox.create({ person: { name: 'rc', home: '/Users/rc' } });
    await customSb.filesystem.writeFile('notes.txt', 'rc');
    await customSb.filesystem.writeFile('/Users/shared.txt', 'shared');
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenCalledWith('/Users/rc/notes.txt', Buffer.from('rc'), { createParents: true });
    expect(copyIn).toHaveBeenCalledWith('/Users/shared.txt', Buffer.from('shared'), { createParents: true });

    expect(createdPersons).toEqual([
      { name: 'amber', home: '/home/amber' },
      null,
      { name: 'rc', home: '/Users/rc' },
    ]);
  });

  it('normalizes provider and per-sandbox usernames while preserving explicit person overrides', async () => {
    const config = { apiKey: 'test', user: ' worker ' };
    expect(amberProviderTestHooks.amberCreateOptions(config)).toMatchObject({ user: 'worker' });
    expect(amberProviderTestHooks.amberCreateOptions(config, { user: ' different ' })).toMatchObject({ user: 'different' });
    expect(amberProviderTestHooks.amberCreateOptions(config, { person: null })).toMatchObject({ person: null });
    expect(amberProviderTestHooks.amberCreateOptions(config, { snapshotId: SNAP_A })).not.toHaveProperty('user');
    expect(() => amberProviderTestHooks.amberCreateOptions(config, { snapshotId: SNAP_A, user: 'worker' }))
      .toThrow(/inherit their parent user/);
    expect(() => amberProviderTestHooks.amberCreateOptions(config, { user: 'bad/user' })).toThrow(/Amber user must match/);
    expect(amberProviderTestHooks.clientFor(config)).toBe(amberProviderTestHooks.clientFor({ ...config, user: 'worker' }));
    expect(amberProviderTestHooks.clientFor(config)).not.toBe(amberProviderTestHooks.clientFor({ ...config, user: 'other' }));
  });

  it('inherits homeDir across snapshot/restore and probes pwd once for external legacy /home/agent snapshots', async () => {
    const homeMap = new Map<string, string>();
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (
      this: AmberClient,
      options: AmberCreateOptions = {},
    ) {
      const home = options.person ? options.person.home : '/home/agent';
      homeMap.set(BOX_A, home);
      return new AmberSandbox(this, { id: BOX_A }, undefined, home);
    });
    vi.spyOn(AmberClient.prototype, 'fork').mockImplementation(async function (
      this: AmberClient,
      parentId: string,
      options = {},
    ) {
      const inherited = homeMap.get(parentId);
      const id = options.ttlSeconds === null ? SNAP_A : RESTORED_A;
      if (inherited !== undefined) homeMap.set(id, inherited);
      return new AmberSandbox(
        this,
        { id, fork_of: parentId, labels: options.labels },
        undefined,
        inherited ?? null,
      );
    });
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockImplementation(async (cmd) => ({
      stdout: cmd === 'pwd' ? '/home/agent\n' : '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    }));
    const copyIn = vi.spyOn(AmberSandbox.prototype, 'copyIn').mockResolvedValue(undefined);

    const provider = amber({ apiKey: 'test-inherit' });
    const source = await provider.sandbox.create();
    const snap = await provider.snapshot!.create(source.sandboxId);
    const restored = await provider.sandbox.create({ snapshotId: snap.id });
    await restored.filesystem.writeFile('restored.txt', 'from-amber');
    // Known in-process ancestry needs zero pwd probes and zero mkdir calls.
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenLastCalledWith('/home/amber/restored.txt', Buffer.from('from-amber'), { createParents: true });

    // External legacy sequence-90 snapshot (/home/agent) not in homeMap probes pwd once on relative path.
    const legacyRestored = await provider.sandbox.create({ snapshotId: LEGACY_SNAP });
    await legacyRestored.filesystem.writeFile('/tmp/abs.txt', 'abs');
    expect(exec).not.toHaveBeenCalled();
    await legacyRestored.filesystem.writeFile('rel1.txt', 'one');
    await legacyRestored.filesystem.writeFile('rel2.txt', 'two');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('pwd', { asRoot: false });
    expect(copyIn).toHaveBeenCalledWith('/home/agent/rel1.txt', Buffer.from('one'), { createParents: true });
    expect(copyIn).toHaveBeenCalledWith('/home/agent/rel2.txt', Buffer.from('two'), { createParents: true });
  });

  it('caches equivalent serializable person configs and keeps accessor-backed person objects lazy', () => {
    const c1 = amberProviderTestHooks.clientFor({
      apiKey: 'serial-person-key',
      person: { name: 'amber', home: '/home/amber' },
    });
    const c2 = amberProviderTestHooks.clientFor({
      apiKey: 'serial-person-key',
      person: { name: 'amber', home: '/home/amber' },
    });
    const cNull = amberProviderTestHooks.clientFor({
      apiKey: 'serial-person-key',
      person: null,
    });
    expect(c1).toBe(c2);
    expect(c1).not.toBe(cNull);

    let getterReads = 0;
    const lazyPerson = Object.defineProperties({}, {
      name: {
        enumerable: true,
        get: () => {
          getterReads += 1;
          return 'rc';
        },
      },
      home: { enumerable: true, value: '/Users/rc' },
    }) as AmberPerson;
    const lazyConfig: AmberConfig = { apiKey: 'serial-person-key', person: lazyPerson };

    // Constructing amber(lazyConfig) must not read the person.name getter eagerly.
    amber(lazyConfig);
    expect(getterReads).toBe(0);

    const accessorClient = amberProviderTestHooks.clientFor(lazyConfig);
    expect(getterReads).toBe(1);
    expect(amberProviderTestHooks.clientFor({
      apiKey: 'serial-person-key',
      person: { name: 'rc', home: '/Users/rc' },
    })).not.toBe(accessorClient);
  });

  it('maps suspended, paused, and deleting states to status "stopped" in getInfo() while preserving size and name', async () => {
    let currentState = 'running';
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (
      this: AmberClient,
      options: AmberCreateOptions = {},
    ) {
      return new AmberSandbox(
        this,
        {
          id: BOX_A,
          state: currentState,
          size: options.size ?? 'm',
          name: options.name ?? 'lifecycle-box',
          created_at: '2026-12-10T00:00:00Z',
        },
        undefined,
        options.person ? options.person.home : '/home/agent',
      );
    });
    vi.spyOn(AmberClient.prototype, 'pause').mockImplementation(async () => {
      currentState = 'suspended';
      return { id: BOX_A, state: 'suspended' };
    });
    vi.spyOn(AmberClient.prototype, 'resume').mockImplementation(async () => {
      currentState = 'running';
      return { id: BOX_A, state: 'running' };
    });
    const boxInfo = vi.spyOn(AmberClient.prototype, 'boxInfo').mockImplementation(async () => ({
      id: BOX_A,
      state: currentState,
      created_at: '2026-12-10T00:00:00Z',
    }));

    const provider = amber({ apiKey: 'test-status' });
    const sandbox = await provider.sandbox.create({ name: 'lifecycle-box', size: 'm' });
    const native = sandbox.getInstance();

    await native.pause();
    expect(boxInfo).not.toHaveBeenCalled();
    const waited = await native.waitUntilPaused();
    expect(waited.state).toBe('suspended');
    expect(waited.size).toBe('m');
    expect(waited.name).toBe('lifecycle-box');
    expect(boxInfo).not.toHaveBeenCalled();

    const suspendedInfo = await sandbox.getInfo();
    expect(suspendedInfo.status).toBe('stopped');
    expect(suspendedInfo.metadata).toMatchObject({
      state: 'suspended',
      size: 'm',
      name: 'lifecycle-box',
    });

    for (const stoppedState of ['paused', 'deleting']) {
      currentState = stoppedState;
      const info = await sandbox.getInfo();
      expect(info.status).toBe('stopped');
      expect(info.metadata).toMatchObject({ state: stoppedState, size: 'm', name: 'lifecycle-box' });
    }

    await native.resume();
    const runningInfo = await sandbox.getInfo();
    expect(runningInfo.status).toBe('running');
    expect(runningInfo.metadata).toMatchObject({
      state: 'running',
      size: 'm',
      name: 'lifecycle-box',
    });
  });

  it('fails closed on relative filesystem operations when pwd probe fails or returns a forbidden root', async () => {
    vi.spyOn(AmberClient.prototype, 'fork').mockImplementation(async function (this: AmberClient) {
      return new AmberSandbox(this, { id: RESTORED_A, fork_of: LEGACY_SNAP }, undefined, null);
    });
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec')
      .mockResolvedValueOnce({ stdout: '', stderr: 'transient fault', exitCode: 1, durationMs: 1 })
      .mockResolvedValueOnce({ stdout: '/etc\n', stderr: '', exitCode: 0, durationMs: 1 })
      .mockResolvedValueOnce({ stdout: '/home/agent\n', stderr: '', exitCode: 0, durationMs: 1 });
    const copyIn = vi.spyOn(AmberSandbox.prototype, 'copyIn').mockResolvedValue(undefined);

    const provider = amber({ apiKey: 'test-pwd-fail-closed' });
    const restored = await provider.sandbox.create({ snapshotId: LEGACY_SNAP });

    await expect(restored.filesystem.writeFile('secret.txt', 'x'))
      .rejects.toThrow('Amber could not resolve sandbox home directory');
    await expect(restored.filesystem.writeFile('secret.txt', 'x'))
      .rejects.toThrow('Amber could not resolve sandbox home directory');
    expect(copyIn).not.toHaveBeenCalled();

    // Once pwd returns a valid home directory, relative paths succeed without having been poisoned earlier.
    await restored.filesystem.writeFile('secret.txt', 'x');
    expect(exec).toHaveBeenCalledTimes(3);
    expect(copyIn).toHaveBeenCalledWith('/home/agent/secret.txt', Buffer.from('x'), { createParents: true });
  });

  it('probes the home of an external sandbox as its own user, not as root, on a provider set to root', async () => {
    vi.spyOn(AmberClient.prototype, 'get').mockImplementation(async function (this: AmberClient, id: string) {
      return new AmberSandbox(this, { id, state: 'running' }, undefined, null);
    });
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockImplementation(async (cmd, options) => ({
      // Root's own home is /root, where the sandbox's own user cannot write.
      stdout: cmd === 'pwd' ? (options?.asRoot === false ? '/home/amber\n' : '/root\n') : '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    }));
    const copyIn = vi.spyOn(AmberSandbox.prototype, 'copyIn').mockResolvedValue(undefined);

    const provider = amber({ apiKey: 'test-external-root', user: 'root' });
    const sb = (await provider.sandbox.getById(BOX_A))!;
    await sb.filesystem.writeFile('rel.txt', 'one');
    expect(exec).toHaveBeenCalledWith('pwd', { asRoot: false });
    expect(sb.getInstance().homeDir).toBe('/home/amber');
    expect(copyIn).toHaveBeenCalledWith('/home/amber/rel.txt', Buffer.from('one'), { createParents: true });
  });

  it('probes pwd lazily once for unconfirmed external sandboxes fetched via getById while skipping probes on absolute paths', async () => {
    vi.spyOn(AmberClient.prototype, 'get').mockImplementation(async function (this: AmberClient, id: string) {
      return new AmberSandbox(this, { id, state: 'running' }, undefined, null);
    });
    const exec = vi.spyOn(AmberSandbox.prototype, 'exec').mockImplementation(async (cmd) => ({
      stdout: cmd === 'pwd' ? '/Users/rc\n' : '',
      stderr: '',
      exitCode: 0,
      durationMs: 1,
    }));
    const copyIn = vi.spyOn(AmberSandbox.prototype, 'copyIn').mockResolvedValue(undefined);

    const provider = amber({ apiKey: 'test-external-get' });
    const sb = (await provider.sandbox.getById(BOX_A))!;
    expect(sb.getInstance().homeDirKnown).toBe(false);

    // Absolute paths never run a pwd probe.
    await sb.filesystem.writeFile('/tmp/fast.txt', 'abs');
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenCalledWith('/tmp/fast.txt', Buffer.from('abs'), { createParents: true });

    // First relative path probes pwd once, and caches the result for subsequent relative paths.
    await sb.filesystem.writeFile('rel1.txt', 'one');
    await sb.filesystem.writeFile('rel2.txt', 'two');
    expect(sb.getInstance().homeDirKnown).toBe(true);
    expect(sb.getInstance().homeDir).toBe('/Users/rc');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('pwd', { asRoot: false });
    expect(copyIn).toHaveBeenCalledWith('/Users/rc/rel1.txt', Buffer.from('one'), { createParents: true });
    expect(copyIn).toHaveBeenCalledWith('/Users/rc/rel2.txt', Buffer.from('two'), { createParents: true });
  });

  it('forwards trimmed non-empty templateId to client.create, omits blank templateId, and rejects invalid templateId slugs', async () => {
    const createCalls: AmberCreateOptions[] = [];
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (
      this: AmberClient,
      options: AmberCreateOptions = {},
    ) {
      createCalls.push({ ...options });
      return new AmberSandbox(this, { id: BOX_A, template: options.template }, undefined, '/home/amber');
    });

    const provider = amber({ apiKey: 'test-template-id' });
    await provider.sandbox.create();
    await provider.sandbox.create({ templateId: '   ' });
    await provider.sandbox.create({ templateId: 'ubuntu-24-04' });
    await provider.sandbox.create({ sizeClass: 'md', templateId: '  ubuntu-24-04  ' });

    expect(createCalls).toHaveLength(4);
    expect('template' in createCalls[0]).toBe(false);
    expect('template' in createCalls[1]).toBe(false);
    expect(createCalls[2]).toMatchObject({ size: 'mu', template: 'ubuntu-24-04' });
    expect(createCalls[3]).toMatchObject({ size: 's', template: 'ubuntu-24-04' });

    for (const invalid of ['../ubuntu', '.bad', 'ubuntu.24', 'ubuntu-24.04', 'bad slug', `a${'b'.repeat(64)}`, 42 as unknown as string]) {
      await expect(provider.sandbox.create({ templateId: invalid })).rejects.toThrow('Amber template must match');
    }
    expect(createCalls).toHaveLength(4);

    // The service's rule (crates/amber-api/src/rules.rs, template_name): letters of either case, digits, dashes and
    // underscores, 1 to 64 of them. A dot is never part of a name.
    for (const valid of ['Ubuntu_24-04', '-ubuntu', '_ubuntu', 'u', 't'.repeat(64)]) {
      await provider.sandbox.create({ templateId: valid });
      expect(createCalls.at(-1)).toMatchObject({ template: valid });
    }
    createCalls.length = 4;
    await expect(provider.sandbox.create({ snapshotId: SNAP_A, templateId: 'ubuntu-24-04' }))
      .rejects.toThrow(/snapshotId cannot be combined with templateId/);
    expect(createCalls).toHaveLength(4);
  });
});

describe('amber provider volumes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const VOL = 'vol_aaaaaaaaaaaaaaaa';
  const data = (more: Record<string, unknown> = {}) => ({
    id: VOL, name: 'cache', labels: {}, size_gib: 4, state: 'new', attached: [], stored_bytes: null, ...more,
  });

  it('makes a volume in whole GiB, rounding bytes up, and 4 GiB when no size is given', async () => {
    const made = vi.spyOn(AmberClient.prototype, 'createVolume').mockImplementation(async (options) => data({ name: options.name ?? null }));
    const provider = amber({ apiKey: 'test-volumes' });
    // The volumes benchmark asks for no size and writes about 263 MiB.
    expect(await provider.volume!.create({ name: 'bench vol/1' })).toMatchObject({ id: VOL, name: 'bench vol-1' });
    await provider.volume!.create({ name: 'a', sizeBytes: 263 * 1024 * 1024 });
    await provider.volume!.create({ name: 'b', sizeBytes: 5 * 1024 ** 3 + 1 });
    await provider.volume!.create({ name: 'c', sizeGib: 64 });
    expect(made.mock.calls.map(([options]) => options)).toEqual([
      { sizeGib: 4, name: 'bench vol-1' },
      { sizeGib: 1, name: 'a' },
      { sizeGib: 6, name: 'b' },
      { sizeGib: 64, name: 'c' },
    ]);
    await expect(provider.volume!.create({ name: 'd', sizeBytes: 65 * 1024 ** 3 })).rejects.toThrow(/64 GiB at most/);
    for (const size of [{ sizeGib: 0 }, { sizeGib: -5 }, { sizeGib: Number.NaN }, { sizeBytes: 0 }, { sizeBytes: -1 }]) {
      await expect(provider.volume!.create({ name: 'e', ...size })).rejects.toThrow(/greater than zero/);
    }
    expect(made).toHaveBeenCalledTimes(4);
  });

  it('finds a volume by ID or by name, lists volumes, and gives null for one that is not there', async () => {
    const byId = vi.spyOn(AmberClient.prototype, 'getVolume').mockImplementation(async (id) => (id === VOL ? data() : null));
    vi.spyOn(AmberClient.prototype, 'listVolumes').mockResolvedValue([data(), data({ id: 'vol_bbbbbbbbbbbbbbbb', name: null })]);
    const provider = amber({ apiKey: 'test-volumes' });
    expect(await provider.volume!.get(VOL)).toMatchObject({ id: VOL, name: 'cache' });
    expect(await provider.volume!.get('cache')).toMatchObject({ id: VOL, name: 'cache' });
    expect(await provider.volume!.get('vol_cccccccccccccccc')).toBeNull();
    expect(await provider.volume!.get('other')).toBeNull();
    expect(byId).toHaveBeenCalledTimes(2);
    expect((await provider.volume!.list!()).map((v) => [v.id, v.name])).toEqual([
      [VOL, 'cache'],
      ['vol_bbbbbbbbbbbbbbbb', 'vol_bbbbbbbbbbbbbbbb'],
    ]);
  });

  it('deletes a volume by name, waits out a busy one, and is quiet about one that is gone', async () => {
    vi.spyOn(AmberClient.prototype, 'listVolumes').mockResolvedValue([data()]);
    const busy = Object.assign(new Error('Amber site request failed (409, busy)'), { status: 409, code: 'busy' });
    const gone = Object.assign(new Error('Amber site request failed (404, not_found)'), { status: 404, code: 'not_found' });
    const deleted = vi.spyOn(AmberClient.prototype, 'deleteVolume')
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce(data())
      .mockRejectedValueOnce(gone);
    const provider = amber({ apiKey: 'test-volumes' });
    await provider.volume!.delete('cache');
    await provider.volume!.delete(VOL);
    await provider.volume!.delete('not-there');
    expect(deleted.mock.calls).toEqual([[VOL], [VOL], [VOL]]);
  });

  it('refuses at once to delete a volume that a sandbox holds, and waits out a busy one first', async () => {
    const site = vi.spyOn(AmberClient.prototype as unknown as { requestSite: (...args: unknown[]) => Promise<unknown> }, 'requestSite')
      .mockRejectedValue(new Error('unexpected site request'))
      .mockRejectedValueOnce(Object.assign(new Error('Amber site request failed (409, busy)'), { status: 409, code: 'busy' }))
      .mockRejectedValueOnce(Object.assign(new Error('Amber site request failed (409, volume_in_use)'), { status: 409, code: 'volume_in_use' }));
    const provider = amber({ apiKey: 'test-volumes' });
    const started = Date.now();
    await expect(provider.volume!.delete(VOL)).rejects.toMatchObject({ code: 'volume_in_use', volumeHeld: true });
    // One wait of 500 ms after busy, and none after volume_in_use.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(site.mock.calls.map((call) => [call[0], call[1]])).toEqual([
      ['DELETE', `/api/v1/volumes/${VOL}`],
      ['DELETE', `/api/v1/volumes/${VOL}`],
    ]);
  });

  it('mounts a unified volume by handle or by name, read-only when asked, and passes an Amber mount through', async () => {
    const mounts: unknown[] = [];
    vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient, options: AmberCreateOptions = {}) {
      mounts.push(options.volumes);
      return new AmberSandbox(this, { id: BOX_A }, undefined, '/home/amber');
    });
    const listed = vi.spyOn(AmberClient.prototype, 'listVolumes').mockResolvedValue([data()]);
    const provider = amber({ apiKey: 'test-volumes' });
    await provider.sandbox.create({ volumes: [{ volume: { id: VOL, name: 'cache' }, mountPath: '/data' }] });
    await provider.sandbox.create({ volumes: [{ volume: 'cache', mountPath: '/data', readOnly: true }] });
    await provider.sandbox.create({ volumes: [{ id: VOL, mountPath: '/data', mode: 'ro' }] as never });
    await provider.sandbox.create({ volumes: [] });
    expect(mounts).toEqual([
      [{ id: VOL, mountPath: '/data', mode: 'rw' }],
      [{ id: VOL, mountPath: '/data', mode: 'ro' }],
      [{ id: VOL, mountPath: '/data', mode: 'ro' }],
      undefined,
    ]);
    expect(listed).toHaveBeenCalledTimes(1);
    await expect(provider.sandbox.create({ volumes: [{ volume: 'missing', mountPath: '/data' }] }))
      .rejects.toThrow(/no volume named "missing"/);
  });

  it('refuses a name that two volumes share for get, delete and mount, and still takes an ID or a handle', async () => {
    const OTHER = 'vol_bbbbbbbbbbbbbbbb';
    // Amber lists the newest volume first, and both are named "dup".
    const listed = vi.spyOn(AmberClient.prototype, 'listVolumes').mockResolvedValue([
      data({ id: OTHER, name: 'dup' }),
      data({ name: 'dup' }),
    ]);
    const byId = vi.spyOn(AmberClient.prototype, 'getVolume').mockImplementation(async (id) => data({ id, name: 'dup' }));
    const deleted = vi.spyOn(AmberClient.prototype, 'deleteVolume').mockImplementation(async (id) => data({ id, name: 'dup' }));
    const mounts: unknown[] = [];
    const create = vi.spyOn(AmberClient.prototype, 'create').mockImplementation(async function (this: AmberClient, options: AmberCreateOptions = {}) {
      mounts.push(options.volumes);
      return new AmberSandbox(this, { id: BOX_A }, undefined, '/home/amber');
    });
    const provider = amber({ apiKey: 'test-volumes' });
    const ambiguous = /Amber has 2 volumes named "dup"; pass a volume ID or handle instead\./;

    await expect(provider.volume!.get('dup')).rejects.toThrow(ambiguous);
    await expect(provider.volume!.delete('dup')).rejects.toThrow(ambiguous);
    await expect(provider.sandbox.create({ volumes: [{ volume: 'dup', mountPath: '/data' }] })).rejects.toThrow(ambiguous);
    expect(deleted).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(byId).not.toHaveBeenCalled();
    expect(listed).toHaveBeenCalledTimes(3);

    // An ID or a handle with an ID names one volume, so the shared name does not matter and no list is read.
    listed.mockClear();
    expect(await provider.volume!.get(VOL)).toMatchObject({ id: VOL, name: 'dup' });
    await provider.volume!.delete(OTHER);
    await provider.sandbox.create({ volumes: [{ volume: { id: VOL, name: 'dup' }, mountPath: '/data' }] });
    await provider.sandbox.create({ volumes: [{ volume: OTHER, mountPath: '/data', readOnly: true }] });
    expect(deleted.mock.calls).toEqual([[OTHER]]);
    expect(mounts).toEqual([
      [{ id: VOL, mountPath: '/data', mode: 'rw' }],
      [{ id: OTHER, mountPath: '/data', mode: 'ro' }],
    ]);
    expect(listed).not.toHaveBeenCalled();

    // A name that no volume has: get gives null, delete does nothing, and a mount is refused.
    expect(await provider.volume!.get('missing')).toBeNull();
    await provider.volume!.delete('missing');
    await expect(provider.sandbox.create({ volumes: [{ volume: 'missing', mountPath: '/data' }] }))
      .rejects.toThrow(/no volume named "missing"/);
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('refuses two volumes, and a volume with a snapshot', async () => {
    const create = vi.spyOn(AmberClient.prototype, 'create');
    const fork = vi.spyOn(AmberClient.prototype, 'fork');
    const provider = amber({ apiKey: 'test-volumes' });
    const mount = { volume: VOL, mountPath: '/data' };
    await expect(provider.sandbox.create({ volumes: [mount, { ...mount, mountPath: '/more' }] })).rejects.toThrow(/one volume at most/);
    await expect(provider.sandbox.create({ snapshotId: SNAP_A, volumes: [mount] })).rejects.toThrow(/snapshotId cannot be combined with volumes/);
    expect(create).not.toHaveBeenCalled();
    expect(fork).not.toHaveBeenCalled();
  });

  it('snapshots a sandbox that holds a volume without the volume (VOL-5)', async () => {
    const child = (labels?: Record<string, string>) => new AmberSandbox({} as AmberClient, { id: SNAP_A, labels });
    const fork = vi.spyOn(AmberClient.prototype, 'fork').mockImplementation(async (_parent, options) => child(options?.labels));
    const holds = vi.spyOn(AmberClient.prototype, 'holdsVolume').mockReturnValue(true);
    const provider = amber({ apiKey: 'test-volumes' });
    await provider.snapshot!.create(BOX_A);
    expect(fork.mock.calls[0][1]).toMatchObject({ ttlSeconds: null, prewarm: false, detachVolumes: true });

    // A sandbox this client did not make: the host says it holds a volume, and the snapshot asks again without it.
    holds.mockReturnValue(false);
    fork.mockClear();
    fork.mockRejectedValueOnce(Object.assign(new Error('Amber Door request failed (409, volume_attached)'), { status: 409, code: 'volume_attached' }));
    await provider.snapshot!.create(BOX_A);
    expect(fork.mock.calls.map(([, options]) => options?.detachVolumes)).toEqual([undefined, true]);

    // Any other refusal is the caller's to see.
    fork.mockClear();
    fork.mockRejectedValueOnce(Object.assign(new Error('Amber Door request failed (409, busy)'), { status: 409, code: 'busy' }));
    await expect(provider.snapshot!.create(BOX_A)).rejects.toThrow(/busy/);
    expect(fork).toHaveBeenCalledTimes(1);
  });
});
