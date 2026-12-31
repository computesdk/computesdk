/**
 * Streaming command execution and interactive process management over MeDo
 * `sandbox-envd` Connect-RPC (`process.Process`).
 */

import type {
  CommandResult,
  ProcessHandle,
  ProcessStatus,
  RunCommandOptions,
  StartProcessOptions,
} from '@computesdk/provider';
import { EnvdClient, EnvdRPCError, type EnvdEndEvent, type EnvdProcessConfig } from './envd';

const TIMEOUT_EXIT_CODE = 124;

const SIGNALS: Record<string, { name: string; number: number }> = {
  hangup: { name: 'SIGHUP', number: 1 },
  interrupt: { name: 'SIGINT', number: 2 },
  quit: { name: 'SIGQUIT', number: 3 },
  aborted: { name: 'SIGABRT', number: 6 },
  killed: { name: 'SIGKILL', number: 9 },
  'user defined signal 1': { name: 'SIGUSR1', number: 10 },
  'user defined signal 2': { name: 'SIGUSR2', number: 12 },
  'broken pipe': { name: 'SIGPIPE', number: 13 },
  terminated: { name: 'SIGTERM', number: 15 },
};

const SIGNAL_NUMBERS: Record<string, number> = Object.fromEntries(
  Object.values(SIGNALS).map(({ name, number }) => [name, number])
);

const SIGNAL_BY_NUMBER: Record<number, string> = Object.fromEntries(
  Object.values(SIGNALS).map(({ name, number }) => [number, name])
);

export interface MedoExit {
  stdout: string;
  stderr: string;
  exitCode: number;
  signal: string | null;
}

/**
 * Builds a `ProcessConfig` that prefers `/bin/bash` (supporting bashisms like
 * `[[ ]]` and `set -o pipefail`) while seamlessly falling back to POSIX `/bin/sh`
 * on minimal OCI images (such as `alpine:3.20`) that lack `/bin/bash`.
 */
export function buildShellProcessConfig(
  command: string,
  options: { cwd?: string; env?: Record<string, string> } = {}
): EnvdProcessConfig {
  return {
    cmd: '/bin/sh',
    args: ['-c', 'if [ -x /bin/bash ]; then exec /bin/bash -c "$1"; else exec /bin/sh -c "$1"; fi', '_', command],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env && Object.keys(options.env).length > 0 ? { envs: options.env } : {}),
  };
}

function parseSignalExit(end: EnvdEndEvent, sentSignal: string | null): { exitCode: number; signal: string | null } {
  const match = /^signal: (.+)$/.exec(end.error ?? '') ?? /^signal: (.+)$/.exec(end.status ?? '');
  if (match) {
    const known = SIGNALS[match[1]];
    const sig = known?.name ?? sentSignal ?? match[1];
    const num = known?.number ?? SIGNAL_NUMBERS[sig];
    return { exitCode: num ? 128 + num : -1, signal: sig };
  }
  const code = end.exitCode ?? 0;
  // POSIX shells & MeDo daemon report signal termination as exit code 128 + signum
  // (e.g. 143 for SIGTERM, 137 for SIGKILL) without a Go-style `signal:` error string.
  if (code > 128 && code <= 192) {
    const signum = code - 128;
    const sig = SIGNAL_BY_NUMBER[signum] ?? sentSignal ?? `SIG${signum}`;
    return { exitCode: code, signal: sig };
  }
  if (sentSignal && code !== 0) {
    return { exitCode: code, signal: sentSignal };
  }
  return { exitCode: code, signal: null };
}

/**
 * Delivers a POSIX signal to the process group managed by `sandbox-envd`.
 * Uses native `SendSignal` RPC for SIGTERM/SIGKILL and falls back to `kill -s`
 * for arbitrary signals (SIGINT, SIGHUP, SIGUSR1, etc.).
 */
export async function sendProcessSignal(envd: EnvdClient, pid: number, signal: string): Promise<void> {
  const sig = signal.replace(/^SIG/i, '').toUpperCase();
  if (!/^[A-Z0-9]+$/.test(sig)) {
    throw new Error(`medo: invalid signal ${signal}`);
  }
  if (sig === 'TERM' || sig === 'KILL') {
    await envd.sendSignal(pid, sig === 'KILL' ? 'SIGKILL' : 'SIGTERM');
    return;
  }
  await runMedoCommand(
    envd,
    `kill -s ${sig} -- -${pid} 2>/dev/null || kill -s ${sig} ${pid} 2>/dev/null || true`,
    { timeout: 10_000 }
  );
}

