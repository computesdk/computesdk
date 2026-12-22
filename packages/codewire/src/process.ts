/**
 * Command execution, streaming output, and interactive background processes
 * over `@codewire/sdk` (`SandboxCommands` / `CommandHandle`).
 */

import { CodewireError, TimeoutError } from '@codewire/sdk';
import type { CommandHandle, Sandbox, SandboxSessionState } from '@codewire/sdk';
import { escapeShellArg, lifetimeSeconds, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  ProcessHandle,
  ProcessStatus,
  RunCommandOptions,
  StartProcessOptions,
} from '@computesdk/provider';

export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

// SendSessionInput caps each RPC payload at 64 KiB; 24 KiB raw -> 32 KiB base64 + newline.
const STDIN_RAW_CHUNK_BYTES = 24 * 1024;
const DEFAULT_PROCESS_POLL_MS = 100;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const SETUP_RETRY_TIMEOUT_MS = 30_000;
const SETUP_RETRY_INTERVAL_MS = 500;

const textEncoder = new TextEncoder();

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGTERM: 15,
};

interface ProcessExit {
  stdout: string;
  stderr: string;
  exitCode: number;
  signal: string | null;
}

function isTerminalSessionState(state: SandboxSessionState): boolean {
  return (
    state === 'exited' ||
    state === 'stopped' ||
    state === 'failed' ||
    state === 'interrupted'
  );
}

function normalizeSignal(signal: string): string {
  const bare = signal.replace(/^SIG/i, '').toUpperCase();
  if (!/^[A-Z0-9]+$/.test(bare)) {
    throw new Error(`codewire: invalid signal ${signal}`);
  }
  return `SIG${bare}`;
}

function signalExitCode(signal: string): number {
  const num = SIGNAL_NUMBERS[signal];
  return num ? 128 + num : 143;
}

export function isCommandTimeoutError(
  error: unknown,
  timeoutMs: number | undefined,
  elapsedMs: number
): boolean {
  return (
    error instanceof TimeoutError ||
    (error instanceof CodewireError && error.status === 504) ||
    (error instanceof CodewireError &&
      error.status === 499 &&
      timeoutMs !== undefined &&
      elapsedMs >= timeoutMs)
  );
}

function safeCall<T>(fn: ((arg: T) => void) | undefined, arg: T): void {
  if (!fn) return;
  try {
    fn(arg);
  } catch {
    // A throwing user callback must not disrupt process tracking or output collection.
  }
}

/**
 * Wraps a command launched in a Codewire non-PTY durable session (`stdin: true`)
 * so `write()` and `closeStdin()` can deliver binary-safe, ordered stdin chunks
 * and a clean EOF over a per-process control FIFO while keeping stdout and
 * stderr separated.
 *
 * Each `write()` writes `<base64>\n` to `fifoPath`; `closeStdin()` writes
 * `.\n`, exiting the reader loop in strict FIFO order and closing the child's
 * stdin pipe cleanly.
 */
export function wrapCommandWithClosableStdin(command: string, fifoPath: string): string {
  const escaped = escapeShellArg(command);
  const fifoQ = escapeShellArg(fifoPath);
  return [
    `_c="${fifoQ}"`,
    'rm -f "$_c" && mkfifo "$_c" || exit 1',
    'exec 3<>"$_c"',
    '(while IFS= read -r _l; do [ "$_l" = "." ] && break; printf "%s" "$_l" | base64 -d; done) <&3 | sh -c "' +
      escaped +
      '"',
    '_rc=$?',
    'exec 3>&-',
    'rm -f "$_c"',
    'exit $_rc',
  ].join('; ');
}

function closedStdinCommand(command: string): string {
  return `exec sh -c "${escapeShellArg(command)}" </dev/null`;
}

function isSetupNotReadyError(error: unknown): boolean {
  return (
    error instanceof CodewireError &&
    error.status === 400 &&
    /setup is not ready/i.test(error.message)
  );
}

