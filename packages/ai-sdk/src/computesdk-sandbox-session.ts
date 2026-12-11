import {
  createTextOutputCapture,
  extractLines,
  type Experimental_SandboxDeleteFileOptions as DeleteFileOptions,
  type Experimental_SandboxDirectoryEntry as SandboxDirectoryEntry,
  type Experimental_SandboxFileStat as SandboxFileStat,
  type Experimental_SandboxListDirectoryOptions as ListDirectoryOptions,
  type Experimental_SandboxProcess as SandboxProcess,
  type Experimental_SandboxReadBinaryFileOptions as ReadBinaryFileOptions,
  type Experimental_SandboxReadFileOptions as ReadFileOptions,
  type Experimental_SandboxReadTextFileOptions as ReadTextFileOptions,
  type Experimental_SandboxRunOptions as RunOptions,
  type Experimental_SandboxSession as SandboxSession,
  type Experimental_SandboxSpawnOptions as SpawnOptions,
  type Experimental_SandboxSpawnOptionsWithStdin as SpawnOptionsWithStdin,
  type Experimental_SandboxSpawnOptionsWithoutStdin as SpawnOptionsWithoutStdin,
  type Experimental_SandboxStatOptions as StatOptions,
  type Experimental_SandboxWriteBinaryFileOptions as WriteBinaryFileOptions,
  type Experimental_SandboxWriteFileOptions as WriteFileOptions,
  type Experimental_SandboxWriteTextFileOptions as WriteTextFileOptions,
  type Experimental_WritableSandboxProcess as WritableSandboxProcess,
} from '@ai-sdk/provider-utils';
import type { InstanceInterface, ProcessHandle } from 'computesdk';
import { readBytes, writeBytes } from './files';
import { IS_DIRECTORY_EXIT, NOT_FOUND_EXIT, quote, runShell } from './shell';

/** A ComputeSDK sandbox as an AI SDK `Experimental_SandboxSession`. */
export class ComputeSDKSandboxSession implements SandboxSession {
  // ES private so tools holding a restricted session cannot reach the sandbox (and delete it).
  readonly #sandbox: InstanceInterface;

  constructor(sandbox: InstanceInterface) {
    this.#sandbox = sandbox;
  }

  get description(): string {
    return [
      `ComputeSDK sandbox ${this.#sandbox.instanceId} (provider: ${this.#sandbox.provider}), a remote Linux environment.`,
      'Commands run in a POSIX shell; files written here are visible to later commands.',
    ].join('\n');
  }

