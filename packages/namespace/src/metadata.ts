/**
 * What Namespace declares — sizes — without the Compute/Storage API runtime.
 * `index.ts` passes these to `defineProvider`; `namespaceMetadata` is published
 * as `@computesdk/namespace/metadata` for callers that only need to price, size
 * or route. Keep SDK and runtime imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
} from '@computesdk/provider';

/** Opt-in persistent volume that makes a sandbox snapshot-capable. */
export interface NamespaceSnapshotVolumeOptions {
  /** Container path the volume is mounted at; also the default cwd (default: /workspace). */
  mountPath?: string;
  /** Volume size in MB (default: 1024). */
  sizeMb?: number;
}

/**
 * Namespace provider configuration
 */
export interface NamespaceConfig {
  /** Namespace API token - if not provided, will fallback to NSC_TOKEN environment variable */
  token?: string;
  /** Path to a JSON token file (e.g. from `nsc login`) containing bearer_token - fallback to NSC_TOKEN_FILE */
  tokenFile?: string;
  /** Virtual CPU cores for the instance */
  virtualCpu?: number;
  /** Memory in megabytes for the instance */
  memoryMegabytes?: number;
  /** Machine architecture (default: amd64) */
  machineArch?: string;
  /** Operating system (default: linux) */
  os?: string;
  /** Documented purpose for the instance */
  documentedPurpose?: string;
  /** Reason for destroying instances (default: "ComputeSDK cleanup") */
  destroyReason?: string;
  /** Target container name for command execution (default: "main-container") */
  targetContainerName?: string;
  /**
   * Attach a persistent volume to every sandbox so `snapshot.create` works.
   * Only the volume's contents are snapshotted, never the rootfs. Can also be
   * passed per create as `create({ snapshotVolume })`.
   */
  snapshotVolume?: boolean | NamespaceSnapshotVolumeOptions;
  /** How long `snapshot.create` waits for the volume snapshot to commit (default: 300000). */
  snapshotTimeoutMs?: number;
  /** Default instance lifetime in ms (the create `deadline`) when a create passes no `timeout` (default: 1 hour). */
  timeout?: number;
}

/**
 * Raw Namespace API fields passed through on create (snake_case, as in
 * CreateInstanceRequest / ContainerRequest). Fields the provider sets itself
 * take precedence.
 */
export function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const LINUX_MIN_MEMORY_MIB = 2048;
const LINUX_DISK_GIB = {
  xs: 40,
  sm: 40,
  md: 48,
  lg: 64,
  xl: 96,
  '2xl': 160,
  '3xl': 288,
};

export const namespaceSizes: InstanceSizeResolver<NamespaceConfig> = (config, profile, options) => {
  for (const [field, value] of [['instanceOptions', options?.instanceOptions], ['instanceOptions.shape', options?.instanceOptions?.shape]] as const) {
    if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
      throw new InstanceSizeError('invalid', `${field} must be an object when requesting sizeClass`);
    }
  }
  const instanceOptions = plainObject(options?.instanceOptions);
  const shape = plainObject(instanceOptions.shape);
  if (shape.virtual_cpu !== undefined || shape.memory_megabytes !== undefined ||
      shape.virtualCpu !== undefined || shape.memoryMegabytes !== undefined ||
      options?.virtualCpu !== undefined || options?.memoryMegabytes !== undefined ||
      options?.virtual_cpu !== undefined || options?.memory_megabytes !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with instanceOptions.shape CPU/memory');
  }
  if (Object.getOwnPropertyDescriptor(shape, 'machineArch')) {
    throw new InstanceSizeError('invalid', 'use instanceOptions.shape.machine_arch to select the Namespace architecture with sizeClass');
  }
  for (const field of ['os', 'machine_arch']) {
    const descriptor = Object.getOwnPropertyDescriptor(shape, field);
    if (descriptor && typeof descriptor.value !== 'string') {
      throw new InstanceSizeError('invalid', 'Namespace platform selectors must be strings when present');
    }
  }
  const os = shape.os ?? config.os ?? 'linux';
  const arch = shape.machine_arch ?? config.machineArch ?? 'amd64';
  if (os !== 'linux') {
    return { status: 'unsupported', reason: 'The Namespace adapter starts a container, which requires a Linux instance.' };
  }
  if (arch === 'arm64') {
    return { status: 'unknown', reason: 'Namespace lists different shapes and disks for Linux on Ampere and Apple Silicon. The ARM64 architecture alone does not identify which machine family will be used.' };
  }
  if (arch !== 'amd64') {
    return { status: 'unsupported', reason: 'Namespace lists Linux machines for AMD64 and ARM64.' };
  }
  const vcpus = profile.vcpus;
  const memoryMiB = Math.max(profile.memoryMiB, LINUX_MIN_MEMORY_MIB);
  return {
    status: 'supported',
    nativeOptions: { instanceOptions: { shape: { virtual_cpu: vcpus, memory_megabytes: memoryMiB, os, machine_arch: arch } } },
    resolved: { vcpus, memoryMiB, diskMiB: LINUX_DISK_GIB[profile.sizeClass] * 1024 },
  };
};

/** Lifetime when neither the create nor the config sets `timeout`. */
export const NAMESPACE_DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * "Every instance has a deadline ... At the deadline, the instance is deleted"
 * (https://namespace.so/docs/platform/instances/lifecycle.md#deadline). The docs
 * publish no maximum deadline; workspaces can cap it by policy ("if a workspace
 * is configured with a maximum deadline of 24h ... the resulting instance will
 * have a deadline of 24h", @namespacelabs/sdk compute_pb.d.ts,
 * CreateInstanceRequest.deadline). With no published ceiling the limit is
 * unknown. ExtendInstance moves the deadline (`new_deadline`, `ensure_minimum`).
 */
export const namespaceLifetime = { unknown: true, defaultMs: NAMESPACE_DEFAULT_TIMEOUT_MS } as const;

// One foreground command is one buffered CommandService/RunCommandSync POST answered when the
// command ends (`runCommand` in index.ts), so Node's fetch gives up after 300 s waiting for the
// response headers, whatever `timeout` (Connect-Timeout-Ms) asks for.
export const namespaceCommandLimit: DeclaredCommandLimit = { maxMs: 300_000 };

/**
 * The provider's declarations for a config, matching `namespace(config)`:
 * `sizes`, `regions` and `sandbox.lifetime`, built the same way `defineProvider`
 * builds them, without loading the full adapter.
 */
export function namespaceMetadata(config: NamespaceConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'namespace',
    sizes: createInstanceSizeManager(config, namespaceSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...namespaceLifetime, extendable: true }, commandLimit: namespaceCommandLimit },
  };
}
