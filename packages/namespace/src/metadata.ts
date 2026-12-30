/**
 * What Namespace declares — sizes, lifetime, command limit and snapshots —
 * without the Compute/Storage API runtime.
 * `index.ts` passes these to `defineProvider`; `namespaceMetadata` is published
 * as `@computesdk/namespace/metadata` for callers that only need to price, size
 * or route. Keep SDK and runtime imports out of this file.
 */

import {
  createInstanceSizeManager,
  createOsManager,
  createRegionManager,
  InstanceSizeError,
  instanceSizeMemoryFloorMiB,
  nextInstanceSizeVcpus,
} from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceOsManager,
  InstanceOsResolver,
  InstanceSizeManager,
  InstanceSizeResolver,
  InstanceSizeSupport,
  LifetimeCapabilities,
  RegionManager,
  SnapshotCapabilities,
  DockerCapabilities,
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

/**
 * The macOS machine shapes Namespace sells, vCPU x GiB, on Apple silicon
 * (https://namespace.so/docs/platform/compute/machine-shapes.md#macos-configurations:
 * 4x7, 6x14, 6x28, 8x14, 12x28, 12x56, 16x28, 16x56). The macOS page says "up to
 * 12 vCPU and 56GB", the shape table lists 16-vCPU Macs; the table is the published
 * list, and a workspace without access answers the create with its own error.
 */
export const NAMESPACE_MAC_SHAPES: readonly { readonly vcpus: number; readonly memoryGiB: number }[] = Object.freeze([
  { vcpus: 4, memoryGiB: 7 },
  { vcpus: 6, memoryGiB: 14 },
  { vcpus: 6, memoryGiB: 28 },
  { vcpus: 8, memoryGiB: 14 },
  { vcpus: 12, memoryGiB: 28 },
  { vcpus: 12, memoryGiB: 56 },
  { vcpus: 16, memoryGiB: 28 },
  { vcpus: 16, memoryGiB: 56 },
]);

/** A Mac create that names no size boots 6x14, the shape Namespace's own macOS examples use. */
export const NAMESPACE_MAC_DEFAULT_SHAPE = Object.freeze({ vcpus: 6, memoryGiB: 14 });

/** macOS runs only on Apple silicon. */
export const NAMESPACE_MAC_ARCH = 'arm64';

/** Whether a create (or a metadata caller's `os`) asks for a Mac. */
export function isNamespaceMacRequest(config: NamespaceConfig, options?: { os?: unknown; instanceOptions?: unknown }): boolean {
  if (options?.os === 'macos') return true;
  if (options?.os === 'linux') return false;
  const shape = plainObject(plainObject(options?.instanceOptions).shape);
  const os = typeof shape.os === 'string' ? shape.os : config.os;
  return os === 'macos';
}

/** Namespace boots Linux and, with `shape.os: "macos"`, bare Macs on Apple silicon. */
export const namespaceOs: InstanceOsResolver<NamespaceConfig> = {
  supported: (config) => (config.os === 'macos' ? ['macos', 'linux'] : ['linux', 'macos']),
  nativeOptions: (os, config) => os === 'macos'
    ? { instanceOptions: { shape: { os: 'macos', machine_arch: NAMESPACE_MAC_ARCH } } }
    : config.os !== undefined && config.os !== 'linux'
      ? { instanceOptions: { shape: { os: 'linux' } } }
      : {},
};

/**
 * The smallest listed Mac shape that is `profile`'s class: vCPU from the class up to
 * (not including) the next class, and RAM at or above the class's memory floor.
 */
