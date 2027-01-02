/**
 * What AWS EC2 declares — sizes, regions, lifetime — without `@aws-sdk/*`.
 * `index.ts` passes these to `defineProvider`; `ec2Metadata` is published as
 * `@computesdk/aws/ec2/metadata` for callers that only need to price, size or
 * route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createOsManager, createRegionManager } from '@computesdk/provider';
import type { InstanceSizeManager, DeclaredCommandLimit, InstanceOsManager, InstanceOsResolver, LifetimeCapabilities, PauseCapabilities, RegionManager } from '@computesdk/provider';

/**
 * How a Windows sandbox launches (`os: 'windows'`). Windows images need a
 * bigger root volume (30 GiB on AWS's own) than a Linux launch template
 * usually gives, so a launch template made for Windows is the safe choice.
 */
export interface Ec2WindowsOptions {
  /** Launch template for Windows creates. Default: the config's `launchTemplate`. */
  launchTemplate?: string;
  /** Its version (default "$Default"). */
  launchTemplateVersion?: string;
  /**
   * AMI for Windows creates: an `ami-...` id or an SSM parameter
   * (`resolve:ssm:...`). Default: {@link EC2_WINDOWS_DEFAULT_IMAGE} when the
   * config names no Windows launch template, else the template's own AMI.
   */
  imageId?: string;
  /** How long a Windows create waits for SSM to come Online (default 900000: Windows boots take minutes). */
  readyTimeoutMs?: number;
}

/**
 * AWS's public SSM parameter for the latest Windows Server 2022 Base AMI, with
 * the SSM agent preinstalled, resolved by EC2 at launch.
 * https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/finding-an-ami-parameter-store.html
 */
export const EC2_WINDOWS_DEFAULT_IMAGE = 'resolve:ssm:/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base';

/** EC2's own name for the platform a create boots (`Instance.Platform` is `windows` or blank). */
export type Ec2Platform = 'linux' | 'windows';

/**
 * EC2 boots Linux (the launch template's AMI) and Windows (a Windows AMI over
 * the same template, or `windows.launchTemplate`). `os` sets the native
 * `platform` create option, which a caller may also pass directly.
 */
export const ec2Os: InstanceOsResolver<Ec2MetadataConfig> = {
  supported: () => ['linux', 'windows'],
  nativeOptions: (os) => ({ platform: os === 'windows' ? 'windows' : 'linux' }),
};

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
  /** How a Windows sandbox (`os: 'windows'`) launches. */
  windows?: Ec2WindowsOptions;
}

export const PROVIDER = 'aws-ec2';

// EC2 sets no deadline on an instance: it runs until it is stopped or terminated
// (https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-lifecycle.html). The adapter sets
// no shutdown timer, so a create `timeout` is ignored and the platform enforces it. Spot instances can
// be reclaimed by AWS at any time, but that is capacity, not a lifetime limit. No extend (nothing to move).
export const ec2Lifetime = { unbounded: true } as const;

// pause/resume = StopInstances/StartInstances: EBS disk survives, memory and processes don't.
// (Hibernation would keep memory but needs a hibernation-enabled launch template; not used.)
export const ec2PauseCapabilities = { memory: false } as const;

// Commands run through SSM AWS-RunShellScript (Windows: AWS-RunPowerShellScript): `executionTimeout`
// defaults to 3600 s and accepts at most 172800 s (48 h) in both documents (their document parameters;
// DEFAULT_EXECUTION_TIMEOUT_S in index.ts).
// Untimed commands send no executionTimeout, so SSM's 3600 s default applies.
export const ec2CommandLimit: DeclaredCommandLimit = { maxMs: 172_800_000, defaultMs: 3_600_000 };

/**
 * The provider's declarations for a config, matching `ec2(config)`: `sizes`,
 * `regions`, `os` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without `@aws-sdk/*`.
 */
export function ec2Metadata(config: Ec2MetadataConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly os: InstanceOsManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit; readonly pause?: PauseCapabilities };
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config),
    regions: createRegionManager(config),
    os: createOsManager(config, ec2Os),
    sandbox: { lifetime: { ...ec2Lifetime, extendable: false }, commandLimit: ec2CommandLimit, pause: ec2PauseCapabilities },
  };
}
