import { closeSync, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { QueueRow } from "./recorder-queue.mjs";

/**
 * Reads the queue of the recorder for the uploader. It is not in `recorder-queue.mjs`, because the recorder service runs a copy of
 * that file: a change of it restarts the service, which cuts the model calls that run through it.
 */

const firstOf = (file: string) => Number(/^seg-(\d+)\.jsonl$/.exec(file)?.[1]);
const causeOf = (error: unknown) => String((error as NodeJS.ErrnoException).code ?? (error as Error).message);

/** The segment files, oldest first. A folder that is not there is an empty queue; any other failure throws. */
function listing(qdir: string): string[] {
  try {
    return readdirSync(qdir).filter((f) => /^seg-\d+\.jsonl$/.test(f)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Rows with a number above `afterSeq`, at most `limit`, oldest first. A malformed line is skipped (`log` is told where). A
 * segment or a listing that cannot be read ends the read: the rows before it are returned and `stalled` names the cause, so
 * the caller never moves past rows it has not seen. A cut last line is skipped without a word.
 */
export function readQueue(dir: string, afterSeq: number, limit: number, log: (line: string) => void = () => {}): { rows: QueueRow[]; stalled: { file: string; error: string } | null } {
  const qdir = join(dir, "queue");
  const rows: QueueRow[] = [];
  let files: string[];
  try {
    files = listing(qdir);
  } catch (error) {
    return { rows, stalled: { file: "queue", error: causeOf(error) } };
  }
  for (let i = 0; i < files.length && rows.length < limit; i++) {
    const nextFirst = i + 1 < files.length ? firstOf(files[i + 1]!) : Infinity;
    if (nextFirst - 1 <= afterSeq) continue;
    try {
      readSegment(join(qdir, files[i]!), afterSeq, limit, rows, (n) => log(`queue: skipped a malformed line ${n} in ${files[i]}`));
    } catch (error) {
      return { rows, stalled: { file: files[i]!, error: causeOf(error) } };
    }
  }
  return { rows, stalled: null };
}

const BLOCK_BYTES = 1024 * 1024;
/** Where the last read of a segment found the end of the rows its caller had already: the next read of the segment starts there. */
let place = { file: "", ino: 0, seq: 0, offset: 0, line: 0 };

/** Adds the rows of one segment to `rows`. It reads block by block and stops at `limit`: a segment is 64 MiB, and one batch needs a small part of it. */
function readSegment(file: string, afterSeq: number, limit: number, rows: QueueRow[], malformed: (line: number) => void) {
  const fd = openSync(file, "r");
  try {
    const { ino, size } = fstatSync(fd);
    const known = place.file === file && place.ino === ino && place.seq <= afterSeq && place.offset <= size;
    let { offset, line } = known ? place : { offset: 0, line: 0 };
    let rest: Buffer = Buffer.alloc(0);
    for (let at = offset; ; ) {
      const block = Buffer.allocUnsafe(BLOCK_BYTES);
      const n = readSync(fd, block, 0, BLOCK_BYTES, at);
      at += n;
      let data: Buffer = Buffer.concat([rest, block.subarray(0, n)]);
      for (let end: number; (end = data.indexOf(10)) >= 0 || (n === 0 && data.length > 0); ) {
        const text = data.toString("utf8", 0, end < 0 ? data.length : end);
        offset += end < 0 ? data.length : end + 1;
        data = end < 0 ? Buffer.alloc(0) : data.subarray(end + 1);
        line += 1;
        if (!text) continue;
        let row: QueueRow;
        try {
          row = JSON.parse(text);
        } catch {
          // A cut last line has no line end.
          if (end >= 0) malformed(line);
          continue;
        }
        if (row.seq > afterSeq) rows.push(row);
        else if (end >= 0) place = { file, ino, seq: row.seq, offset, line };
        if (rows.length >= limit) return;
      }
      if (n === 0) return;
      rest = data;
    }
  } finally {
    closeSync(fd);
  }
}

/** The number of the newest row: 0 when the queue has none, null when the queue cannot be read now. */
export function lastSeq(dir: string): number | null {
  const qdir = join(dir, "queue");
  try {
    const files = listing(qdir);
    for (let i = files.length - 1; i >= 0; i--) {
      const seq = lastSeqOf(join(qdir, files[i]!));
      if (seq !== null) return seq;
    }
    return 0;
  } catch {
    return null;
  }
}

/** The number of the last whole row of a segment, or null when it has none. It reads from the end, as much as it needs. */
function lastSeqOf(file: string): number | null {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    for (let want = 64 * 1024; ; want *= 8) {
      const from = Math.max(0, size - want);
      const data = Buffer.alloc(size - from);
      const n = readSync(fd, data, 0, data.length, from);
      const lines = data.toString("utf8", 0, n).split("\n");
      // The first line is cut unless the read began with the file.
      for (let j = lines.length - 1; j >= (from > 0 ? 1 : 0); j--) {
        if (!lines[j]!) continue;
        try {
          return JSON.parse(lines[j]!).seq;
        } catch {
          // a cut last line: look one further back
        }
      }
      if (from === 0) return null;
    }
  } finally {
    closeSync(fd);
  }
}