function namespaceMacSize(profile: Parameters<InstanceSizeResolver<NamespaceConfig>>[1], arch: unknown): InstanceSizeSupport {
  if (arch !== undefined && arch !== NAMESPACE_MAC_ARCH) {
    return { status: 'unsupported', reason: 'Namespace macOS machines are Apple silicon (arm64) only.' };
  }
  const below = nextInstanceSizeVcpus(profile);
  const floor = instanceSizeMemoryFloorMiB(profile);
  const shape = NAMESPACE_MAC_SHAPES.find((s) => s.vcpus >= profile.vcpus && (below === undefined || s.vcpus < below) && s.memoryGiB * 1024 >= floor);
  if (!shape) {
    return {
      status: 'unsupported',
      reason: `Namespace sells no ${profile.sizeClass} Mac (${profile.vcpus} vCPU / ${profile.memoryMiB / 1024} GiB); its macOS shapes are ${NAMESPACE_MAC_SHAPES.map((s) => `${s.vcpus}x${s.memoryGiB}`).join(', ')}.`,
    };
  }
  const memoryMiB = shape.memoryGiB * 1024;
  return {
    status: 'supported',
    nativeOptions: { instanceOptions: { shape: { virtual_cpu: shape.vcpus, memory_megabytes: memoryMiB, os: 'macos', machine_arch: NAMESPACE_MAC_ARCH } } },
    resolved: { vcpus: shape.vcpus, memoryMiB },
  };
}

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
  if (isNamespaceMacRequest(config, options as { os?: unknown; instanceOptions?: unknown })) {
    return namespaceMacSize(profile, shape.machine_arch ?? (config.machineArch === undefined || config.os !== 'macos' ? undefined : config.machineArch));
  }
  const os = shape.os ?? config.os ?? 'linux';
  const arch = shape.machine_arch ?? config.machineArch ?? 'amd64';
  if (os !== 'linux') {
    return { status: 'unsupported', reason: 'Namespace boots Linux and macOS; the adapter has no Windows support.' };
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
 * unknown. ExtendInstance moves the deadline (`new_deadline`).
 */
export const namespaceLifetime = { unknown: true, defaultMs: NAMESPACE_DEFAULT_TIMEOUT_MS } as const;

// One foreground command is one buffered CommandService/RunCommandSync POST answered when the
// command ends (`runCommand` in index.ts), so Node's fetch gives up after 300 s waiting for the
// response headers, whatever `timeout` (Connect-Timeout-Ms) asks for.
export const namespaceCommandLimit: DeclaredCommandLimit = { maxMs: 300_000 };

/** Where the snapshot volume mounts when `snapshotVolume` names no `mountPath`. */
export const DEFAULT_SNAPSHOT_MOUNT_PATH = '/workspace';

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`), on Linux instances (a Mac
 * refuses `snapshotVolume` and `snapshotId`). Only the opt-in
 * persistent volume (`snapshotVolume`) is snapshotted, never the rootfs:
 * Namespace snapshots a volume when its instance shuts down, so
 * `snapshot.create` destroys the source to take it. `create({ snapshotId })`
 * seeds a new persistent volume from the snapshot and mounts it at `path`.
 */
export const namespaceSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'volume',
  path: DEFAULT_SNAPSHOT_MOUNT_PATH,
  memory: false,
  destroysSource: true,
  createOptions: { snapshotVolume: true },
};

/**
 * Overlapping `runCommand` calls run side by side (`provider.sandbox.concurrentCommands`):
 * each is its own `RunCommandSync` call to the instance's command service.
 */
export const namespaceConcurrentCommands = true;

/**
 * create's `image` boots any public OCI image (`provider.sandbox.ociImages`): it is the
 * container's `image_ref` (without one, `builtin:base` boots). A Mac runs no container
 * and refuses `image`.
 */
export const namespaceOciImages = true;

/**
 * A running Docker daemon (`provider.sandbox.docker`): `dockerSockPath` mounts the
 * instance's managed dockerd socket into the container. The daemon runs on the micro-VM;
 * dockerd cannot run inside a Namespace container (no NET_ADMIN for iptables or overlay).
 * A Mac runs no container and refuses `dockerSockPath`.
 */
export const namespaceDocker: DockerCapabilities = { createOptions: { dockerSockPath: '/var/run/docker.sock' } };

/**
 * The provider's declarations for a config, matching `namespace(config)`:
 * `sizes`, `regions`, `sandbox.lifetime`, `sandbox.commandLimit` and
 * `snapshot.capabilities`, built the same way `defineProvider` builds them,
 * without loading the full adapter.
 */
export function namespaceMetadata(config: NamespaceConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly os: InstanceOsManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly concurrentCommands?: true; readonly ociImages?: true; readonly docker?: DockerCapabilities };
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities };
} {
  return {
    name: 'namespace',
    sizes: createInstanceSizeManager(config, namespaceSizes),
    regions: createRegionManager(config),
    os: createOsManager(config, namespaceOs),
    sandbox: { lifetime: { ...namespaceLifetime, extendable: true }, commandLimit: namespaceCommandLimit, concurrentCommands: namespaceConcurrentCommands, ociImages: namespaceOciImages, docker: namespaceDocker },
    snapshot: { capabilities: namespaceSnapshotCapabilities },
  };
}
