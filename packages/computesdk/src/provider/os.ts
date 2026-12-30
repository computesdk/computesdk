import { InstanceOsError, getInstanceOs, type InstanceOs, type InstanceOsManager, type InstanceOsResolution } from '../os';

/** Provider-owned, synchronous and side-effect-free: no credential checks or API calls. */
export interface InstanceOsResolver<TConfig> {
  /** Pass `os` through to create for the provider's own router instead of resolving it here. */
  routed?: boolean;
  /** Every OS this config boots, in order; the first is what a create without `os` gets. */
  supported(config: TConfig): readonly InstanceOs[];
  /** Native create options that boot `os`, one of `supported`. Omit when the adapter needs none. */
  nativeOptions?(os: InstanceOs, config: TConfig): Readonly<Record<string, unknown>>;
}

const LINUX_ONLY: readonly InstanceOs[] = Object.freeze(['linux']);

export function createOsManager<TConfig>(config: TConfig, resolver?: InstanceOsResolver<TConfig>): InstanceOsManager {
  const provenance = resolver ? 'adapter-declared' as const : 'default' as const;
  const list = (): readonly InstanceOs[] => (resolver ? Object.freeze([...new Set(resolver.supported(config))]) : LINUX_ONLY);
  const resolve = (os: InstanceOs): InstanceOsResolution => {
    const requested = getInstanceOs(os);
    const supported = list();
    if (!supported.includes(requested)) {
      return Object.freeze({
        status: 'unsupported', requested, provenance,
        reason: resolver
          ? `This provider boots ${supported.join(' and ') || 'no declared OS'}, not ${requested}.`
          : `This adapter declares no OS, so it boots Linux, not ${requested}.`,
      });
    }
    const nativeOptions = Object.freeze({ ...(resolver?.nativeOptions?.(requested, config) ?? {}) });
    if (Object.prototype.hasOwnProperty.call(nativeOptions, 'os')) {
      throw new InstanceOsError('conflict', 'resolver cannot emit SDK-only os as a native option');
    }
    return Object.freeze({ status: 'supported', requested, nativeOptions, provenance });
  };
  return Object.freeze({ contract: 'computesdk.os.v1' as const, ...(resolver?.routed ? { routed: true } : {}), list, resolve });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge an OS patch, refusing a caller's native selector that names a different OS.
 * Plain objects merge key by key at any depth (Namespace's `instanceOptions.shape.os`
 * sits beside the caller's own `instanceOptions`); any other value must match exactly.
 */
export function applyOsPatch<T extends Record<string, unknown>>(options: T, patch: Readonly<Record<string, unknown>>, path = ''): T {
  const merged: Record<string, unknown> = { ...options };
  for (const [key, value] of Object.entries(patch)) {
    const current = options[key];
    const at = path ? `${path}.${key}` : key;
    if (current === undefined) {
      merged[key] = value;
    } else if (isPlainObject(current) && isPlainObject(value)) {
      merged[key] = applyOsPatch(current, value, at);
    } else if (JSON.stringify(current) !== JSON.stringify(value)) {
      throw new InstanceOsError('conflict', `cannot combine os with ${at}`);
    }
  }
  return merged as T;
}
