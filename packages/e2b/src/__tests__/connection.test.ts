import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { e2b } from '../index';

afterEach(() => { vi.unstubAllEnvs(); });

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
    res.end(JSON.stringify(req.method === 'GET' ? [] : { sandboxID: 'sbx-1', envdVersion: '0.4.0' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const apiKey = 'compatible-token';
    const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/control/`;
    vi.stubEnv('E2B_API_URL', `${apiUrl}fallback`);
    const { instances, template } = e2b({ apiKey, apiUrl, domain: 'sandbox.example.test' });
    await instances.create({ domain: undefined, apiUrl: undefined, apiHeaders: { 'X-Test': 'custom' } });
    await instances.getById('sbx-1');
    await instances.list();
    await instances.destroy('sbx-1');
    if (!template) throw new Error('Expected E2B template support');
    await template.list();
    await template.delete('template-1');
    expect(customHeaders[0]).toBe('custom');
    expect(authorization.filter(value => value !== undefined)).toEqual([]);
    expect(requests).toEqual([
      ['POST', '/control/sandboxes', apiKey],
      ['POST', '/control/sandboxes/sbx-1/connect', apiKey],
      ['GET', '/control/v2/sandboxes', apiKey],
      ['POST', '/control/sandboxes/sbx-1/connect', apiKey],
      ['DELETE', '/control/sandboxes/sbx-1', apiKey],
      ['GET', '/control/v2/templates', apiKey],
      ['DELETE', '/control/templates/template-1', apiKey],
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});
