/**
 * Standard operating systems a create can ask for with `os`.
 *
 * Every adapter boots Linux unless it declares otherwise, so an adapter that
 * declares nothing is Linux-only. An adapter that boots macOS or Windows
 * declares it, and says which native create options boot it.
 */
export type InstanceOs = 'linux' | 'macos' | 'windows';

export const INSTANCE_OS: readonly InstanceOs[] = Object.freeze(['linux', 'macos', 'windows']);

export type InstanceOsErrorCode = 'invalid' | 'conflict' | 'unsupported';

export type InstanceOsResolution =
  | {
    readonly status: 'supported';
    readonly requested: InstanceOs;
    /** Native create options that boot `requested`; empty when the adapter needs none. */
    readonly nativeOptions: Readonly<Record<string, unknown>>;
    readonly provenance: 'adapter-declared' | 'default';
  }
  | {
    readonly status: 'unsupported';
    readonly requested: InstanceOs;
    readonly reason: string;
    readonly provenance: 'adapter-declared' | 'default';
  };

/** Pure local discovery. Never queries vendor APIs or validates credentials. */
export interface InstanceOsManager {
  readonly contract: 'computesdk.os.v1';
  /** The provider routes `os` itself (the hosted platform); it is passed through, not resolved locally. */
  readonly routed?: boolean;
  /** Every OS this config boots, in the adapter's order. The first is what a create without `os` gets. */
  list(): readonly InstanceOs[];
  resolve(os: InstanceOs): InstanceOsResolution;
}

/** An OS the provider cannot boot is refused before create, so nothing was made. */
export class InstanceOsError extends Error {
  constructor(readonly code: InstanceOsErrorCode, message: string, readonly resolution?: InstanceOsResolution) {
    super(`os: ${message}`);
    this.name = 'InstanceOsError';
  }
}

export function isInstanceOs(value: unknown): value is InstanceOs {
  return typeof value === 'string' && (INSTANCE_OS as readonly string[]).includes(value);
}

export function getInstanceOs(value: unknown): InstanceOs {
  if (!isInstanceOs(value)) {
    throw new InstanceOsError('invalid', `invalid standard OS (${typeof value === 'string' ? JSON.stringify(value) : typeof value}); expected one of ${INSTANCE_OS.join(', ')}`);
  }
  return value;
}

export function isInstanceOsManager(value: unknown): value is InstanceOsManager {
  return value !== null && (typeof value === 'object' || typeof value === 'function') &&
    'contract' in value && value.contract === 'computesdk.os.v1' &&
    'list' in value && typeof value.list === 'function' &&
    'resolve' in value && typeof value.resolve === 'function';
}

/**
 * Guard custom/legacy providers too: a provider with no OS contract boots
 * Linux, so it may take `os: 'linux'` and never `os: 'macos'` or `os: 'windows'`.
 */
export function assertOsSupported(
  provider: { readonly name?: string; readonly os?: unknown },
  options?: { readonly os?: unknown },
): void {
  if (options?.os === undefined) return;
  const os = getInstanceOs(options.os);
  if (!isInstanceOsManager(provider.os)) {
    if (os === 'linux') return;
    throw new InstanceOsError('unsupported', `provider "${provider.name ?? 'custom'}" declares no OS, so it boots Linux, not ${os}`);
  }
  if (provider.os.routed) return;
  const resolution = provider.os.resolve(os);
  if (resolution.status !== 'supported') throw new InstanceOsError('unsupported', resolution.reason, resolution);
}
