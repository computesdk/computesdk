import { describe, it, expect } from 'vitest';
import { phron, phronMetadata } from '../index';

describe('declarations', () => {
  it('maps the standard sizes, with 2 GiB at least', () => {
    const sizes = phronMetadata().sizes;
    expect(sizes.list().filter((s) => s.status === 'supported').map((s) => s.requested.sizeClass))
      .toEqual(['xs', 'sm', 'md', 'lg', 'xl', '2xl']);
    const xs = sizes.resolve('xs');
    expect(xs.status === 'supported' && xs.resolved).toEqual({ vcpus: 1, memoryMiB: 2048 });
    expect(sizes.resolve('3xl').status).toBe('unsupported');
  });

  it('offers 2xl on the Performance Devbox and not the Standard Devbox', () => {
    const sizes = phronMetadata().sizes;
    expect(sizes.resolve('2xl', { templateId: 'computer' }).status).toBe('unsupported');
    expect(sizes.resolve('2xl', { templateId: 'computer@disk=200' }).status).toBe('unsupported');
    expect(sizes.resolve('2xl', { templateId: 'computer@cpu=performance' }).status).toBe('supported');
  });

  it('refuses a size class beside native sizing', () => {
    expect(() => phronMetadata().sizes.resolve('md', { cpuCount: 2 } as any)).toThrow(/cannot combine/);
  });

  it('matches what the provider declares', () => {
    const provider = phron({});
    const metadata = phronMetadata();
    expect(provider.sandbox.lifetime).toEqual(metadata.sandbox.lifetime);
    expect(provider.sandbox.pause).toEqual(metadata.sandbox.pause);
    expect(provider.sandbox.commandLimit).toEqual(metadata.sandbox.commandLimit);
  });
});
