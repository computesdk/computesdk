/**
 * Batch filesystem operations shared by every filesystem implementation.
 *
 * Providers expose single-file primitives. Building the batch API here keeps
 * ordering, bounded concurrency and input validation identical whether the
 * provider uses its native file API or the shell fallback.
 */
import type { FileEntry, FileWrite, InstanceFileSystem } from './types/index.js';

/** Enough parallelism to hide per-call latency without flooding a provider. */
const FILE_BATCH_CONCURRENCY = 8;

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  operation: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await operation(items[index], index);
    }
  });
  // Wait for every worker before surfacing a failure, so the caller never
  // destroys an instance while batch operations are still running.
  const settled = await Promise.allSettled(workers);
  const failure = settled.find((result) => result.status === 'rejected');
  if (failure && failure.status === 'rejected') throw failure.reason;
  return results;
}

function assertPaths(paths: readonly string[], method: string): void {
  if (!Array.isArray(paths)) {
    throw new TypeError(`${method} expects an array of file paths`);
  }
  for (const path of paths) {
    if (typeof path !== 'string' || path.length === 0) {
      throw new TypeError(`${method} expects non-empty string paths`);
    }
  }
}

function assertWrites(files: readonly FileWrite[], method: string): void {
  if (!Array.isArray(files)) {
    throw new TypeError(`${method} expects an array of { path, content } entries`);
  }
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || file.path.length === 0) {
      throw new TypeError(`${method} expects every entry to have a non-empty string path`);
    }
    if (typeof file.content !== 'string') {
      throw new TypeError(`${method} expects every entry to have string content`);
    }
  }
}

/**
 * Base class for filesystem implementations. Subclasses provide the single
 * file primitives; the batch methods are derived from them in order.
 */
export abstract class BatchFileSystem implements InstanceFileSystem {
  abstract readFile(path: string): Promise<string>;
  abstract writeFile(path: string, content: string): Promise<void>;
  abstract readdir(path: string): Promise<FileEntry[]>;
  abstract mkdir(path: string): Promise<void>;
  abstract exists(path: string): Promise<boolean>;
  abstract remove(path: string): Promise<void>;

  /**
   * Read several files concurrently. Results keep the input order, and the
   * first failure rejects the whole call.
   */
  async readFileMany(paths: readonly string[]): Promise<string[]> {
    assertPaths(paths, 'readFileMany');
    return mapLimited(paths, FILE_BATCH_CONCURRENCY, (path) => this.readFile(path));
  }

  /**
   * Write several files concurrently. Entries are independent; a failure
   * leaves already-completed writes in place and rejects with that error.
   */
  async writeFileMany(files: readonly FileWrite[]): Promise<void> {
    assertWrites(files, 'writeFileMany');
    await mapLimited(files, FILE_BATCH_CONCURRENCY, (file) => this.writeFile(file.path, file.content));
  }

  /**
   * Remove several files or directories concurrently. Like `remove`, this is
   * idempotent for paths that no longer exist.
   */
  async deleteFileMany(paths: readonly string[]): Promise<void> {
    assertPaths(paths, 'deleteFileMany');
    await mapLimited(paths, FILE_BATCH_CONCURRENCY, (path) => this.remove(path));
  }
}