  async run({ command, workingDirectory, env, abortSignal, maxOutputLength }: RunOptions): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    stdoutLength?: number;
    stderrLength?: number;
  }> {
    const result = await runShell(this.#sandbox, command, { cwd: workingDirectory, env, abortSignal });
    if (maxOutputLength === undefined) return result;
    const stdout = createTextOutputCapture({ maxLength: maxOutputLength });
    const stderr = createTextOutputCapture({ maxLength: maxOutputLength });
    stdout.append(result.stdout);
    stderr.append(result.stderr);
    return {
      exitCode: result.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutLength: stdout.length,
      stderrLength: stderr.length,
    };
  }

  spawn(options: SpawnOptionsWithStdin): Promise<WritableSandboxProcess>;
  spawn(options: SpawnOptionsWithoutStdin): Promise<SandboxProcess>;
  spawn(options: SpawnOptions): Promise<SandboxProcess | WritableSandboxProcess>;
  async spawn({
    command,
    workingDirectory,
    env,
    abortSignal,
    stdin,
  }: SpawnOptions): Promise<SandboxProcess | WritableSandboxProcess> {
    abortSignal?.throwIfAborted();
    const stdout = new OutputStream();
    const stderr = new OutputStream();
    const handle = await this.#sandbox.startProcess(command, {
      ...(workingDirectory !== undefined ? { cwd: workingDirectory } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(stdin === true ? { stdin: true } : {}),
      onStdout: chunk => stdout.push(chunk),
      onStderr: chunk => stderr.push(chunk),
      onExit: () => {
        stdout.close();
        stderr.close();
      },
    });
    return createSandboxProcess(handle, stdout, stderr, stdin === true, abortSignal);
  }

  async readFile({ path, abortSignal }: ReadFileOptions): Promise<ReadableStream<Uint8Array> | null> {
    const bytes = await readBytes(this.#sandbox, path, abortSignal);
    if (bytes == null) return null;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }

  async readBinaryFile({ path, abortSignal }: ReadBinaryFileOptions): Promise<Uint8Array | null> {
    return readBytes(this.#sandbox, path, abortSignal);
  }

  async readTextFile({
    path,
    abortSignal,
    encoding,
    startLine,
    endLine,
  }: ReadTextFileOptions): Promise<string | null> {
    const bytes = await readBytes(this.#sandbox, path, abortSignal);
    if (bytes == null) return null;
    const text = new TextDecoder(encoding ?? 'utf-8').decode(bytes);
    return extractLines({ text, startLine, endLine });
  }

  async writeFile({ path, content, abortSignal }: WriteFileOptions): Promise<void> {
    const bytes = new Uint8Array(await new Response(content).arrayBuffer());
    await writeBytes(this.#sandbox, path, bytes, abortSignal);
  }

  async writeBinaryFile({ path, content, abortSignal }: WriteBinaryFileOptions): Promise<void> {
    await writeBytes(this.#sandbox, path, content, abortSignal);
  }

  async writeTextFile({ path, content, abortSignal, encoding }: WriteTextFileOptions): Promise<void> {
    if (encoding !== undefined && !/^utf-?8$/i.test(encoding)) {
      throw new Error(`Unsupported text encoding for writes: ${encoding}. Use writeBinaryFile instead.`);
    }
    await writeBytes(this.#sandbox, path, new TextEncoder().encode(content), abortSignal);
  }

  async stat({ path, abortSignal }: StatOptions): Promise<SandboxFileStat | null> {
    const p = quote(path);
    const result = await runShell(
      this.#sandbox,
      `if [ -d ${p} ]; then echo directory 0; elif [ -f ${p} ]; then echo file $(wc -c < ${p}); ` +
        `elif [ -e ${p} ] || [ -L ${p} ]; then echo other 0; else exit ${NOT_FOUND_EXIT}; fi`,
      { abortSignal },
    );
    if (result.exitCode === NOT_FOUND_EXIT) return null;
    if (result.exitCode !== 0) {
      throw new Error(`Failed to stat ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    }
    const [type, size] = result.stdout.trim().split(/\s+/);
    return { type: type as SandboxFileStat['type'], size: Number(size) || 0 };
  }

  async listDirectory({ path, abortSignal }: ListDirectoryOptions): Promise<Array<SandboxDirectoryEntry> | null> {
    const p = quote(path);
    // NUL-separated `type name` records, so names containing newlines survive.
    const result = await runShell(
      this.#sandbox,
      `[ -e ${p} ] || exit ${NOT_FOUND_EXIT}; [ -d ${p} ] || exit ${IS_DIRECTORY_EXIT}; cd -- ${p} || exit 1; ` +
        `for f in * .[!.]* ..?*; do [ -e "$f" ] || [ -L "$f" ] || continue; ` +
        `if [ -L "$f" ]; then t=symlink; elif [ -d "$f" ]; then t=directory; elif [ -f "$f" ]; then t=file; else t=other; fi; ` +
        `printf '%s %s\\0' "$t" "$f"; done`,
      { abortSignal },
    );
    if (result.exitCode === NOT_FOUND_EXIT) return null;
    if (result.exitCode === IS_DIRECTORY_EXIT) {
      throw new Error(`Cannot list ${path}: it is not a directory.`);
    }
    if (result.exitCode !== 0) {
      throw new Error(`Failed to list ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    }
    return result.stdout
      .split('\0')
      .filter(record => record.length > 0)
      .map(record => {
        const space = record.indexOf(' ');
        return {
          type: record.slice(0, space) as SandboxDirectoryEntry['type'],
          name: record.slice(space + 1),
        };
      });
  }

  async deleteFile({ path, abortSignal }: DeleteFileOptions): Promise<boolean> {
    const p = quote(path);
    const result = await runShell(
      this.#sandbox,
      `[ -e ${p} ] || [ -L ${p} ] || exit ${NOT_FOUND_EXIT}; ` +
        `[ -d ${p} ] && [ ! -L ${p} ] && exit ${IS_DIRECTORY_EXIT}; rm -f -- ${p}`,
      { abortSignal },
    );
    if (result.exitCode === NOT_FOUND_EXIT) return false;
    if (result.exitCode === IS_DIRECTORY_EXIT) {
      throw new Error(`Cannot delete ${path}: it is a directory.`);
    }
    if (result.exitCode !== 0) {
      throw new Error(`Failed to delete ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
    }
    return true;
  }
}

class OutputStream {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private closed = false;
  private readonly encoder = new TextEncoder();
  readonly stream = new ReadableStream<Uint8Array>({
    start: controller => {
      this.controller = controller;
    },
    cancel: () => {
      this.closed = true;
    },
  });

  push(chunk: string): void {
    if (!this.closed && chunk.length > 0) this.controller.enqueue(this.encoder.encode(chunk));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.close();
  }
}

function createSandboxProcess(
  handle: ProcessHandle,
  stdout: OutputStream,
  stderr: OutputStream,
  writable: boolean,
  abortSignal: AbortSignal | undefined,
): SandboxProcess | WritableSandboxProcess {
  let exit: Promise<{ exitCode: number }> | undefined;
  const wait = () =>
    (exit ??= handle.wait().then(
      result => {
        stdout.close();
        stderr.close();
        return { exitCode: result.exitCode };
      },
      error => {
        stdout.close();
        stderr.close();
        throw error;
      },
    ));
  const kill = async () => {
    await handle.kill();
  };
  if (abortSignal) {
    const onAbort = () => void kill().catch(() => {});
    if (abortSignal.aborted) onAbort();
    else {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      void wait()
        .finally(() => abortSignal.removeEventListener('abort', onAbort))
        .catch(() => {});
    }
  }
  const process: SandboxProcess = {
    ...(handle.pid != null ? { pid: handle.pid } : {}),
    stdout: stdout.stream,
    stderr: stderr.stream,
    wait,
    kill,
  };
  if (!writable) return process;
  return {
    ...process,
    stdin: new WritableStream<Uint8Array>({
      write: chunk => handle.write(chunk),
      close: () => handle.closeStdin(),
    }),
  };
}
