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
 * Runs `command` with the platform's buffered command API. Commands over the
 * platform's size limit are staged as a script in the sandbox and sourced.
 * With an `abortSignal`, the command's shell records its PID so an abort can
 * kill it and all of its descendants.
 */
export async function runShell(
  sandbox: InstanceInterface,
  command: string,
  options: { cwd?: string; env?: Record<string, string>; abortSignal?: AbortSignal } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const signal = options.abortSignal;
  signal?.throwIfAborted();
  const scratch = scratchPath();
  const pidFile = `${scratch}.pid`;
  const cancelFile = `${scratch}.cancel`;
  // The PID is written before the cancel check, and the abort marks cancel before reading the PID,
  // so an abort either finds the PID or the command sees the mark and exits.
  if (signal !== undefined) {
    command = `echo $$ > ${quote(pidFile)}; [ -e ${quote(cancelFile)} ] && exit 130; ${command}`;
  }
  let script: string | undefined;
  if (Buffer.byteLength(command) > COMMAND_LENGTH_LIMIT_BYTES) {
    script = `${scratch}.sh`;
    await sandbox.filesystem.writeFile(script, command);
    command = `. ${quote(script)}`;
    signal?.throwIfAborted();
  }
  const onAbort = () => {
    const kill =
      `: > ${quote(cancelFile)}; ` +
      `k() { kill -STOP "$1" 2>/dev/null; for c in $(pgrep -P "$1" 2>/dev/null); do k "$c"; done; kill -KILL "$1" 2>/dev/null; }; ` +
      `p="$(cat ${quote(pidFile)} 2>/dev/null)" && [ -n "$p" ] && k "$p"; true`;
    void sandbox.runCommand(kill).catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await sandbox.runCommand(command, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    signal?.throwIfAborted();
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (signal !== undefined || script !== undefined) {
      await sandbox.runCommand(`rm -f -- ${quote(pidFile)} ${quote(cancelFile)} ${quote(`${scratch}.sh`)}`).catch(() => {});
    }
  }
}
