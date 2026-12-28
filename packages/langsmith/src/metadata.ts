/**
 * What LangSmith sandboxes declare (sizes, lifetime, command limit, pause) without the LangSmith SDK.
 * `index.ts` passes these to `defineProvider`; `langsmithMetadata` is published as
 * `@computesdk/langsmith/metadata` for callers that only need to size or route.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface LangSmithConfig {
  /** LangSmith API key. Falls back to LANGSMITH_API_KEY, then LANGCHAIN_API_KEY. */
  apiKey?: string;
  /**
   * API URL of the LangSmith deployment the key belongs to: a cloud region or a self-hosted instance.
   * Falls back to LANGSMITH_ENDPOINT, then the LangSmith SDK's default, https://api.smith.langchain.com.
   */
  endpoint?: string;
  /** Workspace to use, for a key that can reach several. Falls back to LANGSMITH_WORKSPACE_ID. */
  workspaceId?: string;
  /** How long `create` and `resume` wait for the sandbox to be ready, in ms. Default 120000. */
  readyTimeoutMs?: number;
  /** Shell that runs commands. Default `/bin/bash`; set `/bin/sh` for images without bash. */
  shell?: string;
}

/** The largest sandbox: 16 vCPU (https://docs.langchain.com/langsmith/sandbox-sdk#size-a-sandbox). */
const MAX_VCPUS = 16;
/** Memory must stay within 50% of 4 GiB per vCPU, so 2 GiB per vCPU is the least a sandbox can have. */
const MIN_MEMORY_MIB_PER_VCPU = 2048;

export const langsmithSizes: InstanceSizeResolver<LangSmithConfig> = (_config, profile) => {
  if (profile.vcpus > MAX_VCPUS) {
    return { status: 'unsupported', reason: `LangSmith sandboxes have at most ${MAX_VCPUS} vCPUs.` };
  }
  const shape = { vcpus: profile.vcpus, memoryMiB: Math.max(profile.memoryMiB, profile.vcpus * MIN_MEMORY_MIB_PER_VCPU) };
  return { status: 'supported', nativeOptions: shape, resolved: shape };
};

/**
 * No maximum: a sandbox exists until it is deleted, and `idleTtlSeconds: 0` turns the idle stop off. By default an
 * idle sandbox stops after 10 minutes and wakes on the next request, and a sandbox left stopped is deleted after a
 * retention period; neither limits how long a sandbox in use can run
 * (https://docs.langchain.com/langsmith/sandbox-sdk#sandbox-lifetime-and-retention).
 */
export const langsmithLifetime = { unbounded: true } as const;

/**
 * A command's `timeout` of 0 is "no command timeout", which the adapter sends when the caller sets none. Output
 * streams, and the LangSmith SDK resumes a dropped stream, so no HTTP timeout ends it sooner
 * (https://docs.langchain.com/langsmith/sandbox-sdk#command-lifecycle-and-ttl).
 */
export const langsmithCommandLimit: DeclaredCommandLimit = { unbounded: true };

/** A stop keeps the filesystem. Memory is kept only by sandboxes created with `preserveMemoryOnStop`. */
export const langsmithPauseCapabilities: PauseCapabilities = { memory: false };

/** The provider's declarations for a config, matching `langsmith(config)`, built without the LangSmith SDK. */
export function langsmithMetadata(config: LangSmithConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit };
} {
  return {
    name: 'langsmith',
    sizes: createInstanceSizeManager(config, langsmithSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...langsmithLifetime, extendable: false }, pause: langsmithPauseCapabilities, commandLimit: langsmithCommandLimit },
  };
}