async function launchBackgroundSessionWithRetry(
  sandbox: Sandbox,
  command: string[],
  options: { cwd?: string; env?: Record<string, string> }
): Promise<CommandHandle> {
  const deadline = Date.now() + SETUP_RETRY_TIMEOUT_MS;
  while (true) {
    try {
      return await sandbox.commands.run(command, {
        background: true,
        cwd: options.cwd,
        env: options.env,
      });
    } catch (error) {
      if (isSetupNotReadyError(error) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, SETUP_RETRY_INTERVAL_MS));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Stream a command's stdout/stderr live through `@codewire/sdk`'s `StreamExec`
 * RPC (`sandbox.commands.run` with `onStdout`/`onStderr`).
 */
export async function streamCodewireCommand(
  sandbox: Sandbox,
  command: string,
  options: RunCommandOptions = {}
): Promise<CommandResult> {
  const startTime = Date.now();
  const durationMs = () => Date.now() - startTime;

  if (options.background) {
    const detached = `nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 </dev/null &`;
    const timeoutMs = options.timeout ?? DEFAULT_EXEC_TIMEOUT_MS;
    const timeoutSeconds = lifetimeSeconds(timeoutMs);
    const result = await sandbox.commands.run(['sh', '-c', detached], {
      cwd: options.cwd,
      env: options.env,
      timeout: timeoutSeconds,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: durationMs(),
    };
  }

  if (options.timeout !== undefined && options.timeout <= 0) {
    return { stdout: '', stderr: '', exitCode: TIMEOUT_EXIT_CODE, durationMs: durationMs() };
  }

  let stdout = '';
  let stderr = '';
  const onStdout = (chunk: string) => {
    stdout += chunk;
    safeCall(options.onStdout, chunk);
  };
  const onStderr = (chunk: string) => {
    stderr += chunk;
    safeCall(options.onStderr, chunk);
  };

  const timeoutSeconds =
    options.timeout !== undefined
      ? options.timeout / 1000
      : DEFAULT_EXEC_TIMEOUT_MS / 1000;

  try {
    const result = await sandbox.commands.run(['sh', '-c', command], {
      cwd: options.cwd,
      env: options.env,
      timeout: timeoutSeconds,
      onStdout,
      onStderr,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: durationMs(),
    };
  } catch (error) {
    if (isCommandTimeoutError(error, options.timeout, durationMs())) {
      return {
        stdout,
        stderr,
        exitCode: TIMEOUT_EXIT_CODE,
        durationMs: durationMs(),
      };
    }
    throw error;
  }
}

/**
 * Execute a command via `@codewire/sdk`: streams when `onStdout`/`onStderr`
 * callbacks are supplied, launches a durable session when `background: true`,
 * and otherwise uses unary `Exec`.
 */
export async function runCodewireCommand(
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions
): Promise<CommandResult> {
  if (options?.onStdout || options?.onStderr || options?.background) {
    return streamCodewireCommand(sandbox, command, options);
  }

  const startTime = Date.now();
  const durationMs = () => Date.now() - startTime;

  if (options?.timeout !== undefined && options.timeout <= 0) {
    return { stdout: '', stderr: '', exitCode: TIMEOUT_EXIT_CODE, durationMs: durationMs() };
  }

  const timeoutMs = options?.timeout ?? DEFAULT_EXEC_TIMEOUT_MS;
  const timeoutSeconds = lifetimeSeconds(timeoutMs);

  try {
    const result = await sandbox.commands.run(['sh', '-c', command], {
      cwd: options?.cwd,
      env: options?.env,
      timeout: timeoutSeconds,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: durationMs(),
    };
  } catch (error) {
    if (isCommandTimeoutError(error, timeoutMs, durationMs())) {
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: TIMEOUT_EXIT_CODE,
        durationMs: durationMs(),
      };
    }
    throw error;
  }
}

export class CodewireProcessHandle implements ProcessHandle {
  readonly runtime = 'native' as const;
  readonly pid: number | null = null;
  readonly jobId: string;

  private cursor = 0n;
  private stdout = '';
  private stderr = '';
  private exit?: ProcessExit;
  private killRequested = false;
  private stdinClosed = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly startedAt = Date.now();
  private readonly exited: Promise<ProcessExit>;

  constructor(
    private readonly sandbox: Sandbox,
    private readonly handle: CommandHandle,
    private readonly options: StartProcessOptions,
    private readonly stdinFifoPath?: string
  ) {
    this.jobId = handle.sessionId;
    this.exited = this.pollUntilExit().then((exit) => {
      this.exit = exit;
      safeCall(this.options.onExit, { exitCode: exit.exitCode, signal: exit.signal });
      return exit;
    });
  }

  private async drainOutput(): Promise<void> {
    while (true) {
      const page = await this.handle.readOutput({
        offset: this.cursor,
        allowHistoryGap: true,
      });
      for (const chunk of page.chunks) {
        if (chunk.stream === 'stderr') {
          this.stderr += chunk.text;
          safeCall(this.options.onStderr, chunk.text);
        } else {
          this.stdout += chunk.text;
          safeCall(this.options.onStdout, chunk.text);
        }
      }
      const advanced = page.nextOffset > this.cursor;
      this.cursor = page.nextOffset;
      if (!advanced || page.chunks.length === 0 || page.eof) {
        return;
      }
    }
  }

  private async pollUntilExit(): Promise<ProcessExit> {
    const pollMs = Math.max(25, this.options.pollIntervalMs ?? DEFAULT_PROCESS_POLL_MS);
    let consecutiveErrors = 0;

    while (true) {
      try {
        await this.drainOutput();
        const session = await this.handle.status();
        consecutiveErrors = 0;

        if (isTerminalSessionState(session.state)) {
          await this.drainOutput().catch(() => {});
          const signal =
            session.state === 'interrupted'
              ? 'SIGINT'
              : session.state === 'stopped' || this.killRequested
                ? 'SIGTERM'
                : null;

          let exitCode: number;
          if (typeof session.exitCode === 'number') {
            exitCode =
              this.killRequested && session.exitCode === 0
                ? signalExitCode(signal ?? 'SIGTERM')
                : session.exitCode;
          } else if (signal) {
            exitCode = signalExitCode(signal);
          } else {
            exitCode = session.state === 'exited' ? 0 : 1;
          }

          return {
            stdout: this.stdout,
            stderr: this.stderr,
            exitCode,
            signal,
          };
        }
      } catch (error) {
        if (error instanceof CodewireError && error.status === 404) {
          const signal = this.killRequested ? 'SIGTERM' : null;
          return {
            stdout: this.stdout,
            stderr: this.stderr,
            exitCode: signal ? signalExitCode(signal) : -1,
            signal,
          };
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          const message = error instanceof Error ? error.message : String(error);
          const sep = this.stderr && !this.stderr.endsWith('\n') ? '\n' : '';
          return {
            stdout: this.stdout,
            stderr: `${this.stderr}${sep}${message}`,
            exitCode: -1,
            signal: this.killRequested ? 'SIGTERM' : null,
          };
        }
      }

      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  private async sendFifoLine(line: string): Promise<void> {
    if (!this.stdinFifoPath) {
      throw new Error(`codewire: process ${this.jobId} has no stdin FIFO`);
    }
    const fifoQ = escapeShellArg(this.stdinFifoPath);
    const payload = escapeShellArg(line);
    const cmd = [
      `_c="${fifoQ}"`,
      '_i=0; while [ ! -p "$_c" ] && [ "$_i" -lt 100 ]; do sleep 0.05; _i=$((_i + 1)); done',
      '[ -p "$_c" ] || exit 1',
      `printf '%s\\n' "${payload}" >"$_c"`,
    ].join('; ');
    const res = await this.sandbox.commands.run(['sh', '-c', cmd], { timeout: 15 });
    if (res.exitCode !== 0) {
      throw new Error(`codewire: failed to write stdin to process ${this.jobId}`);
    }
  }

  async write(data: string | Uint8Array): Promise<void> {
    if (!this.options.stdin) {
      throw new Error(`codewire: process ${this.jobId} was not started with stdin: true`);
    }
    if (this.exit) {
      throw new Error(`codewire: process ${this.jobId} has exited`);
    }
    if (this.stdinClosed) {
      throw new Error(`codewire: process ${this.jobId} stdin is closed`);
    }

    const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
    if (bytes.byteLength === 0) return;

    const sendTask = this.writeQueue.then(async () => {
      for (let offset = 0; offset < bytes.byteLength; offset += STDIN_RAW_CHUNK_BYTES) {
        const slice = bytes.subarray(
          offset,
          Math.min(offset + STDIN_RAW_CHUNK_BYTES, bytes.byteLength)
        );
        const encoded = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64');
        await this.sendFifoLine(encoded);
      }
    });
    this.writeQueue = sendTask.catch(() => {});
    return sendTask;
  }

  async closeStdin(): Promise<void> {
    if (!this.options.stdin || this.exit || this.stdinClosed) return;
    this.stdinClosed = true;

    const closeTask = this.writeQueue.then(async () => {
      if (this.exit) return;
      try {
        await this.sendFifoLine('.');
      } catch {
        // Process may already have exited before EOF sentinel arrived.
      }
    });
    this.writeQueue = closeTask.catch(() => {});
    return closeTask;
  }

  async status(): Promise<ProcessStatus> {
    if (this.exit) {
      return {
        status: 'exited',
        exitCode: this.exit.exitCode,
        signal: this.exit.signal,
        stdout: this.exit.stdout,
        stderr: this.exit.stderr,
      };
    }
    return {
      status: 'running',
      exitCode: null,
      signal: null,
      stdout: this.stdout,
      stderr: this.stderr,
    };
  }

  async wait(
    options?: { timeout?: number }
  ): Promise<CommandResult & { signal: string | null }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exit = await (options?.timeout === undefined
        ? this.exited
        : Promise.race([
            this.exited,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      `codewire: process ${this.jobId} did not exit within ${options.timeout}ms`
                    )
                  ),
                options.timeout
              );
            }),
          ]));
      return { ...exit, durationMs: Date.now() - this.startedAt };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Terminate the durable session on the server.
   *
   * Note: `@codewire/sdk`'s `CommandHandle.kill()` stops the session with
   * server-side termination (`SIGTERM`) semantics and does not accept an
   * arbitrary POSIX signal. The `signal` parameter is validated for callers
   * but is advisory; the exit status reflects the actual server termination
   * (`SIGTERM`) rather than echoing an unhonored signal.
   */
  async kill(signal = 'SIGTERM'): Promise<void> {
    if (this.exit) return;
    normalizeSignal(signal);
    this.killRequested = true;
    await this.handle.kill();
  }
}

/**
 * Start a durable interactive background process over Codewire's
 * `EnvironmentSessionService` (`sandbox.commands.run(..., { background: true })`).
 */
export async function startCodewireProcess(
  sandbox: Sandbox,
  command: string,
  options: StartProcessOptions = {}
): Promise<ProcessHandle> {
  const stdinFifoPath = options.stdin
    ? `/tmp/.cw-in-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    : undefined;
  const script = stdinFifoPath
    ? wrapCommandWithClosableStdin(command, stdinFifoPath)
    : closedStdinCommand(command);

  const handle = await launchBackgroundSessionWithRetry(
    sandbox,
    ['sh', '-c', script],
    {
      cwd: options.cwd,
      env: options.env,
    }
  );

  return new CodewireProcessHandle(sandbox, handle, options, stdinFifoPath);
}
