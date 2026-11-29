import { posix } from 'node:path';
import type { FileEntry } from 'computesdk';
import type { FileChangeInput, WriteFilesResponse } from 'pethost/sandboxes';
import { isCode } from './client';
import type { PethostSandbox } from './client';

const MIB = 1024 * 1024;
/** ReadFile answers at most 1 MiB; a larger file comes whole through a download link. */
const READ_CHUNK_BYTES = MIB;
/** WriteFiles takes up to 17 MiB a call; past this, a file goes through an upload link. */
const WRITE_INLINE_BYTES = 8 * MIB;

async function change(sandbox: PethostSandbox, verb: string, path: string, file: FileChangeInput): Promise<void> {
  const answer: WriteFilesResponse = await sandbox.client.writeFiles({ sandboxId: sandbox.sandboxId, changes: [{ path, ...file } as FileChangeInput] });
  if (answer.doneCount < 1) throw new Error(`Pethost could not ${verb} ${path}: ${answer.failureMessage || 'unknown failure'}`);
}

/** A link's URL holds its own token; it must not show in an error. */
async function transfer(url: string, init: RequestInit, what: string): Promise<Response> {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`Pethost ${what} failed (HTTP ${response.status}).`);
  return response;
}

export async function readFile(sandbox: PethostSandbox, path: string): Promise<string> {
  const file = await sandbox.client.readFile({ sandboxId: sandbox.sandboxId, path, lengthBytes: BigInt(READ_CHUNK_BYTES) });
  if (file.sizeBytes > BigInt(READ_CHUNK_BYTES)) {
    const link = await sandbox.client.createLink({ sandboxId: sandbox.sandboxId, downloadPath: path });
    const response = await transfer(link.url, {}, `download of ${path}`);
    return new TextDecoder().decode(await response.arrayBuffer());
  }
  if (file.content === 'text') return file.text;
  if (file.content === 'data') return new TextDecoder().decode(file.data);
  return '';
}

export async function writeFile(sandbox: PethostSandbox, path: string, content: string): Promise<void> {
  if (Buffer.byteLength(content) <= WRITE_INLINE_BYTES) {
    await change(sandbox, 'write', path, { text: content });
    return;
  }
  const link = await sandbox.client.createLink({ sandboxId: sandbox.sandboxId, uploadPath: path });
  const response = await transfer(link.url, { method: 'PUT', body: Buffer.from(content) }, `upload of ${path}`);
  await response.body?.cancel();
}

export async function mkdir(sandbox: PethostSandbox, path: string): Promise<void> {
  await change(sandbox, 'make the directory', path, { makeDirectory: {} });
}

export async function remove(sandbox: PethostSandbox, path: string): Promise<void> {
  await change(sandbox, 'delete', path, { delete: {} });
}

export async function readdir(sandbox: PethostSandbox, path: string): Promise<FileEntry[]> {
  const entries: FileEntry[] = [];
  let pageToken: string | undefined;
  do {
    const page = await sandbox.client.listFiles({ sandboxId: sandbox.sandboxId, path, pageToken });
    for (const file of page.files) {
      entries.push({
        name: posix.basename(file.path),
        type: file.kind === 'DIRECTORY' ? 'directory' : 'file',
        size: Number(file.sizeBytes),
        modified: file.modifyTime,
      });
    }
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return entries;
}

export async function exists(sandbox: PethostSandbox, path: string): Promise<boolean> {
  try {
    await sandbox.client.listFiles({ sandboxId: sandbox.sandboxId, path });
    return true;
  } catch (error) {
    if (isCode(error, 'NOT_FOUND')) return false;
    // Something there that the user may not list is still there.
    if (isCode(error, 'PERMISSION_DENIED')) return true;
    throw error;
  }
}
