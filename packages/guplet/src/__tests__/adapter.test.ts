import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { guplet } from '../index';

// Exercise the published SDK's wire mapping without connecting to an account.
const request = vi.fn<Parameters<typeof fetch>, Promise<Response>>();
const vm = {
  id: 'g1', kind: 'microvm', phase: 'Running', createdAt: '2026-01-01T00:00:00Z',
  expiresAt: '2026-01-01T00:05:00Z', destroyAt: '2026-01-01T01:00:00Z',
  endpointBase: 'https://<port>-g1.example.test', token: 'test-token',
};
const provider = guplet({ apiKey: 'guplet_test_key' });

function reply(body: unknown, status = 200) {
  request.mockResolvedValueOnce(Response.json(body, { status }));
}

function payload(index: number) {
  return JSON.parse(new TextDecoder().decode(request.mock.calls[index][1]?.body as Uint8Array));
}

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('creates a ready toolbox VM with the default lifetime and private ports', async () => {
  reply(vm);
  const instance = await provider.instances.create();
  expect(request.mock.calls[0][0]).toContain('/v1/gups?wait=true');
  expect(payload(0)).toEqual({ kind: 'microvm', os: 'toolbox', size: 's', lifetimeSeconds: 86400 });
  expect(await instance.getUrl({ port: 8080 })).toBe('https://8080-g1.example.test');
  await expect(instance.getUrl({ port: 8080, public: true })).rejects.toThrow(/authentication/);
});

it('keeps credentials and network policy outside the create payload options', async () => {
  reply(vm);
  await guplet({ apiKey: 'guplet_test_key', egressAllow: ['example.test'] }).instances.create({
    sizeClass: 'md', templateId: 'custom', envs: { X: 'y' }, metadata: { n: 1 }, timeout: 60001,
    apiKey: 'ignored', egressUnrestricted: true,
  });
  expect(payload(0)).toEqual({
    kind: 'microvm', os: 'custom', size: 'm', lifetimeSeconds: 61,
    env: { X: 'y' }, metadata: { n: '1' }, egress: { allow: ['example.test'] },
  });
  expect(new Headers(request.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer guplet_test_key');
});

it('restores a memory snapshot without overriding its resources', async () => {
  reply(vm);
  await provider.instances.create({ snapshotId: 'saved', templateId: 'toolbox', timeout: 120001 });
  expect(payload(0)).toEqual({ kind: 'microvm', os: 'toolbox', restoreFrom: 'saved', lifetimeSeconds: 121 });
});

it('extends the refreshed deadline by sending remaining seconds plus the extension', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
  reply(vm);
  reply({ ...vm, destroyAt: '2026-01-01T02:00:00Z' });
  reply(vm);
  const instance = await provider.instances.create();
  await instance.extendLifetime!(1001);
  expect(payload(2)).toEqual({ lifetimeSeconds: 3602 });
  expect(guplet({ lifetimePlan: 'growth' }).instances.lifetime?.maxMs).toBe(60 * 86400000);
});

it('waits for pause and resume', async () => {
  reply(vm);
  reply({ ...vm, phase: 'Paused' });
  reply(vm);
  const instance = await provider.instances.create();
  await instance.pause!();
  await instance.resume!();
  expect(request.mock.calls[1][0]).toContain('/g1/pause?wait=true');
  expect(request.mock.calls[2][0]).toContain('/g1/resume?wait=true');
});

it('preserves output on command timeout and sends millisecond precision', async () => {
  reply(vm);
  request.mockResolvedValueOnce(new Response('{"t":"stdout","d":"hello"}\n{"t":"error","message":"timed out"}\n'));
  const instance = await provider.instances.create();
  const result = await instance.runCommand('echo hello', { timeout: 1500 });
  expect(payload(1).timeoutMs).toBe(1500);
  expect(result).toMatchObject({ stdout: 'hello', exitCode: 124 });
});

it('cleans up failed startups', async () => {
  reply({ ...vm, phase: 'Failed', message: 'boot error' });
  reply({});
  await expect(provider.instances.create()).rejects.toThrow(/boot error/);
  expect(request.mock.calls[1][1]?.method).toBe('DELETE');
});

it('distinguishes a missing gup from denied access', async () => {
  reply({}, 404);
  reply({}, 403);
  expect(await provider.instances.getById(vm.id)).toBeNull();
  await expect(provider.instances.getById(vm.id)).rejects.toThrow();
});
