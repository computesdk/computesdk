import type { HarnessV1NetworkSandboxSession, HarnessV1PortEndpoint } from '@ai-sdk/harness';
import type { Experimental_SandboxSession as SandboxSession } from '@ai-sdk/provider-utils';
import type { InstanceInterface } from 'computesdk';
import { ComputeSDKSandboxSession } from './computesdk-sandbox-session';

/**
 * A ComputeSDK sandbox as a harness network sandbox session: the file and
 * process API plus preview URLs for exposed ports and lifecycle control.
 *
 * ComputeSDK sandboxes have no stopped state, so `stop()` and `destroy()` both
 * delete the sandbox. Sessions built around a sandbox the caller already owns
 * leave its lifecycle alone.
 */
export class ComputeSDKNetworkSandboxSession
  extends ComputeSDKSandboxSession
  implements HarnessV1NetworkSandboxSession
{
  readonly id: string;
  readonly defaultWorkingDirectory: string;
  readonly #native: InstanceInterface;
  private exposedPorts: ReadonlyArray<number>;
  private readonly ownsLifecycle: boolean;
  private stopped?: Promise<void>;

  constructor(input: {
    sandbox: InstanceInterface;
    defaultWorkingDirectory: string;
    ports?: ReadonlyArray<number>;
    ownsLifecycle?: boolean;
  }) {
    super(input.sandbox);
    this.#native = input.sandbox;
    this.id = input.sandbox.instanceId;
    this.defaultWorkingDirectory = input.defaultWorkingDirectory;
    this.exposedPorts = [...(input.ports ?? [])];
    this.ownsLifecycle = input.ownsLifecycle ?? true;
  }

  /** The underlying ComputeSDK sandbox. */
  get computeSandbox(): InstanceInterface {
    return this.#native;
  }

  get ports(): ReadonlyArray<number> {
    return this.exposedPorts;
  }

  setPorts = async (ports: ReadonlyArray<number>): Promise<void> => {
    this.exposedPorts = [...ports];
  };

  restricted(): SandboxSession {
    return new ComputeSDKSandboxSession(this.#native);
  }

  getPortEndpoint = async (options: {
    port: number;
    protocol?: 'http' | 'https' | 'ws';
  }): Promise<HarnessV1PortEndpoint> => {
    const url = new URL(await this.#native.getUrl({ port: options.port }));
    if (options.protocol === 'ws') {
      url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    } else if (options.protocol === 'http' || options.protocol === 'https') {
      url.protocol = `${options.protocol}:`;
    }
    return { url: url.toString() };
  };

  /** @deprecated Use `getPortEndpoint` instead. */
  getPortUrl = async (options: { port: number; protocol?: 'http' | 'https' | 'ws' }): Promise<string> => {
    return (await this.getPortEndpoint(options)).url;
  };

  stop = async (): Promise<void> => {
    if (!this.ownsLifecycle) return;
    this.stopped ??= this.#native.destroy();
    await this.stopped;
  };

  destroy = async (): Promise<void> => {
    await this.stop();
  };
}
