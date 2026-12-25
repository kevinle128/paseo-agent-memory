import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHUNK_BYTES, GitSnapshotError, createGitCapture, createGitSpool, type GitBlob, type GitManifest, type GitMark, type PaneGit } from "../server/capture-git";

/** A git that depends on nothing of this machine: no user or system configuration, a fixed author, local transports allowed. */
const saved = { ...process.env };
let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cap-git-"));
  Object.assign(process.env, {
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "protocol.file.allow",
    GIT_CONFIG_VALUE_0: "always",
  });
});
afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
let counter = 0;
const fresh = (name: string) => join(root, `${name}-${++counter}`);

/** A bare origin with one commit on main, and a clone of it. */
function repoWithOrigin(files: Record<string, string> = { readme: "hello\n", ".gitignore": "node_modules/\n*.local\n" }) {
  const bare = fresh("origin");
  const seed = fresh("seed");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "clone", "-q", bare, seed);
  for (const [p, t] of Object.entries(files)) write(join(seed, p), t);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const ws = fresh("ws");
  git(root, "clone", "-q", "-b", "main", bare, ws);
  return { bare, ws };
}

function capture() {
  const dir = fresh("spool");
  let now = 1_000;
  const c = createGitCapture({ dir, now: () => ++now });
  return { c, dir };
}

/** A turn mark with its manifest read back from the spool, as a replay reads it from Core. */
type Seen = GitMark & GitManifest;

async function resolved(c: Parameters<typeof bytesOf>[0], git: GitMark): Promise<Seen> {
  return { ...git, ...(git.manifest ? (JSON.parse((await bytesOf(c, git.manifest)).toString("utf8")) as GitManifest) : {}) };
}

/** A pane that takes a snapshot at each turn, as the uploader does: the state moves only when a snapshot was made. */
function pane(cwd: string, task = "task-1") {
  const { c, dir } = capture();
  let prev: PaneGit | undefined;
  const marks: Seen[] = [];
  return {
    c,
    dir,
    marks,
    async turn(): Promise<Seen | undefined> {
      const out = await c.take({ cwd, task, pane: "pane-1", prev });
      if (out.next) prev = out.next;
      if (!out.git) return undefined;
      const seen = await resolved(c, out.git);
      marks.push(seen);
      return seen;
    },
  };
}

async function bytesOf(c: { chunk(ref: { sha256: string; size: number; total: number }, i: number): Promise<string> }, blob: GitBlob | undefined): Promise<Buffer> {
  if (blob === undefined) return Buffer.alloc(0);
  if (typeof blob === "string") return Buffer.from(blob, "base64");
  const parts: Buffer[] = [];
  for (let i = 0; i < blob.total; i++) parts.push(Buffer.from(await c.chunk(blob, i), "base64"));
  const all = Buffer.concat(parts);
  expect(all.length).toBe(blob.size);
  expect(createHash("sha256").update(all).digest("hex")).toBe(blob.sha256);
  return all;
}

const apply = (dir: string, patch: Buffer) => {
  if (patch.length === 0) return;
  // From a file: on macOS `execFileSync` with `input` sometimes never closes the pipe, and git waits for ever.
  const file = fresh("patch");
  writeFileSync(file, patch);
  execFileSync("git", ["-C", dir, "apply", "--binary", file], { stdio: "pipe" });
};

/**
 * Rebuilds the workspace of the pane at its newest mark from the remote alone: the anchor, every patch after it, then the changes
 * of that mark's turn. Its hash, taken the way the plugin takes it, must be the hash the mark carries.
 */
async function replayHash(c: ReturnType<typeof capture>["c"], bare: string, marks: Seen[]): Promise<string> {
  const dest = fresh("replay");
  git(root, "clone", "-q", bare, dest);
  const checkpoints = marks.filter((m) => m.checkpoint);
  git(dest, "checkout", "-q", checkpoints[0]!.checkpoint!.repos[0]!.anchor!);
  for (const m of checkpoints) apply(dest, await bytesOf(c, m.checkpoint!.repos[0]!.patch));
  const changes = [...marks].reverse().find((m) => m.changes)!.changes!;
  for (const r of changes.repos) {
    apply(dest, await bytesOf(c, r.diff));
    for (const u of r.untracked) {
      const full = join(dest, u.path);
      mkdirSync(dirname(full), { recursive: true });
      if (u.link !== undefined) symlinkSync(u.link, full);
      else {
        writeFileSync(full, await bytesOf(c, u.data));
        chmodSync(full, u.mode);
      }
    }
  }
  const probe = capture().c;
  return (await probe.take({ cwd: dest, task: "replay", pane: "replay", prev: undefined })).git!.tree_hash!;
}

/**
 * Rebuilds the workspace of a pane at its newest mark from the remotes alone: every tracked repo from its own remote (the parent may
 * point to a commit that a squash removed), at its anchor with every patch after it; the other submodules at the pinned commits;
 * then the changes of every repo. Gives the workspace hash, taken the way the plugin takes it.
 */
