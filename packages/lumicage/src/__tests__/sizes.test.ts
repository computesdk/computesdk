import { afterEach, describe, expect, it, vi } from 'vitest';
import { lumicage as make, LUMICAGE_SIZE_TEMPLATES } from '../index';

const { create } = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1' })),
}));

vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return {
    ...actual,
    Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) },
  };
});

const profiles = [
  ['xs', 1, 1024],
  ['sm', 1, 2048],
  ['md', 2, 4096],
  ['lg', 4, 8192],
  ['xl', 8, 16384],
] as const;

describe('lumicage standard sizes', () => {
  afterEach(() => {
    create.mockClear();
  });

  it('supports xs-xl through default public size templates and leaves 2xl/3xl unknown', () => {
    const sizes = make({ apiKey: 'e2b_k' }).sizes!;
    expect(sizes.list().filter((p) => p.status === 'supported').map((p) => p.requested.sizeClass)).toEqual([
      'xs',
      'sm',
      'md',
      'lg',
      'xl',
    ]);
    expect(sizes.resolve('2xl').status).toBe('unknown');
    expect(sizes.resolve('3xl').status).toBe('unknown');
  });

  it.each(profiles)('boots %s from its default public size template', async (sizeClass, vcpus, memoryMiB) => {
    const result = await make({ apiKey: 'e2b_k' }).instances.create({ sizeClass });
    expect(create).toHaveBeenCalledWith(
      LUMICAGE_SIZE_TEMPLATES[sizeClass],
      expect.not.objectContaining({ sizeClass }),
    );
    expect(result.sizing).toMatchObject({
      requested: { sizeClass, vcpus, memoryMiB },
      resolved: { vcpus, memoryMiB },
      provenance: 'adapter-declared',
    });
  });

  it('allows overriding or extending sizeTemplates via config', async () => {
    const provider = make({
      apiKey: 'e2b_k',
      sizeTemplates: { md: 'tpl-2cpu-4gb', '2xl': 'tpl-16cpu-32gb' },
    });
    expect(provider.sizes!.resolve('md')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'tpl-2cpu-4gb' },
    });
    expect(provider.sizes!.resolve('lg')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'base-lg' },
    });
    expect(provider.sizes!.resolve('2xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { templateId: 'tpl-16cpu-32gb' },
    });

    await provider.instances.create({ sizeClass: 'md' });
    expect(create).toHaveBeenCalledWith('tpl-2cpu-4gb', expect.anything());
  });

  it('refuses sizeClass with an explicit template or snapshot', () => {
    const provider = make({ apiKey: 'e2b_k' });
    expect(provider.sizes!.resolve('md', { templateId: 'other' }).status).toBe('unsupported');
    expect(provider.sizes!.resolve('md', { snapshotId: 'snap' }).status).toBe('unsupported');
    expect(provider.sizes!.resolve('md', { sandboxId: 'sbx-1' }).status).toBe('unsupported');
  });

  it('refuses sizeClass together with native cpuCount/memoryMB', () => {
    const provider = make({ apiKey: 'e2b_k' });
    expect(() => provider.sizes!.resolve('md', { cpuCount: 2 })).toThrow(/cannot combine/);
    expect(() => provider.sizes!.resolve('md', { memoryMB: 4096 })).toThrow(/cannot combine/);
  });

  it.each([
    { sizeClass: 'md', templateId: 'base' },
    { sizeClass: 'md', snapshotId: 'snap' },
    { sizeClass: 'md', cpuCount: 2 },
    { sizeClass: 'md', memoryMB: 4096 },
    { sizeClass: '2xl' },
    { sizeClass: '3xl' },
  ])('rejects invalid sizeClass create without calling Sandbox.create: %j', async (options) => {
    await expect(make({ apiKey: 'e2b_k' }).instances.create(options as never)).rejects.toMatchObject({
      name: 'InstanceSizeError',
      fallback: false,
    });
    expect(create).not.toHaveBeenCalled();
  });
});
