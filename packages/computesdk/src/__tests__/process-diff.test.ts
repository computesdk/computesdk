import { describe, expect, it } from 'vitest';
import { emitProcessDiff } from '../provider/factory';

function collect() {
  const chunks: string[] = [];
  return { chunks, emit: (chunk: string) => chunks.push(chunk) };
}

describe('emitProcessDiff', () => {
  it('emits a multi-byte character split across snapshots whole, not as replacements', () => {
    const seen = { bytes: 0 };
    const { chunks, emit } = collect();
    // First byte of 'é' counted, character withheld until complete.
    emitProcessDiff(seen, '', 1, emit);
    emitProcessDiff(seen, 'é', 2, emit);
    expect(chunks.join('')).toBe('é');
  });

  it('keeps ASCII split correctly around a split character', () => {
    const seen = { bytes: 0 };
    const { chunks, emit } = collect();
    emitProcessDiff(seen, 'a', 2, emit);
    emitProcessDiff(seen, 'aé', 3, emit);
    expect(chunks.join('')).toBe('aé');
  });

  it('delivers 3- and 4-byte characters split over several polls', () => {
    const seenEuro = { bytes: 0 };
    const euro = collect();
    emitProcessDiff(seenEuro, '', 1, euro.emit);
    emitProcessDiff(seenEuro, '', 2, euro.emit);
    emitProcessDiff(seenEuro, '€', 3, euro.emit);
    expect(euro.chunks.join('')).toBe('€');

    const seenEmoji = { bytes: 0 };
    const emoji = collect();
    emitProcessDiff(seenEmoji, '', 1, emoji.emit);
    emitProcessDiff(seenEmoji, '', 2, emoji.emit);
    emitProcessDiff(seenEmoji, '', 3, emoji.emit);
    emitProcessDiff(seenEmoji, '😀', 4, emoji.emit);
    expect(emoji.chunks.join('')).toBe('😀');
  });

  it('emits only the incremental tail for plain ASCII growth', () => {
    const seen = { bytes: 0 };
    const { chunks, emit } = collect();
    emitProcessDiff(seen, 'hello', 5, emit);
    emitProcessDiff(seen, 'hello world', 11, emit);
    emitProcessDiff(seen, 'hello world', 11, emit);
    expect(chunks).toEqual(['hello', ' world']);
  });

  it('still advances the byte counter when no emit callback is given', () => {
    const seen = { bytes: 0 };
    emitProcessDiff(seen, 'hello', 5, undefined);
    expect(seen.bytes).toBe(5);
    const { chunks, emit } = collect();
    emitProcessDiff(seen, 'hello!', 6, emit);
    expect(chunks).toEqual(['!']);
  });
});
