import { afterEach, describe, expect, it, vi } from 'vitest';
import { compute, type DirectProvider } from '../compute';
import { defineProvider } from '../provider/factory';
import { applyOsPatch, createOsManager, type InstanceOsResolver } from '../provider/os';
import { INSTANCE_OS, InstanceOsError, isInstanceOsManager, type InstanceOs } from '../os';
import { platform } from '../router/provider';

// The ways `os` can go wrong, each covered below:
// - a value that is not a standard OS reaches a provider
// - an adapter that declares nothing is asked for macOS and boots Linux
// - a macOS-only adapter is asked for Linux and boots macOS
// - the SDK-only `os` field leaks into the adapter's create options
// - a caller's native selector names a different OS than `os`, and one silently wins
// - a nested native selector (Namespace `instanceOptions.shape.os`) clashes with the
//   caller's other nested options, or a different nested OS silently wins
// - a resolver emits `os` itself as a native option
// - the size resolver resolves the Linux shape for a macOS create
// - compute with several providers creates on one that cannot boot the OS
// - a provider with no OS contract is handed `os`
// - the hosted platform drops `os` or sends an invalid one

const macAndLinux: InstanceOsResolver<{ platform?: string }> = {
  supported: () => ['linux', 'macos'],
  nativeOptions: (os) => ({ platform: os === 'macos' ? 'darwin' : 'linux' }),
};

function adapter(os?: InstanceOsResolver<Record<string, unknown>>, name = 'os-test') {
  const create = vi.fn(async (_config: unknown, options?: Record<string, unknown>) => ({ instance: { options }, instanceId: 'sb_1' }));
  const factory = defineProvider<any, Record<string, unknown>>({
    name,
    ...(os ? { os } : {}),
    sizes: (_config: unknown, profile: { vcpus: number; memoryMiB: number }, options?: Record<string, unknown>) => (
      options?.platform === 'darwin'
        ? profile.vcpus === 8
          ? { status: 'supported', nativeOptions: { vcpus: 8 }, resolved: { vcpus: 8, memoryMiB: profile.memoryMiB } }
          : { status: 'unsupported', reason: 'macOS is one 8-vCPU shape' }
        : { status: 'supported', nativeOptions: { vcpus: profile.vcpus }, resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB } }
    ),
    methods: {
      instances: {
        create: create as any,
        getById: vi.fn(async () => null),
        list: vi.fn(async () => []),
        destroy: vi.fn(async () => {}),
        runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, durationMs: 0 })),
        getInfo: vi.fn(async () => ({ id: 'sb_1', provider: name, status: 'running', createdAt: new Date(), timeout: 0 })),
        getUrl: vi.fn(async () => ''),
      },
    },
  } as any);
  return { provider: factory({}), create };
}

