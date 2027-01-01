import { describe, expect, it } from 'vitest';
import { docker } from '../index';

describe('docker commandLimit', () => {
  it('declares no command limit: self-hosted, and the adapter sets no deadline', () => {
    const provider = docker({ image: { name: 'node:20-alpine' } });
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true });
  });
});
