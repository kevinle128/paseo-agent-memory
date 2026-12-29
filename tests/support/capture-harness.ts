import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { brotliDecompressSync, gzipSync } from "node:zlib";
import { afterEach } from "vitest";
import { openQueue } from "../../server/recorder-queue.mjs";
import { CAPTURE_MESSAGE_BYTES } from "../../server/capture-transport";
import { type GitBlob, type GitBlobRef, type GitCapture, type GitManifest } from "../../server/capture-git";
import { createCaptureUploader, type CaptureBatchBody, type CapturePart, type CaptureReply, type PartRef, type PackedRow, type Range, type RowRef, type WireMark } from "../../server/capture-uploader";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const wireBytes = (body: unknown) => 34 + gzipSync(JSON.stringify(body)).length;

interface Stream {
  through: number;
  /** seq to digest of the stored row; a row of an older plugin has none, and no digest ever clashes with it. */
  rows: Map<number, string | undefined>;
  /** Ranges that are covered and wait for a row. */
  gaps: Range[];
  /** Ranges the plugin reported gone. */
  gone: Range[];
  /** Batches that arrived ahead of a hole, by batch id. */
  pieces: Map<string, CaptureBatchBody>;
}

/**
 * What Core does with a capture message, as far as the uploader can tell: the receive rules of the socket path (a batch ahead of
 * `through + 1` waits as a piece, the 5th piece behind a hole names the hole, the 10th makes Core process past it as a pending
 * gap), a digest that differs from the stored row is a conflict, and the two cursors.
 */
export class FakeCore {
  /** Every stored batch, as Core put its references back together. */
  batches = new Map<string, CaptureBatchBody>();
  rows = new Map<string, number[]>();
  marks: (Omit<WireMark, "tool" | "key" | "ended_at"> & Partial<WireMark>)[] = [];
  streams = new Map<string, Stream>();
  lost: { turn_id: string }[] = [];
  /** Mark digests by turn id. */
  turns = new Map<string, string | undefined>();
  down = 0;
  /** A 400 without the code Core gives a row it finds invalid: a body broken on the way. */
  codeless = false;
  /** The next answers that never come back after the batch was stored (a lost ack). */
  loseAcks = 0;
  calls = 0;
  /** An answer for a batch that Core refuses, or null to take it. */
  refuse: (b: CaptureBatchBody) => number | { status: number; code?: string } | null = () => null;
  /** Parts staged by the part route, by `stream:seq:upload_id`, then by index. */
  staged = new Map<string, Map<number, string>>();
  partCalls: CapturePart[] = [];
  /** Core takes packed rows and says so; `forgets` makes it lose the rows that packed ones copy from. */
  packs = false;
  forgets = false;
  /** The whole rows Core stored, by stream and number. */
  whole = new Map<string, Record<string, unknown>>();
  /** Every body that reached the batch route, as sent (references not yet resolved). */
  wire: CaptureBatchBody[] = [];
  /** An answer for a part that Core refuses, "throw" for a lost connection, or null to take it. */
  refusePart: (p: CapturePart) => number | "throw" | { status: number; code?: string } | null = () => null;
  /** Size of every request as the transport would send it (header and gzip); one above the message limit is refused as the transport does. */
  wireSizes: number[] = [];
  /** The git values Core holds, by hash (bytes put back together from the chunks). */
  gitBlobs = new Map<string, Buffer>();
  /** The next batches that find a staged git value wrong: Core drops its chunks and asks for all of them again. */
  gitRestarts = 0;
  /** The ranges Core names as lost buffered pieces, until the plugin sends them again. */
  resend: Range[] = [];
  /** Every ack Core gave, in order. */
  replies: CaptureReply[] = [];

  private tooLarge(body: unknown): boolean {
    const size = wireBytes(body);
    this.wireSizes.push(size);
    return size > CAPTURE_MESSAGE_BYTES;
  }
  stream = (id: string): Stream => {
    let s = this.streams.get(id);
    if (!s) this.streams.set(id, (s = { through: 0, rows: new Map(), gaps: [], gone: [], pieces: new Map() }));
    return s;
  };
  throughOf = (id?: string) => this.stream(id ?? [...this.streams.keys()][0]!).through;
  /** A Core restart: what only memory held (the buffered pieces) is gone, the stored rows stay. */
  restart() {
    for (const s of this.streams.values()) s.pieces.clear();
  }

  postPart = async (p: CapturePart): Promise<CaptureReply> => {
    this.partCalls.push(p);
    if (this.tooLarge(p)) return { status: 413, code: "too_large_local" };
    const refused = this.refusePart(p);
    if (refused === "throw") throw new Error("offline");
    if (refused !== null) return typeof refused === "number" ? { status: refused } : refused;
    const key = `${p.stream_id}:${p.seq}:${p.upload_id}`;
    const have = this.staged.get(key) ?? new Map<number, string>();
    have.set(p.index, p.data);
    this.staged.set(key, have);
    return { status: 200 };
  };

