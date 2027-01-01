/**
 * What Mosaic declares — sizes — without the HTTP runtime or request queue.
 * `index.ts` passes these to `defineProvider`; `mosaicMetadata` is published as
 * `@computesdk/mosaic/metadata` for callers that only need to price, size or
 * route. Keep SDK and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  CreateInstanceOptions,
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeProfile,
  InstanceSizeResolver,
  InstanceSizeSupport,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider';

export const PROVIDER = 'mosaic' as const;

/** Mosaic's stock templates. Anything else is one of the caller's environments. */
export const STOCK_TEMPLATES = [
  'base',
  'node-20',
  'node-22',
  'node-26',
  'node-22-agents',
  'python-3.11',
  'python-3.14',
] as const;

export interface MosaicConfig {
  /** Public or private Mosaic REST endpoint. Falls back to MOSAIC_API_URL. */
  baseUrl?: string;
  /** Bearer token. Falls back to MOSAIC_API_TOKEN. */
  apiKey?: string;
  /** Default template. */
  template?: string;
  /** Default memory allocation in MiB. */
  memoryMb?: number;
  /** Default vCPU allocation. */
  vcpu?: number;
  /** HTTP request timeout. */
  requestTimeoutMs?: number;
  /**
   * How many HTTP requests this client keeps in flight before it starts
   * queueing. `fetch` opens a connection per in-flight request, so an
   * unbounded client answers a burst of sandbox creates with a burst of TLS
   * handshakes. Defaults to 128; Infinity restores the unbounded behaviour.
   */
  maxConcurrentRequests?: number;
  /**
   * Optional command priority in the process-shared request queue. `exec-first`
   * lets queued commands pass queued create/read/cleanup calls. It keeps the
   * same concurrency threshold and one-second grace. Defaults to `fifo`.
   */
  requestQueuePolicy?: 'fifo' | 'exec-first';
  /** Give sandboxes egress. On by default; installs and fetches need it. */
  networkEnabled?: boolean;
  /** How long a preview URL from getUrl stays valid. */
  previewExpiresInSeconds?: number;
  /** Environment to boot per standard `sizeClass`; defaults to {@link MOSAIC_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}

/**
 * Standard sizes with no stock create shape, served by an environment built
 * at that shape (`POST /v1/environments` takes 1-16 vCPU, 512-32768 MiB).
 */
export const MOSAIC_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'csdk-node22-1cpu-1gb',
});

/** The stock template that also serves the 8 and 16 vCPU create shapes. */
const LARGE_SHAPE_TEMPLATE = 'base';
/** Self-serve create shapes (vCPU, MiB); 8 and 16 vCPU only on `base`. */
const CREATE_SHAPES = [[1, 2048], [2, 4096], [4, 8192], [8, 16384], [16, 32768]] as const;
/** Largest create or environment shape Mosaic lists. */
const MAX_SHAPE = { vcpus: 16, memoryMiB: 32768 } as const;

export function isStockTemplate(value: string): boolean {
  return (STOCK_TEMPLATES as readonly string[]).includes(value);
}

export function isOciImageRef(value: string): boolean {
  return value.includes(':') || value.includes('/') || value.includes('@');
}

function sizeTemplateOf(config: MosaicConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? MOSAIC_SIZE_TEMPLATES[sizeClass];
  return typeof name === 'string' && name.trim() !== '' ? name : undefined;
}

/**
 * Stock templates serve 1/2048, 2/4096 and 4/8192; `base` also serves 8/16384
 * and 16/32768. A snapshot or environment restores at its captured shape.
 */
