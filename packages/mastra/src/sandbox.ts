import type { MastraSandboxOptions, ProviderStatus, SandboxInfo, SandboxStartResult } from '@mastra/core/workspace';
import { MastraSandbox, SandboxNotReadyError } from '@mastra/core/workspace';
import { platform, type InstanceInterface, type PlatformConfig, type PlatformCreateOptions } from 'computesdk';
import { ComputeSDKProcessManager } from './process-manager';

const LOG_PREFIX = '[ComputeSDKSandbox]';

export interface ComputeSDKSandboxOptions
  extends Omit<MastraSandboxOptions, 'processes'>,
    Pick<PlatformConfig, 'apiKey' | 'baseUrl' | 'org' | 'allowUntrustedHost' | 'fetch'> {
  /** Workspace-level identifier. Defaults to a random ID. */
  id?: string;
  /** Attach to this running ComputeSDK sandbox instead of creating one. */
  sandboxId?: string;
  /** Sandbox create options: `size`, `providerOrder`, `maxPrice`, `envs`, `timeout`, `templateId`, ... */
  create?: Omit<PlatformCreateOptions, 'signal'>;
  /** Default command timeout in milliseconds. */
  timeout?: number;
  /** Replaces the default agent instructions. */
  instructions?: string;
}

/**
 * A Mastra workspace sandbox on ComputeSDK. `start()` creates a sandbox (or
 * attaches to `sandboxId`) on whichever provider the platform routes to;
 * commands and background processes run there.
 *
 * `stop()` releases this instance's processes but leaves the sandbox running,
 * so a later `start()` reconnects to it. `destroy()` deletes the sandbox.
 */
export class ComputeSDKSandbox extends MastraSandbox {
  readonly id: string;
  readonly name = 'ComputeSDKSandbox';
  readonly provider = 'computesdk';
  status: ProviderStatus = 'pending';
  declare readonly processes: ComputeSDKProcessManager;

  private readonly connection: PlatformConfig;
  private readonly createOptions?: Omit<PlatformCreateOptions, 'signal'>;
  private readonly timeoutMs?: number;
  private readonly instructionsOverride?: string;
  private _instance: InstanceInterface | null = null;
  private _sandboxId?: string;
  private _createdAt?: Date;

  constructor(options: ComputeSDKSandboxOptions = {}) {
    const { id, sandboxId, create, timeout, instructions, apiKey, baseUrl, org, allowUntrustedHost, fetch, ...base } =
      options;
    super({ ...base, name: 'ComputeSDKSandbox', processes: new ComputeSDKProcessManager() });
    this.id = id ?? `mastra-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this._sandboxId = sandboxId;
    this.createOptions = create;
    this.timeoutMs = timeout;
    this.instructionsOverride = instructions;
    this.connection = { apiKey, baseUrl, org, allowUntrustedHost, fetch };
  }

  /** The underlying `computesdk` sandbox. Throws if the sandbox has not been started. */
  get instance(): InstanceInterface {
    if (!this._instance) throw new SandboxNotReadyError(this.id);
    return this._instance;
  }

  /** The ComputeSDK sandbox ID, once one has been created or attached. */
  get sandboxId(): string | undefined {
    return this._sandboxId;
  }

  /** Default command timeout in milliseconds, if configured. */
  get defaultTimeout(): number | undefined {
    return this.timeoutMs;
  }

  async start(): Promise<SandboxStartResult> {
    if (this._instance) return { outcome: 'connected' };
    const provider = platform(this.connection);
    if (this._sandboxId) {
      const existing = await provider.instances.getById(this._sandboxId);
      if (!existing) {
        throw new Error(`${LOG_PREFIX} Sandbox ${this._sandboxId} was not found or is no longer running.`);
      }
      this._instance = existing;
      this._createdAt ??= new Date();
      return { outcome: 'connected' };
    }
    const created = await provider.instances.create(this.createOptions);
    this._instance = created;
    this._sandboxId = created.instanceId;
    this._createdAt = new Date();
    this.logger.debug(`${LOG_PREFIX} Sandbox created`, { id: this.id, sandboxId: created.instanceId, provider: created.provider });
    return { outcome: 'created' };
  }

  async stop(): Promise<void> {
    await this.killTrackedProcesses();
    this._instance = null;
  }

  async destroy(): Promise<void> {
    await this.killTrackedProcesses();
    const instance = this._instance;
    this._instance = null;
    if (instance) {
      await instance.destroy();
    } else if (this._sandboxId) {
      await platform(this.connection).instances.destroy(this._sandboxId);
    }
    this._sandboxId = undefined;
  }

  async getInfo(): Promise<SandboxInfo> {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: this._createdAt ?? new Date(),
      metadata: {
        ...(this._sandboxId && { sandboxId: this._sandboxId }),
        ...(this._instance && { computeProvider: this._instance.provider }),
      },
    };
  }

  getInstructions(): string {
    if (this.instructionsOverride !== undefined) return this.instructionsOverride;
    return [
      'Commands run in a remote Linux sandbox provided by ComputeSDK, through a POSIX shell.',
      this.workingDirectory ? `The working directory is ${this.workingDirectory}.` : '',
      'Files written by one command are visible to later commands.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  private async killTrackedProcesses(): Promise<void> {
    await this.processes.killAll().catch(error => {
      this.logger.warn(`${LOG_PREFIX} Failed to kill background processes`, { error });
    });
  }
}
