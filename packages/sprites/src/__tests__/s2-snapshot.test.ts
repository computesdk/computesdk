import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sprites } from '../index';

// An S2 snapshot is a checkpoint of the source forked into a holder sprite,
// which gets its own checkpoint for restores to fork from. The adapter names
// each checkpoint itself, so it never has to list checkpoints to learn an id.
const CHECKPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/; // sprites-api's accepted format, up to 128 bytes

describe('S2 snapshots name their own checkpoints', () => {
  const fetchMock = vi.fn();
  let calls: Array<{ method: string; path: string; body: any }>;

  beforeEach(() => {
    calls = [];
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = new URL(String(url)).pathname.replace(/^\/v1/, '');
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === 'GET' && /^\/sprites\/[^/]+$/.test(path)) {
        const name = path.split('/')[2];
        return new Response(JSON.stringify({ id: name, name, status: 'running', backend: 'sprites_2' }), { status: 200 });
      }
      if (method === 'GET') return new Response('[]', { status: 200 });
      return new Response('{"type":"complete","data":"done"}\n', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  const posts = (suffix: string) => calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix));

  it('creates and restores a snapshot without listing checkpoints', async () => {
    const compute = sprites({ apiKey: 'test' });
    const snapshot = await compute.snapshot!.create('src', { name: 'snap' });
    await compute.snapshot!.waitUntilReady!(snapshot.id);

    const [sourceCheckpoint, holderCheckpoint] = posts('/checkpoint');
    expect(sourceCheckpoint.path).toBe('/sprites/src/checkpoint');
    expect(holderCheckpoint.path).toBe(`/sprites/${snapshot.id}/checkpoint`);
    for (const { body } of [sourceCheckpoint, holderCheckpoint]) {
      expect(body.id).toMatch(CHECKPOINT_ID);
      expect(Buffer.byteLength(body.id)).toBeLessThanOrEqual(128);
    }
    expect(holderCheckpoint.body.id).not.toBe(sourceCheckpoint.body.id);
    expect(snapshot.metadata?.sourceCheckpointId).toBe(sourceCheckpoint.body.id);
    expect(posts('/sprites/src/fork')[0].body).toEqual({ id: sourceCheckpoint.body.id, new_sprite_name: snapshot.id });

    await compute.sandbox.create({ snapshotId: snapshot.id, name: 'restored' });
    expect(posts(`/sprites/${snapshot.id}/fork`)[0].body).toEqual({ id: holderCheckpoint.body.id, new_sprite_name: 'restored' });
    expect(calls.filter((c) => c.path.endsWith('/checkpoints'))).toEqual([]);
  });
});
