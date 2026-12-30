import { beforeEach, describe, expect, it, vi } from 'vitest';

// How a Daytona macOS create can go wrong, each covered below:
// - it goes through the Linux `create` (Daytona boots Macs only through `createMacos`)
// - it sends Linux resources (vCPU + GiB) instead of Mac cores + MiB, or boots a
//   class below Daytona's 4-core / 4 GiB Mac minimum, or one no Mac model has (32 cores)
// - it omits the lifetime, so Daytona's 300 s default deletes the Mac mid-job, or
//   leaves a Mac that outlives the requested timeout
// - an idle timeout deletes a persistent Mac that its lifetime would only stop
// - it builds a registry image or restores a Linux snapshot on a Mac
// - a "no reserved Mac has room" refusal reads like a broken adapter, so routing
//   can't tell capacity from failure; the same for Macs not enabled on the org
// - it drops envs, labels, ports or a caller's own reservation choice
// - metadata and the adapter declare different OS lists
// - sizing reads only the native marker, so a metadata caller passing `os` gets Linux sizes
const mocks = vi.hoisted(() => ({
  create: vi.fn(), createMacos: vi.fn(), createFromSnapshot: vi.fn(), createFromBuild: vi.fn(), get: vi.fn(), delete: vi.fn(),
}));
const errors = vi.hoisted(() => {
  class DaytonaError extends Error {
    constructor(message: string, readonly code?: string) { super(message); }
  }
  return {
    AuthenticationError: class extends DaytonaError {},
    ConflictError: class extends DaytonaError {},
    FeatureNotEnabledError: class extends DaytonaError {},
    LimitExceededError: class extends DaytonaError {
      constructor(message: string, readonly limit?: string, readonly current?: number, readonly max?: number) { super(message); }
    },
  };
});

vi.mock('@daytona/sdk', () => ({
  Daytona: class {
    v2 = {
      create: mocks.create, createMacos: mocks.createMacos, createFromSnapshot: mocks.createFromSnapshot,
      createFromBuild: mocks.createFromBuild, get: mocks.get, delete: mocks.delete,
    };
  },
}));

vi.mock('@daytona/sdk/v2', () => ({
  ImageBuilder: { fromRegistry: (ref: string) => ({ registryRef: ref, entrypoint: () => ({}) }) },
  NotFoundError: class extends Error {},
  ...errors,
  Sandbox: class {},
}));

import { daytona, daytonaMetadata } from '../index';

const provider = () => daytona({ apiKey: 'test-key' });

