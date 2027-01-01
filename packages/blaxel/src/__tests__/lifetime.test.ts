/**
 * The lifetime a sandbox create sends to Blaxel (mock-only).
 *
 * Blaxel rejects a ttl under 5 minutes. A shorter timeout goes out as an
 * absolute `expires` date, so the sandbox ends when the caller asked instead
 * of at the 5m floor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxInstance, Snapshot, getSandbox, updateSandbox } from '@blaxel/core';
import { blaxel } from '../index';

vi.mock('@blaxel/core', () => ({
	initialize: vi.fn(),
	settings: {},
	SandboxInstance: { get: vi.fn(), delete: vi.fn(), createIfNotExists: vi.fn() },
	Snapshot: { get: vi.fn(), create: vi.fn(), list: vi.fn(), delete: vi.fn() },
	getSandbox: vi.fn(),
	updateSandbox: vi.fn(),
}));

const created = { metadata: { name: 'sbx-1' }, spec: { runtime: { image: 'blaxel/base-image:latest' } } } as unknown as SandboxInstance;
const now = new Date('2026-11-24T18:00:00.000Z');

function sent(): Record<string, unknown> {
	return vi.mocked(SandboxInstance.createIfNotExists).mock.calls[0][0] as Record<string, unknown>;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(now);
	vi.mocked(SandboxInstance.createIfNotExists).mockResolvedValue(created);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('Blaxel sandbox lifetime (mock-only)', () => {
	it('sends a timeout under 5 minutes as an expires date, not a 5m ttl', async () => {
		await blaxel({}).instances.create({ timeout: 240_000 } as never);

		expect(sent().expires).toEqual(new Date(now.getTime() + 240_000));
		expect(sent().ttl).toBeUndefined();
	});

	it('sends a timeout of 5 minutes or more as a ttl', async () => {
		await blaxel({}).instances.create({ timeout: 600_000 } as never);

		expect(sent().ttl).toBe('600s');
		expect(sent().expires).toBeUndefined();
	});

	it('lets a ttl in provider options replace the timeout, floor included', async () => {
		await blaxel({}).instances.create({ timeout: 240_000, ttl: '2m' } as never);

		expect(sent().ttl).toBe('300s');
		expect(sent().expires).toBeUndefined();
	});

	it('refuses a timeout of zero before create', async () => {
		await expect(blaxel({}).instances.create({ timeout: 0 } as never)).rejects.toMatchObject({ name: 'InstanceLifetimeError' });
		expect(SandboxInstance.createIfNotExists).not.toHaveBeenCalled();
	});

	it('writes a create timeout onto a snapshot fork, which otherwise keeps the source lifetime', async () => {
		const fork = vi.fn(async () => ({ name: 'fork-1' }));
		vi.mocked(Snapshot.get).mockResolvedValue({ fork } as never);
		vi.mocked(SandboxInstance.get).mockResolvedValue({ metadata: { name: 'fork-1' }, spec: { runtime: {} } } as never);
		vi.mocked(getSandbox).mockResolvedValue({ data: { metadata: { name: 'fork-1' }, spec: { runtime: { image: 'img', ttl: '1h', expires: '2030-01-01T00:00:00.000Z' } } }, error: undefined } as never);
		vi.mocked(updateSandbox).mockResolvedValue({ data: {}, error: undefined } as never);

		await blaxel({}).instances.create({ snapshotId: 'snap', timeout: 7_200_000 } as never);
		let runtime = (vi.mocked(updateSandbox).mock.calls[0][0] as { body: { spec: { runtime: Record<string, unknown> } } }).body.spec.runtime;
		expect(runtime).toEqual({ image: 'img', ttl: '7200s' });

		await blaxel({}).instances.create({ snapshotId: 'snap', timeout: 60_000 } as never);
		runtime = (vi.mocked(updateSandbox).mock.calls[1][0] as { body: { spec: { runtime: Record<string, unknown> } } }).body.spec.runtime;
		expect(runtime).toEqual({ image: 'img', expires: new Date(now.getTime() + 60_000).toISOString() });

		await blaxel({}).instances.create({ snapshotId: 'snap' } as never);
		expect(updateSandbox).toHaveBeenCalledTimes(2);
	});

	it('sends no lifetime without a timeout', async () => {
		await blaxel({}).instances.create({} as never);

		expect(sent().ttl).toBeUndefined();
		expect(sent().expires).toBeUndefined();
	});
});

describe('Blaxel lifetime declaration and extendLifetime (mock-only)', () => {
	const createdAt = new Date(now.getTime() - 3_600_000).toISOString();

	function stored(runtime: Record<string, unknown>) {
		return { metadata: { name: 'sbx-1', createdAt }, spec: { runtime: { image: 'blaxel/base-image:latest', ...runtime } } };
	}

	async function extend(runtime: Record<string, unknown>, ms: number) {
		vi.mocked(getSandbox).mockResolvedValue({ data: stored(runtime), error: undefined } as never);
		vi.mocked(updateSandbox).mockResolvedValue({ data: stored(runtime), error: undefined } as never);
		const instance = await blaxel({}).instances.create({ timeout: 600_000 } as never);
		await instance.extendLifetime!(ms);
		const calls = vi.mocked(updateSandbox).mock.calls;
		return calls.length ? (calls[0][0] as { path: unknown; body: { spec: { runtime: Record<string, unknown> } } }) : undefined;
	}

	it('declares no default lifetime and the Tier 0 / Tier 1 TTL limits', () => {
		expect(blaxel({}).instances.lifetime).toEqual({
			maxMs: 604_800_000,
			maxMsByPlan: { 'tier-0': 604_800_000, 'tier-1': 2_592_000_000 },
			extendable: true,
		});
	});

	it('declares the stated tier as maxMs with lifetimePlan', () => {
		expect(blaxel({ lifetimePlan: 'tier-1' }).instances.lifetime).toEqual({ maxMs: 2_592_000_000, extendable: true });
		expect(blaxel({ lifetimePlan: 'tier-0' }).instances.lifetime).toEqual({ maxMs: 604_800_000, extendable: true });
		expect(() => blaxel({ lifetimePlan: 'tier-9' as never })).toThrow(/lifetimePlan/);
	});

	it('lets minLifetimeMs route on the stated tier', async () => {
		await expect(blaxel({}).instances.create({ minLifetimeMs: 10 * 86_400_000 } as never)).rejects.toMatchObject({ code: 'insufficient' });
		await blaxel({ lifetimePlan: 'tier-1' }).instances.create({ minLifetimeMs: 10 * 86_400_000 } as never);
		expect(sent().ttl).toBe('864000s');
	});

	it('grows the ttl, which counts from creation, by ms in whole seconds', async () => {
		// Created an hour ago with a 2h ttl (due in an hour), extended 30 min: a 2.5h ttl.
		const call = await extend({ ttl: '7200s' }, 1_800_500);
		expect(call?.path).toEqual({ sandboxName: 'sbx-1' });
		expect(call?.body.spec.runtime).toMatchObject({ ttl: '9001s', image: 'blaxel/base-image:latest' });
	});

	it('never shortens a ttl further out than ms', async () => {
		const call = await extend({ ttl: '7d' }, 60_000);
		expect(call?.body.spec.runtime.ttl).toBe(`${7 * 86_400 + 60}s`);
	});

	it('counts a ttl already passed from the age', async () => {
		const call = await extend({ ttl: '600s' }, 1_800_000);
		expect(call?.body.spec.runtime.ttl).toBe('5400s');
	});

	it('moves an expires date ms later', async () => {
		const call = await extend({ expires: new Date(now.getTime() + 60_000).toISOString() }, 240_000);
		expect(call?.body.spec.runtime.expires).toBe(new Date(now.getTime() + 300_000).toISOString());
		expect(call?.body.spec.runtime.ttl).toBeUndefined();
		const later = await (async () => { vi.mocked(updateSandbox).mockClear(); return extend({ expires: new Date(now.getTime() + 86_400_000).toISOString() }, 60_000); })();
		expect(later?.body.spec.runtime.expires).toBe(new Date(now.getTime() + 86_460_000).toISOString());
	});

	it('does nothing for a sandbox without a ttl or expires date, whose getExpiresAt is null', async () => {
		expect(await extend({}, 600_000)).toBeUndefined();
		const instance = await blaxel({}).instances.create({ timeout: 600_000 } as never);
		expect(await instance.getExpiresAt!()).toBeNull();
	});

	it('reports the earlier of expires and creation + ttl, and extend moves it by ms', async () => {
		vi.mocked(getSandbox).mockResolvedValue({ data: stored({ ttl: '7200s' }), error: undefined } as never);
		vi.mocked(updateSandbox).mockResolvedValue({ data: stored({}), error: undefined } as never);
		const instance = await blaxel({}).instances.create({ timeout: 600_000 } as never);
		const end = await instance.getExpiresAt!();
		expect(end).toEqual(new Date(now.getTime() + 3_600_000));
		await instance.extendLifetime!(600_000);
		const ttl = (vi.mocked(updateSandbox).mock.calls[0][0] as { body: { spec: { runtime: { ttl: string } } } }).body.spec.runtime.ttl;
		expect(Date.parse(createdAt) + parseInt(ttl, 10) * 1000).toBe(end!.getTime() + 600_000);

		const expires = new Date(now.getTime() + 120_000).toISOString();
		vi.mocked(getSandbox).mockResolvedValue({ data: stored({ ttl: '7200s', expires }), error: undefined } as never);
		expect(await instance.getExpiresAt!()).toEqual(new Date(expires));
	});

	it('refuses to guess a ttl deadline without a creation time', async () => {
		vi.mocked(getSandbox).mockResolvedValue({ data: { metadata: { name: 'sbx-1' }, spec: { runtime: { ttl: '1h' } } }, error: undefined } as never);
		const instance = await blaxel({}).instances.create({ timeout: 600_000 } as never);
		await expect(instance.getExpiresAt!()).rejects.toThrow(/created/);
	});

	it('reads compound ttls and refuses an unreadable one instead of assuming 5 minutes', async () => {
		vi.mocked(getSandbox).mockResolvedValue({ data: stored({ ttl: '1h30m' }), error: undefined } as never);
		vi.mocked(updateSandbox).mockResolvedValue({ data: stored({}), error: undefined } as never);
		const instance = await blaxel({}).instances.create({ timeout: 600_000 } as never);
		expect((await instance.getExpiresAt!())?.getTime()).toBe(Date.parse(createdAt) + 5_400_000);
		vi.mocked(getSandbox).mockResolvedValue({ data: stored({ ttl: 'soon' }), error: undefined } as never);
		await expect(instance.getExpiresAt!()).rejects.toThrow(/unreadable ttl/);
		// A long digit run followed by junk is refused at once (no backtracking blow-up).
		vi.mocked(getSandbox).mockResolvedValue({ data: stored({ ttl: '1'.repeat(5000) + 'x' }), error: undefined } as never);
		const started = Date.now();
		await expect(instance.getExpiresAt!()).rejects.toThrow(/unreadable ttl/);
		expect(Date.now() - started).toBeLessThan(100);
		vi.mocked(getSandbox).mockResolvedValue({ data: stored({ ttl: 'soon' }), error: undefined } as never);
		vi.mocked(updateSandbox).mockClear();
		await expect(instance.extendLifetime!(60_000)).rejects.toThrow(/unreadable ttl/);
		expect(updateSandbox).not.toHaveBeenCalled();
	});

	it('reports the ttl as the timeout, and 0 for a sandbox that never expires', async () => {
		vi.mocked(SandboxInstance.createIfNotExists).mockResolvedValue(stored({ ttl: '10m' }) as never);
		expect((await (await blaxel({}).instances.create({} as never)).getInfo()).timeout).toBe(600_000);
		vi.mocked(SandboxInstance.createIfNotExists).mockResolvedValue(stored({}) as never);
		expect((await (await blaxel({}).instances.create({} as never)).getInfo()).timeout).toBe(0);
		vi.mocked(SandboxInstance.createIfNotExists).mockResolvedValue(stored({ expires: new Date(now.getTime() + 60_000).toISOString() }) as never);
		expect((await (await blaxel({}).instances.create({} as never)).getInfo()).timeout).toBe(3_660_000);
	});
});
