import { createCompute } from '@computesdk/provider';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { canter, CanterError } from '../index';
import { canterMetadata } from '../metadata';

const config = { apiKey: 'test-key', workspaceId: 'wrk_demo' };
const root = 'https://canter.dev/v1/workspaces/wrk_demo/sandboxes';
const box = {
  id: 'sbx_test', workspaceId: 'wrk_demo', phase: 'ready', tier: 'free', size: 'free-1x1',
  name: 'test', createdAt: '2026-01-01T00:00:00Z', vcpus: 1, memoryMiB: 1024, diskGiB: 10,
};
const response = (body: unknown, status = 200) => Response.json(body, { status });
const missing = () => response({ error: { message: 'missing' } }, 404);
const fetchMock = vi.fn<[string, RequestInit], Promise<Response>>();
const api = () => createCompute({ defaultProvider: canter(config) }).instances;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('CANTER_API_KEY', '');
  vi.stubEnv('CANTER_WORKSPACE_ID', '');
});

describe('Canter provider', () => {
  it('loads credentials only on use and validates IDs before making a request', async () => {
    const provider = canter();
    expect(canterMetadata().name).toBe(provider.name);
    await expect(provider.instances.list()).rejects.toThrow('CANTER_API_KEY');
    await expect(canter({ apiKey: 'key' }).instances.list()).rejects.toThrow('CANTER_WORKSPACE_ID');
    await expect(api().destroy('../other')).rejects.toThrow('sandbox ID');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the public API, a single free size, and a bounded environment', async () => {
    fetchMock.mockResolvedValueOnce(response(box, 202));
    const instance = await api().create({ name: 'test', sizeClass: 'xs', envs: { FLAG: '1' }, metadata: { purpose: 'ci' } });
    expect(instance.instanceId).toBe(box.id);
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe(root);
    expect(request).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer test-key' } });
    expect(JSON.parse(String(request?.body))).toMatchObject({
      size: 'free-1x1', name: 'test', enableIfNeeded: true, idempotencyKey: expect.any(String),
      environment: { env: { FLAG: '1' } }, labels: { purpose: 'ci' },
    });
    expect(JSON.stringify(instance.getInstance())).not.toContain('test-key');
  });

  it('does not silently change specs, charge for an upgrade or ignore lifespan constraints', async () => {
    await expect(api().create({ sizeClass: 'md' })).rejects.toThrow();
    await expect(api().create({ vcpus: 4 })).rejects.toThrow('vcpus');
    await expect(api().create({ timeout: 5000 })).rejects.toThrow('timeout');
    await expect(api().create({ metadata: { invalid: 1 } })).rejects.toThrow('labels');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('only uses paid sizes with explicit configuration', async () => {
    fetchMock.mockResolvedValueOnce(response({ ...box, size: 's-2x4', tier: 'paid' }));
    await canter({ ...config, size: 's-2x4' }).instances.create({ sizeClass: 'md' });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ size: 's-2x4', enableIfNeeded: false });
  });

  it('replays a lost admission response with an identical idempotency key', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('transport')).mockResolvedValueOnce(response(box));
    await api().create();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.body).toEqual(fetchMock.mock.calls[1][1]?.body);
  });

  it('surfaces rate limits without retrying or disclosing credentials', async () => {
    const limited = response({ error: { message: 'quota for test-key' } }, 429);
    limited.headers.set('retry-after', '60');
    fetchMock.mockResolvedValueOnce(limited);
    await expect(api().create()).rejects.toMatchObject({ status: 429, retryAfter: '60', message: 'Canter HTTP 429: quota for [redacted]' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('waits for readiness after admission', async () => {
    fetchMock.mockResolvedValueOnce(response({ ...box, phase: 'queued' })).mockResolvedValueOnce(response(box));
    const instance = await api().create();
    expect(instance.instanceId).toBe(box.id);
    expect(fetchMock.mock.calls[1][0]).toBe(root + '/' + box.id);
  });

  it('requests cleanup on failed boots without polling for VM removal', async () => {
    fetchMock.mockResolvedValueOnce(response({ ...box, phase: 'failed', failure: 'no capacity' }))
      .mockResolvedValueOnce(response({ deleting: true }));
    await expect(api().create()).rejects.toThrow('no capacity');
    expect(fetchMock.mock.calls.map(([, req]) => req.method)).toEqual(['POST', 'DELETE']);
  });

  it('cleans up a late admission receipt even if the caller already cancelled', async () => {
    const abort = new AbortController();
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(response({ deleting: true }));
    const creating = api().create({ signal: abort.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    abort.abort();
    await expect(creating).rejects.toThrow(/abort/i);
    finish(response({ ...box, phase: 'queued' }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.map(([, req]) => req.method)).toEqual(['POST', 'DELETE']));
  });

  it('reports both startup and cleanup failure with an ID for reconciliation', async () => {
    fetchMock.mockResolvedValueOnce(response({ ...box, phase: 'failed' })).mockResolvedValueOnce(response({}, 503));
    await expect(api().create()).rejects.toMatchObject({
      message: expect.stringContaining(box.id),
      errors: [expect.any(Error), expect.objectContaining({ status: 503 })],
    });
  });

  it('cleans up when readiness times out', async () => {
    fetchMock.mockResolvedValueOnce(response({ ...box, phase: 'provisioning' }))
      .mockResolvedValueOnce(response({ deleting: true }));
    await expect(canter({ ...config, readyTimeoutMs: 25 }).instances.create()).rejects.toThrow('25 ms');
    expect(fetchMock.mock.calls[1][1]?.method).toBe('DELETE');
  });

  it('waits for the DELETE receipt and makes no follow-up requests', async () => {
    fetchMock.mockResolvedValueOnce(response(box));
    const instance = await api().create();
    let acknowledge!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    const settled = vi.fn();
    const destroying = instance.destroy().then(settled);
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[1]).toMatchObject([root + '/' + box.id, { method: 'DELETE' }]);
    acknowledge(response({ deleting: true }));
    await destroying;
    expect(settled).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects missing receipts, failed requests and ambiguous transport failures', async () => {
    fetchMock.mockResolvedValueOnce(response({ deleting: false }))
      .mockResolvedValueOnce(response({})).mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response({}, 503)).mockRejectedValueOnce(new Error('lost receipt'));
    await expect(api().destroy(box.id)).rejects.toThrow('did not acknowledge');
    await expect(api().destroy(box.id)).rejects.toThrow('did not acknowledge');
    await expect(api().destroy(box.id)).rejects.toMatchObject({ status: 403 });
    await expect(api().destroy(box.id)).rejects.toMatchObject({ status: 503 });
    await expect(api().destroy(box.id)).rejects.toThrow('lost receipt');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each([{ phase: 'deleting' }, { deleteRequested: true }, { phase: 'deleted' }])(
    'hides removed sandboxes from fresh clients and existing handles for %j', async state => {
      const removed = { ...box, ...state };
      const other = { ...box, id: 'sbx_other', phase: 'provisioning' };
      fetchMock.mockResolvedValueOnce(response(box))
        .mockResolvedValueOnce(response(removed))
        .mockResolvedValueOnce(response({ sandboxes: [removed, other] }))
        .mockResolvedValueOnce(response(removed));
      const existing = await api().create();
      expect(await api().getById(box.id)).toBeNull();
      expect((await api().list()).map(item => item.instanceId)).toEqual([other.id]);
      await expect(existing.getInfo()).rejects.toThrow('no longer exists');
    },
  );

  it('distinguishes a missing sandbox from an inaccessible one', async () => {
    fetchMock.mockResolvedValueOnce(missing()).mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response({ ...box, workspaceId: 'wrk_other' })).mockResolvedValueOnce(missing());
    expect(await api().getById(box.id)).toBeNull();
    await expect(api().getById(box.id)).rejects.toBeInstanceOf(CanterError);
    await expect(api().getById(box.id)).rejects.toThrow('different workspace');
    await api().destroy(box.id);
  });

  it('lists live instances and retains their actual state without exposing a port', async () => {
    fetchMock.mockResolvedValueOnce(response({ sandboxes: [box, { ...box, id: 'sbx_old', phase: 'deleted' }] }))
      .mockResolvedValueOnce(response({ ...box, phase: 'asleep' }));
    const listed = await api().list();
    expect(listed).toHaveLength(1);
    expect(await listed[0].getInfo()).toMatchObject({ id: box.id, status: 'stopped', metadata: { phase: 'asleep' } });
    await expect(listed[0].getUrl({ port: 8080 })).rejects.toThrow('public port URLs');
  });
});