async function replayChain(c: ReturnType<typeof capture>["c"], marks: Seen[], bares: Record<string, string>): Promise<string> {
  const dest = fresh("replay");
  const checkpoints = marks.filter((m) => m.checkpoint);
  const last = checkpoints.at(-1)!.checkpoint!;
  const part = (m: Seen, path: string) => m.checkpoint!.repos.find((r) => r.path === path);
  const dirOf = (path: string) => (path === "." ? dest : join(dest, path));
  for (const { path } of last.repos) {
    git(root, "clone", "-q", bares[path]!, dirOf(path));
    git(dirOf(path), "checkout", "-q", checkpoints.map((m) => part(m, path)).find((r) => r?.anchor)!.anchor!);
    for (const m of checkpoints) apply(dirOf(path), await bytesOf(c, part(m, path)?.patch));
  }
  const tracked = last.repos.map((r) => r.path);
  for (const path of tracked) {
    const parent = tracked.filter((q) => q !== path && (q === "." || path.startsWith(`${q}/`))).sort((a, b) => b.length - a.length)[0];
    if (parent) git(dirOf(parent), "submodule", "-q", "init", "--", parent === "." ? path : path.slice(parent.length + 1));
  }
  for (const path of Object.keys(last.submodules).sort((a, b) => a.split("/").length - b.split("/").length)) {
    if (tracked.includes(path)) continue;
    git(dest, "submodule", "-q", "update", "--init", "--", path);
    git(dirOf(path), "checkout", "-q", last.submodules[path]!);
  }
  for (const r of [...marks].reverse().find((m) => m.changes)!.changes!.repos) {
    apply(dirOf(r.path), await bytesOf(c, r.diff));
    for (const u of r.untracked) {
      const full = join(dirOf(r.path), u.path);
      mkdirSync(dirname(full), { recursive: true });
      if (u.link !== undefined) symlinkSync(u.link, full);
      else {
        writeFileSync(full, await bytesOf(c, u.data));
        chmodSync(full, u.mode);
      }
    }
  }
  return (await capture().c.take({ cwd: dest, task: "replay", pane: "replay", prev: undefined })).git!.tree_hash!;
}

