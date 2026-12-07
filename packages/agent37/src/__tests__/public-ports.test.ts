import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent37 } from '../index';

const instance = { id: 'box', status: 'running', template: 'agent37-base', type: 'default', region: 'us', resources: { cpu: 2, memory: 4, disk: 4 }, url: 'https://box.invalid', created: 0 };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

describe('Agent37 public ports (mock-only)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function boxWith(responses: Record<string, ReturnType<typeof reply>>) {
    const fetch = vi.fn(async (url: string, init: { method: string }) => responses[`${init.method} ${new URL(url).pathname}`] ?? reply(201, instance));
    vi.stubGlobal('fetch', fetch);
    const provider = agent37({ apiKey: 'test' });
    const sandbox = await provider.instances.create({ templateId: 'agent37-base' });
    return { fetch, sandbox };
  }

  it('returns the URL a new public port gets', async () => {
    const { sandbox } = await boxWith({ 'POST /v1/instances/box/public-ports': reply(201, { port: 4100, url: 'https://slug.agent37.app' }) });
    await expect(sandbox.getUrl({ port: 4100, public: true } as never)).resolves.toBe('https://slug.agent37.app');
  });

  it.each([
    ['an array', [{ port: 8443, url: 'https://tg.agent37.app' }, { port: 4100, url: 'https://slug.agent37.app' }]],
    ['{ data }', { data: [{ port: 4100, url: 'https://slug.agent37.app' }] }],
  ])('returns the existing URL when the port already has one (list as %s)', async (_shape, list) => {
    const { sandbox } = await boxWith({
      'POST /v1/instances/box/public-ports': reply(409, { error: { code: 'public_port_exists', message: 'Port 4100 already has a public URL.' } }),
      'GET /v1/instances/box/public-ports': reply(200, list),
    });
    await expect(sandbox.getUrl({ port: 4100, public: true } as never)).resolves.toBe('https://slug.agent37.app');
  });

  it('keeps the 409 when the listing has no entry for the port', async () => {
    const { sandbox } = await boxWith({
      'POST /v1/instances/box/public-ports': reply(409, { error: { code: 'public_port_exists' } }),
      'GET /v1/instances/box/public-ports': reply(200, []),
    });
    await expect(sandbox.getUrl({ port: 4100, public: true } as never)).rejects.toThrow('public_port_exists');
  });

  it('keeps the 409 when listing the ports fails', async () => {
    const { sandbox } = await boxWith({
      'POST /v1/instances/box/public-ports': reply(409, { error: { code: 'public_port_exists' } }),
      'GET /v1/instances/box/public-ports': reply(500, { error: { code: 'internal' } }),
    });
    await expect(sandbox.getUrl({ port: 4100, public: true } as never)).rejects.toThrow('public_port_exists');
  });

  it('does not list on other errors', async () => {
    const { fetch, sandbox } = await boxWith({ 'POST /v1/instances/box/public-ports': reply(400, { error: { code: 'port_forbidden' } }) });
    await expect(sandbox.getUrl({ port: 22022, public: true } as never)).rejects.toThrow('(400)');
    expect(fetch.mock.calls.some(([, init]) => init.method === 'GET')).toBe(false);
  });
});
