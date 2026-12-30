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
  reservations: vi.fn(), reservation: vi.fn(),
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
      reservations: { list: mocks.reservations, get: mocks.reservation },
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
    mocks.reservations.mockResolvedValue({ items: [] });
    mocks.reservation.mockRejectedValue(new Error('not found'));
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

// A Mac create that names no region is refused when the organization can use
// Macs in several regions: 400 "region is required: several Mac regions are
// available (us-east-bhm-1, us-east-bos-1); name one in region" (production,
// 2026-12-30). Ways the region choice can fail, each covered below:
// - it still names no region, so every Mac create on such an account is refused
// - it names a region whose reservation isn't active (pending, ending, released,
//   failed), so Daytona answers NO_ACTIVE_RESERVATION while another region has a Mac
// - it picks a full reservation over one with room for the size
// - with no active reservation it names a region anyway, so the account's
//   auto-reserve may buy a 24-hour Mac nobody asked for (the SDK can't read
//   whether auto-reserve is on)
// - it reads only the first page of reservations: ended and released ones stay
//   listed and auto-reserve buys a new one each time, so on an account with a
//   long history the active reservation falls off page one and the create
//   names no region again; or it pages without bound before every Mac create
// - it scans the list for a reservation the caller named, missing it past page one
// - it overrides a region or a reservation the caller named
// - a failed reservations lookup fails the create, instead of leaving it to Daytona
// - it looks reservations up for a Linux create
describe('daytona macOS region', () => {
  const mac = { cores: 8, memoryMib: 16_384, diskMib: 409_600 };
  const none = { cores: 0, memoryMib: 0, diskMib: 0 };
  const reservation = (region: string, status = 'active', resourcesUsed = none, id = `res-${region}`) =>
    ({ id, region, status, capacity: mac, resourcesUsed });
  const sent = () => mocks.createMacos.mock.calls[0][1];

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.createMacos.mockResolvedValue({ id: 'mac-1', state: 'started' });
    mocks.create.mockResolvedValue({ id: 'linux-1', state: 'started' });
    mocks.reservations.mockResolvedValue({ items: [] });
    mocks.reservation.mockRejectedValue(new Error('not found'));
  });

  it('names the region of the organization\'s active Mac reservation', async () => {
    mocks.reservations.mockResolvedValue({ items: [reservation('us-east-bos-1')] });
    await provider().instances.create({ os: 'macos' });
    expect(sent().region).toBe('us-east-bos-1');
  });

  it('skips reservations that are not active', async () => {
    mocks.reservations.mockResolvedValue({
      items: [reservation('us-east-bhm-1', 'ending'), reservation('us-east-bos-1', 'pending_mac'), reservation('eu-central-prg-1')],
    });
    await provider().instances.create({ os: 'macos' });
    expect(sent().region).toBe('eu-central-prg-1');
  });

  it('prefers a reservation with room for the size, else the first active one', async () => {
    mocks.reservations.mockResolvedValue({
      items: [reservation('us-east-bhm-1', 'active', { cores: 6, memoryMib: 12_288, diskMib: 204_800 }), reservation('us-east-bos-1')],
    });
    await provider().instances.create({ os: 'macos', sizeClass: 'lg' });
    expect(sent().region).toBe('us-east-bos-1');
    mocks.createMacos.mockClear();
    // Neither has room for 16 cores: Daytona answers NO_FREE_SLOT, which routing reads as capacity.
    await provider().instances.create({ os: 'macos', sizeClass: '2xl' });
    expect(sent().region).toBe('us-east-bhm-1');
  });

  it('names no region when the organization holds no active reservation, so nothing is bought', async () => {
    mocks.reservations.mockResolvedValue({ items: [reservation('us-east-bos-1', 'released')] });
    await provider().instances.create({ os: 'macos' });
    expect(sent()).not.toHaveProperty('region');
    mocks.createMacos.mockClear();
    mocks.reservations.mockResolvedValue({ items: [] });
    await provider().instances.create({ os: 'macos' });
    expect(sent()).not.toHaveProperty('region');
  });

  it('keeps a region the caller named, and looks nothing up', async () => {
    await provider().instances.create({ os: 'macos', regionClass: 'us' } as any);
    expect(sent().region).toBe('us');
    mocks.createMacos.mockClear();
    await provider().instances.create({ os: 'macos', region: 'us-east-bhm-1' } as any);
    expect(sent().region).toBe('us-east-bhm-1');
    expect(mocks.reservations).not.toHaveBeenCalled();
  });

  it('names the region of the reservation the caller named, read by its id', async () => {
    mocks.reservation.mockResolvedValue(reservation('us-east-bos-1', 'active', none, 'res-mine'));
    await provider().instances.create({ os: 'macos', reservation: 'res-mine' } as any);
    expect(mocks.reservation).toHaveBeenCalledWith('res-mine');
    expect(mocks.reservations).not.toHaveBeenCalled();
    expect(sent()).toMatchObject({ reservation: 'res-mine', region: 'us-east-bos-1' });
    mocks.createMacos.mockClear();
    // One that doesn't exist: name no region and let Daytona answer.
    mocks.reservation.mockRejectedValue(new Error('not found'));
    await provider().instances.create({ os: 'macos', reservation: 'res-gone' } as any);
    expect(sent()).toMatchObject({ reservation: 'res-gone' });
    expect(sent()).not.toHaveProperty('region');
  });

  it('reads past the first page of reservations to find an active one', async () => {
    const ended = Array.from({ length: 100 }, (_, i) => reservation('us-east-bhm-1', 'released', none, `old-${i}`));
    mocks.reservations
      .mockResolvedValueOnce({ items: ended, nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: [reservation('us-east-bos-1')] });
    await provider().instances.create({ os: 'macos' });
    expect(mocks.reservations).toHaveBeenNthCalledWith(2, { limit: 200, cursor: 'page-2' });
    expect(sent().region).toBe('us-east-bos-1');
  });

  it('stops at the first active reservation with room, and after a bounded number of pages', async () => {
    mocks.reservations.mockResolvedValue({ items: [reservation('us-east-bos-1')], nextCursor: 'more' });
    await provider().instances.create({ os: 'macos' });
    expect(mocks.reservations).toHaveBeenCalledTimes(1);
    expect(sent().region).toBe('us-east-bos-1');
    mocks.reservations.mockReset();
    mocks.createMacos.mockClear();
    // An endless list of ended reservations: give up after the cap, naming no region.
    mocks.reservations.mockResolvedValue({ items: [reservation('us-east-bhm-1', 'released')], nextCursor: 'more' });
    await provider().instances.create({ os: 'macos' });
    expect(mocks.reservations).toHaveBeenCalledTimes(5);
    expect(sent()).not.toHaveProperty('region');
  });

  it('leaves the create to Daytona when the reservations lookup fails', async () => {
    mocks.reservations.mockRejectedValue(new Error('reservations unavailable'));
    await provider().instances.create({ os: 'macos' });
    expect(mocks.createMacos).toHaveBeenCalledTimes(1);
    expect(sent()).not.toHaveProperty('region');
  });

  it('never looks reservations up for a Linux create', async () => {
    await provider().instances.create({ sizeClass: 'md' });
    expect(mocks.reservations).not.toHaveBeenCalled();
  });
});