  /** Puts a reference back together as Core does. A cut that lacks parts names them; one that cannot be right says restart. */
  private rebuild(stream: string, seq: number, ref: PartRef): { text: string } | { reply: CaptureReply } {
    const have = this.staged.get(`${stream}:${seq}:${ref.upload_id}`);
    if (!have) return { reply: { status: 409, code: "parts_missing", restart: true } };
    const missing = Array.from({ length: ref.total }, (_, i) => i).filter((i) => !have.has(i));
    if (missing.length > 0) return { reply: { status: 409, code: "parts_missing", partsMissing: missing } };
    const text = Array.from({ length: ref.total }, (_, i) => have.get(i) ?? "").join("");
    const bytes = Buffer.from(text, "utf8");
    return bytes.length === ref.size && createHash("sha256").update(bytes).digest("hex") === ref.sha256 ? { text } : { reply: { status: 409, code: "parts_missing", restart: true } };
  }

  /** Core's rule for one round of git values: a value it holds needs no chunks; the others must be fully staged, else it names what lacks. */
  private blobsLacking(streamId: string, refs: GitBlobRef[]): NonNullable<CaptureReply["blobsMissing"]> {
    const report: NonNullable<CaptureReply["blobsMissing"]> = [];
    for (const ref of refs) {
      if (this.gitBlobs.has(ref.sha256) || report.some((r) => r.sha256 === ref.sha256)) continue;
      const have = new Map<number, string>();
      for (const [key, chunks] of this.staged) if (key.startsWith(`${streamId}:`) && key.endsWith(`:${ref.sha256}`)) for (const [i, d] of chunks) have.set(i, d);
      const missing = Array.from({ length: ref.total }, (_, i) => i).filter((i) => !have.has(i));
      if (missing.length > 0) {
        report.push({ sha256: ref.sha256, missing });
        continue;
      }
      const bytes = Buffer.concat(Array.from({ length: ref.total }, (_, i) => Buffer.from(have.get(i)!, "base64")));
      if (this.gitRestarts > 0 || bytes.length !== ref.size || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) {
        this.gitRestarts = Math.max(0, this.gitRestarts - 1);
        for (const key of [...this.staged.keys()]) if (key.endsWith(`:${ref.sha256}`)) this.staged.delete(key);
        report.push({ sha256: ref.sha256, restart: true });
        continue;
      }
      this.gitBlobs.set(ref.sha256, bytes);
    }
    return report;
  }

  /** Core asks for the manifests first; only when it holds them does it read them and ask for the values they name. */
  private gitMissing(b: CaptureBatchBody): CaptureReply | null {
    const manifests = b.turns.flatMap((m) => (m.git?.manifest ? [m.git.manifest] : []));
    let report = this.blobsLacking(b.stream_id, manifests);
    if (report.length === 0) {
      const inner: GitBlobRef[] = [];
      const add = (v: GitBlob | undefined) => void (v !== undefined && typeof v !== "string" && inner.push(v));
      for (const ref of manifests) {
        const m = JSON.parse(this.gitBlobs.get(ref.sha256)!.toString("utf8")) as GitManifest;
        for (const r of m.checkpoint?.repos ?? []) add(r.patch);
        for (const r of m.changes?.repos ?? []) {
          add(r.diff);
          for (const u of r.untracked) add(u.data);
        }
      }
      report = this.blobsLacking(b.stream_id, inner);
    }
    return report.length > 0 ? { status: 409, code: "parts_missing", blobsMissing: report } : null;
  }

  post = async (wire: CaptureBatchBody): Promise<CaptureReply> => {
    this.wire.push(wire);
    if (this.tooLarge(wire)) return { status: 413, code: "too_large_local" };
    const lacking = this.gitMissing(wire);
    if (lacking) return lacking;
    let b = wire;
    const rowRef = wire.rows.find((r) => (r as RowRef).parts) as RowRef | undefined;
    const markRef = wire.turns.find((m) => typeof m.injected === "object" && m.injected !== null);
    if (rowRef || markRef) {
      const built = rowRef ? this.rebuild(wire.stream_id, rowRef.seq, rowRef.parts) : this.rebuild(wire.stream_id, markRef!.end_seq, (markRef!.injected as { parts: PartRef }).parts);
      if ("reply" in built) return built.reply;
      b = rowRef
        ? { ...wire, rows: wire.rows.map((r) => ((r as RowRef).parts ? { ...JSON.parse(built.text), d: (r as RowRef).d } : r)) }
        : { ...wire, turns: wire.turns.map((m) => (m === markRef ? { ...m, injected: built.text } : m)) };
    }
    const rows: Record<string, unknown>[] = [];
    for (const r of b.rows) {
      const row = (r as PackedRow).pack ? this.unpack(b.stream_id, r as PackedRow, rows) : (r as Record<string, unknown>);
      if (!row) return { status: 400, code: "invalid_param" };
      rows.push(row);
    }
    const reply = await this.accept({ ...b, rows: rows as CaptureBatchBody["rows"] });
    if (reply.status === 200) for (const r of rows) this.whole.set(`${b.stream_id}:${r.seq}`, r);
    return reply;
  };

