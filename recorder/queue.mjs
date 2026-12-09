// The disk queue of recorded exchanges: append-only JSON lines, numbered, mode 600 in a mode 700 directory.
// Part B of the plan reads it with `readQueue(dir, afterSeq, limit)`; nothing here uploads. A line is written with one
// write call, and a line cut by a kill is removed at the next start, so numbers never repeat and never skip.
import { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, statfsSync, truncateSync, writeSync } from "node:fs";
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

/** Rows with a number above `afterSeq`, at most `limit`, oldest first. A cut last line is skipped. */
export function readQueue(dir, afterSeq, limit) {
  const qdir = join(dir, "queue");
  const files = segments(qdir);
  const rows = [];
  for (let i = 0; i < files.length && rows.length < limit; i++) {
    const nextFirst = i + 1 < files.length ? firstOf(files[i + 1]) : Infinity;
    if (nextFirst - 1 <= afterSeq) continue;
    for (const line of readFileSync(join(qdir, files[i]), "utf8").split("\n")) {
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row.seq > afterSeq) rows.push(row);
      if (rows.length >= limit) break;
    }
  }
  return rows;
}
