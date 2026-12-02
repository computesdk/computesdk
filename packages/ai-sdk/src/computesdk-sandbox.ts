import type {
  HarnessV1NetworkSandboxSession,
  HarnessV1SandboxSessionCreateOptions,
  HarnessV1SandboxSessionResumeOptions,
} from '@ai-sdk/harness';
import type { Experimental_SandboxSession as SandboxSession } from '@ai-sdk/provider-utils';
import { platform, type InstanceInterface, type PlatformConfig, type PlatformCreateOptions } from 'computesdk';
import { ComputeSDKNetworkSandboxSession } from './computesdk-network-sandbox-session';
import { ComputeSDKSandboxSession } from './computesdk-sandbox-session';

type Prettify<T> = { [K in keyof T]: T[K] } & {};

/** How to reach the ComputeSDK platform. Every field falls back to the `computesdk` package's environment variables. */
export type ComputeSDKConnectionSettings = Pick<PlatformConfig, 'apiKey' | 'baseUrl' | 'org' | 'allowUntrustedHost' | 'fetch'>;

export type ComputeSDKSessionSettings = ComputeSDKConnectionSettings & {
  /** Ports the harness may reach through `getPortEndpoint`. */
  ports?: ReadonlyArray<number>;
};

export type ComputeSDKNetworkSandboxSessionCreateOptions = Prettify<
  HarnessV1SandboxSessionCreateOptions<
    ComputeSDKSessionSettings & {
      /** Sandbox create options: `size`, `providerOrder`, `maxPrice`, `envs`, `timeout`, `templateId`, ... */
      create?: Omit<PlatformCreateOptions, 'signal'>;
    }
  >
>;

export type ComputeSDKNetworkSandboxSessionResumeOptions = Prettify<
  HarnessV1SandboxSessionResumeOptions<ComputeSDKSessionSettings>
>;

/**
 * Creates a ComputeSDK sandbox and wraps it as a harness network sandbox
 * session. Pass `sandboxId` to attach to an existing sandbox instead.
 */
export async function createComputeSDKNetworkSandboxSession(
  options: ComputeSDKNetworkSandboxSessionCreateOptions = {},
): Promise<HarnessV1NetworkSandboxSession> {
  const { template, abortSignal, sandboxId, create, ports, ...connection } = options;
  abortSignal?.throwIfAborted();
  if (sandboxId !== undefined) {
    return resumeComputeSDKNetworkSandboxSession({ ...connection, sandboxId, abortSignal, ports });
  }
  const provider = platform(connection);
  const sandbox = await provider.instances.create({
    ...create,
    ...(abortSignal !== undefined ? { signal: abortSignal } : {}),
  });
  try {
    const session = await toNetworkSession(sandbox, { ports, ownsLifecycle: true });
    await template?.prepare({ session: session.restricted(), abortSignal });
    return session;
  } catch (error) {
    await sandbox.destroy().catch(() => {});
    throw error;
  }
}

/** Reattaches to a running ComputeSDK sandbox by its ID. */
export async function resumeComputeSDKNetworkSandboxSession(
  options: ComputeSDKNetworkSandboxSessionResumeOptions,
): Promise<HarnessV1NetworkSandboxSession> {
  const { sandboxId, abortSignal, ports, ...connection } = options;
  abortSignal?.throwIfAborted();
  const sandbox = await platform(connection).instances.getById(sandboxId);
  if (sandbox == null) {
    throw new Error(`ComputeSDK sandbox ${sandboxId} was not found or is no longer running.`);
  }
  return toNetworkSession(sandbox, { ports, ownsLifecycle: true });
}

/** Wraps a sandbox from the `computesdk` package as a plain sandbox session. */
export function createComputeSDKSandboxSessionFromNativeSandbox(sandbox: InstanceInterface): SandboxSession {
  return new ComputeSDKSandboxSession(sandbox);
}

/**
 * Wraps a sandbox from the `computesdk` package as a network sandbox session.
 * The caller keeps ownership: the session's `stop()` and `destroy()` leave the
 * sandbox running.
 */
export async function createComputeSDKNetworkSandboxSessionFromNativeSandbox(
  sandbox: InstanceInterface,
  options: { ports?: ReadonlyArray<number> } = {},
): Promise<HarnessV1NetworkSandboxSession> {
  return toNetworkSession(sandbox, { ports: options.ports, ownsLifecycle: false });
}

async function toNetworkSession(
  sandbox: InstanceInterface,
  options: { ports?: ReadonlyArray<number>; ownsLifecycle: boolean },
): Promise<ComputeSDKNetworkSandboxSession> {
  const pwd = await sandbox.runCommand('pwd');
  const defaultWorkingDirectory = pwd.exitCode === 0 && pwd.stdout.trim() ? pwd.stdout.trim() : '/';
  return new ComputeSDKNetworkSandboxSession({ sandbox, defaultWorkingDirectory, ...options });
}