describe('daytona macOS', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.createMacos.mockResolvedValue({ id: 'mac-1', state: 'started' });
    mocks.create.mockResolvedValue({ id: 'linux-1', state: 'started' });
  });

  it('declares Linux and macOS, the same in metadata and the adapter', () => {
    expect(provider().os.list()).toEqual(['linux', 'macos']);
    expect(daytonaMetadata().os.list()).toEqual(['linux', 'macos']);
  });

  it('boots a Mac through createMacos from base-macos, never the Linux create', async () => {
    await provider().instances.create({ os: 'macos' });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.createMacos).toHaveBeenCalledTimes(1);
    const [image, options] = mocks.createMacos.mock.calls[0];
    expect(image).toBe('base-macos');
    expect(options).not.toHaveProperty('sandboxClass');
    expect(options).not.toHaveProperty('os');
  });

  it('always sends the lifetime, deleting the Mac when it ends', async () => {
    await provider().instances.create({ os: 'macos', timeout: 45 * 60_000 });
    expect(mocks.createMacos.mock.calls[0][1].lifecyclePolicy).toEqual({ timeoutSeconds: 45 * 60, onTimeout: 'delete' });
    mocks.createMacos.mockClear();
    await provider().instances.create({ os: 'macos' });
    expect(mocks.createMacos.mock.calls[0][1].lifecyclePolicy).toMatchObject({ timeoutSeconds: 300, onTimeout: 'delete' });
  });

  it('idles a Mac out the same way its lifetime ends it: stops a persistent Mac, deletes the rest', async () => {
    await provider().instances.create({ os: 'macos', autoStopInterval: 15, persistent: true } as any);
    expect(mocks.createMacos.mock.calls[0][1].lifecyclePolicy).toMatchObject({ onTimeout: 'stop', idleExpirySeconds: 15 * 60, onIdleTimeout: 'stop' });
    mocks.createMacos.mockClear();
    await provider().instances.create({ os: 'macos', autoStopInterval: 15 } as any);
    expect(mocks.createMacos.mock.calls[0][1].lifecyclePolicy).toMatchObject({ onTimeout: 'delete', idleExpirySeconds: 15 * 60, onIdleTimeout: 'delete' });
  });

  it.each([
    ['lg', 4, 8],
    ['xl', 8, 16],
    ['2xl', 16, 32],
  ] as const)('maps %s to %d Mac cores and %d GiB', async (sizeClass, cores, gib) => {
    const p = provider();
    expect(p.sizes.resolve(sizeClass, { os: 'macos' })).toMatchObject({ status: 'supported', resolved: { vcpus: cores, memoryMiB: gib * 1024 } });
    expect(daytonaMetadata().sizes.resolve(sizeClass, { os: 'macos' }).status).toBe('supported');
    await p.instances.create({ os: 'macos', sizeClass });
    expect(mocks.createMacos.mock.calls[0][1].resources).toEqual({ cpu: cores, memoryMib: gib * 1024 });
  });

  it.each(['xs', 'sm', 'md', '3xl'] as const)('refuses %s on a Mac before calling Daytona', async (sizeClass) => {
    const p = provider();
    expect(p.sizes.resolve(sizeClass, { os: 'macos' }).status).toBe('unsupported');
    await expect(p.instances.create({ os: 'macos', sizeClass })).rejects.toMatchObject({ code: 'unsupported' });
    expect(mocks.createMacos).not.toHaveBeenCalled();
  });

  it('keeps envs, labels, ports and a caller\'s reservation on a Mac', async () => {
    await provider().instances.create({
      os: 'macos', envs: { A: '1' }, metadata: { team: 'ios' }, ports: [8080], reservation: 'res-1',
    } as any);
    expect(mocks.createMacos.mock.calls[0][1]).toMatchObject({
      env: { A: '1' }, labels: { team: 'ios' }, ports: [{ port: 8080 }], reservation: 'res-1',
    });
  });

  it('boots a captured macOS image named as the template', async () => {
    await provider().instances.create({ os: 'macos', templateId: 'my-xcode-image' });
    expect(mocks.createMacos.mock.calls[0][0]).toBe('my-xcode-image');
  });

  it.each([
    ['a registry image', { image: 'node:22' }],
    ['a snapshot', { snapshotId: 'snap-1' }],
  ])('refuses %s on a Mac before calling Daytona', async (_name, extra) => {
    await expect(provider().instances.create({ os: 'macos', ...extra } as any)).rejects.toThrow(/macOS/);
    expect(mocks.createMacos).not.toHaveBeenCalled();
    expect(mocks.createFromBuild).not.toHaveBeenCalled();
  });

  it.each(['NO_ACTIVE_RESERVATION', 'NO_FREE_SLOT', 'NO_MAC_AVAILABLE', 'MAC_DISK_FULL', 'AUTO_RESERVE_LIMIT_REACHED'])(
    'reports %s as no Mac capacity, naming the code',
    async (code) => {
      mocks.createMacos.mockRejectedValue(new errors.ConflictError('no room', code));
      await expect(provider().instances.create({ os: 'macos' })).rejects.toThrow(new RegExp(`no reserved Mac.*${code}`));
    },
  );

  it('says when Macs are not enabled for the Daytona organization', async () => {
    mocks.createMacos.mockRejectedValue(new errors.FeatureNotEnabledError('nope', 'FEATURE_NOT_ENABLED'));
    await expect(provider().instances.create({ os: 'macos' })).rejects.toThrow(/macOS sandboxes are not enabled/);
  });

  it('leaves Linux creates on the Linux path', async () => {
    await provider().instances.create({ sizeClass: 'md' });
    expect(mocks.createMacos).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});
