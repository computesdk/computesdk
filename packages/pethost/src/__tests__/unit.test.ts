import { describe, expect, it } from 'vitest';
import type { Command } from 'pethost/sandboxes';
import { pethost } from '../index';
import { commandText, exitCode, joinOutput } from '../commands';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('pethost standard sizes', () => {
  it.each([
    ['xs', undefined],
    ['sm', undefined],
    ['md', 'SMALL'],
    ['lg', 'DEFAULT'],
    ['xl', 'LARGE'],
    ['2xl', 'XLARGE'],
    ['3xl', undefined],
  ] as const)('%s', (sizeClass, size) => {
    const resolution = pethost({ token: 't' }).sizes.resolve(sizeClass);
    if (size) expect(resolution).toMatchObject({ status: 'supported', nativeOptions: { size } });
    else expect(resolution.status).toBe('unsupported');
  });

  it('rejects the native size alongside sizeClass', () => {
    expect(() => pethost({ token: 't' }).sizes.resolve('md', { size: 'SMALL' })).toThrow(/size/);
  });
});

describe('pethost commands', () => {
  it('exports the env so every part of a compound command sees it', () => {
    expect(commandText('echo "$A"; echo "$A"', { A: `a b $x 'q' "dq"` })).toBe(`export A="a b \\$x 'q' \\"dq\\""\necho "$A"; echo "$A"`);
    expect(commandText('true')).toBe('true');
    expect(() => commandText('true', { 'A-B': 'x' })).toThrow(/Invalid environment variable name/);
  });

  it('maps how a command ended to an exit code', () => {
    const ended = (fields: Partial<Command>) => ({ commandId: 'c', ...fields }) as Command;
    expect(exitCode(ended({ state: 'EXITED', exitCode: 3 }))).toBe(3);
    expect(exitCode(ended({ state: 'TIMED_OUT', exitCode: 137 }))).toBe(124);
    expect(() => exitCode(ended({ state: 'LOST' }))).toThrow(/lost/);
  });

  it('joins a first answer with the stream that followed it, by byte offsets', () => {
    // The stream replayed from before the first answer's text: it alone is the whole.
    expect(joinOutput('cdef', 6n, bytes('abcdefgh'), 8n)).toBe('abcdefgh');
    // The stream began inside the first answer's text: the overlap is not repeated.
    expect(joinOutput('abcdef', 6n, bytes('efgh'), 8n)).toBe('abcdefgh');
    // The stream began after the first answer ended: what lay between is gone.
    expect(joinOutput('ab', 2n, bytes('gh'), 8n)).toBe('abgh');
    // A command that wrote nothing more.
    expect(joinOutput('abc', 3n, bytes(''), 3n)).toBe('abc');
  });
});

describe('pethost config', () => {
  it('asks for a token before any call', async () => {
    const saved = process.env.PETHOST_TOKEN;
    delete process.env.PETHOST_TOKEN;
    try {
      await expect(pethost().instances.create()).rejects.toThrow(/PETHOST_TOKEN/);
    } finally {
      if (saved !== undefined) process.env.PETHOST_TOKEN = saved;
    }
  });

  it('refuses create options of other providers', async () => {
    await expect(pethost({ token: 't' }).instances.create({ memoryMiB: 4096 })).rejects.toThrow(/does not take memoryMiB/);
    await expect(pethost({ token: 't' }).instances.create({ templateId: 'a', snapshotId: 'b' })).rejects.toThrow(/not both/);
  });

  it('declares what pause and snapshots keep', () => {
    const provider = pethost({ token: 't' });
    expect(provider.instances.pause).toEqual({ memory: true });
    expect(provider.snapshot.capabilities).toMatchObject({ scope: 'rootfs', memory: false, source: 'kept', readiness: 'eventual' });
  });
});
