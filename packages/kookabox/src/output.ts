/** Keeps the end of a stream and counts all of it, so a chatty command can't fill the caller's memory. */
export class OutputTail {
  static readonly MAX_BYTES = 4 * 1024 * 1024;
  bytes = 0;
  private kept = 0;
  private chunks: { text: string; size: number }[] = [];

  add(text: string, lostBytes = 0): void {
    const size = Buffer.byteLength(text);
    this.bytes += size + lostBytes;
    this.kept += size;
    this.chunks.push({ text, size });
    // Whole chunks only: cutting one could split a character.
    while (this.chunks.length > 1 && this.kept - this.chunks[0]!.size >= OutputTail.MAX_BYTES) this.kept -= this.chunks.shift()!.size;
  }

  get truncated(): boolean {
    return this.bytes > this.kept;
  }

  text(): string {
    return this.chunks.map((chunk) => chunk.text).join('');
  }
}

/** The output fields of a `CommandResult`. */
export function outputOf(stdout: OutputTail, stderr: OutputTail) {
  return {
    stdout: stdout.text(),
    stderr: stderr.text(),
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
  };
}
