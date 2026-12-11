import type { CommandResult, ProcessInfo, SpawnProcessOptions } from '@mastra/core/workspace';
import { ProcessHandle, SandboxProcessManager } from '@mastra/core/workspace';
import type { ProcessHandle as NativeProcessHandle } from 'computesdk';
import type { ComputeSDKSandbox } from './sandbox';

const KILLED_EXIT_CODE = 137;

class ComputeSDKProcessHandle extends ProcessHandle {
  readonly pid: string;
  private native?: NativeProcessHandle;
  private readonly startTime = Date.now();
  private readonly pending: Array<['stdout' | 'stderr', string]> = [];
  private emitted = { stdout: 0, stderr: 0 };
  private _exitCode: number | undefined;
  private killed = false;
  private timedOut = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private result?: Promise<CommandResult>;

  constructor(pid: string, options: SpawnProcessOptions) {
    super(options);
    this.pid = pid;
  }

  attach(native: NativeProcessHandle, timeout: number | undefined): void {
    this.native = native;
    for (const [stream, chunk] of this.pending.splice(0)) this.deliver(stream, chunk);
    if (timeout !== undefined && timeout > 0) {
      this.timer = setTimeout(() => {
        this.timedOut = true;
        void this.kill();
      }, timeout);
    }
  }

  deliver(stream: 'stdout' | 'stderr', chunk: string): void {
    if (!this.native) {
      this.pending.push([stream, chunk]);
      return;
    }
    this.emitted[stream] += chunk.length;
    if (stream === 'stdout') this.emitStdout(chunk);
    else this.emitStderr(chunk);
  }

  /** Records an exit seen by the process watcher, so `list()` is right without a `wait()`. */
  markExited(exitCode: number | null): void {
    if (this._exitCode !== undefined) return;
    this._exitCode = this.killed ? KILLED_EXIT_CODE : (exitCode ?? KILLED_EXIT_CODE);
    clearTimeout(this.timer);
  }

  get exitCode(): number | undefined {
    return this._exitCode;
  }

  async wait(): Promise<CommandResult> {
    this.result ??= this.settle();
    return this.result;
  }

  private async settle(): Promise<CommandResult> {
    const native = this.native!;
    let exitCode: number;
    try {
      const result = await native.wait();
      // Callbacks can lag the final status; deliver whatever they missed.
      if (result.stdout.length > this.emitted.stdout) this.deliver('stdout', result.stdout.slice(this.emitted.stdout));
      if (result.stderr.length > this.emitted.stderr) this.deliver('stderr', result.stderr.slice(this.emitted.stderr));
      exitCode = this.killed ? KILLED_EXIT_CODE : result.exitCode;
    } catch (error) {
      if (!this.killed) throw error;
      exitCode = KILLED_EXIT_CODE;
    } finally {
      clearTimeout(this.timer);
    }
    this._exitCode = exitCode;
    return {
      success: exitCode === 0,
      exitCode,
      stdout: this.stdout,
      stderr: this.stderr,
      executionTimeMs: Date.now() - this.startTime,
      ...(this.killed && { killed: true }),
      ...(this.timedOut && { timedOut: true }),
    };
  }

  async kill(): Promise<boolean> {
    if (this._exitCode !== undefined || this.killed || !this.native) return false;
    this.killed = true;
    clearTimeout(this.timer);
    await this.native.kill('SIGKILL');
    return true;
  }

  async sendStdin(data: string): Promise<void> {
    if (this._exitCode !== undefined) {
      throw new Error(`[ComputeSDKSandbox] Cannot write to stdin: process ${this.pid} has exited`);
    }
    await this.native!.write(data);
  }

  async closeStdin(): Promise<void> {
    await this.native!.closeStdin();
  }
}

/** Background processes on a ComputeSDK sandbox, through its `startProcess` API. */
export class ComputeSDKProcessManager extends SandboxProcessManager<ComputeSDKSandbox> {
  private counter = 0;

  async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    // The base spawn wrapper has already merged the sandbox env into options.env.
    const env = Object.fromEntries(
      Object.entries(options.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const cwd = options.cwd ?? this.sandbox.workingDirectory;
    const pid = `computesdk-proc-${Date.now().toString(36)}-${(++this.counter).toString(36)}`;
    const handle = new ComputeSDKProcessHandle(pid, options);
    const native = await this.sandbox.instance.startProcess(command, {
      ...(cwd !== undefined && { cwd }),
      ...(Object.keys(env).length > 0 && { env }),
      stdin: options.stdinMode !== 'ignore',
      onStdout: chunk => handle.deliver('stdout', chunk),
      onStderr: chunk => handle.deliver('stderr', chunk),
      onExit: ({ exitCode }) => handle.markExited(exitCode),
    });
    handle.attach(native, options.timeout ?? this.sandbox.defaultTimeout);
    this._tracked.set(pid, handle);
    return handle;
  }

  async list(): Promise<ProcessInfo[]> {
    return [...this._tracked.values()].map(handle => ({
      pid: handle.pid,
      command: handle.command,
      running: handle.exitCode === undefined,
      ...(handle.exitCode !== undefined && { exitCode: handle.exitCode }),
    }));
  }

  async killAll(): Promise<void> {
    const running = [...this._tracked.values()].filter(handle => handle.exitCode === undefined);
    await Promise.all(running.map(handle => this.kill(handle.pid)));
  }
}
