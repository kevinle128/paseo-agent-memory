import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGitSpool, type GitBlobRef, type GitMark, type PaneGit, type TakeInput, type TakeResult } from "../server/capture-git";
import { setup, TURN } from "./support/capture-harness";

const HASH = "f".repeat(64);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = () => sleep(40);
/** Waits for a condition that the uploader reaches on its own (a snapshot taken, a file written). */
async function until(cond: () => boolean) {
  for (let i = 0; i < 500 && !cond(); i++) await sleep(10);
  expect(cond()).toBe(true);
}
/** Ticks until Core holds `n` marks: a mark is made only when its snapshot is done. */
async function drain(h: ReturnType<typeof setup>, up: { tick(): Promise<unknown> }, n: number) {
  for (let i = 0; i < 500 && h.core.marks.length < n; i++) {
    await up.tick();
    if (h.core.marks.length < n) await sleep(10);
  }
  expect(h.core.marks.length).toBeGreaterThanOrEqual(n);
}
const journalHas = (h: ReturnType<typeof setup>, text: string) => {
  const file = join(h.recorderData, "queue", "capture-marks.jsonl");
  return existsSync(file) && readFileSync(file, "utf8").includes(text);
};
const linked = { ...TURN, cwd: "/work/task", task: "task-1" };

/** A git capture whose answers the test writes. The spool is the real one, so chunks are read from files. */
function scripted(h: ReturnType<typeof setup>) {
  const spoolDir = join(h.dir, "git-spool");
  const spool = createGitSpool(spoolDir);
  const calls: TakeInput[] = [];
  const links: { cwd: string; task: string; prev: PaneGit | undefined }[] = [];
  const stat = { n: 0 };
  let plan: (input: TakeInput) => Promise<TakeResult> | TakeResult = () => ({});
  const capture = {
    take: async (input: TakeInput) => (calls.push(input), plan(input)),
    link: async (input: { cwd: string; task: string; prev: PaneGit | undefined }): Promise<PaneGit> => (links.push(input), { task: input.task, n: input.prev?.n ?? 0, repos: {}, subs: {}, changes: null, link: { at: 5, anchors: { ".": "b".repeat(40) } } }),
    chunk: spool.chunk,
    keep: spool.keep,
    clear: async () => void (stat.n += 1, await spool.clear()),
  };
  const state = (n: number, over: Partial<PaneGit> = {}): PaneGit => ({ task: "task-1", n, repos: { ".": "a".repeat(40) }, subs: {}, changes: `digest-${n}`, ...over });
  const changed = (n: number, diff = "AAAA"): TakeResult => ({ git: { pane: "ag1", changes: { repos: [{ path: ".", diff, untracked: [] }] }, tree_hash: HASH }, next: state(n) });
  return { capture, spool, spoolDir, calls, links, stat, state, changed, plan: (f: typeof plan) => void (plan = f) };
}

const stream = async function* (bytes: Buffer) {
  yield bytes;
};

