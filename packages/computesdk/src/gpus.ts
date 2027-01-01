/**
 * Standard GPU requests, next to standard sizes and regions.
 *
 * A request names a GPU size (the least GPU memory it needs) or exact models,
 * how many GPUs, and whether a box the provider can take back is acceptable
 * (`spot`). Adapters declare which models they offer, in which counts, whether
 * those boxes can be preempted, and how the host CPU/RAM relate to the GPU.
 * Declarations are not measurements or live capacity: nothing here calls a
 * vendor API.
 */

import { canonicalInstanceSizeClass, INSTANCE_SIZE_PROFILES, type InstanceSizeInput } from './sizes';

export type GpuVendor = 'nvidia' | 'amd';

export interface GpuModelInfo {
  readonly vendor: GpuVendor;
  /** GPU memory per GPU, in GB as vendors list it. */
  readonly memoryGB: number;
}

/** Standard GPU models, by the names requests and declarations use. */
export const GPU_MODELS = Object.freeze({
  t4: Object.freeze({ vendor: 'nvidia', memoryGB: 16 }),
  l4: Object.freeze({ vendor: 'nvidia', memoryGB: 24 }),
  a10: Object.freeze({ vendor: 'nvidia', memoryGB: 24 }),
  a10g: Object.freeze({ vendor: 'nvidia', memoryGB: 24 }),
  'rtx-4090': Object.freeze({ vendor: 'nvidia', memoryGB: 24 }),
  'rtx-5090': Object.freeze({ vendor: 'nvidia', memoryGB: 32 }),
  'a100-40': Object.freeze({ vendor: 'nvidia', memoryGB: 40 }),
  l40s: Object.freeze({ vendor: 'nvidia', memoryGB: 48 }),
  a6000: Object.freeze({ vendor: 'nvidia', memoryGB: 48 }),
  'a100-80': Object.freeze({ vendor: 'nvidia', memoryGB: 80 }),
  h100: Object.freeze({ vendor: 'nvidia', memoryGB: 80 }),
  'rtx-pro-6000': Object.freeze({ vendor: 'nvidia', memoryGB: 96 }),
  h200: Object.freeze({ vendor: 'nvidia', memoryGB: 141 }),
  b200: Object.freeze({ vendor: 'nvidia', memoryGB: 180 }),
  b300: Object.freeze({ vendor: 'nvidia', memoryGB: 288 }),
  mi300x: Object.freeze({ vendor: 'amd', memoryGB: 192 }),
  mi355x: Object.freeze({ vendor: 'amd', memoryGB: 288 }),
} as const satisfies Record<string, GpuModelInfo>);

export type GpuModel = keyof typeof GPU_MODELS;

export const GPU_MODEL_NAMES = Object.freeze(Object.keys(GPU_MODELS) as GpuModel[]);

/**
 * GPU sizes: the least GPU memory (GB) each GPU must have. A model covers a
 * size when its memory is at least the floor, the way a CPU size's RAM is a floor.
 * There is one size for every memory amount in `GPU_MODELS`, so every model is
 * the first pick of some size; a new model with a new amount needs a new size.
 */
export const GPU_SIZE_CLASSES = Object.freeze([
  'gpu-16', 'gpu-24', 'gpu-32', 'gpu-40', 'gpu-48', 'gpu-80', 'gpu-96', 'gpu-141', 'gpu-180', 'gpu-192', 'gpu-288',
] as const);

export type GpuSizeClass = (typeof GPU_SIZE_CLASSES)[number];

/** GPUs per box a request may ask for. */
export const GPU_COUNTS = Object.freeze([1, 2, 4, 8] as const);

export type GpuCount = (typeof GPU_COUNTS)[number];

export function isGpuModel(value: unknown): value is GpuModel {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(GPU_MODELS, value);
}

export function isGpuSizeClass(value: unknown): value is GpuSizeClass {
  return typeof value === 'string' && (GPU_SIZE_CLASSES as readonly string[]).includes(value);
}

/** The memory floor (GB) of a GPU size. */
export function gpuSizeMemoryGB(size: GpuSizeClass): number {
  return Number(size.slice('gpu-'.length));
}

/** Whether `model` has at least the GPU memory `size` asks for. */
export function gpuModelCovers(model: GpuModel, size: GpuSizeClass): boolean {
  return GPU_MODELS[model].memoryGB >= gpuSizeMemoryGB(size);
}

/** The largest GPU size `model` covers. */
export function largestGpuSizeCovered(model: GpuModel): GpuSizeClass | null {
  let best: GpuSizeClass | null = null;
  for (const size of GPU_SIZE_CLASSES) if (gpuModelCovers(model, size)) best = size;
  return best;
}

