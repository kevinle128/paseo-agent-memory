import { brotliCompressSync, constants } from "node:zlib";

/**
 * Packs a large row: of its `raw` only the bytes go up that an earlier row does not hold. A coding tool sends its whole
 * conversation again with every request, so most of a request is a copy of the one before. Core rebuilds the row and checks it
 * against its digest.
 *
 * `raw` = for each op [n, at, len]: the next n bytes of `data`, then `len` bytes of the base from `at`; at the end the rest of `data`.
 */
export interface RowPack {
  /** The row with an empty `raw`. */
  row: Record<string, unknown>;
  base?: number;
  ops: [number, number, number][];
  /** base64 of the brotli of the bytes that the base does not hold. */
  data: string;
}

/** A row that Core has, which later rows can copy from. */
export interface Base {
  seq: number;
  /** Rows of one kind are compared with each other only. */
  group: string;
  bytes: Buffer;
  anchors: Map<string, number>;
  /** The number of an earlier row that this one holds nearly whole: the same conversation, one step on. Later rows need only this one. */
  replaces?: number;
}

/** Below this the message as a whole packs a row well enough. */
const MIN_BYTES = 3 * 1024;
/** Above this a row goes up as it is: the search would hold the one thread for too long. */
const MAX_BYTES = 8 * 1024 * 1024;
const WINDOW = 32;
/** About one row for each conversation that runs on the machine. One that falls out goes up whole again, with all its pictures. */
const KEEP_PER_GROUP = 64;
const KEEP_BYTES = 64 * 1024 * 1024;

/**
 * The places of `b` that its own content picks (about 1 in 64), each with the bytes that follow it. The same text gives the same
 * places wherever it stands, so equal parts of two rows are found without a compare at every byte.
 */
function anchorsOf(b: Buffer): Map<string, number> {
  const out = new Map<string, number>();
  let h = 0;
  for (let i = 0; i < b.length; i++) {
    h = (h << 8) | b[i]!;
    const at = i - 3;
    if (at >= 0 && Math.imul(h, 0x9e3779b1) >>> 26 === 0 && at + WINDOW <= b.length) out.set(b.toString("latin1", at, at + WINDOW), at);
  }
  return out;
}

function groupOf(row: Record<string, unknown>, bytes: Buffer): string {
  const path = row.kind === "req" ? bytes.toString("latin1", 0, 200).split(/[ ?\r]/, 2)[1] : "";
  return `${String(row.kind)} ${String(row.host)} ${path}`;
}

/** The packed row and what it leaves for later rows, or null when the row is no case for it. `row` is the redacted row that the digest covers. */
export function packRow(row: { seq: number; raw?: string; [key: string]: unknown }, bases: Base[]): { pack: RowPack; base: Base } | null {
  if (typeof row.raw !== "string" || row.raw.length < (MIN_BYTES * 4) / 3 || row.raw.length > (MAX_BYTES * 4) / 3) return null;
  const x = Buffer.from(row.raw, "base64");
  if (x.toString("base64") !== row.raw) return null;
  const self: Base = { seq: row.seq, group: groupOf(row, x), bytes: x, anchors: anchorsOf(x) };
  // A sample is enough to choose the base.
  const every = Math.max(1, self.anchors.size >> 9);
  const sample = [...self.anchors.keys()].filter((_, i) => i % every === 0);
  let best: Base | undefined;
  let most = 0;
  for (const b of bases) {
    if (b.group !== self.group) continue;
    let shared = 0;
    for (const key of sample) if (b.anchors.has(key)) shared++;
    if (shared >= most && shared > 0) [best, most] = [b, shared];
  }
  const ops: RowPack["ops"] = [];
  const fresh: Buffer[] = [];
  let done = 0;
  if (best) {
    const y = best.bytes;
    for (const [key, at] of [...self.anchors].sort((a, b) => a[1] - b[1])) {
      if (at < done) continue;
      const found = best.anchors.get(key);
      if (found === undefined) continue;
      let [a, b] = [at, found];
      while (a > done && b > 0 && x[a - 1] === y[b - 1]) (a--, b--);
      let [e, f] = [at + WINDOW, found + WINDOW];
      while (e < x.length && f < y.length && x[e] === y[f]) (e++, f++);
      ops.push([a - done, b, e - a]);
      fresh.push(x.subarray(done, a));
      done = e;
    }
  }
  fresh.push(x.subarray(done));
  if (best && ops.reduce((sum, op) => sum + op[2], 0) >= best.bytes.length * 0.8) self.replaces = best.seq;
  const data = brotliCompressSync(Buffer.concat(fresh), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }).toString("base64");
  return { pack: { row: { ...row, raw: "" }, ...(best && ops.length > 0 ? { base: best.seq } : {}), ops, data }, base: self };
}

/** `bases` with the new ones, without those that a newer one replaces and the oldest above the limits. */
export function keepBases(bases: Base[], added: Base[]): Base[] {
  const count = new Map<string, number>();
  let bytes = 0;
  const all = [...bases, ...added];
  const replaced = new Set(all.map((b) => b.replaces));
  return all
    .reverse()
    .filter((b) => {
      if (replaced.has(b.seq)) return false;
      const n = (count.get(b.group) ?? 0) + 1;
      count.set(b.group, n);
      return n <= KEEP_PER_GROUP && (bytes += b.bytes.length) <= KEEP_BYTES;
    })
    .reverse();
}
