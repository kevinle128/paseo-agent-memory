import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffTrees, GitMissingError, type TreeMap } from "../server/tree-diff";
import { GIT } from "./support/git-binary";

let work = "";
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "tree-diff-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const tree = (entries: Record<string, string | Buffer | { text: string | Buffer; x: true }>): TreeMap =>
  new Map(
    Object.entries(entries).map(([path, value]) => {
      const executable = typeof value === "object" && !Buffer.isBuffer(value);
      const raw = typeof value === "object" && !Buffer.isBuffer(value) ? value.text : value;
      return [path, { bytes: Buffer.from(raw), executable }];
    }),
  );
const diff = (before: TreeMap, after: TreeMap) => diffTrees(before, after, { git: GIT, workDir: work });

describe("tree diff", () => {
  it("tells added, modified and deleted files apart, sorted by path, with the skill of each", async () => {
    const files = await diff(
      tree({ "skills/a/SKILL.md": "one\n", "skills/b/SKILL.md": "gone\n", "plugin.json": "{}\n", "same.txt": "same\n" }),
      tree({ "skills/a/SKILL.md": "two\n", "skills/c/SKILL.md": "new\n", "plugin.json": "{}\n", "same.txt": "same\n" }),
    );
    expect(files.map((file) => [file.path, file.status, file.skill])).toEqual([
      ["skills/a/SKILL.md", "M", "a"],
      ["skills/b/SKILL.md", "D", "b"],
      ["skills/c/SKILL.md", "A", "c"],
    ]);
  });

  it("numbers the lines of a hunk by old and new position", async () => {
    const [file] = await diff(tree({ "f.txt": "1\n2\n3\n4\n5\n" }), tree({ "f.txt": "1\n2\nTHREE\n4\n5\n" }));
    expect(file).toMatchObject({ added: 1, removed: 1, binary: false });
    expect(file!.hunks).toHaveLength(1);
    expect(file!.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 5, newStart: 1, newLines: 5 });
    expect(file!.hunks[0]!.lines).toEqual([
      { kind: "context", oldNo: 1, newNo: 1, text: "1" },
      { kind: "context", oldNo: 2, newNo: 2, text: "2" },
      { kind: "del", oldNo: 3, text: "3" },
      { kind: "add", newNo: 3, text: "THREE" },
      { kind: "context", oldNo: 4, newNo: 4, text: "4" },
      { kind: "context", oldNo: 5, newNo: 5, text: "5" },
    ]);
  });

  it("shows an added file as all added lines and a deleted file as all removed lines", async () => {
    const [added] = await diff(tree({}), tree({ "n.txt": "a\nb\n" }));
    expect(added).toMatchObject({ status: "A", added: 2, removed: 0 });
    expect(added!.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });
    const [deleted] = await diff(tree({ "n.txt": "a\nb\n" }), tree({}));
    expect(deleted).toMatchObject({ status: "D", added: 0, removed: 2 });
  });

  it("reports a change of the executable bit alone as modified with no lines", async () => {
    const [file] = await diff(tree({ "run.sh": "echo\n" }), tree({ "run.sh": { text: "echo\n", x: true } }));
    expect(file).toMatchObject({ status: "M", added: 0, removed: 0, hunks: [], binary: false });
  });

  it("keeps CRLF and a missing final newline in the line text", async () => {
    const [file] = await diff(tree({ "w.txt": "a\r\nb" }), tree({ "w.txt": "a\r\nB" }));
    const lines = file!.hunks[0]!.lines;
    expect(lines.find((line) => line.kind === "del")!.text).toBe("b");
    expect(lines.find((line) => line.kind === "context")!.text).toBe("a\r");
    expect(lines.find((line) => line.kind === "add")!.text).toBe("B");
  });

  it("marks a binary file and gives it no lines", async () => {
    const [file] = await diff(tree({ "i.png": Buffer.from([0, 1, 2, 3]) }), tree({ "i.png": Buffer.from([0, 9, 2, 3]) }));
    expect(file).toMatchObject({ binary: true, hunks: [], added: 0, removed: 0 });
  });

  it("is not changed by the user's git settings", async () => {
    const home = await mkdtemp(join(tmpdir(), "tree-diff-home-"));
    const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
    try {
      await writeFile(join(home, ".gitconfig"), "[diff]\n\texternal = /bin/false\n[color]\n\tui = always\n");
      process.env.HOME = home;
      process.env.XDG_CONFIG_HOME = home;
      const [file] = await diff(tree({ "f.txt": "a\n" }), tree({ "f.txt": "b\n" }));
      expect(file!.hunks[0]!.lines.map((line) => line.text)).toEqual(["a", "b"]);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.XDG === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved.XDG;
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fails with git_missing when no git is found, but not when nothing differs", async () => {
    await expect(diffTrees(tree({}), tree({ "a.txt": "x" }), { git: null, workDir: work })).rejects.toBeInstanceOf(GitMissingError);
    await expect(diffTrees(tree({ "a.txt": "x" }), tree({ "a.txt": "x" }), { git: null, workDir: work })).resolves.toEqual([]);
    await expect(diffTrees(tree({}), tree({ "a.txt": "x" }), { git: join(work, "no-such-git"), workDir: work })).rejects.toBeInstanceOf(GitMissingError);
  });

  it("fails when git exits 1 without a diff, as an xcrun shim without the tools does", async () => {
    const shim = join(work, "..", `fake-git-${process.pid}`);
    await writeFile(shim, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    try {
      await expect(diffTrees(tree({}), tree({ "a.txt": "x" }), { git: shim, workDir: work })).rejects.toThrow();
    } finally {
      await rm(shim, { force: true });
    }
  });

  it("on win32 keeps the CR of CRLF lines, lists an added CRLF file and an executable script, and sees a changed mode", async () => {
    const options = { git: GIT, workDir: work, platform: "win32" as const };
    const files = await diffTrees(
      tree({ "SKILL.md": "one\r\ntwo\r\nthree\r\n", "run.sh": "echo hi\r\n" }),
      tree({ "SKILL.md": "one\r\n2\r\nthree\r\nfour\r\n", "run.sh": { text: "echo hi\r\n", x: true }, "added.md": "x\r\ny\r\n" }),
      options,
    );
    expect(files.map((file) => [file.path, file.status, file.added, file.removed])).toEqual([
      ["SKILL.md", "M", 2, 1],
      ["added.md", "A", 2, 0],
      ["run.sh", "M", 0, 0],
    ]);
    expect(files[0]!.hunks[0]!.lines.map((line) => `${line.kind}:${line.text}`)).toEqual(["context:one\r", "del:two\r", "add:2\r", "context:three\r", "add:four\r"]);
    expect(files[1]!.hunks[0]!.lines.map((line) => `${line.kind}:${line.text}`)).toEqual(["add:x\r", "add:y\r"]);
  });

  it("removes its temporary folder", async () => {
    await diff(tree({ "f.txt": "a\n" }), tree({ "f.txt": "b\n" }));
    expect(await readdir(work)).toEqual([]);
  });
});
