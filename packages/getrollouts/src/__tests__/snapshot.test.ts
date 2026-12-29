import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getrollouts } from '../index';
import { apiRequest } from '../client';

vi.mock('../client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../client')>()),
  apiRequest: vi.fn(),
}));

describe('getrollouts snapshots (mocked API)', () => {
  const calls: Array<{ method: string; path: string; body?: any }> = [];

  beforeEach(() => {
    calls.length = 0;
    vi.mocked(apiRequest).mockImplementation(async (_origin: string, method: string, path: string, options: any) => {
      calls.push({ method, path, body: options.body });
      if (method === 'POST' && path === '/sandboxes/sbx1/snapshots') {
        return { status: 201, data: { snapshotID: 'snap1:default', names: ['team/after-install'] } } as any;
      }
      if (method === 'GET' && path === '/snapshots?limit=100') {
        return { status: 200, data: [{ snapshotID: 'snap1:default' }], headers: { 'x-next-token': 'page2' } } as any;
      }
      if (method === 'GET' && path === '/snapshots?limit=100&nextToken=page2') {
        return { status: 200, data: [{ snapshotID: 'snap2:default', createdAt: '2026-12-29T00:00:00Z' }], headers: {} } as any;
      }
      if (method === 'POST' && path === '/sandboxes') {
        return { status: 201, data: { sandboxID: 'sbx2', startedAt: new Date().toISOString() } } as any;
      }
      return { status: 200, data: undefined } as any;
    });
  });
  afterEach(() => {
    vi.mocked(apiRequest).mockReset();
  });

  const provider = () => getrollouts({ apiKey: 'test' });

  it('declares rootfs snapshots with memory that keep the source', () => {
    expect(provider().snapshot?.capabilities).toEqual({ scope: 'rootfs', memory: true, destroysSource: false });
  });

  it('creates a snapshot of a running sandbox', async () => {
    const snap = await provider().snapshot!.create('sbx1', { name: 'after-install' });
    expect(snap.id).toBe('snap1:default');
    expect(calls[0]).toEqual({ method: 'POST', path: '/sandboxes/sbx1/snapshots', body: { name: 'after-install' } });
  });

  it('lists every page of snapshots', async () => {
    const list = await provider().snapshot!.list();
    expect(list.map((s) => s.id)).toEqual(['snap1:default', 'snap2:default']);
    expect(calls.map((c) => c.path)).toEqual(['/snapshots?limit=100', '/snapshots?limit=100&nextToken=page2']);
  });

  it('deletes a snapshot through its bare template ID', async () => {
    await provider().snapshot!.delete('snap1:default');
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/templates/snap1' });
  });

  it('boots a sandbox from a snapshot ID', async () => {
    await provider().sandbox.create({ snapshotId: 'snap1:default' });
    expect(calls.find((c) => c.path === '/sandboxes')!.body.templateID).toBe('snap1:default');
  });
});
