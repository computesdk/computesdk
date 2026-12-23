/**
 * Blaxel Provider - Factory-based Implementation
 * 
 * Full-featured provider with filesystem support using the factory pattern.
 */

import { createHash, randomUUID } from 'node:crypto';

import { SANDBOX_API_IMAGE, SANDBOX_API_PATH, SandboxInstance, Snapshot, VolumeInstance, deleteImage, deleteImageTag, getImage, getSandbox, initialize, listImages, listImageTags, settings, updateSandbox } from '@blaxel/core';
import type { ImageSummary as BlaxelImage, ImageTag as BlaxelImageTag } from '@blaxel/core';
import { defineProvider, createConfigGate, createConfigStamp, lifetimeSeconds, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle } from '@computesdk/provider';
import { blaxelLifetimeFor, blaxelCommandLimit, blaxelRegions, blaxelSizes, blaxelPauseCapabilities } from './metadata';
import type { BlaxelConfig } from './metadata';

export { BLAXEL_SIZE_MEMORY, blaxelMetadata } from './metadata';
export type { BlaxelConfig } from './metadata';

import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, ProcessRuntimeOptions, RunCommandOptions, CreateSnapshotOptions, ListSnapshotsOptions, CreateTemplateOptions, ListTemplatesOptions } from '@computesdk/provider';

/**
 * Blaxel rejects sandboxes with a ttl under 5 minutes
 * (`ttl 120s is too short: the minimum is 5m`). A ttl below the floor (a
 * preview's, or one passed through provider options) is raised to it; a
 * sandbox `timeout` below it is sent as an absolute `expires` date instead
 * (see toBlaxelLifetime).
 */
export const BLAXEL_MIN_TTL_SECONDS = 300;

function toBlaxelTtl(timeoutMs: number | undefined, what: string): string | undefined {
	if (timeoutMs === undefined) return undefined;
	const seconds = Math.ceil(timeoutMs / 1000);
	if (seconds >= BLAXEL_MIN_TTL_SECONDS) return `${seconds}s`;
	console.warn(
		`blaxel: ${what} ttl ${seconds}s is below the 5m provider minimum — raised to ${BLAXEL_MIN_TTL_SECONDS}s`
	);
	return `${BLAXEL_MIN_TTL_SECONDS}s`;
}

/**
 * Replace a sandbox's runtime ttl/expires with `lifetime` (one of the two set),
 * through the same read-and-write-back `SandboxInstance.updateTtl` does.
 */
async function setBlaxelLifetime(name: string, lifetime: { ttl?: string; expires?: Date }): Promise<void> {
	const { data, error } = await getSandbox({ path: { sandboxName: name } });
	if (error !== undefined || !data) throw new Error(`Failed to read Blaxel sandbox ${name}: ${describeError(error)}`);
	const { ttl: _ttl, expires: _expires, ...runtime } = data.spec?.runtime ?? {};
	const next = {
		...runtime,
		...(lifetime.ttl !== undefined && { ttl: lifetime.ttl }),
		...(lifetime.expires !== undefined && { expires: lifetime.expires.toISOString() }),
	};
	const { error: updateError } = await updateSandbox({
		path: { sandboxName: name },
		body: { ...data, spec: { ...data.spec, runtime: next } },
	});
	if (updateError !== undefined) throw new Error(`Failed to set the lifetime of Blaxel sandbox ${name}: ${describeError(updateError)}`);
}

/**
 * The lifetime of a new sandbox. A timeout of 5 minutes or more is a ttl. A
 * shorter one is sent as an absolute `expires` date, which Blaxel accepts at
 * any distance, so the sandbox ends when the caller asked rather than at the
 * 5m ttl floor. A timeout of zero or less keeps the 5m ttl floor, since an
 * expires date at or before now would end the sandbox at once.
 */
function toBlaxelLifetime(timeoutMs: number | undefined): { ttl?: string; expires?: Date } {
	if (timeoutMs === undefined) return {};
	if (timeoutMs <= 0 || Math.ceil(timeoutMs / 1000) >= BLAXEL_MIN_TTL_SECONDS) return { ttl: toBlaxelTtl(timeoutMs, 'sandbox') };
	return { expires: new Date(Date.now() + timeoutMs) };
}

/** Text of a create error: the message of an Error, else the JSON of an API error body. */
function blaxelErrorDetail(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === 'object' && error !== null) return JSON.stringify(error);
	return String(error);
}

/**
 * The sandbox a create's volume is mounted on, when Blaxel refused the create
 * with VOLUME_ALREADY_ATTACHED. @blaxel/core puts the code on `error.code` and
 * after the message (`Volume already attached to sandbox:<name> (HTTP 400
 * VOLUME_ALREADY_ATTACHED)`); older error bodies serialize the code first. Any
 * order counts.
 */
const VOLUME_ATTACHED_CODE = 'VOLUME_ALREADY_ATTACHED';
const VOLUME_HOLDER_RE = /attached to sandbox:([A-Za-z0-9._-]+)/;

function volumeHolderOf(error: unknown): string | undefined {
	const detail = blaxelErrorDetail(error);
	const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
	if (code !== VOLUME_ATTACHED_CODE && !detail.includes(VOLUME_ATTACHED_CODE)) return undefined;
	return VOLUME_HOLDER_RE.exec(detail)?.[1];
}

/**
 * Blaxel frees the volume of a deleted sandbox once it is TERMINATED or gone,
 * about 2 s after the delete. The factory retries an "attached" create every
 * 3 s, so a create waiting on a DELETING holder polls it on a shorter interval
 * and retries the create once as soon as it is released.
 */
const VOLUME_HOLDER_POLL_MS = 250;
const VOLUME_HOLDER_WAIT_MS = 10_000;

type VolumeHolderState = 'live' | 'releasing' | 'released';

async function volumeHolderState(holder: string, waitMs: number): Promise<VolumeHolderState> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		let status: string;
		try {
			status = String((await SandboxInstance.get(holder))?.status ?? '').toUpperCase();
		} catch {
			// Gone or unreadable: the next attempt may find the volume free.
			return 'released';
		}
		if (!status || status === 'TERMINATED') return 'released';
		if (status !== 'DELETING') return 'live';
		if (Date.now() >= deadline) return 'releasing';
		await new Promise((resolve) => setTimeout(resolve, VOLUME_HOLDER_POLL_MS));
	}
}

/**
 * Run a sandbox create. A volume mounted on a sandbox that keeps
 * running stays attached: fail at once with `volumeHeld: true` so the factory
 * does not retry for its whole settle window. A volume whose holder is being
 * deleted is retried once, as soon as the holder is gone. Any other error, or
 * a holder still DELETING after the wait, is rethrown for the factory's retry.
 */
async function createWithVolumeRelease<T>(create: () => Promise<T>, canWait = true): Promise<T> {
	try {
		return await create();
	} catch (error) {
		const holder = volumeHolderOf(error);
		if (!holder) throw error;
		const state = await volumeHolderState(holder, canWait ? VOLUME_HOLDER_WAIT_MS : 0);
		if (state === 'live') {
			throw Object.assign(
				new Error(`Failed to create Blaxel sandbox: ${blaxelErrorDetail(error)} (sandbox ${holder} still holds the volume; a Blaxel volume mounts on one sandbox at a time)`),
				{ volumeHeld: true },
			);
		}
		if (canWait && state === 'released') return createWithVolumeRelease(create, false);
		throw error;
	}
}

