// The disk queue of recorded exchanges: append-only JSON lines, numbered, mode 600 in a mode 700 directory.
// Part B of the plan reads it with `readQueue(dir, afterSeq, limit)`; nothing here uploads. A line is written with one
// write call, and a line cut by a kill is removed at the next start, so numbers never repeat and never skip.
import { unlinkSync, accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, statfsSync, truncateSync, writeSync } from "node:fs";
import { join } from "node:path";

const SEGMENT_BYTES = 64 * 1024 * 1024;
const name = (first) => `seg-${String(first).padStart(12, "0")}.jsonl`;
const firstOf = (file) => Number(/^seg-(\d+)\.jsonl$/.exec(file)?.[1]);

function segments(qdir) {
  return readdirSync(qdir)
    .filter((f) => /^seg-\d+\.jsonl$/.test(f))
    .sort();
}

/** Cuts a trailing partial line and returns the last complete row's seq (0 when the file has none). */
function repair(file) {
  const data = readFileSync(file);
  const end = data.lastIndexOf(10) + 1;
  if (end < data.length) truncateSync(file, end);
  const lines = data.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]).seq;
    } catch {
      // a damaged line inside the file: look further back
    }
  }
  return 0;
}

export function openQueue(dir, options = {}) {
  const limit = options.segmentBytes ?? SEGMENT_BYTES;
  const qdir = join(dir, "queue");
  mkdirSync(qdir, { recursive: true, mode: 0o700 });
  chmodSync(qdir, 0o700);
  const files = segments(qdir);
  let seq = 0;
  let current = null;
  if (files.length) {
    const last = join(qdir, files[files.length - 1]);
    seq = repair(last) || firstOf(files[files.length - 1]) - 1;
    current = last;
  }
  let fd = null;
  const open = (file) => {
    if (fd !== null) closeSync(fd);
    fd = openSync(file, "a", 0o600);
    chmodSync(file, 0o600);
    current = file;
  };
  open(current ?? join(qdir, name(1)));
  const failWith = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  return {
    /** Throws when a write would fail now: a lost permission or (under 8 MiB free) a full disk. Writes nothing. */
    probe() {
      if (options.faultFile && existsSync(options.faultFile)) failWith(readFileSync(options.faultFile, "utf8").trim() || "EIO");
      try {
        accessSync(qdir, constants.W_OK);
        accessSync(current, constants.W_OK);
        const fs = statfsSync(qdir);
        if (fs.bavail * fs.bsize < 8 * 1024 * 1024) failWith("ENOSPC");
      } catch (error) {
        throw error.code ? error : Object.assign(error, { code: "EIO" });
      }
    },
    /** Adds a row and returns its number. */
    append(row) {
      // Test only: while this file exists every append fails with the code inside it (a full disk, a lost permission).
      if (options.faultFile && existsSync(options.faultFile)) {
        const code = readFileSync(options.faultFile, "utf8").trim() || "EIO";
        throw Object.assign(new Error(code), { code });
      }
      if (fstatSync(fd).size >= limit) open(join(qdir, name(seq + 1)));
      const next = seq + 1;
      const data = Buffer.from(`${JSON.stringify({ t: Date.now(), ...row, seq: next })}\n`);
      const before = fstatSync(fd).size;
      try {
        let at = 0;
        while (at < data.length) at += writeSync(fd, data, at);
      } catch (error) {
        // A line cut in the middle would swallow the next one: take the part back, and keep the number for the next row.
        try {
          ftruncateSync(fd, before);
        } catch {
          // the file cannot be changed at all; the repair at the next start cuts a partial line
        }
        throw error;
      }
      seq = next;
      return seq;
    },
    close() {
      if (fd !== null) closeSync(fd);
      fd = null;
    },
  };
}

/** The segment files, oldest first. A directory that is not there is an empty queue; any other failure throws. */
function listing(qdir) {
  try {
    return segments(qdir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Rows with a number above `afterSeq`, at most `limit`, oldest first. A malformed line is skipped (`log` is told where). A
 * segment or a listing that cannot be read ends the read: the rows before it are returned and `stalled` names the cause, so
 * the caller never moves past rows it has not seen. A cut last line is skipped without a word.
 */
export function readQueue(dir, afterSeq, limit, log = () => {}) {
  const qdir = join(dir, "queue");
  const rows = [];
  let files;
  try {
    files = listing(qdir);
  } catch (error) {
    return { rows, stalled: { file: "queue", error: String(error.code ?? error.message) } };
  }
  for (let i = 0; i < files.length && rows.length < limit; i++) {
    const nextFirst = i + 1 < files.length ? firstOf(files[i + 1]) : Infinity;
    if (nextFirst - 1 <= afterSeq) continue;
    let text;
    try {
      text = readFileSync(join(qdir, files[i]), "utf8");
    } catch (error) {
      return { rows, stalled: { file: files[i], error: String(error.code ?? error.message) } };
    }
    const lines = text.split("\n");
    for (let n = 0; n < lines.length; n++) {
      if (!lines[n]) continue;
      let row;
      try {
        row = JSON.parse(lines[n]);
      } catch {
        if (n < lines.length - 1) log(`queue: skipped a malformed line ${n + 1} in ${files[i]}`);
        continue;
      }
      if (row.seq > afterSeq) rows.push(row);
      if (rows.length >= limit) break;
    }
  }
  return { rows, stalled: null };
}

/**
 * The number of the newest row: 0 when the queue has none, null when the queue cannot be read now. Part B of the plan reads
 * it to place a turn end.
 */
export function lastSeq(dir) {
  const qdir = join(dir, "queue");
  try {
    const files = listing(qdir);
    for (let i = files.length - 1; i >= 0; i--) {
      const lines = readFileSync(join(qdir, files[i]), "utf8").split("\n");
      for (let j = lines.length - 1; j >= 0; j--) {
        if (!lines[j]) continue;
        try {
          return JSON.parse(lines[j]).seq;
        } catch {
          // a cut last line: look one further back
        }
      }
    }
    return 0;
  } catch {
    return null;
  }
}

/**
 * Deletes the segments that lie wholly at or below `seq` (every number in them has been acked by Core). The newest segment is
 * never deleted: the recorder holds it open and appends to it. Returns how many files went.
 */
export function pruneBelow(dir, seq) {
  const qdir = join(dir, "queue");
  let files;
  try {
    files = segments(qdir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (let i = 0; i + 1 < files.length; i++) {
    if (firstOf(files[i + 1]) - 1 <= seq) {
      try {
        unlinkSync(join(qdir, files[i]));
        removed += 1;
      } catch {
        // a file that is already gone, or cannot be removed now: the next ack tries again
      }
    }
  }
  return removed;
}
