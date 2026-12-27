import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openQueue } from "../server/recorder-queue.mjs";
import { readQueue } from "../server/queue-reader";
import { createCaptureUploader, type CapturePart, type RowRef } from "../server/capture-uploader";
import { redactRow } from "../server/capture-redact";
import { CAPTURE_MESSAGE_BYTES } from "../server/capture-transport";
import { setup, TURN } from "./support/capture-harness";

/** The end number the journal holds for the first pending turn end. */
const journalBoundary = (h: ReturnType<typeof setup>) =>
  readFileSync(join(h.recorderData, "queue", "capture-marks.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { op: string; end?: { end_seq?: number } })
    .filter((l) => l.op === "end")
    .at(-1)?.end?.end_seq;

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
    const files = () => readdirSync(join(h.recorderData, "queue")).filter((f) => f.startsWith("seg-"));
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
    const segments = () => readdirSync(join(h.recorderData, "queue")).filter((f) => f.startsWith("seg-")).length;
    const before = segments();
    h.core.down = 1;
    await up.tick();
    expect(segments()).toBe(before);
  });
});

describe("a queue that cannot be read", () => {
  it("a segment that fails to read once is sent after it becomes readable, and nothing after it is acked before it", async () => {
    const h = setup({ segmentBytes: 600 });
    const up = h.make();
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const dir = join(h.recorderData, "queue");
    const files = readdirSync(dir).filter((f) => f.startsWith("seg-")).sort();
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

  it("is cut down to the row that is refused, and that row alone is given up with a gap marker so Core's numbers go on", async () => {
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
    expect(h.core.allRowSeqs().sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 6, 7]);
    const marker = [...h.core.batches.values()].flatMap((b) => b.rows).find((r) => r.seq === poison)!;
    expect(marker).toMatchObject({ kind: "gap", gap_to: poison, reason: "invalid_row" });
    expect(marker.raw).toBeUndefined();
    expect(h.core.throughOf()).toBe(7);
    // The original stays on this machine, byte for byte.
    expect(existsSync(join(h.dir, "capture-refused", `${up.status().streamId}-${poison}.jsonl`))).toBe(true);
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
    expect([...h.core.batches.values()].flatMap((b) => b.rows).every((r) => r.kind !== "gap")).toBe(true);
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
    expect(journalBoundary(h)).toBe(3);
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
    expect(journalBoundary(h)).toBe(3);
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
    expect(statSync(join(h.recorderData, "queue", "capture-marks.jsonl")).isFile()).toBe(true);
    await up.wipe();
    const after = up.status();
    expect(after).toMatchObject({ cursor: 0, pendingMarks: 0, failures: 0 });
    expect(after.streamId).not.toBe(before.streamId);
    expect(readdirSync(h.dir)).not.toContain("capture-state.json");
    expect(existsSync(join(h.recorderData, "queue", "capture-marks.jsonl"))).toBe(false);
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

  it("a batch Core already stored is sent again in halves, and the cursor follows Core's answer", async () => {
    const h = setup({ batchRows: 8 });
    h.exchange("ag1", 2);
    let first = true;
    const tries: number[][] = [];
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => { tries.push(b.rows.map((r) => r.seq)); const r = await h.core.post(b); if (first) { first = false; throw new Error("aborted"); } return r; }, postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, batchRows: 8, settleMs: 0, log: () => undefined });
    await drain(up, h, () => up.status().cursor >= 6);
    // The stored six rows are sent again in half; Core answers that it holds all six, and the plugin follows that.
    expect(tries).toEqual([[1, 2, 3, 4, 5, 6], [1, 2, 3]]);
    expect(up.status().cursor).toBe(6);
    expect(h.core.throughOf()).toBe(6);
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

  it("one bad mark among many is reported as lost alone and the others are sent", async () => {
    const h = setup();
    seed(h, [mark(0, 0), mark(1, 0), mark(2, 0), mark(3, 0)]);
    h.core.refuse = (b) => (b.turns.some((t) => t.turn_id === "s2:1") ? 400 : null);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    expect(h.core.marks.map((m) => m.turn_id).sort()).toEqual(["s0:1", "s1:1", "s3:1"]);
    expect(h.core.lost).toMatchObject([{ turn_id: "s2:1", reason: "mark_refused" }]);
    expect(readdirSync(join(h.dir, "capture-refused")).some((f) => f.includes("s2_1"))).toBe(true);
  });

  it("one valid row and one invalid mark: the row reaches Core unchanged and only the mark is reported as lost", async () => {
    const h = setup();
    h.exchange("ag1");
    seed(h, [mark(0, 3), mark(1, 3)]);
    h.core.refuse = (b) => (b.turns.some((t) => t.turn_id === "s1:1") ? 400 : null);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    const rows = [...h.core.batches.values()].flatMap((b) => b.rows);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(rows.every((r) => r.kind !== "gap")).toBe(true);
    expect(h.core.marks.map((m) => m.turn_id)).toEqual(["s0:1"]);
    expect(h.core.lost).toMatchObject([{ turn_id: "s1:1" }]);
  });

  it("a refused single row gets a gap marker without marks, and its marks go next", async () => {
    const h = setup();
    const poison = h.queue.append({ kind: "req", ex: "p", tool: "claude", agent: "agp", pid: null, raw: Buffer.from("POISON").toString("base64") });
    seed(h, [mark(0, poison)]);
    h.core.refuse = (b) => (b.rows.some((r) => r.kind === "req") ? 400 : null);
    const up = h.make();
    await drain(up, h, () => up.status().pendingMarks === 0);
    const holes = [...h.core.batches.values()].filter((b) => b.rows.some((r) => r.kind === "gap" && r.reason === "invalid_row"));
    expect(holes).toHaveLength(1);
    expect(holes[0]!.turns).toEqual([]);
    expect(h.core.marks.map((m) => m.turn_id)).toEqual(["s0:1"]);
  });

  it("the queue is pruned only up to what Core holds exactly, even when it has processed more", async () => {
    const h = setup({ segmentBytes: 600 });
    for (let i = 0; i < 6; i++) h.exchange(`ag${i}`);
    const up = createCaptureUploader({
      dir: h.dir, queueDir: h.recorderData,
      post: async (b) => ({ status: 200, through: b.to_seq, storedThrough: Math.min(b.to_seq, 4), gaps: b.to_seq > 4 ? [{ from: 5, to: b.to_seq }] : [], buffered: 0, resend: [], missing: [] }),
      postPart: async () => ({ status: 200 }), injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined,
    });
    await up.tick();
    expect(up.status()).toMatchObject({ cursor: 4, storedThrough: 4, through: 18 });
    const first = (f: string) => Number(/seg-(\d+)/.exec(f)![1]);
    const kept = readdirSync(join(h.recorderData, "queue")).filter((f) => f.startsWith("seg-")).map(first);
    // Every number above 4 is still on disk.
    expect(Math.min(...kept)).toBeLessThanOrEqual(5);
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
  const stored = (h: ReturnType<typeof setup>) =>
    [...h.core.batches.values()]
      .flatMap((b) => b.rows)
      .filter((r) => r.kind !== "gap")
      .sort((a, b) => a.seq - b.seq)
      // The digest is Core's own column, not part of the row.
      .map((r) => {
        const { d: _d, ...row } = r as Record<string, unknown>;
        return JSON.stringify(row);
      });
  const digests = (rows: string[]) => rows.map((t) => createHash("sha256").update(t).digest("hex").slice(0, 12));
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

  it("a 5 MB row goes as parts of 48 KiB and Core holds exactly the redacted row, with every message within the message limit", async () => {
    const h = setup();
    small(h, 2);
    h.queue.append({ kind: "req", ex: "inc", tool: "claude", agent: "e2e-agent", pid: null, raw: random(5_265_984) });
    small(h, 2);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 5);
    const size = Buffer.byteLength(JSON.stringify(redactRow(readQueue(h.recorderData, 2, 1).rows[0]!)));
    expect(h.core.partCalls).toHaveLength(Math.ceil(size / (48 * KiB)));
    expect(h.core.partCalls.every((p) => bytesOf(p) <= 48 * KiB)).toBe(true);
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(CAPTURE_MESSAGE_BYTES);
    expect(h.core.wire.flatMap((b) => b.rows).filter((r) => (r as { parts?: unknown }).parts)).toHaveLength(1);
  });

  it("a telemetry request goes up as its first 24 bytes under the digest of the whole row, next to the model calls", async () => {
    const h = setup();
    h.exchange("ag1");
    const raw = Buffer.from(`POST /api/event_logging/v2/batch HTTP/1.1\r\nhost: api.anthropic.com\r\n\r\n${"x".repeat(1_400_000)}`).toString("base64");
    h.queue.append({ kind: "req", ex: "log", tool: "claude", host: "api.anthropic.com", agent: "ag1", pid: null, raw });
    h.exchange("ag1");
    await h.make().tick();
    expect(h.core.partCalls).toHaveLength(0);
    expect(h.core.allRowSeqs()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const rows = [...h.core.batches.values()].flatMap((b) => b.rows) as { seq: number; kind: string; raw?: string; d?: string }[];
    const sent = rows.find((r) => r.seq === 4)!;
    expect(Buffer.from(sent.raw!, "base64").toString("latin1")).toBe("POST /api/event_logging/");
    expect(sent.d).toBe(createHash("sha256").update(expected(h)[3]!).digest("hex"));
    expect(rows.filter((r) => r.kind === "req" && r.seq !== 4).every((r) => Buffer.from(r.raw!, "base64").toString("latin1").endsWith("\r\n\r\n{}"))).toBe(true);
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
    expect(digests(stored(h))).toEqual(digests(expected(h)));
    expect([...h.core.batches.values()].some((b) => b.rows.some((r) => r.kind === "gap"))).toBe(false);
  });

  for (const [name, answer] of [["a lost connection", "throw"], ["408", 408], ["502", 502], ["504", 504], ["a 400 without a code", { status: 400 }]] as const) {
    it(`two failures in a row on parts above 24 KiB (${name}) cut the row again in smaller parts, and the rows after it arrive`, async () => {
      const h = setup();
      rowOfSize(h, 1024 * KiB);
      small(h, 3);
      h.core.refusePart = (p) => (bytesOf(p) > 24 * KiB ? answer : null);
      const up = h.make();
      await run(up, h, () => up.status().cursor === 4);
      expect(up.status().cursor).toBe(4);
      const last = h.core.partCalls.at(-1)!;
      expect(bytesOf(last)).toBeLessThanOrEqual(24 * KiB);
      expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(2);
      expect(digests(stored(h))).toEqual(digests(expected(h)));
    });
  }

  it("a 413 on a part halves the parts at once, and a 401 or a refusal of Core backs off without halving", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    h.core.refusePart = (p) => (bytesOf(p) > 24 * KiB ? 413 : null);
    const up = h.make();
    await up.start();
    await up.tick();
    expect(h.core.partCalls.map(bytesOf).slice(0, 2)).toEqual([48 * KiB, 24 * KiB]);
    await run(up, h, () => up.status().cursor === 1);
    expect(digests(stored(h))).toEqual(digests(expected(h)));

    for (const answer of [{ status: 401 }, { status: 400, code: "invalid_param" }]) {
      const g = setup();
      rowOfSize(g, 1024 * KiB);
      g.core.refusePart = () => answer;
      const again = g.make();
      await run(again, g, () => false, 6);
      expect(g.core.partCalls.length).toBeGreaterThan(3);
      expect(g.core.partCalls.every((p) => bytesOf(p) <= 48 * KiB && p.upload_id === g.core.partCalls[0]!.upload_id)).toBe(true);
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

  it("a 40 KiB row whose batch gets 502 twice goes as parts next", async () => {
    const h = setup();
    rowOfSize(h, 40 * KiB);
    let n = 0;
    h.core.refuse = () => (n++ < 2 ? 502 : null);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1);
    expect(h.core.partCalls.length).toBeGreaterThan(0);
    expect(h.core.partCalls.every((p) => bytesOf(p) <= 24 * KiB)).toBe(true);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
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
    expect(digests(stored(h))).toEqual(digests(expected(h)));
  });

  it("a mark above 12 KiB sends its text as parts, and one below it rides the batch whole", async () => {
    const h = setup();
    const text = random(15 * KiB);
    seedMarks(h, [mark(0, 0, text), mark(1, 0, "short")]);
    const up = h.make();
    await run(up, h, () => up.status().pendingMarks === 0, 30);
    expect(h.core.marks.map((m) => m.injected)).toEqual([text, "short"]);
    expect(h.core.partCalls.length).toBe(Math.ceil(Buffer.byteLength(text) / (48 * KiB)));
    expect(h.core.partCalls.every((p) => bytesOf(p) <= 48 * KiB)).toBe(true);
  });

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
      expect(h.core.partCalls).toHaveLength(Math.ceil(Buffer.byteLength(text) / (48 * KiB)));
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
    expect(digests(stored(h))).toEqual(digests(expected(h)));
  });

  it("the text of a mark with 200,000 CJK characters goes as parts, and the row after it arrives, every message within the limit", async () => {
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
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(CAPTURE_MESSAGE_BYTES);
  });

  it("a mark with 200,001 characters of recalled text goes as parts like any other, and the row after it arrives", async () => {
    const h = setup();
    h.exchange("e2e-agent");
    const text = cjk(200_001);
    seedMarks(h, [mark(0, 3, text)]);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 3 && up.status().pendingMarks === 0);
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.marks[0]!.injected).toBe(text);
    expect(h.core.partCalls.length).toBeGreaterThan(1);
    expect(h.core.allRowSeqs().sort()).toEqual([1, 2, 3]);
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(CAPTURE_MESSAGE_BYTES);
  });

  it("five parts_missing answers in a row cut the row anew and halve the parts, and a restart answer cuts anew at once", async () => {
    const h = setup();
    rowOfSize(h, 1024 * KiB);
    let lacking = 0;
    const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => ((b.rows[0] as RowRef).parts && lacking++ < 5 ? { status: 409, code: "parts_missing", partsMissing: [0] } : h.core.post(b)), postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
    await run(up, h, () => up.status().cursor === 1);
    expect(up.status().cursor).toBe(1);
    // The same cut is used for the first four answers: only part 0 goes again. The fifth cuts anew in smaller parts.
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(2);
    expect(h.core.partCalls.at(-1)!.data.length).toBeLessThanOrEqual(24 * KiB);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
    const g = setup();
    rowOfSize(g, 200 * KiB);
    let once = true;
    const again = createCaptureUploader({ dir: g.dir, queueDir: g.recorderData, post: async (b) => ((b.rows[0] as RowRef).parts && once ? ((once = false), { status: 409, code: "parts_missing", restart: true }) : g.core.post(b)), postPart: g.core.postPart, injections: { list: async () => [] }, now: () => g.clock.now, settleMs: 0, log: () => undefined });
    await run(again, g, () => again.status().cursor === 1);
    expect(new Set(g.core.partCalls.map((p) => p.upload_id)).size).toBe(2);
  });

  /** An uploader whose parts take `partMs` on the clock; it counts the parts that are out at the same time. */
  const partCounter = (h: ReturnType<typeof setup>, partMs: number, fail?: (p: CapturePart, out: number) => boolean) => {
    const seen = { out: 0, most: 0, outAtPost: [] as number[], failed: false, outAfterFail: [] as number[] };
    const up = createCaptureUploader({
      dir: h.dir, queueDir: h.recorderData, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined,
      post: async (b) => (seen.outAtPost.push(seen.out), h.core.post(b)),
      postPart: async (p) => {
        seen.most = Math.max(seen.most, ++seen.out);
        if (seen.failed) seen.outAfterFail.push(seen.out);
        const failed = fail?.(p, seen.out) ?? false;
        await new Promise((r) => setTimeout(r, 5));
        h.clock.now += partMs;
        seen.out -= 1;
        if (failed) {
          seen.failed = true;
          throw new Error("offline");
        }
        return h.core.postPart(p);
      },
    });
    return { up, seen };
  };

  it("parts go up side by side on a fast route, at most 8, and one after the other on a slow one", async () => {
    for (const [partMs, most] of [[10, 8], [7_000, 1]] as const) {
      const h = setup();
      rowOfSize(h, 1536 * KiB);
      const { up, seen } = partCounter(h, partMs);
      await run(up, h, () => up.status().cursor === 1);
      expect(seen.most).toBe(most);
      const { total } = h.core.partCalls[0]!;
      expect(total).toBeGreaterThan(16);
      expect(h.core.partCalls.map((p) => p.index).sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, i) => i));
      expect(digests(stored(h))).toEqual(digests(expected(h)));
    }
  });

  it("a lost part stops new ones, waits for those that are out, and only what Core lacks goes again", async () => {
    const h = setup();
    rowOfSize(h, 1536 * KiB);
    let lost: CapturePart | undefined;
    const { up, seen } = partCounter(h, 10, (p, out) => !lost && out === 8 && !!(lost = p));
    await run(up, h, () => up.status().cursor === 1);
    expect(lost).toBeDefined();
    // The part that was lost never reached the fake Core, so each part is there once.
    const { total } = h.core.partCalls[0]!;
    expect(h.core.partCalls.map((p) => p.index).sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
    expect(seen.outAtPost.every((n) => n === 0)).toBe(true);
    // The error sets the window back to 1, also when parts that were out answer fast after it.
    expect(seen.outAfterFail.slice(0, 2)).toEqual([1, 1]);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
  });

  it("parts_missing with indexes sends only those parts again, under the same upload id", async () => {
    const h = setup();
    rowOfSize(h, 300 * KiB);
    let lacking = true;
    const up = createCaptureUploader({
      dir: h.dir, queueDir: h.recorderData,
      post: async (b) => {
        if ((b.rows[0] as RowRef).parts && lacking) {
          lacking = false;
          // Core lost parts 1 and 3 of the cut.
          const have = h.core.staged.get(`${b.stream_id}:${b.rows[0]!.seq}:${(b.rows[0] as RowRef).parts.upload_id}`)!;
          have.delete(1);
          have.delete(3);
          return { status: 409, code: "parts_missing", partsMissing: [1, 3] };
        }
        return h.core.post(b);
      },
      postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined,
    });
    await run(up, h, () => up.status().cursor === 1);
    const perIndex = h.core.partCalls.reduce((m, p) => m.set(p.index, (m.get(p.index) ?? 0) + 1), new Map<number, number>());
    expect([...perIndex.entries()].filter(([, n]) => n > 1)).toEqual([[1, 2], [3, 2]]);
    expect(new Set(h.core.partCalls.map((p) => p.upload_id)).size).toBe(1);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
  });

  it("a valid row is never given up: 400 without a code, 413, parts_missing and too_large_local, six times each, then it arrives unchanged", async () => {
    for (const reply of [{ status: 400 }, { status: 413 }, { status: 413, code: "too_large_local" }, { status: 409, code: "parts_missing" }]) {
      for (const big of [false, true]) {
        const h = setup();
        if (big) rowOfSize(h, 1024 * KiB);
        else rowOfSize(h, 2 * KiB);
        let refused = 0;
        const up = createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: async (b) => (refused++ < 6 ? reply : h.core.post(b)), postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
        await run(up, h, () => up.status().cursor === 1);
        expect(up.status().cursor).toBe(1);
        expect([...h.core.batches.values()].some((b) => b.rows.some((r) => r.kind === "gap"))).toBe(false);
        expect(digests(stored(h))).toEqual(digests(expected(h)));
      }
    }
  });

  it("a row that Core finds invalid five times is given up with a gap marker, and the original stays on this machine", async () => {
    const h = setup();
    rowOfSize(h, 2 * KiB);
    h.core.refuse = (b) => (b.rows.some((r) => r.kind === "req") ? 400 : null);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1);
    expect([...h.core.batches.values()].flatMap((b) => b.rows).map((r) => [r.kind, (r as { reason?: string }).reason])).toEqual([["gap", "invalid_row"]]);
    expect(existsSync(join(h.dir, "capture-refused", `${up.status().streamId}-1.jsonl`))).toBe(true);
  });

  it("no message is above the message limit: many 7 KiB rows, marks of multibyte text, and a 190 KiB incompressible row with a 60 KiB mark", async () => {
    const h = setup();
    for (let i = 0; i < 60; i++) h.queue.append({ kind: "req", ex: `r${i}`, tool: "claude", agent: "e2e-agent", pid: null, raw: random(7 * KiB) });
    h.queue.append({ kind: "req", ex: "x", tool: "claude", agent: "e2e-agent", pid: null, raw: random(142 * KiB) });
    seedMarks(h, [...Array.from({ length: 10 }, (_, i) => mark(i, 30, "đ".repeat(15_000))), mark(11, 61, "z".repeat(55_000))]);
    const up = h.make();
    await run(up, h, () => up.status().cursor === 61 && up.status().pendingMarks === 0);
    expect(up.status()).toMatchObject({ cursor: 61, pendingMarks: 0 });
    expect(Math.max(...h.core.wireSizes)).toBeLessThanOrEqual(CAPTURE_MESSAGE_BYTES);
    for (const b of h.core.wire) expect(b.rows.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0)).toBeLessThanOrEqual(48 * KiB + 8 * KiB);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
  });

  it("a 47 KiB row goes whole and a 49 KiB row goes as parts", async () => {
    const whole = setup();
    rowOfSize(whole, 47 * KiB);
    await run(whole.make(), whole, () => whole.core.batches.size > 0);
    expect(whole.core.partCalls).toHaveLength(0);
    expect(digests(stored(whole))).toEqual(digests(expected(whole)));
    const cut = setup();
    rowOfSize(cut, 49 * KiB);
    await run(cut.make(), cut, () => cut.core.batches.size > 0);
    expect(cut.core.partCalls).toHaveLength(2);
    expect(digests(stored(cut))).toEqual(digests(expected(cut)));
  });

  it("a row of exactly 96 MiB goes in parts unchanged", async () => {
    const h = setup();
    rowOfSize(h, 96 * 1024 * KiB, (n) => "A".repeat(n));
    const up = h.make();
    await run(up, h, () => up.status().cursor === 1, 4);
    expect(up.status().cursor).toBe(1);
    expect(h.core.partCalls).toHaveLength(2048);
    expect(digests(stored(h))).toEqual(digests(expected(h)));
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
    expect(digests(stored(h))).toEqual(digests(expected(h)));
    mkdirSync(join(h.dir, "capture-overflow"));
    writeFileSync(join(h.dir, "capture-overflow", "x-1.jsonl"), "{}\n");
    await second.wipe();
    expect(existsSync(join(h.dir, "capture-overflow"))).toBe(false);
  });
});