/**
 * A `ttl` passed through provider options (`'300s'`, `'5m'`, `'1h'`; a
 * bare number is taken as milliseconds) in ms — undefined when the value
 * is not a shape we can normalize, in which case it passes through as-is.
 */
function parseBlaxelTtl(ttl: unknown): number | undefined {
	if (typeof ttl === 'number') return Number.isFinite(ttl) ? ttl : undefined;
	if (typeof ttl !== 'string') return undefined;
	const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(ttl.trim());
	if (!match) return undefined;
	const value = Number(match[1]);
	switch (match[2]) {
		case 'ms': return value;
		case 's': return value * 1000;
		case 'm': return value * 60000;
		default: return value * 3600000;
	}
}

/**
 * Options for `template.create`: build a sandbox image from an OCI image.
 */
export interface BlaxelCreateTemplateOptions extends CreateTemplateOptions {
	/** OCI image to build from, e.g. `ubuntu:24.04`. Required: create throws without it. */
	image?: string;
	/** Build timeout in ms. Default: 15 minutes. */
	timeout?: number;
	/** Called with each image status of this build (`UPLOADING`, `BUILDING`, `BUILT`, `FAILED`). */
	onStatusChange?: (status: string) => void;
}

/**
 * A Blaxel template: one tag of a sandbox image in the workspace registry.
 */
export interface BlaxelTemplateInfo {
	/** Image ref (`sandbox/<name>:<tag>`); `create({ templateId: id })` boots it. */
	id: string;
	name: string;
	provider: 'blaxel';
	createdAt?: Date;
	raw?: BlaxelImage;
}

/**
 * Blaxel's `initialize()` rewrites the SDK's process-global settings and
 * client config: a different credential must serialize against in-flight
 * calls, not interleave with them. The gate admits same-config calls
 * concurrently; a different resolved config waits for the active calls to
 * drain, then installs itself once.
 */
const blaxelGate = createConfigGate();

/** Stamps created/connected instances so their instance ops re-enter the gate under their own config. */
const blaxelStamp = createConfigStamp<BlaxelConfig>();

function blaxelKey(config: BlaxelConfig): string {
	const apiKey = config.apiKey || (typeof process !== 'undefined' ? process.env?.BL_API_KEY : undefined) || '';
	const workspace = config.workspace || (typeof process !== 'undefined' ? process.env?.BL_WORKSPACE : undefined) || '';
	return JSON.stringify({ apiKey, workspace });
}

async function withBlaxelConfig<T>(config: BlaxelConfig, fn: () => Promise<T>): Promise<T> {
	return blaxelGate.withConfig(blaxelKey(config), () => initializeBlaxel(config), fn);
}

/**
 * Instance ops use the config the instance was created under. An instance
 * arriving without a stamp joins whatever epoch is active without installing
 * a config — the same best-effort semantics it always had.
 */
function withBlaxelInstance<T>(sandbox: SandboxInstance, fn: () => Promise<T>): Promise<T> {
	const config = blaxelStamp.config(sandbox);
	if (config === undefined) {
		return blaxelGate.withConfig('blaxel.unconfigured', undefined, fn);
	}
	return withBlaxelConfig(config, fn);
}

/**
 * Create a Blaxel provider instance using the factory pattern
 */
