import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxError } from '@tangle-network/sandbox';

const write = vi.fn();
const read = vi.fn();
const uploadData = vi.fn();
const downloadText = vi.fn();

vi.mock('@tangle-network/sandbox', async (importOriginal) => {
  const original = await importOriginal<typeof import('@tangle-network/sandbox')>();
  return {
    ...original,
    Sandbox: class {
      async create() {
        return {
          id: 'sb-1',
          status: 'running',
          waitFor: async () => {},
          createReceipt: () => ({ outcome: 'created' }),
          write,
          read,
          fs: { uploadData, downloadText },
        };
      }
    },
  };
});

import { tangle } from '../index';

describe('tangle text files', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('writes small text inline and uploads text whose JSON form nears the gateway limit', async () => {
    const { filesystem } = await tangle({ apiKey: 'k' }).sandbox.create({});
    const plain = 'é'.repeat(600_000);
    // 200 KB of control characters is 1.2 MB once JSON escapes each one.
    const escaped = '\u0001'.repeat(200_000);
    await filesystem.writeFile('small', 'hello');
    await filesystem.writeFile('plain', plain);
    await filesystem.writeFile('escaped', escaped);
    expect(write.mock.calls).toEqual([['small', 'hello']]);
    expect(uploadData.mock.calls.map(([path]) => path)).toEqual(['plain', 'escaped']);
    expect(uploadData.mock.calls[0][1] === plain && uploadData.mock.calls[1][1] === escaped).toBe(true);
  });

  it('downloads text too large for an inline read, with a size bound', async () => {
    const { filesystem } = await tangle({ apiKey: 'k' }).sandbox.create({});
    read.mockRejectedValueOnce(new SandboxError('too large', { code: 'FILE_TOO_LARGE', status: 413 }));
    downloadText.mockResolvedValueOnce('large text');
    expect(await filesystem.readFile('large')).toBe('large text');
    expect(downloadText).toHaveBeenCalledWith('large', { maxBytes: 256 * 1024 * 1024, parallel: 4 });
  });

  it('reads small text inline and passes other read errors through', async () => {
    const { filesystem } = await tangle({ apiKey: 'k' }).sandbox.create({});
    read.mockResolvedValueOnce('hello');
    expect(await filesystem.readFile('small')).toBe('hello');
    const missing = new SandboxError('missing', { code: 'NOT_FOUND', status: 404 });
    read.mockRejectedValueOnce(missing);
    await expect(filesystem.readFile('absent')).rejects.toBe(missing);
    expect(downloadText).not.toHaveBeenCalled();
  });
});
