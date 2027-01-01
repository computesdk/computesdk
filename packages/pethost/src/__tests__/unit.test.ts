import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sandboxes, SandboxesError } from 'pethost/sandboxes';
import type { Command, CreateSandboxRequest, RunCommandRequest, Sandbox, UpdateSandboxRequest } from 'pethost/sandboxes';
import { pethost } from '../index';
import type { PethostConfig, PethostRunCommandOptions } from '../index';
import { commandText, exitCode, joinOutput } from '../commands';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('pethost standard sizes', () => {
  it.each([
    ['xs', undefined],
    ['sm', undefined],
    ['md', 'SMALL'],
    ['lg', 'DEFAULT'],
    ['xl', 'LARGE'],
    ['2xl', 'XLARGE'],
    ['3xl', undefined],
  ] as const)('%s', (sizeClass, size) => {
    const resolution = pethost({ token: 't' }).sizes.resolve(sizeClass);
    if (size) expect(resolution).toMatchObject({ status: 'supported', nativeOptions: { size } });
    else expect(resolution.status).toBe('unsupported');
  });

  it('rejects the native size alongside sizeClass', () => {
    expect(() => pethost({ token: 't' }).sizes.resolve('md', { size: 'SMALL' })).toThrow(/size/);
  });
});

describe('pethost commands', () => {
  it('exports the env so every part of a compound command sees it', () => {
    expect(commandText('echo "$A"; echo "$A"', { A: `a b $x 'q' "dq"` })).toBe(`export A="a b \\$x 'q' \\"dq\\""\necho "$A"; echo "$A"`);
    expect(commandText('true')).toBe('true');
    expect(() => commandText('true', { 'A-B': 'x' })).toThrow(/Invalid environment variable name/);
  });

  it('maps how a command ended to an exit code', () => {
    const ended = (fields: Partial<Command>) => ({ commandId: 'c', ...fields }) as Command;
    expect(exitCode(ended({ state: 'EXITED', exitCode: 3 }))).toBe(3);
    expect(exitCode(ended({ state: 'TIMED_OUT', exitCode: 137 }))).toBe(124);
    expect(() => exitCode(ended({ state: 'LOST' }))).toThrow(/lost/);
  });

  it('joins a first answer with the stream that followed it, by byte offsets', () => {
    // The stream replayed from before the first answer's text: it alone is the whole.
    expect(joinOutput('cdef', 6n, bytes('abcdefgh'), 8n)).toBe('abcdefgh');
    // The stream began inside the first answer's text: the overlap is not repeated.
    expect(joinOutput('abcdef', 6n, bytes('efgh'), 8n)).toBe('abcdefgh');
    // The stream began after the first answer ended: what lay between is gone.
    expect(joinOutput('ab', 2n, bytes('gh'), 8n)).toBe('abgh');
    // A command that wrote nothing more.
    expect(joinOutput('abc', 3n, bytes(''), 3n)).toBe('abc');
  });
});

describe('pethost config', () => {
  it('asks for a token before any call', async () => {
    const saved = process.env.PETHOST_TOKEN;
    delete process.env.PETHOST_TOKEN;
    try {
      await expect(pethost().instances.create()).rejects.toThrow(/PETHOST_TOKEN/);
    } finally {
      if (saved !== undefined) process.env.PETHOST_TOKEN = saved;
    }
  });

  it('refuses create options of other providers', async () => {
    await expect(pethost({ token: 't' }).instances.create({ memoryMiB: 4096 })).rejects.toThrow(/does not take memoryMiB/);
    await expect(pethost({ token: 't' }).instances.create({ templateId: 'a', snapshotId: 'b' })).rejects.toThrow(/not both/);
  });

  it('declares what pause and snapshots keep', () => {
    const provider = pethost({ token: 't' });
    expect(provider.instances.pause).toEqual({ memory: true });
    expect(provider.snapshot.capabilities).toMatchObject({ scope: 'rootfs', memory: false, source: 'kept', readiness: 'eventual' });
  });
});

/** Creates through a client whose createSandbox and runCommand answer without the network. */
function mockClient() {
  const record = { sandboxId: 'sbx-1', state: 'RUNNING' } as Sandbox;
  const create = vi.spyOn(Sandboxes.prototype, 'createSandbox').mockResolvedValue(record);
  const ended = { commandId: 'c', state: 'EXITED', exitCode: 0, stdout: '', stderr: '' } as unknown as Command;
  const run = vi.spyOn(Sandboxes.prototype, 'runCommand').mockResolvedValue(ended);
  return {
    sent: () => create.mock.calls.map(([request]) => request as CreateSandboxRequest),
    ran: () => run.mock.calls.map(([request]) => request as RunCommandRequest),
  };
}

