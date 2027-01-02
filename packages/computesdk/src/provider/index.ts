/**
 * @computesdk/provider - Provider Framework
 * 
 * Build custom sandbox providers for ComputeSDK.
 * This package provides the factory and types needed to create providers.
 */

// Export factories
export { defineProvider } from './factory';
export type {
  ProviderConfig,
  InstanceMethods,
  InstanceLifecycleResult,
  TemplateMethods,
  SnapshotMethods,
  VolumeMethods
} from './factory';
/** @deprecated Use {@link InstanceMethods}. */
export type { SandboxMethods } from './factory';

export { defineInfraProvider } from './infra-factory';
export type {
  InfraProviderConfig,
  InfraProviderMethods,
  InfraProvider,
  DaemonConfig
} from './infra-factory';

// Export config gate for providers whose vendor SDK holds process-global state
export { createConfigGate, createConfigStamp } from './config-gate';
export type { ConfigGate, ConfigStamp, InstallConfig } from './config-gate';

// Export egress router setup
export {
  setupInstanceEgress,
  readInstanceEgress,
  EGRESS_SHIM_DIR,
  /** @deprecated Use {@link setupInstanceEgress}. */
  setupSandboxEgress,
  /** @deprecated Use {@link readInstanceEgress}. */
  readSandboxEgress,
} from './egress';

// Export direct mode compute API
export { createCompute } from './compute';
export type { CreateComputeConfig, ComputeAPI } from './compute';

// Export browser provider factory
export { defineBrowserProvider } from './browser-factory';
export type {
  BrowserProviderConfig,
  BrowserSessionMethods,
  BrowserProfileMethods,
  BrowserExtensionMethods,
  BrowserPoolMethods,
  BrowserLogMethods,
  BrowserRecordingMethods,
  BrowserPageMethods,
} from './browser-factory';

// Export utilities
export { calculateBackoff, escapeShellArg, resolveVolumeRef, isUnifiedVolumeMounts, withVolumeSettle, errorText } from './utils';
export type { VolumeRef } from './utils';

// Export the process-API streaming helper for providers that stream natively
export {
  streamCommandViaProcess,
  TIMEOUT_EXIT_CODE,
  START_FAILURE_EXIT_CODE
} from './stream-process';
export type { StreamedProcess } from './stream-process';

// Export the shell process tier (the default background-process runtime)
export {
  startShellProcess,
  attachShellProcess,
  runCommandViaShell,
  readShellJob,
  parseFramedLog,
  ShellProcessUnsupportedError,
  ShellStateNotPersistentError,
  ShellProcessRuntime,
} from './shell-process';
export type { CommandRunner, ShellProcessHandle, ShellProcessOptions, ShellJobRead, ShellLogRecord } from './shell-process';
export { ShellFileSystem } from './shell-filesystem';
export { PowerShellFileSystem } from './powershell-filesystem';
export { powershellScript, psEncodedCommand, psQuote } from './powershell';
export { SHELL_TIER_TOOLS } from './shell-scripts';

// Export all types
export type * from './types';

export { createInstanceSizeManager } from './sizes';
export type { InstanceSizeResolver, InstanceSizeSupport } from './sizes';
export { InstanceSizeError, INSTANCE_SIZE_PROFILES, isInstanceSizeManager, isValidInstanceSizeShape, INSTANCE_SIZE_MEMORY_TOLERANCE, instanceSizeMemoryFloorMiB, nextInstanceSizeVcpus } from '../sizes';
export type { InstanceSizeClass, InstanceSizeProfile, InstanceSizeResources, InstanceSizeManager, InstanceSizeResolution, InstanceSizeMetadata, InstanceSizeStatus, InstanceSizeErrorCode, InstanceSizeNativeOptions, InstanceSizeNativeValue } from '../sizes';

export { applyInstanceSizePatch } from './sizes';
export { createRegionManager, applyRegionPatch } from './regions';
export type { RegionResolver } from './regions';
export { createInstanceGpuManager, applyGpuPatch } from './gpus';
export type { InstanceGpuResolver, InstanceGpuSupport } from './gpus';
export { GPU_MODELS, GPU_MODEL_NAMES, GPU_SIZE_CLASSES, GPU_COUNTS, InstanceGpuError, isGpuModel, isGpuSizeClass, gpuSizeMemoryGB, gpuModelCovers, largestGpuSizeCovered, normalizeGpuRequest, getGpuRequest, matchGpuOfferings, isInstanceGpuManager, assertGpuSupported } from '../gpus';
export type { GpuVendor, GpuModelInfo, GpuModel, GpuSizeClass, GpuCount, GpuRequest, NormalizedGpuRequest, InstanceGpuHost, InstanceGpuOffering, InstanceGpuStatus, InstanceGpuErrorCode, InstanceGpuResolution, InstanceGpuMetadata, InstanceGpuManager } from '../gpus';
export { RegionError, REGION_CLASSES, US_REGION_CLASSES, REGION_UMBRELLAS, REGION_MODES, isRegionClass, isRegionManager, regionIdsFor } from '../regions';
export type { RegionClass, RegionMode, RegionPlacementKind, RegionSupport, RegionPlacement, RegionResolution, RegionManager, RegionErrorCode } from '../regions';
export { createOsManager, applyOsPatch } from './os';
export type { InstanceOsResolver } from './os';
export { INSTANCE_OS, InstanceOsError, isInstanceOs, isInstanceOsManager } from '../os';
export type { InstanceOs, InstanceOsErrorCode, InstanceOsManager, InstanceOsResolution } from '../os';
export * from './shell-scripts';
