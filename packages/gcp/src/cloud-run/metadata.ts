/**
 * What Cloud Run Sandboxes declares — sizes — without Node child_process/fs or
 * gateway HTTP logic. `index.ts` passes these to `defineProvider`;
 * `cloudRunMetadata` is published as `@computesdk/gcp/cloud-run/metadata` for
 * callers that only need to price, size or route. Keep SDK and runtime imports
 * out of this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  SnapshotCapabilities,
} from '@computesdk/provider'

export const PROVIDER = 'cloud-run' as const

export interface CloudRunMount {
  type?: 'bind'
  src: string
  dst: string
}

export type CloudRunExecutionMode = 'ephemeral' | 'stateful'

/**
 * Standard sizes a Cloud Run gateway service can be deployed at. Sandboxes have
 * no CPU/memory controls of their own: they share their gateway instance's
 * `--cpu`/`--memory`, so each size is a separate gateway service
 * (`CLOUD_RUN_SIZE=<size> npx -p @computesdk/gcp computesdk-cloud-run`).
 * Cloud Run instances top out at 8 vCPU, so there is no 2xl.
 */
export type CloudRunSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl'
export const CLOUD_RUN_SIZES: readonly CloudRunSize[] = ['xs', 'sm', 'md', 'lg', 'xl']

/** A gateway service deployed at one size; secret and auth token default to the provider's. */
export interface CloudRunSizeGateway {
  sandboxUrl: string
  sandboxSecret?: string
  gatewayAuthToken?: string
}

export interface CloudRunConfig {
  /** URL of the deployed Cloud Run gateway service for remote mode. */
  sandboxUrl?: string
  /** Shared bearer token for the deployed Cloud Run gateway service. */
  sandboxSecret?: string
  /** Optional Google-signed identity token for Cloud Run services that require IAM auth. */
  gatewayAuthToken?: string
  /**
   * Gateway service per size, used for `sizeClass` or `vcpus`/`memoryMiB` creates.
   * Defaults to CLOUD_RUN_SANDBOX_URL_<SIZE> (and CLOUD_RUN_SANDBOX_SECRET_<SIZE>, else sandboxSecret).
   */
  sizeGateways?: Partial<Record<CloudRunSize, string | CloudRunSizeGateway>>
  /** Execution mode. Ephemeral uses `sandbox do`; stateful uses `sandbox run`, `exec`, and `delete`. Defaults to ephemeral. */
  executionMode?: CloudRunExecutionMode
  /** Path to the Cloud Run sandbox binary. Defaults to CLOUD_RUN_SANDBOX_BINARY or /usr/local/gcp/bin/sandbox. */
  sandboxBinary?: string
  /** Sandbox CLI mode. Cloud Run's CLI defaults this to local. */
  mode?: 'local' | 'container'
  /** Allow network egress from sandboxed commands. GCP service account access remains blocked by Cloud Run. */
  allowEgress?: boolean
  /** Root filesystem to expose to sandboxes. Defaults to /. */
  rootfs?: string
  /** Working directory for sandboxed commands or newly-created stateful sessions. */
  workdir?: string
  /** Container template name for Cloud Run multi-container services. */
  template?: string
  /** Writable persistent host path shared across executions. */
  persistDir?: string
  /** Writable overlay directory. Caller is responsible for cleanup. */
  overlayDir?: string
  /** Allow mounted filesystems to be writable. */
  write?: boolean
  /** Bind mounts to attach to the sandbox. */
  mounts?: CloudRunMount[]
  /** Environment variables applied to sandboxed commands or newly-created stateful sessions. */
  env?: Record<string, string>
  /** Extra args passed before the sandbox subcommand, e.g. global debug flags. */
  globalArgs?: string[]
  /** Extra args passed to `sandbox do` and `sandbox run`. */
  runArgs?: string[]
  /** Extra args passed to `sandbox exec` in stateful mode. */
  execArgs?: string[]
}

export function sizeEnvSuffix(size: CloudRunSize): string {
  return size.toUpperCase()
}

