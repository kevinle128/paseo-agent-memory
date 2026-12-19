import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { openQueue, readQueue } from "../server/recorder-queue.mjs";
import { createCaptureUploader, type CaptureBatchBody, type CapturePart, type CaptureReply, type PartRef, type RowRef, type WireMark } from "../server/capture-uploader";
import { redactRow } from "../server/capture-redact";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** What Core does with a batch, as far as the uploader can tell: one batch id once, a gap refused, a mark kept. */
class FakeCore {
  batches = new Map<string, CaptureBatchBody>();
  rows = new Map<string, number[]>();
  marks: (Omit<WireMark, "tool" | "key" | "ended_at"> & Partial<WireMark>)[] = [];
  through = new Map<string, number>();
  down = 0;
  /** A 400 without the code Core gives a row it finds invalid: a body broken on the way. */
  codeless = false;
  /** The next answers that never come back after the batch was stored (a lost ack). */
  loseAcks = 0;
  calls = 0;
  /** An answer for a batch that Core refuses, or null to take it. */
  refuse: (b: CaptureBatchBody) => number | null = () => null;
  /** Parts staged by the part route, by `stream:seq:upload_id`, then by index. */
  staged = new Map<string, Map<number, string>>();
  partCalls: CapturePart[] = [];
  /** Every body that reached the batch route, as sent (references not yet resolved). */
  wire: CaptureBatchBody[] = [];
  /** An answer for a part that Core refuses, "throw" for a lost connection, or null to take it. */
  refusePart: (p: CapturePart) => number | "throw" | { status: number; code?: string } | null = () => null;
  /** gzip size of every request, as the transport would send it; it refuses one above the limit, as the transport does. */
  wireSizes: number[] = [];
  private tooLarge(body: unknown): boolean {
    const size = gzipSync(JSON.stringify(body)).length;
    this.wireSizes.push(size);
    return size > 300_000;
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
  /** Puts a reference back together as Core does: every part there, the size and the hash right. Null when it cannot. */
  private rebuild(stream: string, seq: number, ref: PartRef): string | null {
    const have = this.staged.get(`${stream}:${seq}:${ref.upload_id}`);
    if (!have || have.size !== ref.total) return null;
    const text = Array.from({ length: ref.total }, (_, i) => have.get(i) ?? "").join("");
    const bytes = Buffer.from(text, "utf8");
    return bytes.length === ref.size && createHash("sha256").update(bytes).digest("hex") === ref.sha256 ? text : null;
  }
  post = async (wire: CaptureBatchBody): Promise<CaptureReply> => {
    this.wire.push(wire);
    if (this.tooLarge(wire)) return { status: 413, code: "too_large_local" };
    let b = wire;
    if (wire.rows.some((r) => (r as RowRef).parts) || wire.turns.some((m) => typeof m.injected === "object" && m.injected !== null)) {
      const rows = wire.rows.map((r) => ((r as RowRef).parts ? JSON.parse(this.rebuild(wire.stream_id, r.seq, (r as RowRef).parts) ?? "null") : r));
      const turns = wire.turns.map((m) => (typeof m.injected === "object" && m.injected !== null ? { ...m, injected: this.rebuild(wire.stream_id, m.end_seq, m.injected.parts) } : m));
      if (rows.includes(null) || turns.some((m) => m.injected === null && wire.turns.find((w) => w.turn_id === m.turn_id)?.injected !== null)) return { status: 409, code: "parts_missing" };
      b = { ...wire, rows, turns } as CaptureBatchBody;
    }
    return this.accept(b);
  };
  private accept = async (b: CaptureBatchBody): Promise<CaptureReply> => {
    this.calls += 1;
    if (this.down > 0) {
      this.down -= 1;
      throw new Error("offline");
    }
    const refused = this.refuse(b);
    if (refused !== null) return { status: refused, code: refused === 400 && !this.codeless ? "invalid_param" : undefined };
    const dup = this.batches.has(b.batch_id);
    const through = this.through.get(b.stream_id) ?? 0;
    if (!dup && b.rows.length > 0 && b.from_seq > through + 1) return { status: 409, code: "gap", through };
    if (!dup) {
      this.batches.set(b.batch_id, b);
      const seen = this.rows.get(b.stream_id) ?? [];
      for (const r of b.rows) if (!seen.includes(r.seq)) seen.push(r.seq);
      this.rows.set(b.stream_id, seen);
      // An accepted batch moves the stream up to its last number, whatever holes the device's pruned queue has.
      this.through.set(b.stream_id, b.rows.length > 0 ? Math.max(through, b.to_seq) : through);
      this.marks.push(...b.turns);
    }
    if (this.loseAcks > 0) {
      this.loseAcks -= 1;
      throw new Error("connection reset");
    }
    return { status: 200, duplicate: dup, through: this.through.get(b.stream_id) ?? 0 };
  };
  allRowSeqs = () => [...this.batches.values()].flatMap((b) => b.rows.map((r) => r.seq));
}

function setup(over: { git?: (cwd: string) => Promise<{ toplevel: string | null; remote: string | null }>; batchRows?: number; settleMs?: number; segmentBytes?: number; partBytes?: number; injections?: { session: string; text: string; at: string }[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cap-"));
  dirs.push(dir);
  const recorderData = join(dir, "recorder-data");
  const queue = openQueue(recorderData, over.segmentBytes ? { segmentBytes: over.segmentBytes } : undefined);
  const core = new FakeCore();
  const logs: string[] = [];
  const clock = { now: Date.parse("2026-12-09T04:00:00Z") };
  const timers: { fn: () => void; at: number }[] = [];
  const make = () =>
    createCaptureUploader({
      dir,
      queueDir: recorderData,
      post: core.post,
      postPart: core.postPart,
      injections: { list: async (session) => (over.injections ?? []).filter((i) => i.session === session).map((i, n) => ({ session, tool: "claude" as const, turn: n, text: i.text, position: "trailing-text-part" as const, at: i.at })) },
      now: () => clock.now,
      batchRows: over.batchRows ?? 200,
      ...(over.partBytes ? { partBytes: over.partBytes } : {}),
      ...(over.git ? { git: over.git } : {}),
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
  return { dir, recorderData, queue, core, clock, make, exchange, timers, logs };
}

const TURN = { tool: "claude" as const, session: "ag1", agent: "ag1" };

describe("capture uploader", () => {
  it("sends nothing while the queue may still hold rows of an earlier login, and sends again when that is over", async () => {
    const h = setup();
    let paused = true;
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: h.core.post, postPart: h.core.postPart, paused: () => paused, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => {}, setTimer: () => () => {} });
    h.exchange("ag1");
    expect(await up.tick()).toBe("waiting");
    expect(h.core.calls).toBe(0);
    paused = false;
    expect(await up.tick()).toBe("sent");
    expect(h.core.allRowSeqs()).toEqual([1, 2, 3]);
  });

  it("a turn end with a folder sends the git remote and toplevel of that folder; one without sends neither", async () => {
    const asked: string[] = [];
    const h = setup({ git: async (cwd) => (asked.push(cwd), { toplevel: "/work/demo", remote: "git@gitlab.example.com:team/demo.git" }) });
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd({ ...TURN, cwd: "/work/demo/sub" });
    h.exchange("ag2");
    await up.noteTurnEnd({ tool: "claude", session: "ag2", agent: "ag2" });
    await up.tick();
    expect(asked).toEqual(["/work/demo/sub"]);
    expect(h.core.marks[0]).toMatchObject({ session_id: "ag1", git_remote: "git@gitlab.example.com:team/demo.git", git_toplevel: "/work/demo" });
    expect(h.core.marks[1]).not.toHaveProperty("git_remote");
    expect(h.core.marks[1]).not.toHaveProperty("git_toplevel");
  });

  it("a folder that is not a git folder, or a git lookup that fails, gives a turn end with no project and still uploads", async () => {
    const h = setup({ git: async (cwd) => { if (cwd === "/boom") throw new Error("git missing"); return { toplevel: null, remote: null }; } });
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd({ ...TURN, cwd: "/tmp/plain" });
    h.exchange("ag2");
    await up.noteTurnEnd({ tool: "claude", session: "ag2", agent: "ag2", cwd: "/boom" });
    await up.tick();
    expect(h.core.marks).toHaveLength(2);
    for (const m of h.core.marks) {
      expect(m).not.toHaveProperty("git_remote");
      expect(m).not.toHaveProperty("git_toplevel");
    }
  });

  it("uploads the rows and the turn end in one batch, and the cursor moves only after the ack", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd(TURN);
    await up.tick();
    expect(h.core.allRowSeqs()).toEqual([1, 2, 3]);
    expect(h.core.marks).toMatchObject([{ session_id: "ag1", end_seq: 3 }]);
    expect(up.status().cursor).toBe(3);
  });

  it("never sends a login or a cookie: those header values are replaced before upload", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd(TURN);
    await up.tick();
    const sent = JSON.stringify([...h.core.batches.values()]);
    // The rows are base64 of the wire bytes: decode every `raw` before looking.
    const decoded = [...h.core.batches.values()].flatMap((b) => b.rows).map((r) => Buffer.from(String(r.raw ?? ""), "base64").toString("latin1")).join("\n");
    for (const secret of ["SECRET-TOKEN", "SECRET-COOKIE", "SECRET-SET"]) {
      expect(sent).not.toContain(secret);
      expect(decoded).not.toContain(secret);
    }
    expect(decoded).toContain("authorization: [redacted]");
  });

  it("does not move the cursor when the answer is lost, and the next try sends the rows in smaller batches that Core takes again", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd(TURN);
    h.core.loseAcks = 1;
    await up.tick();
    expect(up.status().cursor).toBe(0);
    h.clock.now += 5_000; // the wait after a failed try
    await up.tick();
    expect(up.status().cursor).toBe(3);
    expect([...new Set(h.core.allRowSeqs())].sort()).toEqual([1, 2, 3]);
    expect(new Set(h.core.marks.map((m) => m.turn_id)).size).toBe(1);
  });

  it("the plugin is killed right after the turn end: the new process still sends the end mark", async () => {
    const h = setup({ settleMs: 5_000 });
    const first = h.make();
    h.exchange("ag1");
    await first.noteTurnEnd(TURN); // the end is only noted: the settle wait has not run out
    // The process dies here. Another one starts with the same files.
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.marks).toMatchObject([{ session_id: "ag1", end_seq: 3 }]);
    expect(h.core.allRowSeqs()).toEqual([1, 2, 3]);
  });

