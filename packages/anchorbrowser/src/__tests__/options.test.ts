import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  NotFoundError: class NotFoundError extends Error {},
  createAnchorbrowserClient: vi.fn((config: unknown) => ({ config })),
  createSession: vi.fn(async (_options: unknown) => ({ data: { id: 'session-id', cdp_url: 'wss://anchor.example' } })),
  getSession: vi.fn(async (_options: unknown) => ({ data: { session_id: 'session-id', status: 'running' } })),
  getAllSessionsStatus: vi.fn(async (_options: unknown) => ({
    data: { count: 1, items: [{ session_id: 'session-id', status: 'running', created_at: '2026-01-01T00:00:00Z' }] },
  })),
  deleteSession: vi.fn(async (_options: unknown) => ({ data: { status: 'success' } })),
  createProfile: vi.fn(async (_options: unknown) => ({ data: { status: 'success' } })),
  getProfile: vi.fn(async (_options: unknown) => ({ data: { name: 'my-profile', created_at: '2026-01-01T00:00:00Z' } })),
  listProfiles: vi.fn(async (_options: unknown) => ({ data: { count: 1, items: [{ name: 'my-profile' }, {}] } })),
  deleteProfile: vi.fn(async (_options: unknown) => ({ data: { status: 'success' } })),
  uploadExtension: vi.fn(async (_options: unknown) => ({ data: { id: 'extension-id', name: 'my-extension' } })),
  getExtension: vi.fn(async (_options: unknown): Promise<unknown> => ({ data: { id: 'extension-id', name: 'my-extension' } })),
  deleteExtension: vi.fn(async (_options: unknown) => ({ data: { status: 'success' } })),
  listRecordings: vi.fn(async (_options: unknown) => ({
    data: {
      count: 2,
      items: [
        { id: 'secondary', is_primary: false, file_link: 'https://anchor.example/secondary.mp4' },
        { id: 'primary', is_primary: true, file_link: 'https://anchor.example/primary.mp4' },
      ],
    },
  })),
}));

vi.mock('anchorbrowser', () => ({
  NotFoundError: sdk.NotFoundError,
  createAnchorbrowserClient: sdk.createAnchorbrowserClient,
  Sessions: {
    createSession: sdk.createSession,
    getSession: sdk.getSession,
    getAllSessionsStatus: sdk.getAllSessionsStatus,
    deleteSession: sdk.deleteSession,
  },
  Profiles: {
    createProfile: sdk.createProfile,
    getProfile: sdk.getProfile,
    listProfiles: sdk.listProfiles,
    deleteProfile: sdk.deleteProfile,
  },
  Extensions: {
    uploadExtension: sdk.uploadExtension,
    getExtension: sdk.getExtension,
    deleteExtension: sdk.deleteExtension,
  },
  Recordings: {
    listRecordings: sdk.listRecordings,
  },
}));

import { anchorbrowser } from '../index';

type ClientConfig = { baseUrl: string; auth: () => string };

function lastCall<T>(mock: { mock: { calls: unknown[][] } }): T {
  return mock.mock.calls.at(-1)![0] as T;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('anchorbrowser option mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preserves explicit false stealth and proxy values', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({
      stealth: false,
      proxies: false,
      viewport: { width: 1920, height: 1080 },
    });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      browser: {
        viewport: { width: 1920, height: 1080 },
        extra_stealth: { active: false },
      },
      session: {
        proxy: { active: false, type: 'anchor_proxy' },
      },
    });
  });

  it('turns on the CAPTCHA solver with stealth and maps proxies true to a US proxy', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ stealth: true, proxies: true });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      browser: {
        extra_stealth: { active: true },
        captcha_solver: { active: true },
      },
      session: {
        proxy: { active: true, type: 'anchor_proxy', country_code: 'us' },
      },
    });
  });

  it('leaves the CAPTCHA solver off for stealth without a proxy', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ stealth: true });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      browser: { extra_stealth: { active: true } },
    });
  });

  it('turns off the idle timeout for keepAlive', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ keepAlive: true });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      session: { timeout: { idle_timeout: -1 } },
    });
  });

  it('keeps the max duration from timeout when keepAlive is set', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ keepAlive: true, timeout: 1800 });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      session: { timeout: { max_duration: 30, idle_timeout: -1 } },
    });
  });

  it('leaves the idle timeout at the Anchor default without keepAlive', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ keepAlive: false, timeout: 600 });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      session: { timeout: { max_duration: 10 } },
    });
  });

  it('sends Mac hardware from config even without session options', async () => {
    const provider = anchorbrowser({ apiKey: 'test', hardware: 'mac' });

    await provider.session.create();

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({ session: { hardware: 'mac' } });
  });

  it('sends no hardware key when hardware is not configured', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create();

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({});
  });

  it('combines Mac hardware, stealth, solver and US proxy', async () => {
    const provider = anchorbrowser({ apiKey: 'test', hardware: 'mac' });

    await provider.session.create({
      stealth: true,
      proxies: true,
      viewport: { width: 1920, height: 1080 },
    });

    expect(lastCall<{ body: unknown }>(sdk.createSession).body).toEqual({
      browser: {
        viewport: { width: 1920, height: 1080 },
        extra_stealth: { active: true },
        captcha_solver: { active: true },
      },
      session: {
        hardware: 'mac',
        proxy: { active: true, type: 'anchor_proxy', country_code: 'us' },
      },
    });
  });
});

