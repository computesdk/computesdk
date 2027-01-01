import { performance } from 'node:perf_hooks';
import type {
  CommandResult,
  ProcessHandle,
  ProcessStatus,
  RunCommandOptions,
  StartProcessOptions,
} from '@computesdk/provider';
import type { Job, JobAttachment, Sandbox } from 'microsandbox';

const TIMEOUT_EXIT_CODE = 124;

/** JobAttachment.writeStdin admits at most 16 KiB per call. */
const JOB_STDIN_CHUNK_BYTES = 16 * 1024;

const SIGNAL_NUMBERS: Record<string, number> = {
  HUP: 1,
  INT: 2,
  QUIT: 3,
  ABRT: 6,
  KILL: 9,
  USR1: 10,
  USR2: 12,
  PIPE: 13,
  TERM: 15,
};

interface ExecBuilderLike {
  args(args: string[]): this;
  cwd(cwd: string): this;
  envs(env: Record<string, string>): this;
  timeoutMilliseconds(ms: number): this;
  stdinNull?(): this;
}

function shellSingleQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function backgroundScript(command: string): string {
  return `nohup /bin/sh -c ${shellSingleQuote(command)} >/dev/null 2>&1 &`;
}

function configureExec<T extends ExecBuilderLike>(
  builder: T,
  script: string,
  options?: { cwd?: string; env?: Record<string, string>; timeout?: number },
  includeTimeout = true,
): T {
  let configured = builder.args(['-c', script]);
  if (options?.cwd) configured = configured.cwd(options.cwd);
  if (options?.env && Object.keys(options.env).length > 0) configured = configured.envs(options.env);
  if (includeTimeout && options?.timeout) configured = configured.timeoutMilliseconds(options.timeout);
  return configured;
}

function parseSignal(signal: string): { name: string; num: number } {
  const short = signal.replace(/^SIG/i, '').toUpperCase();
  const num = SIGNAL_NUMBERS[short];
  if (!num) throw new Error(`microsandbox: invalid signal ${signal}`);
  return { name: `SIG${short}`, num };
}

function isExecTimeout(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: string }).code === 'execTimeout';
}

/**
 * Execute a shell command directly through `execWith` on both local and cloud
 * sandboxes.
 */
export async function runMicrosandboxCommand(
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = performance.now();
  const script = options?.background ? backgroundScript(command) : command;
  try {
    const output = await sandbox.execWith('/bin/sh', (builder) =>
      configureExec(builder, script, options, true),
    );
    return {
      stdout: output.stdout(),
      stderr: output.stderr(),
      exitCode: output.code,
      durationMs: performance.now() - startedAt,
    };
  } catch (error) {
    if (isExecTimeout(error)) {
      return {
        stdout: '',
        stderr: '',
        exitCode: TIMEOUT_EXIT_CODE,
        durationMs: performance.now() - startedAt,
      };
    }
    throw error;
  }
}

/**
 * Stream stdout/stderr live over `execStreamWith`.
 */
export async function streamMicrosandboxCommand(
  sandbox: Sandbox,
  command: string,
  options: RunCommandOptions,
): Promise<CommandResult> {
  if (options.background) return runMicrosandboxCommand(sandbox, command, options);

  const startedAt = performance.now();
  const execution = await sandbox.execStreamWith('/bin/sh', (builder) =>
    configureExec(builder, command, options, false),
  );
  const stdoutDecoder = new TextDecoder();
  const stderrDecoder = new TextDecoder();
  let stdout = '';
  let stderr = '';
  let exitCode = 1;
  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  if (options.timeout) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      void execution.kill().catch(() => {});
    }, options.timeout);
  }

  try {
    for await (const event of execution) {
      if (event.kind === 'stdout') {
        const chunk = stdoutDecoder.decode(event.data, { stream: true });
        stdout += chunk;
        if (chunk) options.onStdout?.(chunk);
      } else if (event.kind === 'stderr') {
        const chunk = stderrDecoder.decode(event.data, { stream: true });
        stderr += chunk;
        if (chunk) options.onStderr?.(chunk);
      } else if (event.kind === 'exited') {
        exitCode = event.code;
      }
    }
  } catch (error) {
    if (!timedOut) throw error;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }

  const stdoutTail = stdoutDecoder.decode();
  const stderrTail = stderrDecoder.decode();
  stdout += stdoutTail;
  stderr += stderrTail;
  if (stdoutTail) options.onStdout?.(stdoutTail);
  if (stderrTail) options.onStderr?.(stderrTail);

  return {
    stdout,
    stderr,
    exitCode: timedOut ? TIMEOUT_EXIT_CODE : exitCode,
    durationMs: performance.now() - startedAt,
  };
}

class MicrosandboxJobHandle implements ProcessHandle {
  readonly runtime = 'native' as const;
  readonly jobId: string;
  private currentPid: number | null;
  private stdout = '';
  private stderr = '';
  private sentSignal: string | null = null;
  private exitResult?: { exitCode: number; signal: string | null };
  private readonly startedAt = performance.now();
  private readonly settled: Promise<{ exitCode: number; signal: string | null }>;

  constructor(
    private readonly job: Job,
    private readonly attachment: JobAttachment | null,
    private readonly options: StartProcessOptions,
    initialPid: number | null,
  ) {
    this.jobId = job.id;
    this.currentPid = initialPid;
    this.settled = this.pump();
  }

  get pid(): number | null {
    return this.currentPid;
  }

