import {
  GPU_COUNTS, GPU_MODELS, InstanceGpuError, isGpuModel, matchGpuOfferings, normalizeGpuRequest,
  type GpuCount, type GpuRequest, type InstanceGpuHost, type InstanceGpuManager, type InstanceGpuOffering,
  type InstanceGpuResolution,
} from '../gpus';
import { canonicalInstanceSizeClass } from '../sizes';
import type { CreateInstanceOptions } from '../types/universal-instance';

/** What a config (and, at create, these options) can boot. `reason` explains an empty list. */
export interface InstanceGpuSupport {
  readonly offerings: readonly InstanceGpuOffering[];
  readonly reason?: string;
}

/** Provider-owned, synchronous and side-effect-free: no credential checks, API calls or capacity lookups. */
export interface InstanceGpuResolver<TConfig> {
  support(config: TConfig, options?: CreateInstanceOptions): InstanceGpuSupport;
  /** Native create options that boot `count` of `offering`, one of the offerings from `support`. */
  nativeOptions(offering: InstanceGpuOffering, count: GpuCount, config: TConfig, options?: CreateInstanceOptions): Readonly<Record<string, unknown>>;
}

function validHost(host: unknown): host is InstanceGpuHost {
  if (host === null || typeof host !== 'object') return false;
  const { kind } = host as { kind?: unknown };
  const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  if (kind === 'unknown') return true;
  if (kind === 'fixed') {
    const { vcpusPerGpu, memoryMiBPerGpu } = host as Record<string, unknown>;
    return positive(vcpusPerGpu) && positive(memoryMiBPerGpu);
  }
  if (kind === 'independent') {
    const { maxVcpusPerGpu, maxMemoryMiBPerGpu } = host as Record<string, unknown>;
    return (maxVcpusPerGpu === undefined || positive(maxVcpusPerGpu)) && (maxMemoryMiBPerGpu === undefined || positive(maxMemoryMiBPerGpu));
  }
  return false;
}

/** Reject a declaration that names an unknown model, an off-list count or an unreadable host. */
function checkOffering(offering: InstanceGpuOffering): InstanceGpuOffering {
  if (!isGpuModel(offering?.model)) throw new InstanceGpuError('invalid', `adapter declared an unknown GPU model ${JSON.stringify(offering?.model)}`);
  if (!Array.isArray(offering.counts) || offering.counts.length === 0 ||
      offering.counts.some(count => !(GPU_COUNTS as readonly number[]).includes(count))) {
    throw new InstanceGpuError('invalid', `adapter declared invalid GPU counts for ${offering.model}`);
  }
  if (offering.preemptible !== true && offering.preemptible !== false && offering.preemptible !== 'unknown') {
    throw new InstanceGpuError('invalid', `adapter declared an invalid preemptible value for ${offering.model}`);
  }
  if (!validHost(offering.host)) throw new InstanceGpuError('invalid', `adapter declared an invalid host for ${offering.model}`);
  return Object.freeze({
    model: offering.model,
    counts: Object.freeze([...offering.counts]),
    preemptible: offering.preemptible,
    host: Object.freeze({ ...offering.host }),
  });
}

const NO_GPUS: InstanceGpuSupport = Object.freeze({ offerings: Object.freeze([]), reason: 'This adapter declares no GPUs.' });

export function createInstanceGpuManager<TConfig>(config: TConfig, resolver?: InstanceGpuResolver<TConfig>): InstanceGpuManager {
  const support = (options?: CreateInstanceOptions): InstanceGpuSupport => {
    if (!resolver) return NO_GPUS;
    const declared = resolver.support(config, options);
    return Object.freeze({
      offerings: Object.freeze(declared.offerings.map(checkOffering)),
      ...(declared.reason === undefined ? {} : { reason: declared.reason }),
    });
  };
  const resolve = (request: GpuRequest, options?: CreateInstanceOptions): InstanceGpuResolution => {
    const requested = normalizeGpuRequest(request);
    const base = { requested, provenance: 'adapter-declared' as const };
    const declared = support(options);
    if (declared.offerings.length === 0) {
      return Object.freeze({
        ...base, status: resolver ? 'unsupported' : 'unknown',
        reason: declared.reason ?? 'This provider declares no GPUs for this config.',
      } as const);
    }
    // Either spelling (`2xlarge` or `2xl`): the host check reads the size class.
    const sizeClass = canonicalInstanceSizeClass(options?.sizeClass);
    const { matches, reason } = matchGpuOfferings(requested, declared.offerings, sizeClass);
    const offering = matches[0];
    if (offering === undefined) return Object.freeze({ ...base, status: 'unsupported', reason: reason! } as const);
    const nativeOptions = Object.freeze({ ...resolver!.nativeOptions(offering, requested.count, config, options) });
    if (Object.prototype.hasOwnProperty.call(nativeOptions, 'gpuClass')) {
      throw new InstanceGpuError('conflict', 'resolver cannot emit SDK-only gpuClass as a native option');
    }
    return Object.freeze({
      ...base,
      status: 'supported',
      model: offering.model,
      count: requested.count,
      memoryGB: GPU_MODELS[offering.model].memoryGB,
      preemptible: offering.preemptible !== false,
      nativeOptions,
    } as const);
  };
  return Object.freeze({
    contract: 'computesdk.instance-gpus.v1' as const,
    list: (options?: CreateInstanceOptions) => support(options).offerings,
    resolve,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Equal as data: object key order doesn't matter, array order does. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((each, i) => sameValue(each, b[i]));
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && sameValue(a[key], b[key]));
}

/**
 * Merge a GPU patch into create options. A plain-object field both sides set
 * (Daytona `resources`, which a standard size also fills) merges one level
 * deep; any field already set to a different value is a conflict.
 */
export function applyGpuPatch<T extends Record<string, unknown>>(options: T, patch: Readonly<Record<string, unknown>>): T {
  const result: Record<string, unknown> = { ...options };
  for (const [key, value] of Object.entries(patch)) {
    const current = options[key];
    if (current === undefined) {
      result[key] = value;
    } else if (isPlainRecord(current) && isPlainRecord(value)) {
      for (const [inner, innerValue] of Object.entries(value)) {
        if (current[inner] !== undefined && !sameValue(current[inner], innerValue)) {
          throw new InstanceGpuError('conflict', `cannot combine gpuClass with ${key}.${inner}`);
        }
      }
      result[key] = { ...current, ...value };
    } else if (!sameValue(current, value)) {
      throw new InstanceGpuError('conflict', `cannot combine gpuClass with ${key}`);
    }
  }
  return result as T;
}
