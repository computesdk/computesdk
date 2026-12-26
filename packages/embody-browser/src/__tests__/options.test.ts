import { afterEach, describe, expect, it, vi } from 'vitest';
import { embodyBrowser } from '../index';

const embody = embodyBrowser({ username: 'test-user', accessKey: 'test-key' });

async function connectUrl(options?: Parameters<typeof embody.session.create>[0]) {
  const session = await embody.session.create(options);
  return new URL(session.connectUrl!);
}

function caps(url: URL) {
  return JSON.parse(url.searchParams.get('capabilities')!);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('embody-browser connect URL', () => {
  it('builds the agent browser URL with Basic credentials and empty capabilities', async () => {
    const url = await connectUrl();
    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe('embody-api.lambdatest.com');
    expect(url.pathname).toBe('/agent/browser');
    expect(url.username).toBe('test-user');
    expect(url.password).toBe('test-key');
    expect(caps(url)).toEqual({});
  });

  it('keeps credentials out of the capabilities', async () => {
    const url = await connectUrl({ viewport: { width: 800, height: 600 } });
    expect(url.searchParams.get('capabilities')).not.toContain('test-key');
    expect(url.searchParams.get('capabilities')).not.toContain('test-user');
  });

  it('mints a session ID and reports the session as not yet running', async () => {
    const session = await embody.session.create();
    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(session.status).toBe('created');
  });

  it('maps viewport onto resolution', async () => {
    const url = await connectUrl({ viewport: { width: 1280, height: 720 } });
    expect(caps(url).resolution).toBe('1280x720');
  });

  it('maps a proxy country onto geoLocation', async () => {
    const url = await connectUrl({
      proxies: [{ type: 'residential', geolocation: { country: 'gb' } }],
    });
    expect(caps(url).geoLocation).toBe('GB');
  });

  it('sets the macOS platform for a macOS os', async () => {
    const mac = embodyBrowser({ username: 'u', accessKey: 'k', os: 'macos-tahoe' });
    const session = await mac.session.create();
    expect(caps(new URL(session.connectUrl!))['LT:Options']).toEqual({ platform: 'MacOS Tahoe' });

    const sequoia = embodyBrowser({ username: 'u', accessKey: 'k', os: 'macos-sequoia' });
    const s2 = await sequoia.session.create();
    expect(caps(new URL(s2.connectUrl!))['LT:Options']).toEqual({ platform: 'MacOS Sequoia' });
  });

  it('passes idle, queue and tunnel settings from config', async () => {
    const tuned = embodyBrowser({
      username: 'u',
      accessKey: 'k',
      idleTimeout: 120,
      queueTimeout: 300,
      tunnel: true,
      tunnelName: 'staging',
    });
    const session = await tuned.session.create();
    expect(caps(new URL(session.connectUrl!))).toEqual({
      idleTimeout: 120,
      queueTimeout: 300,
      tunnel: true,
      tunnelName: 'staging',
    });
  });

  it('keeps the tunnel and drops a proxy country, since the two cannot combine', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tunneled = embodyBrowser({ username: 'u', accessKey: 'k', tunnel: true });
    const session = await tunneled.session.create({
      proxies: [{ type: 'residential', geolocation: { country: 'US' } }],
    });
    const c = caps(new URL(session.connectUrl!));
    expect(c.tunnel).toBe(true);
    expect(c.geoLocation).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('does not warn for the options benchmarks pass as false', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await embody.session.create({ proxies: false, stealth: false, recording: false, logging: false, keepAlive: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it('rejects out-of-range timeouts', async () => {
    await expect(embodyBrowser({ username: 'u', accessKey: 'k', idleTimeout: 60 }).session.create()).rejects.toThrow('idleTimeout');
    await expect(embodyBrowser({ username: 'u', accessKey: 'k', queueTimeout: 1000 }).session.create()).rejects.toThrow('queueTimeout');
  });

  it('rejects credentials that would be percent-encoded in the URL', async () => {
    await expect(embodyBrowser({ username: 'me@example.com', accessKey: 'k' }).session.create()).rejects.toThrow('username');
  });

  it('rejects an unknown os', async () => {
    await expect(embodyBrowser({ username: 'u', accessKey: 'k', os: 'windows' as never }).session.create()).rejects.toThrow('os');
  });

  it.each(['constructor', 'toString'])('rejects the inherited key %s as an os', async (os) => {
    await expect(embodyBrowser({ username: 'u', accessKey: 'k', os: os as never }).session.create()).rejects.toThrow('os');
  });

  it('honors the endpoint config and EMBODY_BROWSER_URL env', async () => {
    const custom = embodyBrowser({ username: 'u', accessKey: 'k', endpoint: 'wss://example.test/agent/browser' });
    expect(new URL((await custom.session.create()).connectUrl!).host).toBe('example.test');

    process.env.EMBODY_BROWSER_URL = 'wss://other.test/agent/browser';
    try {
      const fromEnv = embodyBrowser({ username: 'u', accessKey: 'k' });
      expect(new URL((await fromEnv.session.create()).connectUrl!).host).toBe('other.test');
    } finally {
      delete process.env.EMBODY_BROWSER_URL;
    }
  });

  it('reads credentials from LT_USERNAME and LT_ACCESS_KEY', async () => {
    const saved = { u: process.env.LT_USERNAME, k: process.env.LT_ACCESS_KEY };
    process.env.LT_USERNAME = 'env-user';
    process.env.LT_ACCESS_KEY = 'env-key';
    try {
      const url = new URL((await embodyBrowser({}).session.create()).connectUrl!);
      expect(url.username).toBe('env-user');
      expect(url.password).toBe('env-key');
    } finally {
      if (saved.u === undefined) delete process.env.LT_USERNAME; else process.env.LT_USERNAME = saved.u;
      if (saved.k === undefined) delete process.env.LT_ACCESS_KEY; else process.env.LT_ACCESS_KEY = saved.k;
    }
  });

  it('throws a helpful error without credentials', async () => {
    const saved = { u: process.env.LT_USERNAME, k: process.env.LT_ACCESS_KEY };
    delete process.env.LT_USERNAME;
    delete process.env.LT_ACCESS_KEY;
    try {
      await expect(embodyBrowser({}).session.create()).rejects.toThrow('LT_ACCESS_KEY');
    } finally {
      if (saved.u !== undefined) process.env.LT_USERNAME = saved.u;
      if (saved.k !== undefined) process.env.LT_ACCESS_KEY = saved.k;
    }
  });
});

describe('embody-browser session records', () => {
  it('finds, lists, rebuilds and forgets a session created in this process', async () => {
    const session = await embody.session.create({ viewport: { width: 1024, height: 768 } });

    const found = await embody.session.getById(session.sessionId);
    expect(found?.sessionId).toBe(session.sessionId);

    const listed = await embody.session.list();
    expect(listed.some((s) => s.sessionId === session.sessionId)).toBe(true);

    const rebuilt = new URL(await embody.getConnectUrl(session.sessionId));
    expect(caps(rebuilt).resolution).toBe('1024x768');

    await embody.session.destroy(session.sessionId);
    expect(await embody.session.getById(session.sessionId)).toBeNull();
  });

  it('leaves the credential-bearing connect URL out of list entries', async () => {
    const session = await embody.session.create();
    const entry = (await embody.session.list()).find((s) => s.sessionId === session.sessionId);
    expect(entry).toBeDefined();
    expect(entry?.connectUrl).toBeUndefined();
    expect(new URL(await embody.getConnectUrl(session.sessionId)).password).toBe('test-key');
    await embody.session.destroy(session.sessionId);
  });

  it.each([
    ['account', { username: 'other-user', accessKey: 'other-key' }],
    ['endpoint', { username: 'test-user', accessKey: 'test-key', endpoint: 'wss://example.test/agent/browser' }],
  ])('hides sessions from an instance with a different %s', async (_what, config) => {
    const other = embodyBrowser(config);
    const session = await embody.session.create();

    expect((await other.session.list()).some((s) => s.sessionId === session.sessionId)).toBe(false);
    expect(await other.session.getById(session.sessionId)).toBeNull();
    await expect(other.getConnectUrl(session.sessionId)).rejects.toThrow('Unknown');
    await other.session.destroy(session.sessionId);
    expect(await embody.session.getById(session.sessionId)).not.toBeNull();

    await embody.session.destroy(session.sessionId);
  });

  it('returns null for an unknown session', async () => {
    expect(await embody.session.getById('not-a-session')).toBeNull();
  });
});
