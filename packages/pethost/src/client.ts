import { Sandboxes, SandboxesError } from 'pethost/sandboxes';
import type { ErrorCode, Sandbox, SandboxSettingsInput, Size } from 'pethost/sandboxes';

export interface PethostConfig {
  /** API token. Falls back to PETHOST_TOKEN. */
  token?: string;
  /**
   * The workspace of sandboxes, by id or name. Needed only when the token's account has several.
   * Falls back to PETHOST_WORKSPACE.
   */
  workspace?: string;
  /** API address. Falls back to PETHOST_URL, then https://console.pethost.dev. */
  baseUrl?: string;
  /** Template a sandbox starts from when create names none. Default: Pethost's `base`. */
  template?: string;
  /** Size of new sandboxes: SMALL, DEFAULT, LARGE or XLARGE. Default: the template's (DEFAULT for `base`). */
  size?: Size;
  /**
   * Deletes a sandbox once it has been idle this many milliseconds (lifecycle.deleteAfterIdleSeconds,
   * rounded up to a second). Pethost puts no cap on a sandbox's life, so this counts idle time.
   */
  timeout?: number;
  /** Native settings for every create: lifecycle, egress, ingress, environment. */
  settings?: SandboxSettingsInput;
}

/** A sandbox as the provider holds it. */
export interface PethostSandbox {
  /** The client that made or found it: it keeps the sandbox's runtime connection. */
  readonly client: Sandboxes;
  readonly sandboxId: string;
  /** The sandbox's record as the call that returned it answered. */
  readonly record: Sandbox;
}

// One client per provider config, so runtime calls reuse the connection a create answered with.
const clients = new WeakMap<PethostConfig, Sandboxes>();

export function client(config: PethostConfig): Sandboxes {
  const cached = clients.get(config);
  if (cached) return cached;
  const token = config.token || process.env.PETHOST_TOKEN;
  if (!token) {
    throw new Error(
      'Missing Pethost API token. Pass pethost({ token }) or set PETHOST_TOKEN.\n' +
      'Create one in your workspace of sandboxes at https://console.pethost.dev: ' +
      'press Connect an agent, open TypeScript and press Create an API token.'
    );
  }
  const made = new Sandboxes({
    token,
    baseUrl: config.baseUrl || process.env.PETHOST_URL || undefined,
    workspace: config.workspace || process.env.PETHOST_WORKSPACE || undefined,
  });
  clients.set(config, made);
  return made;
}

export function isCode(error: unknown, ...codes: ErrorCode[]): boolean {
  return error instanceof SandboxesError && codes.includes(error.code);
}

/** Milliseconds as whole seconds, rounded up; undefined or 0 means none. */
export function seconds(ms: number | undefined, what: string): number | undefined {
  if (ms === undefined || ms === 0) return undefined;
  if (!Number.isFinite(ms) || ms < 0) throw new Error(`Pethost ${what} must be a non-negative number of milliseconds; 0 means none.`);
  return Math.ceil(ms / 1000);
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
