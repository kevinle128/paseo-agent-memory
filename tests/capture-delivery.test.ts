import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCaptureUploader, CaptureBusy, type CaptureBatchBody, type CaptureReply, type RowRef } from "../server/capture-uploader";
import { setup, TURN, type Harness } from "./support/capture-harness";

/** What a Core that only reports cursors answers for a batch: the numbers it is told, nothing stored. */
const reply = (over: Partial<CaptureReply> = {}): CaptureReply => ({ status: 200, through: 0, storedThrough: 0, gaps: [], buffered: 0, resend: [], missing: [], ...over });

/** An uploader on the harness whose Core is a function: every batch it sends is kept in `sent`. */
function scripted(h: Harness, answer: (b: CaptureBatchBody, n: number) => CaptureReply | Promise<CaptureReply>) {
  const sent: CaptureBatchBody[] = [];
  const up = createCaptureUploader({
    dir: h.dir, queueDir: h.recorderData,
    post: async (b) => (sent.push(b), answer(b, sent.length)),
    postPart: async () => ({ status: 200 }),
    injections: { list: async () => [] }, now: () => h.clock.now, batchRows: h.batchRows, settleMs: 0, log: (l) => h.logs.push(l),
  });
  return { up, sent };
}

const segments = (h: Harness) => readdirSync(join(h.recorderData, "queue")).filter((f) => f.startsWith("seg-")).sort();
const firstOf = (file: string) => Number(/seg-(\d+)/.exec(file)![1]);
const wait = async (up: { tick(): Promise<unknown> }, h: Harness, times: number) => {
  for (let i = 0; i < times; i++) {
    await up.tick();
    h.clock.now += 70_000;
  }
};

describe("the two cursors", () => {
  it("both follow every answer of Core, up and down", async () => {
    const h = setup({ batchRows: 3 });
    h.exchange("ag1", 3);
    const answers = [reply({ through: 3, storedThrough: 3 }), reply({ through: 6, storedThrough: 5, gaps: [{ from: 6, to: 6 }] })];
    // The third answer is Core after a restore from backup: it holds less than before.
    const { up } = scripted(h, (b, n) => (n <= 2 ? answers[n - 1]! : reply({ through: 2, storedThrough: 2 })));
    await up.tick();
    expect(up.status()).toMatchObject({ through: 2, storedThrough: 2, cursor: 2 });
    expect(JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8"))).toMatchObject({ through: 2, storedThrough: 2, cursor: 2 });
  });

  it("the state file keeps the cursor of the older plugin equal to what Core holds, and keeps its turn counts", async () => {
    const h = setup();
    h.exchange("ag1");
    writeFileSync(join(h.dir, "capture-state.json"), JSON.stringify({ streamId: "old", cursor: 0, pending: [], marks: [], lastEndAt: {}, turnCount: { ag1: 7 } }));
    const { up } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await up.start();
    await up.tick();
    expect(JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8"))).toMatchObject({ streamId: "old", cursor: 3, storedThrough: 3, through: 3, turnCount: { ag1: 7 } });
  });

  it("an old state file with only a cursor is read as what Core holds", async () => {
    const h = setup();
    h.exchange("ag1", 2);
    writeFileSync(join(h.dir, "capture-state.json"), JSON.stringify({ streamId: "old", cursor: 4, pending: [], marks: [], lastEndAt: {}, turnCount: {} }));
    const { up, sent } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await up.start();
    await up.tick();
    expect(sent.map((b) => [b.from_seq, b.to_seq])).toEqual([[5, 6]]);
  });

  it("a 202 buffered answer makes no step back: the next batch goes on above the one that waits", async () => {
    const h = setup({ batchRows: 2 });
    h.exchange("ag1", 2);
    const { up, sent } = scripted(h, (b) => reply({ status: 202, through: 0, storedThrough: 0, buffered: 1 }));
    await up.tick();
    expect(sent.map((b) => [b.from_seq, b.to_seq])).toEqual([[1, 2], [3, 4], [5, 6]]);
    expect(up.status()).toMatchObject({ through: 0, buffered: 1 });
  });
});

describe("no local row goes before Core holds it", () => {
  it("the queue is pruned up to stored_through only, after every answer", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    expect(segments(h).length).toBeGreaterThan(3);
    let stored = 4;
    const { up } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: Math.min(stored, b.to_seq), gaps: b.to_seq > stored ? [{ from: stored + 1, to: b.to_seq }] : [] }));
    await up.tick();
    expect(up.status()).toMatchObject({ cursor: 4, through: 18 });
    // A segment is deleted only when every number in it is at or below stored_through.
    const kept = segments(h).map(firstOf);
    expect(kept.every((first, i) => i === kept.length - 1 || kept[i + 1]! - 1 > 4)).toBe(true);
    expect(Math.min(...kept)).toBeLessThanOrEqual(5);
    // The rows above stored_through are still readable.
    const rows = readdirSync(join(h.recorderData, "queue")).filter((f) => f.startsWith("seg-")).map((f) => readFileSync(join(h.recorderData, "queue", f), "utf8")).join("");
    for (const seq of [5, 6, 18]) expect(rows).toContain(`"seq":${seq}}`);
    stored = 18;
    // Core still waits for 5-18: the rows go up again, and the answer lets everything below it go. The newest segment never goes.
    await up.tick();
    expect(up.status().cursor).toBe(18);
    expect(segments(h)).toHaveLength(1);
  });

  it("a row under a pending gap is kept, and goes once the gap is filled", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    let gap: { from: number; to: number }[] = [{ from: 7, to: 9 }];
    const { up, sent } = scripted(h, (b) => reply({ through: 18, storedThrough: gap.length ? 6 : 18, gaps: gap }));
    await wait(up, h, 1);
    expect(up.status()).toMatchObject({ cursor: 6, through: 18, pendingGaps: 1 });
    expect(segments(h).map(firstOf).some((f) => f <= 7)).toBe(true);
    // Core named 7-9: those rows went up first.
    expect(sent.some((b) => b.from_seq === 7 && b.to_seq === 9)).toBe(true);
    gap = [];
    await wait(up, h, 2);
    expect(up.status()).toMatchObject({ cursor: 18, pendingGaps: 0 });
  });
});