  private async pump(): Promise<{ exitCode: number; signal: string | null }> {
    const outDecoder = new TextDecoder();
    const errDecoder = new TextDecoder();
    let exitCode: number | null = null;
    const emit = (source: string, data: Uint8Array) => {
      if (source === 'stdout' || source === 'output') {
        const text = outDecoder.decode(data, { stream: true });
        this.stdout += text;
        if (text) this.options.onStdout?.(text);
      } else if (source === 'stderr') {
        const text = errDecoder.decode(data, { stream: true });
        this.stderr += text;
        if (text) this.options.onStderr?.(text);
      }
    };

    try {
      if (this.attachment) {
        for await (const event of this.attachment) {
          if (event.type === 'output') {
            emit(event.value.source, event.value.data);
          } else if (event.type === 'completed') {
            this.currentPid = event.value.pid ?? this.currentPid;
            exitCode = event.value.timedOut ? TIMEOUT_EXIT_CODE : (event.value.exitCode ?? -1);
            break;
          }
        }
      } else {
        for (const entry of await this.job.logs()) emit(entry.source, entry.data);
      }
    } catch {
      // Fall back to job.wait() below if the attachment ended early.
    } finally {
      const outTail = outDecoder.decode();
      const errTail = errDecoder.decode();
      if (outTail) {
        this.stdout += outTail;
        this.options.onStdout?.(outTail);
      }
      if (errTail) {
        this.stderr += errTail;
        this.options.onStderr?.(errTail);
      }
    }

    if (exitCode === null) {
      try {
        const exit = await this.job.wait();
        exitCode = exit.timedOut ? TIMEOUT_EXIT_CODE : exit.code;
      } catch {
        exitCode = -1;
      }
    }

    const result = { exitCode, signal: this.sentSignal };
    this.exitResult = result;
    try {
      this.options.onExit?.(result);
    } catch {
      // A throwing callback must not alter the process outcome.
    }
    return result;
  }

  async write(data: string | Uint8Array): Promise<void> {
    if (!this.options.stdin) {
      throw new Error(`microsandbox: process ${this.jobId} was not started with stdin: true`);
    }
    if (this.exitResult || !this.attachment) {
      throw new Error(`microsandbox: process ${this.jobId} has exited`);
    }
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    for (let offset = 0; offset < bytes.byteLength; offset += JOB_STDIN_CHUNK_BYTES) {
      await this.attachment.writeStdin(bytes.subarray(offset, offset + JOB_STDIN_CHUNK_BYTES));
    }
  }

  async closeStdin(): Promise<void> {
    if (!this.options.stdin || this.exitResult) return;
    await this.job.eof();
  }

  async status(): Promise<ProcessStatus> {
    if (this.exitResult) {
      return {
        status: 'exited',
        exitCode: this.exitResult.exitCode,
        signal: this.exitResult.signal,
        stdout: this.stdout,
        stderr: this.stderr,
      };
    }
    const info = await this.job.inspect();
    this.currentPid = info.pid ?? this.currentPid;
    const exited = info.state !== 'running' && info.state !== 'starting';
    return {
      status: exited ? 'exited' : 'running',
      exitCode: exited ? (info.timedOut ? TIMEOUT_EXIT_CODE : info.exitCode) : null,
      signal: exited ? this.sentSignal : null,
      stdout: this.stdout,
      stderr: this.stderr,
    };
  }

  async wait(options?: { timeout?: number }): Promise<CommandResult & { signal: string | null }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exit = await (options?.timeout === undefined
        ? this.settled
        : Promise.race([
            this.settled,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(`microsandbox: process ${this.jobId} did not exit within ${options.timeout}ms`),
                  ),
                options.timeout,
              );
            }),
          ]));
      return {
        stdout: this.stdout,
        stderr: this.stderr,
        exitCode: exit.exitCode,
        signal: exit.signal,
        durationMs: performance.now() - this.startedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async kill(signal = 'SIGTERM'): Promise<void> {
    if (this.exitResult) return;
    const { name, num } = parseSignal(signal);
    const previous = this.sentSignal;
    this.sentSignal = name;
    try {
      await this.job.signal(num);
    } catch (error) {
      if (!this.exitResult) this.sentSignal = previous;
      throw error;
    }
  }
}

/** Max bytes replayed when attaching to a newly launched Job so early output is not missed. */
const JOB_REPLAY_BYTES = 1024 * 1024;

/**
 * Start a runtime-owned detached process over the 0.8.x Job + JobAttachment API
 * (supported on local sandboxes).
 */
export async function startMicrosandboxProcess(
  sandbox: Sandbox,
  command: string,
  options: StartProcessOptions = {},
): Promise<ProcessHandle> {
  const job = await sandbox.execDetachedWith('/bin/sh', (builder) => {
    let configured = configureExec(builder, command, options, false);
    if (!options.stdin) configured = configured.stdinNull();
    return configured;
  });
  const [info, attachment] = await Promise.all([
    job.inspect(),
    job
      .attachWith((builder) => {
        let configured = builder.replayRecent(JOB_REPLAY_BYTES);
        if (!options.stdin) configured = configured.readOnly(true);
        return configured;
      })
      .catch(async (error: unknown) => {
        // A very fast command can exit before attachWith subscribes.
        const current = await job.inspect().catch(() => null);
        if (current && current.state !== 'running' && current.state !== 'starting') {
          return null;
        }
        throw error;
      }),
  ]);
  return new MicrosandboxJobHandle(job, attachment, options, info.pid);
}