describe('anchorbrowser SDK client', () => {
  it('builds a client from the provider config instead of the shared default client', async () => {
    const provider = anchorbrowser({ apiKey: 'key-a', baseURL: 'https://api.example.test' });

    await provider.session.create();

    const config = lastCall<ClientConfig>(sdk.createAnchorbrowserClient);
    expect(config.baseUrl).toBe('https://api.example.test');
    expect(config.auth()).toBe('key-a');
    expect(lastCall<{ client: unknown }>(sdk.createSession).client).toBe(
      sdk.createAnchorbrowserClient.mock.results.at(-1)!.value,
    );
  });

  it('keeps two providers with different keys apart', async () => {
    await anchorbrowser({ apiKey: 'key-a' }).session.list();
    const first = lastCall<ClientConfig>(sdk.createAnchorbrowserClient);
    await anchorbrowser({ apiKey: 'key-b' }).session.list();
    const second = lastCall<ClientConfig>(sdk.createAnchorbrowserClient);

    expect(first.auth()).toBe('key-a');
    expect(second.auth()).toBe('key-b');
    expect(first.baseUrl).toBe('https://api.anchorbrowser.io');
  });

  it('applies the configured timeout to each request', async () => {
    await anchorbrowser({ apiKey: 'test', timeout: 5000 }).session.list();
    expect(lastCall<{ signal?: AbortSignal }>(sdk.getAllSessionsStatus).signal).toBeInstanceOf(AbortSignal);

    await anchorbrowser({ apiKey: 'test' }).session.list();
    expect(lastCall<{ signal?: AbortSignal }>(sdk.getAllSessionsStatus).signal).toBeUndefined();
  });
});

describe('anchorbrowser sessions', () => {
  it('returns the session id and CDP URL from create', async () => {
    const session = await anchorbrowser({ apiKey: 'test' }).session.create();

    expect(session.sessionId).toBe('session-id');
    expect(session.connectUrl).toBe('wss://anchor.example');
  });

  it('retrieves a session by id', async () => {
    const session = await anchorbrowser({ apiKey: 'test' }).session.getById('session-id');

    expect(lastCall<{ path: unknown }>(sdk.getSession).path).toEqual({ session_id: 'session-id' });
    expect(session?.sessionId).toBe('session-id');
    expect(session?.status).toBe('running');
    expect(session?.connectUrl).toBe('wss://connect.anchorbrowser.io?apiKey=test&sessionId=session-id');
  });

  it('returns null when the session lookup fails', async () => {
    sdk.getSession.mockRejectedValueOnce(new Error('404'));

    expect(await anchorbrowser({ apiKey: 'test' }).session.getById('missing')).toBeNull();
  });

  it('lists running sessions', async () => {
    const sessions = await anchorbrowser({ apiKey: 'test' }).session.list();

    expect(sessions.map((s) => [s.sessionId, s.status])).toEqual([['session-id', 'running']]);
  });

  it('ends a session by id', async () => {
    await anchorbrowser({ apiKey: 'test' }).session.destroy('session-id');

    expect(lastCall<{ path: unknown }>(sdk.deleteSession).path).toEqual({ session_id: 'session-id' });
  });
});