/**
 * The standard GPU request (`CreateInstanceOptions.gpuClass`). Exactly one of
 * `size` or `model`.
 */
export interface GpuRequest {
  /** The least GPU memory each GPU needs; the smallest declared model that covers it is used. */
  readonly size?: GpuSizeClass;
  /** Exact models, in order of preference. */
  readonly model?: GpuModel | readonly GpuModel[];
  /** GPUs per box: 1, 2, 4 or 8. Default 1. */
  readonly count?: GpuCount;
  /**
   * Ask for a spot box: one the provider can stop to reclaim the GPU.
   * Default false: only boxes the provider declares it won't take back. With
   * true, the spot box of a model is used where the provider offers one, and
   * a model with only on-demand boxes boots on-demand. A create picks one
   * offering and never retries another, so where a provider offers both, a
   * spot request gets the spot box and its terms (on Daytona, it fails at
   * once when no spot GPU is free).
   */
  readonly spot?: boolean;
  /** With `size`: the GPU vendor. Default `nvidia`, since most GPU code is CUDA. */
  readonly vendor?: GpuVendor;
}

/** A request after validation and defaults. */
export interface NormalizedGpuRequest {
  readonly size: GpuSizeClass | null;
  readonly models: readonly GpuModel[] | null;
  readonly count: GpuCount;
  readonly spot: boolean;
  /** Only with `size`. */
  readonly vendor: GpuVendor | null;
}

/**
 * The host CPU/RAM a GPU box comes with. `independent`: the standard size (or
 * native CPU/RAM) sets them, up to the optional per-GPU caps. `fixed`: each GPU
 * brings this much and nothing else can be asked for.
 */
export type InstanceGpuHost =
  | { readonly kind: 'independent'; readonly maxVcpusPerGpu?: number; readonly maxMemoryMiBPerGpu?: number }
  | { readonly kind: 'fixed'; readonly vcpusPerGpu: number; readonly memoryMiBPerGpu: number }
  | { readonly kind: 'unknown' };

/** One GPU model a provider declares it offers. */
export interface InstanceGpuOffering {
  readonly model: GpuModel;
  /** GPU counts per box the provider offers for this model, from {@link GPU_COUNTS}. */
  readonly counts: readonly GpuCount[];
  /**
   * Whether the provider can stop the box to reclaim the GPU. `unknown` (the
   * provider doesn't say) is treated as `true`: only a request with `spot`
   * gets such a box.
   */
  readonly preemptible: boolean | 'unknown';
  readonly host: InstanceGpuHost;
}

export type InstanceGpuStatus = 'supported' | 'unsupported' | 'unknown';
export type InstanceGpuErrorCode = Exclude<InstanceGpuStatus, 'supported'> | 'invalid' | 'conflict';

export type InstanceGpuResolution =
  | {
    readonly status: 'supported';
    readonly requested: NormalizedGpuRequest;
    readonly model: GpuModel;
    readonly count: GpuCount;
    readonly memoryGB: number;
    /** `unknown` declarations resolve as `true`. */
    readonly preemptible: boolean;
    readonly nativeOptions: Readonly<Record<string, unknown>>;
    readonly provenance: 'adapter-declared';
  }
  | {
    readonly status: Exclude<InstanceGpuStatus, 'supported'>;
    readonly requested: NormalizedGpuRequest;
    readonly reason: string;
    readonly provenance: 'adapter-declared';
  };

/** What a create's GPU request resolved to, set on the instance as `gpuPlacement`. Adapter-declared, not observed. */
export interface InstanceGpuMetadata {
  readonly requested: NormalizedGpuRequest;
  readonly model: GpuModel;
  readonly count: GpuCount;
  readonly memoryGB: number;
  readonly preemptible: boolean;
  readonly provenance: 'adapter-declared';
}

/** Pure local discovery. Never creates resources or queries vendor APIs. */
export interface InstanceGpuManager {
  readonly contract: 'computesdk.instance-gpus.v1';
  /** Every GPU offering the provider declares for this config (and these options). */
  list(options?: import('./types/universal-instance').CreateInstanceOptions): readonly InstanceGpuOffering[];
  resolve(request: GpuRequest, options?: import('./types/universal-instance').CreateInstanceOptions): InstanceGpuResolution;
}

/** Stable code and fallback=false: a GPU request never silently lands on another provider or no GPU. */
export class InstanceGpuError extends Error {
  readonly fallback = false;
  constructor(readonly code: InstanceGpuErrorCode, message: string, readonly resolution?: InstanceGpuResolution) {
    super(`gpuClass: ${message}`);
    this.name = 'InstanceGpuError';
  }
}

const REQUEST_KEYS = new Set(['size', 'model', 'count', 'spot', 'vendor']);

