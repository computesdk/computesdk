/**
 * What PandaStack declares (sizes, lifetime, command limit, pause) without any
 * network code. `index.ts` passes these to `defineProvider`; `pandastackMetadata`
 * is published as `@computesdk/pandastack/metadata` for callers that only need
 * to size or route.
 */

import { createInstanceSizeManager, lifetimeForPlan } from '@computesdk/provider'
import type {
  DeclaredCommandLimit,
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  PauseCapabilities,
} from '@computesdk/provider'

export interface PandaStackConfig {
  /** API key. Falls back to `PANDASTACK_API_KEY`. */
  apiKey?: string
  /** API URL. Falls back to `PANDASTACK_API`, then https://api.pandastack.ai. */
  apiUrl?: string
  /** Template when a create names none. Default `code-interpreter` (2 GiB; Python and Node). */
  template?: string
  /** Lifetime in ms when a create gives no `timeout`. Default 1 hour, the most the Free plan allows. */
  timeout?: number
  /** Your PandaStack plan: `free` (default), `pro` or `team`. Declares that plan's longest lifetime. */
  lifetimePlan?: string
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** Applied when neither the create nor the config gives a `timeout`; every plan takes it. */
export const PANDASTACK_DEFAULT_LIFETIME_MS = HOUR_MS

/**
 * The longest lifetime by plan: `max_ttl_seconds` of each tier in
 * https://api.pandastack.ai/v1/pricing. A longer `timeout` is sent as given and
 * PandaStack refuses it.
 */
const lifetime = {
  maxMs: HOUR_MS,
  defaultMs: PANDASTACK_DEFAULT_LIFETIME_MS,
  maxMsByPlan: { free: HOUR_MS, pro: 7 * DAY_MS, team: 30 * DAY_MS },
} as const

export const pandastackLifetime = (config: PandaStackConfig) => lifetimeForPlan('pandastack', lifetime, config.lifetimePlan)

/**
 * A command runs over a WebSocket, which has no time limit
 * (https://docs.pandastack.ai/docs/sandboxes/run-commands), and the adapter sets none.
 */
export const pandastackCommandLimit: DeclaredCommandLimit = { unbounded: true }

/**
 * Pause stops the vCPUs and keeps memory and programs
 * (https://docs.pandastack.ai/docs/sandboxes/lifecycle).
 */
export const pandastackPauseCapabilities: PauseCapabilities = { memory: true }

/**
 * CPU and memory belong to the template, and no public template is a standard
 * shape: each has 8 burstable vCPUs with 2 or 4 GiB of memory.
 */
export const pandastackSizes: InstanceSizeResolver<PandaStackConfig> = () => ({
  status: 'unsupported',
  reason: 'PandaStack sets CPU and memory per template (8 vCPUs with 2 or 4 GiB on the public ones); choose one with templateId.',
})

/** The provider's declarations, matching `pandastack(config)`, without the SDK. */
export function pandastackMetadata(config: PandaStackConfig = {}): {
  readonly name: string
  readonly sizes: InstanceSizeManager
  readonly sandbox: {
    readonly lifetime: LifetimeCapabilities
    readonly pause: PauseCapabilities
    readonly commandLimit: DeclaredCommandLimit
  }
} {
  return {
    name: 'pandastack',
    sizes: createInstanceSizeManager(config, pandastackSizes),
    sandbox: {
      lifetime: { ...pandastackLifetime(config), extendable: false },
      pause: pandastackPauseCapabilities,
      commandLimit: pandastackCommandLimit,
    },
  }
}
