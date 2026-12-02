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

  it('leaves a sandbox without a timeout, or with timeout 0, to live until it is destroyed', async () => {
    const fork = mockFork();
    await arker({ apiKey: 'ark_test' }).instances.create();
    await arker({ apiKey: 'ark_test' }).instances.create({ timeout: 0 });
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
});