/** The gateway configured for `size`, with the provider's secret and auth token as defaults. */
export function sizeGateway(config: CloudRunConfig, size: CloudRunSize): CloudRunSizeGateway | undefined {
  const entry = config.sizeGateways?.[size] ?? process.env[`CLOUD_RUN_SANDBOX_URL_${sizeEnvSuffix(size)}`]
  if (!entry) return undefined
  const gateway = typeof entry === 'string' ? { sandboxUrl: entry } : entry
  return {
    ...gateway,
    sandboxSecret: gateway.sandboxSecret ?? process.env[`CLOUD_RUN_SANDBOX_SECRET_${sizeEnvSuffix(size)}`] ?? config.sandboxSecret,
    gatewayAuthToken: gateway.gatewayAuthToken ?? config.gatewayAuthToken,
  }
}

export function unconfiguredSizeReason(size: CloudRunSize): string {
  return `no Cloud Run gateway is configured at size ${size}. Deploy one with \`CLOUD_RUN_SIZE=${size} npx -p @computesdk/gcp computesdk-cloud-run\` and set CLOUD_RUN_SANDBOX_URL_${sizeEnvSuffix(size)} (or sizeGateways.${size}).`
}

export const cloudRunSizes: InstanceSizeResolver<CloudRunConfig> = (config, profile, options) => {
  const create = options as { vcpus?: unknown; memoryMiB?: unknown } | undefined
  if (create?.vcpus !== undefined || create?.memoryMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with vcpus/memoryMiB')
  }
  if (profile.sizeClass === '2xl' || profile.sizeClass === '3xl') {
    return { status: 'unsupported', reason: 'Cloud Run instances top out at 8 vCPU, and sandboxes share their gateway instance\'s CPU and memory.' }
  }
  if (!sizeGateway(config, profile.sizeClass)) return { status: 'unconfigured', reason: unconfiguredSizeReason(profile.sizeClass) }
  return { status: 'supported', nativeOptions: { vcpus: profile.vcpus, memoryMiB: profile.memoryMiB } }
}

/**
 * Unbounded. Cloud Run's sandbox CLI gives a detached sandbox no time limit
 * (https://docs.cloud.google.com/run/docs/reference/sandbox-cli,
 * https://docs.cloud.google.com/run/docs/code-execution: neither names one), and
 * sandboxes run in a gateway service the user deploys (setup.ts), so the lifetime
 * is the user's. The gateway's idle reaper (CLOUD_RUN_SANDBOX_IDLE_TIMEOUT_MS,
 * gateway.ts) is an idle timer, not a maximum.
 */
export const cloudRunLifetime = { unbounded: true } as const;

/**
 * One foreground command. Remote mode (the deployed gateway) answers `runCommand` with one
 * buffered `fetch` POST to /v1/sandbox/exec or /v1/sandbox/do (execInSandbox in index.ts,
 * gatewayRequest, no AbortSignal), so Node's fetch (undici) gives up after its 300 s
 * headers timeout even when a longer `timeout` is sent. Without a `timeout` the gateway
 * stops the command at its DEFAULT_TIMEOUT_MS of 300 s (gateway.ts commandTimeout), the
 * same point. Local CLI mode (runSandboxCli) also defaults to 300 s but honours a longer
 * `timeout`.
 */
export const cloudRunCommandLimit: DeclaredCommandLimit = { maxMs: 300_000 };

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Proven against a deployed v2 gateway: `sandbox tar`/`fork` export the
 * writable rootfs overlay; /tmp and --mount paths are excluded, the source
 * keeps running and fork restarts the startup command (no memory). A gateway
 * deployed without the `snapshot` feature refuses both halves at call time.
 */
export const cloudRunSnapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  excludes: ['/tmp'],
  fork: true,
  createOptions: { ephemeral: false },
}

/**
 * The provider's declarations for a config, matching `cloudRun(config)`: `sizes`,
 * `regions` and `sandbox.lifetime`, built the same way `defineProvider` builds
 * them, without gateway or CLI code.
 */
export function cloudRunMetadata(config: CloudRunConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly commandLimit?: DeclaredCommandLimit }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: PROVIDER,
    sizes: createInstanceSizeManager(config, cloudRunSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...cloudRunLifetime, extendable: false }, commandLimit: cloudRunCommandLimit },
    snapshot: { capabilities: cloudRunSnapshotCapabilities },
  }
}
