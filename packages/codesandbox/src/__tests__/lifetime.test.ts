import { afterEach, describe, expect, it, vi } from 'vitest';

// CodeSandbox documents no hard lifetime cap (idle hibernation is not one):
// the lifetime is declared unknown and `timeout` is not sent anywhere.
const sdk = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ id: 'sbx-1', cluster: 'test', bootupType: 'FORK', isUpToDate: true })),
}));
vi.mock('@codesandbox/sdk', () => ({
  CodeSandbox: class { sandboxes = sdk; },
}));

import { codesandbox } from '../index';
import { codesandboxMetadata } from '../metadata';

const provider = () => codesandbox({ apiKey: 'csb_test' });

describe('codesandbox lifetime', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it('declares an unknown lifetime, not extendable', () => {
    expect(provider().instances.lifetime).toEqual({ unknown: true, extendable: false });
    expect(codesandboxMetadata().sandbox.lifetime).toEqual({ unknown: true, extendable: false });
  });

  it('declares an unknown command limit', () => {
    expect(provider().instances.commandLimit).toEqual({ unknown: true });
    expect(codesandboxMetadata().sandbox.commandLimit).toEqual({ unknown: true });
  });

  it('reports no configured lifetime in getInfo', async () => {
    const instance = await provider().instances.create();
    expect((await instance.getInfo()).timeout).toBe(0);
  });
});