export const mosaicSizes: InstanceSizeResolver<MosaicConfig> = (
  config: MosaicConfig,
  profile: InstanceSizeProfile,
  options?: CreateInstanceOptions,
): InstanceSizeSupport => {
  for (const field of ['vcpu', 'memory_mb', 'memoryMB']) {
    if ((options as Record<string, unknown> | undefined)?.[field] !== undefined) {
      throw new InstanceSizeError('conflict', `cannot combine sizeClass with native Mosaic ${field}`);
    }
  }
  if (profile.vcpus > MAX_SHAPE.vcpus || profile.memoryMiB > MAX_SHAPE.memoryMiB) {
    return { status: 'unsupported', reason: `Mosaic's largest shape is ${MAX_SHAPE.vcpus} vCPU / ${MAX_SHAPE.memoryMiB} MiB, below ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB.` };
  }
  const image = typeof options?.image === 'string' && options.image.trim().length > 0
    ? options.image.trim()
    : undefined;
  const ociImage = image && isOciImageRef(image) ? image : undefined;
  const restore = options?.snapshotId || (image && !ociImage ? image : undefined) ||
    (options?.templateId && !isStockTemplate(options.templateId) ? options.templateId : undefined);
  if (restore) {
    return { status: 'unsupported', reason: 'A Mosaic snapshot or environment restores at the shape it was captured at and cannot be resized; drop snapshotId/image/templateId to boot a standard size.' };
  }
  const shape = { vcpus: profile.vcpus, memoryMb: profile.memoryMiB };
  const sizeTemplate = sizeTemplateOf(config, profile.sizeClass);
  if (sizeTemplate) {
    if (options?.templateId || ociImage) {
      return { status: 'unsupported', reason: `Mosaic stock templates have no ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB shape; drop templateId/image to boot the '${sizeTemplate}' size environment.` };
    }
    return { status: 'supported', nativeOptions: { templateId: sizeTemplate, ...shape } };
  }
  if (!CREATE_SHAPES.some(([vcpus, memoryMiB]) => vcpus === profile.vcpus && memoryMiB === profile.memoryMiB)) {
    return { status: 'unsupported', reason: `Mosaic has no ${profile.vcpus} vCPU / ${profile.memoryMiB} MiB create shape (its smallest is 1 vCPU / 2048 MiB); set sizeTemplates.${profile.sizeClass} to an environment built at that shape.` };
  }
  if (ociImage) {
    return { status: 'supported', nativeOptions: shape };
  }
  const largeShape = profile.vcpus > 4;
  const runtimeTemplate = options?.runtime === 'python' || options?.runtime === 'node';
  if (options?.templateId) {
    if (largeShape && options.templateId !== LARGE_SHAPE_TEMPLATE) {
      return { status: 'unsupported', reason: `Mosaic template '${options.templateId}' serves only 1, 2 and 4 vCPU; use templateId '${LARGE_SHAPE_TEMPLATE}' for ${profile.vcpus} vCPU.` };
    }
    return { status: 'supported', nativeOptions: shape };
  }
  if (!runtimeTemplate && config.template !== undefined && config.template !== '' && !isStockTemplate(config.template)) {
    return { status: 'unsupported', reason: `The configured Mosaic environment '${config.template}' restores at the shape it was captured at; pass a stock templateId to boot a standard size.` };
  }
  if (!largeShape) return { status: 'supported', nativeOptions: shape };
  // `base` carries Node 22 and Python 3.11, so it also satisfies a runtime request.
  if (runtimeTemplate || !config.template || config.template === LARGE_SHAPE_TEMPLATE) {
    return { status: 'supported', nativeOptions: { templateId: LARGE_SHAPE_TEMPLATE, ...shape } };
  }
  return { status: 'unsupported', reason: `The configured Mosaic template '${config.template}' serves only 1, 2 and 4 vCPU; configure template '${LARGE_SHAPE_TEMPLATE}' or pass templateId '${LARGE_SHAPE_TEMPLATE}' for ${profile.vcpus} vCPU.` };
};

/**
 * A create's `timeout` becomes the optional `max_lifetime_seconds` deadline on
 * `POST /v1/sandboxes` (CHANGELOG e3e15cd). Mosaic publishes no upper bound for
 * it and no statement that a sandbox without one runs until destroyed (the
 * "keep running until destroyed" line in docs/providers/mosaic.md is ours, not
 * the vendor's), so the limit is unknown. No API moves the deadline.
 */
export const mosaicLifetime = { unknown: true } as const;

/**
 * One foreground command (`runCommand` in index.ts): with no `timeout` it is one buffered
 * `POST /v1/sandboxes/:id/exec` that the adapter aborts at `requestTimeoutMs` (default 120 s,
 * `DEFAULT_TIMEOUT_MS`). A `timeout` of 60 s or more runs it as a durable process polled through
 * `/processes` (`execDetached`), so no HTTP timeout caps it, and Mosaic publishes no exec limit
 * of its own. So the command limit is unknown, stopped by default at 120 s.
 */
export const mosaicCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 120_000 };

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const mosaicPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * A checkpoint captures memory and the whole disk (including /tmp, which
 * is not a tmpfs) while the source keeps running.
 */
export const mosaicSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false };

/**
 * The provider's declarations for a config, matching `mosaic(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without loading the full adapter.
 */
export function mosaicMetadata(config: MosaicConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config, mosaicSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...mosaicLifetime, extendable: false }, pause: mosaicPauseCapabilities, commandLimit: mosaicCommandLimit },
    snapshot: { capabilities: mosaicSnapshotCapabilities },
  };
}