describe('anchorbrowser profiles', () => {
  it('creates a profile from a session', async () => {
    const profile = await anchorbrowser({ apiKey: 'test' }).profile!.create({
      name: 'my-profile',
      metadata: { sessionId: 'session-id', description: 'logged in' },
    });

    expect(lastCall<{ body: unknown }>(sdk.createProfile).body).toEqual({
      name: 'my-profile',
      source: 'session',
      session_id: 'session-id',
      description: 'logged in',
    });
    expect(profile.profileId).toBe('my-profile');
  });

  it('gets, lists and deletes profiles by name', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    expect((await provider.profile!.get('my-profile'))?.name).toBe('my-profile');
    expect(lastCall<{ path: unknown }>(sdk.getProfile).path).toEqual({ name: 'my-profile' });

    expect((await provider.profile!.list()).map((p) => p.profileId)).toEqual(['my-profile']);

    await provider.profile!.delete('my-profile');
    expect(lastCall<{ path: unknown }>(sdk.deleteProfile).path).toEqual({ name: 'my-profile' });
  });
});

describe('anchorbrowser extensions', () => {
  it('uploads an extension as a named file', async () => {
    const extension = await anchorbrowser({ apiKey: 'test' }).extension!.create({
      name: 'my-extension',
      file: new Uint8Array([80, 75, 3, 4]),
    });

    const body = lastCall<{ body: { name: string; file: File } }>(sdk.uploadExtension).body;
    expect(body.name).toBe('my-extension');
    expect(body.file).toBeInstanceOf(File);
    expect(body.file.name).toBe('my-extension.zip');
    expect(new Uint8Array(await body.file.arrayBuffer())).toEqual(new Uint8Array([80, 75, 3, 4]));
    expect(extension).toEqual({ extensionId: 'extension-id', name: 'my-extension' });
  });

  it('requires a name to upload an extension', async () => {
    await expect(
      anchorbrowser({ apiKey: 'test' }).extension!.create({ file: new Uint8Array([1]) }),
    ).rejects.toThrow(/requires an extension name/);
    expect(sdk.uploadExtension).not.toHaveBeenCalled();
  });

  it('gets an extension by id from the wrapped response the API returns', async () => {
    const extension = await anchorbrowser({ apiKey: 'test' }).extension!.get('extension-id');

    expect(lastCall<{ path: unknown }>(sdk.getExtension).path).toEqual({ id: 'extension-id' });
    expect(extension).toEqual({ extensionId: 'extension-id', name: 'my-extension' });
  });

  it('gets an extension by id from the unwrapped response the SDK types describe', async () => {
    sdk.getExtension.mockResolvedValueOnce({ id: 'extension-id', manifest: { name: 'manifest-name' } });

    expect(await anchorbrowser({ apiKey: 'test' }).extension!.get('extension-id')).toEqual({
      extensionId: 'extension-id',
      name: 'manifest-name',
    });
  });

  it('returns null when the extension is not found', async () => {
    sdk.getExtension.mockRejectedValueOnce(new sdk.NotFoundError('Extension not found'));

    expect(await anchorbrowser({ apiKey: 'test' }).extension!.get('missing')).toBeNull();
  });

  it('rethrows extension lookup errors that are not a not-found response', async () => {
    sdk.getExtension.mockRejectedValueOnce(new Error('429 rate limited'));

    await expect(anchorbrowser({ apiKey: 'test' }).extension!.get('extension-id')).rejects.toThrow('429 rate limited');
  });

  it('deletes an extension by id', async () => {
    await anchorbrowser({ apiKey: 'test' }).extension!.delete('extension-id');

    expect(lastCall<{ path: unknown }>(sdk.deleteExtension).path).toEqual({ id: 'extension-id' });
  });
});

describe('anchorbrowser recordings', () => {
  it('returns the primary recording of a session', async () => {
    const recording = await anchorbrowser({ apiKey: 'test' }).recording!.get('session-id');

    expect(lastCall<{ path: unknown }>(sdk.listRecordings).path).toEqual({ session_id: 'session-id' });
    expect(recording).toEqual({
      recordingId: 'primary',
      sessionId: 'session-id',
      format: 'mp4',
      url: 'https://anchor.example/primary.mp4',
    });
  });
});