export const blaxel = (config: BlaxelConfig & ProcessRuntimeOptions) => defineProvider<SandboxInstance, BlaxelConfig, any, any>({
	name: 'blaxel',
	regions: blaxelRegions,
	sizes: blaxelSizes,
	methods: {
		instances: {
			// Collection operations (map to compute.sandbox.*)
			create: async (config: BlaxelConfig, options?: CreateInstanceOptions) => {
				// Destructure known ComputeSDK fields, collect the rest for passthrough
				const {
					timeout: optTimeout,
					envs,
					name,
					metadata,
					templateId,
					image: optImage,
					snapshotId,
					sandboxId: optSandboxId,
					namespace: _namespace,
					directory: _directory,
					volumes,
					...providerOptions
				} = options || {};

				// `volumes` only counts as unified VolumeMount[] when every entry
				// carries `volume`; a provider-native volumes spec stays in
				// providerOptions and reaches the wire untouched.
				const unifiedVolumes = isUnifiedVolumeMounts(volumes) ? volumes : undefined;
				if (volumes !== undefined && !unifiedVolumes) (providerOptions as any).volumes = volumes;

				const optRuntime = (options as any)?.runtime as string | undefined;

				// Determine the image to use. A template id is the image ref
				// template.create() built, so it wins over an image option, which
				// wins over the configured image.
				let image = templateId || (optImage as string | undefined) || config.image || 'blaxel/base-image:latest';  // Default to prod-base

				// Override with runtime-specific image if runtime is specified and no explicit image
				if (!templateId && !optImage && !config.image && optRuntime) {
					switch (optRuntime) {
						case 'python':
							image = 'blaxel/py-app:latest';
							break;
						case 'node':
							image = 'blaxel/ts-app:latest';
							break;
						default:
							image = 'blaxel/base-image:latest';
							break;
					}
				}
				const memory = config.memory;
				const region = (providerOptions as { region?: string }).region ?? config.region;
				const lifetime = toBlaxelLifetime(optTimeout);

			return withBlaxelConfig(config, async () => {
			try {
				let sandbox: SandboxInstance;

				if (optSandboxId) {
					// Resume an existing live sandbox. Refuse an abort signal here:
					// the sandbox manager destroys a resolved sandbox after an abort,
					// which would delete a sandbox this call did not create.
					if (options?.signal) {
						throw new Error(
							'create({ sandboxId }) attaches to an existing sandbox and cannot be combined with an abort signal'
						);
					}
					sandbox = await SandboxInstance.get(optSandboxId);
					if (!sandbox) {
						throw new Error(`Sandbox ${optSandboxId} not found`);
					}
				} else if (snapshotId) {
					// Fork a new sandbox from a workspace snapshot. The fork is
					// created even when the snapshot's source sandbox is gone.
					const snapshot = await Snapshot.get(snapshotId);
					const forkName = name || `sandbox-${randomUUID().slice(0, 8)}`;
					const forkResult = await snapshot.fork(forkName, {
						targetType: 'sandbox',
						envs: Object.entries(envs || {}).map(([envName, value]) => ({ name: envName, value: value as string })),
					});
					const createdName = forkResult.name || forkName;
					// A fork keeps the source's ttl/expires (fork takes no lifetime
					// field, @blaxel/core SnapshotForkOptions), so a create timeout is
					// written onto the fork straight after. Without one the fork keeps
					// the lifetime it was snapshotted with.
					if (optTimeout !== undefined) {
						try {
							await setBlaxelLifetime(createdName, lifetime);
						} catch (error) {
							await SandboxInstance.delete(createdName).catch(() => {});
							throw error;
						}
					}
					sandbox = await SandboxInstance.get(createdName);
					if (!sandbox) {
						throw new Error(`Sandbox ${forkName} not found after forking snapshot ${snapshotId}`);
					}
				} else {
					// A `ttl` inside providerOptions would spread over the clamped
					// value — lift it out and apply the same 5m floor. It replaces
					// the timeout's lifetime, an `expires` date included.
					const { ttl: optionTtl, ...restProviderOptions } = providerOptions;
					const effectiveLifetime = optionTtl === undefined
						? lifetime
						: { ttl: toBlaxelTtl(parseBlaxelTtl(optionTtl), 'sandbox') ?? (optionTtl as string) };
					// Create new Blaxel sandbox
					const createSandbox = () => SandboxInstance.createIfNotExists({
						image,
						memory,
						envs: Object.entries(envs || {}).map(([name, value]) => ({ name, value: value as string })),
						...(metadata?.labels && { labels: metadata.labels }),
						...effectiveLifetime,
						ports: config.ports?.map(port => ({ target: port, protocol: 'HTTP' })),
						...(region && { region }),
						...(unifiedVolumes && {
							// Unified mounts → blaxel VolumeAttachment shape.
							volumes: unifiedVolumes.map((m: any) => {
								const ref = resolveVolumeRef(m.volume);
								return { name: ref.name ?? ref.id, mountPath: m.mountPath, readOnly: m.readOnly, type: 'persistent' };
							}),
						}),
						...restProviderOptions, // Spread provider-specific options
					});
					sandbox = await createWithVolumeRelease(createSandbox);
				}

				return { instance: blaxelStamp.stamp(sandbox, config), instanceId: sandbox.metadata?.name || 'blaxel-unknown',
				};
			} catch (error) {
					// Already worded by createWithVolumeRelease.
					if ((error as { volumeHeld?: unknown } | null)?.volumeHeld === true) throw error;
					const errorDetail = blaxelErrorDetail(error);

					if (
						errorDetail.includes('unauthorized') ||
						errorDetail.includes('Unauthorized') ||
						errorDetail.includes('Forbidden') ||
						errorDetail.includes('API key')
					) {
						throw new Error(
							`Blaxel authentication failed: ${errorDetail}`
						);
					}
					if (errorDetail.includes('quota') || errorDetail.includes('limit')) {
						throw new Error(
							`Blaxel quota exceeded: ${errorDetail}`
						);
					}
					throw new Error(
						`Failed to create Blaxel sandbox: ${errorDetail}`
					);
				}
				});
			},

			getById: async (config: BlaxelConfig, sandboxId: string) =>
				withBlaxelConfig(config, async () => {
					try {
						const sandbox = await SandboxInstance.get(sandboxId);

						if (!sandbox) {
							return null;
						}

						return {
							sandbox: blaxelStamp.stamp(sandbox, config),
							sandboxId,
						};
					} catch (error) {
						// Sandbox doesn't exist or can't be accessed
						return null;
					}
				}),

			list: async (config: BlaxelConfig) =>
				withBlaxelConfig(config, async () => {
					const sandboxList = await listAllSandboxes();
					return sandboxList.map(sandbox => ({ instance: blaxelStamp.stamp(sandbox, config), instanceId: sandbox.metadata?.name || 'blaxel-unknown'
					}));
				}),

			destroy: async (config: BlaxelConfig, sandboxId: string) =>
				withBlaxelConfig(config, async () => {
					try {
						await SandboxInstance.delete(sandboxId);
					} catch (error) {
						// Sandbox might already be destroyed or doesn't exist
					}
				}),

			// Instance operations (map to individual Sandbox methods)
			runCommand: (sandbox: SandboxInstance, command: string, options?: RunCommandOptions): Promise<CommandResult> =>
				runBlaxelCommand(sandbox, command, options),

			// Blaxel's process API streams output while the command runs.
			streamCommand: (sandbox: SandboxInstance, command: string, options: RunCommandOptions): Promise<CommandResult> =>
				runBlaxelCommand(sandbox, command, options),

			getInfo: async (sandbox: SandboxInstance): Promise<InstanceInfo> => {
				const runtime = sandbox.spec?.runtime?.image?.includes('py') ? 'python' : 'node';
				return {
					id: sandbox.metadata?.name || 'blaxel-unknown',
					provider: 'blaxel',
					status: convertSandboxStatus(sandbox.status),
					createdAt: sandbox.metadata?.createdAt ? new Date(sandbox.metadata.createdAt) : new Date(),
					timeout: sandboxTimeoutMs(sandbox.spec?.runtime, sandbox.metadata?.createdAt),
					metadata: {
						runtime,
						...sandbox.metadata?.labels
					}
				};
			},

			// Plan-dependent TTL limits (see blaxelLifetime); `lifetimePlan` states the account's tier.
			lifetime: blaxelLifetimeFor(config),
			commandLimit: blaxelCommandLimit,
			extendLifetime: async (sandbox: SandboxInstance, ms: number) => {
				const name = sandboxName(sandbox);
				await withBlaxelInstance(sandbox, async () => {
					const data = await readSandbox(name);
					const deadlines = blaxelDeadlines(name, data);
					if (!deadlines) return; // never expires
					const now = Date.now();
					const runtime = data.spec?.runtime ?? {};
					const next = { ...runtime };
					// `expires` is an absolute date (types.gen.d.ts SandboxRuntime.expires): it moves ms later;
					// one already passed counts from now.
					if (deadlines.expires !== undefined) next.expires = new Date(Math.max(deadlines.expires, now) + ms).toISOString();
					if (deadlines.ttlEnd !== undefined) {
						// `ttl` is a max age counted from creation (types.gen.d.ts SandboxRuntime.ttl), so it
						// grows by ms; one already passed counts from now. 5m minimum.
						const totalMs = Math.max(deadlines.ttlEnd, now) + ms - deadlines.created!;
						next.ttl = `${Math.max(BLAXEL_MIN_TTL_SECONDS, lifetimeSeconds(totalMs))}s`;
					}
					// The same read-and-write-back SandboxInstance.updateTtl does.
					const { error: updateError } = await updateSandbox({
						path: { sandboxName: name },
						body: { ...data, spec: { ...data.spec, runtime: next } },
					});
					if (updateError !== undefined) throw new Error(`Failed to extend Blaxel sandbox ${name}: ${describeError(updateError)}`);
				});
			},
			// The earlier of `expires` and creation + `ttl`, read fresh; extend moves both ms later.
			getExpiresAt: async (sandbox: SandboxInstance) => {
				const name = sandboxName(sandbox);
				return withBlaxelInstance(sandbox, async () => {
					const deadlines = blaxelDeadlines(name, await readSandbox(name));
					if (!deadlines) return null;
					return new Date(Math.min(deadlines.expires ?? Infinity, deadlines.ttlEnd ?? Infinity));
				});
			},

			getUrl: async (sandbox: SandboxInstance, options: {
				port: number;
				ttl?: number;
				prefixUrl?: string;
				headers?: {
					response?: Record<string, string>;
					request?: Record<string, string>;
				};
				customDomain?: string;
				authentication?: {
					public?: boolean;
					tokenExpiryMinutes?: number;
				};
			}): Promise<string> =>
				withBlaxelInstance(sandbox, async () => {
				try {
					// If public is not set, default to true
					const isPublic = options.authentication?.public !== undefined ? options.authentication.public : true;

					// Default CORS headers for broad compatibility
					const defaultHeaders = {
						"Access-Control-Allow-Origin": "*",
						"Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, PATCH",
						"Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With, X-Blaxel-Preview-Token, X-Blaxel-Authorization",
						"Access-Control-Allow-Credentials": "true",
						"Access-Control-Expose-Headers": "Content-Length, X-Request-Id",
						"Access-Control-Max-Age": "86400",
						"Vary": "Origin"
					};

					// Use custom headers if provided, otherwise use defaults
					const responseHeaders = options.headers?.response || defaultHeaders;

					// Create or get existing preview URL using Blaxel's preview API
					const preview = await sandbox.previews.createIfNotExists({
						metadata: {
							name: `preview-port-${options.port}-${isPublic ? 'public' : 'private'}`
						},
						spec: {
							port: options.port,
							public: isPublic,
							responseHeaders,
							requestHeaders: options.headers?.request || defaultHeaders,
							customDomain: options.customDomain,
							prefixUrl: options.prefixUrl,
							ttl: toBlaxelTtl(options.ttl, 'preview')
						}
					});

					// Get the preview URL
					const url = preview.spec?.url;
					if (!url) {
						throw new Error(`Failed to get preview URL for port ${options.port}`);
					}

					// For private previews, create an access token and append it to the URL
					if (!isPublic) {
						// Create token with specified expiry (default 60 minutes)
						const expiryMinutes = options.authentication?.tokenExpiryMinutes || 60;
						const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);
						const token = await preview.tokens.create(expiresAt);

						// Return URL with token as query parameter
						const separator = url.includes('?') ? '&' : '?';
						return `${url}${separator}bl_preview_token=${token.value}`;
					}

					// For public previews, just return the URL
					return url;
				} catch (error) {
					throw new Error(
						`Failed to get Blaxel preview URL for port ${options.port}: ${error instanceof Error ? error.message : String(error)}`
					);
				}
				}),

			// Optional filesystem methods - implement using Blaxel's filesystem API
			filesystem: {
				readFile: async (sandbox: SandboxInstance, path: string): Promise<string> =>
					withBlaxelInstance(sandbox, async () => {
						const result = await sandbox.fs.read(path);
						return result || '';
					}),

				writeFile: async (sandbox: SandboxInstance, path: string, content: string): Promise<void> =>
					withBlaxelInstance(sandbox, async () => {
						await sandbox.fs.write(path, content);
					}),

				mkdir: async (sandbox: SandboxInstance, path: string): Promise<void> =>
					withBlaxelInstance(sandbox, async () => {
						await sandbox.fs.mkdir(path);
					}),

				readdir: async (sandbox: SandboxInstance, path: string): Promise<FileEntry[]> =>
					withBlaxelInstance(sandbox, async () => {
					const result = await sandbox.fs.ls(path);
					const files = result.files || [];
					const directories = result.subdirectories || [];
					let entries = [];
					for (const file of files) {
						entries.push({
							name: file.name,
							type: 'file' as const,
							size: file.size || 0,
							modified: new Date(file.lastModified || Date.now())
						});
					}
					for (const directory of directories) {
						entries.push({
							name: directory.name,
							type: 'directory' as const,
							size: 0,
							modified: new Date()
						});
					}
					return entries;
					}),

				exists: async (sandbox: SandboxInstance, path: string): Promise<boolean> =>
					withBlaxelInstance(sandbox, async () => {
						try {
							await sandbox.fs.read(path);
							return true;
						} catch {
							try {
								await sandbox.fs.ls(path);
								return true;
							} catch {
								return false;
							}
						}
					}),

				remove: async (sandbox: SandboxInstance, path: string): Promise<void> =>
					withBlaxelInstance(sandbox, async () => {
						await sandbox.fs.rm(path);
					})
			},

			// A Blaxel sandbox in standby keeps its memory, processes and files,
			// and the next request wakes it. pause() asks for a standby through
			// the sandbox's documented POST /standby, then waits for the control
			// plane to record a standby that started after the call: the call
			// answers 202 before the standby happens, and the platform can ignore
			// it in documented cases (for example right after start), while the
			// sandbox still goes to standby by itself once idle. resume() sends a
			// request and waits for the answer. pause() holds the config gate only
			// for each request, never across the waits between them.
			pause: async (sandbox: SandboxInstance): Promise<void> => waitForStandby(sandbox),
			resume: async (sandbox: SandboxInstance): Promise<void> =>
				withBlaxelInstance(sandbox, async () => {
					await sandbox.fs.ls('/');
				}),
			pauseCapabilities: blaxelPauseCapabilities,

			// Provider-specific typed getInstance method
			getInstance: (sandbox: SandboxInstance): SandboxInstance => {
				return sandbox;
			},
		},

		snapshot: {
			// Live-observed: a fork restores the whole overlay rootfs (/tmp, home
			// and /opt included) and the source's running processes; the source
			// keeps running.
			capabilities: { scope: 'rootfs', memory: true, destroysSource: false },

			create: async (config: BlaxelConfig, sandboxId: string, options?: CreateSnapshotOptions) =>
				withBlaxelConfig(config, async () => {
					try {
					const snapshot = await Snapshot.create({
						...(options?.name && { name: options.name }),
						source: { name: sandboxId },
					});

					return toSnapshotInfo(snapshot);
					} catch (error) {
						// @blaxel/core calls use throwOnError: the rejection value can be a
						// plain API error object, where String(error) is '[object Object]'.
						const errorDetail = error instanceof Error
							? error.message
							: typeof error === 'object' && error !== null
								? JSON.stringify(error)
								: String(error);
						throw new Error(
							`Failed to create Blaxel snapshot: ${errorDetail}`
						);
					}
				}),

			list: async (config: BlaxelConfig, options?: ListSnapshotsOptions) =>
				withBlaxelConfig(config, async () => {
					if (options?.sandboxId) {
						const sandbox = await SandboxInstance.get(options.sandboxId);
						const snapshots = await sandbox.snapshots.list();
						const infos = snapshots.map(toSnapshotInfo);
						return options.limit ? infos.slice(0, options.limit) : infos;
					}

					// Workspace-wide listing; the page is an auto-paging iterable.
					const snapshots: Snapshot[] = [];
					for await (const snapshot of await Snapshot.list(
						options?.limit ? { limit: Math.min(options.limit, 200) } : undefined
					)) {
						snapshots.push(snapshot);
						if (options?.limit && snapshots.length >= options.limit) break;
					}
					return snapshots.map(toSnapshotInfo);
				}),

			delete: async (config: BlaxelConfig, snapshotId: string) =>
				withBlaxelConfig(config, async () => {
					try {
						await Snapshot.delete(snapshotId);
					} catch (error) {
						// Ignore if not found
					}
				})
		},

		// A Blaxel template is a sandbox image in the workspace registry. The id
		// is its image ref, which create({ templateId }) boots.
		template: {
			create: async (config: BlaxelConfig, options: BlaxelCreateTemplateOptions): Promise<BlaxelTemplateInfo> =>
				withBlaxelConfig(config, () => buildBlaxelTemplate(options)),

			list: async (config: BlaxelConfig, options?: ListTemplatesOptions): Promise<BlaxelTemplateInfo[]> =>
				withBlaxelConfig(config, async () => {
					if (options?.limit === 0) return [];
					const templates: BlaxelTemplateInfo[] = [];
					// One image at a time: every tag request must finish inside this config's gate.
					for (const image of await listAllImages()) {
						if (image.metadata?.resourceType !== SANDBOX_IMAGE_TYPE || !image.metadata.name) continue;
						templates.push(...toTemplateInfos(image, await listAllTags(image.metadata.name, image.metadata.sourceWorkspace)));
						if (options?.limit !== undefined && templates.length >= options.limit) break;
					}
					return options?.limit === undefined ? templates : templates.slice(0, options.limit);
				}),

			delete: async (config: BlaxelConfig, templateId: string) =>
				withBlaxelConfig(config, async () => {
					const { imageName, tag } = parseTemplateId(templateId);
					const { response, error } = tag
						? await deleteImageTag({ path: { resourceType: SANDBOX_IMAGE_TYPE, imageName, tagName: tag } })
						: await deleteImage({ path: { resourceType: SANDBOX_IMAGE_TYPE, imageName } });
					// Already gone is fine; any other failure is reported.
					if (error !== undefined && response?.status !== 404) {
						throw new Error(`Failed to delete Blaxel template ${templateId}: ${describeError(error)}`);
					}
				}),
		},

		volume: {
			create: async (config: BlaxelConfig, options) =>
				withBlaxelConfig(config, async () => {
					const volume = await VolumeInstance.create({ name: options.name, size: options.sizeBytes ? Math.ceil(options.sizeBytes / (1024 * 1024)) : undefined, region: config.region });
					return { name: volume.name, native: volume };
				}),
			get: async (config: BlaxelConfig, name: string) =>
				withBlaxelConfig(config, async () => {
					try {
						const volume = await VolumeInstance.get(name);
						return { name: volume.name, native: volume };
					} catch { return null; }
				}),
			list: async (config: BlaxelConfig, options) =>
				withBlaxelConfig(config, async () => {
					const page = await VolumeInstance.list({ limit: options?.limit });
					return page.data.map((v) => ({ name: v.name, native: v }));
				}),
			delete: async (config: BlaxelConfig, name: string) =>
				withBlaxelConfig(config, async () => {
					await withVolumeSettle(() => VolumeInstance.delete(name));
				}),
		}
	}
})(config);