/**
 * Executes a shell command with live stdout/stderr streaming, timeout enforcement
 * (killing the process group and returning exit code 124 + `timedOut: true`),
 * and optional detached `background: true` mode.
 */
export async function runMedoCommand(
  envd: EnvdClient,
  command: string,
  options: RunCommandOptions = {}
): Promise<CommandResult> {
  const startTime = Date.now();
  const durationMs = () => Date.now() - startTime;

  const controller = new AbortController();
  const maxOutputBytes = envd.getMaxResponseBytes();
  let bufferedBytes = 0;
  let outputExceeded: EnvdRPCError | undefined;
  let stdout = '';
  let stderr = '';
  let pid: number | null = null;
  let endEvent: EnvdEndEvent | undefined;
  let timedOut = false;

  const appendBounded = (chunk: string, target: 'stdout' | 'stderr'): boolean => {
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (bufferedBytes + chunkBytes > maxOutputBytes) {
      outputExceeded = new EnvdRPCError(
        'resource_exhausted',
        `process output exceeds maxResponseBytes (${maxOutputBytes})`,
        413
      );
      controller.abort(outputExceeded);
      return false;
    }
    bufferedBytes += chunkBytes;
    if (target === 'stdout') stdout += chunk;
    else stderr += chunk;
    return true;
  };

  let resolveStarted!: () => void;
  let rejectStarted!: (err: unknown) => void;
  const started = new Promise<void>((res, rej) => {
    resolveStarted = res;
    rejectStarted = rej;
  });

  const streamPromise = envd.startProcessStream(
    {
      process: buildShellProcessConfig(command, { cwd: options.cwd, env: options.env }),
      stdin: false,
    },
    {
      onStart: (ev) => {
        pid = ev.pid;
        resolveStarted();
        if (options.background) {
          controller.abort();
        }
      },
      onStdout: (chunk) => {
        if (!appendBounded(chunk, 'stdout')) return;
        options.onStdout?.(chunk);
      },
      onStderr: (chunk) => {
        if (!appendBounded(chunk, 'stderr')) return;
        options.onStderr?.(chunk);
      },
      onEnd: (ev) => {
        endEvent = ev;
      },
    },
    controller.signal
  );

  if (options.background) {
    // Reject if the stream fails before yielding a StartEvent; ignore expected abort after StartEvent.
    const bgStream = streamPromise.then(
      () => resolveStarted(),
      (err) => {
        if (pid === null) rejectStarted(err);
      }
    );
    try {
      await started;
    } catch (err) {
      throw Object.assign(
        new Error(`Could not start background command: ${err instanceof Error ? err.message : String(err)}`),
        { cause: err }
      );
    }
    void bgStream;
    return { stdout: '', stderr: '', exitCode: 0, durationMs: durationMs() };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeout !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeout);
  }

  const finishTimeout = async (): Promise<CommandResult> => {
    if (pid !== null) {
      await envd.sendSignal(pid, 'SIGKILL').catch(() => {});
    }
    return {
      stdout,
      stderr,
      exitCode: TIMEOUT_EXIT_CODE,
      durationMs: durationMs(),
      timedOut: true,
    };
  };

  try {
    await streamPromise;
  } catch (error) {
    if (timedOut) {
      return finishTimeout();
    }
    const capError =
      outputExceeded ?? (error instanceof EnvdRPCError && error.code === 'resource_exhausted' ? error : undefined);
    if (capError) {
      if (pid !== null) {
        await envd.sendSignal(pid, 'SIGKILL').catch(() => {});
      }
      throw capError;
    }
    if (pid === null && !endEvent) {
      throw Object.assign(
        new Error(`Could not start the command: ${error instanceof Error ? error.message : String(error)}`),
        { cause: error }
      );
    }
    const msg = error instanceof Error ? error.message : String(error);
    return {
      stdout,
      stderr: stderr + (stderr && !stderr.endsWith('\n') ? '\n' : '') + msg,
      exitCode: -1,
      durationMs: durationMs(),
    };
  } finally {
    clearTimeout(timer);
  }

  if (outputExceeded) {
    if (pid !== null) {
      await envd.sendSignal(pid, 'SIGKILL').catch(() => {});
    }
    throw outputExceeded;
  }

  if (timedOut) {
    return finishTimeout();
  }

  const parsed = endEvent ? parseSignalExit(endEvent, null) : { exitCode: 0, signal: null };
  return {
    stdout,
    stderr,
    exitCode: parsed.exitCode,
    durationMs: durationMs(),
  };
}