describe("git snapshot of a pane", () => {
  it("every kind of change in a repo replays to the workspace hash recorded at that turn", async () => {
    const { bare, ws } = repoWithOrigin();
    const p = pane(ws);
    const turns: { label: string; mark: Seen | undefined; marks: number }[] = [];
    const turn = async (label: string) => void turns.push({ label, mark: await p.turn(), marks: p.marks.length });

    await turn("start");
    write(join(ws, "readme"), "edited\n");
    write(join(ws, "node_modules/a.js"), "ignored");
    write(join(ws, "k.local"), "ignored too");
    await turn("tracked edit and ignored files");
    write(join(ws, "dir with space/tên file ü.txt"), "unicode\n");
    write(join(ws, "big.bin"), randomBytes(300_000));
    write(join(ws, "empty.txt"), "");
    await turn("unicode name, binary file, empty file");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "c1");
    git(ws, "push", "-q", "origin", "HEAD:main");
    await turn("commit and push");
    await turn("nothing changed");
    git(ws, "mv", "readme", "README.md");
    rmSync(join(ws, "big.bin"));
    await turn("rename and delete");
    write(join(ws, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(ws, "run.sh"), 0o755);
    symlinkSync("README.md", join(ws, "link-to-readme"));
    await turn("executable file and symlink");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "c2");
    await turn("commit, not pushed");
    chmodSync(join(ws, "run.sh"), 0o644);
    await turn("mode change only");
    git(ws, "stash", "-q");
    await turn("stash");
    git(ws, "stash", "pop", "-q");
    git(ws, "commit", "-qam", "c3");
    await turn("stash pop and commit");
    git(ws, "checkout", "-q", "-b", "side", "HEAD~2");
    write(join(ws, "side.txt"), "side\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "s1");
    await turn("another branch with a commit");
    git(ws, "checkout", "-q", "main");
    git(ws, "merge", "-q", "--no-edit", "side");
    await turn("merge");
    git(ws, "reset", "-q", "--soft", "origin/main");
    git(ws, "commit", "-qm", "squash all");
    git(ws, "push", "-q", "-f", "origin", "HEAD:main");
    git(bare, "gc", "-q", "--prune=now");
    await turn("squash and force-push");

    // The turn with no change stores nothing; the turns with a commit store a checkpoint; the others only changes.
    expect(turns.find((t) => t.label === "nothing changed")!.mark).toBeUndefined();
    const withCheckpoint = turns.filter((t) => t.mark?.checkpoint).map((t) => t.label);
    expect(withCheckpoint).toEqual(["start", "commit and push", "commit, not pushed", "stash pop and commit", "another branch with a commit", "merge", "squash and force-push"]);
    expect(turns.filter((t) => t.mark?.checkpoint && t.mark.checkpoint.repos[0]!.anchor !== undefined).map((t) => t.label)).toEqual(["start"]);
    // Ignored files are never read; the unicode name and the empty file are kept exactly.
    const second = turns[2]!.mark!.changes!.repos[0]!;
    expect(second.untracked.map((u) => u.path).sort()).toEqual(["big.bin", "dir with space/tên file ü.txt", "empty.txt"]);
    expect(second.untracked.find((u) => u.path === "empty.txt")!.data).toBe("");
    expect(turns[1]!.mark!.changes!.repos[0]!.untracked).toEqual([]);
    expect(turns.at(-1)!.mark!.tree_hash).toMatch(/^[0-9a-f]{64}$/);

    // Replay of every turn that stored something: from the anchor, the patches up to it, and its changes.
    for (let i = 0; i < turns.length; i++) {
      const upto = p.marks.slice(0, turns[i]!.marks);
      if (!turns[i]!.mark) continue;
      expect(await replayHash(p.c, bare, upto), turns[i]!.label).toBe(turns[i]!.mark!.tree_hash);
    }
  }, 120_000);

  it("a turn with no change gives nothing, and a changed file gives only changes", async () => {
    const { ws } = repoWithOrigin();
    const p = pane(ws);
    const first = await p.turn();
    expect(first!.checkpoint!.repos).toHaveLength(1);
    expect(first!.checkpoint!.repos[0]).toMatchObject({ path: ".", head: git(ws, "rev-parse", "HEAD"), anchor: git(ws, "rev-parse", "HEAD"), patch: "" });
    expect(first!.changes).toEqual({ tree_hash_version: 2, repos: [{ path: ".", diff: "", untracked: [] }] });
    expect(await p.turn()).toBeUndefined();
    write(join(ws, "readme"), "changed\n");
    const second = await p.turn();
    expect(second!.checkpoint).toBeUndefined();
    expect(second!.changes!.repos[0]!.diff).not.toBe("");
    expect(await p.turn()).toBeUndefined();
  });

  it("the remote of the top repo is sent without user info; many files give the same changes digest on a quiet turn", async () => {
    const { ws } = repoWithOrigin();
    git(ws, "remote", "set-url", "origin", "https://user:secret@example.com/team/repo.git");
    // 70 files of 3 KiB are all inline (the manifest has no size limit); one file above 4 KiB is a spooled value.
    for (let i = 0; i < 70; i++) write(join(ws, `notes/n-${i}.md`), randomBytes(3000));
    write(join(ws, "notes/large.bin"), randomBytes(5000));
    const p = pane(ws);
    const first = (await p.turn())!;
    expect(first.checkpoint!.top_remote).toBe("https://example.com/team/repo.git");
    const untracked = first.changes!.repos[0]!.untracked;
    expect(untracked).toHaveLength(71);
    expect(untracked.filter((u) => typeof u.data === "string")).toHaveLength(70);
    expect(untracked.filter((u) => typeof u.data === "object")).toHaveLength(1);
    expect(await p.turn()).toBeUndefined();
  });

  it("an ssh remote keeps its user and never a password; the user info of other URLs is removed", async () => {
    const { ws } = repoWithOrigin();
    for (const [url, sent] of [
      ["git@example.com:team/repo.git", "git@example.com:team/repo.git"],
      ["ssh://git@example.com/team/repo.git", "ssh://git@example.com/team/repo.git"],
      ["ssh://git@example.com:2222/team/repo.git", "ssh://git@example.com:2222/team/repo.git"],
      ["ssh://git:secret@example.com/team/repo.git", "ssh://git@example.com/team/repo.git"],
      ["ssh://example.com/team/repo.git", "ssh://example.com/team/repo.git"],
      ["https://user:secret@example.com/team/repo.git", "https://example.com/team/repo.git"],
      ["https://token@example.com/team/repo.git", "https://example.com/team/repo.git"],
      ["http://user:secret@example.com/team/repo.git", "http://example.com/team/repo.git"],
      ["https://example.com/team/repo.git", "https://example.com/team/repo.git"],
    ] as const) {
      git(ws, "remote", "set-url", "origin", url);
      expect((await pane(ws).turn())!.checkpoint!.top_remote).toBe(sent);
    }
  });

  it("the chain starts when the task is linked: a commit and a push before the first turn end do not move the anchor", async () => {
    const { bare, ws } = repoWithOrigin();
    const { c } = capture();
    const linkedState = await c.link({ cwd: ws, task: "t", prev: undefined });
    const base = git(ws, "rev-parse", "HEAD");
    write(join(ws, "work.txt"), "work\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "work");
    git(ws, "push", "-q", "origin", "HEAD:main");
    const out = await c.take({ cwd: ws, task: "t", pane: "p", prev: linkedState });
    const repo = (await resolved(c, out.git!)).checkpoint!.repos[0]!;
    // The remote's default branch holds the new commit by now, so a merge base taken at the turn end would be HEAD itself.
    expect(repo).toMatchObject({ anchor: base, head: git(ws, "rev-parse", "HEAD") });
    expect((await resolved(c, out.git!)).checkpoint!.taken_at).toBe(linkedState.link!.at);
    expect(out.next!.link).toBeUndefined();
    const dest = fresh("anchor-replay");
    git(root, "clone", "-q", bare, dest);
    git(dest, "checkout", "-q", base);
    apply(dest, await bytesOf(c, repo.patch));
    expect(readFileSync(join(dest, "work.txt"), "utf8")).toBe("work\n");
    // The same task linked again does not move the chain; a state with a link and no checkpoint is not a chain yet.
    expect((await resolved(c, (await c.take({ cwd: ws, task: "other", pane: "p", prev: linkedState })).git!)).checkpoint!.repos[0]!.anchor).toBe(git(ws, "rev-parse", "HEAD"));
  });

  it("a master repo with a task submodule replays to the recorded workspace hash at each turn", async () => {
    const task = repoWithOrigin({ readme: "task\n" });
    const other = repoWithOrigin({ readme: "other\n" });
    const master = repoWithOrigin({ readme: "master\n", ".gitignore": "build/\n" });
    git(master.ws, "submodule", "-q", "add", "-b", "main", task.bare, "task");
    git(master.ws, "submodule", "-q", "add", "-b", "main", other.bare, "libs/other");
    git(master.ws, "commit", "-qm", "subs");
    git(master.ws, "push", "-q", "origin", "HEAD:main");
    mkdirSync(join(master.ws, "task/src"), { recursive: true });
    const p = pane(join(master.ws, "task/src"));
    const t = join(master.ws, "task");
    const upto: number[] = [];
    const turn = async () => void ((await p.turn()) && upto.push(p.marks.length));
    await turn();
    write(join(master.ws, "plans/p.md"), "plan\n");
    write(join(master.ws, "build/out.o"), "ignored");
    write(join(t, "src/a.ts"), "x\n");
    await turn();
    git(t, "add", "-A");
    git(t, "commit", "-qm", "t1");
    git(t, "push", "-q", "origin", "HEAD:main");
    await turn();
    git(master.ws, "add", "task", "plans");
    git(master.ws, "commit", "-qm", "bump");
    git(master.ws, "push", "-q", "origin", "HEAD:main");
    await turn();
    // Uncommitted files of a submodule that is not the task's are part of the workspace: they must be captured too.
    write(join(master.ws, "libs/other/readme"), "dirty\n");
    write(join(master.ws, "libs/other/new.txt"), "n\n");
    await turn();
    expect(p.marks.at(-1)!.changes!.repos.map((r) => r.path)).toEqual([".", "task", "libs/other"]);
    git(t, "reset", "-q", "--soft", "HEAD~1");
    git(t, "commit", "-qm", "t1 again");
    git(t, "push", "-q", "-f", "origin", "HEAD:main");
    git(task.bare, "gc", "-q", "--prune=now");
    await turn();

    for (const count of upto) {
      const marks = p.marks.slice(0, count);
      expect(await replayChain(p.c, marks, { ".": master.bare, task: task.bare }), `after ${count} marks`).toBe(marks.at(-1)!.tree_hash);
    }
  }, 120_000);

  it("a task repo two submodules deep (top, mid, task) replays at each turn", async () => {
    const leaf = repoWithOrigin({ readme: "leaf\n" });
    const mid = repoWithOrigin({ readme: "mid\n" });
    const top = repoWithOrigin({ readme: "top\n" });
    git(mid.ws, "submodule", "-q", "add", "-b", "main", leaf.bare, "task");
    git(mid.ws, "commit", "-qm", "add task");
    git(mid.ws, "push", "-q", "origin", "HEAD:main");
    git(top.ws, "submodule", "-q", "add", "-b", "main", mid.bare, "mid");
    git(top.ws, "submodule", "-q", "update", "--init", "--recursive");
    git(top.ws, "commit", "-qm", "add mid");
    git(top.ws, "push", "-q", "origin", "HEAD:main");
    const t = join(top.ws, "mid/task");
    git(t, "checkout", "-q", "main");
    git(join(top.ws, "mid"), "checkout", "-q", "main");
    const p = pane(t);
    const upto: number[] = [];
    const turn = async () => void ((await p.turn()) && upto.push(p.marks.length));
    await turn();
    write(join(t, "readme"), "deep edit\n");
    write(join(top.ws, "mid/notes.md"), "mid uncommitted\n");
    write(join(top.ws, "top-notes.md"), "top uncommitted\n");
    await turn();
    git(t, "commit", "-qam", "d1");
    git(t, "push", "-q", "origin", "HEAD:main");
    await turn();
    git(join(top.ws, "mid"), "add", "-A");
    git(join(top.ws, "mid"), "commit", "-qm", "mid bump");
    git(join(top.ws, "mid"), "push", "-q", "origin", "HEAD:main");
    await turn();
    git(top.ws, "add", "-A");
    git(top.ws, "commit", "-qm", "top bump");
    git(top.ws, "push", "-q", "origin", "HEAD:main");
    await turn();
    git(t, "reset", "-q", "--soft", "HEAD~1");
    git(t, "commit", "-qm", "d1 squashed");
    git(t, "push", "-q", "-f", "origin", "HEAD:main");
    git(leaf.bare, "gc", "-q", "--prune=now");
    await turn();
    for (const count of upto) {
      const marks = p.marks.slice(0, count);
      expect(await replayChain(p.c, marks, { ".": top.bare, mid: mid.bare, "mid/task": leaf.bare }), `after ${count} marks`).toBe(marks.at(-1)!.tree_hash);
    }
  }, 120_000);

  it("a linked worktree outside any master, with the pane in a subfolder, replays at each turn through a squash and a force-push", async () => {
    const { bare, ws: main } = repoWithOrigin();
    const wt = fresh("worktree");
    git(main, "worktree", "add", "-q", "-b", "feat/NT-1", wt, "main");
    mkdirSync(join(wt, "src"), { recursive: true });
    const p = pane(join(wt, "src"));
    const upto: number[] = [];
    const turn = async () => void ((await p.turn()) && upto.push(p.marks.length));
    await turn();
    write(join(wt, "readme"), "wt edit\n");
    write(join(wt, "new.txt"), "n\n");
    await turn();
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "w1");
    git(wt, "push", "-q", "origin", "feat/NT-1");
    await turn();
    write(join(wt, "readme"), "more\n");
    git(wt, "commit", "-qam", "w2");
    await turn();
    git(wt, "reset", "-q", "--soft", "main");
    git(wt, "commit", "-qm", "squash");
    git(wt, "push", "-q", "-f", "origin", "feat/NT-1");
    git(bare, "gc", "-q", "--prune=now");
    await turn();
    for (const count of upto) {
      const marks = p.marks.slice(0, count);
      expect(await replayHash(p.c, bare, marks), `after ${count} marks`).toBe(marks.at(-1)!.tree_hash);
    }
  }, 120_000);

  it("two panes on two clones of one branch replay on their own after one of them squashes and force-pushes", async () => {
    const { bare, ws: a } = repoWithOrigin();
    const b = fresh("clone-b");
    git(root, "clone", "-q", "-b", "main", bare, b);
    git(a, "checkout", "-q", "-b", "feat/NT-2");
    const pa = pane(a);
    const pb = pane(b);
    const upto = { a: [] as number[], b: [] as number[] };
    const turn = async (p: ReturnType<typeof pane>, list: number[]) => void ((await p.turn()) && list.push(p.marks.length));
    await turn(pa, upto.a);
    write(join(a, "f.txt"), "a1\n");
    git(a, "add", "-A");
    git(a, "commit", "-qm", "a1");
    git(a, "push", "-q", "origin", "feat/NT-2");
    await turn(pa, upto.a);
    write(join(a, "f.txt"), "a2\n");
    await turn(pa, upto.a);
    git(b, "fetch", "-q");
    git(b, "checkout", "-q", "-b", "feat/NT-2", "origin/feat/NT-2");
    await turn(pb, upto.b);
    write(join(b, "g.txt"), "b1\n");
    git(b, "add", "-A");
    git(b, "commit", "-qm", "b1");
    await turn(pb, upto.b);
    git(b, "reset", "-q", "--soft", "main");
    git(b, "commit", "-qm", "squash a1 and b1");
    git(b, "push", "-q", "-f", "origin", "feat/NT-2");
    git(bare, "gc", "-q", "--prune=now");
    await turn(pb, upto.b);
    for (const [p, list] of [[pa, upto.a], [pb, upto.b]] as const)
      for (const count of list) {
        const marks = p.marks.slice(0, count);
        expect(await replayHash(p.c, bare, marks), `after ${count} marks`).toBe(marks.at(-1)!.tree_hash);
      }
  }, 120_000);

  it("a new task starts a new chain with an anchor, and a failed snapshot leaves the state to be tried again", async () => {
    const { ws } = repoWithOrigin();
    const { c } = capture();
    const one = await c.take({ cwd: ws, task: "a", pane: "p", prev: undefined });
    const same = await c.take({ cwd: ws, task: "a", pane: "p", prev: one.next });
    const other = await c.take({ cwd: ws, task: "b", pane: "p", prev: one.next });
    expect(same).toEqual({});
    expect((await resolved(c, other.git!)).checkpoint!.repos[0]!.anchor).toBeDefined();
    expect(other.next!.n).toBe(2);
    await expect(c.take({ cwd: join(root, "not-a-repo"), task: "a", pane: "p", prev: undefined })).rejects.toBeInstanceOf(GitSnapshotError);
    const empty = fresh("unborn");
    git(root, "init", "-q", "-b", "main", empty);
    await expect(c.take({ cwd: empty, task: "a", pane: "p", prev: undefined })).rejects.toThrow(/git/);
  });

  it("a repo with no origin gets the empty tree as anchor, and its first patch holds every tracked file", async () => {
    const ws = fresh("local-only");
    git(root, "init", "-q", "-b", "main", ws);
    write(join(ws, "a.txt"), "a\n");
    write(join(ws, "b/c.txt"), "c\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "one");
    const p = pane(ws);
    const mark = (await p.turn())!;
    const repo = mark.checkpoint!.repos[0]!;
    expect(repo.anchor).toBe(execFileSync("git", ["-C", ws, "hash-object", "-t", "tree", "--stdin"], { input: "", encoding: "utf8" }).trim());
    expect(mark.checkpoint!.top_remote).toBe("");
    const empty = fresh("empty");
    git(root, "init", "-q", "-b", "main", empty);
    apply(empty, await bytesOf(p.c, repo.patch));
    expect(readFileSync(join(empty, "a.txt"), "utf8")).toBe("a\n");
    expect(readFileSync(join(empty, "b/c.txt"), "utf8")).toBe("c\n");
  });

  it("a master repo with a task submodule: both are tracked and the other submodules are pinned by commit", async () => {
    const task = repoWithOrigin({ readme: "task\n" });
    const other = repoWithOrigin({ readme: "other\n" });
    const master = repoWithOrigin({ readme: "master\n" });
    git(master.ws, "submodule", "-q", "add", "-b", "main", task.bare, "task");
    git(master.ws, "submodule", "-q", "add", "-b", "main", other.bare, "libs/other");
    git(master.ws, "commit", "-qm", "subs");
    git(master.ws, "push", "-q", "origin", "HEAD:main");
    mkdirSync(join(master.ws, "task/src"), { recursive: true });
    const p = pane(join(master.ws, "task/src"));
    const first = (await p.turn())!;
    expect(first.checkpoint!.repos.map((r) => r.path)).toEqual([".", "task"]);
    expect(Object.keys(first.checkpoint!.submodules).sort()).toEqual(["libs/other", "task"]);
    expect(first.checkpoint!.submodules.task).toBe(git(join(master.ws, "task"), "rev-parse", "HEAD"));
    write(join(master.ws, "plans/p.md"), "plan\n");
    write(join(master.ws, "task/src/a.ts"), "x\n");
    const second = (await p.turn())!;
    expect(second.checkpoint).toBeUndefined();
    expect(second.changes!.repos.map((r) => [r.path, r.untracked.map((u) => u.path)])).toEqual([[".", ["plans/p.md"]], ["task", ["src/a.ts"]]]);
    // A file that appears inside another submodule is part of the changes, and its commit is pinned.
    write(join(master.ws, "libs/other/new.txt"), "n\n");
    const third = (await p.turn())!;
    expect(third.checkpoint).toBeUndefined();
    expect(third.changes!.repos.map((r) => [r.path, r.untracked.map((u) => u.path)])).toEqual([[".", ["plans/p.md"]], ["task", ["src/a.ts"]], ["libs/other", ["new.txt"]]]);
    git(join(master.ws, "task"), "add", "-A");
    git(join(master.ws, "task"), "commit", "-qm", "t1");
    const fourth = (await p.turn())!;
    expect(fourth.checkpoint!.repos.map((r) => [r.path, r.anchor === undefined])).toEqual([[".", true], ["task", true]]);
    expect(fourth.checkpoint!.repos[0]!.patch).toBe("");
    expect(await bytesOf(p.c, fourth.checkpoint!.repos[1]!.patch)).toSatisfy((b: Buffer) => b.toString().includes("src/a.ts"));
  });

  it("every checkpoint lists the initialised submodules, an empty list included, and a submodule that is initialised or removed makes a new checkpoint", async () => {
    const plain = repoWithOrigin();
    const first = (await pane(plain.ws).turn())!;
    expect(first.checkpoint!.initialized).toEqual([]);

    const task = repoWithOrigin({ readme: "task\n" });
    const other = repoWithOrigin({ readme: "other\n" });
    const master = repoWithOrigin({ readme: "master\n" });
    git(master.ws, "submodule", "-q", "add", "-b", "main", task.bare, "task");
    git(master.ws, "submodule", "-q", "add", "-b", "main", other.bare, "libs/other");
    git(master.ws, "commit", "-qm", "subs");
    git(master.ws, "push", "-q", "origin", "HEAD:main");
    const p = pane(join(master.ws, "task"));
    const one = (await p.turn())!;
    expect(one.checkpoint!.initialized).toEqual(["libs/other", "task"]);
    expect(Object.keys(one.checkpoint!.submodules).sort()).toEqual(one.checkpoint!.initialized);

    // Removing an initialised submodule moves no commit, and the set differs: a new checkpoint.
    git(master.ws, "submodule", "-q", "deinit", "-f", "--", "libs/other");
    const two = (await p.turn())!;
    expect(two.checkpoint!.initialized).toEqual(["task"]);
    expect(two.checkpoint!.repos.map((r) => r.patch)).toEqual(["", ""]);
    expect(await p.turn()).toBeUndefined();

    git(master.ws, "submodule", "-q", "update", "--init", "--", "libs/other");
    const three = (await p.turn())!;
    expect(three.checkpoint!.initialized).toEqual(["libs/other", "task"]);
    expect(await p.turn()).toBeUndefined();
  });

  it("a task repo two submodules deep is tracked down from the top repo", async () => {
    const leaf = repoWithOrigin({ readme: "leaf\n" });
    const mid = repoWithOrigin({ readme: "mid\n" });
    const top = repoWithOrigin({ readme: "top\n" });
    git(mid.ws, "submodule", "-q", "add", "-b", "main", leaf.bare, "task");
    git(mid.ws, "commit", "-qm", "add task");
    git(mid.ws, "push", "-q", "origin", "HEAD:main");
    git(top.ws, "submodule", "-q", "add", "-b", "main", mid.bare, "mid");
    git(top.ws, "submodule", "-q", "update", "--init", "--recursive");
    git(top.ws, "commit", "-qm", "add mid");
    const p = pane(join(top.ws, "mid/task"));
    const mark = (await p.turn())!;
    expect(mark.checkpoint!.repos.map((r) => r.path)).toEqual([".", "mid", "mid/task"]);
    expect(Object.keys(mark.checkpoint!.submodules).sort()).toEqual(["mid", "mid/task"]);
    write(join(top.ws, "mid/task/deep.txt"), "deep\n");
    write(join(top.ws, "top-notes.md"), "top\n");
    const next = (await p.turn())!;
    expect(next.changes!.repos.map((r) => r.path)).toEqual([".", "mid", "mid/task"]);
  });

  it("a nested repo that is not a submodule is no file, and a symlink to a folder is a link", async () => {
    const { ws } = repoWithOrigin();
    git(root, "init", "-q", "-b", "main", join(ws, "vendor-clone"));
    write(join(ws, "vendor-clone/f"), "inside\n");
    mkdirSync(join(ws, "real"));
    symlinkSync("real", join(ws, "to-real"));
    const mark = (await pane(ws).turn())!;
    expect(mark.changes!.repos[0]!.untracked.map((u) => [u.path, u.link])).toEqual([["to-real", "real"]]);
  });
});

describe("git spool", () => {
  it("the workspace hash is the listing of the index that `git add -A` would make, whatever the state of the files", async () => {
    const { ws } = repoWithOrigin({ "a.txt": "a\n", "b/c.txt": "c\n", "b.txt": "b\n", "gone.txt": "g\n", "tool.sh": "#!/bin/sh\n", "to-link": "x\n", "crlf.txt": "one\n", ".gitattributes": "crlf.txt text eol=crlf\n", ".gitignore": "*.local\n" });
    const treeHashNow = async () => (await capture().c.take({ cwd: ws, task: "t", pane: "p", prev: undefined })).git!.tree_hash!;
    /** The same definition the slow way: every file staged in an index of its own. */
    const reference = () => {
      const index = fresh("index");
      const run = (...args: string[]) => execFileSync("git", ["-C", ws, ...args], { env: { ...process.env, GIT_INDEX_FILE: index } });
      run("read-tree", "HEAD");
      run("add", "-A");
      const lines = run("ls-files", "-s", "-z").toString("latin1").split("\0").filter(Boolean);
      const listing = createHash("sha256");
      for (const line of lines) {
        const [meta, path] = [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)];
        const [mode, oid] = meta.split(" ");
        listing.update(Buffer.from(`${path}\0${mode === "120000" ? "l" : mode === "100755" ? "x" : "f"}:${oid}\n`, "latin1"));
      }
      return createHash("sha256").update(`.\0${listing.digest("hex")}\n`).digest("hex");
    };
    expect(await treeHashNow()).toBe(reference());
    write(join(ws, "a.txt"), "edited\n");
    write(join(ws, "crlf.txt"), "one\r\ntwo\r\n");
    rmSync(join(ws, "gone.txt"));
    chmodSync(join(ws, "tool.sh"), 0o755);
    rmSync(join(ws, "to-link"));
    symlinkSync("a.txt", join(ws, "to-link"));
    // A file replaced by a folder, names that sort around the tracked ones, and names git has to quote.
    rmSync(join(ws, "b.txt"));
    write(join(ws, "b.txt/inner"), "i\n");
    for (const name of ["0-first", "zz-last", "b-", "b0", "né ü.txt", 'quo"te', "back\\slash", "line\nbreak", " lead", '"quoted"']) write(join(ws, name), `${name}\n`);
    write(join(ws, "skip.local"), "ignored\n");
    expect(await treeHashNow()).toBe(reference());
    git(ws, "add", "a.txt", "0-first");
    git(ws, "add", "-N", "zz-last");
    write(join(ws, "a.txt"), "edited again\n");
    expect(await treeHashNow()).toBe(reference());
  });

  it("the workspace hash of a fixed workspace is the one the replay tool of Agent-Memory computes", async () => {
    const ws = fresh("golden");
    git(root, "init", "-q", ws);
    write(join(ws, "a.txt"), "hello\n");
    write(join(ws, ".gitignore"), "ignored/\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "i");
    write(join(ws, "bin/run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(ws, "bin/run.sh"), 0o755);
    symlinkSync("a.txt", join(ws, "link"));
    write(join(ws, "dir with space/é.txt"), "x");
    write(join(ws, "empty"), "");
    write(join(ws, "ignored/z"), "z");
    write(join(ws, "a.txt"), "edited\n");
    expect((await capture().c.take({ cwd: ws, task: "t", pane: "p", prev: undefined })).git!.tree_hash).toBe("f6d1ab86030b4f6d5080db8869eba25b0cdaf56a7dfba5a6feab147f8d47761b");
  });

  it("each repo is scanned once, and an untracked file is hashed again only after it changed", async () => {
    const { ws } = repoWithOrigin();
    write(join(ws, "note.txt"), "note\n");
    const { c } = capture();
    const trace = fresh("trace");
    const traced = async (prev?: PaneGit) => {
      rmSync(trace, { force: true });
      process.env.GIT_TRACE = trace;
      try {
        const out = await c.take({ cwd: ws, task: "t", pane: "p", prev });
        return { out, log: readFileSync(trace, "utf8") };
      } finally {
        delete process.env.GIT_TRACE;
      }
    };
    const count = (log: string, command: string) => log.split("\n").filter((l) => l.includes(`built-in: git ${command}`)).length;
    const first = await traced();
    expect([count(first.log, "status"), count(first.log, "hash-object")]).toEqual([1, 1]);
    write(join(ws, "readme"), "edited\n");
    git(ws, "add", "readme");
    const second = await traced(first.out.next);
    expect([count(second.log, "status"), count(second.log, "hash-object")]).toEqual([1, 0]);
    expect(second.out.git!.tree_hash).not.toBe(first.out.git!.tree_hash);
    write(join(ws, "note.txt"), "a longer note\n");
    expect(count((await traced(second.out.next)).log, "hash-object")).toBe(1);
  });

  it("an unchanged tracked file is not read for the workspace hash", async () => {
    const { ws } = repoWithOrigin({ "a.txt": "a\n", "sealed.bin": "sealed\n" });
    // Git reads a file again when it is as new as the index, so this one is made older; a mode change moves only its ctime.
    git(ws, "config", "core.trustctime", "false");
    utimesSync(join(ws, "sealed.bin"), 1_700_000_000, 1_700_000_000);
    git(ws, "status");
    chmodSync(join(ws, "sealed.bin"), 0o200);
    write(join(ws, "a.txt"), "edited\n");
    expect((await capture().c.take({ cwd: ws, task: "t", pane: "p", prev: undefined })).git!.tree_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a value is cut into chunks that rebuild it, each chunk fits one capture message, and a small value goes inline", async () => {
    const spool = createGitSpool(fresh("spool"));
    const bytes = randomBytes(CHUNK_BYTES * 3 + 123);
    const blob = (await spool.put(
      (async function* () {
        yield bytes.subarray(0, 100_000);
        yield bytes.subarray(100_000);
      })(),
      { left: 0 },
    )) as { sha256: string; size: number; total: number };
    expect(blob).toEqual({ sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, total: 4 });
    const parts: Buffer[] = [];
    for (let i = 0; i < blob.total; i++) {
      const data = await spool.chunk(blob, i);
      // 64 KiB is the most one capture message holds, header and gzip included.
      expect(34 + gzipSync(JSON.stringify({ stream_id: "s".repeat(36), seq: 1, upload_id: blob.sha256, sha256: blob.sha256, total: 4, index: i, data })).length).toBeLessThanOrEqual(64 * 1024);
      parts.push(Buffer.from(data, "base64"));
    }
    expect(Buffer.concat(parts).equals(bytes)).toBe(true);
    const budget = { left: 100 };
    expect(await spool.put((async function* () { yield Buffer.from("tiny"); })(), budget)).toBe(Buffer.from("tiny").toString("base64"));
    expect(await spool.put((async function* () {})(), budget)).toBe("");
    // The budget of inline text is used up: the next small value is spooled.
    expect(typeof (await spool.put((async function* () { yield Buffer.alloc(90, 1); })(), budget))).toBe("object");
    await expect(spool.chunk(blob, 4)).rejects.toThrow();
  });

  it("keep deletes every file that is not named, and the temporary ones", async () => {
    const dir = fresh("spool");
    const spool = createGitSpool(dir);
    const a = (await spool.put((async function* () { yield randomBytes(5000); })(), { left: 0 })) as { sha256: string };
    const b = (await spool.put((async function* () { yield randomBytes(5000); })(), { left: 0 })) as { sha256: string };
    writeFileSync(join(dir, ".tmp-left-behind"), "x");
    await spool.keep(new Set([a.sha256]));
    expect(readdirSync(dir)).toEqual([a.sha256]);
    expect(existsSync(join(dir, b.sha256))).toBe(false);
  });

  it("blobs lists the manifest and the values it names once, and the spool keeps them together", async () => {
    const { ws } = repoWithOrigin();
    write(join(ws, "big.bin"), randomBytes(CHUNK_BYTES * 2 + 5));
    write(join(ws, "copy.bin"), readFileSync(join(ws, "big.bin")));
    const { c, dir } = capture();
    const mark = (await c.take({ cwd: ws, task: "t", pane: "p", prev: undefined })).git!;
    expect(Object.keys(mark).sort()).toEqual(["manifest", "pane", "tree_hash"]);
    const listed = await c.blobs(mark);
    expect(listed[0]).toEqual(mark.manifest);
    expect(listed.filter((b) => b.total === 3)).toHaveLength(1);
    await c.keep(new Set(listed.map((b) => b.sha256)));
    expect(readdirSync(dir).sort()).toEqual([...listed.map((b) => b.sha256), `${mark.manifest!.sha256}.refs`].sort());
    expect(await c.blobs(undefined)).toEqual([]);
    await c.keep(new Set());
    expect(readdirSync(dir)).toEqual([]);
  });
});
