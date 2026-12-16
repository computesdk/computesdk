/**
 * What AWS EC2 declares — sizes, regions, lifetime — without `@aws-sdk/*`.
 * `index.ts` passes these to `defineProvider`; `ec2Metadata` is published as
 * `@computesdk/aws/ec2/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, DeclaredCommandLimit, DeclaredLifetime, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

export interface Ec2SpotOptions {
  /** Max total Spot price per hour, e.g. "0.05". */
  maxPricePerHour?: string;
}

/** Subset of `Ec2Config` without `@aws-sdk/*` or `Ec2Sandbox` types. */
export interface Ec2MetadataConfig {
  /** Launch template name or id (`lt-...`). It owns AMI, IMDS, root volume, security group, networking, and instance profile. */
  launchTemplate?: string;
  /** Launch template version (default "$Default"). */
  launchTemplateVersion?: string;
  /** AWS region, e.g. "us-east-2". Falls back to AWS_REGION. */
  region?: string;
  /** Instance type, or a list the fleet may pick from. Default: the launch template's. */
  instanceType?: string | string[];
  /** Subnets to launch into, one per AZ. Default: the launch template's. */
  subnetIds?: string[];
  /** Launch Spot capacity instead of on-demand (default). */
  spot?: boolean | Ec2SpotOptions;
  /** Static credentials or a provider function. Omit to use the default AWS SDK credential chain. */
  credentials?: unknown;
  /** How long `create` waits for the instance to come Online in SSM (default 120000). */
  readyTimeoutMs?: number;
  /** Base poll interval for SSM readiness and command status (default 2000). */
  pollIntervalMs?: number;
  /** S3 bucket for full command output; without it stdout/stderr are truncated to 24,000 characters each. */
  outputS3Bucket?: string;
  /** Key prefix inside `outputS3Bucket`. */
  outputS3KeyPrefix?: string;
  /**
   * Without `outputS3Bucket`, output past SSM's 24,000-character inline limit is spilled to files on the instance
   * and read back in chunks. Each stream keeps at most its last `maxOutputBytes` bytes (default 4 MiB).
   */
  maxOutputBytes?: number;
  /**
   * Ingress seam: resolves a public URL for a port on the instance. EC2 boxes accept no inbound
   * traffic, so without this `getUrl` throws; an ingress layer (e.g. a tunnel the box dials out
   * to) plugs in here.
   */
  getUrl?: unknown;
}

export const PROVIDER = 'aws-ec2';

// An on-demand instance has no AWS deadline or idle timer: it stays `running` until it is stopped or
// terminated (https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html), in the
// caller's own account and launch template, so it is treated as self-hosted. The adapter sets no shutdown
// timer, so a create `timeout` is not sent and the platform enforces it. No extend (nothing to move).
export const ec2Lifetime = { unbounded: true } as const;

// A Spot instance can be taken back at any time, busy or not: "Amazon EC2 can interrupt your Spot
// Instance when it needs it back" (https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/spot-interruptions.html).
// No running time can be promised, so a Spot config declares unknown.
export const ec2SpotLifetime = { unknown: true } as const;

/** The lifetime for a config: unbounded on-demand, unknown when `spot` is set. */
export function ec2LifetimeFor(config: { spot?: unknown } = {}): DeclaredLifetime {
  return config.spot ? ec2SpotLifetime : ec2Lifetime;
}

// pause/resume = StopInstances/StartInstances: EBS disk survives, memory and processes don't.
// (Hibernation would keep memory but needs a hibernation-enabled launch template; not used.)
export const ec2PauseCapabilities = { memory: false } as const;

// Commands run through SSM AWS-RunShellScript: `executionTimeout` defaults to 3600 s and accepts
// at most 172800 s (48 h) (AWS-RunShellScript document parameters; DEFAULT_EXECUTION_TIMEOUT_S in index.ts).
// Untimed commands send no executionTimeout, so SSM's 3600 s default applies.
export const ec2CommandLimit: DeclaredCommandLimit = { maxMs: 172_800_000, defaultMs: 3_600_000 };

/**
 * The provider's declarations for a config, matching `ec2(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without `@aws-sdk/*`.
 */
export function ec2Metadata(config: Ec2MetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...ec2LifetimeFor(config), extendable: false }, commandLimit: ec2CommandLimit, pause: ec2PauseCapabilities },
  };
}
