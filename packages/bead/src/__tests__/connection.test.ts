import { expect, it, vi } from 'vitest';
import { bead } from '../index';

const { create } = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1' })),
}));

vi.mock('@beadrun/sdk/sandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@beadrun/sdk/sandbox')>();
  class Sandbox extends actual.Sandbox {
    static forBeadDomain() { return this; }
    static create = create;
  }
  return { ...actual, Sandbox };
});

it('only uses bead provider config for the create connection', async () => {
  const client = bead({ apiKey: 'bead_test', domain: 'staging.bead.run' });
  await client.instances.create({
    cpuCount: 2,
    sandboxUrl: 'https://sandbox.invalid',
    apiUrl: 'https://api.invalid',
    domain: 'invalid',
    apiKey: 'other_key',
    accessToken: 'other_token',
    debug: true,
    proxy: 'https://proxy.invalid',
    headers: { 'X-API-Key': 'other_key' },
    apiHeaders: { 'X-API-Key': 'other_key' },
  });
  expect(create).toHaveBeenCalledOnce();
  const [options] = create.mock.calls[0];
  expect(options).toMatchObject({
    apiKey: 'bead_test',
    apiUrl: 'https://api.staging.bead.run',
    domain: 'staging.bead.run',
    debug: false,
    cpuCount: 2,
  });
  for (const key of ['sandboxUrl', 'accessToken', 'proxy', 'headers', 'apiHeaders']) {
    expect(options).not.toHaveProperty(key);
  }
});