// Well under the 120 s that callers such as benchmark harnesses give a whole
// pause step, so a missing standby surfaces as this error, not their timeout.
const STANDBY_TIMEOUT_MS = 60_000;
const STANDBY_POLL_MS = 500;

/**
 * Asks the sandbox for a standby, then polls the control plane (not the
 * sandbox, which a request would wake) until it records a standby that
 * started after the call. The first read gives the sandbox's last activity
 * (`lastUsedAt`); a standby counts only once
 * `lastUsedAt` has moved past it, so a standby recorded before the call, or a
 * state read that lags the sandbox, is not taken for this pause. Only server
 * timestamps are compared: `lastUsedAt` has whole-second precision, so a
 * comparison with the local clock could miss a fresh standby. Each poll
 * enters the config gate under the sandbox's own config and leaves it before
 * the sleep, so calls under another config are not held up for the whole wait.
 */
async function waitForStandby(sandbox: SandboxInstance): Promise<void> {
	const name = sandbox.metadata?.name;
	if (!name) throw new Error('Cannot pause a Blaxel sandbox that has no name');
	const deadline = Date.now() + STANDBY_TIMEOUT_MS;
	let baseline: number | undefined;
	let first = true;
	let state: string | undefined;
	while (Date.now() < deadline) {
		const { data, error } = await withBlaxelInstance(sandbox, () => getSandbox({ path: { sandboxName: name } }));
		if (error !== undefined) throw new Error(`Failed to pause Blaxel sandbox ${name}: ${describeError(error)}`);
		state = data?.state;
		const lastUsedAt = parseTime(data?.lastUsedAt);
		if (first) {
			first = false;
			baseline = lastUsedAt;
			await requestStandby(sandbox);
		} else if (state === 'STANDBY' && lastUsedAt !== undefined && (baseline === undefined || lastUsedAt > baseline)) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, STANDBY_POLL_MS));
	}
	throw new Error(`Blaxel sandbox ${name} did not reach standby within ${STANDBY_TIMEOUT_MS / 1000} s (state ${state ?? 'unknown'})`);
}

