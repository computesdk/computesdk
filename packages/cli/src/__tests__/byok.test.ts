import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const { fetchMock } = vi.hoisted(() => ({
  fetchMock: vi.fn<[URL | string, RequestInit | undefined], Promise<Response>>(),
}));

vi.mock('../actions-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../actions-client.js')>();
  return {
    ...actual,
    resolveActionsAuth: vi.fn(async () => ({ apiKey: 'test', baseUrl: 'https://platform.computesdk.com', orgSlug: null })),
    ActionsClient: vi.fn(function ActionsClient(auth: ConstructorParameters<typeof actual.ActionsClient>[0]) {
      return new actual.ActionsClient(auth, fetchMock as unknown as typeof fetch);
    }),
  };
});

const { registerByokCommands, parseRateArgs, parseConcurrencyLimit, keyBody } = await import('../byok.js');
const { resolveActionsAuth } = await import('../actions-client.js');

class Exit extends Error {
  constructor(public code: number | undefined) {
    super(`exit ${code}`);
  }
}

function program(): Command {
  const p = new Command().enablePositionalOptions().exitOverride();
  registerByokCommands(p);
  return p;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const rate = (perHour: number) => ({
  usd: perHour,
  per: 'hour' as const,
  rateUsd: { perSecond: perHour / 3600, perMinute: perHour / 60, perHour },
});

const KEY = {
  provider: 'blaxel',
  keyHint: '…abcd',
  lastCheckedAt: '2026-11-11T17:00:00.000Z',
  status: 'connected' as const,
  statusDetail: null,
  actCapable: false,
  credential: 'key' as const,
  fields: [],
};

const BLAXEL = { provider: 'blaxel', regions: [], key: KEY, rate: rate(0.1), customRate: null, platformRate: rate(0.1) };
const BEAM = {
  provider: 'beam',
  regions: ['us-east'],
  key: { ...KEY, provider: 'beam', keyHint: null, status: 'unconfigured' as const },
  rate: rate(0.05),
  customRate: rate(0.05),
  platformRate: rate(0.2),
};

let stdout: string;
let stderr: string;
const requests = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    method: init?.method ?? 'GET',
    url: String(url).replace('https://platform.computesdk.com', ''),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  }));

async function cli(...args: string[]): Promise<number> {
  try {
    await program().parseAsync(['byok', ...args], { from: 'user' });
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code ?? 0;
    if (e && typeof e === 'object' && 'exitCode' in e) return Number((e as { exitCode: number }).exitCode);
    throw e;
  }
}

beforeEach(() => {
  fetchMock.mockReset();
  stdout = '';
  stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((stdout += String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((stderr += String(s)), true));
  vi.spyOn(console, 'log').mockImplementation((...a) => void (stdout += a.join(' ') + '\n'));
  vi.spyOn(console, 'error').mockImplementation((...a) => void (stderr += a.join(' ') + '\n'));
  vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Exit(code === undefined || code === null ? undefined : Number(code));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('compute byok list', () => {
  it('GETs /api/v1/providers, bare or as list', async () => {
    fetchMock.mockResolvedValue(json({ providers: [BLAXEL, BEAM] }));
    expect(await cli('--json')).toBe(0);
    expect(await cli('list', '--json')).toBe(0);
    expect(requests().map((r) => r.url)).toEqual(['/api/v1/providers', '/api/v1/providers']);
  });

  it('shows key state and which rate costs report at, never a key', async () => {
    fetchMock.mockResolvedValueOnce(json({ providers: [BLAXEL, BEAM] }));
    expect(await cli('list')).toBe(0);
    const lines = stdout.split('\n');
    expect(lines.find((l) => l.includes('blaxel'))).toMatch(/connected.*…abcd.*\$0\.1\/hr.*platform/);
    expect(lines.find((l) => l.includes('beam'))).toMatch(/no key.*\$0\.05\/hr.*custom/);
  });
});

describe('compute byok keys', () => {
  it('configure PUTs the key to the providers route and --verify tests it there', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ key: { ...KEY, status: 'unconfigured' } }))
      .mockResolvedValueOnce(json({ key: KEY, verified: true }));
    expect(await cli('configure', 'blaxel', '--field', 'apiKey=k', 'workspace=w', '--verify', '--json')).toBe(0);
    expect(requests()).toEqual([
      { method: 'PUT', url: '/api/v1/providers/blaxel/key', body: { fields: { apiKey: 'k', workspace: 'w' } } },
      { method: 'POST', url: '/api/v1/providers/blaxel/verify', body: {} },
    ]);
  });

  it('configure never sends a key to an untrusted host, even with --allow-untrusted-host', async () => {
    vi.mocked(resolveActionsAuth).mockResolvedValueOnce({ apiKey: 'test', baseUrl: 'https://evil.example', orgSlug: null } as never);
    expect(await cli('configure', 'blaxel', '--key', 'k', '--allow-untrusted-host', '--json')).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stderr).toContain('untrusted_host');
  });

  it('verify exits 1 when the test fails', async () => {
    fetchMock.mockResolvedValueOnce(json({ key: { ...KEY, status: 'error', statusDetail: 'bad key' }, verified: false }));
    await cli('verify', 'blaxel');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(stdout).toContain('not verified');
  });

  it('remove needs -y off a terminal, then DELETEs the key', async () => {
    expect(await cli('remove', 'blaxel', '--json')).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json({ provider: 'blaxel', deleted: true }));
    expect(await cli('rm', 'blaxel', '-y', '--json')).toBe(0);
    expect(requests()).toEqual([{ method: 'DELETE', url: '/api/v1/providers/blaxel/key', body: undefined }]);
  });

  it('keyBody takes --key or --field, not both', () => {
    expect(keyBody({ key: 'k' })).toEqual({ key: 'k' });
    expect(() => keyBody({ key: 'k', field: ['a=b'] })).toThrow(/either/);
    expect(() => keyBody({})).toThrow(/--key/);
  });
});

