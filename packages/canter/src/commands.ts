import { setTimeout as delay } from 'node:timers/promises';
import { StringDecoder } from 'node:string_decoder';
import { escapeShellArg, TIMEOUT_EXIT_CODE, type CommandResult, type RunCommandOptions } from '@computesdk/provider';
import { CanterError, sandboxPath, type CanterClient, type CanterSandbox } from './client';

interface Job {
  jobId: string;
  status: string;
  error?: string;
  exitCode?: number;
}

interface Chunk extends Job {
  stream: string;
  offset: number;
  nextOffset: number;
  dataBase64: string | null;
  eof: boolean;
  logTruncated: boolean;
}

const active = new Set(['queued', 'starting', 'running']);

async function readChunk(client: CanterClient, path: string, signal: AbortSignal): Promise<Chunk> {
  // The guest transport can fail under concurrent reads. Only replay an
  // idempotent GET at the exact same byte offset, never the command POST.
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.request<Chunk>('GET', path, undefined, signal);
    } catch (error) {
      // Canter v1 currently reports a guest SSH failure as HTTP 400.
      const transient = error instanceof CanterError && (
        (error.status === 400 && error.message.includes('computer SSH connection or command failed')) ||
        [502, 503, 504].includes(error.status)
      );
      if (!transient || attempt >= 2) throw error;
      await delay(150 * 2 ** attempt, undefined, { signal });
    }
  }
}

function exitCode(job: Job): number {
  if (job.status === 'timed_out') return TIMEOUT_EXIT_CODE;
  if (job.status === 'cancelled') throw new Error('Canter command was cancelled.');
  if ((job.status === 'completed' || job.status === 'failed') && Number.isInteger(job.exitCode)) {
    return job.exitCode!;
  }
  throw new Error(job.error || `Canter job ${job.jobId} ended without an exit code (${job.status}).`);
}

export async function runCommand(
  instance: CanterSandbox, command: string, options: RunCommandOptions = {},
): Promise<CommandResult> {
  const timeout = options.timeout ?? 3_600_000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 86_400_000) {
    throw new Error('Canter command timeout must be positive and at most 86400000 ms.');
  }

  const start = Date.now();
  const { client, id } = instance;
  const jobs = sandboxPath(id) + '/jobs';
  // Canter resolves its directory field relative to /workspace. The guest's
  // own temporary directory is also usable by ordinary unprivileged commands.
  let directory = options.cwd;
  if (directory && /^\/tmp(?:\/|$)/.test(directory) && !directory.split('/').includes('..')) {
    command = `cd -- "${escapeShellArg(directory)}" || exit\n${command}`;
    directory = undefined;
  }
  // A 202 is a receipt, never permission to submit the command a second time.
  const job = await client.request<Job>('POST', jobs, {
    command, directory, env: options.env, secretRefs: {},
    timeoutSeconds: Math.ceil(timeout / 1000),
  });
  if (!/^job_[\w-]+$/.test(job.jobId)) throw new Error('Invalid Canter job receipt.');
  const path = `${jobs}/${job.jobId}`;
  const stop = new AbortController();
  const deadline = AbortSignal.timeout(Math.ceil(timeout));
  const signal = AbortSignal.any([stop.signal, deadline]);
  const output = { stdout: '', stderr: '' };

  async function read(stream: 'stdout' | 'stderr'): Promise<number> {
    const decoder = new StringDecoder('utf8');
    const emit = stream === 'stdout' ? options.onStdout : options.onStderr;
    let offset = 0;
    for (;;) {
      const chunk = await readChunk(client, `${path}/logs?stream=${stream}&offset=${offset}`, signal);
      signal.throwIfAborted();
      const bytes = Buffer.from(chunk.dataBase64 ?? '', 'base64');
      if (chunk.jobId !== job.jobId || chunk.stream !== stream || chunk.offset !== offset ||
          chunk.nextOffset !== offset + bytes.length || (!chunk.eof && !bytes.length)) {
        throw new Error(`Invalid Canter ${stream} log cursor.`);
      }
      if (chunk.logTruncated) throw new Error(`Canter truncated logs for job ${job.jobId}.`);
      offset = chunk.nextOffset;
      // EOF while a job is queued or running only marks the current end.
      const done = chunk.eof && !active.has(chunk.status);
      const text = decoder.write(bytes) + (done ? decoder.end() : '');
      if (text) {
        output[stream] += text;
        emit?.(text);
      }
      if (done) return exitCode(chunk);
      if (chunk.eof) await delay(chunk.status === 'queued' ? 1500 : 250, undefined, { signal });
    }
  }

  let code: number;
  try {
    if (options.background) {
      // Wait through queueing. A zero here confirms launch, not completion.
      let current = job;
      while (current.status === 'queued' || current.status === 'starting') {
        await delay(current.status === 'queued' ? 1000 : 100, undefined, { signal });
        current = await client.request<Job>('GET', path, undefined, signal);
        if (current.jobId !== job.jobId) throw new Error('Canter returned a different job.');
      }
      return { ...output, exitCode: current.status === 'running' ? 0 : exitCode(current), durationMs: Date.now() - start };
    }
    const [out, err] = await Promise.all([read('stdout'), read('stderr')]);
    if (out !== err) throw new Error('Canter command streams reported different exit codes.');
    code = out;
  } catch (error) {
    stop.abort();
    // The guest also enforces timeoutSeconds if the client disconnects.
    void client.request('POST', path + '/stop', {}).catch(() => {});
    if (!deadline.aborted) throw error;
    code = TIMEOUT_EXIT_CODE;
  }
  return { ...output, exitCode: code, durationMs: Date.now() - start };
}
