import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  delete: vi.fn(),
  data: vi.fn(),
  resize: vi.fn(),
  exec: vi.fn(),
}));

vi.mock('freestyle', () => ({
  FreestyleApiError: class extends Error {},
  Freestyle: class {
    vms = { create: mocks.create, delete: mocks.delete };
  },
}));

import { freestyle } from '../index';

describe('create: sandbox environment variables', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('FREESTYLE_SNAPSHOT_ID', '');
    vi.stubEnv('FREESTYLE_API_URL', '');
    mocks.create.mockResolvedValue({
      vmId: 'vm-test',
      vm: { data: mocks.data, resize: mocks.resize, exec: mocks.exec },
    });
    mocks.data.mockResolvedValue({ resources: { cpu: 2, memory: 4096 } });
    mocks.delete.mockResolvedValue(undefined);
    mocks.exec.mockResolvedValue({ statusCode: 0, stdout: '', stderr: '' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('starts the VM with the requested envs', async () => {
    await freestyle({ apiKey: 'test-key' }).sandbox.create({
      envs: { NODE_ENV: 'test', API_URL: 'https://example.test' },
    });

    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ env: { NODE_ENV: 'test', API_URL: 'https://example.test' } }),
    );
  });

  it('sends no env key when there are none', async () => {
    await freestyle({ apiKey: 'test-key' }).sandbox.create();

    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty('env');
  });
});
