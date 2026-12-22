import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Spies on floo-sandbox's client, to check what the provider passes to create without a real sandbox.
const { mockCreate, mockFromName, mockFromRegistry, mockList, mockFromId, mockTerminate, mockRestore, mockPause, mockResume, mockExec } = vi.hoisted(() => ({
  mockRestore: vi.fn(),
  mockPause: vi.fn(),
  mockResume: vi.fn(),
  mockExec: vi.fn(),
  mockList: vi.fn(),
  mockFromId: vi.fn(),
  mockTerminate: vi.fn(),
  mockCreate: vi.fn(),
  mockFromName: vi.fn(),
  mockFromRegistry: vi.fn(),
}));

vi.mock('floo-sandbox', () => {
  class NotFoundError extends Error {}
  class SandboxFilesystemNotFoundError extends Error {}
  const box = (id: string) => ({
    sandboxId: id,
    terminate: async () => mockTerminate(id),
    exec: async (...args: unknown[]) => mockExec(...args),
    experimentalPause: async () => mockPause(id),
    experimentalResume: async () => mockResume(id),
    poll: async () => null,
  });
  class FlooClient {
    sandboxSnapshots = { fromId: async (snapshotId: string) => ({ snapshotId }) };
    apps = { fromName: async (...args: unknown[]) => { mockFromName(...args); return { appId: 'app_1' }; } };
    images = {
      fromRegistry: (...args: unknown[]) => {
        mockFromRegistry(...args);
        const image: any = { tag: args[0] };
        image.dockerfileCommands = (commands: string[]) => ({ ...image, commands });
        return image;
      },
      fromId: (id: string) => ({ imageId: id }),
    };
    sandboxes = {
      create: async (...args: unknown[]) => { mockCreate(...args); return box((args[2] as any).name ?? 'sb_1'); },
      experimentalFromSnapshot: async (snapshot: any) => { mockRestore(snapshot.snapshotId); return box('sb_r'); },
      fromId: async (id: string) => { mockFromId(id); return box(id); },
      list: async function* (...args: unknown[]) { mockList(...args); yield { sandboxId: 'sb_2' }; yield { sandboxId: 'sb_1' }; },
    };
  }
  return { FlooClient, NotFoundError, SandboxFilesystemNotFoundError };
});

import { floo, DEFAULT_IMAGE, HANDLES_KEPT } from '../index';