/**
 * Asks the sandbox to go to standby now through its documented POST /standby
 * (https://docs.blaxel.ai/api-reference/system/put-the-sandbox-in-standby).
 * Best effort: a 202 only means the request was accepted, and the platform
 * can ignore it in the cases that page lists (for example right after start),
 * so the caller still waits for the control plane to record the standby. A
 * failed call only means the sandbox goes to standby by itself once idle.
 */
async function requestStandby(sandbox: SandboxInstance): Promise<void> {
	try {
		await withBlaxelInstance(sandbox, () =>
			sandbox.system.client.post({ baseUrl: sandbox.system.url, url: '/standby' }),
		);
	} catch {
		// Non-fatal: see above.
	}
}

function sandboxName(sandbox: SandboxInstance): string {
	const name = sandbox.metadata?.name;
	if (!name) throw new Error('Cannot read the lifetime of a Blaxel sandbox that has no name');
	return name;
}

async function readSandbox(name: string) {
	const { data, error } = await getSandbox({ path: { sandboxName: name } });
	if (error !== undefined || !data) throw new Error(`Failed to read Blaxel sandbox ${name}: ${describeError(error)}`);
	return data;
}

/**
 * A sandbox's deadlines: `expires` (absolute) and creation + `ttl` (a max age), each when set.
 * Null when neither is set: it never expires.
 */
function blaxelDeadlines(
	name: string,
	data: { metadata?: { createdAt?: string }; spec?: { runtime?: { ttl?: string; expires?: string } } },
): { expires?: number; ttlEnd?: number; created?: number } | null {
	const runtime = data.spec?.runtime ?? {};
	if (!runtime.ttl && !runtime.expires) return null;
	const out: { expires?: number; ttlEnd?: number; created?: number } = {};
	if (runtime.expires) {
		out.expires = parseTime(runtime.expires);
		if (out.expires === undefined) throw new Error(`Blaxel sandbox ${name} has an unreadable expires (${runtime.expires})`);
	}
	if (runtime.ttl) {
		out.created = parseTime(data.metadata?.createdAt);
		if (out.created === undefined) throw new Error(`Blaxel did not report when sandbox ${name} was created, so its ttl deadline is unknown`);
		const ttlMs = parseTtlStrict(runtime.ttl);
		if (ttlMs === undefined) throw new Error(`Blaxel sandbox ${name} has an unreadable ttl (${runtime.ttl}), so its deadline is unknown`);
		out.ttlEnd = out.created + ttlMs;
	}
	return out;
}