/** Validate a request and fill its defaults. */
export function normalizeGpuRequest(request: unknown): NormalizedGpuRequest {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new InstanceGpuError('invalid', 'gpuClass must be an object such as { size: "gpu-24" } or { model: "h100" }');
  }
  const prototype = Object.getPrototypeOf(request);
  if (prototype !== Object.prototype && prototype !== null) throw new InstanceGpuError('invalid', 'gpuClass must be a plain object');
  const descriptors = Object.getOwnPropertyDescriptors(request);
  const fields: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key as string];
    if (typeof key !== 'string' || !('value' in descriptor) || !descriptor.enumerable) {
      throw new InstanceGpuError('invalid', 'gpuClass requires enumerable string-key data properties');
    }
    if (!REQUEST_KEYS.has(key)) throw new InstanceGpuError('invalid', `unknown gpuClass field "${key}"; expected size, model, count, spot or vendor`);
    if (descriptor.value !== undefined) fields[key] = descriptor.value;
  }
  const { size, model, count = 1, spot = false, vendor } = fields;
  if ((size === undefined) === (model === undefined)) {
    throw new InstanceGpuError('invalid', 'gpuClass needs exactly one of size or model');
  }
  if (size !== undefined && !isGpuSizeClass(size)) {
    throw new InstanceGpuError('invalid', `size must be one of ${GPU_SIZE_CLASSES.join(', ')}`);
  }
  let models: GpuModel[] | null = null;
  if (model !== undefined) {
    const list = Array.isArray(model) ? model : [model];
    const unknown = list.filter(each => !isGpuModel(each));
    if (list.length === 0) throw new InstanceGpuError('invalid', 'model needs at least one GPU model');
    if (unknown.length > 0) {
      throw new InstanceGpuError('invalid', `unknown GPU model ${unknown.map(each => JSON.stringify(each)).join(', ')}; expected one of ${GPU_MODEL_NAMES.join(', ')}`);
    }
    if (new Set(list).size !== list.length) throw new InstanceGpuError('invalid', 'model lists a GPU model twice');
    models = list as GpuModel[];
  }
  if (!(GPU_COUNTS as readonly unknown[]).includes(count)) {
    throw new InstanceGpuError('invalid', `count must be one of ${GPU_COUNTS.join(', ')}`);
  }
  if (typeof spot !== 'boolean') throw new InstanceGpuError('invalid', 'spot must be true or false');
  if (vendor !== undefined) {
    if (vendor !== 'nvidia' && vendor !== 'amd') throw new InstanceGpuError('invalid', 'vendor must be nvidia or amd');
    if (size === undefined) throw new InstanceGpuError('invalid', 'vendor goes with size; a model already names its vendor');
  }
  return Object.freeze({
    size: (size ?? null) as GpuSizeClass | null,
    models: models === null ? null : Object.freeze(models),
    count: count as GpuCount,
    spot,
    vendor: size === undefined ? null : ((vendor ?? 'nvidia') as GpuVendor),
  });
}

/** Native GPU selectors that can't be combined with `gpuClass`. */
const NATIVE_GPU_KEYS = ['gpu', 'gpuCount', 'gpuType', 'gpu_count', 'gpu_type', 'spot'] as const;

