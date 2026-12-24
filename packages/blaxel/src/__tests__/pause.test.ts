import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SandboxInstance } from '@blaxel/core';
import { blaxel } from '../index';

vi.mock('@blaxel/core', () => ({
	initialize: vi.fn(),
	getSandbox: vi.fn(),
	SandboxInstance: {
		get: vi.fn(),
		delete: vi.fn(),
		createIfNotExists: vi.fn(),
	},
	Snapshot: { get: vi.fn(), create: vi.fn(), list: vi.fn(), delete: vi.fn() },
}));

async function mockedCore() {
	return await import('@blaxel/core');
}

function makeSandbox(name: string | undefined): SandboxInstance {
	return {
		metadata: { name },
		spec: { runtime: { image: 'blaxel/base-image:latest' } },
		status: 'DEPLOYED',
		fs: { ls: vi.fn(async () => ({ files: [], subdirectories: [] })) },
		system: {
			url: `https://${name ?? 'unnamed'}.example`,
			client: { post: vi.fn(async () => ({ data: { message: 'Standby requested' }, response: { status: 202 } })) },
		},
	} as unknown as SandboxInstance;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('blaxel pause and resume', () => {
	it('declares pause with memory kept', () => {
		expect(blaxel({}).sandbox.pause).toEqual({ memory: true });
	});

	it('pause returns once the sandbox accepts the standby; resume wakes the sandbox', async () => {
		const core = await mockedCore();
		const box = makeSandbox('box-1');
		vi.mocked(core.SandboxInstance.createIfNotExists).mockResolvedValue(box);

		const instance = await blaxel({}).sandbox.create();
		expect(typeof instance.pause).toBe('function');
		await instance.pause!();
		expect(box.system.client.post).toHaveBeenCalledTimes(1);
		expect(box.system.client.post).toHaveBeenCalledWith({ baseUrl: 'https://box-1.example', url: '/standby' });
		// No control plane polling: the sandbox's answer is the pause.
		expect(core.getSandbox).not.toHaveBeenCalled();

		await instance.resume!();
		expect(box.fs.ls).toHaveBeenCalledWith('/');
		expect(instance.sandboxId).toBe('box-1');
	});

	it('pause fails when the standby call throws', async () => {
		const core = await mockedCore();
		const box = makeSandbox('box-6');
		vi.mocked(box.system.client.post).mockRejectedValue(new Error('socket hang up'));
		vi.mocked(core.SandboxInstance.createIfNotExists).mockResolvedValue(box);
		const instance = await blaxel({}).sandbox.create();
		await expect(instance.pause!()).rejects.toThrow(/Failed to pause Blaxel sandbox box-6: socket hang up/);
	});

	it('pause fails when the sandbox refuses the standby', async () => {
		const core = await mockedCore();
		const box = makeSandbox('box-7');
		vi.mocked(box.system.client.post).mockResolvedValue({ error: { error: 'not supported' }, response: { status: 501 } } as never);
		vi.mocked(core.SandboxInstance.createIfNotExists).mockResolvedValue(box);
		const instance = await blaxel({}).sandbox.create();
		await expect(instance.pause!()).rejects.toThrow(/Failed to pause Blaxel sandbox box-7: .*not supported/);
	});

	it('pause fails on a non-2xx status without an error body', async () => {
		const core = await mockedCore();
		const box = makeSandbox('box-8');
		vi.mocked(box.system.client.post).mockResolvedValue({ response: { status: 503 } } as never);
		vi.mocked(core.SandboxInstance.createIfNotExists).mockResolvedValue(box);
		const instance = await blaxel({}).sandbox.create();
		await expect(instance.pause!()).rejects.toThrow(/Failed to pause Blaxel sandbox box-8: HTTP 503/);
	});

	it('pause fails at once for a sandbox without a name', async () => {
		const core = await mockedCore();
		const box = makeSandbox(undefined);
		vi.mocked(core.SandboxInstance.createIfNotExists).mockResolvedValue(box);
		const instance = await blaxel({}).sandbox.create();
		await expect(instance.pause!()).rejects.toThrow(/has no name/);
		expect(box.system.client.post).not.toHaveBeenCalled();
	});
});
