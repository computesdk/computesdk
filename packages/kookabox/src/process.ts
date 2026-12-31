/** `startProcess` over KookaBox's background programs. */
import type { ProcessHandle, StartProcessOptions } from '@computesdk/provider';
import type { Box, Program } from 'kookabox';
import { OutputTail, outputOf } from './output';

const SIGNALS: Readonly<Record<string, { name: 'TERM' | 'INT' | 'KILL'; number: number }>> = {
  SIGINT: { name: 'INT', number: 2 },
  SIGKILL: { name: 'KILL', number: 9 },
  SIGTERM: { name: 'TERM', number: 15 },
};

/** KookaBox reports 128 plus the signal's number when `stop` ended a program. */
function signalOf(program: Program): string | null {
  if (program.endedBy !== 'stop') return null;
  return Object.keys(SIGNALS).find((signal) => program.exitCode === 128 + SIGNALS[signal]!.number) ?? null;
}

export async function startProcess(box: Box, command: string, options: StartProcessOptions = {}): Promise<ProcessHandle> {
  const startedAt = Date.now();
  const program = await box.programs.start(command, { cwd: options.cwd, env: options.env, stdin: options.stdin });
  const stdout = new OutputTail();
  const stderr = new OutputTail();
  let ended = false;

  const finished = (async () => {
    for await (const part of program.output()) {
      (part.stream === 'stdout' ? stdout : stderr).add(part.text, part.skipped);
      if (part.text) (part.stream === 'stdout' ? options.onStdout : options.onStderr)?.(part.text);
    }
    await program.wait();
    ended = true;
    const signal = signalOf(program);
    options.onExit?.({ exitCode: program.exitCode, signal });
    // No exit code: the box itself stopped, and the program with it.
    return { ...outputOf(stdout, stderr), exitCode: program.exitCode ?? -1, signal, durationMs: Date.now() - startedAt };
  })();
  // Reported by wait() and status(); without this, a handle nobody waits on would crash the caller's process.
  let failure: { error: unknown } | undefined;
  finished.catch((error: unknown) => {
    failure = { error };
  });

  const writable = () => {
    if (!options.stdin) throw new Error('This process has no stdin. Start it with { stdin: true }.');
    if (ended) throw new Error('This process has exited.');
  };

  return {
    pid: program.pid,
    jobId: program.id,
    runtime: 'native',
    async write(data) {
      writable();
      await program.write(data);
    },
    async closeStdin() {
      writable();
      await program.closeInput();
    },
    async status() {
      if (failure) throw failure.error;
      return {
        status: ended ? 'exited' : 'running',
        exitCode: ended ? program.exitCode : null,
        signal: ended ? signalOf(program) : null,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
      };
    },
    async wait({ timeout } = {}) {
      if (timeout === undefined) return finished;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Process ${program.id} is still running after ${timeout} ms`)), timeout);
      });
      return Promise.race([finished, late]).finally(() => clearTimeout(timer));
    },
    async kill(signal = 'SIGTERM') {
      const known = SIGNALS[signal];
      if (!known) throw new Error(`KookaBox can't send ${signal}; use ${Object.keys(SIGNALS).join(', ')}.`);
      if (!ended) await program.stop(known.name);
    },
  };
}
