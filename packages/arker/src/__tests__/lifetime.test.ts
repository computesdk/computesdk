import { Arker, VM } from '@arker-ai/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { arker } from '../index';

const RULE = 'computesdk-lifetime';

function mockFork() {
  const vm = { id: 'vm-new', run: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })) };
  return vi.spyOn(Arker.prototype, 'fork').mockResolvedValue(vm as unknown as VM);
}

describe('Arker sandbox lifetime (mock)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('deletes a sandbox once its timeout has passed, through a rule written with the fork', async () => {
    const fork = mockFork();
    await arker({ apiKey: 'ark_test' }).instances.create({ timeout: 90_500 });
    expect(fork.mock.calls[0][0]).toMatchObject({
      source_vm_name: 'ubuntu-small',
      policies: { rules: { [RULE]: { type: 'schedule', after_created: 91, action: 'delete' } } },
    });
  });

  it('leaves a sandbox without a timeout to live until it is destroyed', async () => {
    const fork = mockFork();
    await arker({ apiKey: 'ark_test' }).instances.create();
    await expect(arker({ apiKey: 'ark_test' }).instances.create({ timeout: 0 })).rejects.toMatchObject({ code: 'invalid' });
    for (const [request] of fork.mock.calls) expect(request).not.toHaveProperty('policies');
  });

  it('gives a restore its own lifetime, never the one its source had', async () => {
    const fork = mockFork();
    await arker({ apiKey: 'ark_test' }).instances.create({ snapshotId: 'vm-snap' });
    await arker({ apiKey: 'ark_test' }).instances.create({ snapshotId: 'vm-snap', timeout: 60_000 });
    expect(fork.mock.calls[0][0]).toMatchObject({ source_vm_id: 'vm-snap', policies: { rules: { [RULE]: null } } });
    expect(fork.mock.calls[1][0]).toMatchObject({ policies: { rules: { [RULE]: { after_created: 60 } } } });
  });

  it('takes snapshots that outlive the sandbox', async () => {
    const fork = vi.spyOn(VM.prototype, 'fork').mockResolvedValue({ id: 'vm-snap', name: 'n' } as unknown as VM);
    await arker({ apiKey: 'ark_test' }).snapshot!.create('vm-source');
    expect(fork.mock.calls[0][0]).toMatchObject({ policies: { rules: { [RULE]: null } } });
  });

  it('leaves a sandbox whose timeout is longer than Arker schedules until it is destroyed', async () => {
    const fork = mockFork();
    await arker({ apiKey: 'ark_test' }).instances.create({ timeout: 30 * 24 * 3_600_000 });
    await arker({ apiKey: 'ark_test' }).instances.create({ timeout: 31 * 24 * 3_600_000 });
    expect(fork.mock.calls[0][0]).toMatchObject({ policies: { rules: { [RULE]: { after_created: 30 * 24 * 3_600 } } } });
    expect(fork.mock.calls[1][0]).not.toHaveProperty('policies');
  });

  it('declares no lifetime of its own: a sandbox without a timeout lives until it is destroyed', () => {
    expect(arker({ apiKey: 'ark_test' }).instances.lifetime).toEqual({ unbounded: true, extendable: true });
  });
});

describe('Arker extendLifetime (mock)', () => {
  const created = Date.parse('2026-01-01T00:00:00.000Z');

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  /** A sandbox made 1000.5 s ago whose rules are `rules`. */
  async function setup(rules: Record<string, unknown> | undefined) {
    vi.useFakeTimers({ toFake: ['Date'], now: created + 1_000_500 });
    const update = vi.fn(async () => ({}));
    const fresh = { id: 'vm-new', created_at: new Date(created).toISOString(), policies: rules === undefined ? null : { rules } };
    const vm = { id: 'vm-new', run: vi.fn(), update, refresh: vi.fn(async () => fresh) };
    vi.spyOn(Arker.prototype, 'fork').mockResolvedValue(vm as unknown as VM);
    const instance = await arker({ apiKey: 'ark_test' }).instances.create({ timeout: 3_600_000 });
    return { instance, sent: () => update.mock.calls.map((call) => (call as unknown[])[0]) };
  }

  const rule = (after_created: number) => ({ type: 'schedule', after_created, action: 'delete' });

  it('moves the lifetime rule ms later, in whole seconds', async () => {
    const { instance, sent } = await setup({ [RULE]: rule(3600), other: { type: 'inbound' } });
    await instance.extendLifetime!(600_000);
    expect(sent()).toEqual([{ policies: { rules: { [RULE]: rule(4200) } } }]);
  });

  it('never shortens a deadline further out than ms', async () => {
    const { instance, sent } = await setup({ [RULE]: rule(86_400) });
    await instance.extendLifetime!(1_000);
    expect(sent()).toEqual([{ policies: { rules: { [RULE]: rule(86_401) } } }]);
  });

  it('counts a deadline already passed from the sandbox age', async () => {
    const { instance, sent } = await setup({ [RULE]: rule(500) });
    await instance.extendLifetime!(600_000);
    expect(sent()).toEqual([{ policies: { rules: { [RULE]: rule(1601) } } }]);
  });

  it('schedules up to the 30 days Arker allows', async () => {
    const { instance, sent } = await setup({ [RULE]: rule(3600) });
    await instance.extendLifetime!(30 * 86_400_000 - 3_600_000);
    expect(sent()).toEqual([{ policies: { rules: { [RULE]: rule(2_592_000) } } }]);
  });

  it('removes the rule past 30 days, as create does, so the sandbox lives until it is destroyed', async () => {
    const { instance, sent } = await setup({ [RULE]: rule(3600) });
    await instance.extendLifetime!(30 * 86_400_000);
    expect(sent()).toEqual([{ policies: { rules: { [RULE]: null } } }]);
  });

  it('reports creation plus after_created as getExpiresAt, and extend sends it plus ms', async () => {
    const { instance, sent } = await setup({ [RULE]: rule(3600) });
    const end = await instance.getExpiresAt!();
    expect(end).toEqual(new Date(created + 3_600_000));
    await instance.extendLifetime!(600_000);
    const sentSeconds = (sent()[0] as { policies: { rules: Record<string, { after_created: number }> } }).policies.rules[RULE].after_created;
    expect(created + sentSeconds * 1000).toBe(end!.getTime() + 600_000);
  });

  it('changes nothing for a sandbox without a lifetime rule', async () => {
    for (const rules of [undefined, {}, { other: { type: 'inbound' } }]) {
      const { instance, sent } = await setup(rules);
      expect(await instance.getExpiresAt!()).toBeNull();
      await instance.extendLifetime!(600_000);
      expect(sent()).toEqual([]);
      vi.restoreAllMocks();
    }
  });
});