function parseTime(value: string | undefined): number | undefined {
	const time = value ? Date.parse(value) : NaN;
	return Number.isNaN(time) ? undefined : time;
}

/**
 * Map a Blaxel workspace snapshot to the provider-agnostic snapshot shape.
 */
function toSnapshotInfo(snapshot: Snapshot) {
	return {
		id: snapshot.id,
		provider: 'blaxel',
		createdAt: snapshot.createdAt ? new Date(snapshot.createdAt) : new Date(),
		metadata: {
			name: snapshot.name,
			status: snapshot.status,
			sourceSandbox: snapshot.source?.name,
			sourceDeleted: snapshot.source?.deleted,
		}
	};
}

/** Registry resource type of the images sandboxes boot from. */
const SANDBOX_IMAGE_TYPE = 'sandbox';

const TEMPLATE_BUILD_TIMEOUT_MS = 15 * 60_000;
const TEMPLATE_POLL_MS = 2_000;
/** How long a rebuild waits for a new tag before it takes a reused one. */
const TEMPLATE_TAG_SETTLE_MS = 10_000;

/**
 * Build a template with Blaxel's image builder (`POST /images`): the source
 * image gets Blaxel's sandbox API as its entrypoint and is built into the
 * workspace registry. No sandbox is deployed for the build.
 *
 * The registry image is named `<name>-<hash of the build>`. Blaxel reuses an
 * identical build without reporting which tag it reused, so one image per
 * distinct build is what lets the tag be read back exactly.
 */
async function buildBlaxelTemplate(options: BlaxelCreateTemplateOptions): Promise<BlaxelTemplateInfo> {
	const requested = options?.name?.trim();
	if (!requested) throw new Error('A Blaxel template name is required.');
	if (options.description !== undefined || options.metadata !== undefined) {
		throw new Error('Blaxel template builds do not support description or metadata.');
	}
	const source = options.image?.trim();
	if (!source || /\s/.test(source)) {
		throw new Error('A Blaxel template needs an OCI image ref without spaces, e.g. image: \'ubuntu:24.04\'.');
	}
	const dockerfile = [
		`FROM ${source}`,
		`COPY --from=${SANDBOX_API_IMAGE}:latest /sandbox-api ${SANDBOX_API_PATH}`,
		`ENTRYPOINT ["${SANDBOX_API_PATH}"]`,
		'',
	].join('\n');
	const name = `${requested}-${createHash('sha256').update(dockerfile).digest('hex').slice(0, 8)}`;
	const path = { resourceType: SANDBOX_IMAGE_TYPE, imageName: name };

	const before = await getImage({ path });
	if (before.error !== undefined && before.response?.status !== 404) {
		throw new Error(`Failed to read the Blaxel template ${name}: ${describeError(before.error)}`);
	}
	const lastEventBefore = latestEventTime(before.data);
	const tagsBefore = new Set(
		(before.data === undefined ? [] : await listAllTags(name)).map(tag => tag.name),
	);

	await settings.authenticate();
	const created = await fetch(`${settings.baseUrl}/images?upload=true`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...settings.headers },
		body: JSON.stringify({ name, resourceType: SANDBOX_IMAGE_TYPE }),
	});
	const uploadUrl = created.headers.get('x-blaxel-upload-url');
	if (!created.ok || !uploadUrl) {
		throw new Error(`Failed to start the Blaxel template build for ${name}: ${created.status} ${await created.text()}`);
	}
	const uploaded = await fetch(uploadUrl, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/zip' },
		body: zipSingleFile('Dockerfile', Buffer.from(dockerfile)),
	});
	if (!uploaded.ok) {
		throw new Error(`Failed to upload the Blaxel template build for ${name}: ${uploaded.status} ${await uploaded.text()}`);
	}

	// This build is done when the image records a build result newer than
	// any event it had before the upload.
	const deadline = Date.now() + (options.timeout ?? TEMPLATE_BUILD_TIMEOUT_MS);
	let lastStatus = before.data?.metadata?.status;
	let builtSeenAt: number | undefined;
	for (;;) {
		const { data, error, response } = await getImage({ path });
		if (error !== undefined && response?.status !== 404) {
			throw new Error(`Failed to read the Blaxel template ${name}: ${describeError(error)}`);
		}
		const status = data?.metadata?.status;
		if (status && status !== lastStatus) {
			lastStatus = status;
			options.onStatusChange?.(status);
		}
		const result = (data?.metadata?.events ?? []).find(event =>
			eventTime(event) > lastEventBefore && (event.status === 'BUILT' || event.status === 'FAILED'));
		if (result?.status === 'FAILED') {
			throw new Error(`Blaxel failed to build template ${name} from ${source}: ${result.message?.replace(/\s+/g, ' ').trim() || 'build failed'}`);
		}
		// The tag can land a moment after the BUILT event: keep polling until
		// it does. A tag the image already had counts only once no new tag has
		// shown up for TEMPLATE_TAG_SETTLE_MS after the build result, since an
		// identical build reuses its tag without saying so.
		const tags = data === undefined || !result ? [] : await listAllTags(name);
		if (result && builtSeenAt === undefined) builtSeenAt = Date.now();
		const settled = builtSeenAt !== undefined && Date.now() - builtSeenAt >= TEMPLATE_TAG_SETTLE_MS;
		const tag = tags.find(t => t.name && !tagsBefore.has(t.name)) ?? (settled ? newestTag(tags) : undefined);
		if (result && tag?.name) {
			return {
				id: `${SANDBOX_IMAGE_TYPE}/${name}:${tag.name}`,
				name,
				provider: 'blaxel',
				createdAt: tag.createdAt ? new Date(tag.createdAt) : undefined,
				raw: data,
			};
		}
		if (Date.now() >= deadline) {
			const state = result ? 'built but has no tag yet' : `did not finish building in time (last status ${lastStatus ?? 'none'})`;
			throw new Error(`Blaxel template ${name} ${state}.`);
		}
		await new Promise(resolve => setTimeout(resolve, result ? 500 : TEMPLATE_POLL_MS));
	}
}

type BlaxelImageEvent = NonNullable<NonNullable<BlaxelImage['metadata']['events']>[number]>;

/** Page the image catalog until the cursor runs out. */
async function listAllImages(): Promise<BlaxelImage[]> {
	const images: BlaxelImage[] = [];
	let cursor: string | undefined;
	do {
		const { data } = await listImages({ query: { cursor }, throwOnError: true });
		images.push(...(data?.data ?? []));
		cursor = data?.meta?.hasMore ? data.meta.nextCursor : undefined;
	} while (cursor);
	return images;
}

/** All tags of one image — the catalog lists them off the image summary. */
async function listAllTags(imageName: string, sourceWorkspace?: string): Promise<BlaxelImageTag[]> {
	const tags: BlaxelImageTag[] = [];
	let cursor: string | undefined;
	do {
		const { data } = await listImageTags({
			path: { resourceType: SANDBOX_IMAGE_TYPE, imageName },
			query: { cursor, sourceWorkspace: sourceWorkspace || undefined },
			throwOnError: true,
		});
		tags.push(...(data?.data ?? []));
		cursor = data?.meta?.hasMore ? data.meta.nextCursor : undefined;
	} while (cursor);
	return tags;
}

