import type { InstanceInterface } from 'computesdk';
import {
  BASE64_CHUNK_CHARS,
  COMMAND_LENGTH_LIMIT_BYTES,
  INLINE_READ_LIMIT_BYTES,
  IS_DIRECTORY_EXIT,
  NOT_FOUND_EXIT,
  quote,
  runShell,
  scratchPath,
  toBase64,
  fromBase64,
} from './shell';

const DENIED_EXIT = 5;

/**
 * Reads a file as bytes. Small files come back base64-encoded in one command;
 * larger ones are split into base64 chunks in the sandbox and fetched one at a
 * time, so no request exceeds the platform's body limits.
 */
export async function readBytes(
  sandbox: InstanceInterface,
  path: string,
  abortSignal?: AbortSignal,
): Promise<Uint8Array | null> {
  const p = quote(path);
  const scratch = scratchPath();
  const result = await runShell(
    sandbox,
    `[ -d ${p} ] && exit ${IS_DIRECTORY_EXIT}; [ -f ${p} ] || exit ${NOT_FOUND_EXIT}; ` +
      `s=$(wc -c < ${p}) || exit ${DENIED_EXIT}; s=$(echo $s); echo "$s"; ` +
      `if [ "$s" -le ${INLINE_READ_LIMIT_BYTES} ]; then base64 < ${p} | tr -d '\\n'; ` +
      `else base64 < ${p} | tr -d '\\n' | split -b ${BASE64_CHUNK_CHARS} -a 6 - ${quote(scratch)}.part. ` +
      `|| exit ${DENIED_EXIT}; ls ${quote(scratch)}.part.* | wc -l; fi`,
    { abortSignal },
  );
  if (result.exitCode === NOT_FOUND_EXIT) return null;
  if (result.exitCode === IS_DIRECTORY_EXIT) {
    throw new Error(`Cannot read ${path}: it is a directory.`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Failed to read ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
  const newline = result.stdout.indexOf('\n');
  const size = Number(result.stdout.slice(0, newline));
  const rest = result.stdout.slice(newline + 1);
  if (size <= INLINE_READ_LIMIT_BYTES) return fromBase64(rest);

  try {
    const count = Number(rest.trim());
    const parts: string[] = [];
    for (let index = 0; index < count; index++) {
      abortSignal?.throwIfAborted();
      parts.push(await sandbox.filesystem.readFile(`${scratch}.part.${partSuffix(index)}`));
    }
    return fromBase64(parts.join(''));
  } finally {
    await sandbox.runCommand(`rm -f -- ${quote(scratch)}.part.*`).catch(() => {});
  }
}

/**
 * Writes bytes to a file, creating parent directories. The content is decoded
 * into a temporary file next to the target and renamed over it, so a failed
 * write leaves an existing file intact. A symlinked target is resolved first so
 * the link itself survives.
 */
export async function writeBytes(
  sandbox: InstanceInterface,
  path: string,
  content: Uint8Array,
  abortSignal?: AbortSignal,
): Promise<void> {
  const encoded = toBase64(content);
  const p = quote(path);
  const suffix = `.computesdk-${crypto.randomUUID().slice(0, 12)}.tmp`;
  const install =
    `parent="$(dirname -- ${p})"; mkdir -p -- "$parent" 2>/dev/null; [ -d "$parent" ] || exit ${NOT_FOUND_EXIT}; ` +
    `[ -d ${p} ] && exit ${IS_DIRECTORY_EXIT}; ` +
    `t=${p}; if [ -L "$t" ]; then t="$(readlink -f -- "$t")" || exit ${NOT_FOUND_EXIT}; fi; ` +
    `tmp="$t"${suffix}; `;
  const finish =
    `[ -e "$t" ] && chmod --reference="$t" "$tmp" 2>/dev/null; ` +
    `mv -f -- "$tmp" "$t" || { rm -f -- "$tmp"; exit ${DENIED_EXIT}; }`;

  // The install command runs without the signal: killing it mid-write would leave the temp file behind.
  let result;
  if (encoded.length + 2048 <= COMMAND_LENGTH_LIMIT_BYTES) {
    abortSignal?.throwIfAborted();
    result = await runShell(
      sandbox,
      install +
        `printf '%s' '${encoded}' | base64 -d > "$tmp" || { rm -f -- "$tmp"; exit ${DENIED_EXIT}; }; ` +
        finish,
      {},
    );
  } else {
    const scratch = scratchPath();
    try {
      for (let index = 0, start = 0; start < encoded.length; index++, start += BASE64_CHUNK_CHARS) {
        abortSignal?.throwIfAborted();
        await sandbox.filesystem.writeFile(
          `${scratch}.part.${partSuffix(index)}`,
          encoded.slice(start, start + BASE64_CHUNK_CHARS),
        );
      }
      abortSignal?.throwIfAborted();
      result = await runShell(
        sandbox,
        install +
          `cat -- ${quote(scratch)}.part.* | base64 -d > "$tmp" || { rm -f -- "$tmp"; exit ${DENIED_EXIT}; }; ` +
          finish,
        {},
      );
    } finally {
      await sandbox.runCommand(`rm -f -- ${quote(scratch)}.part.*`).catch(() => {});
    }
  }
  if (result.exitCode === IS_DIRECTORY_EXIT) {
    throw new Error(`Cannot write ${path}: it is a directory.`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`Failed to write ${path}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
}

function partSuffix(index: number): string {
  // `split -a 6` names parts aaaaaa, aaaaab, ...
  let name = '';
  for (let i = 0; i < 6; i++) {
    name = String.fromCharCode(97 + (index % 26)) + name;
    index = Math.floor(index / 26);
  }
  return name;
}
