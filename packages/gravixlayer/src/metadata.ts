/**
 * What GravixLayer declares — sizes and lifetime — without `gravixlayer`.
 * `index.ts` passes these to `defineProvider`; `gravixlayerMetadata` is
 * published as `@computesdk/gravixlayer/metadata` for callers that only need to
 * price, size or route. Keep SDK imports out of this file.
 */

import { createInstanceSizeManager, createRegionManager } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeClass,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  PauseCapabilities,
  SnapshotCapabilities,
} from '@computesdk/provider'

export interface GravixLayerConfig {
  apiKey?: string
  baseUrl?: string
  cloud?: string
  region?: string
  timeout?: number
  maxRetries?: number
  http2?: boolean
  /** Template name to boot per standard `sizeClass`; defaults to {@link GRAVIXLAYER_SIZE_TEMPLATES}. */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>
}

/**
 * GravixLayer fixes CPU and memory when a template is built, so each standard
 * size boots its own template. The platform ships these `base-*` templates
 * with matching shapes; `scripts/provider-setup.mjs gravixlayer` builds them
 * on deployments where they are absent.
 */
export const GRAVIXLAYER_SIZE_TEMPLATES: Readonly<Partial<Record<InstanceSizeClass, string>>> = Object.freeze({
  xs: 'base-xsmall',
  sm: 'base-small',
  md: 'base-medium',
  lg: 'base-large',
  xl: 'base-xlarge',
  '2xl': 'base-2xlarge',
})

export function nonempty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

export function sizeTemplateOf(config: GravixLayerConfig, sizeClass: InstanceSizeClass): string | undefined {
  const name = config.sizeTemplates?.[sizeClass] ?? GRAVIXLAYER_SIZE_TEMPLATES[sizeClass]
  return typeof name === 'string' && name.trim() ? name : undefined
}

export const gravixlayerSizes: InstanceSizeResolver<GravixLayerConfig> = (config, profile, options) => {
  if (options?.templateId !== undefined || options?.snapshotId !== undefined || options?.sandboxId !== undefined || nonempty(options?.image)) {
    return { status: 'unsupported', reason: 'A GravixLayer template or snapshot fixes CPU and memory; drop templateId/image/snapshotId/sandboxId to boot the standard size template.' }
  }
  const templateId = sizeTemplateOf(config, profile.sizeClass)
  if (!templateId) {
    return { status: 'unknown', reason: 'No GravixLayer size template is set up for this standard shape.' }
  }
  return { status: 'supported', nativeOptions: { templateId } }
}

/**
 * No maximum: a runtime "runs until you stop it, or until a timeout you set expires"
 * (gravixlayer README 0.1.66, Runtimes), and the create `timeout` ("Seconds before the runtime is
 * stopped") is optional with no maximum stated
 * (https://docs.gravixlayer.ai/documentation/agentruntime/sandbox-management/create-sandbox).
 */
export const gravixlayerLifetime = { unbounded: true } as const

/**
 * One foreground command: runCommand in index.ts calls `Runtime.runCmd` (gravixlayer SDK 0.1.66,
 * POST runtime/{id}/commands/run over the SDK's own node:http/http2 transport, not undici fetch).
 * With a `timeout` the SDK holds the request for that deadline plus 30 s
 * (timeoutForGuestDeadline); GravixLayer documents no maximum for the deadline
 * (https://docs.gravixlayer.ai/documentation/agentruntime/command-execution/run-command).
 * Without one the server's default is 300 s, but the SDK's request timeout (GravixLayer
 * client DEFAULT_TIMEOUT_MS, 60 000, unless `timeout` is configured) ends the call at 60 s.
 */
export const gravixlayerCommandLimit: DeclaredCommandLimit = { unknown: true, defaultMs: 60_000 }

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const gravixlayerPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * What a snapshot keeps (`provider.snapshot.capabilities`); `create({ snapshotId })`
 * boots a new instance from one.
 *
 * Hot snapshots (the default) keep the whole rootfs, `/tmp` included,
 * and running processes. The source keeps running.
 */
export const gravixlayerSnapshotCapabilities: SnapshotCapabilities = { scope: 'rootfs', memory: true, destroysSource: false }

/**
 * The provider's declarations for a config, matching `gravixlayer(config)`:
 * `sizes`, `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider`
 * builds them, without the SDK.
 */
export function gravixlayerMetadata(config: GravixLayerConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly regions: RegionManager
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities; readonly commandLimit?: DeclaredCommandLimit }
  readonly snapshot?: { readonly capabilities: SnapshotCapabilities }
} {
  return {
    name: 'gravixlayer',
    sizes: createInstanceSizeManager(config, gravixlayerSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...gravixlayerLifetime, extendable: true }, pause: gravixlayerPauseCapabilities, commandLimit: gravixlayerCommandLimit },
    snapshot: { capabilities: gravixlayerSnapshotCapabilities },
  }
}
