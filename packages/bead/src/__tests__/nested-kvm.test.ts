import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bead } from '../index';

const { create, post, kill, getInfo } = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1' })),
  post: vi.fn(),
  kill: vi.fn(),
  getInfo: vi.fn(),
}));

vi.mock('@beadrun/sdk/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@beadrun/sdk/sandbox')>();
  class Sandbox extends actual.Sandbox {
    static forBeadDomain() { return this; }
    static create = create;
    static kill = kill;
    static getInfo = getInfo;
  }
  return { ...actual, Sandbox, ApiClient: class { api = { POST: post }; } };
});

const receipt = {
  sandboxID: 'a4d76e7e-73ca-47c2-92aa-3d042cedd21e',
  domain: 'staging.bead.run',
  envdVersion: '0.1.1',
  envdAccessToken: 'test-envd',
  trafficAccessToken: 'test-traffic',
};

describe('bead nested KVM (mock-only)', () => {
  beforeEach(() => {
    create.mockClear();
    post.mockReset();
    kill.mockReset();
    getInfo.mockReset();
  });

  it.each([true, false])('sends and accepts explicit nestedKvm=%s', async (nestedKvm) => {
    post.mockResolvedValue({ response: { ok: true }, data: { ...receipt, nestedKvm } });
    const client = bead({ apiKey: 'bead_test', nestedKvm });

    const instance = await client.instances.create();

    expect(instance.instanceId).toBe(receipt.sandboxID);
    expect(post).toHaveBeenCalledWith('/v2/sandboxes', expect.objectContaining({
      body: expect.objectContaining({ nestedKvm }),
    }));
    expect(create).not.toHaveBeenCalled();
  });

  it('uses ordinary SDK create when nestedKvm is omitted', async () => {
    const client = bead({ apiKey: 'bead_test' });

    await client.instances.create();

    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0]).not.toHaveProperty('nestedKvm');
    expect(post).not.toHaveBeenCalled();
  });

  it('deletes an owned sandbox when the receipt has an unsupported envd version', async () => {
    post.mockResolvedValue({
      response: { ok: true },
      data: { ...receipt, nestedKvm: true, envdVersion: '0.0.9' },
    });
    kill.mockResolvedValue(true);
    getInfo.mockRejectedValue({ statusCode: 404 });
    const client = bead({ apiKey: 'bead_test', nestedKvm: true });

    await expect(client.instances.create()).rejects.toThrow(
      `invalid sandbox receipt, sandbox ${receipt.sandboxID}: deleted`,
    );
    expect(kill).toHaveBeenCalledWith(receipt.sandboxID, expect.anything());
    expect(getInfo).toHaveBeenCalledWith(receipt.sandboxID, expect.anything());
  });

  it('keeps a sandbox for a caller-supplied idempotency key when the receipt disagrees', async () => {
    post.mockResolvedValue({ response: { ok: true }, data: { ...receipt, nestedKvm: false } });
    const client = bead({ apiKey: 'bead_test', nestedKvm: true });

    await expect(client.instances.create({ idempotencyKey: 'caller-key' })).rejects.toThrow(
      `response did not acknowledge true, sandbox ${receipt.sandboxID}: left running`,
    );
    expect(kill).not.toHaveBeenCalled();
  });

  it('refuses unsupported options before allocating a sandbox', async () => {
    const client = bead({ apiKey: 'bead_test', nestedKvm: true });

    await expect(client.instances.create({ network: {} })).rejects.toThrow('network is unsupported');
    expect(post).not.toHaveBeenCalled();
  });
});
