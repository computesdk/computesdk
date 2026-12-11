import { escapeShellArg, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type { CommandResult, RunCommandOptions } from 'computesdk';
import type { Command, RunCommandRequest } from 'pethost/sandboxes';
import { isCode, seconds } from './client';
import type { PethostSandbox, PethostUser } from './client';

/**
 * How long the first call waits for a foreground command. A command that ends sooner (the usual
 * case) takes one round trip; a longer one is followed from then on through the output stream,
 * which replays the newest 64 KiB, so a command's output is whole unless it wrote more than that
 * before following began.
 */
const FIRST_WAIT_SECONDS = 10;

/** runCommand's options with Pethost's own: who the command runs as, over the config's `user`. */
export type PethostRunCommandOptions = RunCommandOptions & {
  /** `root`, or Pethost's default, `user`. */
  user?: PethostUser;
};

/** The command text bash -lc runs: the env as exports, so every part of a compound command sees it. */
export function commandText(command: string, env?: Record<string, string>): string {
  const entries = Object.entries(env ?? {});
  if (entries.length === 0) return command;
  const exports = entries.map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
    return `export ${name}="${escapeShellArg(value)}"`;
  });
  return `${exports.join('\n')}\n${command}`;
}

function request(sandbox: PethostSandbox, command: string, options?: PethostRunCommandOptions): RunCommandRequest {
  return {
    sandboxId: sandbox.sandboxId,
    command: commandText(command, options?.env),
    cwd: options?.cwd,
    user: options?.user ?? sandbox.user,
    timeoutSeconds: seconds(options?.timeout, 'command timeout'),
  };
}

/** The exit code a CommandResult reports for a command that has ended. */
export function exitCode(command: Command): number {
  if (command.state === 'TIMED_OUT') return TIMEOUT_EXIT_CODE;
  if (command.state === 'LOST') {
    throw new Error(`Pethost command ${command.commandId} was lost: its sandbox lost its memory while it ran, so its end is not known.`);
  }
  return command.exitCode ?? 1;
}

/**
 * Joins a first answer's output (the last 32 KiB before byte `firstEnd`) with the stream that
 * followed it, which ended at byte `total` and replayed what the server still held. Byte offsets
 * line the two up, so nothing is repeated.
 */
export function joinOutput(firstText: string, firstEnd: bigint, streamed: Uint8Array, total: bigint): string {
  const decoder = new TextDecoder();
  const streamStart = Number(total) - streamed.length;
  const end = Number(firstEnd);
  if (streamStart <= end - Buffer.byteLength(firstText)) return decoder.decode(streamed);
  if (streamStart <= end) return firstText + decoder.decode(streamed.subarray(end - streamStart));
  // The server no longer held the bytes between the two.
  return firstText + decoder.decode(streamed);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(chunks));
}

async function stopQuietly(sandbox: PethostSandbox, commandId: string): Promise<void> {
  try {
    await sandbox.client.stopCommand({ sandboxId: sandbox.sandboxId, commandId });
  } catch (error) {
    if (!isCode(error, 'NOT_FOUND')) throw error;
  }
}

/** Follows a command to its end; a failure stops it, so no foreground command is left running. */
async function follow(
  sandbox: PethostSandbox,
  commandId: string,
  onFrame: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void,
): Promise<Command> {
  try {
    for await (const frame of sandbox.client.watchCommand({ sandboxId: sandbox.sandboxId, commandId })) {
      if (frame.output === 'stdout') onFrame('stdout', frame.stdout);
      else if (frame.output === 'stderr') onFrame('stderr', frame.stderr);
      else if (frame.output === 'ended') return frame.ended;
    }
    throw new Error(`Pethost command ${commandId}: its output stream ended before the command did.`);
  } catch (error) {
    await stopQuietly(sandbox, commandId).catch(() => {});
    throw error;
  }
}

/** runCommand: one call for a command that ends within the first wait, else its output stream. */
export async function run(sandbox: PethostSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> {
  const start = Date.now();
  const base = request(sandbox, command, options);
  if (options?.background) {
    await sandbox.client.runCommand({ ...base, waitSeconds: 0 });
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
  }

  const first = await sandbox.client.runCommand({ ...base, waitSeconds: FIRST_WAIT_SECONDS });
  if (first.state !== 'RUNNING' && !first.outputTruncated) {
    return { stdout: first.stdout, stderr: first.stderr, exitCode: exitCode(first), durationMs: Date.now() - start };
  }

  // Still running, or its output passed what one answer holds: the stream replays and goes on.
  const chunks = { stdout: [] as Uint8Array[], stderr: [] as Uint8Array[] };
  const ended = await follow(sandbox, first.commandId, (stream, bytes) => chunks[stream].push(bytes));
  return {
    stdout: joinOutput(first.stdout, first.stdoutBytes, concat(chunks.stdout), ended.stdoutBytes),
    stderr: joinOutput(first.stderr, first.stderrBytes, concat(chunks.stderr), ended.stderrBytes),
    exitCode: exitCode(ended),
    durationMs: Date.now() - start,
  };
}

/** streamCommand: the output stream from the command's start, handed to the callbacks as it comes. */
export async function stream(sandbox: PethostSandbox, command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (options.background) return run(sandbox, command, options);
  const start = Date.now();
  const started = await sandbox.client.runCommand({ ...request(sandbox, command, options), waitSeconds: 0 });

  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const text = { stdout: '', stderr: '' };
  const emit = (name: 'stdout' | 'stderr', chunk: string) => {
    if (!chunk) return;
    text[name] += chunk;
    (name === 'stdout' ? options.onStdout : options.onStderr)?.(chunk);
  };
  const ended = await follow(sandbox, started.commandId, (name, bytes) => emit(name, decoders[name].decode(bytes, { stream: true })));
  emit('stdout', decoders.stdout.decode());
  emit('stderr', decoders.stderr.decode());
  return { stdout: text.stdout, stderr: text.stderr, exitCode: exitCode(ended), durationMs: Date.now() - start };
}
