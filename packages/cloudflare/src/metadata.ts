/**
 * What Cloudflare declares — sizes — without loading the full Worker adapter.
 * `index.ts` passes these to `defineProvider`; `cloudflareMetadata` is
 * published as `@computesdk/cloudflare/metadata` for callers that only need to
 * price, size or route. Keep runtime/SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
} from '@computesdk/provider';

export interface CloudflareDirectExecOutput {
  stdout: ArrayBuffer;
  stderr: ArrayBuffer;
  exitCode: number;
}

/** Size and image of a new sandbox. The sandbox Worker uses its defaults for unset fields. */
export interface CloudflareSandboxOptions {
  /** vCPUs of a custom instance type. Set together with memoryMib and diskMb. */
  vcpu?: number;
  /** Memory of a custom instance type, in MiB. */
  memoryMib?: number;
  /** Disk of a custom instance type, in MB. */
  diskMb?: number;
  /** Name of an image declared by the sandbox Worker, for example `builder`. */
  image?: string;
  /**
   * Requested lifetime in ms. The bridge raises the container's inactivity
   * timeout to at least this (at most 6 h), so a quiet container isn't stopped
   * before it. Bridges without the `lifetime` feature ignore it.
   */
  lifetimeMs?: number;
  /** Snapshot to restore instead of an image. Bridge Worker only. */
  snapshotId?: string;
}

export interface CloudflareSandboxStub {
  start(options?: CloudflareSandboxOptions): Promise<void>;
  exec(
    argv: string[],
    cwd: string | undefined,
    timeoutMs: number
  ): Promise<CloudflareDirectExecOutput>;
  destroy(): Promise<void>;
}

export interface CloudflareDurableObjectId {
  toString(): string;
}

export interface CloudflareSandboxBinding {
  newUniqueId(): CloudflareDurableObjectId;
  idFromString(id: string): CloudflareDurableObjectId;
  get(id: CloudflareDurableObjectId): CloudflareSandboxStub;
}

export interface CloudflareConfig {
  /** URL of the deployed bridge Worker (or Cloudflare sandbox demo Worker). */
  sandboxUrl?: string;
  /** API key that matches the Worker's SANDBOX_API_KEY secret. */
  sandboxApiKey?: string;
  /** @deprecated Use sandboxApiKey instead. */
  sandboxSecret?: string;
  /** Durable Object namespace of the Worker's Sandbox class. */
  sandboxBinding?: CloudflareSandboxBinding;
  /**
   * Default timeout in milliseconds for `runCommand` calls that pass none
   * (otherwise Cloudflare's 15-minute exec maximum), and the deadline of the
   * adapter's own execs (default 30 s). Not a sandbox lifetime.
   */
  timeout?: number;
  /** Environment variables passed to every command. */
  envVars?: Record<string, string>;
}

export function getSandboxApiKey(config: CloudflareConfig): string | undefined {
  return config.sandboxApiKey || config.sandboxSecret;
}

export function isRemote(config: CloudflareConfig): boolean {
  return !!(config.sandboxUrl && getSandboxApiKey(config));
}

// Cloudflare Containers custom instance types (durable_object scheduling,
// which both the bridge and demo Workers use) take any vcpu/memoryMib/diskMb,
// so every size boots at its exact CPU/RAM. "Maximum resources per instance are
// subject to your account limits"
// (https://developers.cloudflare.com/containers/platform/limits/#custom-instance-types);
// a default account allows 4 vCPU / 12 GiB. Disk matches the platform's
// Cloudflare presets (8192 / 12288 MB); lg and up use 20 GB (20000 MB), the
// documented disk maximum every account allows.
const DEFAULT_ACCOUNT_MAX = { vcpus: 4, memoryMiB: 12 * 1024 };
const SIZE_DISK_MB: Record<InstanceSizeClass, number> = {
  xs: 8192,
  sm: 8192,
  md: 12288,
  lg: 20_000,
  xl: 20_000,
  '2xl': 20_000,
  '3xl': 20_000,
};

