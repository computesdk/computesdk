/**
 * What Blaxel declares — sizes, regions, lifetime — without `@blaxel/core`.
 * `index.ts` passes these to `defineProvider`; `blaxelMetadata` is published as
 * `@computesdk/blaxel/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError, lifetimeForPlan } from '@computesdk/provider';
import type { InstanceSizeClass, InstanceSizeManager, InstanceSizeResolver, DeclaredCommandLimit, LifetimeCapabilities, RegionManager, RegionResolver, PauseCapabilities, SnapshotCapabilities, DockerCapabilities } from '@computesdk/provider';

/**
 * Blaxel-specific configuration options
 */
export interface BlaxelConfig {
	/** Blaxel workspace ID - if not provided, will fallback to BL_WORKSPACE environment variable */
	workspace?: string;
	/** Blaxel API key - if not provided, will fallback to BL_API_KEY environment variable */
	apiKey?: string;
	/** Default image for sandboxes */
	image?: string;
	/** Default region for sandbox deployment */
	region?: string;
	/** Default memory allocation in MB */
	memory?: number | 4096;
	/** Default ports for sandbox */
	ports?: number[] | [3000];
	/**
	 * The workspace's quota tier, for the declared lifetime limit (`maxMs`). Without it
	 * the lowest tier's limit is declared. Timeouts are sent as given either way.
	 */
	lifetimePlan?: BlaxelLifetimePlan;
}

/** Quota tiers with a published expiration limit (see blaxelLifetime). */
export type BlaxelLifetimePlan = 'tier-0' | 'tier-1';

/**
 * Standard sizes as Blaxel `memory` (MB). Blaxel takes no CPU field: the API
 * reference allocates cores = memory / 2048. vCPU picks the class, so xs takes
 * the first 1-core shape (2048 MB, extra RAM); 1024 MB would be only 0.5 core.
 */
export const BLAXEL_SIZE_MEMORY: Readonly<Partial<Record<InstanceSizeClass, number>>> = Object.freeze({
	xs: 2048,
	sm: 2048,
	md: 4096,
	lg: 8192,
});

const BLAXEL_UNMAPPED_SIZES: Readonly<Partial<Record<InstanceSizeClass, { status: 'unsupported' | 'unknown'; reason: string }>>> = Object.freeze({
	...Object.fromEntries((['xl', '2xl', '3xl'] as const).map(sizeClass => [sizeClass, {
		status: 'unknown' as const,
		reason: 'Blaxel documents conflicting CPU for 16 GB and up (API reference: memory / 2048 cores; Sandboxes overview: 16 GB = 6 cores), so this size is not verified.',
	}])),
});

// https://docs.blaxel.ai/Infrastructure/Regions
export const blaxelRegions: RegionResolver<BlaxelConfig> = {
	support: (_config, options) => options?.sandboxId !== undefined || options?.snapshotId !== undefined
		? { placement: 'unknown', regions: {}, reason: 'An existing Blaxel sandbox or snapshot fork keeps its own region; drop sandboxId/snapshotId to place by regionClass.' }
		: { placement: 'selectable', regions: { 'us-east': ['us-was-1'], 'us-west': ['us-pdx-1'], 'eu-west': ['eu-lon-1'], 'eu-central': ['eu-fra-1'] } },
	nativeOptions: region => ({ region }),
};

export const blaxelSizes: InstanceSizeResolver<BlaxelConfig> = (_config, profile, options) => {
	if ((options as { memory?: unknown } | undefined)?.memory !== undefined) {
		throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Blaxel memory');
	}
	if (options?.snapshotId !== undefined || options?.sandboxId !== undefined) {
		return { status: 'unsupported', reason: 'A Blaxel snapshot fork or existing sandbox keeps its own memory; drop snapshotId/sandboxId to create a sized sandbox.' };
	}
	const memory = BLAXEL_SIZE_MEMORY[profile.sizeClass];
	if (memory === undefined) {
		return BLAXEL_UNMAPPED_SIZES[profile.sizeClass] ?? { status: 'unknown', reason: 'No verified Blaxel memory for this standard size.' };
	}
	return { status: 'supported', nativeOptions: { memory }, resolved: { vcpus: memory / 2048, memoryMiB: memory } };
};

/**
 * Plan-dependent: "Some quota tiers enforce expiration dates (Tier 0 and 1, with
 * respectively up to 7 and 30 days). In higher tiers, unlimited persistence is
 * permitted" (https://docs.blaxel.ai/Sandboxes/Expiration). Tiers above 1 have no
 * maximum, which `maxMsByPlan` cannot express, so they are left out. The adapter
 * sends a ttl/expires (`SandboxRuntime.ttl`/`expires`) only for a create `timeout`.
 */
export const blaxelLifetime: { readonly maxMs: number; readonly maxMsByPlan: Readonly<Record<BlaxelLifetimePlan, number>> } = {
	maxMs: 604_800_000,
	maxMsByPlan: { 'tier-0': 604_800_000, 'tier-1': 2_592_000_000 },
};

/** The lifetime for a config: with `lifetimePlan`, that tier's limit is `maxMs`. */
export function blaxelLifetimeFor(config: BlaxelConfig = {}): { readonly maxMs: number; readonly maxMsByPlan?: Readonly<Record<string, number>> } {
	return lifetimeForPlan('Blaxel', blaxelLifetime, config.lifetimePlan);
}

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const blaxelPauseCapabilities: PauseCapabilities = { memory: true };

// An untimed command whose exec returns while still running is polled for DEFAULT_PROCESS_WAIT_MS
// (5 min, index.ts) and then killed; a timed one is polled until its `timeout`. Blaxel documents
// no per-command maximum.
export const blaxelCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 300_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Live-observed: a fork restores the whole overlay rootfs (/tmp, home
 * and /opt included) and the source's running processes; the source
 * keeps running.
 */
export const blaxelSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * A running Docker daemon (`provider.sandbox.docker`): `blaxel/docker-in-sandbox` is a
 * Blaxel image that boots a real dockerd; the default image has none.
 */
export const blaxelDocker: DockerCapabilities = { createOptions: { image: 'blaxel/docker-in-sandbox' } };

/**
 * The provider's declarations for a config, matching `blaxel(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without `@blaxel/core`.
 */
export function blaxelMetadata(config: BlaxelConfig = {}): {
	readonly name: string;
	readonly sizes: InstanceSizeManager;
	readonly regions: RegionManager;
	readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities; readonly docker?: DockerCapabilities };
	readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
	return {
		name: 'blaxel',
		sizes: createInstanceSizeManager(config, blaxelSizes),
		regions: createRegionManager(config, blaxelRegions),
		sandbox: { lifetime: { ...blaxelLifetimeFor(config), extendable: true }, commandLimit: blaxelCommandLimit, pause: blaxelPauseCapabilities, docker: blaxelDocker },
		snapshot: { capabilities: blaxelSnapshotCapabilities },
	};
}