describe('pethost lifetime and idle timeout', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const lifecycleOf = async (config: PethostConfig, options?: Record<string, unknown>) => {
    const mock = mockClient();
    await pethost({ token: 't', ...config }).instances.create(options);
    return mock.sent()[0].settings?.lifecycle;
  };

  it("keeps a create's own idle timers when it also sets a timeout", async () => {
    expect(await lifecycleOf({}, { timeout: 60_000, settings: { lifecycle: { pauseAfterIdleSeconds: 120, stopAfterIdleSeconds: 600 } } }))
      .toEqual({ pauseAfterIdleSeconds: 120, stopAfterIdleSeconds: 600, deleteAfterSeconds: 60 });
  });

  it('sends timeout as the lifetime (deleteAfterSeconds), rounded up, never as an idle timer', async () => {
    expect(await lifecycleOf({}, { timeout: 90_500 })).toEqual({ deleteAfterSeconds: 91 });
    expect(await lifecycleOf({}, { timeout: 72 * 3_600_000 })).toEqual({ deleteAfterSeconds: 259_200 });
  });

  it('sends idleTimeout as the idle timer, beside the lifetime and the native lifecycle', async () => {
    const native = { lifecycle: { pauseAfterIdleSeconds: 0 } };
    expect(await lifecycleOf({ settings: native }, { idleTimeout: 240_000, timeout: 240_000 }))
      .toEqual({ pauseAfterIdleSeconds: 0, deleteAfterIdleSeconds: 240, deleteAfterSeconds: 240 });
  });

  it('lets timeout win over the native deleteAfterSeconds', async () => {
    expect(await lifecycleOf({}, { deleteAfterSeconds: 60, timeout: 120_000 })).toEqual({ deleteAfterSeconds: 120 });
  });

  it("takes the config's lifetime (timeout or deleteAfterSeconds), which a create's own replaces, 0 included", async () => {
    expect(await lifecycleOf({ deleteAfterSeconds: 3600 })).toEqual({ deleteAfterSeconds: 3600 });
    expect(await lifecycleOf({ timeout: 600_500 })).toEqual({ deleteAfterSeconds: 601 });
    expect(await lifecycleOf({ timeout: 600_000, deleteAfterSeconds: 3600 })).toEqual({ deleteAfterSeconds: 600 });
    expect(await lifecycleOf({ deleteAfterSeconds: 3600 }, { deleteAfterSeconds: 0 })).toEqual({ deleteAfterSeconds: 0 });
    expect(await lifecycleOf({ timeout: 600_000 }, { timeout: 60_000 })).toEqual({ deleteAfterSeconds: 60 });
  });

  it("sends a very long config timeout unchanged, for Pethost to judge", async () => {
    expect(await lifecycleOf({ timeout: 1e13 })).toEqual({ deleteAfterSeconds: 1e10 });
  });

  it("lets a create's native lifecycle replace the config's timers, 0 included", async () => {
    for (const deleteAfterSeconds of [60, 0]) {
      expect(await lifecycleOf({ deleteAfterSeconds: 3600, timeout: 7_200_000 }, { settings: { lifecycle: { deleteAfterSeconds } } }))
        .toEqual({ deleteAfterSeconds });
    }
    for (const deleteAfterIdleSeconds of [60, 0]) {
      expect(await lifecycleOf({ idleTimeout: 600_000 }, { settings: { lifecycle: { deleteAfterIdleSeconds } } }))
        .toEqual({ deleteAfterIdleSeconds });
    }
  });

  it("keeps the config's timers beside another native timer of a create", async () => {
    expect(await lifecycleOf({ deleteAfterSeconds: 3600, idleTimeout: 600_000 }, { settings: { lifecycle: { pauseAfterIdleSeconds: 0 } } }))
      .toEqual({ pauseAfterIdleSeconds: 0, deleteAfterIdleSeconds: 600, deleteAfterSeconds: 3600 });
  });

  it("lets a create's flat options replace its own native timers", async () => {
    const settings = { lifecycle: { deleteAfterSeconds: 60, deleteAfterIdleSeconds: 60 } };
    expect(await lifecycleOf({}, { settings, timeout: 120_000, idleTimeout: 30_000 }))
      .toEqual({ deleteAfterSeconds: 120, deleteAfterIdleSeconds: 30 });
  });

  it("lets a create's native size replace the config's", async () => {
    const mock = mockClient();
    await pethost({ token: 't', size: 'LARGE' }).instances.create({ settings: { size: 'SMALL' } });
    expect(mock.sent()[0].settings?.size).toBe('SMALL');
  });

  it("leaves the template's lifecycle alone when neither is set", async () => {
    expect(await lifecycleOf({})).toBeUndefined();
  });

  it('refuses invalid deleteAfterSeconds values with a clear error', async () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
      await expect(lifecycleOf({ deleteAfterSeconds: bad })).rejects.toThrow(/Pethost deleteAfterSeconds/);
    }
  });
});