describe("batches go up side by side", () => {
  const rowsOf = (h: ReturnType<typeof setup>, n: number) => {
    // Bytes that do not shrink, so that a message holds only a few rows.
    for (let i = 0; i < n; i++) h.queue.append({ kind: "req", ex: `x${i}`, tool: "claude", host: "api.anthropic.com", agent: TURN.agent, pid: null, raw: randomBytes(9_000).toString("base64") });
  };
  const everything = (h: ReturnType<typeof setup>) => readQueue(h.recorderData, 0, 10_000).rows.map((r) => r.seq);

  it("at most 4 on a fast route and one after the other on a slow one, each batch once", async () => {
    for (const [ms, most] of [[10, 4], [7_000, 1]] as const) {
      const h = setup();
      rowsOf(h, 80);
      const all = everything(h);
      let out = 0;
      let seen = 0;
      const ids: string[] = [];
      const up = createCaptureUploader({
        dir: h.dir, queueDir: h.recorderData, postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined,
        post: async (b) => {
          seen = Math.max(seen, ++out);
          ids.push(b.batch_id);
          await new Promise((r) => setTimeout(r, 2));
          h.clock.now += ms;
          out -= 1;
          return h.core.post(b);
        },
      });
      await up.start();
      for (let i = 0; i < 50 && up.status().cursor < all.length; i++) await up.tick();
      expect(h.core.held()).toEqual(all);
      expect(seen).toBe(most);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("lost batches, lost answers, refusals and any order of arrival leave every row and turn end in Core once", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      let state = seed * 7919;
      const random = () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
      const h = setup();
      let faults = 25;
      let most = 0;
      const up = createCaptureUploader({
        dir: h.dir, queueDir: h.recorderData, postPart: h.core.postPart, injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined,
        post: async (b) => {
          await new Promise((r) => setTimeout(r, Math.floor(random() * 4)));
          const fault = faults > 0 ? random() : 1;
          if (fault < 0.3) faults -= 1;
          if (fault < 0.1) throw new Error("lost on the way");
          if (fault < 0.2) return { status: 500 };
          const answer = await h.core.post(b);
          most = Math.max(most, answer.buffered ?? 0);
          if (fault < 0.3) throw new Error("the answer is lost");
          return answer;
        },
      });
      await up.start();
      for (let turn = 0; turn < 4; turn++) {
        rowsOf(h, 15);
        await up.noteTurnEnd(TURN);
      }
      const all = everything(h);
      for (let i = 0; i < 400 && (up.status().cursor < all.length || up.status().pendingMarks > 0); i++) {
        await up.tick();
        h.clock.now += 61_000;
      }
      expect({ seed, held: h.core.held() }).toEqual({ seed, held: all });
      expect(up.status()).toMatchObject({ storedThrough: all.length, pendingMarks: 0, pendingGaps: 0 });
      expect(new Set(h.core.marks.map((m) => m.turn_id)).size).toBe(4);
      expect(h.core.marks).toHaveLength(4);
      // Core never comes near the 10 waiting batches at which it gives up a hole.
      expect(most).toBeLessThan(5);
    }
  }, 60_000);
});
