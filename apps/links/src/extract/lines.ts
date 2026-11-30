/**
 * Read complete lines of an append-only JSONL file from a byte offset.
 *
 * Only lines that end in a newline are returned, so a line still being written is read on a
 * later pass, from the offset this returns. Offsets are bytes, so they stay valid across
 * restarts and match what `stat` reports.
 */
export interface Line {
  /** Byte offset where the line starts. */
  offset: number;
  /** Bytes of the line, without the newline. */
  bytes: Buffer;
}

export async function* readLines(path: string, start = 0, end?: number): AsyncGenerator<Line> {
  const file = Bun.file(path);
  const size = end ?? file.size;
  let pos = start;
  let carry: Buffer | null = null;
  let carryStart = start;
  let chunk = 8 << 20;
  while (pos < size) {
    const next = Buffer.from(await file.slice(pos, Math.min(size, pos + chunk)).arrayBuffer());
    if (next.length === 0) break;
    const data: Buffer = carry ? Buffer.concat([carry, next]) : next;
    const base = carry ? carryStart : pos;
    pos += next.length;
    let lineStart = 0;
    for (;;) {
      const nl = data.indexOf(10, lineStart);
      if (nl === -1) break;
      yield { offset: base + lineStart, bytes: data.subarray(lineStart, nl) };
      lineStart = nl + 1;
    }
    if (lineStart < data.length) {
      carry = data.subarray(lineStart);
      carryStart = base + lineStart;
      if (lineStart === 0) chunk = Math.min(chunk * 2, 256 << 20); // a very long line: read more at once
    } else {
      carry = null;
      carryStart = pos;
    }
  }
}

/** Offset just past the last complete line read, given where reading started and the lines seen. */
export function endOf(line: Line): number {
  return line.offset + line.bytes.length + 1;
}