describe('compute byok rate', () => {
  it('set PUTs usd and per (hour by default) and says billing is unchanged', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: BEAM }));
    expect(await cli('rate', 'set', 'beam', '0.05')).toBe(0);
    expect(requests()).toEqual([{ method: 'PUT', url: '/api/v1/providers/beam/rate', body: { usd: 0.05, per: 'hour' } }]);
    expect(stdout).toContain('billing is unchanged');
  });

  it('clear DELETEs the custom rate', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: { ...BEAM, customRate: null, rate: rate(0.2) } }));
    expect(await cli('rate', 'clear', 'beam')).toBe(0);
    expect(requests()).toEqual([{ method: 'DELETE', url: '/api/v1/providers/beam/rate', body: undefined }]);
    expect(stdout).toContain('platform rate');
  });

  it('parseRateArgs refuses what the route would', () => {
    expect(parseRateArgs('0.5', 'minute')).toEqual({ usd: 0.5, per: 'minute' });
    expect(() => parseRateArgs('-1', undefined)).toThrow();
    expect(() => parseRateArgs('2000', undefined)).toThrow();
    expect(() => parseRateArgs('1', 'day')).toThrow(/--per/);
  });
});

describe('compute byok concurrency', () => {
  const LIMITED = { ...BLAXEL, concurrency: { maxConcurrent: 10, running: 3 } };

  it('set PUTs maxConcurrent and says a full key routes on rather than failing', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: LIMITED }));
    expect(await cli('concurrency', 'set', 'blaxel', '10')).toBe(0);
    expect(requests()).toEqual([{ method: 'PUT', url: '/api/v1/providers/blaxel/concurrency', body: { maxConcurrent: 10 } }]);
    expect(stdout).toMatch(/at most 10/);
    expect(stdout).toMatch(/3 running/);
    expect(stdout).toMatch(/next provider/);
  });

  it('set and clear never print control sequences from the live count', async () => {
    const evil = 'x\u001b]0;pwned\u0007\u001b[2J';
    fetchMock
      .mockResolvedValueOnce(json({ provider: { ...BLAXEL, concurrency: { maxConcurrent: 10, running: evil } } }))
      .mockResolvedValueOnce(json({ provider: { ...BLAXEL, concurrency: { maxConcurrent: null, running: evil } } }));
    expect(await cli('concurrency', 'set', 'blaxel', '10')).toBe(0);
    expect(await cli('concurrency', 'clear', 'blaxel')).toBe(0);
    expect(stdout).toMatch(/running now/);
    // eslint-disable-next-line no-control-regex
    expect(stdout).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/);
  });

  it('clear PUTs null', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: { ...LIMITED, concurrency: { maxConcurrent: null, running: 3 } } }));
    expect(await cli('concurrency', 'clear', 'blaxel', '--json')).toBe(0);
    expect(requests()).toEqual([{ method: 'PUT', url: '/api/v1/providers/blaxel/concurrency', body: { maxConcurrent: null } }]);
    expect(JSON.parse(stdout).provider.concurrency.maxConcurrent).toBeNull();
  });

  it('set refuses a limit the route would, before any request', async () => {
    for (const bad of ['0', '-1', '1.5', 'ten', '1000001']) {
      expect(await cli('concurrency', 'set', 'blaxel', bad, '--json')).toBe(1);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parseConcurrencyLimit takes whole numbers from 1 to 1000000', () => {
    expect(parseConcurrencyLimit('1')).toBe(1);
    expect(parseConcurrencyLimit('1000000')).toBe(1_000_000);
    expect(() => parseConcurrencyLimit('0')).toThrow(/<max>/);
    expect(() => parseConcurrencyLimit('2.5')).toThrow(/<max>/);
    expect(() => parseConcurrencyLimit('')).toThrow(/<max>/);
  });

  it('show prints the limit and live count, and tolerates a platform without the field', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: LIMITED })).mockResolvedValueOnce(json({ provider: BLAXEL }));
    expect(await cli('show', 'blaxel')).toBe(0);
    expect(stdout).toMatch(/concurrency\s+3 of 10 running/);
    stdout = '';
    expect(await cli('show', 'blaxel')).toBe(0);
    expect(stdout).not.toMatch(/concurrency/);
  });
});