  it("two overlapping turns each get their own mark", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    h.exchange("ag2");
    await up.noteTurnEnd(TURN);
    await up.noteTurnEnd({ tool: "claude", session: "ag2", agent: "ag2" });
    await up.tick();
    expect(h.core.marks.map((m) => m.session_id).sort()).toEqual(["ag1", "ag2"]);
    expect(new Set(h.core.marks.map((m) => m.turn_id)).size).toBe(2);
  });

  it("offline for an hour: the tries back off, and the catch-up sends everything once, in order", async () => {
    const h = setup({ batchRows: 4 });
    const up = h.make();
    h.exchange("ag1", 4);
    await up.noteTurnEnd(TURN);
    h.core.down = 1;
    await up.tick();
    const calls = h.core.calls;
    await up.tick(); // too early: it does not even try
    expect(h.core.calls).toBe(calls);
    expect(up.status().nextTryInMs).toBeGreaterThan(1000);
    h.clock.now += 3_600_000;
    await up.tick();
    expect(h.core.allRowSeqs()).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(h.core.marks).toHaveLength(1);
    expect(up.status().cursor).toBe(12);
  });

  it("one turn across two batches: the end mark rides the batch that holds its last row", async () => {
    const h = setup({ batchRows: 2 });
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd(TURN);
    await up.tick();
    const carrying = [...h.core.batches.values()].filter((b) => b.turns.length > 0);
    expect(carrying).toHaveLength(1);
    expect(carrying[0]!.to_seq).toBe(3);
    expect([...h.core.batches.values()].map((b) => [b.from_seq, b.to_seq])).toEqual([[1, 2], [3, 3]]);
  });

  it("a turn end after a reconnect goes alone in a batch with no rows", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.tick();
    expect(up.status().cursor).toBe(3);
    await up.noteTurnEnd(TURN);
    await up.tick();
    const alone = [...h.core.batches.values()].find((b) => b.rows.length === 0)!;
    expect(alone.turns).toHaveLength(1);
    expect(alone.from_seq).toBe(4);
    expect(alone.to_seq).toBe(3);
  });

  it("the injected recall of the turn goes with the mark, the one of an earlier turn does not", async () => {
    const h = setup({ injections: [{ session: "ag1", text: "<tdai_recalled_l1_memories>x</tdai_recalled_l1_memories>", at: "2026-12-09T04:00:00.500Z" }] });
    const up = h.make();
    h.exchange("ag1");
    h.clock.now += 1000;
    await up.noteTurnEnd(TURN);
    h.exchange("ag1");
    h.clock.now += 1000;
    await up.noteTurnEnd(TURN);
    await up.tick();
    expect(h.core.marks.map((m) => m.injected ?? null)).toEqual(["<tdai_recalled_l1_memories>x</tdai_recalled_l1_memories>", null]);
  });

  it("a gap answer moves the cursor back to where Core stands", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.tick();
    h.core.through.set(h.core.through.keys().next().value as string, 1);
    h.core.batches.clear();
    h.core.rows.clear();
    h.exchange("ag1");
    await up.tick(); // Core now says it holds only 1
    await up.tick();
    expect(up.status().cursor).toBe(6);
    expect(h.core.allRowSeqs()).toEqual([2, 3, 4, 5, 6]);
  });

  it("a queue that starts again from 1 (new recorder data) is a new stream", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.tick();
    const oldStream = up.status().streamId;
    rmSync(h.recorderData, { recursive: true, force: true });
    const queue2 = openQueue(h.recorderData);
    queue2.append({ kind: "open", ex: "n", tool: "claude", agent: "ag1", pid: null });
    await up.tick();
    expect(up.status().streamId).not.toBe(oldStream);
    expect(up.status().cursor).toBe(1);
  });

  it("the state file is private to the user and survives a restart with the cursor", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.tick();
    const file = join(h.dir, "capture-state.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).cursor).toBe(3);
    const again = h.make();
    await again.start();
    expect(again.status().cursor).toBe(3);
    expect(again.status().streamId).toBe(up.status().streamId);
  });
});