  /** The row that a packed one stands for, or null when it cannot be rebuilt or does not match its digest. */
  private unpack(stream: string, r: PackedRow, batch: Record<string, unknown>[]): Record<string, unknown> | null {
    const { row, base, ops, data } = r.pack;
    const from = base === undefined || this.forgets ? undefined : (batch.find((b) => b.seq === base) ?? this.whole.get(`${stream}:${base}`));
    if (!this.packs || (base !== undefined && !from)) return null;
    const bytes = Buffer.from(String(from?.raw ?? ""), "base64");
    const fresh = brotliDecompressSync(Buffer.from(data, "base64"));
    let at = 0;
    const out = ops.flatMap(([n, b, len]) => [fresh.subarray(at, (at += n)), bytes.subarray(b, b + len)]);
    const whole = { ...row, raw: Buffer.concat([...out, fresh.subarray(at)]).toString("base64") };
    return sha(JSON.stringify(whole)) === r.d ? { ...whole, d: r.d } : null;
  }

  private covered(b: CaptureBatchBody): boolean {
    let next = b.from_seq;
    for (const r of b.rows) {
      if (r.seq !== next) return false;
      next = (r.kind === "gap" ? (r.gap_to as number) : r.seq) + 1;
    }
    return b.rows.length === 0 || next === b.to_seq + 1;
  }

  /** Stores one batch at or below `through + 1`. Null when it conflicts with what is held. */
  private store(s: Stream, b: CaptureBatchBody): boolean {
    for (const r of b.rows) {
      if (r.kind === "gap") continue;
      const d = r.d as string | undefined;
      const have = s.rows.get(r.seq);
      if (have !== undefined && d !== undefined && have !== d) return false;
    }
    for (const m of b.turns) if (this.turns.has(m.turn_id) && this.turns.get(m.turn_id) !== m.d) return false;
    const seen = this.rows.get(b.stream_id) ?? [];
    for (const r of b.rows) {
      if (r.kind === "gap") {
        const gap = { from: r.seq, to: r.gap_to as number };
        s.gaps = s.gaps.flatMap((g) => (g.to < gap.from || g.from > gap.to ? [g] : [...(g.from < gap.from ? [{ from: g.from, to: gap.from - 1 }] : []), ...(g.to > gap.to ? [{ from: gap.to + 1, to: g.to }] : [])]));
        s.gone.push(gap);
        continue;
      }
      if (!s.rows.has(r.seq)) {
        s.rows.set(r.seq, r.d as string | undefined);
        seen.push(r.seq);
        s.gaps = s.gaps.flatMap((g) => (r.seq < g.from || r.seq > g.to ? [g] : [...(r.seq > g.from ? [{ from: g.from, to: r.seq - 1 }] : []), ...(r.seq < g.to ? [{ from: r.seq + 1, to: g.to }] : [])]));
      }
    }
    this.rows.set(b.stream_id, seen);
    if (b.rows.length > 0) s.through = Math.max(s.through, b.to_seq);
    for (const m of b.turns) {
      if (!this.turns.has(m.turn_id)) this.marks.push(m);
      this.turns.set(m.turn_id, m.d);
    }
    for (const l of b.lost_marks ?? []) this.lost.push(l);
    this.batches.set(b.batch_id, b);
    return true;
  }

  private drain(s: Stream) {
    for (;;) {
      const next = [...s.pieces.values()].sort((a, c) => a.from_seq - c.from_seq)[0];
      if (next && next.from_seq <= s.through + 1) {
        s.pieces.delete(next.batch_id);
        this.store(s, next);
        continue;
      }
      if (next && s.pieces.size >= 10) {
        s.gaps.push({ from: s.through + 1, to: next.from_seq - 1 });
        s.through = next.from_seq - 1;
        continue;
      }
      return;
    }
  }

