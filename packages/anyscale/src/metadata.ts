/**
 * What Anyscale declares, without the gRPC client. `index.ts` passes these to `defineProvider`;
 * `anyscaleMetadata` is published as `@computesdk/anyscale/metadata` for callers that only route.
 */
import type { DeclaredCommandLimit, LifetimeCapabilities } from '@computesdk/provider';
export interface AnyscaleConfig {
  /** Sandbox token from `anyscale sandbox token create`; defaults to ANYSCALE_SANDBOX_TOKEN. */
  token?: string;
  /** The cell's sandbox gateway as host:port, always over TLS; defaults to ANYSCALE_SANDBOX_ENDPOINT. */
  endpoint?: string;
  /** Profile of the project's sandbox policy; defaults to ANYSCALE_SANDBOX_PROFILE, then `default`. */
  profile?: string;
  /** Sandbox lifetime in ms when a create passes no `timeout`; without either, the profile's. */
  timeout?: number;
  /** How long a create retries quota, capacity and transport refusals, in ms (default 30 000; 0 never). */
  createMaxWaitMs?: number;
  /** The most bytes one command's output or one file read may send (default 256 MiB). Past it, the call fails and its command is killed. */
  maxResponseBytes?: number;
}
/**
 * A profile's `timeouts.lifetime_s` is at most 86 400 s (`MAX_LIFETIME_S`, Anyscale's policy validation).
 * The gateway lowers a longer request to the profile's lifetime, so the adapter refuses such a create.
 */
export const anyscaleLifetime = { maxMs: 86_400_000 } as const;
/**
 * One exec ends at the profile's `timeouts.exec_max_s`, which the policy caps at its lifetime
 * (at most 86 400 s); an untimed command runs until that limit, which the API doesn't report.
 */
export const anyscaleCommandLimit = { maxMs: 86_400_000 } as const;
/**
 * Overlapping `runCommand` calls run side by side: each is its own Exec stream and its own process in the sandbox.
 * Seen December 30, 2026: the live suite's two overlapping 4 s commands finished in 4.3 s.
 */
export const anyscaleConcurrentCommands = true;
/** The provider's declarations, matching `anyscale(config)`, without loading the gRPC client. */
export function anyscaleMetadata(_config: AnyscaleConfig = {}): {
  readonly name: string;
  readonly sandbox: { readonly lifetime: LifetimeCapabilities; readonly commandLimit: DeclaredCommandLimit; readonly concurrentCommands: true };
} {
  return {
    name: 'anyscale',
    sandbox: { lifetime: { ...anyscaleLifetime, extendable: false }, commandLimit: anyscaleCommandLimit, concurrentCommands: anyscaleConcurrentCommands },
  };
}
