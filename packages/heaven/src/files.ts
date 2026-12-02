import { ShellFileSystem } from '@computesdk/provider';
import type { CommandResult, FileEntry, RunCommandOptions } from 'computesdk';
import { HeavenError, longCall, send } from './client';
import type { HeavenComputer } from './client';
import { quote } from './commands';

type Run = (computer: HeavenComputer, command: string, options?: RunCommandOptions) => Promise<CommandResult>;

/** Directory operations run as shell commands; file contents go through Heaven's own upload and download. */
const shell = (computer: HeavenComputer, run: Run) => new ShellFileSystem((command, options) => run(computer, command, options));

/** Reads a file through Heaven's download, which streams it whole at any size. */
export async function readFile(computer: HeavenComputer, path: string): Promise<string> {
  try {
    return await longCall(computer.config, async () => {
      const response = await send(computer.config, 'GET', '/v1/computer/exec', { query: { computer: computer.name, download: path } });
      return response.text();
    });
  } catch (error) {
    if (error instanceof HeavenError && error.kind === 'not_found') {
      throw new Error(`ENOENT: no such file or directory, open '${path}' (${error.message})`);
    }
    throw error;
  }
}

function upload(computer: HeavenComputer, path: string, content: string): Promise<Response> {
  return longCall(computer.config, () => send(computer.config, 'POST', '/v1/computer/exec', {
    query: { computer: computer.name, upload: path, mode: '0644' },
    body: new TextEncoder().encode(content),
  }));
}

/**
 * Writes a file through Heaven's upload: the bytes are written beside the
 * old file and renamed into place once whole. A missing parent directory is
 * made first, as `mkdir -p` would.
 */
export async function writeFile(computer: HeavenComputer, path: string, content: string, run: Run): Promise<void> {
  try {
    await upload(computer, path, content);
  } catch (error) {
    if (!(error instanceof HeavenError) || error.kind !== 'not_found') throw error;
    const made = await run(computer, `mkdir -p "$(dirname ${quote(path)})"`);
    if (made.exitCode !== 0) throw error;
    await upload(computer, path, content);
  }
}

export const mkdir = (computer: HeavenComputer, path: string, run: Run): Promise<void> => shell(computer, run).mkdir(path);
export const readdir = (computer: HeavenComputer, path: string, run: Run): Promise<FileEntry[]> => shell(computer, run).readdir(path);
export const exists = (computer: HeavenComputer, path: string, run: Run): Promise<boolean> => shell(computer, run).exists(path);
export const remove = (computer: HeavenComputer, path: string, run: Run): Promise<void> => shell(computer, run).remove(path);