describe('create', () => {
  beforeEach(() => {
    mockCreate.mockReset(); mockFromName.mockReset(); mockFromRegistry.mockReset(); mockFromId.mockReset(); mockTerminate.mockReset();
    mockRestore.mockReset(); mockPause.mockReset(); mockResume.mockReset();
    for (const key of ['FLOO_API_KEY', 'FLOO_API_URL', 'FLOO_ORG_ID', 'FLOO_APP_NAME']) vi.stubEnv(key, '');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('tunnels ComputeSDK ports, except on a sandbox made for memory snapshots', async () => {
    await floo({ apiKey: 'k', appName: 'a5' }).sandbox.create({ ports: [3000] } as any);
    expect(mockCreate.mock.calls[0][2].encryptedPorts).toEqual([3000]);
    await floo({ apiKey: 'k', appName: 'a5' }).sandbox.create({ ports: [3000], experimentalEnableSnapshot: true } as any);
    expect(mockCreate.mock.calls[1][2].encryptedPorts).toBeUndefined();
  });

  it('passes only the options floo takes, persistent by default', async () => {
    await floo({ apiKey: 'k', appName: 'a1' }).sandbox.create({ cpu: 2, memoryMiB: 2048, somethingElse: true, timeout: 60_000 } as any);
    const [, , params] = mockCreate.mock.calls[0];
    expect(params).toEqual({ cpu: 2, memoryMiB: 2048, experimentalPersistent: true, timeoutMs: 60_000 });
  });

  it('boots the default image and creates the app if missing', async () => {
    await floo({ apiKey: 'k', appName: 'a2' }).sandbox.create();
    expect(mockFromRegistry).toHaveBeenCalledWith(DEFAULT_IMAGE);
    expect(mockFromName).toHaveBeenCalledWith('a2', { createIfMissing: true });
  });

  it('leaves persistence off when configured so', async () => {
    await floo({ apiKey: 'k', appName: 'a3', persistent: false }).sandbox.create();
    expect(mockCreate.mock.calls[0][2].experimentalPersistent).toBeUndefined();
  });

  it('persistent: true on create drops the memory-snapshot flag', async () => {
    await floo({ apiKey: 'k', appName: 'a4', persistent: false }).sandbox.create({ persistent: true, experimentalEnableSnapshot: true } as any);
    const params = mockCreate.mock.calls[0][2];
    expect(params.experimentalPersistent).toBe(true);
    expect(params.experimentalEnableSnapshot).toBeUndefined();
  });

  it('names the app per org, since floo app names are unique across floo', async () => {
    await floo({ apiKey: 'k', orgId: 'org_a' }).sandbox.create();
    await floo({ apiKey: 'k', orgId: 'org_b' }).sandbox.create();
    const [a, b] = mockFromName.mock.calls.map((c) => c[0]);
    expect(a).toMatch(/^computesdk-[0-9a-f]{8}$/);
    expect(b).toMatch(/^computesdk-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });
  it("lists the sandboxes of the provider's own app, newest first", async () => {
    const listed = await floo({ apiKey: 'k', appName: 'a6' }).sandbox.list();
    expect(mockList).toHaveBeenCalledWith({ appId: 'app_1' });
    expect(listed.map((s: any) => s.sandboxId)).toEqual(['sb_2', 'sb_1']);
  });

  it('destroys a sandbox it made with the handle it has, and asks floo only for one it did not make', async () => {
    const compute = floo({ apiKey: 'k', appName: 'a7' });
    const sandbox = await compute.sandbox.create();
    await sandbox.destroy();
    expect(mockFromId).not.toHaveBeenCalled();
    expect(mockTerminate).toHaveBeenCalledWith('sb_1');
    const other = await compute.sandbox.getById('sb_9');
    await other!.destroy();
    expect(mockFromId).toHaveBeenCalledWith('sb_9');
    expect(mockTerminate).toHaveBeenCalledWith('sb_9');
  });

  it("never hands one key's sandbox to a provider with another key", async () => {
    await floo({ apiKey: 'k1', appName: 'a8' }).sandbox.create();
    const theirs = await floo({ apiKey: 'k2', appName: 'a8' }).sandbox.getById('sb_1');
    await theirs!.destroy();
    expect(mockFromId).toHaveBeenCalledWith('sb_1'); // asked floo, with k2, not the handle k1 made
  });

  it('keeps the latest handles only', async () => {
    const compute = floo({ apiKey: 'k', appName: 'a9' });
    for (let i = 0; i <= HANDLES_KEPT; i += 1) await compute.sandbox.create({ name: `n${i}` } as any);
    await compute.sandbox.getById('n1');
    expect(mockFromId).not.toHaveBeenCalled();
    await compute.sandbox.getById('n0');
    expect(mockFromId).toHaveBeenCalledWith('n0');
  });

  it('is not persistent by default when made for memory snapshots', async () => {
    await floo({ apiKey: 'k', appName: 'a10' }).sandbox.create({ experimentalEnableSnapshot: true } as any);
    expect(mockCreate.mock.calls[0][2].experimentalPersistent).toBeUndefined();
  });

  it('restores a memory snapshot this process did not take, and boots any other snapshot id as an image', async () => {
    const compute = floo({ apiKey: 'k', appName: 'a11' });
    const restored = await compute.sandbox.create({ snapshotId: 'sn-0123456789abcdef012345' } as any);
    expect(mockRestore).toHaveBeenCalledWith('sn-0123456789abcdef012345');
    expect(restored.sandboxId).toBe('sb_r');
    expect(mockCreate).not.toHaveBeenCalled();
    await compute.sandbox.create({ snapshotId: 'im-0123456789abcdef012345' } as any);
    expect(mockCreate.mock.calls[0][1]).toEqual({ imageId: 'im-0123456789abcdef012345' });
  });

  it('pauses and resumes', async () => {
    const compute = floo({ apiKey: 'k', appName: 'a12' });
    expect(compute.sandbox.pause).toEqual({ memory: true, createOptions: { persistent: true } });
    const sandbox = await compute.sandbox.create();
    await sandbox.pause!();
    expect(mockPause).toHaveBeenCalledWith('sb_1');
    expect((await sandbox.getInfo()).status).toBe('paused');
    await sandbox.resume!();
    expect(mockResume).toHaveBeenCalledWith('sb_1');
    expect((await sandbox.getInfo()).status).toBe('running');
  });
});

describe('create from a preset', () => {
  beforeEach(() => { mockFromId.mockReset(); mockTerminate.mockReset(); mockExec.mockReset(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
  const restarting = answer(503, { detail: { code: 'SANDBOX_HOST_RESTARTING', message: 'The sandbox\'s host is restarting for a release. The call was not made.' } });

  it('makes the create again while floo says its host restarts', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(restarting)
      .mockResolvedValueOnce(answer(201, { data: { id: 'sb_p' } }));
    vi.stubGlobal('fetch', fetch);
    const made = floo({ apiKey: 'k', appName: 'p1' }).sandbox.create({ preset: 'custom' } as any);
    await vi.advanceTimersByTimeAsync(5_000);
    await made;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mockFromId).toHaveBeenCalledWith('sb_p');
  });

  it('gives up after five minutes, and at once on any other refusal', async () => {
    const fetch = vi.fn().mockResolvedValue(restarting);
    vi.stubGlobal('fetch', fetch);
    const made = floo({ apiKey: 'k', appName: 'p2' }).sandbox.create({ preset: 'custom' } as any);
    const failed = expect(made).rejects.toThrow('floo preset create 503');
    await vi.advanceTimersByTimeAsync(300_000);
    await failed;

    const refused = vi.fn().mockResolvedValue(answer(503, { detail: { code: 'SANDBOX_HOST_AWAY' } }));
    vi.stubGlobal('fetch', refused);
    await expect(floo({ apiKey: 'k', appName: 'p3' }).sandbox.create({ preset: 'custom' } as any)).rejects.toThrow('floo preset create 503');
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('ends the sandbox when its Docker config cannot be written', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(201, { data: { id: 'sb_d' } })));
    mockExec.mockResolvedValue({ wait: async () => 1 });
    await expect(floo({ apiKey: 'k', appName: 'p4' }).sandbox.create({ preset: 'docker' } as any)).rejects.toThrow('daemon.json exited 1');
    expect(mockTerminate).toHaveBeenCalledWith('sb_d');
  });

  it('keeps the network limits it is given', async () => {
    const fetch = vi.fn().mockResolvedValue(answer(201, { data: { id: 'sb_n' } }));
    vi.stubGlobal('fetch', fetch);
    await floo({ apiKey: 'k', appName: 'p6' }).sandbox.create({ preset: 'custom', blockNetwork: true } as any);
    const sent = JSON.parse(fetch.mock.calls[0][1].body);
    expect(sent.block_network).toBe(true);
    expect(sent).not.toHaveProperty('outbound_cidr_allowlist');
  });

  it('refuses options a preset cannot take, before it makes a sandbox', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(floo({ apiKey: 'k', appName: 'p5' }).sandbox.create({ preset: 'docker', ports: [3000], volumes: [{ volume: 'v', mountPath: '/v' }] } as any)).rejects.toThrow('takes no ports, volumes');
    expect(fetch).not.toHaveBeenCalled();
  });
});
