/**
 * Command execution, streaming output, and interactive background processes
 * over `@codewire/sdk` (`SandboxCommands` / `CommandHandle`).
 */

import { CodewireError, TimeoutError } from '@codewire/sdk';
import type { CommandHandle, Sandbox, SandboxSessionState } from '@codewire/sdk';
import { escapeShellArg, runCommandViaShell, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type {
  CommandResult,
  ProcessHandle,
  ProcessStatus,
  RunCommandOptions,
  StartProcessOptions,
} from '@computesdk/provider';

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

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof TimeoutError ||
    (error instanceof CodewireError && error.status === 504)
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
 * The longest timeout one unary `Exec` may carry. `@codewire/sdk` sends anything
 * longer (and the SDK has no way to send "no timeout" that survives its 30 s/120 s
 * transport default) over `StreamExec`, which carries no server-side timeout, so
 * the command would only be cut off client-side (`UNARY_EXEC_MAX_TIMEOUT_SECONDS`
 * in @codewire/sdk dist/esm/exec.js: Cloudflare's proxy aborts silent unary calls).
 */
export const UNARY_EXEC_MAX_TIMEOUT_MS = 60_000;

/** One exec request, as the unary RPC or the shell tier's helper commands need it. */
export type CodewireExec = (
  command: string,
  options: { cwd?: string; env?: Record<string, string>; timeoutSeconds: number }
) => Promise<CommandResult>;

/**
 * Run a foreground command. A command with a timeout of at most 60 s and no
 * output callbacks is one unary `Exec`, which the server kills at the timeout
 * (mapped to exit 124). Everything else (no timeout, a longer timeout, live
 * output) runs as a shell job through `runCommandViaShell`, so nothing cuts an
 * unlimited command short and a given timeout kills the job in the sandbox.
 */
export async function runForegroundCommand(
  exec: CodewireExec,
  command: string,
  options: RunCommandOptions = {}
): Promise<CommandResult> {
  const startTime = Date.now();
  if (options.timeout !== undefined && options.timeout <= 0) {
    return { stdout: '', stderr: '', exitCode: TIMEOUT_EXIT_CODE, durationMs: 0 };
  }
  const unary = (cmd: string, opts: RunCommandOptions | undefined, timeoutMs: number) =>
    exec(cmd, {
      cwd: opts?.cwd,
      env: opts?.env,
      timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
    }).catch((error: unknown): CommandResult => {
      if (isTimeoutError(error)) {
        return {
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          exitCode: TIMEOUT_EXIT_CODE,
          durationMs: Date.now() - startTime,
        };
      }
      throw error;
    });

  if (
    options.timeout !== undefined &&
    options.timeout <= UNARY_EXEC_MAX_TIMEOUT_MS &&
    !options.onStdout &&
    !options.onStderr
  ) {
    const result = await unary(command, options, options.timeout);
    return { ...result, durationMs: Date.now() - startTime };
  }
  return runCommandViaShell(
    (cmd, opts) => unary(cmd, opts, Math.min(opts?.timeout ?? UNARY_EXEC_MAX_TIMEOUT_MS, UNARY_EXEC_MAX_TIMEOUT_MS)),
    command,
    options
  );
}

function sandboxExec(sandbox: Sandbox): CodewireExec {
  return async (command, { cwd, env, timeoutSeconds }) => {
    const startTime = Date.now();
    const result = await sandbox.commands.run(['sh', '-c', command], { cwd, env, timeout: timeoutSeconds });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: Date.now() - startTime,
    };
  };
}

/**
 * Run a command through a `Sandbox`: `background: true` launches it detached;
 * otherwise see `runForegroundCommand` (output callbacks get live output from
 * the shell tier).
 */
export async function streamCodewireCommand(
  sandbox: Sandbox,
  command: string,
  options: RunCommandOptions = {}
): Promise<CommandResult> {
  if (options.background) {
    const startTime = Date.now();
    const detached = `nohup sh -c "${escapeShellArg(command)}" >/dev/null 2>&1 </dev/null &`;
    // The launch returns at once; the detached command itself has no deadline.
    const result = await sandbox.commands.run(['sh', '-c', detached], {
      cwd: options.cwd,
      env: options.env,
      timeout: UNARY_EXEC_MAX_TIMEOUT_MS / 1000,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: Date.now() - startTime,
    };
  }
  return runForegroundCommand(sandboxExec(sandbox), command, options);
}

/** Execute a command via `@codewire/sdk`'s `SandboxCommands`. */
export async function runCodewireCommand(
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions
): Promise<CommandResult> {
  return streamCodewireCommand(sandbox, command, options);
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
