import { describe, expect, it } from 'vitest';
import { getrollouts as make } from '../index';

describe('getrollouts standard sizes', () => {
  it('boots the public size templates for sm/md/lg/xl by default', () => {
    const provider = make({ apiKey: 'e2b_k' });
    expect(provider.sizes!.resolve('sm')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'size-1c2g' } });
    expect(provider.sizes!.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'size-2c4g' } });
    expect(provider.sizes!.resolve('lg')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'size-4c8g' } });
    expect(provider.sizes!.resolve('xl')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'size-8c16g' } });
  });

  it('is unconfigured for sizes without a default until a template is set', () => {
    const provider = make({ apiKey: 'e2b_k' });
    expect(provider.sizes!.resolve('xs').status).toBe('unconfigured');
    expect(provider.sizes!.resolve('2xl').status).toBe('unconfigured');
    expect(make({ apiKey: 'e2b_k', sizeTemplates: { '2xl': 'tpl-16' } }).sizes!.resolve('2xl'))
      .toMatchObject({ status: 'supported', nativeOptions: { templateId: 'tpl-16' } });
  });

  it('boots the configured size template instead of the default', () => {
    const provider = make({ apiKey: 'e2b_k', sizeTemplates: { md: 'tpl-2cpu-4gb' } });
    expect(provider.sizes!.resolve('md')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'tpl-2cpu-4gb' } });
    expect(provider.sizes!.resolve('lg')).toMatchObject({ status: 'supported', nativeOptions: { templateId: 'size-4c8g' } });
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