describe("what Core names goes first", () => {
  it("the missing range of a notice is sent before any newer number", async () => {
    const h = setup({ batchRows: 3 });
    h.exchange("ag1", 3);
    // Core names 7-9 after the first batch. The range is sent first, whatever Core's cursor says after it.
    const { up, sent } = scripted(h, (b, n) => (n === 1 ? reply({ through: 3, storedThrough: 3, missing: [{ from: 7, to: 9 }] }) : n === 2 ? reply({ through: 3, storedThrough: 3 }) : reply({ through: b.to_seq, storedThrough: b.to_seq })));
    await up.tick();
    expect(sent.map((b) => [b.from_seq, b.to_seq])).toEqual([[1, 3], [7, 9], [4, 6], [7, 9]]);
  });

  it("a range whose buffered piece was lost is sent again", async () => {
    const h = setup({ batchRows: 3 });
    h.exchange("ag1", 3);
    let first = true;
    const { up, sent } = scripted(h, (b) => {
      const through = Math.max(b.to_seq, 3);
      if (first) {
        first = false;
        return reply({ through: 3, storedThrough: 3, resend: [{ from: 4, to: 6 }] });
      }
      return reply({ through, storedThrough: through });
    });
    await up.tick();
    expect(sent.slice(0, 2).map((b) => [b.from_seq, b.to_seq])).toEqual([[1, 3], [4, 6]]);
  });

  it("a range that the queue does not hold at all goes as a batch of gap markers only", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    let first = true;
    // Core waits for 30-33; the queue ends at 18.
    const { up, sent } = scripted(h, (b) => {
      if (first) {
        first = false;
        return reply({ through: 18, storedThrough: 0, gaps: [{ from: 30, to: 33 }] });
      }
      return reply({ through: 18, storedThrough: 18 });
    });
    await up.tick();
    const markers = sent.find((b) => b.from_seq === 30)!;
    expect(markers).toMatchObject({ from_seq: 30, to_seq: 33, turns: [] });
    expect(markers.rows).toMatchObject([{ seq: 30, kind: "gap", gap_to: 33, reason: "not_in_queue" }]);
  });
});