class MedoProcessHandle implements ProcessHandle {
  readonly runtime = 'native' as const;
  readonly pid: number;
  readonly jobId: string;
  private stdout = '';
  private stderr = '';
  private bufferedBytes = 0;
  private truncated = false;
  private exit?: MedoExit;
  private sentSignal: string | null = null;
  private readonly startedAt = Date.now();
  private readonly exited: Promise<MedoExit>;

  constructor(
    private readonly envd: EnvdClient,
    pid: number,
    private readonly options: StartProcessOptions,
    private readonly controller: AbortController,
    streamDone: Promise<EnvdEndEvent | undefined>,
    attachOutput: (handlers: { onStdout: (c: string) => void; onStderr: (c: string) => void; onTruncated: () => void }) => void
  ) {
    this.pid = pid;
    this.jobId = String(pid);
    const maxOutputBytes = envd.getMaxResponseBytes();

    const appendBounded = (chunk: string, target: 'stdout' | 'stderr') => {
      if (this.truncated) return;
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (this.bufferedBytes + chunkBytes > maxOutputBytes) {
        this.truncated = true;
        this.controller.abort(
          new EnvdRPCError('resource_exhausted', `process output exceeds maxResponseBytes (${maxOutputBytes})`, 413)
        );
        return;
      }
      this.bufferedBytes += chunkBytes;
      if (target === 'stdout') this.stdout += chunk;
      else this.stderr += chunk;
    };

    attachOutput({
      onStdout: (chunk) => appendBounded(chunk, 'stdout'),
      onStderr: (chunk) => appendBounded(chunk, 'stderr'),
      onTruncated: () => {
        this.truncated = true;
      },
    });

    this.exited = streamDone.then(
      (end) => {
        const parsed = end ? parseSignalExit(end, this.sentSignal) : { exitCode: 0, signal: this.sentSignal };
        const result: MedoExit = {
          stdout: this.stdout,
          stderr: this.stderr,
          exitCode: parsed.exitCode,
          signal: parsed.signal,
        };
        this.exit = result;
        try {
          this.options.onExit?.({ exitCode: result.exitCode, signal: result.signal });
        } catch {
          // Callback error must not alter process outcome.
        }
        return result;
      },
      async (err) => {
        if (err instanceof EnvdRPCError && err.code === 'resource_exhausted') {
          this.truncated = true;
        }
        if (this.truncated) {
          // Aborting the stream does not stop the remote process; kill it so it is not orphaned.
          await this.envd.sendSignal(this.pid, 'SIGKILL').catch(() => {});
        }
        const msg = err instanceof Error ? err.message : String(err);
        const result: MedoExit = {
          stdout: this.stdout,
          stderr: this.stderr + (this.stderr && !this.stderr.endsWith('\n') ? '\n' : '') + msg,
          exitCode: -1,
          signal: this.sentSignal,
        };
        this.exit = result;
        try {
          this.options.onExit?.({ exitCode: result.exitCode, signal: result.signal });
        } catch {
          // Callback error must not alter process outcome.
        }
        return result;
      }
    );
  }

  async write(data: string | Uint8Array): Promise<void> {
    if (!this.options.stdin) {
      throw new Error(`medo: process ${this.jobId} was not started with stdin: true`);
    }
    if (this.exit) {
      throw new Error(`medo: process ${this.jobId} has exited`);
    }
    await this.envd.sendInput(this.pid, data);
  }

  async closeStdin(): Promise<void> {
    if (!this.options.stdin || this.exit) return;
    await this.envd.closeStdin(this.pid);
  }

  async status(): Promise<ProcessStatus> {
    if (this.exit) {
      return {
        status: 'exited',
        exitCode: this.exit.exitCode,
        signal: this.exit.signal,
        stdout: this.exit.stdout,
        stderr: this.exit.stderr,
        ...(this.truncated ? { truncated: true } : {}),
      };
    }
    return {
      status: 'running',
      exitCode: null,
      signal: null,
      stdout: this.stdout,
      stderr: this.stderr,
      ...(this.truncated ? { truncated: true } : {}),
    };
  }

