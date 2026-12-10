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
    expect(copyIn).toHaveBeenLastCalledWith('/home/amber/hello.txt', Buffer.from('amber'));
    expect(copyOut).toHaveBeenLastCalledWith('/home/amber/hello.txt');

    // 2. Opt-out person: null -> /home/agent
    const agentSb = await defaultProvider.sandbox.create({ person: null });
    await agentSb.filesystem.writeFile('agent.txt', 'agent');
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenLastCalledWith('/home/agent/agent.txt', Buffer.from('agent'));

    // 3. Custom person -> /Users/rc (seeds /Users/rc and /Users so neither needs mkdir!)
    const customSb = await defaultProvider.sandbox.create({ person: { name: 'rc', home: '/Users/rc' } });
    await customSb.filesystem.writeFile('notes.txt', 'rc');
    await customSb.filesystem.writeFile('/Users/shared.txt', 'shared');
    expect(exec).not.toHaveBeenCalled();
    expect(copyIn).toHaveBeenCalledWith('/Users/rc/notes.txt', Buffer.from('rc'));
    expect(copyIn).toHaveBeenCalledWith('/Users/shared.txt', Buffer.from('shared'));

    expect(createdPersons).toEqual([
      { name: 'amber', home: '/home/amber' },
      null,
      { name: 'rc', home: '/Users/rc' },
    ]);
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
    expect(copyIn).toHaveBeenLastCalledWith('/home/amber/restored.txt', Buffer.from('from-amber'));

    // External legacy sequence-90 snapshot (/home/agent) not in homeMap probes pwd once on relative path.
    const legacyRestored = await provider.sandbox.create({ snapshotId: LEGACY_SNAP });
    await legacyRestored.filesystem.writeFile('/tmp/abs.txt', 'abs');
    expect(exec).not.toHaveBeenCalled();
    await legacyRestored.filesystem.writeFile('rel1.txt', 'one');
    await legacyRestored.filesystem.writeFile('rel2.txt', 'two');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('pwd');
    expect(copyIn).toHaveBeenCalledWith('/home/agent/rel1.txt', Buffer.from('one'));
    expect(copyIn).toHaveBeenCalledWith('/home/agent/rel2.txt', Buffer.from('two'));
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
});