describe('pethost extendLifetime', () => {
  const created = new Date('2026-01-01T00:00:00.000Z');
  const lifecycle = { pauseAfterIdleSeconds: 300, stopAfterIdleSeconds: 1800, deleteAfterIdleSeconds: 600, wakeWhenStopped: false };

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** A sandbox made 1000.5 s ago, whose records answer `deleteAfterSeconds` (absent when undefined). */
  async function setup(deleteAfterSeconds: number | undefined, updates: unknown[] = []) {
    vi.useFakeTimers({ toFake: ['Date'], now: created.getTime() + 1_000_500 });
    mockClient();
    const record = {
      sandboxId: 'sbx-1', state: 'RUNNING', revision: 7n, createTime: created,
      settings: { lifecycle: { ...lifecycle, ...(deleteAfterSeconds === undefined ? {} : { deleteAfterSeconds }) } },
    } as unknown as Sandbox;
    vi.spyOn(Sandboxes.prototype, 'getSandbox').mockResolvedValue(record);
    const update = vi.spyOn(Sandboxes.prototype, 'updateSandbox').mockImplementation(async () => {
      const next = updates.shift();
      if (next instanceof Error) throw next;
      return record;
    });
    const provider = pethost({ token: 't' });
    const instance = await provider.instances.create();
    return { provider, instance, sent: () => update.mock.calls.map(([request]) => request as UpdateSandboxRequest) };
  }

  it('declares an unbounded lifetime with no default, and extends', async () => {
    expect(pethost({ token: 't' }).instances.lifetime).toEqual({ unbounded: true, extendable: true });
  });

  it('reports the lifetime (deleteAfterSeconds) as getInfo().timeout, 0 without one', async () => {
    const { instance } = await setup(3600);
    expect((await instance.getInfo()).timeout).toBe(3_600_000);
    vi.restoreAllMocks();
    const none = await setup(undefined);
    expect((await none.instance.getInfo()).timeout).toBe(0);
  });

  it('adds ms to deleteAfterSeconds, in whole seconds, keeping the other timers', async () => {
    const { instance, sent } = await setup(3600);
    await instance.extendLifetime!(600_000);
    expect(sent()).toEqual([{ sandboxId: 'sbx-1', ifRevision: 7n, settings: { lifecycle: { ...lifecycle, deleteAfterSeconds: 4200 } } }]);
  });

  it('adds ms to a deadline further out than ms, never shortening it', async () => {
    const { instance, sent } = await setup(86_400);
    await instance.extendLifetime!(60_000.5);
    expect(sent()[0].settings?.lifecycle?.deleteAfterSeconds).toBe(86_461);
  });

  it('sends a very long extension unchanged, for Pethost to judge', async () => {
    const { instance, sent } = await setup(3600);
    await instance.extendLifetime!(1e13);
    expect(sent()[0].settings?.lifecycle?.deleteAfterSeconds).toBeGreaterThanOrEqual(1e10);
  });

  it('reports createTime + deleteAfterSeconds as getExpiresAt, and extend sends that + ms', async () => {
    const { instance, sent } = await setup(3600);
    const expires = await instance.getExpiresAt!();
    expect(expires).toEqual(new Date(created.getTime() + 3_600_000));
    await instance.extendLifetime!(60_000);
    const seconds = sent()[0].settings!.lifecycle!.deleteAfterSeconds!;
    expect(created.getTime() + seconds * 1000).toBe(expires!.getTime() + 60_000);
  });

  it('reports null for a sandbox without a lifetime', async () => {
    for (const none of [undefined, 0]) {
      const { instance } = await setup(none);
      expect(await instance.getExpiresAt!()).toBeNull();
      vi.restoreAllMocks();
    }
  });

  it('changes nothing for a sandbox without a lifetime', async () => {
    for (const none of [undefined, 0]) {
      const { instance, sent } = await setup(none);
      await instance.extendLifetime!(600_000);
      expect(sent()).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('reads the sandbox again when its settings changed in between', async () => {
    const { instance, sent } = await setup(3600, [new SandboxesError('ABORTED', 'revision changed')]);
    await instance.extendLifetime!(60_000);
    expect(sent()).toHaveLength(2);
    expect(sent()[1].settings?.lifecycle?.deleteAfterSeconds).toBe(3660);
  });
});

describe('pethost command user', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("runs as Pethost's default user unless the config or the command names one", async () => {
    const mock = mockClient();
    const plain = await pethost({ token: 't' }).instances.create();
    await plain.runCommand('id -un');
    const asRoot: PethostRunCommandOptions = { user: 'root' };
    await plain.runCommand('id -un', asRoot);
    expect(mock.ran().map(request => request.user)).toEqual([undefined, 'root']);
  });

  it("runs every command as the config's user, which a command's own user overrides", async () => {
    const mock = mockClient();
    const provider = pethost({ token: 't', user: 'root' });
    const created = await provider.instances.create();
    await created.runCommand('id -un');
    await created.runCommand('id -un', { background: true });
    const asUser: PethostRunCommandOptions = { user: 'user' };
    await created.runCommand('id -un', asUser);
    expect(mock.ran().map(request => request.user)).toEqual(['root', 'root', 'user']);
  });
});
