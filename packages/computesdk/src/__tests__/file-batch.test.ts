import { describe, expect, it } from 'vitest';
import { BatchFileSystem } from '../provider/file-batch';
import type { FileEntry } from '../types/universal-instance';

class MemoryFileSystem extends BatchFileSystem {
  readonly files = new Map<string, string>();
  active = 0;
  maxActive = 0;

  async readFile(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`ENOENT: ${path}`);
    await this.track(async () => undefined);
    return content;
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.track(async () => {
      this.files.set(path, content);
    });
  }

  async readdir(path: string): Promise<FileEntry[]> {
    return [...this.files.keys()]
      .filter((file) => file.startsWith(`${path}/`))
      .map((file) => ({ name: file.slice(path.length + 1), type: 'file' as const }));
  }

  async mkdir(): Promise<void> {}

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async remove(path: string): Promise<void> {
    await this.track(async () => {
      this.files.delete(path);
    });
  }

  private async track(operation: () => Promise<void>): Promise<void> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await operation();
    } finally {
      this.active -= 1;
    }
  }
}

describe('BatchFileSystem', () => {
  it('reads many files in input order', async () => {
    const fs = new MemoryFileSystem();
    for (let i = 0; i < 20; i += 1) fs.files.set(`/file-${i}.txt`, `content-${i}`);

    const contents = await fs.readFileMany(
      Array.from({ length: 20 }, (_, i) => `/file-${i}.txt`)
    );

    expect(contents).toEqual(Array.from({ length: 20 }, (_, i) => `content-${i}`));
  });

  it('bounds concurrency instead of starting every operation at once', async () => {
    const fs = new MemoryFileSystem();
    const paths = Array.from({ length: 40 }, (_, i) => `/file-${i}.txt`);
    await fs.writeFileMany(paths.map((path, i) => ({ path, content: `v${i}` })));

    await fs.readFileMany(paths);
    expect(fs.maxActive).toBeLessThanOrEqual(8);
    expect(fs.maxActive).toBeGreaterThan(1);
  });

  it('writes and deletes many files', async () => {
    const fs = new MemoryFileSystem();
    const writes = [
      { path: '/one.txt', content: 'one' },
      { path: '/two.txt', content: 'two' },
      { path: '/three.txt', content: 'three' },
    ];

    await fs.writeFileMany(writes);
    expect([...fs.files.entries()]).toEqual(writes.map((write) => [write.path, write.content]));

    await fs.deleteFileMany(['/one.txt', '/three.txt']);
    expect([...fs.files.keys()]).toEqual(['/two.txt']);
  });

  it('rejects invalid batch input before touching the filesystem', async () => {
    const fs = new MemoryFileSystem();
    await expect(fs.readFileMany(['/ok.txt', ''])).rejects.toThrow(TypeError);
    await expect(fs.writeFileMany([{ path: '/ok.txt', content: 42 as never }])).rejects.toThrow(
      TypeError
    );
    await expect(fs.deleteFileMany('/not-an-array' as never)).rejects.toThrow(TypeError);
    expect(fs.files.size).toBe(0);
  });

  it('rejects with the underlying error when one operation fails', async () => {
    const fs = new MemoryFileSystem();
    fs.files.set('/present.txt', 'present');

    await expect(fs.readFileMany(['/present.txt', '/missing.txt'])).rejects.toThrow(/ENOENT/);
  });
});
