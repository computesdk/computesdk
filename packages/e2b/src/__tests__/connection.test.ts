import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { Sandbox } from 'e2b';
import { e2b } from '../index';

afterEach(() => { vi.unstubAllEnvs(); });

it('preserves configured endpoints for undefined overrides and forwards an explicit SDK validation choice', async () => {
  const create = vi.spyOn(Sandbox, 'create').mockRejectedValue(new Error('stop before transport'));
  try {
    const config = { apiUrl: 'https://control.example.test', domain: 'sandbox.example.test', apiKey: 'custom' };
    await expect(e2b(config).instances.create({ domain: undefined, apiUrl: undefined, validateApiKey: true })).rejects.toThrow('stop before transport');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ ...config, validateApiKey: true }));
  } finally {
    create.mockRestore();
  }
});

it('sends lifecycle and template requests to the compatible backend', async () => {
  vi.stubEnv('E2B_ACCESS_TOKEN', 'hosted-test-token');
  const authorization: (string | undefined)[] = [];
  const customHeaders: (string | string[] | undefined)[] = [];
  const requests: [string | undefined, string | undefined, unknown][] = [];
  const server = createServer((req, res) => {
    const path = req.url?.split('?')[0];
    authorization.push(req.headers.authorization);
    customHeaders.push(req.headers['x-test']);
    requests.push([req.method, path, req.headers['x-api-key']]);
    res.setHeader('Content-Type', 'application/json');
    const body = path?.endsWith('/snapshots') ? { snapshotID: 'snap-1' } : { sandboxID: 'sbx-1', envdVersion: '0.4.0' };
    res.end(JSON.stringify(req.method === 'GET' ? [] : body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const apiKey = 'compatible-token';
    const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/control/`;
    vi.stubEnv('E2B_API_URL', `${apiUrl}fallback`);
    const { instances, template } = e2b({ apiKey, apiUrl, domain: 'sandbox.example.test' });
    await expect(instances.create({ apiUrl: `${apiUrl}other` })).rejects.toThrow(/conflicts/);
    await expect(instances.create({ domain: 'other.example.test' })).rejects.toThrow(/conflicts/);
    expect(requests).toHaveLength(0);
    const instance = await instances.create({ domain: 'SANDBOX.EXAMPLE.TEST', apiUrl: apiUrl.slice(0, -1), apiHeaders: { 'X-Test': 'custom' } });
    await instance.getInstance().createSnapshot({ headers: { 'X-Test': 'snapshot' } });
    await instances.getById('sbx-1');
    await instances.list();
    await instances.destroy('sbx-1');
    if (!template) throw new Error('Expected E2B template support');
    await template.list();
    await template.delete('template-1');
    expect(customHeaders.slice(0, 2)).toEqual(['custom', 'snapshot']);
    expect(authorization.filter(value => value !== undefined)).toEqual([]);
    expect(requests).toEqual([
      ['POST', expect.stringMatching(/^\/control\/(?:v2\/)?sandboxes$/), apiKey],
      ['POST', '/control/sandboxes/sbx-1/snapshots', apiKey],
      ['POST', expect.stringMatching(/^\/control\/(?:v2\/)?sandboxes\/sbx-1\/connect$/), apiKey],
      ['GET', '/control/v2/sandboxes', apiKey],
      ['POST', expect.stringMatching(/^\/control\/(?:v2\/)?sandboxes\/sbx-1\/connect$/), apiKey],
      ['DELETE', '/control/sandboxes/sbx-1', apiKey],
      ['GET', '/control/v2/templates', apiKey],
      ['DELETE', '/control/templates/template-1', apiKey],
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});
