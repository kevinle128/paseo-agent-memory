import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkSendableTree } from "../server/publish-local";
import { applyMerge, classify, hasManifest, MergeUnresolvedError, planMerge, summarizePlan } from "../server/team-merge";
import { mergeFile, type TreeMap } from "../server/tree-diff";
import { GIT } from "./support/git-binary";


let work = "";
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "team-merge-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

type Entry = string | Buffer | { text: string | Buffer; x: true };
const tree = (entries: Record<string, Entry>): TreeMap =>
  new Map(
    Object.entries(entries).map(([path, value]) => {
      const executable = typeof value === "object" && !Buffer.isBuffer(value);
      return [path, { bytes: Buffer.from(typeof value === "object" && !Buffer.isBuffer(value) ? value.text : value), executable }];
    }),
  );
const options = () => ({ git: GIT, workDir: work });
const plan = (base: TreeMap | null, mine: TreeMap, server: TreeMap) => planMerge(base, mine, server, options());
const text = (files: { path: string; bytes: Buffer }[], path: string) => files.find((file) => file.path === path)?.bytes.toString();

const BASE = "l1\nl2\nl3\nl4\nl5\n";

describe("classify", () => {
  it("lists a path by who changed it and leaves out what is equal on both sides", () => {
    const base = tree({ "only-mine": "a", "only-server": "a", both: "a", same: "a", "mine-add": "a", gone: "a", "both-add-equal": "a" });
    const mine = tree({ "only-mine": "m", "only-server": "a", both: "m", same: "a", "mine-add": "a", "new-mine": "n", "both-add-equal": "x", "mine-add-2": "z" });
    const server = tree({ "only-mine": "a", "only-server": "s", both: "s", same: "a", "mine-add": "a", gone: "a", "both-add-equal": "x", "server-add": "q" });
    expect([...classify(base, mine, server)]).toEqual([
      ["both", "both"],
      ["gone", "mine"],
      ["mine-add-2", "mine"],
      ["new-mine", "mine"],
      ["only-mine", "mine"],
      ["only-server", "server"],
      ["server-add", "server"],
    ]);
  });

  it("counts a change of the executable bit as a change", () => {
    const base = tree({ run: "a" });
    expect([...classify(base, tree({ run: { text: "a", x: true } }), tree({ run: "a" }))]).toEqual([["run", "mine"]]);
    expect([...classify(base, tree({ run: { text: "a", x: true } }), tree({ run: "b" }))]).toEqual([["run", "both"]]);
  });
});

describe("mergeFile", () => {
  it("answers a clean merge, the number of conflicts, and a binary file", async () => {
    const clean = await mergeFile(Buffer.from("A\nb\nc\nd\ne\n"), Buffer.from("a\nb\nc\nd\ne\n"), Buffer.from("a\nb\nc\nd\nE\n"), options());
    expect(clean).toMatchObject({ kind: "merged", conflicts: 0 });
    if (clean.kind === "merged") expect(clean.output.toString()).toBe("A\nb\nc\nd\nE\n");
    const clash = await mergeFile(Buffer.from("m\n"), Buffer.from("b\n"), Buffer.from("s\n"), options());
    expect(clash).toMatchObject({ kind: "merged", conflicts: 1 });
    if (clash.kind === "merged") expect(clash.output.toString()).toBe("<<<<<<< mine\nm\n||||||| base\nb\n=======\ns\n>>>>>>> server\n");
    expect(await mergeFile(Buffer.from([0, 1, 2]), Buffer.from([0, 1]), Buffer.from([0, 9]), options())).toEqual({ kind: "binary" });
  });
});