/**
 * Above a default account's limit, only a bridge Worker whose start() reports
 * start failures (`start-ready`) can turn an account below the size into a
 * create error; older Workers return a sandbox whose container never started.
 */
function aboveDefaultAccount(vcpus: number, memoryMiB: number): boolean {
  return vcpus > DEFAULT_ACCOUNT_MAX.vcpus || memoryMiB > DEFAULT_ACCOUNT_MAX.memoryMiB;
}

/**
 * Set by the size resolver on an xl+ `sizeClass` request (create never sees
 * `sizeClass`), so only standard sizes are gated on the bridge's `start-ready`;
 * native vcpu/memoryMib requests pass through as before. Never sent to the Worker.
 */
export const NEEDS_START_READY = 'cloudflareNeedsStartReady';
export const START_READY_REASON =
  `Sizes above ${DEFAULT_ACCOUNT_MAX.vcpus} vCPU / 12 GiB need the ComputeSDK bridge Worker (sandboxUrl) at a version whose start() reports a start over the account's limits as a create error; redeploy it (npx computesdk-cloudflare).`;
const NATIVE_SIZE_FIELDS = ['vcpu', 'memoryMib', 'diskMb'] as const;

function mbToMiB(mb: number): number {
  return Math.floor((mb * 1_000_000) / (1024 * 1024));
}

export const cloudflareSizes: InstanceSizeResolver<CloudflareConfig> = (config, profile, options) => {
  const field = NATIVE_SIZE_FIELDS.find((key) => options?.[key] !== undefined);
  if (field) {
    throw new InstanceSizeError('conflict', `cannot combine sizeClass with Cloudflare ${field}`);
  }
  if (options?.sandboxId) {
    return {
      status: 'unsupported',
      reason: 'Reconnecting with sandboxId keeps the instance type the container started with.',
    };
  }
  const diskMb = SIZE_DISK_MB[profile.sizeClass];
  const gated = aboveDefaultAccount(profile.vcpus, profile.memoryMiB);
  if (gated && !isRemote(config)) {
    return { status: 'unsupported', reason: START_READY_REASON };
  }
  return {
    status: 'supported',
    nativeOptions: { vcpu: profile.vcpus, memoryMib: profile.memoryMiB, diskMb, ...(gated && { [NEEDS_START_READY]: true }) },
    resolved: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB, diskMiB: mbToMiB(diskMb) },
  };
};

/** Cloudflare's longest container inactivity timeout: 6 h. */
export const CLOUDFLARE_MAX_LIFETIME_MS = 6 * 60 * 60_000;

/**
 * 6 hours of guaranteed running. A Cloudflare container has no fixed deadline,
 * but it stops (processes and disk lost) after its inactivity timeout: requests,
 * streamed responses and alarms count as activity, work running only inside the
 * container does not. The timeout is at most 6 h
 * (https://developers.cloudflare.com/sandbox/concepts/lifetime/), so that is
 * the longest a quiet job is sure to run. `create({ timeout })` is sent as
 * `lifetimeMs`, and the bridge Worker (feature `lifetime`) sets the inactivity
 * timeout to at least that; an older bridge keeps its
 * SANDBOX_INACTIVITY_TIMEOUT_MS (10 min by default). A container that keeps
 * getting requests can run longer. Cloudflare "does not guarantee that an
 * instance runs for a set time" (host maintenance can restart it).
 */
export const cloudflareLifetime = { maxMs: CLOUDFLARE_MAX_LIFETIME_MS } as const;

/**
 * The provider's declarations for a config, matching `cloudflare(config)`:
 * `sizes`, `regions` and `sandbox.lifetime`, built the same way
 * `defineProvider` builds them.
 */
export function cloudflareMetadata(config: CloudflareConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities };
} {
  return {
    name: 'cloudflare',
    sizes: createInstanceSizeManager(config, cloudflareSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...cloudflareLifetime, extendable: false } },
  };
}