  async wait(options?: { timeout?: number }): Promise<CommandResult & { signal: string | null }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exit = await (options?.timeout === undefined
        ? this.exited
        : Promise.race([
            this.exited,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`medo: process ${this.jobId} did not exit within ${options.timeout}ms`)),
                options.timeout
              );
            }),
          ]));
      return { ...exit, durationMs: Date.now() - this.startedAt };
    } finally {
      clearTimeout(timer);
    }
  }

  async kill(signal = 'SIGTERM'): Promise<void> {
    if (this.exit) return;
    const normalized = `SIG${signal.replace(/^SIG/i, '').toUpperCase()}`;
    this.sentSignal = normalized;
    await sendProcessSignal(this.envd, this.pid, normalized);
  }
}

/**
 * Starts an interactive background process over `sandbox-envd` with live output,
 * writable stdin (`stdin: true`), status polling, and POSIX signal delivery.
 */
export async function startMedoProcess(
  envd: EnvdClient,
  command: string,
  options: StartProcessOptions = {}
): Promise<ProcessHandle> {
  let resolveStart!: (pid: number) => void;
  let rejectStart!: (err: unknown) => void;
  const started = new Promise<number>((res, rej) => {
    resolveStart = res;
    rejectStart = rej;
  });

  const controller = new AbortController();
  const maxOutputBytes = envd.getMaxResponseBytes();
  let startedPid: number | null = null;
  let endEvent: EnvdEndEvent | undefined;
  let pendingStdout = '';
  let pendingStderr = '';
  let pendingBytes = 0;
  let pendingTruncated = false;
  let outputHandlers: {
    onStdout: (c: string) => void;
    onStderr: (c: string) => void;
    onTruncated: () => void;
  } | null = null;

  const streamDone = envd
    .startProcessStream(
      {
        process: buildShellProcessConfig(command, { cwd: options.cwd, env: options.env }),
        stdin: options.stdin ?? false,
      },
      {
        onStart: (ev) => {
          startedPid = ev.pid;
          resolveStart(ev.pid);
        },
        onStdout: (chunk) => {
          if (outputHandlers) {
            outputHandlers.onStdout(chunk);
          } else if (!pendingTruncated) {
            const chunkBytes = Buffer.byteLength(chunk, 'utf8');
            if (pendingBytes + chunkBytes > maxOutputBytes) {
              pendingTruncated = true;
              controller.abort(
                new EnvdRPCError('resource_exhausted', `process output exceeds maxResponseBytes (${maxOutputBytes})`, 413)
              );
              return;
            }
            pendingBytes += chunkBytes;
            pendingStdout += chunk;
          }
          options.onStdout?.(chunk);
        },
        onStderr: (chunk) => {
          if (outputHandlers) {
            outputHandlers.onStderr(chunk);
          } else if (!pendingTruncated) {
            const chunkBytes = Buffer.byteLength(chunk, 'utf8');
            if (pendingBytes + chunkBytes > maxOutputBytes) {
              pendingTruncated = true;
              controller.abort(
                new EnvdRPCError('resource_exhausted', `process output exceeds maxResponseBytes (${maxOutputBytes})`, 413)
              );
              return;
            }
            pendingBytes += chunkBytes;
            pendingStderr += chunk;
          }
          options.onStderr?.(chunk);
        },
        onEnd: (ev) => {
          endEvent = ev;
        },
      },
      controller.signal
    )
    .then(
      () => {
        if (startedPid === null) {
          rejectStart(new Error('medo: process.Process/Start ended without a StartEvent'));
        }
        return endEvent;
      },
      (err) => {
        if (startedPid === null) {
          rejectStart(err);
        }
        throw err;
      }
    );

  // Prevent unhandled rejection if caller fails before wait().
  streamDone.catch(() => {});

  const pid = await started;
  return new MedoProcessHandle(envd, pid, options, controller, streamDone, (handlers) => {
    outputHandlers = handlers;
    if (pendingStdout) {
      handlers.onStdout(pendingStdout);
      pendingStdout = '';
    }
    if (pendingStderr) {
      handlers.onStderr(pendingStderr);
      pendingStderr = '';
    }
    if (pendingTruncated) {
      handlers.onTruncated();
    }
  });
}