function eventTime(event: BlaxelImageEvent): number {
	return Date.parse(event.time ?? '') || 0;
}

function latestEventTime(image: BlaxelImage | undefined): number {
	return Math.max(0, ...(image?.metadata?.events ?? []).map(eventTime));
}

function newestTag(tags: BlaxelImageTag[]): BlaxelImageTag | undefined {
	const time = (tag: BlaxelImageTag) => Date.parse(tag.updatedAt ?? tag.createdAt ?? '') || 0;
	return [...tags].sort((a, b) => time(b) - time(a))[0];
}

/** A zip archive holding one uncompressed file: the build context upload. */
function zipSingleFile(fileName: string, content: Buffer): Buffer {
	const nameBytes = Buffer.from(fileName);
	const crc = crc32(content);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x21, 12); // 1980-01-01
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(content.length, 18);
	local.writeUInt32LE(content.length, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0x21, 14);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(content.length, 20);
	central.writeUInt32LE(content.length, 24);
	central.writeUInt16LE(nameBytes.length, 28);
	const centralOffset = local.length + nameBytes.length + content.length;
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + nameBytes.length, 12);
	end.writeUInt32LE(centralOffset, 16);
	return Buffer.concat([local, nameBytes, content, central, nameBytes, end]);
}

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** One template per tag of a registry image. */
function toTemplateInfos(image: BlaxelImage, tags: BlaxelImageTag[]): BlaxelTemplateInfo[] {
	const name = image.metadata?.name;
	if (!name) return [];
	return tags
		.filter(tag => tag.name)
		.map(tag => ({
			id: `${SANDBOX_IMAGE_TYPE}/${name}:${tag.name}`,
			name,
			provider: 'blaxel' as const,
			createdAt: tag.createdAt ? new Date(tag.createdAt) : undefined,
			raw: image,
		}));
}

/** `sandbox/<name>:<tag>` → registry image name and tag. A bare `<name>` has no tag, so delete removes all of its tags. */
function parseTemplateId(templateId: string): { imageName: string; tag?: string } {
	const ref = templateId.startsWith(`${SANDBOX_IMAGE_TYPE}/`) ? templateId.slice(SANDBOX_IMAGE_TYPE.length + 1) : templateId;
	const colon = ref.lastIndexOf(':');
	if (colon <= 0) return { imageName: ref };
	return { imageName: ref.slice(0, colon), tag: ref.slice(colon + 1) || undefined };
}

function describeError(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === 'object' && error !== null) return JSON.stringify(error);
	return String(error);
}

/**
 * Collect all sandboxes across pages — since @blaxel/core 0.3.x, list()
 * returns a cursor-paginated, auto-paging async iterable instead of an array.
 */
async function listAllSandboxes(): Promise<SandboxInstance[]> {
	const sandboxes: SandboxInstance[] = [];
	for await (const sandbox of await SandboxInstance.list()) {
		sandboxes.push(sandbox);
	}
	return sandboxes;
}

/**
 * The lifetime getInfo reports: the ttl (a max age from creation), or the time
 * from creation to the `expires` date, or 0 when the sandbox never expires.
 */
function sandboxTimeoutMs(runtime: { ttl?: string; expires?: string } | undefined, createdAt: string | undefined): number {
	if (runtime?.ttl) return parseTTLToMilliseconds(runtime.ttl);
	const expires = parseTime(runtime?.expires);
	const created = parseTime(createdAt);
	if (expires !== undefined && created !== undefined) return Math.max(0, expires - created);
	return 0;
}

/**
 * A ttl in ms, or undefined when it can't be read: a number of seconds, or
 * duration parts like `90s`, `30m`, `1h30m`, `2d`. Deadlines use this, never a
 * fallback, so an unreadable ttl can't become a wrong deadline.
 */
function parseTtlStrict(ttl: string | number | undefined): number | undefined {
	if (typeof ttl === 'number') return Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 : undefined;
	const text = ttl?.trim();
	if (!text || !/^(?:\d+[smhdw])*\d+[smhdw]?$/.test(text)) return undefined;
	const unitMs: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
	let total = 0;
	for (const [, value, unit] of text.matchAll(/(\d+)([smhdw]?)/g)) total += Number(value) * unitMs[unit || 's'];
	return total > 0 ? total : undefined;
}

/**
 * Parse TTL value from Blaxel's format to milliseconds
 */
function parseTTLToMilliseconds(ttl: string | number | undefined): number {
	if (!ttl) return 300000;
	if (typeof ttl === 'number') return ttl * 1000;
	const match = ttl.match(/^(\d+)([smhdw])?$/);
	if (!match) return 300000;
	const value = parseInt(match[1], 10);
	const unit = match[2] || 's';
	switch (unit) {
		case 's': return value * 1000;
		case 'm': return value * 60 * 1000;
		case 'h': return value * 60 * 60 * 1000;
		case 'd': return value * 24 * 60 * 60 * 1000;
		case 'w': return value * 7 * 24 * 60 * 60 * 1000;
		default: return 300000;
	}
}

/**
 * Initialize the Blaxel SDK with credentials from config or environment variables
 */
function initializeBlaxel(config: BlaxelConfig): void {
	const apiKey = config.apiKey || process.env?.BL_API_KEY!;
	const workspace = config.workspace || process.env?.BL_WORKSPACE!;
	initialize({ apikey: apiKey, workspace: workspace });
}

function convertSandboxStatus(status: string | undefined): 'running' | 'stopped' | 'error' {
	switch (status?.toLowerCase()) {
		case 'deployed': return 'running';
		case 'deleting': return 'stopped';
		case 'failed': return 'error';
		default: return 'running';
	}
}

/** Native env and working directory fields of a Blaxel process request. */
function processEnvAndCwd(options: RunCommandOptions): { env?: Record<string, string>; workingDir?: string } {
	return {
		...(options.env && Object.keys(options.env).length > 0 && { env: options.env }),
		...(options.cwd && { workingDir: options.cwd }),
	};
}

/**
 * Run a command through Blaxel's process API. Env and cwd go in the request's
 * native fields so every part of a compound command sees them; background
 * commands are started without waiting for completion.
 */