describe("a number that no row holds", () => {
  const rowFile = (h: Harness, seq: number) => {
    const dir = join(h.recorderData, "queue");
    return readdirSync(dir).filter((f) => f.startsWith("seg-")).sort().reverse().find((f) => firstOf(f) <= seq)!;
  };

  it("a damaged line inside a segment that can be read is a damaged_line marker, between the rows around it", async () => {
    const h = setup();
    h.exchange("ag1", 2);
    const path = join(h.recorderData, "queue", rowFile(h, 3));
    const lines = readFileSync(path, "utf8").split("\n");
    lines[2] = "{this line is damaged";
    writeFileSync(path, lines.join("\n"));
    const { up, sent } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await up.tick();
    expect(sent[0]!.rows.map((r) => [r.seq, r.kind === "gap" ? (r as { reason?: string }).reason : "row"])).toEqual([[1, "row"], [2, "row"], [3, "damaged_line"], [4, "row"], [5, "row"], [6, "row"]]);
    expect(sent[0]!.rows[2]).toMatchObject({ gap_to: 3 });
  });

  it("a segment that is gone from the middle of the queue is a not_in_queue marker", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const files = segments(h);
    const lost = files[1]!;
    const next = firstOf(files[2]!);
    rmSync(join(h.recorderData, "queue", lost));
    const { up, sent } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await up.tick();
    const marker = sent.flatMap((b) => b.rows).find((r) => r.kind === "gap")!;
    expect(marker).toMatchObject({ seq: firstOf(lost), gap_to: next - 1, reason: "not_in_queue" });
  });

  it("a queue that starts above 1 opens the stream with a not_in_queue marker from 1", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const files = segments(h);
    for (const f of files.slice(0, 2)) rmSync(join(h.recorderData, "queue", f));
    const first = firstOf(files[2]!);
    const { up, sent } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await up.tick();
    expect(sent[0]!.from_seq).toBe(1);
    expect(sent[0]!.rows[0]).toMatchObject({ seq: 1, kind: "gap", gap_to: first - 1, reason: "not_in_queue" });
  });

  it("a segment that cannot be read is never reported as lost: no marker is sent for it, and the rows before it are sent as rows", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const dir = join(h.recorderData, "queue");
    const files = segments(h);
    const seg = join(dir, files[1]!);
    renameSync(seg, `${seg}.away`);
    mkdirSync(seg);
    const { up, sent } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await wait(up, h, 2);
    expect(sent.flatMap((b) => b.rows).some((r) => r.kind === "gap")).toBe(false);
    expect(Math.max(...sent.map((b) => b.to_seq))).toBe(firstOf(files[1]!) - 1);
  });

  it("the last line of the newest segment is not a gap while it is being written", async () => {
    const h = setup();
    h.exchange("ag1");
    appendFileSync(join(h.recorderData, "queue", segments(h)[0]!), '{"seq":4,"t":1,"kind":"req"');
    const { up, sent } = scripted(h, (b) => reply({ through: b.to_seq, storedThrough: b.to_seq }));
    await up.tick();
    expect(sent.flatMap((b) => b.rows).map((r) => r.seq)).toEqual([1, 2, 3]);
  });
});

