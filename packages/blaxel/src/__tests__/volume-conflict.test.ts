/**
 * Blaxel create with a volume that is already mounted elsewhere (mock-only).
 *
 * Blaxel answers VOLUME_ALREADY_ATTACHED at once. The factory retries that
 * error every 3 s for its volume settle window (180 s), which only helps while
 * the holder is being deleted: a holder that keeps running keeps the volume.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxInstance } from '@blaxel/core';
import { blaxel } from '../index';

vi.mock('@blaxel/core', () => ({
	initialize: vi.fn(),
	settings: {},
	SandboxInstance: { get: vi.fn(), delete: vi.fn(), createIfNotExists: vi.fn() },
	Snapshot: { get: vi.fn(), create: vi.fn(), list: vi.fn(), delete: vi.fn() },
}));

// The shapes a VOLUME_ALREADY_ATTACHED create error comes in.
/** Raw API body, code serialized before the message (older @blaxel/core). */
const attached = { code: 'VOLUME_ALREADY_ATTACHED', message: 'Volume already attached to sandbox:holder-1', status_code: 400 };
/** @blaxel/core SandboxCreateError: an Error, code on `.code` and after the message. */
const coreError = () => Object.assign(
	new Error('Volume already attached to sandbox:holder-1 (HTTP 400 VOLUME_ALREADY_ATTACHED)'),
	{ code: 'VOLUME_ALREADY_ATTACHED', status: 400, status_code: 400 },
);
/** An Error that carries the code on `.code` only. */
const codeOnlyError = () => Object.assign(new Error('Volume already attached to sandbox:holder-1'), { code: 'VOLUME_ALREADY_ATTACHED' });

const created = { metadata: { name: 'sbx-2' }, spec: { runtime: { image: 'blaxel/base-image:latest' } } } as unknown as SandboxInstance;
const volumes = [{ volume: 'vol-1', mountPath: '/data' }];
const status = (value: string) => ({ status: value }) as unknown as SandboxInstance;

beforeEach(() => {
	vi.clearAllMocks();
});

describe('Blaxel create with an already-attached volume (mock-only)', () => {
	it.each([
		['code after the message (@blaxel/core Error)', coreError],
		['code on error.code only', codeOnlyError],
		['code before the message (raw API body)', () => attached],
	])('fails at once when a running sandbox holds the volume: %s', async (_shape, makeError) => {
		vi.mocked(SandboxInstance.createIfNotExists).mockRejectedValue(makeError());
		vi.mocked(SandboxInstance.get).mockResolvedValue(status('DEPLOYED'));

		const started = Date.now();
		const err = await blaxel({}).instances.create({ volumes } as never).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/Volume already attached[\s\S]*holder-1 still holds the volume/);
		expect(err).toMatchObject({ volumeHeld: true });
		expect(SandboxInstance.createIfNotExists).toHaveBeenCalledTimes(1);
		expect(SandboxInstance.get).toHaveBeenCalledTimes(1);
		expect(SandboxInstance.get).toHaveBeenCalledWith('holder-1');
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it('extracts the holder name with dots, dashes and underscores', async () => {
		vi.mocked(SandboxInstance.createIfNotExists).mockRejectedValue(Object.assign(
			new Error('Volume already attached to sandbox:bench_vol.holder-07 (HTTP 400 VOLUME_ALREADY_ATTACHED)'),
			{ code: 'VOLUME_ALREADY_ATTACHED' },
		));
		vi.mocked(SandboxInstance.get).mockResolvedValue(status('DEPLOYED'));

		const err = await blaxel({}).instances.create({ volumes } as never).catch((e: unknown) => e);

		expect(SandboxInstance.get).toHaveBeenCalledWith('bench_vol.holder-07');
		expect((err as Error).message).toContain('bench_vol.holder-07 still holds the volume');
	});

	it('retries once as soon as a DELETING holder is gone, without the 3 s factory wait', async () => {
		vi.mocked(SandboxInstance.createIfNotExists).mockRejectedValueOnce(coreError()).mockResolvedValueOnce(created);
		vi.mocked(SandboxInstance.get)
			.mockResolvedValueOnce(status('DELETING'))
			.mockResolvedValueOnce(status('DELETING'))
			.mockResolvedValueOnce(status('TERMINATED'));

		const started = Date.now();
		const result = await blaxel({}).instances.create({ volumes } as never);

		expect(result.instanceId).toBe('sbx-2');
		expect(SandboxInstance.createIfNotExists).toHaveBeenCalledTimes(2);
		expect(SandboxInstance.get).toHaveBeenCalledTimes(3);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it('retries once at once when the holder cannot be read (gone)', async () => {
		vi.mocked(SandboxInstance.createIfNotExists).mockRejectedValueOnce(coreError()).mockResolvedValueOnce(created);
		vi.mocked(SandboxInstance.get).mockRejectedValue(new Error('Sandbox holder-1 not found'));

		const started = Date.now();
		const result = await blaxel({}).instances.create({ volumes } as never);

		expect(result.instanceId).toBe('sbx-2');
		expect(SandboxInstance.createIfNotExists).toHaveBeenCalledTimes(2);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it('leaves the retry to the factory when the fast retry is still refused', async () => {
		vi.mocked(SandboxInstance.createIfNotExists)
			.mockRejectedValueOnce(coreError())
			.mockRejectedValueOnce(coreError())
			.mockResolvedValueOnce(created);
		vi.mocked(SandboxInstance.get).mockResolvedValue(status('TERMINATED'));

		const result = await blaxel({}).instances.create({ volumes } as never);

		// Fast retry inside the provider, then one factory retry 3 s later.
		expect(result.instanceId).toBe('sbx-2');
		expect(SandboxInstance.createIfNotExists).toHaveBeenCalledTimes(3);
	}, 15_000);

	it('leaves other create errors untouched', async () => {
		vi.mocked(SandboxInstance.createIfNotExists).mockRejectedValue(
			Object.assign(new Error('image not found (HTTP 400 IMAGE_NOT_FOUND)'), { code: 'IMAGE_NOT_FOUND' }),
		);

		const err = await blaxel({}).instances.create({ volumes } as never).catch((e: unknown) => e);

		expect((err as Error).message).toBe('Failed to create Blaxel sandbox: image not found (HTTP 400 IMAGE_NOT_FOUND)');
		expect(err).not.toHaveProperty('volumeHeld');
		expect(SandboxInstance.get).not.toHaveBeenCalled();
		expect(SandboxInstance.createIfNotExists).toHaveBeenCalledTimes(1);
	});

	it('leaves an attached error without a holder name to the factory retry', async () => {
		vi.mocked(SandboxInstance.createIfNotExists).mockRejectedValue(
			Object.assign(new Error('Volume is attached (HTTP 400 VOLUME_ALREADY_ATTACHED)'), { code: 'VOLUME_ALREADY_ATTACHED' }),
		);

		const err = await blaxel({}).instances.create({ volumes: [] } as never).catch((e: unknown) => e);

		expect((err as Error).message).toBe('Failed to create Blaxel sandbox: Volume is attached (HTTP 400 VOLUME_ALREADY_ATTACHED)');
		expect(err).not.toHaveProperty('volumeHeld');
		expect(SandboxInstance.get).not.toHaveBeenCalled();
	});
});