describe("capture uploader: git state of a pane", () => {
  it("a turn of a pane with a task link carries the snapshot taken at its end, and the next snapshot starts from the state it left", async () => {
    const h = setup();
    const g = scripted(h);
    g.plan((i) => g.changed(i.prev ? i.prev.n + 1 : 1));
    const withGit = h.make(g.capture);
    h.exchange("ag1");
    await withGit.noteTurnEnd(linked);
    h.exchange("ag1");

    await withGit.noteTurnEnd(linked);

    await drain(h, withGit, 2);
    expect(h.core.marks).toHaveLength(2);
    expect(h.core.marks[0]!.git).toEqual({ pane: "ag1", changes: { repos: [{ path: ".", diff: "AAAA", untracked: [] }] }, tree_hash: HASH });
    expect(g.calls.map((c) => [c.cwd, c.task, c.pane, c.prev?.n])).toEqual([["/work/task", "task-1", "ag1", undefined], ["/work/task", "task-1", "ag1", 1]]);
    expect(h.core.marks[0]!.d).toBeDefined();
  });

  it("a task link seen at a turn start fixes the start of the chain once; a pane with no link does not", async () => {
    const h = setup();
    const g = scripted(h);
    g.plan((i) => g.changed((i.prev?.n ?? 0) + 1));
    const up = h.make(g.capture);
    await up.noteTurnStart("ag1");
    await up.noteTurnStart("ag1", { cwd: "/work/task", task: "task-1" });
    await up.noteTurnStart("ag1", { cwd: "/work/task", task: "task-1" });
    await until(() => g.links.length >= 1);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    await drain(h, up, 1);
    expect(g.links).toHaveLength(1);
    expect(g.calls[0]!.prev!.link).toEqual({ at: 5, anchors: { ".": "b".repeat(40) } });
    // Another task starts another chain.
    await up.noteTurnStart("ag1", { cwd: "/work/task", task: "task-2" });
    await until(() => g.links.length === 2);
    expect(g.links[1]!.prev!.task).toBe("task-1");
  });

  it("a turn with no change has no git field; a pane with no task link and a native turn take no snapshot", async () => {
    const h = setup();
    const g = scripted(h);
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    h.exchange("ag2");
    await up.noteTurnEnd({ tool: "claude", session: "ag2", agent: "ag2", cwd: "/work/other", task: null });
    h.exchange("native");
    await up.noteTurnEnd({ tool: "claude", session: "native", cwd: "/work/native" });

    await drain(h, up, 3);
    expect(g.calls).toHaveLength(1);
    expect(h.core.marks).toHaveLength(3);
    for (const m of h.core.marks) expect(m).not.toHaveProperty("git");
  });

  it("HEAD is read at the turn end: a change after it and before the upload is not in the turn", async () => {
    const h = setup();
    const g = scripted(h);
    let head = "v1";
    g.plan(() => g.changed(1, head));
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    head = "v2";

    await drain(h, up, 1);
    expect(h.core.marks[0]!.git!.changes!.repos[0]!.diff).toBe("v1");
  });

  it("the mark waits for its snapshot; the agent's next turn is not held", async () => {
    const h = setup();
    const g = scripted(h);
    let release!: () => void;
    g.plan(() => new Promise((resolve) => (release = () => resolve(g.changed(1)))));
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    h.exchange("ag1");
    await up.noteTurnStart("ag1");
    await up.tick();
    expect(h.core.marks).toHaveLength(0);
    release();

    await drain(h, up, 1);
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.marks[0]!.git).toBeDefined();
  });

  it("snapshots of one pane run one after the other, in turn order", async () => {
    const h = setup();
    const g = scripted(h);
    const releases: (() => void)[] = [];
    g.plan((i) => new Promise((resolve) => releases.push(() => resolve(g.changed((i.prev?.n ?? 0) + 1)))));
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    await flush();
    expect(g.calls).toHaveLength(1);
    releases[0]!();
    await until(() => g.calls.length === 2);
    expect(g.calls).toHaveLength(2);
    expect(g.calls[1]!.prev!.n).toBe(1);
    releases[1]!();

    await drain(h, up, 2);
    expect(h.core.marks.map((m) => (m.git as GitMark).pane)).toEqual(["ag1", "ag1"]);
  });

  it("a failed snapshot is the turn's git error, the turn uploads, and the state is as it was", async () => {
    const h = setup();
    const g = scripted(h);
    let step = 0;
    g.plan((i) => {
      step += 1;
      if (step === 2) throw new Error("git diff failed: timeout");
      return g.changed(step === 1 ? 1 : (i.prev?.n ?? 0) + 1);
    });
    const up = h.make(g.capture);
    for (let i = 0; i < 3; i++) {
      h.exchange("ag1");
      await up.noteTurnEnd(linked);

    }
    await drain(h, up, 3);
    expect(h.core.marks.map((m) => m.git && ("error" in m.git ? m.git.error : "snapshot"))).toEqual(["snapshot", "git diff failed: timeout", "snapshot"]);
    expect(g.calls.map((c) => c.prev?.n)).toEqual([undefined, 1, 1]);
  });

  it("a restart before the snapshot reached the journal gives the turn 'lost at restart', and never a later HEAD", async () => {
    const h = setup();
    const g = scripted(h);
    g.plan(() => new Promise(() => {}));
    const first = h.make(g.capture);
    h.exchange("ag1");
    await first.noteTurnEnd(linked);
    const g2 = scripted(h);
    g2.plan(() => g2.changed(1, "later"));
    const second = h.make(g2.capture);
    await second.start();
    await second.tick();
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.marks[0]!.git).toEqual({ pane: "ag1", error: "lost at restart" });
    expect(g2.calls).toHaveLength(0);
  });

  it("a restart after the snapshot keeps it and the pane state", async () => {
    const h = setup({ settleMs: 60_000 });
    const g = scripted(h);
    g.plan(() => g.changed(1, "kept"));
    const first = h.make(g.capture);
    h.exchange("ag1");
    await first.noteTurnEnd(linked);
    await until(() => journalHas(h, "git_next"));
    const g2 = scripted(h);
    g2.plan((i) => g2.changed((i.prev?.n ?? 0) + 1));
    const second = h.make(g2.capture);
    await second.start();
    await second.tick();
    expect(h.core.marks[0]!.git!.changes!.repos[0]!.diff).toBe("kept");
    h.exchange("ag1");
    await second.noteTurnEnd(linked);
    expect(g2.calls[0]!.prev!.n).toBe(1);
  });

  it("values that are not inline go up as chunks Core names, once; a value Core holds needs none", async () => {
    const h = setup();
    const g = scripted(h);
    const bytes = randomBytes(150_000);
    let ref!: GitBlobRef;
    g.plan(async (i) => {
      ref = (await g.spool.put(stream(bytes), { left: 0 })) as GitBlobRef;
      return { git: { pane: "ag1", changes: { repos: [{ path: ".", diff: ref, untracked: [] }] }, tree_hash: HASH }, next: g.state((i.prev?.n ?? 0) + 1) };
    });
    const up = h.make(g.capture);
    for (let i = 0; i < 2; i++) {
      h.exchange("ag1");
      await up.noteTurnEnd(linked);

    }
    await drain(h, up, 2);
    const sha = ref.sha256;
    expect(h.core.marks).toHaveLength(2);
    expect(h.core.gitBlobs.get(sha)!.equals(bytes)).toBe(true);
    // Four chunks of at most 48 KiB, sent once for both turns.
    expect(h.core.partCalls.map((p) => p.index)).toEqual([0, 1, 2, 3]);
    expect(h.core.partCalls.every((p) => p.upload_id === sha && p.sha256 === sha && p.total === 4)).toBe(true);
    expect(h.core.wireSizes.every((s) => s <= 64 * 1024)).toBe(true);
    await until(() => readdirSync(g.spoolDir).length === 0);
    expect(readdirSync(g.spoolDir)).toEqual([]);
  });

  it("Core that drops the staged chunks and asks again gets every chunk again", async () => {
    const h = setup();
    const g = scripted(h);
    const bytes = randomBytes(100_000);
    let ref!: GitBlobRef;
    g.plan(async () => {
      ref = (await g.spool.put(stream(bytes), { left: 0 })) as GitBlobRef;
      return { git: { pane: "ag1", changes: { repos: [{ path: ".", diff: ref, untracked: [] }] }, tree_hash: HASH }, next: g.state(1) };
    });
    h.core.gitRestarts = 1;
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);

    await drain(h, up, 1);
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.partCalls).toHaveLength(6);
    expect(h.core.gitBlobs.get(ref.sha256)!.equals(bytes)).toBe(true);
  });

  it("an upload of chunks that the network cuts short is tried again and never costs the turn its git state", async () => {
    const h = setup();
    const g = scripted(h);
    const bytes = randomBytes(150_000);
    let ref!: GitBlobRef;
    g.plan(async () => {
      ref = (await g.spool.put(stream(bytes), { left: 0 })) as GitBlobRef;
      return { git: { pane: "ag1", changes: { repos: [{ path: ".", diff: ref, untracked: [] }] }, tree_hash: HASH }, next: g.state(1) };
    });
    let cut = 12;
    h.core.refusePart = () => (cut-- > 0 ? 502 : null);
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    for (let i = 0; i < 80 && h.core.marks.length < 1; i++) {
      await up.tick();
      h.clock.now += 120_000;
    }
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.marks[0]!.git).not.toHaveProperty("error");
    expect(h.core.gitBlobs.get(ref.sha256)!.equals(bytes)).toBe(true);
  });

  it("a spooled value that cannot be read any more is the turn's error; the stream goes on and the pane starts a new chain", async () => {
    const h = setup();
    const g = scripted(h);
    let ref!: GitBlobRef;
    let first = true;
    g.plan(async () => {
      if (!first) return g.changed(2);
      first = false;
      ref = (await g.spool.put(stream(randomBytes(100_000)), { left: 0 })) as GitBlobRef;
      return { git: { pane: "ag1", changes: { repos: [{ path: ".", diff: ref, untracked: [] }] }, tree_hash: HASH }, next: g.state(1) };
    });
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    await until(() => journalHas(h, "git_next"));
    rmSync(join(g.spoolDir, ref.sha256));
    await drain(h, up, 1);
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.marks[0]!.git).toMatchObject({ pane: "ag1", error: expect.stringContaining("spooled") });
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    expect(g.calls[1]!.prev).toBeUndefined();
  });

  it("a mark with a large git state goes alone and does not hold back the marks after it", async () => {
    const h = setup();
    const g = scripted(h);
    const many = Array.from({ length: 400 }, (_, i) => ({ path: `src/file-${i}.ts`, mode: 0o644, data: "AAAA" }));
    let n = 0;
    g.plan(() => (++n === 1 ? { git: { pane: "ag1", changes: { repos: [{ path: ".", diff: "", untracked: many }] }, tree_hash: HASH }, next: g.state(1) } : {}));
    const up = h.make(g.capture);
    for (let i = 0; i < 3; i++) {
      h.exchange("ag1");
      await up.noteTurnEnd(linked);

    }
    await drain(h, up, 3);
    expect(h.core.marks).toHaveLength(3);
    expect(JSON.stringify(h.core.marks[0]!.git).length).toBeGreaterThan(12 * 1024);
  });

  it("a git state that cannot fit one capture message is the turn's error, and the pane state does not move", async () => {
    const h = setup();
    const g = scripted(h);
    const many = Array.from({ length: 9000 }, () => ({ path: `src/${randomBytes(24).toString("hex")}.ts`, mode: 0o644, link: randomBytes(24).toString("hex") }));
    g.plan(() => ({ git: { pane: "ag1", changes: { repos: [{ path: ".", diff: "", untracked: many }] }, tree_hash: HASH }, next: g.state(1) }));
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);

    h.exchange("ag1");
    await up.noteTurnEnd(linked);

    await drain(h, up, 2);
    expect(h.core.marks[0]!.git).toMatchObject({ pane: "ag1", error: expect.stringContaining("does not fit") });
    expect(g.calls[1]!.prev).toBeUndefined();
  });

  it("the spool keeps only what a mark or a turn end names, also after a restart, and a wipe removes it with the pane states", async () => {
    const h = setup({ settleMs: 60_000 });
    const g = scripted(h);
    let kept!: GitBlobRef;
    g.plan(async () => {
      kept = (await g.spool.put(stream(randomBytes(5000)), { left: 0 })) as GitBlobRef;
      return { git: { pane: "ag1", changes: { repos: [{ path: ".", diff: kept, untracked: [] }] }, tree_hash: HASH }, next: g.state(1) };
    });
    const up = h.make(g.capture);
    h.exchange("ag1");
    await up.noteTurnEnd(linked);
    await until(() => journalHas(h, "git_next"));
    const stray = { sha256: "c".repeat(64) };
    writeFileSync(join(g.spoolDir, stray.sha256), "left behind");
    const second = h.make(g.capture);
    await second.start();
    await until(() => readdirSync(g.spoolDir).length === 1 && !existsSync(join(g.spoolDir, stray.sha256)));
    expect(readdirSync(g.spoolDir)).toEqual([kept.sha256]);
    expect(existsSync(join(g.spoolDir, stray.sha256))).toBe(false);
    writeFileSync(join(h.dir, "capture-git-panes.json"), "{}");
    await second.wipe();
    expect(g.stat.n).toBe(1);
    expect(existsSync(join(h.dir, "capture-git-panes.json"))).toBe(false);
    mkdirSync(g.spoolDir, { recursive: true });
  });
});
