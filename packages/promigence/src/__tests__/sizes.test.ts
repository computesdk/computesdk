/**
 * `sizeClass` on Promigence, with the Promigence SDK faked at its client (no network, no keys).
 *
 * Ways the mapping could fail, each covered below:
 * - Wrong shape: a class sent to a tier that does not belong to it (e.g. lg to `small`, or xl to
 *   the larger `large` instead of `large-16`), or `resolved` not naming the tier's listed shape
 *   (medium is 4 vCPU / 16 GiB).
 * - Silent default boot: any size but md without an image starting the built-in base (small, 2 vCPU / 4 GiB)
 *   instead of its size snapshot, or a size requested on a snapshot/template that keeps its own build tier.
 * - Unbuilt size snapshot: a create from a size snapshot the account lacks failing without saying how to build it.
 * - Dropped field: the resolver's `tier` not reaching `snapshots.create` on the image path, or a
 *   config `tier` winning over the size the caller asked for.
 * - Conflict accepted: `sizeClass` alongside the native `tier` (or a core CPU/RAM field) creating
 *   a sandbox instead of throwing InstanceSizeError('conflict').
 * - Unlisted size accepted: sm (no 1 vCPU / 2 GiB tier) booting some tier instead of being refused.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InstanceSizeError } from '@computesdk/provider';
import { promigence, PROMIGENCE_SIZE_TIERS } from '../index';
import type { PromigenceConfig } from '../index';
import { FakeClient } from './fake-client';

let savedEnv: NodeJS.ProcessEnv;
let configHome: string;

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^PROMIGENCE_|^XDG_CONFIG_HOME$/.test(k)) delete process.env[k];
  configHome = mkdtempSync(join(tmpdir(), 'promigence-sizes-'));
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.PROMIGENCE_CREDENTIAL_STORE = 'file';
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  rmSync(configHome, { recursive: true, force: true });
});

function setup(config: Omit<PromigenceConfig, 'client'> = {}) {
  const client = new FakeClient();
  const provider = promigence({ client: client.asClient(), ...config });
  return { client, provider };
}

const image = `registry.example.com/team/app@sha256:${'a'.repeat(64)}`;
const sent = (client: FakeClient, name: string) => client.last(name)[0] as Record<string, unknown>;

describe('Promigence standard sizes (mock-only)', () => {
  it('maps every size but sm to the smallest published tier that is that size', () => {
    const { provider } = setup();
    const list = provider.sizes.list({ image });
    expect(list.map((r) => [r.requested.sizeClass, r.status])).toEqual([
      ['xs', 'supported'], ['sm', 'unsupported'], ['md', 'supported'], ['lg', 'supported'],
      ['xl', 'supported'], ['2xl', 'supported'], ['3xl', 'supported'],
    ]);
    expect(provider.sizes.resolve('xs', { image })).toMatchObject({
      status: 'supported', nativeOptions: { tier: 'xsmall' }, resolved: { vcpus: 1, memoryMiB: 1024 },
    });
    expect(provider.sizes.resolve('md', { image })).toMatchObject({
      status: 'supported', nativeOptions: { tier: 'small' }, resolved: { vcpus: 2, memoryMiB: 4096 },
    });
    expect(provider.sizes.resolve('lg', { image })).toMatchObject({
      status: 'supported', nativeOptions: { tier: 'medium' }, resolved: { vcpus: 4, memoryMiB: 16384 },
    });
    expect(provider.sizes.resolve('xl', { image })).toMatchObject({
      status: 'supported', nativeOptions: { tier: 'large-16' }, resolved: { vcpus: 8, memoryMiB: 16384 },
    });
    expect(provider.sizes.resolve('2xl', { image })).toMatchObject({
      status: 'supported', nativeOptions: { tier: 'xlarge' }, resolved: { vcpus: 16, memoryMiB: 32768 },
    });
    expect(provider.sizes.resolve('3xl', { image })).toMatchObject({
      status: 'supported', nativeOptions: { tier: '2xlarge' }, resolved: { vcpus: 32, memoryMiB: 65536 },
    });
    for (const r of list) {
      if (r.status === 'supported') {
        expect(r.resolved.vcpus).toBeGreaterThanOrEqual(r.requested.vcpus);
        expect(r.resolved.memoryMiB).toBeGreaterThanOrEqual(r.requested.memoryMiB);
        expect(r.resolved.diskMiB).toBe(PROMIGENCE_SIZE_TIERS[r.requested.sizeClass]?.shape.diskMiB);
        expect(r).not.toHaveProperty('belowStandard');
      } else {
        expect(r.reason).toMatch(/has no sm tier/);
      }
    }
    expect(Object.keys(PROMIGENCE_SIZE_TIERS)).toEqual(['xs', 'md', 'lg', 'xl', '2xl', '3xl']);
    expect(Object.values(PROMIGENCE_SIZE_TIERS).map((t) => t.shape.diskMiB! / 1024)).toEqual([10, 10, 20, 40, 80, 160]);
  });

  it.each([
    ['xs', 'xsmall', 1, 1024],
    ['md', 'small', 2, 4096],
    ['lg', 'medium', 4, 16384],
    ['xl', 'large-16', 8, 16384],
    ['2xl', 'xlarge', 16, 32768],
    ['3xl', '2xlarge', 32, 65536],
  ] as const)('create({ image, sizeClass: %s }) builds the image at tier %s', async (sizeClass, tier, vcpus, memoryMiB) => {
    const { client, provider } = setup({ tier: 'xsmall' });
    const sandbox = await provider.instances.create({ image, sizeClass });
    expect(sent(client, 'snapshots.create')).toMatchObject({ image, tier });
    expect(sent(client, 'runs.start').snapshot).toBe('snap_img1');
    expect(sandbox.sizing).toMatchObject({ requested: { sizeClass }, resolved: { vcpus, memoryMiB }, provenance: 'adapter-declared' });
  });

  it('md without an image starts the built-in base, which is small', async () => {
    const { client, provider } = setup();
    const sandbox = await provider.instances.create({ sizeClass: 'md' });
    expect(sent(client, 'runs.start').snapshot).toBe('promigence/base');
    expect(client.names()).not.toContain('snapshots.create');
    expect(sandbox.sizing).toMatchObject({ resolved: { vcpus: 2, memoryMiB: 4096 } });
  });

  it.each([
    ['xs', 'csdk-node22-1cpu-1gb'],
    ['lg', 'csdk-node22-4cpu-16gb'],
    ['xl', 'csdk-node22-8cpu-16gb'],
    ['2xl', 'csdk-node22-16cpu-32gb'],
    ['3xl', 'csdk-node22-32cpu-64gb'],
  ] as const)('%s without an image boots its size snapshot %s, not the small base', async (sizeClass, alias) => {
    const { client, provider } = setup();
    await provider.instances.create({ sizeClass });
    expect(sent(client, 'runs.start').snapshot).toBe(alias);
    expect(client.names()).not.toContain('snapshots.create');
  });

  it('sizeSnapshots overrides a size snapshot, and an empty name makes that size requires-build', async () => {
    const { client, provider } = setup({ sizeSnapshots: { lg: 'team-lg', xl: '' } });
    await provider.instances.create({ sizeClass: 'lg' });
    expect(sent(client, 'runs.start').snapshot).toBe('team-lg');
    await expect(provider.instances.create({ sizeClass: 'xl' })).rejects.toMatchObject({ name: 'InstanceSizeError', code: 'requires-build' });
  });

  it.each(['md', 'lg'] as const)('%s without an image and a configured tier is refused before anything boots', async (sizeClass) => {
    const { client, provider } = setup({ tier: 'medium' });
    expect(provider.sizes.resolve(sizeClass)).toMatchObject({ status: 'unsupported' });
    await expect(provider.instances.create({ sizeClass })).rejects.toMatchObject({ code: 'unsupported' });
    expect(client.names()).not.toContain('runs.start');
  });

  it('a size snapshot never built in the account says how to build it', async () => {
    const { NotFoundError } = await import('@promigence/sdk');
    const client = new FakeClient({ fail: { create: new NotFoundError('snapshot csdk-node22-4cpu-16gb not found', 'Check the id.') } });
    const provider = promigence({ client: client.asClient() });
    await expect(provider.instances.create({ sizeClass: 'lg' })).rejects.toThrow(/sizeClass lg is not built.*provider-setup\.mjs promigence/);
  });

  it.each([
    [{ templateId: 'myapp' }, {}],
    [{ snapshotId: 'snap_abc' }, {}],
    [{}, { snapshot: 'myapp@0123abc' }],
  ])('a snapshot (%o, config %o) keeps its own tier: sizeClass is unsupported', async (options, config) => {
    const { client, provider } = setup(config);
    await expect(provider.instances.create({ ...options, sizeClass: 'md' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(client.names()).not.toContain('runs.start');
  });

  it('sm is refused on every path', async () => {
    const { client, provider } = setup();
    await expect(provider.instances.create({ image, sizeClass: 'sm' })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(provider.instances.create({ sizeClass: 'sm' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(client.names()).not.toContain('snapshots.create');
    expect(client.names()).not.toContain('runs.start');
  });

  it('rejects a native tier or CPU/RAM field alongside sizeClass', async () => {
    const { client, provider } = setup();
    await expect(provider.instances.create({ image, sizeClass: 'lg', tier: 'medium' })).rejects.toBeInstanceOf(InstanceSizeError);
    await expect(provider.instances.create({ image, sizeClass: 'lg', tier: 'medium' })).rejects.toMatchObject({ code: 'conflict' });
    expect(() => provider.sizes.resolve('lg', { image, tier: 'large' })).toThrow(InstanceSizeError);
    await expect(provider.instances.create({ image, sizeClass: 'lg', cpu: 4 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(provider.instances.create({ image, sizeClass: 'lg', memory: 8192 })).rejects.toMatchObject({ code: 'conflict' });
    expect(client.names()).not.toContain('snapshots.create');
    expect(client.names()).not.toContain('runs.start');
  });

  it('without sizeClass the native tier path is unchanged', async () => {
    const { client, provider } = setup();
    const sandbox = await provider.instances.create({ image, tier: 'large' });
    expect(sent(client, 'snapshots.create')).toMatchObject({ tier: 'large' });
    expect(sandbox.sizing).toBeUndefined();
  });
});