async function runBlaxelCommand(
	sandbox: SandboxInstance,
	command: string,
	options: RunCommandOptions = {}
): Promise<CommandResult> {
	return withBlaxelInstance(sandbox, async () => {
		const startTime = Date.now();
		try {
			if (options.background) {
				await sandbox.process.exec({ command, waitForCompletion: false, ...processEnvAndCwd(options) });
				return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startTime };
			}
			const { stdout, stderr, exitCode } = await executeWithStreaming(sandbox, command, options);
			return { stdout, stderr, exitCode, durationMs: Date.now() - startTime };
		} catch (error) {
			if (error instanceof CommandDeadlineError) {
				return { stdout: '', stderr: error.message, exitCode: 124, durationMs: Date.now() - startTime };
			}
			throw Object.assign(new Error(`Blaxel runCommand failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
		}
	});
}

/** The command outlived its deadline and was killed: a command outcome (exit 124), not an API failure. */
class CommandDeadlineError extends Error {
	override name = 'CommandDeadlineError';
}

/** @blaxel/core's wait() gave up after maxWait while the process was still running. */
function isWaitDeadline(error: unknown): boolean {
	return error instanceof Error && /did not finish in time/i.test(error.message);
}

/**
 * Resolve with the exec result, or kill the named process and reject once the
 * command outruns its deadline (exec's streamed response only ends on exit).
 */
async function raceProcessDeadline<T>(
	sandbox: SandboxInstance,
	execPromise: Promise<T>,
	processName: string,
	timeoutMs: number
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new CommandDeadlineError(`Command timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	try {
		return await Promise.race([execPromise, deadline]);
	} catch (error) {
		execPromise.catch(() => {});
		try {
			await sandbox.process.kill(processName);
		} catch {
			// Process may have already exited
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/** Process statuses from which no more output will arrive. */
const TERMINAL_PROCESS_STATUSES = new Set(['completed', 'failed', 'stopped', 'killed']);

/** How long to poll for a still-running process when no command timeout is set. */
const DEFAULT_PROCESS_WAIT_MS = 5 * 60 * 1000;

/** Grace period for the live log stream to deliver its final bytes after the process goes terminal. */
const STREAM_DRAIN_MS = 2000;

/**
 * Execute a command in the sandbox and capture stdout/stderr
 */
async function executeWithStreaming(
	sandbox: SandboxInstance,
	command: string,
	options: RunCommandOptions = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const timeoutMs = options.timeout;
	const stdoutLines: string[] = [];
	const stderrLines: string[] = [];
	// streamLogs emits whole protocol lines with their delimiters stripped,
	// unlike the exec callbacks' arbitrary chunks — keep them separate so the
	// framing can be restored on join.
	const streamStdoutLines: string[] = [];
	const streamStderrLines: string[] = [];

	// Passing callbacks routes exec through @blaxel/core's execWithStreaming
	// path, which surfaces output via stdout/stderr events, the completed-process
	// `logs` field, and the streamed `result` event. Reading `stdout` off the
	// plain POST /process response comes back empty on current Blaxel infra.
	// A named process can be killed before exec resolves; the request's native
	// timeout (seconds) lets the box stop it even if the kill is lost.
	const processName = timeoutMs !== undefined ? `csdk-${randomUUID().slice(0, 12)}` : undefined;
	const execPromise = sandbox.process.exec({
		command,
		waitForCompletion: true,
		...processEnvAndCwd(options),
		...(processName && { name: processName, timeout: Math.max(1, Math.ceil(timeoutMs! / 1000)) }),
		onStdout: (chunk) => {
			stdoutLines.push(chunk);
			options.onStdout?.(chunk);
		},
		onStderr: (chunk) => {
			stderrLines.push(chunk);
			options.onStderr?.(chunk);
		},
	});
	const processResult = processName
		? await raceProcessDeadline(sandbox, execPromise, processName, timeoutMs!)
		: await execPromise;

	type ExecResult = {
		stdout?: string;
		stderr?: string;
		logs?: string;
		exitCode?: number;
		pid?: string;
		status?: string;
	};

	let result = processResult as ExecResult;

	// On current Blaxel infra, waitForCompletion is not honored server-side:
	// exec returns promptly with status 'running' and empty output. Poll the
	// process to a terminal state before attempting output recovery.
	if (result.pid && (!result.status || !TERMINAL_PROCESS_STATUSES.has(result.status))) {
		const pid = result.pid;
		// Mark 3 doesn't retain process output for the logs GET after the
		// process exits — attach the live log stream before waiting so output
		// produced while the process finishes isn't lost.
		// Forward a channel's stream lines only when exec delivered nothing on
		// it, so a caller never sees the same output twice.
		const logStream = sandbox.process.streamLogs(pid, {
			onStdout: (line) => {
				streamStdoutLines.push(line);
				if (stdoutLines.length === 0) options.onStdout?.(`${line}\n`);
			},
			onStderr: (line) => {
				streamStderrLines.push(line);
				if (stderrLines.length === 0) options.onStderr?.(`${line}\n`);
			},
			onError: () => {},
		});
		try {
			const finished = (await sandbox.process.wait(pid, {
				maxWait: timeoutMs ?? DEFAULT_PROCESS_WAIT_MS,
				interval: 500,
			})) as ExecResult;
			// @blaxel/core's wait() breaks its poll loop on a mid-poll error and
			// returns the last (possibly still 'running') response, so a resolved
			// promise doesn't guarantee a terminal state.
			if (!finished.status || !TERMINAL_PROCESS_STATUSES.has(finished.status)) {
				throw new Error(
					`Process ${pid} did not reach a terminal state (status: ${finished.status ?? 'unknown'})`
				);
			}
			result = { ...result, ...finished, pid };
		} catch (error) {
			// Best-effort: don't leave the process running past its deadline.
			try {
				await sandbox.process.kill(pid);
			} catch {
				// Process may have already exited
			}
			if (isWaitDeadline(error)) throw new CommandDeadlineError((error as Error).message);
			throw error instanceof Error ? error : new Error(String(error));
		} finally {
			// The status poll and the log stream are separate requests — a
			// terminal status can arrive before the stream's final bytes. Give
			// the stream a bounded window to drain, then abort it.
			try {
				await Promise.race([
					logStream.wait(),
					new Promise((resolve) => setTimeout(resolve, STREAM_DRAIN_MS)),
				]);
			} catch {
				// Fall through to abort
			}
			logStream.close();
			try {
				await logStream.wait();
			} catch {
				// Stream teardown is best-effort; chunks already captured stand
			}
		}
	}

	// Streamed callbacks receive arbitrary chunks, not lines — concatenate
	// exactly; the result fields are authoritative when populated.
	let stdout =
		result.stdout ||
		stdoutLines.join('') ||
		streamStdoutLines.map((line) => `${line}\n`).join('');
	let stderr =
		result.stderr ||
		stderrLines.join('') ||
		streamStderrLines.map((line) => `${line}\n`).join('');

	// Completed-process output may only be retrievable via the logs endpoint,
	// which reports stdout and stderr per channel.
	if (!stdout && result.pid) {
		try {
			stdout = (await sandbox.process.logs(result.pid, 'stdout')) || '';
		} catch {
			// Logs fetch is best-effort; keep whatever output we already have
		}
	}
	if (!stderr && result.pid) {
		try {
			stderr = (await sandbox.process.logs(result.pid, 'stderr')) || '';
		} catch {
			// Logs fetch is best-effort; keep whatever output we already have
		}
	}

	// Last resort when no per-channel output is retrievable: `logs` is the
	// combined stream, so only treat it as stdout when stderr is empty —
	// otherwise it would duplicate stderr content into stdout.
	if (!stdout && !stderr && result.logs) {
		stdout = result.logs;
	}

	let exitCode = result.exitCode ?? 0;
	if (result.status === 'failed' && exitCode === 0) {
		exitCode = 1;
	}
	return { stdout, stderr, exitCode };
}

// Export the Blaxel SandboxInstance type for explicit typing
export type { SandboxInstance as BlaxelSandbox } from '@blaxel/core';
