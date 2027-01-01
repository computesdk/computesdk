import { describe, expect, it } from 'vitest';
import { getrollouts as make } from '../index';

describe('getrollouts standard sizes', () => {
  it('is unconfigured until a template is set for the size', () => {
    expect(make({ apiKey: 'e2b_k' }).sizes!.resolve('md').status).toBe('unconfigured');
  });

  it('boots the configured size template', () => {
    const provider = make({ apiKey: 'e2b_k', sizeTemplates: { md: 'tpl-2cpu-4gb' } });
    expect(provider.sizes!.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'tpl-2cpu-4gb' } });
    expect(provider.sizes!.resolve('lg').status).toBe('unconfigured');
  });

  it('refuses sizeClass with an explicit template or snapshot', () => {
    const provider = make({ apiKey: 'e2b_k', sizeTemplates: { md: 'tpl' } });
    expect(provider.sizes!.resolve('md', { templateId: 'other' }).status).toBe('unsupported');
    expect(provider.sizes!.resolve('md', { snapshotId: 'snap' }).status).toBe('unsupported');
  });

  it('refuses sizeClass together with native cpuCount/memoryMB', () => {
    const provider = make({ apiKey: 'e2b_k', sizeTemplates: { md: 'tpl' } });
    expect(() => provider.sizes!.resolve('md', { cpuCount: 2 })).toThrow(/cannot combine/);
  });
});