describe('standard operating systems', () => {
  it('names linux, macos and windows, frozen', () => {
    expect(INSTANCE_OS).toEqual(['linux', 'macos', 'windows']);
    expect(Object.isFrozen(INSTANCE_OS)).toBe(true);
  });

  it('refuses windows on an adapter that declares nothing or only Linux and macOS', async () => {
    expect(createOsManager({}).resolve('windows')).toMatchObject({ status: 'unsupported', provenance: 'default' });
    const { provider, create } = adapter(macAndLinux as InstanceOsResolver<Record<string, unknown>>);
    await expect(provider.instances.create({ os: 'windows' })).rejects.toMatchObject({ name: 'InstanceOsError', code: 'unsupported' });
    expect(create).not.toHaveBeenCalled();
  });

  it('boots windows on an adapter that declares it, with its native option and no SDK-only os', async () => {
    const { provider, create } = adapter({ supported: () => ['linux', 'windows'], nativeOptions: (os) => ({ platform: os }) });
    expect(provider.os.list()).toEqual(['linux', 'windows']);
    await provider.instances.create({ os: 'windows', name: 'w' });
    expect(create.mock.calls[0][1]).toMatchObject({ platform: 'windows', name: 'w' });
    expect(create.mock.calls[0][1]).not.toHaveProperty('os');
    await expect(provider.instances.create({ os: 'windows', platform: 'linux' } as never)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('declares Linux for an adapter that declares nothing', () => {
    const manager = createOsManager({});
    expect(isInstanceOsManager(manager)).toBe(true);
    expect(manager.list()).toEqual(['linux']);
    expect(manager.resolve('linux')).toMatchObject({ status: 'supported', nativeOptions: {} });
    expect(manager.resolve('macos')).toMatchObject({ status: 'unsupported' });
  });

  it('lists what the adapter declares, and refuses the rest', () => {
    const macOnly = createOsManager({}, { supported: () => ['macos'] });
    expect(macOnly.list()).toEqual(['macos']);
    expect(macOnly.resolve('linux')).toMatchObject({ status: 'unsupported' });
    expect(macOnly.resolve('macos')).toMatchObject({ status: 'supported', nativeOptions: {} });
  });

  it('refuses a non-standard OS', () => {
    expect(() => createOsManager({}).resolve('darwin' as InstanceOs)).toThrow(InstanceOsError);
    expect(() => createOsManager({}).resolve('win32' as InstanceOs)).toThrow(/os: /);
  });

  it('refuses a resolver that emits the SDK-only os field', () => {
    const leaky = createOsManager({}, { supported: () => ['macos'], nativeOptions: () => ({ os: 'macos' }) });
    expect(() => leaky.resolve('macos')).toThrow(InstanceOsError);
  });
});

describe('os on create', () => {
  it('applies the native options and strips os', async () => {
    const { provider, create } = adapter(macAndLinux);
    await provider.instances.create({ os: 'macos', name: 'n' });
    expect(create.mock.calls[0][1]).toEqual({ platform: 'darwin', name: 'n' });
  });

  it('leaves create untouched without os', async () => {
    const { provider, create } = adapter(macAndLinux);
    await provider.instances.create({ name: 'n' });
    expect(create.mock.calls[0][1]).toEqual({ name: 'n' });
  });

  it('creates Linux on an adapter that declares nothing, without the os field', async () => {
    const { provider, create } = adapter();
    await provider.instances.create({ os: 'linux', name: 'n' });
    expect(create.mock.calls[0][1]).toEqual({ name: 'n' });
  });

  it('refuses macOS on an adapter that declares nothing, before create', async () => {
    const { provider, create } = adapter();
    await expect(provider.instances.create({ os: 'macos' })).rejects.toMatchObject({ name: 'InstanceOsError', code: 'unsupported' });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses Linux on a macOS-only adapter, before create', async () => {
    const { provider, create } = adapter({ supported: () => ['macos'] });
    await expect(provider.instances.create({ os: 'linux' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an invalid os before create', async () => {
    const { provider, create } = adapter(macAndLinux);
    await expect(provider.instances.create({ os: 'darwin' as InstanceOs })).rejects.toMatchObject({ code: 'invalid' });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a native selector that names another OS, and allows a matching one', async () => {
    const { provider, create } = adapter(macAndLinux);
    await expect(provider.instances.create({ os: 'macos', platform: 'linux' })).rejects.toMatchObject({ code: 'conflict' });
    expect(create).not.toHaveBeenCalled();
    await provider.instances.create({ os: 'macos', platform: 'darwin' });
    expect(create.mock.calls[0][1]).toEqual({ platform: 'darwin' });
  });

  it('merges a nested OS selector into the caller\'s other nested options', () => {
    const merged = applyOsPatch(
      { instanceOptions: { labels: [{ name: 'team', value: 'ios' }], shape: { selectors: [{ name: 'macos.version', value: '26.x' }] } } },
      { instanceOptions: { shape: { os: 'macos', machine_arch: 'arm64' } } },
    );
    expect(merged).toEqual({
      instanceOptions: {
        labels: [{ name: 'team', value: 'ios' }],
        shape: { selectors: [{ name: 'macos.version', value: '26.x' }], os: 'macos', machine_arch: 'arm64' },
      },
    });
  });

  it('refuses a nested selector that names another OS, and allows the same one', () => {
    const patch = { instanceOptions: { shape: { os: 'macos', machine_arch: 'arm64' } } };
    expect(() => applyOsPatch({ instanceOptions: { shape: { os: 'linux' } } }, patch)).toThrow(/instanceOptions\.shape\.os/);
    expect(() => applyOsPatch({ instanceOptions: { shape: { machine_arch: 'amd64' } } }, patch)).toThrow(InstanceOsError);
    expect(applyOsPatch({ instanceOptions: { shape: { os: 'macos' } } }, patch)).toEqual(patch);
  });

  it('resolves the size for the requested OS', async () => {
    const { provider, create } = adapter(macAndLinux);
    await expect(provider.instances.create({ os: 'macos', sizeClass: 'lg' })).rejects.toMatchObject({ name: 'InstanceSizeError', code: 'unsupported' });
    await provider.instances.create({ os: 'macos', sizeClass: 'xl' });
    expect(create.mock.calls[0][1]).toEqual({ platform: 'darwin', vcpus: 8 });
  });
});

describe('os in compute', () => {
  it('skips a provider that cannot boot the OS when it may select another', async () => {
    const linux = adapter(undefined, 'linux-only');
    const mac = adapter(macAndLinux, 'mac');
    const client = compute({ providers: [linux.provider, mac.provider], fallbackOnError: true });
    await client.instances.create({ os: 'macos' });
    expect(linux.create).not.toHaveBeenCalled();
    expect(mac.create.mock.calls[0][1]).toEqual({ platform: 'darwin' });
  });

  it('refuses a named provider that cannot boot the OS', async () => {
    const linux = adapter(undefined, 'linux-only');
    const mac = adapter(macAndLinux, 'mac');
    const client = compute({ providers: [linux.provider, mac.provider], fallbackOnError: true });
    await expect(client.instances.create({ os: 'macos', provider: 'linux-only' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(linux.create).not.toHaveBeenCalled();
    expect(mac.create).not.toHaveBeenCalled();
  });

  it('sends Linux to a provider with no OS contract without the os field, and refuses macOS', async () => {
    const legacy: DirectProvider = { name: 'legacy', sandbox: { create: vi.fn(async () => ({ sandboxId: 'sb_1' }) as never), getById: vi.fn(), destroy: vi.fn() } };
    const client = compute({ provider: legacy });
    await client.instances.create({ os: 'linux', name: 'n' });
    expect(legacy.sandbox!.create).toHaveBeenCalledWith({ name: 'n' });
    // Compute may select another provider, so the refusal comes back with every provider's, as for a lifetime mismatch.
    await expect(client.instances.create({ os: 'macos' })).rejects.toThrow(/legacy: os: provider "legacy" declares no OS, so it boots Linux, not macos/);
    expect(legacy.sandbox!.create).toHaveBeenCalledTimes(1);
  });
});

describe('hosted platform os', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function stubFetch() {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ sandbox: {
      id: 'sb_1', status: 'running', provider: 'tuist', region: null, label: null, size: 'xlarge', createdAt: '2026-12-23T00:00:00Z', cost: {}, attach: null,
    } }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }

  it('declares every standard system as routed', () => {
    const os = platform({ apiKey: 'csdk_test' }).os;
    expect(os.routed).toBe(true);
    expect(os.list()).toEqual(['linux', 'macos', 'windows']);
  });

  it('forwards os: windows with the configured default size, which Windows takes as Linux does', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test', defaults: { size: 'large' } }).instances.create({ os: 'windows' } as never);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).toMatchObject({ os: 'windows', size: 'large' });
  });

  it('forwards os to the platform', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test' }).instances.create({ os: 'macos' } as never);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).toMatchObject({ os: 'macos' });
  });

  it('leaves the configured default size off a macOS create, which boots the provider\'s own Mac shape', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test', defaults: { size: 'large' } }).instances.create({ os: 'macos' } as never);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).not.toHaveProperty('size');
    await platform({ apiKey: 'csdk_test', defaults: { size: 'large' } }).instances.create({} as never);
    expect(JSON.parse(fetcher.mock.calls[1][1]?.body as string)).toMatchObject({ size: 'large' });
  });

  it('omits os when not requested', async () => {
    const fetcher = stubFetch();
    await platform({ apiKey: 'csdk_test' }).instances.create({ size: 'small' } as never);
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).not.toHaveProperty('os');
  });

  it('rejects a non-standard os before calling the platform', async () => {
    const fetcher = stubFetch();
    await expect(platform({ apiKey: 'csdk_test' }).instances.create({ os: 'darwin' } as never)).rejects.toMatchObject({ code: 'invalid' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
