import { escapeShellArg, runCommandViaShell, TIMEOUT_EXIT_CODE } from '@computesdk/provider';
import type { CommandResult, RunCommandOptions } from 'computesdk';
import { longCall, send } from './client';
import type { HeavenComputer } from './client';

/** A value as one double-quoted shell word. */
export function quote(value: string): string {
  return `"${escapeShellArg(value)}"`;
}

/** How long after a command's own timeout the request is ended, if Heaven has not answered by then. */
const TIMEOUT_GRACE_MS = 5000;

/** The longest one streamed exec runs ("A command may run for an hour", README). */
const MAX_EXEC_MS = 3_600_000;

/**
 * The text Heaven's exec runs, in the Computer's login shell as `ssh NAME
 * COMMAND` would. The env is exported first, so every part of a compound
 * command sees it. A timeout runs the command under coreutils `timeout`,
 * which ends the command's whole process group in the Computer, not only
 * the request. A background command is detached from the request.
 */
export function commandText(command: string, options: RunCommandOptions = {}): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
    lines.push(`export ${name}=${quote(String(value))}`);
  }
  if (options.cwd) lines.push(`cd ${quote(options.cwd)} || exit 1`);
  lines.push(command);
  let text = lines.join('\n');

  const timed = options.timeout !== undefined && options.timeout > 0;
  if (!timed && !options.background) return text;

  // `timeout` and `nohup` take a program, so the text runs in a shell of its own.
  text = `"\${SHELL:-sh}" -c ${quote(text)}`;
  if (timed) text = `timeout -k 2 ${(options.timeout! / 1000).toFixed(3)} ${text}`;
  if (options.background) text = `nohup ${text} >/dev/null 2>&1 &`;
  return text;
}

interface StreamLine {
  stdout?: string;
  stderr?: string;
  exit_code?: number;
  error?: string;
}

/**
 * Runs a command through Heaven's streamed exec, which answers one JSON
 * line per piece of output (`{"stdout":BASE64}` or `{"stderr":BASE64}`),
 * then `{"exit_code":N}`. Streamed, a command may run for an hour and its
 * output has no limit, and stdout and stderr stay apart.
 */
async function exec(
  computer: HeavenComputer,
  command: string,
  options: RunCommandOptions,
  onChunk?: (stream: 'stdout' | 'stderr', text: string) => void,
): Promise<CommandResult> {
  const start = Date.now();
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const output = { stdout: '', stderr: '' };
  const emit = (stream: 'stdout' | 'stderr', text: string) => {
    if (!text) return;
    output[stream] += text;
    onChunk?.(stream, text);
  };
  const result = (exitCode: number): CommandResult => {
    emit('stdout', decoders.stdout.decode());
    emit('stderr', decoders.stderr.decode());
    return { stdout: output.stdout, stderr: output.stderr, exitCode, durationMs: Date.now() - start };
  };

  // The command's timeout starts once it has a place among the account's commands, not while it waits for one.
  return longCall(computer.config, async () => {
    const timed = !options.background && options.timeout !== undefined && options.timeout > 0;
    const stop = new AbortController();
    const timer = timed ? setTimeout(() => stop.abort(), options.timeout! + TIMEOUT_GRACE_MS) : undefined;
    try {
      const response = await send(computer.config, 'POST', '/v1/computer/exec', {
        body: { computer: computer.name, command: commandText(command, options) },
        headers: { Accept: 'application/x-ndjson' },
        signal: stop.signal,
      });
      if (!response.body) throw new Error(`Heaven answered the command on ${computer.name} without a body.`);

      const lines = new TextDecoder();
      let pending = '';
      for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
        pending += lines.decode(bytes, { stream: true });
        for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
          const text = pending.slice(0, end).trim();
          pending = pending.slice(end + 1);
          if (!text) continue;
          const line = JSON.parse(text) as StreamLine;
          if (line.stdout !== undefined) emit('stdout', decoders.stdout.decode(Buffer.from(line.stdout, 'base64'), { stream: true }));
          else if (line.stderr !== undefined) emit('stderr', decoders.stderr.decode(Buffer.from(line.stderr, 'base64'), { stream: true }));
          // `timeout -k` ends a command that ignores TERM with KILL (137): still a timeout.
          else if (line.exit_code !== undefined) {
            const killedAtTimeout = timed && line.exit_code === 137 && Date.now() - start >= options.timeout!;
            return result(killedAtTimeout ? TIMEOUT_EXIT_CODE : line.exit_code);
          }
          else if (line.error !== undefined) throw new Error(`Heaven command on ${computer.name} failed: ${line.error}`);
        }
      }
      throw new Error(`Heaven's answer for the command on ${computer.name} ended without its exit status. Whether it finished is unknown.`);
    } catch (error) {
      // The request was ended because the command outran its timeout by the grace period.
      if (stop.signal.aborted) return result(TIMEOUT_EXIT_CODE);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
}

/**
 * One exec runs at most an hour, so a foreground command with no timeout or a longer one
 * runs as a shell job polled through short execs: only the caller's timeout kills it (124).
 */
function needsShell(options: RunCommandOptions): boolean {
  return !options.background && (options.timeout === undefined || options.timeout <= 0 || options.timeout > MAX_EXEC_MS);
}

const viaShell = (computer: HeavenComputer, command: string, options: RunCommandOptions): Promise<CommandResult> =>
  runCommandViaShell((cmd, opts) => exec(computer, cmd, opts ?? {}), command, options);

/** runCommand: the command's whole output and exit status. */
export function run(computer: HeavenComputer, command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  if (needsShell(options)) return viaShell(computer, command, options);
  return exec(computer, command, options);
}

/** streamCommand: the same request, with each piece of output handed to the callbacks as it arrives. */
export function stream(computer: HeavenComputer, command: string, options: RunCommandOptions): Promise<CommandResult> {
  if (needsShell(options)) return viaShell(computer, command, options);
  return exec(computer, command, options, (name, text) => (name === 'stdout' ? options.onStdout : options.onStderr)?.(text));
}