describe("the queue on disk", () => {
  it("segments that lie wholly below the acked cursor are deleted, the newest one never, and the rest still uploads after a restart", async () => {
    const h = setup({ segmentBytes: 600 });
    const up = h.make();
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const files = () => readdirSync(join(h.recorderData, "queue")).filter((f) => f.endsWith(".jsonl"));
    expect(files().length).toBeGreaterThan(2);
    await up.tick();
    expect(up.status().cursor).toBe(18);
    // Only the segment that holds the newest rows is left (the recorder keeps it open), and nothing above the cursor is gone.
    expect(files()).toHaveLength(1);
    h.exchange("late");
    const again = h.make();
    await again.start();
    await again.tick();
    expect(h.core.allRowSeqs().sort((a, b) => a - b)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
  });

  it("nothing is deleted while Core has not acked", async () => {
    const h = setup({ segmentBytes: 600 });
    const up = h.make();
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const before = readdirSync(join(h.recorderData, "queue")).length;
    h.core.down = 1;
    await up.tick();
    expect(readdirSync(join(h.recorderData, "queue")).length).toBe(before);
  });
});

describe("a queue that cannot be read", () => {
  it("a segment that fails to read once is sent after it becomes readable, and nothing after it is acked before it", async () => {
    const h = setup({ segmentBytes: 600 });
    const up = h.make();
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const dir = join(h.recorderData, "queue");
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
    expect(files.length).toBeGreaterThan(2);
    // A directory in place of the segment fails to read for every user, root included.
    const seg = join(dir, files[1]!);
    renameSync(seg, `${seg}.away`);
    mkdirSync(seg);
    await up.tick();
    await up.tick();
    const before = h.core.allRowSeqs();
    const cursor = up.status().cursor;
    expect(before.length).toBeGreaterThan(0);
    expect(before).toEqual(Array.from({ length: before.length }, (_, i) => i + 1));
    expect(cursor).toBe(before.length);
    expect(cursor).toBeLessThan(18);
    expect(h.logs.filter((l) => l.includes("cannot read the queue"))).toHaveLength(1);
    rmSync(seg, { recursive: true });
    renameSync(`${seg}.away`, seg);
    await up.tick();
    expect(h.core.allRowSeqs()).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(up.status().cursor).toBe(18);
  });

  it("a malformed line is skipped, logged once with its place, and the rows around it are sent", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    appendFileSync(join(h.recorderData, "queue", readdirSync(join(h.recorderData, "queue"))[0]!), "{broken\n");
    h.exchange("ag2");
    await up.tick();
    h.exchange("ag3");
    await up.tick();
    expect(h.core.allRowSeqs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(h.logs.filter((l) => /malformed line 4 in seg-/.test(l))).toHaveLength(1);
  });

  it("a failed queue listing keeps the stream and the marks", async () => {
    const h = setup();
    const up = h.make();
    h.exchange("ag1");
    await up.tick();
    const stream = up.status().streamId;
    expect(up.status().cursor).toBe(3);
    h.exchange("ag2");
    h.core.down = 1;
    await up.noteTurnEnd({ tool: "claude", session: "ag2", agent: "ag2" });
    await up.tick();
    expect(up.status().pendingMarks).toBe(1);
    // The queue directory cannot be listed: a file stands in its place.
    const queueDir = join(h.recorderData, "queue");
    renameSync(queueDir, `${queueDir}-away`);
    writeFileSync(queueDir, "not a directory");
    h.clock.now += 120_000;
    await up.tick();
    expect(up.status()).toMatchObject({ streamId: stream, cursor: 3, pendingMarks: 1 });
    rmSync(queueDir);
    renameSync(`${queueDir}-away`, queueDir);
    await up.tick();
    expect(up.status()).toMatchObject({ streamId: stream, cursor: 6, pendingMarks: 0 });
    expect(h.core.marks).toMatchObject([{ session_id: "ag2", end_seq: 6 }]);
  });
});

describe("a batch that Core refuses", () => {
  const poisonRow = (h: ReturnType<typeof setup>) => h.queue.append({ kind: "req", ex: "p", tool: "claude", agent: "agp", pid: null, raw: Buffer.from("POISON").toString("base64") });

  it("is cut down to the row that is refused, and that row alone is skipped with a placeholder so Core's numbers go on", async () => {
    const h = setup({ batchRows: 8 });
    h.exchange("ag1");
    const poison = poisonRow(h);
    h.exchange("ag2");
    h.core.refuse = (b) => (b.rows.some((r) => String(r.raw ?? "") === Buffer.from("POISON").toString("base64")) ? 400 : null);
    const up = h.make();
    for (let i = 0; i < 40 && up.status().cursor < 7; i++) {
      await up.tick();
      h.clock.now += 70_000;
    }
    expect(up.status().cursor).toBe(7);
    const sent = h.core.allRowSeqs().sort((a, b) => a - b);
    expect(sent).toEqual(Array.from({ length: 7 }, (_, i) => i + 1));
    const placeholder = [...h.core.batches.values()].flatMap((b) => b.rows).find((r) => r.seq === poison)!;
    expect(placeholder.kind).toBe("skipped");
    expect(placeholder.raw).toBeUndefined();
    expect(h.core.through.values().next().value).toBe(7);
  });

  it("a batch that is too large (413) is halved until it goes, and nothing is skipped", async () => {
    const h = setup({ batchRows: 16 });
    for (let i = 0; i < 4; i++) h.exchange(`ag${i}`);
    h.core.refuse = (b) => (b.rows.length > 3 ? 413 : null);
    const up = h.make();
    for (let i = 0; i < 20 && up.status().cursor < 12; i++) {
      await up.tick();
      h.clock.now += 70_000;
    }
    expect(up.status().cursor).toBe(12);
    expect([...h.core.batches.values()].flatMap((b) => b.rows).every((r) => r.kind !== "skipped")).toBe(true);
    expect(h.core.allRowSeqs().sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });
});

describe("turn boundary and task", () => {
  const req = (queue: { append(r: object): number }, agent: string, ex: string) => queue.append({ kind: "req", ex, tool: "claude", agent, pid: null, raw: "e30=" });
  const fire = (h: ReturnType<typeof setup>) => { for (const t of h.timers.splice(0)) t.fn(); };

  it("a turn end carries the task of its pane, an explicit null, or no field for a native turn", async () => {
    const h = setup();
    const up = h.make();
    for (const [session, extra] of [["a", { task: "wi-1" }], ["b", { task: null }], ["c", {}]] as const) {
      h.exchange(session);
      await up.noteTurnEnd({ tool: "claude", session, agent: session, ...extra });
    }
    await up.tick();
    const bySession = Object.fromEntries(h.core.marks.map((m) => [m.session_id, m]));
    expect(bySession.a!.task_id).toBe("wi-1");
    expect(bySession.b).toHaveProperty("task_id", null);
    expect(bySession.c).not.toHaveProperty("task_id");
  });

  it("a pending turn end keeps its task across a restart", async () => {
    const h = setup({ settleMs: 5_000 });
    h.exchange("a");
    await h.make().noteTurnEnd({ ...TURN, session: "a", agent: "a", task: "wi-9" });
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.marks[0]).toMatchObject({ session_id: "a", task_id: "wi-9" });
  });

  it("a turn start returns while a post is still held, with the boundary already taken", async () => {
    const h = setup({ settleMs: 1500 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const post = h.core.post;
    h.core.post = async (b) => (await gate, post(b));
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd(TURN);
    const sending = up.tick(); // the post is held
    await new Promise((r) => setTimeout(r, 5));
    // The turn start ends (its file write included) while the post is still held.
    const started = await Promise.race([up.noteTurnStart("ag1").then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2_000))]);
    expect(started).toBe(true);
    h.exchange("ag1");
    release();
    await sending;
    fire(h);
    await up.tick();
    expect(h.core.marks.map((m) => m.end_seq)).toEqual([3]);
  });

  it("two turns of one agent during a blocked post get their own boundaries", async () => {
    const h = setup({ settleMs: 1500 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const post = h.core.post;
    h.core.post = async (b) => (await gate, post(b));
    const up = h.make();
    h.exchange("ag1");
    const sending = up.tick(); // the post is held
    void up.noteTurnEnd(TURN); // its file write waits behind the held post
    await new Promise((r) => setTimeout(r, 5));
    fire(h);
    h.exchange("ag1");
    void up.noteTurnStart("ag1");
    void up.noteTurnEnd(TURN);
    await new Promise((r) => setTimeout(r, 5));
    fire(h);
    release();
    await sending;
    await up.tick();
    expect(h.core.marks.map((m) => m.end_seq)).toEqual([3, 6]);
  });

  it("the next turn's start closes the boundary of a turn ended less than the settle wait ago", async () => {
    const h = setup({ settleMs: 1500 });
    const up = h.make();
    h.exchange("ag1");
    await up.noteTurnEnd(TURN);
    await up.noteTurnStart("ag1");
    h.exchange("ag1");
    fire(h);
    await up.noteTurnEnd(TURN);
    fire(h);
    await up.tick();
    expect(h.core.marks.map((m) => m.end_seq)).toEqual([3, 6]);
  });

  it("a reply row that lands after the turn end and inside the settle wait belongs to that turn", async () => {
    const h = setup({ settleMs: 1500 });
    const up = h.make();
    req(h.queue, "ag1", "x1");
    await up.noteTurnEnd(TURN);
    h.queue.append({ kind: "res", ex: "x1", status: 200, raw: "e30=" });
    fire(h);
    await up.tick();
    expect(h.core.marks[0]!.end_seq).toBe(2);
  });

  it("a restart inside the settle wait takes the boundary at start", async () => {
    const h = setup({ settleMs: 5_000 });
    h.exchange("ag1");
    await h.make().noteTurnEnd(TURN);
    h.exchange("ag1");
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.marks[0]!.end_seq).toBe(6);
  });

  it("a restart after the boundary was stored keeps it", async () => {
    const h = setup({ settleMs: 5_000 });
    h.exchange("ag1");
    const first = h.make();
    await first.noteTurnEnd(TURN);
    await first.noteTurnStart("ag1");
    h.exchange("ag1");
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.marks[0]!.end_seq).toBe(3);
  });

  it("a restart while a post is still held keeps the boundary the turn start took", async () => {
    const h = setup({ settleMs: 5_000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const post = h.core.post;
    h.core.post = async (b) => (await gate, post(b));
    h.exchange("ag1");
    const first = h.make();
    await first.noteTurnEnd(TURN);
    const sending = first.tick(); // the post is held and never ends before the restart
    await new Promise((r) => setTimeout(r, 5));
    await first.noteTurnStart("ag1");
    h.exchange("ag1"); // the next turn's rows
    expect((JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8")) as { pending: { end_seq?: number }[] }).pending[0]?.end_seq).toBe(3);
    h.core.post = post;
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.marks[0]!.end_seq).toBe(3);
    first.stop();
    release();
    await sending;
  });

  it("a restart while a post is held keeps the boundary the settle timer took before the next turn", async () => {
    const h = setup({ settleMs: 5_000 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const post = h.core.post;
    h.core.post = async (b) => (await gate, post(b));
    h.exchange("ag1");
    const first = h.make();
    await first.noteTurnEnd(TURN);
    const sending = first.tick(); // the post is held, so the finalize the timer queues waits behind it
    await new Promise((r) => setTimeout(r, 5));
    h.clock.now += 6_000;
    h.timers[0]!.fn(); // the settle timer takes the boundary
    await first.noteTurnStart("ag1");
    h.exchange("ag1"); // the next turn's rows
    expect((JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8")) as { pending: { end_seq?: number }[] }).pending[0]?.end_seq).toBe(3);
    h.core.post = post;
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.marks[0]!.end_seq).toBe(3);
    first.stop();
    release();
    await sending;
  });
});

describe("wipe", () => {
  it("drops the buffered marks, the cursor and the state file, and starts a new stream", async () => {
    const h = setup({ settleMs: 1500 });
    h.exchange("ag1");
    const up = h.make();
    await up.start();
    await up.noteTurnEnd(TURN);
    const before = up.status();
    expect(before.pendingMarks).toBe(1);
    expect(statSync(join(h.dir, "capture-state.json")).isFile()).toBe(true);
    await up.wipe();
    const after = up.status();
    expect(after).toMatchObject({ cursor: 0, pendingMarks: 0, failures: 0 });
    expect(after.streamId).not.toBe(before.streamId);
    expect(readdirSync(h.dir)).not.toContain("capture-state.json");
    // A later turn of the next login is the only mark that goes out.
    h.clock.now += 5_000;
    await up.tick();
    expect(h.core.marks).toEqual([]);
  });

  it("does not bring the old state back when the next login loads", async () => {
    const h = setup();
    h.exchange("ag1");
    const first = h.make();
    await first.start();
    await first.noteTurnEnd(TURN);
    await first.wipe();
    const second = h.make();
    await second.start();
    expect(second.status()).toMatchObject({ cursor: 0, pendingMarks: 0 });
  });
});

describe("redaction", () => {
  it("replaces secret header values in a request, a reply and an upgrade, and leaves frames and bodies as they are", () => {
    const req = Buffer.from("POST /x HTTP/1.1\r\nAuthorization: Bearer abc\r\nX-Api-Key: k1\r\nx-goog-api-key: k2\r\nProxy-Authorization: Basic zzz\r\nchatgpt-account-id: acct\r\ncontent-length: 17\r\n\r\nauthorization: x1").toString("base64");
    const row = redactRow({ seq: 1, t: 1, kind: "req", raw: req });
    const text = Buffer.from(String(row.raw), "base64").toString("latin1");
    expect(text).toContain("Authorization: [redacted]");
    expect(text).toContain("X-Api-Key: [redacted]");
    expect(text).toContain("x-goog-api-key: [redacted]");
    expect(text).toContain("Proxy-Authorization: [redacted]");
    expect(text).toContain("chatgpt-account-id: [redacted]");
    // The body is not a header: a word in it stays.
    expect(text.endsWith("authorization: x1")).toBe(true);
    expect(redactRow({ seq: 2, t: 1, kind: "ws-frame", raw: "AAEC", dir: "c2s" }).raw).toBe("AAEC");
    const open = redactRow({ seq: 3, t: 1, kind: "ws-open", req, res: Buffer.from("HTTP/1.1 101 x\r\nSet-Cookie: a=b\r\n\r\n").toString("base64") });
    expect(Buffer.from(String(open.req), "base64").toString("latin1")).not.toContain("Bearer abc");
    expect(Buffer.from(String(open.res), "base64").toString("latin1")).toContain("Set-Cookie: [redacted]");
  });

  it("a decoded message that contains a blank line is uploaded unchanged", () => {
    const text = '{"input":"Authorization: Bearer abc\\r\\n\\r\\ncookie: x"}';
    const raw = Buffer.from(`GET / HTTP/1.1\r\nauthorization: Bearer abc\r\n\r\n${text}`).toString("base64");
    const row = { seq: 5, t: 1, kind: "ws-msg", dir: "c2s" as const, op: 1, raw };
    expect(redactRow(row)).toEqual(row);
  });
});

describe("bounded batches and refusals", () => {
  const mark = (n: number, end_seq: number, injected: string | null = null) => ({ turn_id: `s${n}:1`, session_id: `s${n}`, tool: "claude" as const, key: { agent: `s${n}`, pid: null }, end_seq, ended_at: 1, injected });
  const seed = (h: ReturnType<typeof setup>, marks: ReturnType<typeof mark>[]) => writeFileSync(join(h.dir, "capture-state.json"), JSON.stringify({ streamId: "st", cursor: 0, pending: [], marks, lastEndAt: {}, turnCount: {} }));
  const drain = async (up: ReturnType<ReturnType<typeof setup>["make"]>, h: ReturnType<typeof setup>, done: () => boolean) => {
    await up.start();
    for (let i = 0; i < 40 && !done(); i++) {
      await up.tick();
      h.clock.now += 70_000;
    }
  };

  it("a timed-out batch is sent again at half the rows, and an ack grows the batch back", async () => {
    const h = setup({ batchRows: 8 });
    h.exchange("ag1", 4);
    const sizes: number[] = [];
    let slow = 1;
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => { sizes.push(b.rows.length); if (slow-- > 0) throw new Error("This operation was aborted"); return h.core.post(b); }, postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, batchRows: 8, settleMs: 0, log: () => undefined });
    await drain(up, h, () => up.status().cursor >= 12);
    expect(sizes.slice(0, 3)).toEqual([8, 4, 8]);
    expect(h.core.allRowSeqs().sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it("a batch Core already stored is accepted again in halves, and the cursor moves on", async () => {
    const h = setup({ batchRows: 8 });
    h.exchange("ag1", 2);
    let first = true;
    const tries: number[][] = [];
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => { tries.push(b.rows.map((r) => r.seq)); const r = await h.core.post(b); if (first) { first = false; throw new Error("aborted"); } return r; }, postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, batchRows: 8, settleMs: 0, log: () => undefined });
    await drain(up, h, () => up.status().cursor >= 6);
    // The stored six rows are sent again as two batches of three, not as the same six.
    expect(tries.slice(0, 3)).toEqual([[1, 2, 3, 4, 5, 6], [1, 2, 3], [4, 5, 6]]);
    expect(up.status().cursor).toBe(6);
    expect(h.core.through.values().next().value).toBe(6);
  });

  it("501 marks without rows go in several batches and all reach Core", async () => {
    const h = setup();
    seed(h, Array.from({ length: 501 }, (_, i) => mark(i, 0)));
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    expect(h.core.marks).toHaveLength(501);
    expect([...h.core.batches.values()].every((b) => b.turns.length <= 200)).toBe(true);
  });

  it("501 marks with rows go in several batches and all reach Core", async () => {
    const h = setup();
    h.exchange("ag1");
    seed(h, Array.from({ length: 501 }, (_, i) => mark(i, 3)));
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    expect(h.core.marks).toHaveLength(501);
    expect(h.core.allRowSeqs().sort()).toEqual([1, 2, 3]);
    expect([...h.core.batches.values()].every((b) => b.turns.length <= 200)).toBe(true);
  });

  it("marks with large injected text are split by size", async () => {
    const h = setup();
    seed(h, Array.from({ length: 5 }, (_, i) => mark(i, 0, "x".repeat(150_000))));
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    expect(h.core.marks).toHaveLength(5);
    expect(h.core.marks.every((m) => m.injected === "x".repeat(150_000))).toBe(true);
    for (const b of h.core.wire) expect(Buffer.byteLength(JSON.stringify(b.turns), "utf8")).toBeLessThanOrEqual(64 * 1024);
  });

  it("marks with multibyte injected text are split by their UTF-8 size, not their length", async () => {
    const h = setup();
    // Each mark is about 300 KB in UTF-8 but 150 K characters: five fit in 1 MiB by length, not by bytes.
    seed(h, Array.from({ length: 5 }, (_, i) => mark(i, 0, "đ".repeat(150_000))));
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    expect(h.core.marks).toHaveLength(5);
    expect(h.core.batches.size).toBeGreaterThan(1);
    for (const b of h.core.wire) expect(Buffer.byteLength(JSON.stringify(b.turns), "utf8")).toBeLessThanOrEqual(64 * 1024);
  });

  it("a mark with 190,000 characters of text sends the text as parts, and the normal marks after it follow", async () => {
    const h = setup();
    seed(h, [mark(0, 0, "y".repeat(190_000)), mark(1, 0), mark(2, 0)]);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    const big = [...h.core.batches.values()].find((b) => b.turns.some((t) => t.turn_id === "s0:1"))!;
    expect(big.turns[0]!.injected).toBe("y".repeat(190_000));
    expect(h.core.marks.map((m) => m.turn_id).sort()).toEqual(["s0:1", "s1:1", "s2:1"]);
  });

  it("one bad mark among many is dropped alone and the others are sent", async () => {
    const h = setup();
    seed(h, [mark(0, 0), mark(1, 0), mark(2, 0), mark(3, 0)]);
    h.core.refuse = (b) => (b.turns.some((t) => t.turn_id === "s2:1") ? 400 : null);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    expect(h.core.marks.map((m) => m.turn_id).sort()).toEqual(["s0:1", "s1:1", "s3:1"]);
    expect(h.logs.some((l) => l.includes("s2:1") && l.includes("dropped"))).toBe(true);
  });

  it("one valid row and one invalid mark: the row reaches Core unchanged and only the mark is dropped", async () => {
    const h = setup();
    h.exchange("ag1");
    seed(h, [mark(0, 3), mark(1, 3)]);
    h.core.refuse = (b) => (b.turns.some((t) => t.turn_id === "s1:1") ? 400 : null);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    const rows = [...h.core.batches.values()].flatMap((b) => b.rows);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(rows.every((r) => r.kind !== "skipped")).toBe(true);
    expect(h.core.marks.map((m) => m.turn_id)).toEqual(["s0:1"]);
  });

  it("a refused single row gets a placeholder without marks, and its marks go next", async () => {
    const h = setup();
    const poison = h.queue.append({ kind: "req", ex: "p", tool: "claude", agent: "agp", pid: null, raw: Buffer.from("POISON").toString("base64") });
    seed(h, [mark(0, poison)]);
    h.core.refuse = (b) => (b.rows.some((r) => r.kind === "req") ? 400 : null);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    const holes = [...h.core.batches.values()].filter((b) => b.rows.some((r) => r.kind === "skipped"));
    expect(holes).toHaveLength(1);
    expect(holes[0]!.turns).toEqual([]);
    expect(h.core.marks.map((m) => m.turn_id)).toEqual(["s0:1"]);
  });

  it("the cursor never moves past Core's through", async () => {
    const h = setup();
    h.exchange("ag1", 2);
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => ({ status: 200, through: Math.min(b.to_seq, 4) }), postPart: async () => ({ status: 200 }), injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
    await up.tick();
    expect(up.status().cursor).toBe(4);
  });

  it("a missing state file over a partially pruned queue uploads without a loop", async () => {
    const h = setup({ segmentBytes: 400 });
    h.exchange("ag1", 6);
    const first = h.make();
    await first.tick();
    rmSync(join(h.dir, "capture-state.json"));
    const second = h.make();
    await second.tick();
    await second.tick();
    expect(h.core.calls).toBeLessThan(6);
    expect(second.status().cursor).toBe(18);
  });
});

describe("big rows and marks go up in parts", () => {
  const KiB = 1024;
  const random = (bytes: number) => randomBytes(bytes).toString("base64");
  /** A queue row whose redacted JSON is exactly `target` bytes (the seq is one digit: the row is the first one). */
  const rowOfSize = (h: ReturnType<typeof setup>, target: number, fill?: (n: number) => string) => {
    const shell = { t: 1_700_000_000_000, kind: "req", ex: "big", tool: "claude", agent: "e2e-agent", pid: null, raw: "", seq: 1 };
    const n = target - Buffer.byteLength(JSON.stringify(shell));
    return h.queue.append({ kind: "req", ex: "big", tool: "claude", agent: "e2e-agent", pid: null, raw: fill ? fill(n) : random(Math.ceil((n * 3) / 4)).slice(0, n) });
  };
  const small = (h: ReturnType<typeof setup>, n: number) => {
    for (let i = 0; i < n; i++) h.queue.append({ kind: "req", ex: `s${i}`, tool: "claude", agent: "e2e-agent", pid: null, raw: "e30=" });
  };
  /** What Core must hold for each queue row: the redacted JSON, computed apart from the uploader. */
  const expected = (h: ReturnType<typeof setup>) => readQueue(h.recorderData, 0, 1000).rows.map((r) => JSON.stringify(redactRow(r)));
  const stored = (h: ReturnType<typeof setup>) => [...h.core.batches.values()].flatMap((b) => b.rows).sort((a, b) => a.seq - b.seq).map((r) => JSON.stringify(r));
  const run = async (up: ReturnType<ReturnType<typeof setup>["make"]>, h: ReturnType<typeof setup>, done: () => boolean, rounds = 60) => {
    await up.start();
    for (let i = 0; i < rounds && !done(); i++) {
      await up.tick();
      h.clock.now += 70_000;
    }
  };
  const bytesOf = (p: CapturePart) => Buffer.byteLength(p.data, "utf8");
  const cjk = (n: number) => Array.from({ length: n }, () => String.fromCodePoint(0x4e00 + randomInt(20_000))).join("");
  const mark = (n: number, end_seq: number, injected: string | null = null) => ({ turn_id: `s${n}:1`, session_id: `s${n}`, tool: "claude" as const, key: { agent: `s${n}`, pid: null }, end_seq, ended_at: 1, injected });
  const seedMarks = (h: ReturnType<typeof setup>, marks: ReturnType<typeof mark>[]) => writeFileSync(join(h.dir, "capture-state.json"), JSON.stringify({ streamId: "st", cursor: 0, pending: [], marks, lastEndAt: {}, turnCount: {} }));

  it("a 5 MB row goes as 27 parts of 256 KiB and Core holds exactly the redacted row, with every request under 300,000 bytes", async () => {
    const h = setup();
    small(h, 2);
    h.queue.append({ kind: "req", ex: "inc", tool: "claude", agent: "e2e-agent", pid: null, raw: random(5_265_984) });
    small(h, 2);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 5);
    expect(h.core.partCalls).toHaveLength(27);
    expect(h.core.partCalls.every((p) => bytesOf(p) <= 256 * KiB)).toBe(true);
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
    expect(stored(h)).toEqual(expected(h));
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(300_000);
    expect(h.core.wire.flatMap((b) => b.rows).filter((r) => (r as { parts?: unknown }).parts)).toHaveLength(1);
  });

  it("a part that fails once is sent again alone: the parts before it are not sent again and nothing is shrunk or skipped", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    let thrown = false;
    h.core.refusePart = (p) => (p.index === 2 && !thrown ? ((thrown = true), "throw") : null);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1);
    const perIndex = h.core.partCalls.reduce((m, p) => m.set(p.index, (m.get(p.index) ?? 0) + 1), new Map<number, number>());
    expect([...perIndex.entries()].filter(([, n]) => n > 1)).toEqual([[2, 2]]);
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
    expect(stored(h)).toEqual(expected(h));
    expect([...h.core.batches.values()].some((b) => b.rows.some((r) => r.kind === "skipped"))).toBe(false);
  });

  for (const [name, answer] of [["a lost connection", "throw"], ["408", 408], ["502", 502], ["504", 504], ["a 400 without a code", { status: 400 }]] as const) {
    it(`two failures in a row on parts above 128 KiB (${name}) cut the row again in smaller parts, and the rows after it arrive`, async () => {
      const h = setup();
      rowOfSize(h, 1024 * KiB);
      small(h, 3);
      h.core.refusePart = (p) => (bytesOf(p) > 128 * KiB ? answer : null);
      const up = h.make();
      await run(up, h, () => up.status().cursor === 4);
      expect(up.status().cursor).toBe(4);
      const last = h.core.partCalls.at(-1)!;
      expect(bytesOf(last)).toBeLessThanOrEqual(128 * KiB);
      expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(2);
      expect(stored(h)).toEqual(expected(h));
    });
  }

  it("a 413 on a part halves the parts at once, and a 401 or a refusal of Core backs off without halving", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    h.core.refusePart = (p) => (bytesOf(p) > 128 * KiB ? 413 : null);
    const up = h.make();
    await up.start();
    await up.tick();
    expect(h.core.partCalls.map(bytesOf).slice(0, 2)).toEqual([256 * KiB, 128 * KiB]);
    await run(up, h, () => up.status().cursor === 1);
    expect(stored(h)).toEqual(expected(h));

    for (const answer of [{ status: 401 }, { status: 400, code: "invalid_param" }]) {
      const g = setup();
      rowOfSize(g, 1024 * KiB);
      g.core.refusePart = () => answer;
      const again = g.make();
      await run(again, g, () => false, 6);
      expect(g.core.partCalls.length).toBeGreaterThan(3);
      expect(g.core.partCalls.every((p) => bytesOf(p) <= 256 * KiB && p.upload_id === g.core.partCalls[0]!.upload_id)).toBe(true);
    }
  });

  it("parts stop shrinking at 16 KiB and only back off", async () => {
    const h = setup({ partBytes: 16 * KiB });
    rowOfSize(h, 300 * KiB);
    h.core.refusePart = () => 502;
    const up = h.make();
    await run(up, h, () => false, 8);
    expect(h.core.partCalls.length).toBeGreaterThanOrEqual(8);
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
    expect(h.core.partCalls.every((p) => bytesOf(p) <= 16 * KiB)).toBe(true);
  });

  it("a 150 KiB row whose batch gets 502 twice goes as parts next", async () => {
    const h = setup();
    rowOfSize(h, 150 * KiB);
    let n = 0;
    h.core.refuse = () => (n++ < 2 ? 502 : null);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1);
    expect(h.core.partCalls.length).toBeGreaterThan(0);
    expect(h.core.partCalls.every((p) => bytesOf(p) <= 128 * KiB)).toBe(true);
    expect(stored(h)).toEqual(expected(h));
  });

  it("a batch of several rows that gets 502 is cut down like a lost connection, and a row-and-mark batch is split", async () => {
    const h = setup();
    h.exchange("e2e-agent", 4);
    seedMarks(h, [mark(0, 12)]);
    h.core.refuse = (b) => (b.rows.length > 1 || (b.rows.length > 0 && b.turns.length > 0) ? 502 : null);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 12 && up.status().pendingMarks === 0);
    expect(up.status()).toMatchObject({ cursor: 12, pendingMarks: 0 });
    expect(h.core.allRowSeqs().sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(h.core.marks).toHaveLength(1);
  });

  it("a batch of one row and one mark that keeps timing out is split, and each side arrives alone", async () => {
    const h = setup();
    small(h, 1);
    seedMarks(h, [mark(0, 1, "recalled")]);
    h.core.refuse = (b) => {
      if (b.rows.length > 0 && b.turns.length > 0) throw new Error("timeout");
      return null;
    };
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1 && up.status().pendingMarks === 0, 10);
    expect(up.status()).toMatchObject({ cursor: 1, pendingMarks: 0 });
    expect(h.core.marks.map((m) => m.injected)).toEqual(["recalled"]);
    expect(stored(h)).toEqual(expected(h));
  });

  for (const [name, answer] of [["a timeout", "throw"], ["502", 502], ["413", 413]] as const) {
    it(`a 50 KiB mark that a route refuses whole (${name}) goes as parts once the parts are smaller than it`, async () => {
      const h = setup();
      const text = random(37 * KiB);
      seedMarks(h, [mark(0, 0, text)]);
      // The route lets only small bodies through, as the batch went on the wire (a reference is small).
      h.core.refuse = () => {
        if (JSON.stringify(h.core.wire.at(-1)).length <= 30_000) return null;
        if (answer === "throw") throw new Error("timeout");
        return answer;
      };
      const up = h.make();
      await run(up, h, () => up.status().pendingMarks === 0, 30);
      expect(up.status().pendingMarks).toBe(0);
      expect(h.core.marks.map((m) => m.injected)).toEqual([text]);
      expect(h.core.partCalls.length).toBeGreaterThan(0);
      expect(h.core.partCalls.every((p) => bytesOf(p) <= 32 * KiB)).toBe(true);
    });
  }

  for (const answer of [413, 502]) {
    it(`a ${answer} on marks ahead of a multipart mark sends fewer marks, and the parts already acked are not sent again`, async () => {
      const h = setup();
      const text = random(60 * KiB);
      seedMarks(h, [mark(1, 0, "a"), mark(2, 0, "b"), mark(3, 0, "c"), mark(4, 0, text)]);
      h.core.refuse = (b) => (b.turns.length > 1 && b.turns.some((m) => m.injected === text) ? answer : null);
      const up = h.make();
      await run(up, h, () => up.status().pendingMarks === 0, 20);
      expect(up.status().pendingMarks).toBe(0);
      expect(h.core.marks.map((m) => m.injected)).toEqual(["a", "b", "c", text]);
      expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
      expect(h.core.partCalls).toHaveLength(1);
    });
  }

  it("a batch holds one multipart item: two 200 KiB rows go in two batches, and a failed part of the second keeps the first stored", async () => {
    const h = setup();
    h.queue.append({ kind: "req", ex: "a", tool: "claude", agent: "e2e-agent", pid: null, raw: random(150 * KiB) });
    h.queue.append({ kind: "req", ex: "b", tool: "claude", agent: "e2e-agent", pid: null, raw: random(150 * KiB) });
    let thrown = false;
    h.core.refusePart = (p) => (p.seq === 2 && !thrown ? ((thrown = true), "throw") : null);
    const up = h.make();
    await up.start();
    await up.tick();
    expect(up.status().cursor).toBe(1);
    await run(up, h, () => up.status().cursor === 2);
    for (const b of h.core.wire) expect(b.rows.filter((r) => (r as { parts?: unknown }).parts).length).toBeLessThanOrEqual(1);
    expect(h.core.wire.filter((b) => b.rows.length === 2)).toHaveLength(0);
    expect(stored(h)).toEqual(expected(h));
  });

  it("the text of a mark with 200,000 CJK characters goes as parts, and the row after it arrives, every request under 300,000 bytes", async () => {
    const h = setup();
    const text = cjk(200_000);
    h.exchange("e2e-agent");
    seedMarks(h, [mark(0, 0, text)]);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 3 && up.status().pendingMarks === 0);
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.marks[0]!.injected).toBe(text);
    expect(h.core.partCalls[0]!.seq).toBe(0);
    expect(h.core.allRowSeqs().sort()).toEqual([1, 2, 3]);
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(300_000);
  });

  it("a mark with 200,001 characters is dropped without any request for it, and the row after it arrives", async () => {
    const h = setup();
    h.exchange("e2e-agent");
    seedMarks(h, [mark(0, 3, cjk(200_001))]);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 3);
    expect(h.core.marks).toHaveLength(0);
    expect(up.status().pendingMarks).toBe(0);
    expect(h.core.partCalls).toHaveLength(0);
    expect(h.core.allRowSeqs().sort()).toEqual([1, 2, 3]);
    expect(h.logs.some((l) => l.includes("s0:1") && l.includes("dropped"))).toBe(true);
  });

  for (const status of [403, 404]) {
    it(`an old Core (${status} on the part route) gets a 400 KiB text row whole, once, and acks it`, async () => {
      const h = setup();
      rowOfSize(h, 400 * KiB, (n) => "hello world ".repeat(Math.ceil(n / 12)).slice(0, n));
      small(h, 1);
      h.core.refusePart = () => ({ status, ...(status === 403 ? { code: "forbidden" } : {}) });
      const up = h.make();
      await run(up, h, () => up.status().cursor === 2);
      expect(h.core.partCalls).toHaveLength(1);
      expect(stored(h)).toEqual(expected(h));
      expect(h.core.wire.filter((b) => b.rows.some((r) => (r as { parts?: unknown }).parts))).toHaveLength(0);
    });
  }

  it("a big row that does not fit whole stays in the queue while Core has no part route, and goes as parts when Core is back", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    small(h, 2);
    let old = true;
    h.core.refusePart = () => (old ? { status: 403, code: "forbidden" } : null);
    const up = h.make();
    await run(up, h, () => false, 6);
    expect(up.status().cursor).toBe(0);
    expect(h.core.batches.size).toBe(0);
    const probes = h.core.partCalls.length;
    expect(probes).toBeGreaterThanOrEqual(3);
    old = false;
    await run(up, h, () => up.status().cursor === 3);
    expect(h.core.partCalls.length).toBeGreaterThan(probes);
    expect(stored(h)).toEqual(expected(h));
  });

  it("a fallback to the whole row that was set but not yet used is dropped after 10 minutes, and the next try asks for parts", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    // Core loses the parts again and again: after five cuts the row is to go whole, once.
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => ((b.rows[0] as RowRef).parts ? { status: 409, code: "parts_missing" } : h.core.post(b)), postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
    await up.start();
    for (let i = 0; i < 5; i++) {
      await up.tick();
      h.clock.now += 70_000;
    }
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(5);
    const cuts = h.core.partCalls.length;
    h.clock.now += 11 * 60_000;
    await up.tick();
    expect(h.core.partCalls.length).toBeGreaterThan(cuts);
    expect(h.core.wire.every((b) => (b.rows[0] as RowRef).parts)).toBe(true);
  });

  it("a valid row is never replaced by a placeholder: 400 without a code, 413, parts_missing and too_large_local, six times each, then it arrives unchanged", async () => {
    for (const reply of [{ status: 400 }, { status: 413 }, { status: 413, code: "too_large_local" }, { status: 409, code: "parts_missing" }]) {
      for (const big of [false, true]) {
        const h = setup();
        if (big) rowOfSize(h, 1024 * KiB);
        else rowOfSize(h, 2 * KiB);
        let refused = 0;
        const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => (refused++ < 6 ? reply : h.core.post(b)), postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
        await run(up, h, () => up.status().cursor === 1);
        expect(up.status().cursor).toBe(1);
        expect([...h.core.batches.values()].some((b) => b.rows.some((r) => r.kind === "skipped"))).toBe(false);
        expect(stored(h)).toEqual(expected(h));
      }
    }
  });

  it("a row that Core finds invalid five times is still replaced by a placeholder", async () => {
    const h = setup();
    rowOfSize(h, 2 * KiB);
    h.core.refuse = (b) => (b.rows.some((r) => r.kind === "req") ? 400 : null);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1);
    expect([...h.core.batches.values()].flatMap((b) => b.rows).map((r) => r.kind)).toEqual(["skipped"]);
  });

  it("no request is above 300,000 gzip bytes: many 10 KiB rows, marks of multibyte text, and a 190 KiB incompressible row with a 60 KiB mark", async () => {
    const h = setup();
    for (let i = 0; i < 60; i++) h.queue.append({ kind: "req", ex: `r${i}`, tool: "claude", agent: "e2e-agent", pid: null, raw: random(7 * KiB) });
    h.queue.append({ kind: "req", ex: "x", tool: "claude", agent: "e2e-agent", pid: null, raw: random(142 * KiB) });
    seedMarks(h, [...Array.from({ length: 10 }, (_, i) => mark(i, 30, "đ".repeat(15_000))), mark(11, 61, "z".repeat(55_000))]);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 61 && up.status().pendingMarks === 0);
    expect(up.status()).toMatchObject({ cursor: 61, pendingMarks: 0 });
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(300_000);
    for (const b of h.core.wire) expect(b.rows.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0)).toBeLessThanOrEqual(192 * KiB);
    expect(stored(h)).toEqual(expected(h));
  });

  it("a 191 KiB row goes whole and a 193 KiB row goes as parts", async () => {
    const whole = setup();
    rowOfSize(whole, 191 * KiB);
    await run(whole.make(), whole, () => whole.core.batches.size > 0);
    expect(whole.core.partCalls).toHaveLength(0);
    expect(stored(whole)).toEqual(expected(whole));
    const cut = setup();
    rowOfSize(cut, 193 * KiB);
    await run(cut.make(), cut, () => cut.core.batches.size > 0);
    expect(cut.core.partCalls).toHaveLength(1);
    expect(stored(cut)).toEqual(expected(cut));
  });

  it("a row of exactly 96 MiB goes in parts unchanged", async () => {
    const h = setup();
    rowOfSize(h, 96 * 1024 * KiB, (n) => "A".repeat(n));
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1, 4);
    expect(up.status().cursor).toBe(1);
    expect(h.core.partCalls).toHaveLength(384);
    expect(stored(h)).toEqual(expected(h));
    expect(existsSync(join(h.dir, "capture-overflow"))).toBe(false);
  }, 120_000);

  it("a row one byte above 96 MiB is kept whole in the overflow folder before it goes up cut, and the file outlives the queue segment", async () => {
    const h = setup({ segmentBytes: 1000 });
    rowOfSize(h, 96 * 1024 * KiB + 1, (n) => "A".repeat(n));
    small(h, 1);
    const queued = readQueue(h.recorderData, 0, 1).rows[0]!;
    const line = `${JSON.stringify(queued)}\n`;
    let kept = "";
    const up = h.make();
    await up.start();
    const path = join(h.dir, "capture-overflow", `${up.status().streamId}-1.jsonl`);
    h.core.refusePart = () => ((kept ||= existsSync(path) ? readFileSync(path, "utf8") : "<missing>"), null);
    await run(up, h, () => up.status().cursor === 2, 4);
    expect(up.status().cursor).toBe(2);
    expect(kept === line).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const row = [...h.core.batches.values()].flatMap((b) => b.rows).find((r) => r.seq === 1) as { raw: string; truncated: boolean };
    expect(row.truncated).toBe(true);
    expect(row.raw.length).toBe(64 * 1024 * KiB);
    expect(readdirSync(join(h.recorderData, "queue")).some((f) => f.startsWith("seg-000000000001"))).toBe(false);
    expect(readFileSync(path, "utf8") === line).toBe(true);
    expect(h.logs.some((l) => l.includes(path))).toBe(true);
  }, 180_000);

  it("a cut never falls inside an emoji: the part ends before it and the text comes back whole", async () => {
    const h = setup({ partBytes: 16 * KiB });
    const text = `${"a".repeat(16 * KiB - 2)}😀${"b".repeat(60_000)}`;
    seedMarks(h, [mark(0, 0, text)]);
    const up = h.make();
    await run(up, h, () => up.status().pendingMarks === 0);
    expect(Buffer.byteLength(h.core.partCalls[0]!.data)).toBe(16 * KiB - 2);
    expect(h.core.partCalls.every((p) => !p.data.includes("\uFFFD") && bytesOf(p) <= 16 * KiB)).toBe(true);
    expect(h.core.marks[0]!.injected).toBe(text);
  });

  it("after a restart the item is cut again under a new upload id, and a wipe removes the overflow folder and forgets the item", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    h.core.refusePart = (p) => (p.index === 3 ? "throw" : null);
    const first = h.make();
    await first.start();
    await first.tick();
    const firstId = h.core.partCalls[0]!.upload_id;
    h.core.refusePart = () => null;
    h.clock.now += 70_000;
    const second = h.make();
    await run(second, h, () => second.status().cursor === 1);
    expect(h.core.partCalls.at(-1)!.upload_id).not.toBe(firstId);
    expect(stored(h)).toEqual(expected(h));
    mkdirSync(join(h.dir, "capture-overflow"));
    writeFileSync(join(h.dir, "capture-overflow", "x-1.jsonl"), "{}\n");
    await second.wipe();
    expect(existsSync(join(h.dir, "capture-overflow"))).toBe(false);
  });
});