describe("mergeFile on win32", () => {
  // A function: `work` is set by beforeEach, after the describe callback runs.
  const win = () => ({ ...options(), platform: "win32" as const });

  it("keeps CRLF in a clean merge, in a conflict block and in a last line without an ending, and reports a binary file", async () => {
    const clean = await mergeFile(Buffer.from("A\r\nb\r\nc\r\n"), Buffer.from("a\r\nb\r\nc\r\n"), Buffer.from("a\r\nb\r\nC\r\n"), win());
    expect(clean).toMatchObject({ kind: "merged", conflicts: 0 });
    if (clean.kind === "merged") expect(clean.output.toString()).toBe("A\r\nb\r\nC\r\n");
    const clash = await mergeFile(Buffer.from("a\r\nX\r\nc\r\n"), Buffer.from("a\r\nb\r\nc\r\n"), Buffer.from("a\r\nY\r\nc\r\n"), win());
    expect(clash).toMatchObject({ kind: "merged", conflicts: 1 });
    if (clash.kind === "merged") expect(clash.output.toString()).toBe("a\r\n<<<<<<< mine\r\nX\r\n||||||| base\r\nb\r\n=======\r\nY\r\n>>>>>>> server\r\nc\r\n");
    const noEnding = await mergeFile(Buffer.from("a\r\nb"), Buffer.from("a\r\nb"), Buffer.from("a\r\nB"), win());
    expect(noEnding).toEqual({ kind: "merged", conflicts: 0, output: Buffer.from("a\r\nB") });
    expect(await mergeFile(Buffer.from([0, 1, 2, 4]), Buffer.from([0, 1, 2, 3]), Buffer.from([0, 1, 2, 5]), win())).toEqual({ kind: "binary" });
  });

  it("plans a merge of a script that is executable on one side, an added file and a CRLF file", async () => {
    const base = tree({ "run.sh": "echo hi\r\n", f: "a\r\nb\r\nc\r\nd\r\ne\r\n" });
    const mine = tree({ "run.sh": { text: "echo hi\r\n", x: true }, f: "A\r\nb\r\nc\r\nd\r\ne\r\n", "mine.md": "m\r\n" });
    const server = tree({ "run.sh": "echo hi\r\n", f: "a\r\nb\r\nc\r\nd\r\nE\r\n" });
    const result = await planMerge(base, mine, server, win());
    expect(summarizePlan(result).map((file) => [file.path, file.side, file.state])).toEqual([
      ["f", "both", "auto"],
      ["mine.md", "mine", "auto"],
      ["run.sh", "mine", "auto"],
    ]);
    const merged = applyMerge(result, mine, [], []);
    expect(text(merged, "f")).toBe("A\r\nb\r\nc\r\nd\r\nE\r\n");
    expect(merged.find((file) => file.path === "run.sh")?.executable).toBe(true);
  });
});