describe("a segment that stays unreadable", () => {
  /** Six exchanges in segments of a few rows; the second segment cannot be read. */
  function blocked() {
    const h = setup({ segmentBytes: 600, batchRows: 1 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const files = segments(h);
    const seg = join(h.recorderData, "queue", files[1]!);
    renameSync(seg, `${seg}.away`);
    mkdirSync(seg);
    const restore = () => (rmSync(seg, { recursive: true }), renameSync(`${seg}.away`, seg));
    return { h, files, restore, hole: { from: firstOf(files[1]!), to: firstOf(files[2]!) - 1 } };
  }

  it("is waited for two ticks and read past on the third, and the range goes up when the segment can be read again", async () => {
    const { h, hole, restore } = blocked();
    const { up, sent } = scripted(h, (b) => reply({ status: b.from_seq > hole.from ? 202 : 200, through: b.from_seq > hole.from ? hole.from - 1 : b.to_seq, storedThrough: b.from_seq > hole.from ? hole.from - 1 : b.to_seq, buffered: 1 }));
    await wait(up, h, 2);
    expect(Math.max(...sent.map((b) => b.to_seq))).toBe(hole.from - 1);
    await wait(up, h, 1);
    // The third tick sends what lies after the segment, ahead of the hole.
    expect(sent.some((b) => b.from_seq > hole.to)).toBe(true);
    expect(sent.flatMap((b) => b.rows).some((r) => r.kind === "gap")).toBe(false);
    restore();
    const before = sent.length;
    await up.tick();
    // The unreadable range is sent as soon as it can be read: it goes before anything newer.
    expect(sent[before]).toMatchObject({ from_seq: hole.from, to_seq: expect.any(Number) });
    expect(sent[before]!.rows.every((r) => r.kind !== "gap")).toBe(true);
  });

  it("Core notices the hole at the 5th piece and processes past it at the 10th, and a late fill is stored in place", async () => {
    const { h, hole, restore } = blocked();
    // The harness Core is the model of the receive rules: pieces behind the hole, the notice, the forcing.
    const up = h.make();
    await wait(up, h, 3);
    const s = h.core.stream(up.status().streamId);
    // The pieces behind the hole: the notice is absent on the first four and present from the fifth on, naming the hole.
    const behind = h.core.replies.filter((r) => r.status === 202);
    expect(behind.map((r) => r.missing!.length > 0)).toEqual([false, false, false, false, true, true, true, true, true]);
    expect(behind[4]!.missing).toEqual([{ from: hole.from, to: hole.to }]);
    // The 10th piece makes Core process past the hole: a pending gap, and the plugin keeps the rows above stored_through.
    expect(s.gaps).toEqual([{ from: hole.from, to: hole.to }]);
    expect(h.core.replies.at(-1)).toMatchObject({ status: 200, through: 18 });
    expect(up.status()).toMatchObject({ through: 18, pendingGaps: 1, cursor: hole.from - 1 });
    restore();
    await wait(up, h, 3);
    expect(s.gaps).toEqual([]);
    expect(h.core.held()).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(up.status()).toMatchObject({ cursor: 18, pendingGaps: 0 });
    expect(h.core.wire.flatMap((b) => b.rows).some((r) => r.kind === "gap")).toBe(false);
  });
});

describe("a conflict", () => {
  it("starts a new stream with every local row kept, and sends the history again from the first row", async () => {
    const h = setup();
    h.exchange("ag1", 2);
    const up = h.make();
    await up.start();
    const old = up.status().streamId;
    // Core holds other content under number 2 of this stream.
    h.core.stream(old).rows.set(2, "another digest");
    h.core.stream(old).through = 3;
    await up.tick();
    expect(up.status().streamId).not.toBe(old);
    expect(h.logs.some((l) => l.includes("other content") && l.includes("new stream"))).toBe(true);
    expect(h.core.stream(up.status().streamId).rows.size).toBe(6);
    expect(up.status().cursor).toBe(6);
    expect(readFileSync(join(h.recorderData, "queue", "capture-stream"), "utf8")).toBe(up.status().streamId);
  });
});

describe("what never makes a row or a mark be given up", () => {
  it("invalid_batch, timeouts and a lost channel, six times each, give no gap marker and the rows arrive unchanged", async () => {
    for (const bad of [{ status: 400, code: "invalid_batch" }, "throw", "busy"] as const) {
      const h = setup();
      h.exchange("ag1");
      let n = 0;
      const { up, sent } = scripted(h, (b) => {
        if (n++ < 6) {
          if (bad === "throw") throw new Error("capture timeout");
          if (bad === "busy") throw new CaptureBusy();
          return bad;
        }
        return reply({ through: b.to_seq, storedThrough: b.to_seq });
      });
      await wait(up, h, 14);
      expect(up.status().cursor).toBe(3);
      expect(sent.flatMap((b) => b.rows).some((r) => r.kind === "gap")).toBe(false);
    }
  });

  it("a busy channel counts as nothing: no failure, no wait, and the next batch is as big as before", async () => {
    const h = setup({ batchRows: 8 });
    h.exchange("ag1", 2);
    let busy = true;
    const { up, sent } = scripted(h, (b) => {
      if (busy) throw new CaptureBusy();
      return reply({ through: b.to_seq, storedThrough: b.to_seq });
    });
    expect(await up.tick()).toBe("waiting");
    expect(up.status()).toMatchObject({ failures: 0, nextTryInMs: 0 });
    busy = false;
    await up.tick();
    expect(sent.map((b) => b.rows.length)).toEqual([6, 6]);
  });

  it("a row that Core refuses five times after it was rebuilt from parts is given up with a gap marker, and the original is kept", async () => {
    const h = setup();
    h.queue.append({ kind: "req", ex: "big", tool: "claude", agent: "ag1", pid: null, raw: Buffer.alloc(300 * 1024, 7).toString("base64") });
    h.core.refuse = (b) => (String((b.rows[0] as { raw?: string }).raw ?? "").length > 100_000 ? 400 : null);
    const up = h.make();
    await wait(up, h, 20);
    const marker = [...h.core.batches.values()].flatMap((b) => b.rows).find((r) => r.kind === "gap")!;
    expect(marker).toMatchObject({ seq: 1, gap_to: 1, reason: "invalid_row" });
    expect(existsSync(join(h.dir, "capture-refused", `${up.status().streamId}-1.jsonl`))).toBe(true);
    expect(up.status().cursor).toBe(1);
  });
});

describe("turn ends and marks", () => {
  const seed = (h: Harness, marks: object[]) => writeFileSync(join(h.dir, "capture-state.json"), JSON.stringify({ streamId: "st", cursor: 0, pending: [], marks, lastEndAt: {}, turnCount: {} }));
  const mark = (id: string, end_seq: number, ended_at: number, injected: string | null = null) => ({ turn_id: id, session_id: id, tool: "claude", key: { agent: id, pid: null }, end_seq, ended_at, injected });

  it("marks go in the order of end number, end time and turn id, with none skipped", async () => {
    const h = setup();
    h.exchange("ag1");
    seed(h, [mark("c", 3, 5), mark("b", 3, 5), mark("a", 3, 4), mark("early", 1, 9)]);
    const up = h.make();
    await up.start();
    await up.tick();
    expect(h.core.marks.map((m) => m.turn_id)).toEqual(["early", "a", "b", "c"]);
    const batch = [...h.core.batches.values()][0]!;
    expect(batch.turns.map((m) => m.turn_id)).toEqual(["early", "a", "b", "c"]);
  });

  it("a mark leaves only when an answer says Core has processed up to its end, and goes again until then", async () => {
    const h = setup();
    h.exchange("ag1");
    await h.make().noteTurnEnd(TURN);
    let through = 1;
    const { up, sent } = scripted(h, (b) => reply({ through: Math.min(through, b.to_seq), storedThrough: Math.min(through, b.to_seq) }));
    await up.start();
    await up.tick();
    expect(up.status().pendingMarks).toBe(1);
    expect(sent[0]!.turns).toHaveLength(1);
    through = 3;
    h.clock.now += 70_000;
    await up.tick();
    expect(up.status().pendingMarks).toBe(0);
  });

  it("turn ends keep their ids when the state file is lost, and every turn reaches Core exactly once", async () => {
    const h = setup({ settleMs: 5_000 });
    const first = h.make();
    await first.start();
    h.exchange("ag1");
    await first.noteTurnEnd(TURN);
    h.clock.now += 6_000;
    await first.tick();
    expect(h.core.marks).toHaveLength(1);
    h.exchange("ag1");
    // This end is only noted: the settle wait is not over. Then the state file is lost.
    await first.noteTurnEnd(TURN);
    const stream = first.status().streamId;
    rmSync(join(h.dir, "capture-state.json"));
    const second = h.make();
    await second.start();
    expect(second.status().streamId).toBe(stream);
    h.clock.now += 6_000;
    await second.tick();
    await second.tick();
    expect(h.core.marks).toHaveLength(2);
    expect(new Set(h.core.marks.map((m) => m.turn_id)).size).toBe(2);
    expect(h.core.marks.map((m) => m.end_seq)).toEqual([3, 6]);
    // Rows that Core held already were sent again and taken as they were: each number is stored once.
    expect(h.core.held()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(h.core.allRowSeqs().length).toBeGreaterThanOrEqual(6);
    expect(second.status()).toMatchObject({ cursor: 6, pendingMarks: 0 });
  });

  it("a turn end of the same session twice in a millisecond gets two ids", async () => {
    const h = setup();
    const up = h.make();
    await up.noteTurnEnd(TURN);
    await up.noteTurnEnd(TURN);
    expect(up.status().pendingMarks).toBe(2);
    h.exchange("ag1");
    await up.tick();
    expect(new Set(h.core.marks.map((m) => m.turn_id)).size).toBe(2);
    expect(h.core.marks.every((m) => /^ag1:\d+:[0-9a-f]{8}$/.test(m.turn_id))).toBe(true);
  });

  it("a state file of the older plugin with turn ends and marks in it is taken into the journal, once", async () => {
    const h = setup();
    h.exchange("ag1");
    writeFileSync(join(h.dir, "capture-state.json"), JSON.stringify({ streamId: "old", cursor: 0, pending: [{ tool: "claude", session: "ag1", agent: "ag1", at: 5, end_seq: 3 }], marks: [mark("ag1:1", 3, 4)], lastEndAt: {}, turnCount: { ag1: 1 } }));
    const first = h.make();
    await first.start();
    expect(first.status().pendingMarks).toBe(2);
    expect(JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8"))).not.toHaveProperty("marks");
    const second = h.make();
    await second.start();
    expect(second.status().pendingMarks).toBe(2);
    await second.tick();
    expect(h.core.marks).toHaveLength(2);
  });
});

describe("restart and repeat", () => {
  it("a message in flight at the stop is logged at the next start, and the same range is sent again", async () => {
    const h = setup();
    h.exchange("ag1");
    const hung = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: () => new Promise(() => undefined), postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
    void hung.tick();
    const file = join(h.dir, "capture-state.json");
    for (let i = 0; i < 100 && !(existsSync(file) && readFileSync(file, "utf8").includes("inflight")); i++) await new Promise((r) => setTimeout(r, 10));
    const wrote = JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8")) as { inflight?: { id: string } };
    expect(wrote.inflight?.id).toMatch(/:1-3:/);
    const second = h.make();
    await second.start();
    expect(h.logs.some((l) => l.includes(`message ${wrote.inflight!.id} was in flight at the stop; it is sent again`))).toBe(true);
    await second.tick();
    expect(h.core.held()).toEqual([1, 2, 3]);
    expect(JSON.parse(readFileSync(join(h.dir, "capture-state.json"), "utf8")).inflight).toBeUndefined();
  });

  it("a batch sent again after a lost answer is acked as a duplicate and stored once", async () => {
    const h = setup({ batchRows: 1 });
    h.queue.append({ kind: "open", ex: "x", tool: "claude", agent: "ag1", pid: null });
    const answers: CaptureReply[] = [];
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => (answers.push(await h.core.post(b)), answers.at(-1)!), postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
    h.core.loseAcks = 1;
    await up.tick();
    expect(up.status().cursor).toBe(0);
    h.clock.now += 70_000;
    await up.tick();
    expect(h.core.calls).toBe(2);
    expect(answers.at(-1)).toMatchObject({ status: 200, duplicate: true, through: 1, storedThrough: 1 });
    expect(h.core.batches.size).toBe(1);
    expect(h.core.rows.get(up.status().streamId)).toEqual([1]);
    expect(up.status().cursor).toBe(1);
  });

  it("a Core that restarted between two messages loses nothing: the plugin goes on from where Core stands", async () => {
    const h = setup({ batchRows: 3 });
    h.exchange("ag1", 3);
    const up = h.make();
    await up.tick();
    expect(up.status().cursor).toBe(9);
    h.core.restart();
    h.exchange("ag1", 1);
    await up.tick();
    expect(h.core.held()).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it("a lost state file is followed by one empty batch that asks Core where the stream stands, and no row Core holds is sent again", async () => {
    const h = setup({ segmentBytes: 400 });
    h.exchange("ag1", 6);
    const first = h.make();
    await first.tick();
    expect(segments(h).length).toBeLessThan(3);
    const stream = first.status().streamId;
    const held = h.core.calls;
    rmSync(join(h.dir, "capture-state.json"));
    const second = h.make();
    await second.start();
    await second.tick();
    const ask = h.core.wire.at(held)!;
    expect(ask).toMatchObject({ rows: [], turns: [], from_seq: 1, to_seq: 0 });
    // The queue is pruned below what Core holds: no marker is laid over those numbers and nothing is sent again.
    expect(h.core.wire.slice(held).flatMap((b) => b.rows)).toEqual([]);
    expect(h.core.held()).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(second.status()).toMatchObject({ cursor: 18, through: 18, streamId: stream });
    // More rows go on from there.
    h.exchange("ag1");
    await second.tick();
    expect(h.core.wire.at(-1)).toMatchObject({ from_seq: 19, to_seq: 21 });
  });

  it("a gap that was pending when the plugin stopped is filled after the restart, with nothing else to send", async () => {
    const h = setup({ segmentBytes: 600, batchRows: 1 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const files = segments(h);
    const seg = join(h.recorderData, "queue", files[1]!);
    renameSync(seg, `${seg}.away`);
    mkdirSync(seg);
    const hole = { from: firstOf(files[1]!), to: firstOf(files[2]!) - 1 };
    const first = h.make();
    await wait(first, h, 3);
    expect(first.status()).toMatchObject({ pendingGaps: 1, through: 18, cursor: hole.from - 1 });
    rmSync(seg, { recursive: true });
    renameSync(`${seg}.away`, seg);
    // A new process: Core has processed everything, so only the gap that the state file remembers brings the rows up.
    const second = h.make();
    await second.start();
    await second.tick();
    expect(h.core.stream(first.status().streamId).gaps).toEqual([]);
    expect(second.status()).toMatchObject({ cursor: 18, pendingGaps: 0 });
  });
});

describe("health", () => {
  it("is logged once a minute while rows wait, and status carries the same numbers", async () => {
    const h = setup();
    h.exchange("ag1");
    h.core.down = 100;
    const up = h.make();
    await up.tick();
    expect(h.logs.filter((l) => l.startsWith("capture: health"))).toEqual(["capture: health stored_through=0 through=0 depth=3 inflight_age_ms=0 pending_gaps=0 buffered=0 failures=0"]);
    h.clock.now += 20_000;
    await up.tick();
    expect(h.logs.filter((l) => l.startsWith("capture: health"))).toHaveLength(1);
    h.clock.now += 60_000;
    await up.tick();
    expect(h.logs.filter((l) => l.startsWith("capture: health"))).toHaveLength(2);
    expect(up.status()).toMatchObject({ storedThrough: 0, through: 0, depth: 3, inflightAgeMs: 0, pendingGaps: 0, buffered: 0 });
  });
});

describe("edges of the range rules", () => {
  it("a marker that Core keeps as a piece behind a hole (202) is accepted, and the rows after the refused row go on", async () => {
    const h = setup({ batchRows: 8 });
    h.exchange("ag1");
    const poison = h.queue.append({ kind: "req", ex: "p", tool: "claude", agent: "agp", pid: null, raw: Buffer.from("POISON").toString("base64") });
    h.exchange("ag2");
    const sent: CaptureBatchBody[] = [];
    const up = createCaptureUploader({
      dir: h.dir, queueDir: h.recorderData,
      post: async (b) => {
        sent.push(b);
        if (b.rows.some((r) => r.kind === "req" && String(r.raw ?? "") === Buffer.from("POISON").toString("base64"))) return { status: 400, code: "invalid_param" };
        if (b.rows[0]?.kind === "gap") return reply({ status: 202, through: poison - 1, storedThrough: poison - 1, buffered: 1 });
        return reply({ through: b.to_seq, storedThrough: b.to_seq });
      },
      postPart: async () => ({ status: 200 }), injections: { list: async () => [] }, now: () => h.clock.now, batchRows: 8, settleMs: 0, log: () => undefined,
    });
    await wait(up, h, 30);
    expect(sent.filter((b) => b.rows[0]?.kind === "gap")).toHaveLength(1);
    expect(up.status().failures).toBe(0);
    expect(Math.max(...sent.map((b) => b.to_seq))).toBe(7);
  });

  it("a range that Core names and the queue lost, read with one row at a time, still gets its marker: the row above it proves the range is absent", async () => {
    const h = setup({ batchRows: 1 });
    h.exchange("ag1", 2);
    const path = join(h.recorderData, "queue", segments(h)[0]!);
    const lines = readFileSync(path, "utf8").split("\n");
    lines[3] = "{damaged";
    lines[4] = "{damaged";
    writeFileSync(path, lines.join("\n"));
    let first = true;
    const { up, sent } = scripted(h, (b) => {
      if (first) {
        first = false;
        return reply({ through: 6, storedThrough: 3, gaps: [{ from: 4, to: 5 }] });
      }
      return reply({ through: 6, storedThrough: 6 });
    });
    await up.tick();
    const marker = sent.find((b) => b.from_seq === 4)!;
    expect(marker.rows).toMatchObject([{ seq: 4, kind: "gap", gap_to: 5, reason: "damaged_line" }]);
  });
});
