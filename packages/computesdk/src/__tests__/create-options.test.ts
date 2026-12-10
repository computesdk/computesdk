import { describe, expect, it, vi } from 'vitest';
import { defineProvider } from '../provider/factory';
import {
  applyCreateOptionsDeclaration,
  drainPaginator,
  imageForCreate,
  stripCreateOptions,
} from '../provider/create-options';

function paginator<T>(pages: T[][]) {
  let page = 0;
  return {
    get hasNext() { return page < pages.length; },
    nextItems: vi.fn(async () => pages[page++] ?? []),
  };
}

describe('drainPaginator', () => {
  it('drains every page in order', async () => {
    await expect(drainPaginator(paginator([[1, 2], [3], []]))).resolves.toEqual([1, 2, 3]);
    await expect(drainPaginator(paginator([]))).resolves.toEqual([]);
  });

  it('caps at the limit and slices an overshooting page', async () => {
    const source = paginator([[1, 2, 3], [4, 5]]);
    await expect(drainPaginator(source, 4)).resolves.toEqual([1, 2, 3, 4]);
    expect(source.nextItems).toHaveBeenCalledTimes(2);
  });

  it('never fetches for a zero limit', async () => {
    const source = paginator([[1]]);
    await expect(drainPaginator(source, 0)).resolves.toEqual([]);
    expect(source.nextItems).not.toHaveBeenCalled();
  });
});

describe('imageForCreate', () => {
  it('prefers image, then templateId, then the fallback', () => {
    expect(imageForCreate({ image: 'a:1', templateId: 'tpl' }, 'base:1')).toBe('a:1');
    expect(imageForCreate({ templateId: 'tpl' }, 'base:1')).toBe('tpl');
    expect(imageForCreate({}, 'base:1')).toBe('base:1');
    expect(imageForCreate()).toBeUndefined();
  });

  it('treats blank and non-string values as unset', () => {
    expect(imageForCreate({ image: '   ', templateId: 'tpl' })).toBe('tpl');
    expect(imageForCreate({ image: 42, templateId: null }, '  ')).toBeUndefined();
  });
});

describe('create-option stripping', () => {
  it('copies without the declared fields and never mutates the caller object', () => {
    const options = { name: 'sb', namespace: 'ns', envs: { A: '1' } };
    const stripped = stripCreateOptions(options, ['name', 'namespace']);
    expect(stripped).toEqual({ envs: { A: '1' } });
    expect(options).toEqual({ name: 'sb', namespace: 'ns', envs: { A: '1' } });
    expect(stripCreateOptions(options, [])).toBe(options);
    expect(stripCreateOptions(undefined, ['name'])).toBeUndefined();
  });

  it('never strips factory-owned fields, even when declared', () => {
    const signal = new AbortController().signal;
    const volumes = [{ volume: 'v1', mountPath: '/data' }];
    const stripped = applyCreateOptionsDeclaration(
      { name: 'sb', signal, volumes, egress: 'open' },
      { strip: ['name', 'signal', 'volumes', 'egress'] },
    );
    expect(stripped).toEqual({ signal, volumes, egress: 'open' });
  });

  it('applies the adapter declaration at the factory seam, passthrough intact', async () => {
    const create = vi.fn(async (_config: unknown, options?: Record<string, unknown>) => ({ instance: { options }, instanceId: 'sb_1' }));
    const provider = defineProvider<any, Record<string, unknown>>({
      name: 'stripping',
      createOptions: { strip: ['name', 'namespace', 'signal'] },
      methods: {
        instances: {
          create: create as any,
          getById: vi.fn(async () => null),
          list: vi.fn(async () => []),
          destroy: vi.fn(async () => {}),
          runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 })),
          getInfo: vi.fn(async () => ({ id: 'sb_1', provider: 'stripping', status: 'running', createdAt: new Date(), timeout: 0 })),
          getUrl: vi.fn(async () => ''),
        },
      },
    } as any)({});
    const signal = new AbortController().signal;
    const options = { name: 'sb', namespace: 'ns', envs: { A: '1' }, vendorCustom: 7, signal };
    await provider.instances.create(options);
    // `signal` survives (factory-owned); declared non-owned fields are gone;
    // standard and provider-native fields pass through untouched.
    expect(create.mock.calls[0][1]).toEqual({ envs: { A: '1' }, vendorCustom: 7, signal });
    expect(options.name).toBe('sb');
  });

  it('passes options through untouched without a declaration', async () => {
    const create = vi.fn(async (_config: unknown, options?: Record<string, unknown>) => ({ instance: { options }, instanceId: 'sb_1' }));
    const provider = defineProvider<any, Record<string, unknown>>({
      name: 'plain',
      methods: {
        instances: {
          create: create as any,
          getById: vi.fn(async () => null),
          list: vi.fn(async () => []),
          destroy: vi.fn(async () => {}),
          runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 })),
          getInfo: vi.fn(async () => ({ id: 'sb_1', provider: 'plain', status: 'running', createdAt: new Date(), timeout: 0 })),
          getUrl: vi.fn(async () => ''),
        },
      },
    } as any)({});
    const options = { name: 'sb', anything: true };
    await provider.instances.create(options);
    expect(create.mock.calls[0][1]).toBe(options);
  });
});
