import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveAuth } = vi.hoisted(() => ({ resolveAuth: vi.fn() }));
vi.mock('@benchsdk/cli', () => ({ resolveAuth }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
const detail = (id: string) => ({
  id, status: 'running', provider: 'lithosbox', region: null, label: null, size: 'small',
  createdAt: '2026-12-18T00:00:00Z', cost: {}, attach: null,
});
const summary = (id: string) => ({ id, status: 'running', provider: 'lithosbox', label: null });
function group(state: string, ids: string[], extra: Record<string, unknown> = {}) {
  return {
    group: {
      id: 'grp_1', state, count: 2, spares: 1, readyTimeoutMs: 30_000, replace: true,
      deadline: '2026-12-18T00:02:00Z', maxAttempts: 6, attempts: 3,
      counts: { starting: state === 'starting' ? 3 : 0, ready: ids.length, failed: 0, released: state === 'starting' ? 0 : 1 },
      failure: null, errors: [], sandboxes: ids.map(summary),
      createdAt: '2026-12-18T00:00:00Z', finishedAt: state === 'starting' ? null : '2026-12-18T00:00:04Z',
      ...extra,
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  resolveAuth.mockReset();
  resolveAuth.mockRejectedValue(new Error('No credentials found'));
  for (const key of ['BENCHMARKS_PLATFORM_API_KEY', 'COMPUTE_PLATFORM_URL', 'BENCHMARKS_PLATFORM_URL', 'COMPUTE_ORG']) vi.stubEnv(key, '');
  vi.stubEnv('COMPUTE_API_KEY', 'csdk_test');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('compute.instances.createMany', () => {
  it('creates the group, waits on the barrier, and hands back ready instances it can release', async () => {
    let reads = 0;
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/v1/sandboxes/groups' && init?.method === 'POST') return json(group('starting', []), 202);
      if (url.pathname === '/api/v1/sandboxes/groups/grp_1' && init?.method === 'DELETE') return json(group('released', []));
      if (url.pathname === '/api/v1/sandboxes/groups/grp_1') return json(++reads < 2 ? group('starting', []) : group('ready', ['sb_a', 'sb_b']));
      const id = url.pathname.split('/').pop()!;
      if (url.pathname.endsWith('/commands')) return json({ stdout: 'hi\n', stderr: '', exitCode: 0, durationMs: 1 });
      return json({ sandbox: detail(id) });
    });
    vi.stubGlobal('fetch', fetcher);
    const { compute } = await import('../compute');

    const g = await compute.instances.createMany({ count: 2, spares: 1, readyTimeoutMs: 30_000, deadlineMs: 120_000, size: 'small' });
    expect(g).toMatchObject({ id: 'grp_1', state: 'ready', attempts: 3, errors: [] });
    expect(g.instances.map((i) => i.instanceId)).toEqual(['sb_a', 'sb_b']);
    expect((await g.instances[0].runCommand('echo hi')).stdout).toBe('hi\n');

    const [, createInit] = fetcher.mock.calls[0];
    const body = JSON.parse(createInit?.body as string);
    expect(body).toMatchObject({ size: 'small', count: 2, spares: 1, readyTimeoutMs: 30_000, deadlineMs: 120_000 });
    expect(body.idempotencyKey).toMatch(/^sdk-create:/);
    const barrier = fetcher.mock.calls.map(([u]) => new URL(u)).filter((u) => u.pathname === '/api/v1/sandboxes/groups/grp_1');
    expect(barrier.every((u) => u.searchParams.get('wait') === 'ready')).toBe(true);

    await g.release();
    expect(fetcher.mock.calls.some(([u, init]) => new URL(u).pathname === '/api/v1/sandboxes/groups/grp_1' && init?.method === 'DELETE')).toBe(true);
  });

  it('releases the group when the wait fails, so no box is left without a handle', async () => {
    const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/api/v1/sandboxes/groups' && init?.method === 'POST') return json(group('starting', []), 202);
      if (init?.method === 'DELETE') return json(group('released', []));
      return json({ error: 'Forbidden', code: 'forbidden' }, 403);
    });
    vi.stubGlobal('fetch', fetcher);
    const { compute } = await import('../compute');
    const error = await compute.instances.createMany({ count: 2, size: 'small' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { groupId?: string }).groupId).toBe('grp_1');
    expect(fetcher.mock.calls.some(([u, init]) => new URL(u).pathname === '/api/v1/sandboxes/groups/grp_1' && init?.method === 'DELETE')).toBe(true);
  });

  it('throws InstanceGroupError with the reason when nothing was ready', async () => {
    const failed = group('failed', [], {
      failure: { status: 503, code: 'house_unavailable', message: 'The promigence managed account does not sell small on Sandboxes' },
    });
    vi.stubGlobal('fetch', vi.fn(async () => json(failed, 202)));
    const { compute, InstanceGroupError } = await import('../compute');
    const error = await compute.instances.createMany({ count: 2, size: 'small' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InstanceGroupError);
    expect((error as Error).message).toContain('does not sell small');
  });

  it('refuses a provider that cannot create groups', async () => {
    const { compute } = await import('../compute');
    const direct = {
      name: 'direct',
      instances: { create: vi.fn(), getById: vi.fn(), destroy: vi.fn() },
      sizes: undefined,
      regions: undefined,
    };
    compute.setConfig({ providers: [direct as never] });
    await expect(compute.instances.createMany({ count: 2 })).rejects.toThrow(/platform router/);
  });
});