describe("planMerge", () => {
  it("merges non-overlapping edits of one file on its own", async () => {
    const result = await plan(tree({ f: BASE }), tree({ f: BASE.replace("l1", "M1") }), tree({ f: BASE.replace("l5", "S5") }));
    expect(summarizePlan(result)).toEqual([{ path: "f", skill: null, side: "both", state: "auto", binary: false, conflicts: [] }]);
    expect(text(applyMerge(result, tree({ f: "" }), [], []), "f")).toBe("M1\nl2\nl3\nl4\nS5\n");
  });

  it("gives each overlapping edit as a conflict with both texts and the line it starts at", async () => {
    const mine = BASE.replace("l2", "M2").replace("l5", "M5");
    const server = BASE.replace("l2", "S2").replace("l5", "S5");
    const result = await plan(tree({ "skills/a/SKILL.md": BASE }), tree({ "skills/a/SKILL.md": mine }), tree({ "skills/a/SKILL.md": server }));
    const [file] = summarizePlan(result);
    expect(file).toMatchObject({ skill: "a", side: "both", state: "conflict", binary: false });
    expect(file!.conflicts).toEqual([
      { index: 0, line: 2, mine: "M2\n", server: "S2\n", base: "l2\n" },
      { index: 1, line: 11, mine: "M5\n", server: "S5\n", base: "l5\n" },
    ]);
  });

  it("gives each conflict the base lines it replaces, with their line endings", async () => {
    const base = "a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng";
    const result = await plan(tree({ f: base }), tree({ f: "a\r\nM\r\nd\r\ne\r\nf\r\nMG" }), tree({ f: "a\r\nS\r\nd\r\ne\r\nf\r\nSG" }));
    const bases = summarizePlan(result)[0]!.conflicts.map((conflict) => conflict.base);
    expect(bases).toHaveLength(2);
    expect(bases[0]).toBe("b\r\nc\r\n");
    // git ends a last line that has no line ending, so the marker after it starts a line.
    expect(bases[1]!.replace(/\r?\n$/, "")).toBe("g");
  });

  it("gives an empty base text when the base has nothing at the conflict", async () => {
    const added = await plan(tree({ f: BASE }), tree({ f: BASE.replace("l2\n", "l2\nmine\n") }), tree({ f: BASE.replace("l2\n", "l2\nserver\n") }));
    expect(summarizePlan(added)[0]!.conflicts).toMatchObject([{ mine: "mine\n", server: "server\n", base: "" }]);
    const unknown = await plan(null, tree({ f: "m\n" }), tree({ f: "s\n" }));
    expect(summarizePlan(unknown)[0]!.conflicts).toMatchObject([{ base: "" }]);
  });

  it("writes the text of each answer in place of its block and keeps the lines around it", async () => {
    const mine = tree({ f: BASE.replace("l2", "M2").replace("l5", "M5") });
    const result = await plan(tree({ f: BASE }), mine, tree({ f: BASE.replace("l2", "S2").replace("l5", "S5") }));
    const files = applyMerge(result, mine, [{ path: "f", index: 0, text: "M2\nS2\n" }, { path: "f", index: 1, text: "chosen" }], []);
    expect(text(files, "f")).toBe("l1\nM2\nS2\nl3\nl4\nchosen\n");
  });

  it("keeps CRLF line endings and a last line without a line ending", async () => {
    const base = "a\r\nb\r\nc";
    const mine = tree({ f: "A\r\nb\r\nc" });
    const result = await plan(tree({ f: base }), mine, tree({ f: "a\r\nb\r\nC" }));
    expect(text(applyMerge(result, mine, [], []), "f")).toBe("A\r\nb\r\nC");
  });

  it("does not read a heading underline of the file as a marker", async () => {
    const base = "Title\n=======\nl2\nl3\nl4\nl5\nl6\n";
    const mine = tree({ f: base.replace("l2", "M2") });
    const result = await plan(tree({ f: base }), mine, tree({ f: base.replace("l6", "S6") }));
    expect(text(applyMerge(result, mine, [], []), "f")).toBe("Title\n=======\nM2\nl3\nl4\nl5\nS6\n");
    const clash = await plan(tree({ f: base }), mine, tree({ f: base.replace("l2", "S2") }));
    expect(summarizePlan(clash)[0]!.conflicts).toMatchObject([{ mine: "M2\n", server: "S2\n" }]);
  });

  it("makes a file both sides changed in bytes a whole-file conflict when it is binary", async () => {
    const result = await plan(tree({ b: Buffer.from([0, 1, 2]) }), tree({ b: Buffer.from([0, 1, 3]) }), tree({ b: Buffer.from([0, 1, 4]) }));
    expect(summarizePlan(result)).toEqual([{ path: "b", skill: null, side: "both", state: "conflict", binary: true, conflicts: [] }]);
    const mine = tree({ b: Buffer.from([0, 1, 3]) });
    expect(() => applyMerge(result, mine, [], [])).toThrow(MergeUnresolvedError);
    expect(applyMerge(result, mine, [], [{ path: "b", side: "server" }])[0]!.bytes).toEqual(Buffer.from([0, 1, 4]));
  });

  it("makes a delete against a change a whole-file conflict, and takes either side", async () => {
    const base = tree({ f: "a\n", "plugin.json": "{}" });
    const mine = tree({ "plugin.json": "{}" });
    const result = await plan(base, mine, tree({ f: "changed\n", "plugin.json": "{}" }));
    expect(summarizePlan(result)).toMatchObject([{ path: "f", side: "both", state: "conflict", binary: false, conflicts: [] }]);
    expect(applyMerge(result, mine, [], [{ path: "f", side: "mine" }]).map((file) => file.path)).toEqual(["plugin.json"]);
    expect(text(applyMerge(result, mine, [], [{ path: "f", side: "server" }]), "f")).toBe("changed\n");
  });

  it("merges against an empty base when the base is not known, so a file both sides changed is one conflict with both texts", async () => {
    const result = await plan(null, tree({ f: "m\n", g: "same\n", only: "o\n" }), tree({ f: "s\n", g: "same\n", other: "x\n" }));
    expect(summarizePlan(result).map((file) => [file.path, file.side, file.state, file.conflicts.length])).toEqual([
      ["f", "both", "conflict", 1],
      ["only", "mine", "auto", 0],
      ["other", "server", "auto", 0],
    ]);
    expect(summarizePlan(result)[0]!.conflicts[0]).toMatchObject({ mine: "m\n", server: "s\n" });
  });

  it("reads a heading underline inside the base of a conflict as text, and a file that quotes a marker as text", async () => {
    const base = "T\n=======\nbody\n";
    const quoted = "<<<<<<< mine\n|||||||| base\nbody\n";
    const mine = tree({ f: "Mine\n-------\nbody\n", q: `${quoted}M\n` });
    const result = await plan(tree({ f: base, q: `${quoted}B\n` }), mine, tree({ f: "Srv\n~~~~~~~\nbody\n", q: `${quoted}S\n` }));
    expect(summarizePlan(result).map((file) => [file.path, file.conflicts.map((c) => [c.mine, c.server])])).toEqual([
      ["f", [["Mine\n-------\n", "Srv\n~~~~~~~\n"]]],
      ["q", [["M\n", "S\n"]]],
    ]);
    expect(text(applyMerge(result, mine, [{ path: "f", index: 0, text: "x\n" }, { path: "q", index: 0, text: "y\n" }], []), "q")).toBe(`${quoted}y\n`);
  });

  it("takes the side that changed a file, adds and deletes included", async () => {
    const base = tree({ keep: "k", mine: "m0", server: "s0", gone: "g" });
    const mine = tree({ keep: "k", mine: "m1", server: "s0", gone: "g", added: "a" });
    const server = tree({ keep: "k", mine: "m0", server: "s1", extra: "e" });
    const files = applyMerge(await plan(base, mine, server), mine, [], []);
    expect(files.map((file) => [file.path, file.bytes.toString()])).toEqual([
      ["added", "a"],
      ["extra", "e"],
      ["keep", "k"],
      ["mine", "m1"],
      ["server", "s1"],
    ]);
  });

  it("takes the executable bit of my copy when I changed it, otherwise the server's", async () => {
    const base = tree({ a: "x\n1\n2\n3\n4\n", b: "x\n1\n2\n3\n4\n" });
    const mine = tree({ a: { text: "X\n1\n2\n3\n4\n", x: true }, b: "X\n1\n2\n3\n4\n" });
    const server = tree({ a: "x\n1\n2\n3\n4\nS\n", b: { text: "x\n1\n2\n3\n4\nS\n", x: true } });
    const files = applyMerge(await plan(base, mine, server), mine, [], []);
    expect(files.map((file) => [file.path, file.executable])).toEqual([
      ["a", true],
      ["b", true],
    ]);
  });

  it("refuses an answer for a conflict that does not exist", async () => {
    const mine = tree({ f: "m\n" });
    const result = await plan(tree({ f: "b\n" }), mine, tree({ f: "s\n" }));
    expect(() => applyMerge(result, mine, [{ path: "f", index: 5, text: "x" }], [])).toThrow(MergeUnresolvedError);
    expect(() => applyMerge(result, mine, [{ path: "nope", index: 0, text: "x" }], [])).toThrow(MergeUnresolvedError);
    expect(() => applyMerge(result, mine, [], [])).toThrow(MergeUnresolvedError);
  });
});

