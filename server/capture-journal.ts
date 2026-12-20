import { mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeAtomic } from "./harness-files";

/**
 * The turn ends and marks that Core has not confirmed, kept apart from the state file so that a lost state file loses none of
 * them. One JSON line per change: `end` puts a turn end (a later line for the same turn replaces it), `mark` turns it into a
 * mark, `ack` removes it. A line is flushed to disk before `append` returns. When the lines of acked turns make up more than
 * half of the file, it is written again with the live turns only.
 */
export type JournalOp<E, M> = { op: "end"; id: string; end: E } | { op: "mark"; id: string; mark: M } | { op: "ack"; id: string };

const COMPACT_MIN_LINES = 16;

export function createJournal<E, M>(file: string) {
  let live = new Map<string, { end?: E; mark?: M }>();
  const linesOf = new Map<string, number>();
  let lines = 0;
  let dead = 0;
  let chain: Promise<unknown> = Promise.resolve();

  function apply(op: JournalOp<E, M>) {
    lines += 1;
    linesOf.set(op.id, (linesOf.get(op.id) ?? 0) + 1);
    const have = live.get(op.id);
    if (op.op === "ack") {
      live.delete(op.id);
      dead += linesOf.get(op.id) ?? 0;
      linesOf.delete(op.id);
    } else if (op.op === "mark") live.set(op.id, { mark: op.mark });
    // A turn end that arrives after its mark is stale: the mark has all it held.
    else if (!have?.mark) live.set(op.id, { end: op.end });
  }

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  async function rewrite() {
    const kept = [...live.entries()].map(([id, v]) => JSON.stringify(v.mark ? { op: "mark", id, mark: v.mark } : { op: "end", id, end: v.end }));
    await writeAtomic(file, kept.length ? `${kept.join("\n")}\n` : "", true);
    lines = kept.length;
    dead = 0;
    linesOf.clear();
    for (const id of live.keys()) linesOf.set(id, 1);
  }

  return {
    /** Reads the file again from the start. Lines that cannot be read are skipped; the rest is kept. */
    async load(): Promise<{ ends: E[]; marks: M[] }> {
      live = new Map();
      linesOf.clear();
      lines = 0;
      dead = 0;
      const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          apply(JSON.parse(line) as JournalOp<E, M>);
        } catch {
          // a line cut by a kill: the turn it described is noted again by its owner or lost with the line
        }
      }
      return { ends: [...live.values()].flatMap((v) => (v.end && !v.mark ? [v.end] : [])), marks: [...live.values()].flatMap((v) => (v.mark ? [v.mark] : [])) };
    },
    append(ops: JournalOp<E, M>[]): Promise<void> {
      // With nothing to add it still waits for the writes in progress.
      for (const op of ops) apply(op);
      return serial(async () => {
        if (ops.length === 0) return;
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const handle = await open(file, "a", 0o600);
        try {
          await handle.appendFile(ops.map((op) => `${JSON.stringify(op)}\n`).join(""));
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (lines >= COMPACT_MIN_LINES && dead * 2 > lines) await rewrite();
      });
    },
    /** Drops the file and every turn it held. */
    clear(rm: () => Promise<void>): Promise<void> {
      live = new Map();
      linesOf.clear();
      lines = 0;
      dead = 0;
      return serial(rm);
    },
  };
}
