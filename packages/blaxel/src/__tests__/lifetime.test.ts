/**
 * The lifetime a sandbox create sends to Blaxel (mock-only).
 *
 * Blaxel rejects a ttl under 5 minutes. A shorter timeout goes out as an
 * absolute `expires` date, so the sandbox ends when the caller asked instead
 * of at the 5m floor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxInstance, getSandbox, updateSandbox } from '@blaxel/core';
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

	it('keeps the 5m ttl floor for a timeout of zero or less', async () => {
		await blaxel({}).instances.create({ timeout: 0 } as never);

		expect(sent().ttl).toBe('300s');
		expect(sent().expires).toBeUndefined();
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

	it('declares no default lifetime and no limit', () => {
		expect(blaxel({}).instances.lifetime).toEqual({ unbounded: true, extendable: true });
	});

	it('sets the ttl, which counts from creation, to the age plus ms in whole seconds', async () => {
		const call = await extend({ ttl: '600s' }, 1_800_500);
		expect(call?.path).toEqual({ sandboxName: 'sbx-1' });
		expect(call?.body.spec.runtime).toMatchObject({ ttl: '5401s', image: 'blaxel/base-image:latest' });
	});

	it('moves an expires date to now plus ms', async () => {
		const call = await extend({ expires: new Date(now.getTime() + 60_000).toISOString() }, 240_000);
		expect(call?.body.spec.runtime.expires).toBe(new Date(now.getTime() + 240_000).toISOString());
		expect(call?.body.spec.runtime.ttl).toBeUndefined();
	});

	it('does nothing for a sandbox without a ttl or expires date', async () => {
		expect(await extend({}, 600_000)).toBeUndefined();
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