describe("hasManifest", () => {
  it("wants a manifest that is a JSON object", () => {
    const file = (path: string, content: string) => ({ path, bytes: Buffer.from(content), executable: false });
    expect(hasManifest([file("plugin.json", "{}")])).toBe(true);
    expect(hasManifest([file("plugin.json", "[1]")])).toBe(false);
    expect(hasManifest([file("plugin.json", "<<<<<<< mine")])).toBe(false);
    expect(hasManifest([file("skills/a/SKILL.md", "{}")])).toBe(false);
  });
});

describe("planMerge with many conflicts", () => {
  it("reads every block when git has stopped counting at 127", async () => {
    const rows = (prefix: string) => Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? `${prefix}${i}` : `keep${i}`)).join("\n") + "\n";
    const mine = tree({ f: rows("mine") });
    const result = await plan(tree({ f: rows("base") }), mine, tree({ f: rows("srv") }));
    const [file] = summarizePlan(result);
    expect(file!.conflicts).toHaveLength(150);
    expect(file!.conflicts[149]).toMatchObject({ mine: "mine298\n", server: "srv298\n" });
  });
});

describe("checkSendableTree", () => {
  const f = (path: string, size = 1) => ({ path, bytes: Buffer.alloc(size, 97) });
  it("passes a plain tree and names the files a request walk would skip", () => {
    expect(checkSendableTree([f("plugin.json"), f("skills/a/SKILL.md")])).toEqual({ unsendable: [], oversize: [], tooLarge: false });
    expect(checkSendableTree([f(".env"), f("skills/a/.DS_Store"), f("node_modules/x/y.js"), f("keys/server.pem"), f("ok.md")]).unsendable).toEqual([
      ".env",
      "skills/a/.DS_Store",
      "node_modules/x/y.js",
      "keys/server.pem",
    ]);
  });
  it("flags a file, the total and the file count over their limits", () => {
    expect(checkSendableTree([f("big.md", 500_001)])).toMatchObject({ oversize: ["big.md"], tooLarge: true });
    expect(checkSendableTree(Array.from({ length: 21 }, (_, i) => f(`f${i}.md`, 499_999))).tooLarge).toBe(true);
    expect(checkSendableTree(Array.from({ length: 1001 }, (_, i) => f(`f${i}.md`))).tooLarge).toBe(true);
  });
});
