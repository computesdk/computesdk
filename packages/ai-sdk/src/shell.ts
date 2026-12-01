import type { InstanceInterface } from 'computesdk';

/** The platform rejects command bodies over 64 KiB. */
export const COMMAND_LENGTH_LIMIT_BYTES = 60 * 1024;
/** Base64 characters per staged chunk; keeps each file request under the 4 MiB body limit. */
export const BASE64_CHUNK_CHARS = 3 * 1024 * 1024;
/** Files up to this size come back inline in one command's stdout. */
export const INLINE_READ_LIMIT_BYTES = 1024 * 1024;

export const NOT_FOUND_EXIT = 3;
export const IS_DIRECTORY_EXIT = 4;

export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function scratchPath(): string {
  return `/tmp/.computesdk-${crypto.randomUUID()}`;
}

export function exportEnv(env: Record<string, string> | undefined): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      return `export ${key}=${quote(value)}; `;
    })
    .join('');
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.replace(/\s+/g, ''), 'base64'));
}

/**
 * Runs `command` with the platform's buffered command API, or as a killable
 * process when `abortSignal` is set. Commands over the
 * platform's size limit are staged as a script in the sandbox and sourced.
 */
export async function runShell(
  sandbox: InstanceInterface,
  command: string,
  options: { cwd?: string; env?: Record<string, string>; abortSignal?: AbortSignal } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  options.abortSignal?.throwIfAborted();
  let script: string | undefined;
  if (Buffer.byteLength(command) > COMMAND_LENGTH_LIMIT_BYTES) {
    script = scratchPath();
    await sandbox.filesystem.writeFile(script, command);
    command = `. ${quote(script)}`;
  }
  const runOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };
  try {
    const signal = options.abortSignal;
    if (signal === undefined) {
      const result = await sandbox.runCommand(command, runOptions);
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    }
    // A buffered command cannot be cancelled, so abortable runs use a process the abort can kill.
    const handle = await sandbox.startProcess(command, runOptions);
    const onAbort = () => void handle.kill('SIGKILL').catch(() => {});
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal.aborted) onAbort();
      const result = await handle.wait().catch((error: unknown) => {
        signal.throwIfAborted();
        throw error;
      });
      signal.throwIfAborted();
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  } finally {
    if (script !== undefined) {
      await sandbox.runCommand(`rm -f -- ${quote(script)}`).catch(() => {});
    }
  }
}