  private accept = async (b: CaptureBatchBody): Promise<CaptureReply> => {
    this.calls += 1;
    if (this.down > 0) {
      this.down -= 1;
      throw new Error("offline");
    }
    const refused = this.refuse(b);
    if (refused !== null) return typeof refused === "number" ? { status: refused, code: refused === 400 && !this.codeless ? "invalid_param" : undefined } : refused;
    if (!this.covered(b)) return { status: 400, code: "invalid_batch" };
    const s = this.stream(b.stream_id);
    const duplicate = this.batches.has(b.batch_id);
    if (b.rows.length > 0 && b.from_seq > s.through + 1) s.pieces.set(b.batch_id, b);
    else if (!this.store(s, b)) return { status: 409, code: "conflict" };
    this.drain(s);
    if (this.loseAcks > 0) {
      this.loseAcks -= 1;
      throw new Error("connection reset");
    }
    const lowest = [...s.pieces.values()].sort((a, c) => a.from_seq - c.from_seq)[0];
    const firstGap = Math.min(...s.gaps.map((g) => g.from), Infinity);
    const out: CaptureReply = {
      status: s.pieces.has(b.batch_id) ? 202 : 200,
      duplicate,
      through: s.through,
      storedThrough: Math.min(s.through, firstGap - 1),
      gaps: s.gaps.map((g) => ({ ...g })),
      buffered: s.pieces.size,
      resend: this.resend,
      ...(this.packs ? { packs: true } : {}),
      missing: lowest && s.pieces.size >= 5 ? [{ from: s.through + 1, to: lowest.from_seq - 1 }] : [],
    };
    this.replies.push(out);
    return out;
  };
  allRowSeqs = () => [...this.batches.values()].flatMap((b) => b.rows.filter((r) => r.kind !== "gap").map((r) => r.seq));
  /** Every row seq that Core holds, sorted, once. */
  held = () => [...new Set([...this.rows.values()].flat())].sort((a, c) => a - c);
}

export interface HarnessOptions {
  git?: (cwd: string) => Promise<{ toplevel: string | null; remote: string | null }>;
  batchRows?: number;
  settleMs?: number;
  segmentBytes?: number;
  partBytes?: number;
  injections?: { session: string; text: string; at: string }[];
  /** The switch is on unless the capture says otherwise. */
  gitCapture?: Pick<GitCapture, "take" | "link" | "chunk" | "keep" | "clear" | "blobs"> & { enabled?(): boolean };
}

export function setup(over: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cap-"));
  dirs.push(dir);
  const recorderData = join(dir, "recorder-data");
  const queue = openQueue(recorderData, over.segmentBytes ? { segmentBytes: over.segmentBytes } : undefined);
  const core = new FakeCore();
  const logs: string[] = [];
  const clock = { now: Date.parse("2026-12-09T04:00:00Z") };
  const timers: { fn: () => void; at: number }[] = [];
  const make = (gitCapture?: HarnessOptions["gitCapture"]) =>
    createCaptureUploader({
      dir,
      queueDir: recorderData,
      post: (b) => core.post(b),
      postPart: (p) => core.postPart(p),
      injections: { list: async (session) => (over.injections ?? []).filter((i) => i.session === session).map((i, n) => ({ session, tool: "claude" as const, turn: n, text: i.text, position: "trailing-text-part" as const, at: i.at })) },
      now: () => clock.now,
      batchRows: over.batchRows ?? 200,
      ...(over.partBytes ? { partBytes: over.partBytes } : {}),
      ...(over.git ? { git: over.git } : {}),
      ...((gitCapture ?? over.gitCapture) ? { gitCapture: { enabled: () => true, ...(gitCapture ?? over.gitCapture)! } } : {}),
      settleMs: over.settleMs ?? 0,
      log: (line) => logs.push(line),
      setTimer: (fn, ms) => (timers.push({ fn, at: clock.now + ms }), () => {}),
    });
  const exchange = (agent: string, n = 1) => {
    const seqs: number[] = [];
    for (let i = 0; i < n; i++) {
      seqs.push(queue.append({ kind: "open", ex: `${agent}-${i}`, tool: "claude", agent, pid: null }));
      seqs.push(queue.append({ kind: "req", ex: `${agent}-${i}`, tool: "claude", host: "api.anthropic.com", agent, pid: null, raw: Buffer.from("POST /v1/messages HTTP/1.1\r\nauthorization: Bearer SECRET-TOKEN\r\ncookie: sid=SECRET-COOKIE\r\n\r\n{}").toString("base64") }));
      seqs.push(queue.append({ kind: "res", ex: `${agent}-${i}`, tool: "claude", agent, pid: null, status: 200, raw: Buffer.from("HTTP/1.1 200 OK\r\nset-cookie: s=SECRET-SET\r\n\r\n{}").toString("base64") }));
    }
    return seqs;
  };
  return { dir, recorderData, queue, core, clock, make, exchange, timers, logs, batchRows: over.batchRows ?? 200 };
}

export type Harness = ReturnType<typeof setup>;
export const TURN = { tool: "claude" as const, session: "ag1", agent: "ag1" };