/** The request a create carries, validated; undefined when it carries none. */
export function getGpuRequest(options?: import('./types/universal-instance').CreateInstanceOptions): NormalizedGpuRequest | undefined {
  if (options === null || typeof options !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(options, 'gpuClass');
  if (!descriptor) {
    if ('gpuClass' in options) throw new InstanceGpuError('invalid', 'gpuClass must be an own create option');
    return undefined;
  }
  if (!('value' in descriptor)) throw new InstanceGpuError('invalid', 'gpuClass must not be an accessor');
  if (descriptor.value === undefined) return undefined;
  const native = options as Record<string, unknown>;
  const field = NATIVE_GPU_KEYS.find(key => Object.prototype.hasOwnProperty.call(native, key) && native[key] !== undefined);
  if (field) throw new InstanceGpuError('conflict', `cannot combine gpuClass with ${field}`);
  return normalizeGpuRequest(descriptor.value);
}

function describeRequest(request: NormalizedGpuRequest): string {
  const what = request.size !== null
    ? `${request.size}${request.vendor === 'amd' ? ' (amd)' : ''}`
    : request.models!.join(' or ');
  return `${request.count}x ${what}`;
}

/** Whether the offering's host can carry the standard size the create asks for. */
function hostFits(host: InstanceGpuHost, count: number, spelled: InstanceSizeInput | undefined): string | null {
  // Either spelling (`2xlarge` or `2xl`) is the same size.
  const sizeClass = canonicalInstanceSizeClass(spelled);
  if (sizeClass === undefined) return null;
  const profile = INSTANCE_SIZE_PROFILES[sizeClass];
  if (host.kind === 'unknown') return `the host CPU/RAM for this GPU isn't declared, so sizeClass ${sizeClass} can't be promised`;
  if (host.kind === 'fixed') {
    if (host.vcpusPerGpu * count < profile.vcpus || host.memoryMiBPerGpu * count < profile.memoryMiB) {
      return `each GPU comes with ${host.vcpusPerGpu} vCPU / ${host.memoryMiBPerGpu} MiB, below sizeClass ${sizeClass}`;
    }
    return null;
  }
  if ((host.maxVcpusPerGpu !== undefined && host.maxVcpusPerGpu * count < profile.vcpus) ||
      (host.maxMemoryMiBPerGpu !== undefined && host.maxMemoryMiBPerGpu * count < profile.memoryMiB)) {
    return `sizeClass ${sizeClass} is above the CPU/RAM the provider allows with ${count} GPU(s)`;
  }
  return null;
}

/**
 * The provider's offerings that serve `request`, best first: listed models in
 * their order, or for a size the smallest covering memory first. With `spot`,
 * a preemptible offering comes before an on-demand one of the same model.
 * `reason` says why nothing matched when the list is empty.
 */
export function matchGpuOfferings(
  request: NormalizedGpuRequest,
  offerings: readonly InstanceGpuOffering[],
  sizeClass?: InstanceSizeInput,
): { readonly matches: readonly InstanceGpuOffering[]; readonly reason?: string } {
  const wanted = (offering: InstanceGpuOffering) => request.models !== null
    ? request.models.includes(offering.model)
    : GPU_MODELS[offering.model].vendor === request.vendor && gpuModelCovers(offering.model, request.size!);
  const modelMatches = offerings.filter(wanted);
  if (modelMatches.length === 0) {
    const offered = [...new Set(offerings.map(each => each.model))].join(', ') || 'none';
    return { matches: [], reason: `no declared GPU matches ${describeRequest(request)} (declared: ${offered})` };
  }
  const counted = modelMatches.filter(each => each.counts.includes(request.count));
  if (counted.length === 0) {
    return { matches: [], reason: `${describeRequest(request)}: the provider declares ${[...new Set(modelMatches.flatMap(each => each.counts))].join(', ')} GPU(s) per box for these models` };
  }
  const allowed = request.spot ? counted : counted.filter(each => each.preemptible === false);
  if (allowed.length === 0) {
    return { matches: [], reason: `${describeRequest(request)}: every matching GPU box can be taken back by the provider (spot or undeclared); pass spot: true to accept that` };
  }
  const fitting = allowed.filter(each => hostFits(each.host, request.count, sizeClass) === null);
  if (fitting.length === 0) {
    return { matches: [], reason: `${describeRequest(request)}: ${hostFits(allowed[0]!.host, request.count, sizeClass)}` };
  }
  const rank = (offering: InstanceGpuOffering) => request.models !== null
    ? request.models.indexOf(offering.model)
    : GPU_MODELS[offering.model].memoryGB;
  const spotFirst = (offering: InstanceGpuOffering) => request.spot && offering.preemptible !== false ? 0 : 1;
  const ordered = fitting
    .map((offering, index) => ({ offering, index }))
    .sort((a, b) => rank(a.offering) - rank(b.offering) || spotFirst(a.offering) - spotFirst(b.offering) || a.index - b.index)
    .map(each => each.offering);
  return { matches: ordered };
}

/** Narrow a provider's `gpus` slot only when its explicit contract is present. */
export function isInstanceGpuManager(value: unknown): value is InstanceGpuManager {
  return value !== null && (typeof value === 'object' || typeof value === 'function') &&
    'contract' in value && value.contract === 'computesdk.instance-gpus.v1' &&
    'resolve' in value && typeof value.resolve === 'function' &&
    'list' in value && typeof value.list === 'function';
}

/** Guard custom/legacy providers too: a GPU request must never boot a box without the GPU. */
export function assertGpuSupported(
  provider: { readonly name?: string; readonly gpus?: unknown },
  options?: import('./types/universal-instance').CreateInstanceOptions,
): void {
  const request = getGpuRequest(options);
  if (!request) return;
  const gpus = provider.gpus;
  if (!isInstanceGpuManager(gpus)) {
    throw new InstanceGpuError('unknown', `provider "${provider.name ?? 'custom'}" declares no GPUs`);
  }
  const resolution = gpus.resolve(options!.gpuClass!, options);
  if (resolution.status !== 'supported') throw new InstanceGpuError(resolution.status, resolution.reason, resolution);
}
